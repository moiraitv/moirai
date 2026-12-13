import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Temporal } from '@js-temporal/polyfill';
import sharp from 'sharp';
import { z } from 'zod';
import { DEFAULT_WEATHER_REFRESH_MINUTES, graphicsDocumentSchema, MOCK_WEATHER_SOURCE, resolveGraphicsGeometry, sampleWeatherView, usesLocalDaylight, weatherDate, weatherGraphicRevision, weatherPresentationSchema, weatherView, type Channel, type WeatherArtworkPlacement, type WeatherView } from '@moirai/shared';
import type { EtvCanvasGraphicsLayer, EtvLocalCanvasGraphicsLayer, EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import { publishGraphicsFile } from './assets.js';
import { apngFrameChunks, pngChunk } from './apng.js';
import { canvasReadAheadMs, remainingCanvasLeadMs, waitForCanvasFrame } from './canvas-pacing.js';
import { clipGraphicsCanvasPng, graphicsCanvasCrop, graphicsCanvasPlacement, graphicsCanvasVisibleSize } from './canvas-placement.js';
import type { GraphicsSnapshots } from './snapshots.js';
import { outputGeometry, type GraphicsPrimary } from './transforms.js';
import { loadWeatherArt, rasterWeather, WeatherAnimationCache, weatherArtworkFrames, weatherArtworkLayout, weatherLoopFrameMs, WeatherRasterCache, type WeatherComponent } from './weather-art.js';
import { WeatherRasters } from './weather-rasters.js';
import { weatherAppearance, weatherOpacity, type WeatherDemand, type WeatherDemandCoordinator, type WeatherLayer, type WeatherPosterDemand } from '../weather/demand.js';
import { solarDay } from '../weather/solar.js';
import { graphicsTiming } from './render.js';

/** Longest supported weather stream duration, including a DST-lengthened day. */
const maxDuration = 26 * 60 * 60 * 1_000;
/** Larger regions use fewer poses, and regions above full HD retain static artwork. */
const fullCadencePixels = 1280 * 720;
/** Largest region eligible for condition animation during playout. */
const animatedPixels = 1920 * 1080;
/** Readings need a freshness check without duplicating the artwork cadence. */
const readingsFrameMs = 500;
/** Separate broadcast readings from decorative condition animation. */
const weatherComponents = ['readings', 'artwork'] as const;
/** Share the first projection between the two input opens of one seekable worker pass. */
const componentOpenLease = { durationMs: 5_000, entries: 128 } as const;
/** Maximum width or height of one weather raster. */
const maxRasterDimension = 4096;
/** Limit the first wait for a poster at a new reading or fade level. */
const posterWaitMs = 1_500;
/** Bound the combined and per-pose waits for decorative artwork. */
const motionWait = { windowMs: 500, totalMs: 60, poseMs: 30 } as const;
/** Bound foreground-independent projections and spread retry work for a failed prefetch. */
const posterPrefetch = { candidates: 32, retryMs: 30_000 } as const;
/** Retain a small working set for one deterministic sample. */
const sampleCacheBytes = 4 * 1024 * 1024;
/** A minimal fully transparent frame used between appearances. */
const transparentPixel = sharp({ create: { width: 2, height: 2, channels: 4, background: '#00000000' } }).png().toBuffer();

/** Bound the authenticated stream descriptor to one item and one region. */
const descriptorSchema = z.object({
	layer: z.unknown(), start: z.number().int(), finish: z.number().int(),
	width: z.number().int().min(2).max(maxRasterDimension), height: z.number().int().min(2).max(maxRasterDimension),
	crop: graphicsCanvasCrop.optional(),
	resumeFrom: z.number().int().optional(),
	readAheadMs: z.number().int().positive().optional(),
	appearanceOrigin: z.number().int().optional(),
	component: z.enum(weatherComponents).optional(), windowFinish: z.number().int().optional(),
}).strict().refine(value => {
	const visible = graphicsCanvasVisibleSize(value);
	return value.finish > value.start && value.finish - value.start <= maxDuration && visible.width >= 2 && visible.height >= 2;
});
/** Verified item and raster size carried by the loopback URL. */
type WeatherDescriptor = z.infer<typeof descriptorSchema> & { layer: WeatherLayer };
/** A local sample uses fixture readings and can wait for every pose to finish. */
type WeatherFrameSettings = WeatherDescriptor & { sample?: true };
/** A continuous frame schedule segment at one cadence. */
interface FrameSpan {
	start: number;
	finish: number;
	step: number;
}

/** Place an even-aligned region using the same geometry as the editor box. */
async function region(layer: WeatherLayer, video: Channel['video'], primary: GraphicsPrimary | undefined, probe: string) {
	const { frame, content } = await outputGeometry(video, primary, layer.withinSource, probe);
	const geometry = resolveGraphicsGeometry([layer], new Map(), frame, content).get(layer.id);
	if (!geometry || !layer.opacity) {
		return null;
	}
	const { bounds } = geometry;
	const width = Math.min(maxRasterDimension, bounds.width);
	const height = Math.min(maxRasterDimension, bounds.height);
	const x = Math.round((bounds.x + (bounds.width - width) / 2) / 2) * 2;
	const y = Math.round((bounds.y + (bounds.height - height) / 2) / 2) * 2;
	return graphicsCanvasPlacement(frame, { x, y, width, height });
}

/** Compute the number of APNG frames without allocating one record per frame. */
function spans(demand: WeatherDemand, start: number, finish: number, step: number, rampStep = step): FrameSpan[] {
	const schedule: FrameSpan[] = [];
	let cursor = start;
	while (cursor < finish) {
		const appearance = weatherAppearance(demand, cursor);
		if (!appearance || appearance.start > cursor) {
			const end = Math.min(finish, appearance?.start ?? finish);
			schedule.push({ start: cursor, finish: end, step: 2_000 });
			cursor = end;
			continue;
		}

		// Start a new sampling span at each ramp boundary so the full-opacity hold stays intact.
		const fadeInEnd = appearance.origin + appearance.fade;
		const fadeOutStart = appearance.end - appearance.fade;
		const boundary = cursor < fadeInEnd ? fadeInEnd : cursor < fadeOutStart ? fadeOutStart : appearance.finish;
		const end = Math.min(finish, appearance.finish, boundary);
		const inRamp = appearance.fade && (cursor < fadeInEnd || cursor >= fadeOutStart);
		const visibleStep = inRamp ? appearance.fade < rampStep ? Math.ceil(appearance.fade / 2) : rampStep : step;
		schedule.push({ start: cursor, finish: end, step: visibleStep });
		cursor = end;
	}
	return schedule;
}

/** Previews and prewarmed posters can spend longer on each raster stage. */
const preparedRasterSeconds = 3;
/** Bound the total weather preparation time across all layers in a gallery sample. */
const weatherSampleBudgetMs = 10_000;

/** Render a deterministic sample still at the same position as a live weather canvas. */
export async function prepareWeatherStill(
	layer: WeatherLayer,
	instant: number,
	opacity: number,
	video: Channel['video'],
	primary: GraphicsPrimary | undefined,
	probe: string,
	snapshots: GraphicsSnapshots,
	serverTimeZone: string,
): Promise<EtvMediaGraphicsLayer | null> {
	const box = await region(layer, video, primary, probe);
	if (!box || !opacity) {
		return null;
	}
	const assets = await loadWeatherArt(false);
	const sample = sampleWeatherView(layer.weather, instant, false, serverTimeZone);
	const key = createHash('sha256').update(JSON.stringify([weatherGraphicRevision, layer.weather, sample, box.width, box.height, opacity, ...(box.crop ? [box.crop] : [])])).digest('hex');
	const file = await snapshots.use(key + '.png', async destination => {
		const png = await rasterWeather(layer.weather, sample, box.width, box.height, assets, null, opacity / 100, { timeoutSeconds: preparedRasterSeconds });
		await publishGraphicsFile(destination, await clipGraphicsCanvasPng(png, box));
	});
	return { kind: 'media', source: { source_type: 'local', path: file }, location: 'top_left', within_source_content: false,
		opacity_percent: 100, horizontal_margin_percent: box.x * 100 / box.frame.width, vertical_margin_percent: box.y * 100 / box.frame.height };
}

/** Find the first instant of the next local day, including daylight saving transitions. */
function nextLocalDay(at: number, zone: string): number {
	return Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone).add({ days: 1 }).startOfDay().epochMilliseconds;
}

/** Read cached products synchronously and optionally report fallback transitions. */
type WeatherFrameCache = Pick<WeatherDemandCoordinator, 'read' | 'revision'> & Partial<Pick<WeatherDemandCoordinator, 'reportUnavailable' | 'refreshInterval'>>;

/** One raster at its authored animation phase and quantized fade level. */
interface WeatherPose {
	frame: number | null;
	opacity: number;
}

/** Dimensions, readings and style are fixed while rendering these poses. */
type PaintWeather = (pose: WeatherPose) => Promise<Buffer>;

/** Wait within one connection's budget while the shared raster job can finish independently. */
async function waitForRaster(raster: Promise<Buffer | undefined>, milliseconds: number, signal: AbortSignal): Promise<Buffer | undefined> {
	const timer = new AbortController();
	try {
		return await Promise.race([raster, delay(milliseconds, undefined, {
			ref: false, signal: AbortSignal.any([signal, timer.signal]),
		}).catch(() => undefined)]);
	}
	finally {
		timer.abort();
	}
}

/** Track the optional pose currently being prepared for this stream. */
interface PendingWeatherMotion {
	posterKey: string;
	key: string;
	elapsed: number;
	result: Promise<Buffer | undefined>;
}

/** Keep fallback pixels local and bound animation waits so FFmpeg can continue working ahead. */
class LiveWeatherFrames {
	private viewKey: string | undefined;
	private readonly waited = new Set<number>();
	private missedPoster = false;
	private last: { key: string; png: Buffer; elapsed: number } | undefined;
	private latestMotion: LiveWeatherFrames['last'];
	private motion: PendingWeatherMotion | undefined;
	private appearance = 0;
	private openingStill = false;
	private phaseOffset: number | undefined;
	private motionWindow = -1;
	private remainingMotionWait: number = motionWait.totalMs;

	constructor(private readonly rasters: WeatherRasters, private readonly signal: AbortSignal) {}

	/** Allow a new appearance to try a poster again after a failed render. */
	startAppearance(): void {
		this.waited.clear();
		this.missedPoster = false;
		this.last = undefined;
		this.latestMotion = undefined;
		this.openingStill = false;
		this.phaseOffset = undefined;
		this.appearance++;
	}

	/** Send ready pixels and give decorative poses a small share of the encoding budget. */
	async paint(
		key: string,
		pose: WeatherPose,
		next: (WeatherPose & { elapsed: number; fullOpacity: boolean }) | undefined,
		paint: PaintWeather,
		elapsed: number,
		fullOpacity: boolean,
		loopFrames: number,
		firstMotionFrame: number,
	): Promise<Buffer | undefined> {
		if (key !== this.viewKey) {
			this.viewKey = key;
			this.startAppearance();
		}
		const posterKey = weatherPosterKey(key, pose.opacity);
		const nominalFrame = pose.frame;
		// A cold appearance holds pose zero until its adjacent sampled pose can take over.
		if (nominalFrame !== null && this.phaseOffset === undefined && !this.openingStill) {
			if (this.rasters.get('motion', posterKey + ':' + nominalFrame)) {
				this.phaseOffset = 0;
			}
			else {
				this.openingStill = true;
			}
		}
		if (nominalFrame !== null) {
			pose = { ...pose, frame: this.openingStill ? fullOpacity && this.last ? firstMotionFrame : null
				: (nominalFrame + (this.phaseOffset ?? 0) + loopFrames) % loopFrames };
		}
		const motionKey = pose.frame === null ? undefined : posterKey + ':' + pose.frame;
		const readyPose = motionKey === undefined ? undefined : this.rasters.get('motion', motionKey);
		const previous = this.last?.key === posterKey ? this.last : undefined;
		const completed = this.latestMotion;
		const reusable = !this.openingStill && completed?.key === posterKey && completed.elapsed <= elapsed && completed.elapsed > (previous?.elapsed ?? -1)
			? completed : previous;
		let png = readyPose ?? reusable?.png ?? this.rasters.get('poster', posterKey);
		let exactMotion = Boolean(readyPose);
		let displayedAt = readyPose || !reusable ? elapsed : reusable.elapsed;
		const pendingPoster = png ? undefined
			: this.rasters.request('poster', posterKey, this.signal, () => paint({ ...pose, frame: null }));

		if (!png && pendingPoster && !this.missedPoster && !this.waited.has(pose.opacity)) {
			this.waited.add(pose.opacity);
			png = await waitForRaster(pendingPoster, posterWaitMs, this.signal);
			this.missedPoster = !png;
		}
		else if (png) {
			this.missedPoster = false;
		}

		// Keep motion optional even when several consecutive rasters miss their deadlines.
		const window = Math.floor(elapsed / motionWait.windowMs);
		if (window !== this.motionWindow) {
			this.motionWindow = window;
			this.remainingMotionWait = motionWait.totalMs;
		}
		const motionWaitMs = fullOpacity ? Math.min(motionWait.poseMs, this.remainingMotionWait) : 0;
		if (previous && !readyPose && motionKey !== undefined && motionWaitMs >= 1) {
			const began = performance.now();
			const deadline = began + motionWaitMs;
			const waiting = this.motion;
			if (!this.openingStill && waiting?.posterKey === posterKey && waiting.key !== motionKey) {
				const late = await waitForRaster(waiting.result, motionWaitMs, this.signal);
				if (late && waiting.elapsed > displayedAt) {
					png = late;
					displayedAt = waiting.elapsed;
				}
			}
			const remaining = deadline - performance.now();
			if (remaining >= 1) {
				const pending = this.motion ?? this.queueMotion(posterKey, motionKey, elapsed, () => paint(pose));
				if (pending?.key === motionKey) {
					const exact = await waitForRaster(pending.result, remaining, this.signal);
					if (exact) {
						png = exact;
						exactMotion = true;
						displayedAt = elapsed;
					}
				}
			}
			this.remainingMotionWait -= performance.now() - began;
		}

		// Once the adjacent pose appears, let its phase advance from this output frame.
		if (this.openingStill && nominalFrame !== null && exactMotion) {
			this.phaseOffset = firstMotionFrame - nominalFrame;
			this.openingStill = false;
		}

		// Prepare a following pose while the reader processes the current pixels.
		if (png && !this.motion && next && next.frame !== null) {
			const frame = this.openingStill ? next.fullOpacity ? firstMotionFrame : null : (next.frame + (this.phaseOffset ?? 0) + loopFrames) % loopFrames;
			if (frame !== null) {
				const nextPosterKey = weatherPosterKey(key, next.opacity);
				const nextKey = nextPosterKey + ':' + frame;
				if (!this.rasters.get('motion', nextKey)) {
					this.queueMotion(nextPosterKey, nextKey, next.elapsed, () => paint({ ...next, frame }));
				}
			}
		}
		this.last = png ? { key: posterKey, png, elapsed: displayedAt } : undefined;
		return png;
	}

	/** Join or start one optional pose while the shared raster queue reserves space for posters. */
	private queueMotion(posterKey: string, key: string, elapsed: number, render: () => Promise<Buffer>): PendingWeatherMotion | undefined {
		const pending = this.rasters.request('motion', key, this.signal, render);
		if (pending) {
			const appearance = this.appearance;
			this.motion = { posterKey, key, elapsed, result: pending.then(png => {
				if (png && this.appearance === appearance) {
					this.latestMotion = { key: posterKey, png, elapsed };
				}
				return png;
			}).finally(() => {
				this.motion = undefined;
			}) };
		}
		return this.motion;
	}
}

/** Fingerprint settings and dimensions that affect raster output across playback windows. */
function weatherStyleKey({ layer, width, height, component, crop }: WeatherFrameSettings): string {
	return JSON.stringify([weatherGraphicRevision, weatherPresentationSchema.parse(layer.weather), width, height, component, crop]);
}

/** Include readings and attribution in the shared raster identity. */
function weatherViewKey(style: string, serializedView: string): string {
	return createHash('sha256').update(style).update(serializedView).digest('base64url');
}

/** Keep prewarmed and live poster requests on the same encoded frame. */
function weatherPosterKey(view: string, opacity: number): string {
	return view + ':' + opacity;
}

/** Share loaded cutouts and bounded raster work across one sample or live renderer. */
async function createWeatherFrames(serverTimeZone?: string, coordinator?: WeatherFrameCache, rasters?: WeatherRasters, animation?: WeatherAnimationCache) {
	const assets = await loadWeatherArt();
	const cache = new WeatherRasterCache();
	const retryPosters = new Map<string, number>();
	const componentOpens = new Map<string, { component: WeatherComponent; expires: number; selected: ReturnType<typeof select> }>();
	let warming: { key: string; controller: AbortController } | undefined;

	/** Project a snapshot until its data, local date, or solar lighting changes. */
	function select(settings: WeatherFrameSettings, at: number, cached?: ReturnType<WeatherDemandCoordinator['read']>) {
		const weather = settings.layer.weather;
		if (!settings.sample) {
			cached ??= coordinator?.read(weather, at);
		}
		const mock = weather.source === MOCK_WEATHER_SOURCE;
		const snapshot = cached?.snapshot;
		const solarForDate = snapshot?.localSolar ? (date: string) => solarDay(date, snapshot.zone, weather.location) : undefined;
		const view = settings.sample || mock ? sampleWeatherView(weather, at, false, serverTimeZone)
			: cached && weatherView(weather, cached.snapshot, at, cached.stale, serverTimeZone, cached.refreshMinutes, solarForDate);
		if (!view) {
			return undefined;
		}
		const recheckAt = cached?.recheckAt ?? settings.finish;
		const timed = settings.layer.timing.mode !== 'always';
		const holds = timed || settings.windowFinish !== undefined;
		let nextProjectionAt = holds && recheckAt > at && (solarForDate || view.mode === 'forecast' && timed)
			? nextLocalDay(at, view.zone ?? 'UTC') : Infinity;
		if (holds && recheckAt > at && snapshot && solarForDate && usesLocalDaylight(snapshot, view.mode)) {
			const { sunrise, sunset } = solarForDate(weatherDate(at, snapshot.zone));
			nextProjectionAt = Math.min(
				nextProjectionAt,
				sunrise !== undefined && sunrise > at ? sunrise : Infinity,
				sunset !== undefined && sunset > at ? sunset : Infinity,
			);
		}
		return { view, cached, recheckAt, nextProjectionAt };
	}

	/** Capture the latest cached view at encode time and share it with the paired input. */
	function selectWindow(settings: WeatherFrameSettings, start: number, finish: number): ReturnType<typeof select> {
		const component = settings.component!;
		const key = JSON.stringify([settings.layer, settings.width, settings.height, settings.crop, start, finish]);
		const now = performance.now();
		const prior = componentOpens.get(key);
		if (prior && prior.expires > now && prior.component !== component) {
			componentOpens.delete(key);
			return prior.selected;
		}
		const selected = select(settings, start);
		componentOpens.delete(key);
		if (componentOpens.size >= componentOpenLease.entries) {
			componentOpens.delete(componentOpens.keys().next().value!);
		}
		componentOpens.set(key, { component, selected, expires: now + componentOpenLease.durationMs });
		return selected;
	}

	/** Ignore temperature and label changes when they leave the artwork and its bounds unchanged. */
	function artworkFor(settings: WeatherFrameSettings, view: WeatherView): WeatherArtworkPlacement[] | undefined {
		if (settings.component === 'artwork') {
			return weatherArtworkLayout(settings.layer.weather, view, settings.width, settings.height, assets);
		}
	}

	/** Render the same pixels for live and prewarmed posters within their native budgets. */
	async function renderPose(settings: WeatherFrameSettings, view: WeatherView, { frame, opacity }: WeatherPose, artwork?: WeatherArtworkPlacement[], ahead = false): Promise<Buffer> {
		const { layer, width, height, sample, component } = settings;
		const png = await rasterWeather(layer.weather, view, width, height, assets, frame, opacity, {
			cache,
			...(animation && { animation }),
			...(component && { component }),
			...(artwork && { artwork }),
			// Sharp takes whole seconds. Let a shared poster finish within the consumer's finer deadline.
			timeoutSeconds: sample || ahead ? preparedRasterSeconds : frame === null ? Math.ceil(posterWaitMs / 1_000) : 1,
		});
		return clipGraphicsCanvasPng(png, settings);
	}

	/** Give opening posters first use of the idle slot, then prepare the requested artwork. */
	function preparePosters(
		targets: WeatherPosterDemand[],
		canStart: boolean,
		now: number,
		revisit?: (at: number) => void,
	): Promise<Buffer | undefined> | undefined {
		if (!rasters || !canStart && targets.length) {
			return undefined;
		}

		// Prioritize the earliest full-opacity frame for each authored layout and size.
		const styles = new Set<string>();
		const needed = new Map<string, () => Promise<Buffer>>();
		const loops = new Map<Buffer, Set<number>>();
		for (const { demand, at } of targets) {
			const settings = { ...demand, ...demand.size };
			const pose = weatherPose(at, at, 1, settings.layer.opacity, 0);
			const style = weatherStyleKey(settings);
			const selection = style + ':' + pose.opacity;
			if (styles.has(selection)) {
				continue;
			}
			styles.add(selection);
			const selected = select(settings, at);
			const view = selected?.view;
			if (view) {
				for (const changeAt of [selected.recheckAt, selected.nextProjectionAt]) {
					if (changeAt > at && changeAt < demand.finish) {
						revisit?.(changeAt);
					}
				}
				const parts: readonly (WeatherComponent | undefined)[] = demand.components ? weatherComponents : [undefined];
				for (const component of parts) {
					const part = component ? { ...settings, component } : settings;
					const artwork = artworkFor(part, view);
					if (artwork?.length === 0) {
						continue;
					}
					const key = weatherPosterKey(weatherViewKey(weatherStyleKey(part), JSON.stringify(artwork ?? view)), pose.opacity);
					needed.set(key, () => renderPose(part, view, pose, artwork, true));
				}
				if (settings.width * settings.height <= animatedPixels) {
					const placements = weatherArtworkLayout(settings.layer.weather, view, settings.width, settings.height, assets);
					for (const placement of placements) {
						const source = assets.get(placement.name)?.loop;
						if (source) {
							const sizes = loops.get(source) ?? new Set<number>();
							sizes.add(Math.max(1, Math.round(placement.size)));
							loops.set(source, sizes);
						}
					}
				}
			}
			if (styles.size >= posterPrefetch.candidates) {
				break;
			}
		}

		// Leave demanded posters resident and discard an obsolete speculative completion.
		rasters.discardPrefetched(new Set(needed.keys()));
		animation?.retainDemand(loops);
		if (warming && !needed.has(warming.key)) {
			warming.controller.abort();
		}
		if (!canStart || warming) {
			return undefined;
		}
		for (const [key, render] of needed) {
			if (rasters.hasPoster(key)) {
				continue;
			}
			const retry = retryPosters.get(key) ?? -Infinity;
			if (retry > now) {
				revisit?.(retry);
				continue;
			}
			const controller = new AbortController();
			const pending = rasters.prefetch(key, controller.signal, render);
			if (pending) {
				warming = { key, controller };
				return pending.finally(() => {
					warming = undefined;
					if (!controller.signal.aborted && !rasters.hasPoster(key)) {
						retryPosters.delete(key);
						retryPosters.set(key, now + posterPrefetch.retryMs);
						if (retryPosters.size > posterPrefetch.candidates) {
							retryPosters.delete(retryPosters.keys().next().value!);
						}
					}
				});
			}
		}
		for (const [source, sizes] of loops) {
			for (const size of sizes) {
				const pending = rasters.prefetchArtwork(() => animation?.prepare(source, size));
				if (pending) {
					return pending.then(() => undefined);
				}
			}
		}
	}

	/** Stream ready pixels and reuse readings within a timed appearance until their cache deadline. */
	async function* frames(settings: WeatherFrameSettings, start: number, finish: number, signal: AbortSignal, activeStreams = 0) {
		const { layer, sample, component } = settings;
		const { width, height } = graphicsCanvasVisibleSize(settings);
		const demand = { start: settings.start, finish: settings.finish, layer, appearanceOrigin: settings.appearanceOrigin };
		const presentation = layer.weather.presentation;
		// The APNG header needs the full frame count before the first pose is available.
		const pixels = settings.width * settings.height;
		const fullCadence = pixels <= fullCadencePixels && (presentation.mode === 'current' || presentation.end - presentation.start < 4);
		const animate = component !== 'readings' && pixels <= animatedPixels && activeStreams <= 12;
		const artworkStep = weatherLoopFrameMs * (fullCadence ? 1 : 2);
		const staticStep = layer.timing.mode !== 'always' && pixels <= 1_000_000 ? weatherLoopFrameMs : 500;
		const step = component === 'readings' ? readingsFrameMs : animate || component === 'artwork' ? artworkStep : staticStep;
		const schedule = spans(demand, start, finish, step, component === 'readings' ? artworkStep : step);
		const empty = await transparentPixel;
		// Use the RGBA hold tile's IHDR format without encoding a full-size blank first.
		const header = Buffer.from(empty.subarray(16, 29));
		header.writeUInt32BE(width, 0);
		header.writeUInt32BE(height, 4);
		const animation = Buffer.alloc(8);
		animation.writeUInt32BE(schedule.reduce((count, span) => count + Math.ceil((span.finish - span.start) / span.step), 0));
		animation.writeUInt32BE(1, 4);
		yield empty.subarray(0, 8);
		yield pngChunk('IHDR', header);
		yield pngChunk('acTL', animation);
		const sequence = { next: 0 };
		let held = component ? selectWindow(settings, start, finish) : undefined;
		// A paired opening can legitimately have no data. Retry after one readings interval.
		const retainUntil = settings.windowFinish === undefined ? start + readingsFrameMs : held?.recheckAt ?? start + readingsFrameMs;
		let retained = component !== undefined;
		let wasUnavailable = false;
		let priorAppearance = NaN;
		let revision = coordinator?.revision;
		let priorWeather: string | undefined;
		let viewKey = '';
		let artwork: WeatherArtworkPlacement[] | undefined;
		let artworkSlot: WeatherArtworkPlacement | undefined;
		let loopFrames = 0;
		let displayed: Buffer | undefined;
		let clear: Buffer | undefined;
		const rendered = sample ? new Map<string, Buffer>() : undefined;
		let sampleBytes = 0;
		const live = rasters && new LiveWeatherFrames(rasters, signal);
		const styleKey = weatherStyleKey(settings);

		// Next may already have buffered up to this join. Spend only the remaining lead here,
		// opening immediately and pacing at real time if the buffer is already full.
		const began = performance.now();
		const readAheadMs = remainingCanvasLeadMs(start, settings.readAheadMs);
		for (const span of schedule) {
			for (let at = span.start; at < span.finish && !signal.aborted; at += span.step) {
				if (!sample && at - start > readAheadMs) {
					await waitForCanvasFrame(began + (at - start) - readAheadMs, signal);
				}
				const appearance = weatherAppearance(demand, at);
				const fade = appearance ? weatherOpacity(appearance, at) : 0;
				let png: Buffer | undefined;
				if (fade > 0 && appearance) {
					// Keep the snapshot stable while calendar and lighting changes can redraw it.
					if (priorAppearance !== appearance.origin) {
						live?.startAppearance();
					}
					retained &&= Math.min(retainUntil, held?.recheckAt ?? retainUntil) > at && revision === coordinator?.revision;
					if (!retained && (priorAppearance !== appearance.origin || held && held.recheckAt <= at || layer.timing.mode === 'always' || revision !== coordinator?.revision)) {
						held = undefined;
						revision = coordinator?.revision;
					}
					priorAppearance = appearance.origin;
					if (held && held.nextProjectionAt <= at) {
						held = select(settings, at, held.cached);
					}
					if (!retained) {
						held ??= select(settings, at);
					}
					const unavailable = !held && !sample && layer.weather.source !== MOCK_WEATHER_SOURCE;
					if (unavailable && !wasUnavailable && component !== 'artwork') {
						coordinator?.reportUnavailable?.(layer.weather, at);
					}
					wasUnavailable = unavailable;
					const view = held?.view ?? (layer.weather.unavailable === 'hide' ? undefined
						: { mode: presentation.mode, tiles: [], unavailable: true });
					if (view) {
						const weather = JSON.stringify(view);
						if (priorWeather !== weather) {
							rendered?.clear();
							sampleBytes = 0;
							priorWeather = weather;
							artwork = artworkFor(settings, view);
							if (presentation.mode === 'current' && artwork?.length === 1) {
								const placement = artwork[0]!;
								artworkSlot ??= placement;
								artwork = [{ ...artworkSlot, name: placement.name }];
							}
							viewKey = weatherViewKey(styleKey, artwork ? JSON.stringify(artwork) : weather);
							loopFrames = 0;
							for (const tile of view.tiles) {
								const condition = tile.readings?.condition;
								if (condition) {
									loopFrames = Math.max(loopFrames, weatherArtworkFrames(condition));
								}
							}
						}
						const origin = component === 'artwork' && presentation.mode === 'current' ? start : appearance.origin;
						const pose = weatherPose(at, origin, fade, layer.opacity, animate ? loopFrames : 0);
						const paint: PaintWeather = pose => renderPose(settings, view, pose, artwork);
						if (artwork?.length === 0) {
							png = undefined;
						}
						else if (rendered) {
							const key = pose.frame + ':' + pose.opacity;
							png = rendered.get(key);
							if (!png) {
								png = await paint(pose);
								if (rendered.size < Math.max(30, loopFrames) && sampleBytes + png.length <= sampleCacheBytes) {
									rendered.set(key, png);
									sampleBytes += png.length;
								}
							}
						}
						else if (live) {
							const nextAt = Math.min(span.finish, at + span.step);
							const nextFade = nextAt < finish ? weatherOpacity(appearance, nextAt) : 0;
							const next = pose.frame !== null && nextFade > 0
								? { ...weatherPose(nextAt, origin, nextFade, layer.opacity, loopFrames), elapsed: nextAt - start, fullOpacity: nextFade === 1 } : undefined;
							png = await live.paint(viewKey, pose, next, paint, at - start, fade === 1, loopFrames, artworkStep / weatherLoopFrameMs);
						}
					}
				}
				const hold = sequence.next > 0 && png === displayed;
				if (!hold && !png) {
					clear ??= await sharp({ create: { width, height, channels: 4, background: '#00000000' } }).png({ compressionLevel: 1 }).toBuffer();
				}
				yield* apngFrameChunks(hold ? empty : png ?? clear!, sequence, hold ? 2 : width, hold ? 2 : height, Math.min(span.step, span.finish - at), hold);
				displayed = png;
			}
		}
		yield pngChunk('IEND', Buffer.alloc(0));
	}
	return { frames, preparePosters };
}

/** Choose an artwork phase and alpha without rebasing either at a worker seek. */
function weatherPose(at: number, origin: number, fade: number, opacity: number, frames: number): WeatherPose {
	return {
		frame: frames ? Math.floor((at - origin) / weatherLoopFrameMs) % frames : null,
		opacity: Math.max(1, Math.round(fade * 12)) * opacity / 1_200,
	};
}

/** Prepare finite gallery canvases before starting Next so slow rasters cannot freeze a saved clip. */
export async function createWeatherSampleRenderer(serverTimeZone: string) {
	const { frames } = await createWeatherFrames(serverTimeZone);
	const signal = AbortSignal.timeout(weatherSampleBudgetMs);

	/** Write every pose to a disposable file using the same placement and timing as playout. */
	return async function prepareWeatherSample(
		layer: WeatherLayer,
		start: number,
		finish: number,
		video: Channel['video'],
		primary: GraphicsPrimary | undefined,
		probe: string,
		destination: string,
	): Promise<EtvLocalCanvasGraphicsLayer | null> {
		graphicsTiming(layer.timing, finish - start);
		const box = await region(layer, video, primary, probe);
		if (!box || !weatherAppearance({ start, finish, layer }, start)) {
			return null;
		}
		const { x, y, width, height, crop } = box;
		const canvas = Readable.from(frames({ layer, start, finish, width, height, crop, sample: true }, start, finish, signal));
		await pipeline(canvas, createWriteStream(destination), { signal }).catch(error => {
			if (signal.aborted) {
				throw Object.assign(new Error('Weather sample rendering timed out.'), { code: 'ETIMEDOUT' });
			}
			throw error;
		});
		return { kind: 'canvas', location: 'top_left', layout: { mode: 'region', origin: { x, y } },
			source: { source_type: 'local', path: destination } };
	};
}

/** Open a signed loopback weather renderer. Provider requests remain outside the frame path. */
export async function openGraphicsWeather(
	coordinator?: WeatherFrameCache & Pick<WeatherDemandCoordinator, 'warm'> & Partial<Pick<WeatherDemandCoordinator, 'wake'>>,
	serverTimeZone?: string,
) {
	const secret = randomBytes(32);
	const rasters = new WeatherRasters(() => coordinator?.wake?.());
	const animation = new WeatherAnimationCache();
	const { frames, preparePosters } = await createWeatherFrames(serverTimeZone, coordinator, rasters, animation);
	const active = new Set<AbortController>();
	let activeArtwork = 0;

	/** Sign a renderer descriptor without storing per-item sessions. */
	function signature(token: string): Buffer {
		return createHmac('sha256', secret).update(token).digest();
	}

	/** Recover a descriptor only from a locally signed path. */
	function parse(path: string): WeatherDescriptor | undefined {
		const match = /^\/weather\/([\w-]{1,4096})\.([a-f0-9]{64})$/u.exec(path);
		if (!match || !timingSafeEqual(signature(match[1]!), Buffer.from(match[2]!, 'hex'))) {
			return undefined;
		}
		const raw: unknown = JSON.parse(Buffer.from(match[1]!, 'base64url').toString());
		const settings = descriptorSchema.safeParse(raw).data;
		const layers = settings && graphicsDocumentSchema.safeParse({ version: 1, layers: [settings.layer] }).data?.layers;
		const layer = layers?.[0];
		return settings && layer?.kind === 'weather' ? { ...settings, layer } : undefined;
	}

	/** Issue an internal HTTP URL for one bounded canvas. */
	function uri(settings: WeatherDescriptor): string {
		const token = Buffer.from(JSON.stringify(settings)).toString('base64url');
		return 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/weather/' + token + '.' + signature(token).toString('hex');
	}

	const server = createServer((request, response) => {
		const settings = request.method === 'GET' ? parse(request.url ?? '') : undefined;
		const offset = Number(request.headers['x-etv-offset-ms']) + ((settings?.resumeFrom ?? settings?.start ?? 0) - (settings?.start ?? 0));
		const duration = Number(request.headers['x-etv-duration-ms']);
		if (!settings || !Number.isSafeInteger(offset) || offset < 0 || settings.start + offset >= settings.finish) {
			response.writeHead(404).end();
			return;
		}
		const start = settings.start + offset;
		const finish = Math.min(settings.windowFinish ?? settings.finish, start + (Number.isSafeInteger(duration) && duration > 0 ? duration : maxDuration));
		if (finish <= start) {
			response.writeHead(404).end();
			return;
		}
		const controller = new AbortController();
		active.add(controller);
		const drawsArtwork = settings.component !== 'readings';
		activeArtwork += Number(drawsArtwork);
		response.once('close', () => controller.abort());
		response.writeHead(200, { 'Content-Type': 'image/apng', 'Cache-Control': 'no-store' });
		response.flushHeaders();

		coordinator?.warm(settings, start);
		void pipeline(Readable.from(frames(settings, start, finish, controller.signal, activeArtwork)), response, { signal: controller.signal })
			.catch(() => response.destroy()).finally(() => {
				active.delete(controller);
				activeArtwork -= Number(drawsArtwork);
			});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});

	/** Publish a native alpha input without opening the source or waiting for weather data. */
	function canvas(settings: WeatherDescriptor, x: number, y: number): EtvCanvasGraphicsLayer {
		const { component } = settings;
		const visible = graphicsCanvasVisibleSize(settings);
		return { kind: 'canvas', location: 'top_left', layout: { mode: 'region', origin: { x, y } },
			source: { source_type: 'http', uri: uri(settings), reconnect: false, timeout_us: 5_000_000,
				probe_hint: { format_name: 'apng', video: [{ codec: 'apng', ...visible, pix_fmt: 'rgba', stream_index: 0,
					frame_rate: component === 'readings' ? '2/1' : '8/1' }] } } };
	}

	/** Resolve the one original region shared by combined and split playout inputs. */
	async function describe(layer: WeatherLayer, start: number, finish: number, video: Channel['video'], primary: GraphicsPrimary | undefined, probe: string, appearanceOrigin?: number) {
		graphicsTiming(layer.timing, finish - start, appearanceOrigin === undefined ? undefined : { start, origin: appearanceOrigin });
		if (finish - start <= maxDuration && weatherAppearance({ start, finish, layer, appearanceOrigin }, start)) {
			return region(layer, video, primary, probe);
		}
	}

	return {
		preparePosters,
		/** Describe an alpha region at a resolved position in one engine item. */
		async layer(layer: WeatherLayer, start: number, finish: number, video: Channel['video'], primary: GraphicsPrimary | undefined, probe: string, appearanceOrigin?: number, readySegmentCount?: number): Promise<EtvCanvasGraphicsLayer | null> {
			const box = await describe(layer, start, finish, video, primary, probe, appearanceOrigin);
			return box ? canvas({ layer, start, finish, appearanceOrigin, width: box.width, height: box.height, crop: box.crop,
				readAheadMs: canvasReadAheadMs(readySegmentCount) }, box.x, box.y) : null;
		},
		/** Give forecast artwork its own native canvas while sampling the authored fades together. */
		async layers(layer: WeatherLayer, start: number, finish: number, video: Channel['video'], primary: GraphicsPrimary | undefined, probe: string, appearanceOrigin?: number, readySegmentCount?: number) {
			const box = await describe(layer, start, finish, video, primary, probe, appearanceOrigin);
			if (!box) {
				return null;
			}
			const { x, y, width, height, crop } = box;
			const settings = { layer, start, finish, appearanceOrigin, width, height, crop, readAheadMs: canvasReadAheadMs(readySegmentCount) };
			const size = { width, height, crop };
			const current = layer.weather.presentation.mode === 'current';
			const refreshable = current && layer.timing.mode === 'always' && width * height <= fullCadencePixels;
			const forecast = !current && width * height <= animatedPixels;
			if (!refreshable && !forecast) {
				return { canvases: [canvas(settings, x, y)], size };
			}
			const interval = refreshable ? (layer.weather.source === MOCK_WEATHER_SOURCE ? DEFAULT_WEATHER_REFRESH_MINUTES * 60_000
				: coordinator?.refreshInterval?.(layer.weather.source)) : undefined;
			return { canvases: weatherComponents.map(component => canvas({ ...settings, component }, x, y)), interval, size };
		},
		/** Carry the original schedule through a seek, or omit weather outside the bounded pass. */
		resume(layer: EtvCanvasGraphicsLayer, offset: number, finish = Infinity, refreshWindow = false): EtvCanvasGraphicsLayer | null | undefined {
			const settings = parse(new URL(layer.source.uri).pathname);
			if (!settings || offset < 0) {
				return undefined;
			}
			const windowStart = settings.start + offset;
			if (!weatherAppearance({ ...settings, finish: Math.min(settings.finish, finish) }, windowStart)) {
				return null;
			}
			const windowFinish = settings.component && refreshWindow ? Math.min(finish, settings.finish) : settings.windowFinish;
			return windowStart === (settings.resumeFrom ?? settings.start) && windowFinish === settings.windowFinish ? layer
				: { ...layer, source: { ...layer.source, uri: uri({ ...settings, resumeFrom: windowStart, windowFinish }) } };
		},
		/** Close consumers before releasing the loopback socket. */
		async close(): Promise<void> {
			for (const controller of active) {
				controller.abort();
			}
			preparePosters([], false, Date.now());
			rasters.close();
			animation.close();
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}

/** Loopback weather canvas service used by playout. */
export type GraphicsWeather = Awaited<ReturnType<typeof openGraphicsWeather>>;
