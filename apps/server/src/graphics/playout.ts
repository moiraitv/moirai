import type { GraphicsWeather } from './weather.js';
import type { CustomGraphicsCanvas } from './custom-canvas.js';
import { weatherAppearance, type WeatherDemand } from '../weather/demand.js';
import type { ExternalMediaService } from '../media/external-media-service.js';
import type { DisplayedVideoGeometry } from '../media/video-geometry.js';
import { GraphicsClockSizeError, prepareClockStill, type GraphicsClock } from './clock.js';
import { graphicsContextKey } from './context.js';
import { validateEtvDocument, type EtvCanvasGraphicsLayer, type EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import { emptyGraphicsContext, graphicsAnchoredStart, graphicsRenderLayers, hasGraphicsTransform, MOCK_WEATHER_SOURCE, type Channel, type GraphicsContext, type GraphicsSize } from '@moirai/shared';
import { graphicsDimensions } from './dimensions.js';
import type { PreparedGraphicsPresets } from '../repository/graphics.js';
import { graphicsAssignmentsForSegment, graphicsPreparationBudget, isGraphicsEligible, type GraphicsSegment } from './segments.js';
import { GraphicsSnapshotBusyError, type GraphicsSnapshots } from './snapshots.js';
import { graphicsContexts, graphicsTiming, needsGraphicsContext, prepareGraphicsLayer } from './render.js';
import { GraphicsAttachmentBoundsUnavailable, outputGeometry, transformedGraphics } from './transforms.js';
import { crossesGraphicsRamp, seekableGraphicsRamp } from './seekable-ramp.js';
import { externalPlayoutSegmentId } from '../playback/external-media-reference.js';
import type { RemoteVideoGeometry } from '../playback/audio-selection.js';
import type { RemoteMediaPublishOptions } from '../playback/playout-output.js';
import { GRAPHICS_FADE_BUDGET_WARNING, publishGraphicsChunks, type GraphicsPlayoutItem } from './playout-chunks.js';
import type { PublishedRtspGraphics } from './rtsp-playout.js';
import { segmentTransitionTiming } from './segment-transitions.js';

/** A schema-validated document emitted by the scheduling worker. */
interface PlayoutDocument {
	items: GraphicsPlayoutItem[];
}

/** Documents and existing resource leases needed to publish their prepared graphics. */
interface DecoratedPlayout {
	files: Map<string, string>;
	issue?: string;
	retry: boolean;
	used: Map<string, number>;
	rtspSizes: Map<string, GraphicsSize>;
	rtspGraphics: Map<string, PublishedRtspGraphics>;
	weatherDemands: WeatherDemand[];
	customCanvases: Map<string, EtvCanvasGraphicsLayer[]>;
}

/** Return the remaining graphics preparation budget, including any live promotion. */
function remainingBudget(started: number, live: () => boolean): number {
	return (live() ? graphicsPreparationBudget.live : graphicsPreparationBudget.background) - (performance.now() - started);
}

/** Yield publication when graphics work cannot finish within the active tune budget. */
async function prepareWithinBudget<T>(
	started: number,
	live: () => boolean,
	prepare: () => Promise<T>,
): Promise<T | undefined> {
	if (remainingBudget(started, live) <= 0) {
		return undefined;
	}

	const work = prepare();
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<undefined>(resolve => {
				timer = setInterval(() => {
					if (remainingBudget(started, live) <= 0) {
						resolve(undefined);
					}
				}, 15);
				timer.unref();
			}),
		]);
	}
	finally {
		clearInterval(timer);
	}
}

/** Decorate local playout items without changing the scheduler or its worker protocol. */
export async function decorateGraphics(
	root: string,
	presets: PreparedGraphicsPresets,
	channel: Channel,
	segments: GraphicsSegment[],
	files: Map<string, string>,
	live: () => boolean,
	snapshots: GraphicsSnapshots,
	ffprobe = 'ffprobe',
	timeZone = 'UTC',
	clock?: Pick<GraphicsClock, 'layer'> & Partial<Pick<GraphicsClock, 'resume'>>,
	contexts?: Map<string, GraphicsContext>,
	weather?: Pick<GraphicsWeather, 'layer'> & Partial<Pick<GraphicsWeather, 'layers' | 'resume'>>,
	weatherAvailable: (source: string) => boolean = source => source === MOCK_WEATHER_SOURCE,
	externalGeometry?: ExternalMediaService['graphicsGeometry'],
	remote?: RemoteMediaPublishOptions,
	remoteVideoGeometry?: RemoteVideoGeometry,
	custom?: Pick<CustomGraphicsCanvas, 'layer' | 'resume'>,
	keepFrom = Date.now(),
): Promise<DecoratedPlayout> {
	const started = performance.now();
	let issue: string | undefined;
	let retry = false;
	const segmentById = new Map(segments.map(segment => [segment.id, segment]));
	const renderPresets = new Map([...presets].map(([id, { document, assets }]) => [id, { layers: graphicsRenderLayers(document.layers), assets }]));
	const output = new Map<string, string>();
	const weatherDemands: WeatherDemand[] = [];
	const weatherIntervals = new Map<string, number>();
	const customCanvases = new Map<string, EtvCanvasGraphicsLayer[]>();
	const used = new Map<string, number>();
	const rtspAssets = new Set<string>();
	const now = Date.now();
	const resolved = new Map<string, EtvMediaGraphicsLayer | null>();
	const externalDimensions = new Map<string, DisplayedVideoGeometry | undefined>();
	let scheduleOnly: Map<string, GraphicsContext> | undefined;

	const documents = [...files].map(([filename, json]) => ({ filename, document: JSON.parse(json) as PlayoutDocument }));
	const candidates = documents.flatMap(({ filename, document }) => document.items
		.filter(item => Date.parse(item.finish) > keepFrom).map(item => ({ filename, item })))
		.sort((left, right) => Number(Date.parse(left.item.finish) <= now) - Number(Date.parse(right.item.finish) <= now));
	for (const { filename, item } of candidates) {
		// Physical parts and daily clips append their identifiers to the original segment ID.
		const suffix = /:\d{4}-\d{2}-\d{2}(?::(\d+))?$/u.exec(item.id);
		const segmentId = externalPlayoutSegmentId(item.id) ?? item.id.slice(0, suffix?.index);
		const segment = segmentById.get(segmentId);
		if (!segment || !isGraphicsEligible(segment)) {
			continue;
		}
		const indexedGeometry = item.source?.source_type === 'http' && remoteVideoGeometry?.get(segment.id)?.[Number(suffix?.[1] ?? 0)];
		const primary = item.source?.path
			? { path: item.source.path, streamIndex: item.tracks?.video?.stream_index ?? null }
			: indexedGeometry ? { geometry: indexedGeometry } : undefined;
		const start = Date.parse(item.start);
		const finish = Date.parse(item.finish);
		const preparedContext = contexts?.get(graphicsContextKey(segment, start));
		const duration = finish - start;
		for (const assignment of graphicsAssignmentsForSegment(channel, segment)) {
			const transition = assignment.edge && segmentTransitionTiming(
				segment,
				assignment.edge,
				Boolean(segment.transitions?.enter && segment.transitions?.leave),
				start,
				finish,
			);
			if (assignment.edge && !transition) {
				continue;
			}
			const preset = renderPresets.get(assignment.id);
			if (!preset) {
				issue ??= 'An assigned graphics preset or its assets are unavailable';
				continue;
			}
			if (!preset.layers.length) {
				continue;
			}
			const needsLabels = assignment.text && preset.layers.some(needsGraphicsContext);
			const context = preparedContext ?? (needsLabels && !contexts
				? (scheduleOnly ??= graphicsContexts(channel, segments, timeZone)).get(segment.id) : undefined) ?? emptyGraphicsContext(channel);
			const labelsDelayed = needsLabels && contexts !== undefined && !preparedContext;
			const layers = labelsDelayed ? preset.layers.filter(layer => !needsGraphicsContext(layer)) : preset.layers;
			if (labelsDelayed) {
				retry = true;
				issue ??= 'Graphics guide labels are still being prepared';
			}
			const probe = channel.ffprobePath ?? ffprobe;
			const transformed = transformedGraphics(root, layers, preset.assets, context, snapshots, channel.video, primary, channel.ffmpegPath, probe);
			const nativeSize = channel.video.width == null || channel.video.height == null;
			const sourcePlacement = nativeSize || (channel.video.scalingMode === 'scale_and_pad' && layers.some(layer => layer.withinSource));
			for (const configured of layers) {
				const layer = transition ? { ...configured, timing: transition.timing } : configured;
				if (layer.hidden || (layer.kind === 'text' && !assignment.text)) {
					continue;
				}
				let origin = transition ? transition.origin : undefined;
				if (layer.timing.mode === 'once' && layer.timing.anchor) {
					origin = graphicsAnchoredStart(layer.timing, segment.timingBounds ?? {});
					if (origin === undefined || origin >= finish || origin + layer.timing.hold + 2 * layer.timing.fade <= start) {
						continue;
					}
				}
				if (layer.kind === 'custom') {
					if (!layer.opacity) {
						continue;
					}
					if (!preparedContext) {
						retry = true;
						issue ??= 'Custom Layer program context is still being prepared.';
						continue;
					}
					try {
						let canvasPrimary = primary;
						if (!canvasPrimary && segment.programId && segment.externalSourceType
							&& (nativeSize || layer.withinSource && channel.video.scalingMode === 'scale_and_pad')) {
							const key = `${segment.externalSourceType}:${segment.programId}`;
							if (!externalDimensions.has(key)) {
								externalDimensions.set(key, externalGeometry?.(segment.programId, segment.externalSourceType));
							}
							const geometry = externalDimensions.get(key);
							canvasPrimary = geometry && { geometry };
							if (!geometry && nativeSize) {
								issue ??= 'The Custom Layer is waiting for the external feed’s video dimensions.';
								continue;
							}
						}
						const canvas = custom && await prepareWithinBudget(started, live, () =>
							custom.layer(layer, channel, preparedContext, start, finish, canvasPrimary, probe, origin));
						if (canvas) {
							(item.graphics ??= []).push(canvas);
							const canvases = customCanvases.get(filename) ?? [];
							canvases.push(canvas);
							customCanvases.set(filename, canvases);
						}
						else if (!canvas && canvas !== null) {
							retry ||= Boolean(custom);
							issue ??= 'A Custom Layer is still being prepared.';
						}
					}
					catch {
						issue ??= 'A Custom Layer could not be prepared. Check its placement in Graphics.';
					}
					continue;
				}
				if (layer.kind === 'weather') {
					if (!layer.opacity) {
						continue;
					}
					try {
						graphicsTiming(layer.timing, duration, origin === undefined ? undefined : { start, origin });
						// Keep the assignment discoverable so restoring credentials can republish it.
						const demand: WeatherDemand = { start, finish, layer, ...(origin === undefined ? {} : { appearanceOrigin: origin }) };
						weatherDemands.push(demand);
						if (!weatherAvailable(layer.weather.source)) {
							issue ??= 'A weather source is missing or needs credentials. Check Settings → Data Sources.';
							if (layer.weather.unavailable === 'hide') {
								continue;
							}
						}
						if (!weatherAppearance(demand, start)) {
							continue;
						}
						let weatherPrimary = primary;
						const { programId, externalSourceType } = segment;
						if (!weatherPrimary && programId && externalSourceType
							&& (nativeSize || (layer.withinSource && channel.video.scalingMode === 'scale_and_pad'))) {
							const key = `${externalSourceType}:${programId}`;
							if (!externalDimensions.has(key)) {
								externalDimensions.set(key, externalGeometry?.(programId, externalSourceType));
							}
							const geometry = externalDimensions.get(key);
							if (geometry) {
								weatherPrimary = { geometry };
							}
							else if (nativeSize) {
								issue ??= 'The weather overlay is waiting for the external feed’s video dimensions.';
								continue;
							}
						}
						const prepared = weather && await prepareWithinBudget(
							started,
							live,
							async () => {
								if (weather.layers) {
									return weather.layers(layer, start, finish, channel.video, weatherPrimary, probe, origin, channel.readySegmentCount);
								}
								const canvas = await weather.layer(layer, start, finish, channel.video, weatherPrimary, probe, origin, channel.readySegmentCount);
								return canvas ? { canvases: [canvas], interval: undefined, size: undefined } : null;
							},
						);
						if (prepared) {
							(item.graphics ??= []).push(...prepared.canvases);
							const { width, height } = prepared.canvases[0]!.source.probe_hint.video[0]!;
							demand.size = prepared.size ?? { width, height };
							if (prepared.canvases.length > 1) {
								demand.components = true;
							}
							if (prepared.interval !== undefined) {
								weatherIntervals.set(item.id, Math.min(weatherIntervals.get(item.id) ?? Infinity, prepared.interval));
							}
						}
						else if (prepared === undefined) {
							retry ||= Boolean(weather);
							issue ??= 'The weather overlay is still being prepared.';
						}
					}
					catch {
						issue ??= 'The weather overlay could not be prepared.';
					}
					continue;
				}
				if (layer.kind === 'clock' && !transition) {
					if (remainingBudget(started, live) <= 0) {
						retry = true;
						issue ??= 'Some graphics are still being prepared';
						continue;
					}

					try {
						if (!clock) {
							throw new Error('Clock renderer unavailable');
						}
						const prepare = () => clock.layer(layer, Date.parse(item.start), duration, channel.video, primary, probe, channel.readySegmentCount);
						const needsProbe = !channel.video.width || !channel.video.height
							|| (layer.withinSource && channel.video.scalingMode === 'scale_and_pad');
						const canvas = needsProbe ? await prepareWithinBudget(started, live, prepare) : await prepare();
						if (canvas === undefined) {
							retry = true;
							issue ??= 'Some graphics are still being prepared';
						}
						if (canvas) {
							(item.graphics ??= []).push(canvas);
						}
					}
					catch (error) {
						issue ??= error instanceof GraphicsClockSizeError ? error.message : 'The live clock could not be prepared.';
					}
					continue;
				}
				try {
					const timing = graphicsTiming(layer.timing, duration, origin === undefined ? undefined : { start, origin });
					const advanced = hasGraphicsTransform(layer) || (nativeSize && layer.width !== undefined);
					const transitionClock = layer.kind === 'clock' && transition;
					const key = JSON.stringify([assignment.id, layer.id, transitionClock ? transitionClock.boundary : null,
						layer.kind === 'text' || (advanced && layer.attachment) ? context : null,
						sourcePlacement && (advanced || transitionClock) ? primary : null]);
					if (!resolved.has(key)) {
						const artwork = { ...layer, timing: { mode: 'always' } as const };
						const prepared = await prepareWithinBudget(
							started,
							live,
							() => layer.kind === 'clock' && transition
								? prepareClockStill(layer, transition.boundary, timeZone, channel.video, primary, probe, snapshots)
								: advanced ? transformed(artwork, duration) : prepareGraphicsLayer(root, artwork, preset.assets, context, duration, snapshots, channel.video, probe, channel.ffmpegPath),
						);
						if (prepared === undefined) {
							retry = true;
							issue ??= 'Some graphics are still being prepared';
							continue;
						}
						resolved.set(key, prepared);
					}
					const graphics = resolved.get(key);
					if (graphics) {
						if (timing && origin !== undefined && layer.timing.mode === 'once' && item.source?.source_type !== 'dynamic'
							&& crossesGraphicsRamp(layer.timing, start - origin)) {
							const remaining = origin + 2 * layer.timing.fade + layer.timing.hold - start;
							try {
								const canvas = await prepareWithinBudget(started, live, async () => {
									let placement = primary;
									if (!placement && segment.programId && segment.externalSourceType
										&& (nativeSize || graphics.within_source_content && channel.video.scalingMode === 'scale_and_pad')) {
										const externalKey = `${segment.externalSourceType}:${segment.programId}`;
										if (!externalDimensions.has(externalKey)) {
											externalDimensions.set(externalKey, externalGeometry?.(segment.programId, segment.externalSourceType));
										}
										const geometry = externalDimensions.get(externalKey);
										placement = geometry && { geometry };
									}
									const output = await outputGeometry(channel.video, placement, graphics.within_source_content, probe);
									return seekableGraphicsRamp({ ...graphics, timing }, output, start, duration, remaining, snapshots, channel.ffmpegPath, probe);
								});
								if (canvas === null) {
									continue;
								}
								if (canvas) {
									(item.graphics ??= []).push(canvas);
									used.set(canvas.source.path, Math.max(used.get(canvas.source.path) ?? 0, finish));
									continue;
								}
								retry = true;
								issue ??= 'A graphics fade is still being prepared.';
							}
							catch (error) {
								retry ||= error instanceof GraphicsSnapshotBusyError;
								issue ??= 'A graphics fade could not be prepared for the video transition.';
							}
						}
						(item.graphics ??= []).push(timing ? { ...graphics, timing } : graphics);
						const file = graphics.source.path;
						used.set(file, Math.max(used.get(file) ?? 0, finish));
						if (timing?.fade_ms && item.source?.source_type === 'dynamic') {
							rtspAssets.add(file);
						}
					}
				}
				catch (error) {
					retry ||= error instanceof GraphicsSnapshotBusyError;
					issue ??= error instanceof GraphicsSnapshotBusyError ? 'Some graphics are still being prepared'
						: error instanceof GraphicsAttachmentBoundsUnavailable ? error.message
							: 'An overlay could not be prepared. Check its assets and template in Graphics.';
				}
			}
		}
	}
	// Record intrinsic sizes within the existing budget so mid-ramp RTSP tunes can skip a filtered probe.
	const rtspSizes = new Map<string, GraphicsSize>();
	for (const file of rtspAssets) {
		const size = await prepareWithinBudget(started, live, () => graphicsDimensions(file, /\.(?:mkv|mp4|webm)$/iu.test(file), channel.ffprobePath ?? ffprobe)
			.catch(() => null));
		if (size === undefined) {
			retry = true;
			break;
		}
		if (size?.width && size.height) {
			rtspSizes.set(file, size);
		}
	}

	// Split only after the complete native overlay stack and its original context are known.
	const rtspGraphics = new Map<string, PublishedRtspGraphics>();
	const publication = { rtsp: rtspGraphics, sizes: rtspSizes, subtitleMode: channel.subtitleMode, ...(remote && { remote }),
		...(clock?.resume && { clock: { resume: clock.resume } }),
		...(weather?.resume && { weather: { resume: weather.resume } }),
		...(custom && { custom: { resume: custom.resume } }) };
	for (const { filename, document } of documents) {
		const items = document.items.flatMap(item => {
			const result = publishGraphicsChunks(item, publication, weatherIntervals.get(item.id));
			if (result.omitted) {
				issue = GRAPHICS_FADE_BUDGET_WARNING;
			}
			return result.items;
		});
		const published = { ...document, items };
		validateEtvDocument('playout', published);
		output.set(filename, `${JSON.stringify(published, null, 2)}\n`);
	}
	return { files: output, used, rtspSizes, rtspGraphics, weatherDemands, customCanvases, retry, ...(issue ? { issue } : {}) };
}
