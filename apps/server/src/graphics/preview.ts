import { createWeatherSampleRenderer, prepareWeatherStill } from './weather.js';
import { prepareCustomStill } from './custom-canvas.js';
import type { CustomGraphicsRuntime } from './custom-runtime.js';
import { captureExternalGraphicsFrame, type GraphicsExternalPreview } from './preview-external.js';
import { resolveGraphicsPreviewPosition, type GraphicsPreviewPosition } from './preview-context.js';
import { openGraphicsClock, prepareClockStill, type GraphicsClock } from './clock.js';
import { GraphicsPreviewFailure, previewFailure, type PreviewLayerDiagnostic, type PreviewStage } from './preview-diagnostics.js';
import { constants } from 'node:fs';
import { access, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Temporal } from '@js-temporal/polyfill';
import { SEGMENT_TRANSITION_MS, channelCreateSchema, graphicsAnchoredOpacity, graphicsAppearanceOpacity, graphicsLayerMarkerAnchor, graphicsRenderLayers, graphicsSampleAppearance, graphicsSampleStart, graphicsSampleTiming, hasGraphicsTransform, type Channel, type GraphicsDocument, type GraphicsLayer, type GraphicsTimingBounds } from '@moirai/shared';
import { toEtvChannelConfig, toEtvPlayout, type EtvLocalPlayoutItem, validateEtvDocument } from '@moirai/ersatztv-contract';
import type { AppConfig } from '../config.js';
import type { Repository } from '../repository/index.js';
import { selectVideo } from '../playback/audio-selection.js';
import { playoutItems } from '../playback/playout-output.js';
import { graphicsFolder, runGraphicsProcess } from './assets.js';
import { GraphicsSnapshots } from './snapshots.js';
import { graphicsTiming, needsCustomGraphicsContext, needsGraphicsContext, prepareGraphicsLayer, sampleGraphicsContext } from './render.js';
import { segmentTransitionTiming } from './segment-transitions.js';
import { GraphicsAttachmentBoundsUnavailable, outputGeometry, transformedGraphics } from './transforms.js';

/** Allow a single disposable engine so preview work cannot saturate playback. */
let previewActive = false;
/** At most one gallery render may be active while an explicit request waits. */
let sampleActive: Promise<Buffer> | undefined;
/** Final gallery clip dimensions and the raster size for scalable weather samples. */
const sampleClipSize = { width: 640, height: 360 };

/** The isolated renderer already has an active or reserved request. */
export class GraphicsPreviewBusyError extends Error {
	readonly statusCode = 503;

	constructor() {
		super('The preview renderer is busy. Try again in a moment.');
	}
}

/** Resolve explicit paths and PATH wrappers before passing them to Next's file config. */
export async function graphicsPreviewExecutable(executable: string, fallback: string): Promise<string | null> {
	if (executable === fallback) {
		return null;
	}
	if (path.basename(executable) !== executable || path.isAbsolute(executable)) {
		return path.resolve(executable);
	}
	const extensions = process.platform === 'win32' && !path.extname(executable) ? ['.exe', '.com'] : [''];
	for (const directory of (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter)) {
		for (const extension of extensions) {
			const candidate = path.resolve(directory, executable + extension);
			try {
				if ((await stat(candidate)).isFile()) {
					await access(candidate, constants.X_OK);
					return candidate;
				}
			}
			catch {
				// Continue through PATH when this candidate cannot be executed.
			}
		}
	}
	throw Object.assign(new Error('Graphics preview executable is unavailable'), { code: 'ENOENT' });
}

/** Sample opacity at the requested instant without relying on Next's seek-time fade state. */
export function graphicsPreviewOpacity(layer: GraphicsLayer, startMs: number, elapsedMs: number): number {
	const timing = layer.timing;
	if (timing.mode === 'always') {
		return layer.opacity;
	}
	const wall = timing.mode === 'periodic' && timing.clock === 'wall';
	const clock = wall ? startMs + elapsedMs : elapsedMs;
	const offset = clock - timing.phase;
	const cycleOffset = timing.mode === 'periodic' && (wall || offset >= 0)
		? ((offset % timing.frequency) + timing.frequency) % timing.frequency
		: offset;
	if (cycleOffset < 0 || (timing.mode === 'periodic' && elapsedMs - cycleOffset >= (timing.cutoff ?? Infinity))) {
		return 0;
	}
	return layer.opacity * graphicsAppearanceOpacity(timing, cycleOffset);
}

/** A selected channel has no committed media at the requested preview position. */
export class GraphicsPreviewMediaUnavailable extends Error {}

/** Render a short isolated Next playout at the requested point in its timeline. */
export async function renderGraphicsPreview(config: AppConfig, repository: Repository, document: GraphicsDocument, channel: Channel | null, elapsedMs: number, showWallClockLayers = false, onWarning?: (message: string) => void, position?: GraphicsPreviewPosition, external?: { service: GraphicsExternalPreview; signal: AbortSignal }, custom?: CustomGraphicsRuntime): Promise<Buffer> {
	if (previewActive) {
		throw new GraphicsPreviewBusyError();
	}
	previewActive = true;
	try {
		await sampleActive?.catch(() => undefined);
		return await renderPreview(config, repository, document, channel, elapsedMs, showWallClockLayers, false, onWarning, position, external, custom);
	}
	finally {
		previewActive = false;
	}
}

/** Render a six-second sample using native fades and animated media. */
export async function renderGraphicsSampleClip(config: AppConfig, repository: Repository, document: GraphicsDocument, edge?: 'enter' | 'leave'): Promise<Buffer> {
	if (previewActive || sampleActive) {
		throw new GraphicsPreviewBusyError();
	}
	const galleryLayers = document.layers.filter(layer => layer.kind !== 'custom').map((layer): GraphicsLayer => {
		if (layer.timing.mode !== 'once' || !layer.timing.anchor) {
			return layer;
		}
		const phase = graphicsSampleAppearance(layer.timing)?.start;
		return phase === undefined ? { ...layer, opacity: 0, timing: { mode: 'always' } }
			: { ...layer, timing: { mode: 'once', phase, hold: layer.timing.hold, fade: layer.timing.fade } };
	});
	const visible = galleryLayers.filter(({ hidden, timing }) => !hidden && (timing.mode !== 'periodic' || timing.clock === 'wall' || timing.phase < (timing.cutoff ?? Infinity)));
	const firstPhase = Math.min(...visible.flatMap(({ timing }) => timing.mode === 'always' ? [] : [timing.phase]));
	const leadIn = Number.isFinite(firstPhase) ? Math.max(0, firstPhase - 500) : 0;
	const layers = galleryLayers.map((layer): GraphicsLayer => {
		const { timing } = layer;
		if (layer.hidden) {
			return layer;
		}
		if (!visible.includes(layer)) {
			return { ...layer, opacity: 0, timing: { mode: 'always' } };
		}
		if (layer.kind === 'clock' || timing.mode === 'always') {
			return layer;
		}
		const phase = timing.phase - leadIn;
		return { ...layer, timing: timing.mode === 'once' ? { ...timing, phase } : {
			...timing, phase, clock: 'content',
			...(timing.cutoff === undefined ? {} : { cutoff: Math.max(1, timing.cutoff - leadIn) }),
		} };
	});
	sampleActive = renderPreview(config, repository, { ...document, layers }, null, 0, false, { edge });
	try {
		return await sampleActive;
	}
	finally {
		sampleActive = undefined;
	}
}

/** Run an admitted preview in an isolated Next process. */
async function renderPreview(config: AppConfig, repository: Repository, document: GraphicsDocument, channel: Channel | null, elapsedMs: number, showWallClockLayers: boolean, clip: false | { edge: 'enter' | 'leave' | undefined }, onWarning?: (message: string) => void, position?: GraphicsPreviewPosition, external?: { service: GraphicsExternalPreview; signal: AbortSignal }, custom?: CustomGraphicsRuntime): Promise<Buffer> {
	let folder: string | undefined;
	let clock: GraphicsClock | undefined;
	let renderWeatherSample: Awaited<ReturnType<typeof createWeatherSampleRenderer>> | undefined;
	let stage: PreviewStage = 'assets';
	let activeLayer: PreviewLayerDiagnostic | undefined;
	try {
		const assets = repository.graphics.validateAssets(document);
		const renderLayers = graphicsRenderLayers(document.layers);
		const visibleLayers = renderLayers.filter(layer => !layer.hidden);
		stage = 'source';
		let context = sampleGraphicsContext;
		const usesSampleClock = visibleLayers.some(layer => layer.kind === 'clock' || layer.kind === 'custom');
		let startMs = usesSampleClock ? graphicsSampleStart : Date.parse('2026-01-01T14:00:00Z');
		let timingBounds: GraphicsTimingBounds = channel ? {} : graphicsSampleTiming(elapsedMs);
		let virtualStart = startMs + elapsedMs;
		const renderDuration = clip ? 6_000 : 4_000;
		const ffmpeg = channel?.ffmpegPath ?? 'ffmpeg';
		let media: EtvLocalPlayoutItem[] = [];
		if (channel) {
			const needsLabels = renderLayers.some(layer => needsGraphicsContext(layer) || needsCustomGraphicsContext(layer));
			const selected = position ?? await resolveGraphicsPreviewPosition(
				repository,
				channel,
				elapsedMs,
				config.timeZone,
				config.publicUrl,
				needsLabels,
				config.guideDays,
				visibleLayers.some(layer => layer.timing.mode === 'once' && layer.timing.anchor),
				visibleLayers.some(graphicsLayerMarkerAnchor),
			);
			const { segment } = selected;
			virtualStart = selected.at;
			context = selected.preview.context;
			timingBounds = selected.preview.timing ?? {};
			if (needsLabels && selected.preview.availability === 'unavailable' && segment?.role === 'primary') {
				onWarning?.('Graphics guide labels are unavailable at this position.');
			}
			if (!segment || segment.role !== 'primary') {
				throw new GraphicsPreviewMediaUnavailable('No committed programme video at this position. Choose another elapsed time or channel.');
			}

			const frameStart = Temporal.Instant.fromEpochMilliseconds(virtualStart);
			const frameFinish = frameStart.add({ milliseconds: renderDuration });
			const day = frameStart.toZonedDateTimeISO(config.timeZone).toPlainDate();
			const dayStart = day.toZonedDateTime(config.timeZone).toInstant();
			if (segment.externalSourceType) {
				if (!external?.service.origin || !segment.programId) {
					throw new GraphicsPreviewMediaUnavailable('The selected external feed is unavailable for preview.');
				}
				// Capture a local frame so layout uses the video's source dimensions without a second feed connection.
				folder = await mkdtemp(path.join(os.tmpdir(), 'moirai-graphics-'));
				const framePath = path.join(folder, 'external.png');
				const segmentStart = Date.parse(segment.start);
				const offset = Math.round(segment.sourceStartSeconds * 1000) + virtualStart - segmentStart;
				await captureExternalGraphicsFrame(external.service, segment.programId, segment.externalSourceType, offset, ffmpeg, framePath, external.signal);
				media = [{ type: 'local', id: 'external-preview', start: frameStart.toString(), finish: frameFinish.toString(),
					path: framePath, inPointMs: null, outPointMs: null }];
				startMs = Math.max(segmentStart, dayStart.epochMilliseconds);
			}
			else {
				if (!segment.playbackPath) {
					throw new GraphicsPreviewMediaUnavailable('No committed programme video at this position. Choose another elapsed time or channel.');
				}
				const paths = segment.playbackParts?.length ? segment.playbackParts.map(part => part.playbackPath) : [segment.playbackPath];
				const metadata = segment.mediaItemId ? await repository.audioMetadata([segment.mediaItemId]).catch(() => new Map()) : new Map();
				const tracks = new Map([[segment.id, paths.map(file => selectVideo(metadata.get(file)))]]);
				media = playoutItems(segment, frameStart, frameFinish, 'preview', undefined, undefined, tracks).filter(item => item.type === 'local');
				if (!media.length) {
					throw new GraphicsPreviewMediaUnavailable('No committed programme video at this position. Choose another elapsed time or channel.');
				}
				const dayEnd = day.add({ days: 1 }).toZonedDateTime(config.timeZone).toInstant();
				const physicalItem = playoutItems(segment, dayStart, dayEnd, day.toString())
					.find(item => Date.parse(item.start) <= virtualStart && virtualStart < Date.parse(item.finish));
				startMs = Date.parse(physicalItem?.start ?? segment.start);
			}
		}

		const finishMs = virtualStart + renderDuration;
		const edge = clip ? clip.edge : undefined;
		// Hold the sample's black endpoint long enough to survive preview downsampling.
		const sampleHold = edge === 'leave' ? 2 * SEGMENT_TRANSITION_MS : 0;
		const transition = edge && segmentTransitionTiming(
			{ start: new Date(virtualStart).toISOString(), finish: new Date(finishMs - sampleHold).toISOString() },
			edge,
			false,
			virtualStart,
			finishMs,
		);
		const nativeTransition = transition && graphicsTiming(
			{ ...transition.timing, hold: Math.max(sampleHold, transition.timing.hold) },
			renderDuration,
			{ start: virtualStart, origin: transition.origin },
		);
		folder ??= await mkdtemp(path.join(os.tmpdir(), 'moirai-graphics-'));
		const snapshots = await GraphicsSnapshots.open(path.join(folder, 'graphics'));
		const normalization = channelCreateSchema.parse({ number: '1', name: context.channel.name });
		// Scale the weather and its decorations together to bound sample raster work.
		const scaledWeatherSample = visibleLayers.some(layer => layer.kind === 'weather')
			&& renderLayers.every(layer => layer.kind === 'weather' ? layer.weather.layout !== undefined && layer.weather.layout !== 'adaptive'
				: (layer.kind === 'shape' || layer.kind === 'text') && layer.width !== undefined);
		const video = channel?.video ?? (scaledWeatherSample ? { ...normalization.video, ...sampleClipSize } : normalization.video);
		const ffprobe = channel?.ffprobePath ?? config.ffprobePath;
		const graphics: NonNullable<EtvLocalPlayoutItem['graphics']> = [];
		const firstMedia = media[0];
		if (firstMedia) {
			await access(firstMedia.path, constants.R_OK).catch((error: NodeJS.ErrnoException) => {
				if (error.code === 'ENOENT') {
					throw new GraphicsPreviewMediaUnavailable('The scheduled video file is missing. Check the channel’s media or choose another preview position.');
				}
				throw error;
			});
		}
		const primary = firstMedia ? { path: firstMedia.path, streamIndex: firstMedia.videoStreamIndex ?? null } : undefined;
		const nativeSize = !video.width || !video.height;
		const { frame: { width, height } } = await outputGeometry(video, primary, false, ffprobe);
		stage = 'layers';
		const customRenders = new Map<string, Promise<Buffer>>();
		const transformed = transformedGraphics(
			graphicsFolder(config.dataDir),
			renderLayers,
			assets,
			context,
			snapshots,
			video,
			primary,
			ffmpeg,
			ffprobe,
		);
		for (const [index, layer] of document.layers.entries()) {
			if (layer.hidden) {
				continue;
			}
			activeLayer = { number: document.layers.length - index, kind: layer.kind };
			if (layer.kind === 'clock') {
				const zone = channel ? config.timeZone : 'UTC';
				let clockGraphic;
				if (clip) {
					clock ??= await openGraphicsClock(zone, true);
					clockGraphic = await clock.layer(layer, virtualStart, renderDuration, video, primary, ffprobe);
				}
				else {
					clockGraphic = await prepareClockStill(layer, virtualStart, zone, video, primary, ffprobe, snapshots);
				}
				if (clockGraphic) {
					graphics.push(clockGraphic);
				}
				continue;
			}
			const timing = layer.timing;
			const opacity = timing.mode === 'once' && timing.anchor
				? layer.opacity * graphicsAnchoredOpacity(timing, timingBounds, elapsedMs)
				: showWallClockLayers && timing.mode === 'periodic' && timing.clock === 'wall' ? layer.opacity
					: graphicsPreviewOpacity(layer, startMs, virtualStart - startMs);
			if (!(clip ? layer.opacity : opacity)) {
				continue;
			}
			if (layer.kind === 'custom') {
				if (custom) {
					const image = await prepareCustomStill(
						custom,
						layer,
						context,
						virtualStart,
						opacity,
						video,
						primary,
						ffprobe,
						snapshots,
						external?.signal ?? AbortSignal.timeout(14_000),
						customRenders,
					);
					if (image) {
						graphics.push(image);
					}
				}
				continue;
			}
			if (layer.kind === 'weather') {
				let sample;
				if (clip) {
					renderWeatherSample ??= await createWeatherSampleRenderer(config.timeZone);
					sample = await renderWeatherSample(layer, virtualStart, finishMs, video, primary, ffprobe, path.join(folder, `weather-${index}.apng`));
				}
				else {
					sample = await prepareWeatherStill(layer, virtualStart, opacity, video, primary, ffprobe, snapshots, config.timeZone);
				}
				if (sample) {
					graphics.push(sample);
				}
				continue;
			}
			const sampled = clip && !nativeTransition ? layer : { ...layer, opacity: clip ? layer.opacity : opacity, timing: { mode: 'always' } as const };
			try {
				const prepared = (hasGraphicsTransform(sampled) || (nativeSize && sampled.width !== undefined)) ? await transformed(sampled, renderDuration)
					: await prepareGraphicsLayer(graphicsFolder(config.dataDir), sampled, assets, context, renderDuration, snapshots, { width, height }, ffprobe, ffmpeg);
				if (prepared) {
					graphics.push(nativeTransition ? { ...prepared, timing: nativeTransition } : prepared);
				}
			}
			catch (error) {
				if (!(error instanceof GraphicsAttachmentBoundsUnavailable)) {
					throw error;
				}
				onWarning?.(error.message);
			}
		}

		stage = 'configuration';
		const playout = path.join(folder, 'playout');
		const output = path.join(folder, 'output');
		const channelFile = path.join(folder, 'channel.json');
		await mkdir(playout);
		const configuration = toEtvChannelConfig({
			...normalization, id: '2cd52ff4-16dc-4349-9000-166b643d1001',
			createdAt: new Date(startMs).toISOString(), updatedAt: new Date(startMs).toISOString(),
			ffmpegPath: await graphicsPreviewExecutable(ffmpeg, 'ffmpeg'),
			ffprobePath: await graphicsPreviewExecutable(ffprobe, 'ffprobe'),
			audio: { ...normalization.audio, normalizeLoudness: false },
			video: { ...normalization.video, scalingMode: video.scalingMode, width, height, accel: null },
		}, playout);
		(configuration.playout as { virtual_start: string }).virtual_start = new Date(virtualStart).toISOString();
		if (!channel) {
			stage = 'source';
			const source = fileURLToPath(new URL('../../assets/graphics-preview.jpg', import.meta.url));
			const packaged = fileURLToPath(new URL('./assets/graphics-preview.jpg', import.meta.url));
			const still = await access(source, constants.R_OK).then(() => source, () => packaged);
			media = [{
				type: 'local', id: 'graphics-preview', start: new Date(virtualStart).toISOString(),
				finish: new Date(finishMs).toISOString(), path: still, inPointMs: null, outPointMs: null,
			}];
		}
		stage = 'configuration';
		const playoutDocument = toEtvPlayout(media.map(item => ({ ...item, graphics, silentAudio: true })));
		validateEtvDocument('playout', playoutDocument);
		await Promise.all([
			writeFile(channelFile, JSON.stringify(configuration)),
			writeFile(path.join(playout, `${virtualStart}_${finishMs}.json`), JSON.stringify(playoutDocument)),
		]);
		stage = 'next';
		await runGraphicsProcess(config.playbackEnginePath, [
			'run', channelFile, '--output-folder', output, '--number', 'graphics-preview', '--troubleshoot',
		], { timeout: 12_000, maxBuffer: 512 * 1024 });
		stage = 'output';
		const outputFiles = await readdir(output).catch((error: NodeJS.ErrnoException) => {
			if (!clip && error.code === 'ENOENT') {
				return [];
			}
			throw error;
		});
		const segments = outputFiles.filter(file => /^live\d+\.ts$/.test(file)).sort();
		const first = segments[0];
		if (!first) {
			throw new GraphicsPreviewFailure(stage, 'no_frame', 'Next did not produce a preview frame. Try a different elapsed time or preview channel.');
		}
		if (clip) {
			const list = path.join(output, 'segments.txt');
			const destination = path.join(folder, 'sample.mp4');
			await writeFile(list, segments.map(file => `file '${file}'\n`).join(''));
			await runGraphicsProcess(ffmpeg, [
				'-v', 'error', '-f', 'concat', '-safe', '1', '-i', list, '-t', String(renderDuration / 1000),
				'-vf', `scale=${sampleClipSize.width}:${sampleClipSize.height},fps=15`, '-an', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast',
				'-crf', '24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', destination,
			], { timeout: 6000, maxBuffer: 128 * 1024 });
			return await readFile(destination);
		}
		stage = 'frame';
		const { stdout } = await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-i', path.join(output, first), '-frames:v', '1', '-vf', 'scale=960:-2', '-f', 'image2pipe', '-c:v', 'png', '-',
		], { encoding: 'buffer', timeout: 4_000, maxBuffer: 4 * 1024 * 1024 });
		if (!stdout.length) {
			throw new GraphicsPreviewFailure(stage, 'no_frame', 'The preview video contained no readable frame. Try a different elapsed time or preview channel.');
		}
		return stdout;
	}
	catch (error) {
		if (error instanceof GraphicsPreviewMediaUnavailable) {
			throw error;
		}
		throw previewFailure(stage, error, stage === 'layers' ? activeLayer : undefined);
	}
	finally {
		await clock?.close();
		if (folder) {
			await rm(folder, { recursive: true, force: true });
		}
	}
}
