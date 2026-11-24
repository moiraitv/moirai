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
import { graphicsDocumentSchema, MOCK_WEATHER_SOURCE, resolveGraphicsGeometry, sampleWeatherView, weatherGraphicRevision, weatherPresentationSchema, weatherView, type Channel, type WeatherView } from '@moirai/shared';
import type { EtvCanvasGraphicsLayer, EtvLocalCanvasGraphicsLayer, EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import { publishGraphicsFile } from './assets.js';
import { apngFrameChunks, pngChunk } from './apng.js';
import type { GraphicsSnapshots } from './snapshots.js';
import { outputGeometry, type GraphicsPrimary } from './transforms.js';
import { loadWeatherArt, rasterWeather, weatherArtworkFrames, weatherLoopFrameMs, WeatherRasterCache } from './weather-art.js';
import { WeatherRasters } from './weather-rasters.js';
import { weatherAppearance, weatherOpacity, type WeatherDemand, type WeatherDemandCoordinator, type WeatherLayer, type WeatherPosterDemand } from '../weather/demand.js';
import { graphicsTiming } from './render.js';

/** Longest supported weather stream duration, including a DST-lengthened day. */
const maxDuration = 26 * 60 * 60 * 1_000;
/** Larger regions use fewer poses, and regions above full HD retain static artwork. */
const fullCadencePixels = 1280 * 720;
/** Largest region eligible for condition animation during playout. */
const animatedPixels = 1920 * 1080;
/** Maximum width or height of one weather raster. */
const maxRasterDimension = 4096;
/** Limit the first wait for a poster at a new reading or fade level. */
const posterWaitMs = 1_500;
/** Let motion catch up during fast reads, with a small aggregate wait per interval of output. */
const motionWait = { intervalMs: 500, budgetMs: 30 } as const;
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
	resumeFrom: z.number().int().optional(),
}).strict().refine(value => value.finish > value.start && value.finish - value.start <= maxDuration);
/** Verified item and raster size carried by the loopback URL. */
type WeatherDescriptor = z.infer<typeof descriptorSchema> & { layer: WeatherLayer };
/** A local sample uses fixture readings and can wait for every pose to finish. */
type WeatherFrameSettings = WeatherDescriptor & { sample?: true };
/** A continuous frame schedule segment, paced by the consumer. */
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
	const x = Math.max(0, Math.round((bounds.x + (bounds.width - width) / 2) / 2) * 2);
	const y = Math.max(0, Math.round((bounds.y + (bounds.height - height) / 2) / 2) * 2);
	if (width < 2 || height < 2 || x >= frame.width || y >= frame.height) {
		return null;
	}
	return { frame, x, y, width, height };
}

/** Compute the number of APNG frames without allocating one record per frame. */
function spans(demand: WeatherDemand, start: number, finish: number, step: number): FrameSpan[] {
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
		const visibleStep = inRamp && appearance.fade < step ? Math.ceil(appearance.fade / 2) : step;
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
	const key = createHash('sha256').update(JSON.stringify([weatherGraphicRevision, layer.weather, sample, box.width, box.height, opacity])).digest('hex');
	const file = await snapshots.use(key + '.png', async destination => {
		const png = await rasterWeather(layer.weather, sample, box.width, box.height, assets, null, opacity / 100, { timeoutSeconds: preparedRasterSeconds });
		await publishGraphicsFile(destination, png);
	});
	return { kind: 'media', source: { source_type: 'local', path: file }, location: 'top_left', within_source_content: false,
		opacity_percent: 100, horizontal_margin_percent: box.x * 100 / box.frame.width, vertical_margin_percent: box.y * 100 / box.frame.height };
}

/** Find the first instant of the next local day, including daylight saving transitions. */
function nextForecastDay(at: number, zone: string): number {
	return Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone).add({ days: 1 }).startOfDay().epochMilliseconds;
}

/** Read cached products synchronously and optionally report fallback transitions. */
type WeatherFrameCache = Pick<WeatherDemandCoordinator, 'read' | 'revision'> & Partial<Pick<WeatherDemandCoordinator, 'reportUnavailable'>>;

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
	private motion: PendingWeatherMotion | undefined;
	private motionInterval = -1;
	private remainingMotionWait: number = motionWait.budgetMs;

	constructor(private readonly rasters: WeatherRasters, private readonly signal: AbortSignal) {}

	/** Allow a new appearance to try a poster again after a failed render. */
	startAppearance(): void {
		this.waited.clear();
		this.missedPoster = false;
		this.last = undefined;
	}

	/** Send ready pixels immediately at an opening and let later frames catch up within their budget. */
	async paint(key: string, pose: WeatherPose, next: (WeatherPose & { elapsed: number }) | undefined, paint: PaintWeather, elapsed: number, fullOpacity: boolean): Promise<Buffer | undefined> {
		if (key !== this.viewKey) {
			this.viewKey = key;
			this.startAppearance();
		}
		const posterKey = weatherPosterKey(key, pose.opacity);
		const motionKey = pose.frame === null ? undefined : posterKey + ':' + pose.frame;
		const readyPose = motionKey === undefined ? undefined : this.rasters.get('motion', motionKey);
		const previous = this.last?.key === posterKey ? this.last : undefined;
		let png = readyPose ?? previous?.png ?? this.rasters.get('poster', posterKey);
		let displayedAt = readyPose || !previous ? elapsed : previous.elapsed;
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

		// A fast reader can consume a whole appearance before a native pose finishes. Spend
		// a small wall-time allowance per media interval after the opening pixels have gone out.
		const interval = Math.floor(elapsed / motionWait.intervalMs);
		if (interval !== this.motionInterval) {
			this.motionInterval = interval;
			this.remainingMotionWait = motionWait.budgetMs;
		}
		if (previous && !readyPose && motionKey !== undefined && fullOpacity && this.remainingMotionWait >= 1) {
			const waiting = this.motion;
			if (waiting?.posterKey === posterKey && waiting.key !== motionKey) {
				const late = await this.waitForMotion(waiting.result);
				if (late && waiting.elapsed > displayedAt) {
					png = late;
					displayedAt = waiting.elapsed;
				}
			}
			if (this.remainingMotionWait >= 1) {
				const pending = this.motion ?? this.queueMotion(posterKey, motionKey, elapsed, () => paint(pose));
				if (pending?.key === motionKey) {
					const exact = await this.waitForMotion(pending.result);
					if (exact) {
						png = exact;
						displayedAt = elapsed;
					}
				}
			}
		}

		// Prepare a following pose while the reader processes the current pixels.
		if (png && this.remainingMotionWait >= 1 && !this.motion && next && next.frame !== null) {
			const nextPosterKey = weatherPosterKey(key, next.opacity);
			const nextKey = nextPosterKey + ':' + next.frame;
			if (!this.rasters.get('motion', nextKey)) {
				this.queueMotion(nextPosterKey, nextKey, next.elapsed, () => paint(next));
			}
		}
		this.last = png ? { key: posterKey, png, elapsed: displayedAt } : undefined;
		return png;
	}

	/** Join or start one optional pose while the shared raster queue reserves space for posters. */
	private queueMotion(posterKey: string, key: string, elapsed: number, render: () => Promise<Buffer>): PendingWeatherMotion | undefined {
		const pending = this.rasters.request('motion', key, this.signal, render);
		if (pending) {
			this.motion = { posterKey, key, elapsed, result: pending.finally(() => {
				this.motion = undefined;
			}) };
		}
		return this.motion;
	}

	/** Charge only elapsed waiting time, leaving fast renders room to fill additional poses. */
	private async waitForMotion(result: Promise<Buffer | undefined>): Promise<Buffer | undefined> {
		const began = performance.now();
		const png = await waitForRaster(result, this.remainingMotionWait, this.signal);
		this.remainingMotionWait -= performance.now() - began;
		return png;
	}
}

/** Fingerprint settings and dimensions that affect raster output across playback windows. */
function weatherStyleKey({ layer, width, height }: WeatherFrameSettings): string {
	return JSON.stringify([weatherGraphicRevision, weatherPresentationSchema.parse(layer.weather), width, height]);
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
async function createWeatherFrames(serverTimeZone?: string, coordinator?: WeatherFrameCache, rasters?: WeatherRasters) {
	const assets = await loadWeatherArt();
	const cache = new WeatherRasterCache();
	const retryPosters = new Map<string, number>();
	let warming: { key: string; controller: AbortController } | undefined;

	/** Project a cached snapshot or sample and time its next refresh or forecast date change. */
	function select(settings: WeatherFrameSettings, at: number, cached?: ReturnType<WeatherDemandCoordinator['read']>) {
		const weather = settings.layer.weather;
		if (!settings.sample) {
			cached ??= coordinator?.read(weather, at);
		}
		const mock = weather.source === MOCK_WEATHER_SOURCE;
		const view = settings.sample || mock ? sampleWeatherView(weather, at, false, serverTimeZone)
			: cached && weatherView(weather, cached.snapshot, at, cached.stale, serverTimeZone, cached.refreshMinutes);
		if (!view) {
			return undefined;
		}
		const recheckAt = cached?.recheckAt ?? settings.finish;
		const nextDayAt = view.mode === 'forecast' && settings.layer.timing.mode !== 'always' && recheckAt > at
			? nextForecastDay(at, view.zone ?? 'UTC') : Infinity;
		return { view, cached, recheckAt, nextDayAt };
	}

	/** Render the same pixels for live and prewarmed posters within their native budgets. */
	function renderPose({ layer, width, height, sample }: WeatherFrameSettings, view: WeatherView, { frame, opacity }: WeatherPose, ahead = false): Promise<Buffer> {
		return rasterWeather(layer.weather, view, width, height, assets, frame, opacity, {
			cache,
			// Sharp takes whole seconds. Let a shared poster finish within the consumer's finer deadline.
			timeoutSeconds: sample || ahead ? preparedRasterSeconds : frame === null ? Math.ceil(posterWaitMs / 1_000) : 1,
		});
	}

	/** Refresh the set of useful posters and start at most one speculative render. */
	function preparePosters(targets: WeatherPosterDemand[], canStart: boolean, now: number): Promise<Buffer | undefined> | undefined {
		if (!rasters || !canStart && targets.length) {
			return undefined;
		}

		// Prioritize the earliest full-opacity frame for each authored layout and size.
		const styles = new Set<string>();
		const needed = new Map<string, () => Promise<Buffer>>();
		for (const { demand, at } of targets) {
			const settings = { ...demand, ...demand.size };
			const pose = weatherPose(at, at, 1, settings.layer.opacity, 0);
			const style = weatherStyleKey(settings);
			const selection = style + ':' + pose.opacity;
			if (styles.has(selection)) {
				continue;
			}
			styles.add(selection);
			const view = select(settings, at)?.view;
			if (view) {
				const key = weatherPosterKey(weatherViewKey(style, JSON.stringify(view)), pose.opacity);
				needed.set(key, () => renderPose(settings, view, pose, true));
			}
			if (styles.size >= posterPrefetch.candidates) {
				break;
			}
		}

		// Leave demanded posters resident and discard an obsolete speculative completion.
		rasters.discardPrefetched(new Set(needed.keys()));
		if (warming && !needed.has(warming.key)) {
			warming.controller.abort();
		}
		if (!canStart || warming) {
			return undefined;
		}
		for (const [key, render] of needed) {
			if (rasters.hasPoster(key) || (retryPosters.get(key) ?? -Infinity) > now) {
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
	}

	/** Stream ready pixels and reuse readings within a timed appearance until their cache deadline. */
	async function* frames(settings: WeatherFrameSettings, start: number, finish: number, signal: AbortSignal, activeStreams = 0) {
		const { layer, width, height, sample } = settings;
		const demand = { start: settings.start, finish: settings.finish, layer };
		const presentation = layer.weather.presentation;
		// The APNG header needs the full frame count before the first pose is available.
		const pixels = width * height;
		const fullCadence = pixels <= fullCadencePixels && (presentation.mode === 'current' || presentation.end - presentation.start < 4);
		const animate = pixels <= animatedPixels && activeStreams <= 12;
		const step = animate ? weatherLoopFrameMs * (fullCadence ? 1 : 2)
			: layer.timing.mode !== 'always' && pixels <= 1_000_000 ? weatherLoopFrameMs : 500;
		const schedule = spans(demand, start, finish, step);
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
		let held: ReturnType<typeof select>;
		let wasUnavailable = false;
		let priorAppearance = NaN;
		let revision = coordinator?.revision;
		let priorWeather: string | undefined;
		let viewKey = '';
		let loopFrames = 0;
		let displayed: Buffer | undefined;
		let clear: Buffer | undefined;
		const rendered = sample ? new Map<string, Buffer>() : undefined;
		let sampleBytes = 0;
		const live = rasters && new LiveWeatherFrames(rasters, signal);
		const styleKey = weatherStyleKey(settings);

		for (const span of schedule) {
			for (let at = span.start; at < span.finish && !signal.aborted; at += span.step) {
				const appearance = weatherAppearance(demand, at);
				const fade = appearance ? weatherOpacity(appearance, at) : 0;
				let png: Buffer | undefined;
				if (fade > 0 && appearance) {
					// Keep readings stable within their appearance until the next refresh or date change.
					if (priorAppearance !== appearance.origin) {
						live?.startAppearance();
					}
					if (priorAppearance !== appearance.origin || held && held.recheckAt <= at || layer.timing.mode === 'always' || revision !== coordinator?.revision) {
						held = undefined;
						priorAppearance = appearance.origin;
						revision = coordinator?.revision;
					}
					if (held && held.nextDayAt <= at) {
						held = select(settings, at, held.cached);
					}
					held ??= select(settings, at);
					const unavailable = !held && !sample && layer.weather.source !== MOCK_WEATHER_SOURCE;
					if (unavailable && !wasUnavailable) {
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
							viewKey = weatherViewKey(styleKey, weather);
							loopFrames = 0;
							for (const tile of view.tiles) {
								const condition = tile.readings?.condition;
								if (condition) {
									loopFrames = Math.max(loopFrames, weatherArtworkFrames(condition));
								}
							}
						}
						const pose = weatherPose(at, appearance.origin, fade, layer.opacity, animate ? loopFrames : 0);
						const paint: PaintWeather = pose => renderPose(settings, view, pose);
						if (rendered) {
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
								? { ...weatherPose(nextAt, appearance.origin, nextFade, layer.opacity, loopFrames), elapsed: nextAt - start } : undefined;
							png = await live.paint(viewKey, pose, next, paint, at - start, fade === 1);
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
		const { x, y, width, height } = box;
		const canvas = Readable.from(frames({ layer, start, finish, width, height, sample: true }, start, finish, signal));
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
export async function openGraphicsWeather(coordinator?: WeatherFrameCache & Pick<WeatherDemandCoordinator, 'warm'>, serverTimeZone?: string) {
	const secret = randomBytes(32);
	const rasters = new WeatherRasters();
	const { frames, preparePosters } = await createWeatherFrames(serverTimeZone, coordinator, rasters);
	const active = new Set<AbortController>();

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
		const finish = Math.min(settings.finish, start + (Number.isSafeInteger(duration) && duration > 0 ? duration : maxDuration));
		const controller = new AbortController();
		active.add(controller);
		response.once('close', () => controller.abort());
		response.writeHead(200, { 'Content-Type': 'image/apng', 'Cache-Control': 'no-store' });
		response.flushHeaders();

		coordinator?.warm(settings, start);
		void pipeline(Readable.from(frames(settings, start, finish, controller.signal, active.size)), response, { signal: controller.signal })
			.catch(() => response.destroy()).finally(() => active.delete(controller));
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});

	return {
		preparePosters,
		/** Describe an alpha region at a resolved position in one engine item. */
		async layer(layer: WeatherLayer, start: number, finish: number, video: Channel['video'], primary: GraphicsPrimary | undefined, probe: string): Promise<EtvCanvasGraphicsLayer | null> {
			graphicsTiming(layer.timing, finish - start);
			if (finish - start > maxDuration || !weatherAppearance({ start, finish, layer }, start)) {
				return null;
			}
			const box = await region(layer, video, primary, probe);
			if (!box) {
				return null;
			}
			const { x, y, width, height } = box;
			return { kind: 'canvas', location: 'top_left', layout: { mode: 'region', origin: { x, y } },
				source: { source_type: 'http', uri: uri({ layer, start, finish, width, height }), reconnect: false, timeout_us: 5_000_000,
					probe_hint: { format_name: 'apng', video: [{ codec: 'apng', width, height, pix_fmt: 'rgba', stream_index: 0, frame_rate: '8/1' }] } } };
		},
		/** Carry the original schedule through a seek, or omit weather outside the bounded pass. */
		resume(layer: EtvCanvasGraphicsLayer, offset: number, finish = Infinity): EtvCanvasGraphicsLayer | null | undefined {
			const settings = parse(new URL(layer.source.uri).pathname);
			if (!settings || offset < 0) {
				return undefined;
			}
			const windowStart = settings.start + offset;
			if (!weatherAppearance({ ...settings, finish: Math.min(settings.finish, finish) }, windowStart)) {
				return null;
			}
			return windowStart === (settings.resumeFrom ?? settings.start) ? layer
				: { ...layer, source: { ...layer.source, uri: uri({ ...settings, resumeFrom: windowStart }) } };
		},
		/** Close consumers before releasing the loopback socket. */
		async close(): Promise<void> {
			for (const controller of active) {
				controller.abort();
			}
			preparePosters([], false, Date.now());
			rasters.close();
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}

/** Loopback weather canvas service used by playout. */
export type GraphicsWeather = Awaited<ReturnType<typeof openGraphicsWeather>>;
