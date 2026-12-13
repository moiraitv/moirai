import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Temporal } from '@js-temporal/polyfill';
import type { FastifyBaseLogger } from 'fastify';
import { expect, it } from 'vitest';
import sharp from 'sharp';
import { channelCreateSchema, customGraphicsInterval, graphicsSampleStart, programCreateSchema, type TimelineSegment } from '@moirai/shared';
import { loadConfig } from '@server/config.js';
import { createDatabase } from '@server/db/index.js';
import { Repository } from '@server/repository/index.js';
import { graphicsExamples } from '@server/graphics/examples.js';
import { canvasReadAheadMs } from '@server/graphics/canvas-pacing.js';
import { graphicsFolder, runGraphicsProcess, storeGraphicsAsset } from '@server/graphics/assets.js';
import { openGraphicsClock, type GraphicsClock } from '@server/graphics/clock.js';
import { renderGraphicsPreview } from '@server/graphics/preview.js';
import { openGraphicsWeather, type GraphicsWeather } from '@server/graphics/weather.js';
import { openCustomGraphicsCanvas, type CustomGraphicsCanvas } from '@server/graphics/custom-canvas.js';
import { CustomGraphicsRuntime } from '@server/graphics/custom-runtime.js';
import { parseGraphics } from '@server/graphics/document.js';
import { readCommittedChannelScheduleGuide } from '@server/guide/schedule-guide.js';
import { HardwareAccelerationResolver } from '@server/playback/hardware-acceleration.js';
import { PlayoutPreparationReader } from '@server/playback/playout-preparation.js';
import { PlayoutSynchronizer } from '@server/playback/playout-synchronizer.js';
import { PlaybackEngine } from '@server/playback/playback-engine.js';

const engine = process.env.MOIRAI_TEST_GRAPHICS_ENGINE;
const forecastFadeMs = 500;

it.skipIf(!engine || !existsSync(engine)).each([
	{ extension: 'apng', rotation: 0, sourceHeight: 180, clockMode: 'live', weatherMode: 'none', withCustom: false },
	{ extension: 'apng', rotation: 25, sourceHeight: 180, clockMode: 'none', weatherMode: 'current', withCustom: false },
	{ extension: 'apng', rotation: 25, sourceHeight: 180, clockMode: 'none', weatherMode: 'forecast', withCustom: false },
	{ extension: 'mp4', rotation: 25, sourceHeight: 120, clockMode: 'unavailable', weatherMode: 'none', withCustom: false },
	{ extension: 'apng', rotation: 0, sourceHeight: 180, clockMode: 'none', weatherMode: 'none', withCustom: 'interval' },
	{ extension: 'apng', rotation: 0, sourceHeight: 180, clockMode: 'none', weatherMode: 'none', withCustom: 'periodic' },
])('decodes live HLS with a $extension overlay rotated $rotation degrees with clock $clockMode, weather $weatherMode, and Custom $withCustom', async ({ extension, rotation, sourceHeight, clockMode, weatherMode, withCustom }) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'moirai-graphics-live-'));
	const database = createDatabase(':memory:', 'drizzle');
	let playback: PlaybackEngine | undefined;
	let clock: GraphicsClock | undefined;
	let weather: GraphicsWeather | undefined;
	let custom: CustomGraphicsCanvas | undefined;
	let customRuntime: CustomGraphicsRuntime | undefined;
	const previewElapsed = withCustom === 'periodic' ? 45_000 : 5_000;
	try {
		const config = loadConfig({ dataDir: root, playbackEnginePath: engine!, timeZone: 'UTC', guideDays: 2 });
		const repository = new Repository(database.db);
		const ffmpeg = process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg';
		const media = path.join(root, 'feature.mp4');
		await runGraphicsProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=0x203449:s=320x${sourceHeight}:r=30`,
			'-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000', '-t', '90', '-c:v', 'libx264',
			'-preset', 'ultrafast', '-c:a', 'aac', media], { timeout: 10_000 });
		const animation = path.join(root, `overlay.${extension}`);
		await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=64x32:r=4',
			'-frames:v', '4', ...(extension === 'apng' ? ['-plays', '0', '-f', 'apng'] : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']), animation,
		], { timeout: 5000 });
		const asset = await storeGraphicsAsset(graphicsFolder(root), path.basename(animation), await readFile(animation), config.ffprobePath);
		repository.graphics.addAsset(asset);
		const [layer] = parseGraphics(graphicsExamples[0]!.yaml).layers;
		const textLayer = {
			id: randomUUID(), kind: 'text', anchor: 'top_left', horizontalMargin: 2, verticalMargin: 3,
			opacity: 100, withinSource: true, timing: { mode: 'always' }, style: { size: 20, color: '#FFFFFF' },
			text: '{{ now.program.metadata.showcase_actor }}',
		};
		const layers = [{ ...layer, assetId: asset.id, rotation },
			...(clockMode === 'none' ? [textLayer] : parseGraphics(graphicsExamples[4]!.yaml).layers)];
		if (weatherMode !== 'none') {
			const sample = parseGraphics(graphicsExamples[weatherMode === 'forecast' ? 7 : 6]!.yaml).layers.find(candidate => candidate.kind === 'weather')!;
			const timing: typeof sample.timing = weatherMode === 'forecast' ? { mode: 'once', phase: 0, fade: forecastFadeMs, hold: 30_000 } : { mode: 'always' };
			const weather: typeof sample.weather = weatherMode === 'forecast'
				? { ...sample.weather, presentation: { mode: 'forecast', start: 0, end: 3 } } : sample.weather;
			layers.push({ ...sample, weather, anchor: 'center', horizontalMargin: 0, verticalMargin: 0, width: 65, height: 50, timing });
		}
		if (withCustom) {
			const changeAt = withCustom === 'periodic' ? Number.MAX_SAFE_INTEGER : Date.now() + customGraphicsInterval.min * 1000 - 1_000;
			const id = repository.customGraphics.save({ config: {
				name: 'On air', endpoint: null, refresh: { mode: 'interval', seconds: customGraphicsInterval.min }, onFailure: 'hide',
				script: `function render(context) {
					const color = context.program?.metadata.showcase_actor !== 'A & <B>'
						? (context.refreshAt === ${graphicsSampleStart + previewElapsed} ? 'blue' : 'yellow')
						: context.refreshAt < ${changeAt} ? 'red' : 'lime';
					return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 12"><rect width="32" height="12" fill="' + color + '"/></svg>';
				}`,
			} });
			layers.push({ id: randomUUID(), kind: 'custom', customLayerId: id, anchor: 'bottom_left', opacity: 100,
				horizontalMargin: 0, verticalMargin: 0, width: 30, height: 20, withinSource: false,
				timing: withCustom === 'periodic' ? { mode: 'periodic', clock: 'content', frequency: 60_000, phase: 40_000, hold: 19_500, fade: 250 }
					: { mode: 'always' } });
		}
		const preset = repository.graphics.save({ name: 'Animated watermark', yaml: `version: 1\nlayers: ${JSON.stringify(layers)}` });
		const program = await repository.createProgram(programCreateSchema.parse({ name: 'Fixture Program', metadata: { showcase_actor: 'A & <B>' }, config: {
			type: 'content', source: { type: 'library-query', libraryId: randomUUID(), filter: {} },
			strategy: { type: 'sequential' }, graphicsAssignment: { mode: 'add', presetId: preset.id },
		} }));
		const base = channelCreateSchema.parse({ number: '1', name: 'Fixture TV' });
		const channel = await repository.createChannel({
			...base, video: { ...base.video, width: 320, height: 180, accel: null },
			audio: { ...base.audio, normalizeLoudness: false },
		});

		const today = Temporal.Now.plainDateISO('UTC');
		const start = today.toZonedDateTime('UTC').toInstant().toString();
		const finish = today.add({ days: 2 }).toZonedDateTime('UTC').toInstant().toString();
		const begin = new Date(Date.now() - (withCustom === 'periodic' ? 25_000 : 1_000)).toISOString();
		// The worker reports completed items. Keep always-on paced canvases within one window
		// so the completion check doesn't require encoding the rest of a long item in real time.
		const durationMs = weatherMode === 'current' || clockMode === 'live' ? canvasReadAheadMs(channel.readySegmentCount) : 86_000;
		const end = new Date(Date.parse(begin) + durationMs).toISOString();
		const common = {
			channelId: channel.id, scheduleLayerId: null, templateId: randomUUID(), slotId: randomUUID(),
			programId: program.id, mediaItemId: null, title: 'Feature', sourceStartSeconds: 0, sourceFinishSeconds: null, truncated: false,
		};
		const primary = { ...common, id: randomUUID(), role: 'primary', start: begin, finish: end, playbackPath: media, sourceFinishSeconds: durationMs / 1000 } as const;
		const segments: TimelineSegment[] = [
			{ ...common, id: randomUUID(), role: 'dead-air', start, finish: begin, playbackPath: null },
			primary,
			{ ...common, id: randomUUID(), role: 'dead-air', start: end, finish, playbackPath: null },
		];
		repository.getChannelSchedule = async () => ({}) as never;
		repository.getTimelineMaterialization = async () => ({ health: 'ready', committedAt: begin, windowStart: start, windowEnd: finish, issues: [] }) as never;
		repository.listMaterializedTimelineSegments = async () => segments.map(segment => ({ segment, mediaSnapshot: null, stateDelta: [], continuation: null }));

		const reader = new PlayoutPreparationReader(repository);
		const workers = {
			databaseBacked: true, playoutRevision: () => '', promotePlayout() {},
			playoutRead: (request: Parameters<PlayoutPreparationReader['read']>[0]) => reader.read(request),
		} as unknown as ConstructorParameters<typeof PlayoutSynchronizer>[8];
		const workerLogs: string[] = [];
		const logger = { debug() {}, info(fields: { stream?: string }, message: string) {
			if (fields.stream) {
				workerLogs.push(message);
			}
		}, warn() {}, error() {} } as unknown as FastifyBaseLogger;
		const events = { publish() {} } as unknown as ConstructorParameters<typeof PlaybackEngine>[2];
		const fallback = { resolve: async () => ({ path: media, durationMilliseconds: 90_000, hasAudio: true }) } as unknown as ConstructorParameters<typeof PlayoutSynchronizer>[5];
		const sync = new PlayoutSynchronizer(repository, config.playbackPlayoutDir, 'UTC', 60, async () => {}, fallback, events, logger, workers, 2, graphicsFolder(root));
		if (clockMode === 'live') {
			clock = await openGraphicsClock(config.timeZone);
			sync.graphicsClock = clock;
		}
		if (weatherMode !== 'none') {
			weather = await openGraphicsWeather(undefined, config.timeZone);
			sync.graphicsWeather = weather;
			if (weatherMode === 'forecast') {
				// Give the readings and artwork posters the idle preparation they receive on a scheduled channel.
				const layer = parseGraphics(preset.yaml).layers.find(item => item.kind === 'weather')!;
				const window = { start: Date.parse(begin), finish: Date.parse(end), layer };
				const { canvases } = (await weather.layers(layer, window.start, window.finish, channel.video, undefined, config.ffprobePath))!;
				const { width, height } = canvases[0]!.source.probe_hint.video[0]!;
				const demand = { ...window, size: { width, height }, ...(canvases.length > 1 && { components: true as const }) };
				const targets = [{ demand, at: window.start + forecastFadeMs }];
				for (const [index] of canvases.entries()) {
					expect(await weather.preparePosters(targets, true, Date.now()), `forecast poster ${index + 1}`).toBeDefined();
				}
			}
		}
		playback = new PlaybackEngine(repository, sync, events, logger, new HardwareAccelerationResolver(logger), engine!, config.playbackStreamDir, 'http://127.0.0.1', 15_000, 2000);
		if (withCustom) {
			customRuntime = new CustomGraphicsRuntime(repository.customGraphics, config.timeZone);
			custom = await openCustomGraphicsCanvas(customRuntime, sync.consumerActive, () => playback!.canPrepareWeatherPosters());
			sync.customGraphics = custom;
		}
		await playback.start();
		if (clockMode === 'none') {
			await expect.poll(async () => {
				await sync.syncChannel(channel.id);
				return sync.graphicsIssues.get(channel.id);
			}, { timeout: 12_000 }).toBeUndefined();
		}
		else if (rotation) {
			await sync.syncChannel(channel.id);
			expect(sync.graphicsIssues.get(channel.id)).toBe(clockMode === 'unavailable' ? 'The live clock could not be prepared.' : undefined);
		}

		const preview = withCustom && customRuntime
			? renderGraphicsPreview(config, repository, parseGraphics(preset.yaml), null, previewElapsed, false, undefined, undefined, undefined, customRuntime)
			: renderGraphicsPreview(config, repository, parseGraphics(graphicsExamples[0]!.yaml), null, previewElapsed);
		const concurrent = Promise.allSettled([
			preview,
			sync.syncChannel(channel.id),
			readCommittedChannelScheduleGuide(repository, 'UTC', channel.id, today.toString(), 2, 2),
		]);
		const started = performance.now();
		await playback.ensureSession(channel).catch(error => {
			throw new Error(workerLogs.slice(-12).join('\n') || String(error), { cause: error });
		});
		const playlist = await readFile(await playback.sessionFile(channel.id, 'live.m3u8'), 'utf8');
		const mediaName = playlist.split('\n').find(line => line.endsWith('.ts'));
		expect(mediaName).toBeTruthy();
		const file = await playback.sessionFile(channel.id, path.basename(mediaName!));
		const { stdout } = await runGraphicsProcess(ffmpeg, ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'], { encoding: 'buffer' });
		const frame = sharp(stdout);
		const padded = sourceHeight < 180;
		const region = { left: 260, top: padded ? 113 : 143, width: 47, height: 28 };
		const corner = await frame.clone().extract(region).raw().toBuffer();
		const background = await frame.clone().extract({ ...region, left: withCustom ? 190 : 0 }).raw().toBuffer();
		expect(Math.max(...corner)).toBeGreaterThan(Math.max(...background) + 25);
		console.info(`First decoded HLS frame: ${Math.round(performance.now() - started)} ms`);
		const { stdout: later } = await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-i', file, '-ss', '0.5', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-',
		], { encoding: 'buffer' });
		const laterCorner = await sharp(later).extract(region).raw().toBuffer();
		expect(laterCorner.equals(corner)).toBe(false);

		if (clockMode === 'none') {
			const text = await frame.clone().extract({ left: 0, top: 0, width: 120, height: 40 }).raw().toBuffer();
			expect(Math.max(...text)).toBeGreaterThan(180);
		}
		if (clockMode === 'live') {
			const clockRegion = { left: 246, top: 6, width: 65, height: 20 };
			const firstClock = await frame.clone().extract(clockRegion).raw().toBuffer();
			const { stdout: oneSecondLater } = await runGraphicsProcess(ffmpeg, [
				'-v', 'error', '-i', file, '-ss', '1.2', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-',
			], { encoding: 'buffer' });
			const laterClock = await sharp(oneSecondLater).extract(clockRegion).raw().toBuffer();
			expect(Math.max(...firstClock)).toBeGreaterThan(180);
			expect(laterClock.equals(firstClock)).toBe(false);
		}
		if (weatherMode !== 'none') {
			const sampleFps = 8;
			const pixels = 180 * 84;
			const { stdout: weatherFrames } = await runGraphicsProcess(ffmpeg, [
				'-v', 'error', '-i', file, '-vf', `fps=${sampleFps},crop=180:84:70:48,format=gray`, '-f', 'rawvideo', '-',
			], { encoding: 'buffer', timeout: 10_000 });
			const frames = Array.from({ length: weatherFrames.length / pixels }, (_, index) => weatherFrames.subarray(index * pixels, (index + 1) * pixels));
			const visible = (data: Buffer) => data.some(value => value > data[0]! + 30);
			// The timed forecast can still be on its opening fade when the playlist starts.
			const [opening, ...laterFrames] = weatherMode === 'forecast'
				? frames.slice(Math.ceil(forecastFadeMs * sampleFps / 1_000)).filter(visible) : frames;
			expect(opening && visible(opening)).toBe(true);
			expect(laterFrames.some(data => data.some((value, index) => Math.abs(value - opening![index]!) > 20))).toBe(true);
		}
		if (withCustom) {
			const firstImage = await frame.clone().extract({ left: 48, top: 160, width: 2, height: 2 }).raw().toBuffer();
			if (withCustom === 'interval') {
				expect(firstImage[0]).toBeGreaterThan(170);
				expect(firstImage[1]).toBeLessThan(80);
				expect(firstImage[2]).toBeLessThan(80);
			}

			const seen = new Set<string>();
			const colors = new Set<string>();
			await expect.poll(async () => {
				for (const name of await readdir(path.dirname(file))) {
					if (!name.endsWith('.ts') || name.startsWith('._') || seen.has(name)) {
						continue;
					}
					const { stdout: pixels } = await runGraphicsProcess(ffmpeg, [
						'-v', 'error', '-i', path.join(path.dirname(file), name), '-vf', 'fps=2,crop=2:2:48:160,format=rgb24',
						'-f', 'rawvideo', '-',
					], { encoding: 'buffer', timeout: 5_000 }).catch(() => ({ stdout: Buffer.alloc(0) }));
					if (pixels.length) {
						seen.add(name);
					}
					for (let index = 0; index < pixels.length; index += 12) {
						const [red, green, blue] = pixels.subarray(index, index + 3);
						if (red! > 170 && green! < 80 && blue! < 80) {
							if (!colors.has('red')) {
								console.info(`First decoded HLS frame with the Custom Layer: ${Math.round(performance.now() - started)} ms`);
							}
							colors.add('red');
						}
						if (green! > 170 && red! < 80 && blue! < 80) {
							colors.add('green');
						}
					}
				}
				return [...colors].sort();
			}, { timeout: withCustom === 'periodic' ? 36_000 : 50_000, interval: 500 })
				.toEqual(withCustom === 'periodic' ? ['red'] : ['green', 'red']).catch(error => {
					throw new Error(JSON.stringify({ issue: custom?.issue(channel.id), worker: workerLogs.slice(-12) }, null, 2), { cause: error });
				});
		}

		const folder = sync.playoutFolder(channel.id);
		const files = (await readdir(folder)).filter(filename => filename.endsWith('.json') && !filename.startsWith('._'));
		const documents = await Promise.all(files.map(async filename => JSON.parse(await readFile(path.join(folder, filename), 'utf8'))));
		expect(documents.some(document => document.items.some((item: { id: string; graphics?: unknown[] }) =>
			item.id.startsWith(primary.id) && item.graphics?.length))).toBe(true);
		if (withCustom === 'periodic') {
			expect(sync.consumerActive(channel.id)).toBe(true);
		}
		else {
			await expect.poll(() => sync.consumerProgress(channel.id), { timeout: 8000 }).toBeTypeOf('number');
		}
		expect((await concurrent).map(result => result.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
		if (withCustom) {
			const image = sharp(await preview);
			const { width, height } = await image.metadata();
			const [red, green, blue] = await image.extract({
				left: Math.round(width * 0.15), top: Math.round(height * 0.90), width: 1, height: 1,
			}).raw().toBuffer();
			expect(blue).toBeGreaterThan(Math.max(red!, green!) + 140);
		}
	}
	finally {
		await playback?.close();
		await clock?.close();
		await weather?.close();
		await custom?.close();
		customRuntime?.close();
		database.close();
		await rm(root, { recursive: true, force: true });
	}
}, 75_000);
