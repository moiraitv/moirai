import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { BUILTIN_ENCODING_PROFILES, CHANNEL_STARTUP_SEGMENTS, resolveGraphicsGeometry, type Channel, type GraphicsContext } from '@moirai/shared';
import { ETV_HLS_SEGMENT_MS, type EtvCanvasGraphicsLayer, type EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import { DeadlineWakeup } from '../deadline-wakeup.js';
import { CustomGraphicsError } from '../repository/custom-graphics.js';
import { weatherAppearance, weatherOpacity, type WeatherAppearance } from '../weather/demand.js';
import { apngFrameChunks, pngChunk } from './apng.js';
import { publishGraphicsFile } from './assets.js';
import { clipGraphicsCanvasPng, graphicsCanvasPlacement, graphicsCanvasVisibleSize, type GraphicsCanvasSize } from './canvas-placement.js';
import { CustomGraphicsRefreshes, customCanvasLeadMs, customGraphicsHorizon, type CustomGraphicsImage, type CustomGraphicsTarget } from './custom-refresh.js';
import type { CustomGraphicsRuntime } from './custom-runtime.js';
import { graphicsTiming } from './render.js';
import type { GraphicsSnapshots } from './snapshots.js';
import { outputGeometry, type GraphicsPrimary } from './transforms.js';
import { WeatherRasters } from './weather-rasters.js';

/** Placement stored in preset YAML. */
type CustomLayer = CustomGraphicsTarget['layer'];
/** Signed canvas configuration without program metadata, script source, or secrets. */
type Descriptor = Omit<CustomGraphicsTarget, 'context' | 'cursor' | 'readAheadMs' | 'idle'> & GraphicsCanvasSize & { initialLead: number; resumeFrom?: number };
/** A range sampled at a constant cadence, bounded by an appearance or fade edge. */
interface Span {
	start: number;
	finish: number;
	step: number;
}

/** Retain the current region even when its encoded PNG is too large for the shared poster cache. */
interface CanvasPose {
	key: string;
	png: Buffer | undefined;
	pending?: Promise<Buffer | undefined>;
	failed?: true;
}

/** Retain a published placement and cancel unused speculative fitted pixels when it leaves the window. */
interface WarmPlacement {
	target: CustomGraphicsTarget;
	controller: AbortController;
	release: () => void;
}

/** Bound each engine input to the same window used by Weather. */
const maxDuration = 26 * 60 * 60 * 1000;
/** Bound the backing raster independently of the guest SVG's intrinsic size. */
const canvasRasterLimits = {
	axis: 4096,
	pixels: Math.max(...BUILTIN_ENCODING_PROFILES.map(({ video }) => (video.width ?? 0) * (video.height ?? 0))),
};
/** Bound prepared contexts while reserving a quarter of capacity for imminent playback. */
const contextLimit = { count: 8_192, bytes: 32 * 1024 * 1024, grace: 60_000, futureShare: 0.75 } as const;
/** Bound the first-image wait so an unavailable endpoint cannot stall the tune. */
const openingWaitMs = 1_500;
/** Back off after a failed or oversized optional fit while its appearance is still relevant. */
const fitRetryMs = 30_000;
/** Coalesce densely spaced placement deadlines within the former warming cadence. */
const placementWakeSpacingMs = 1_000;
/** A tiny transparent delta can repeat the previous image without resending it. */
const transparentTile = sharp({ create: { width: 2, height: 2, channels: 4, background: '#00000000' } }).png().toBuffer();

/** Resolve a bounded even-aligned rectangle with the same positioning as the preset editor. */
async function customRegion(layer: CustomLayer, video: Channel['video'], primary: GraphicsPrimary | undefined, probe: string) {
	const { frame, content } = await outputGeometry(video, primary, layer.withinSource, probe);
	const bounds = resolveGraphicsGeometry([layer], new Map(), frame, content).get(layer.id)?.bounds;
	if (!bounds) {
		return undefined;
	}
	const { width, height } = bounds;
	if (width > canvasRasterLimits.axis || height > canvasRasterLimits.axis || width * height > canvasRasterLimits.pixels) {
		throw new CustomGraphicsError('The Custom Layer placement exceeds the canvas size limit.');
	}
	return graphicsCanvasPlacement(frame, { width, height, x: Math.round(bounds.x / 2) * 2, y: Math.round(bounds.y / 2) * 2 });
}

/** Center intrinsic pixels in the placement without stretching the authored SVG. */
async function regionPng(png: Buffer, size: GraphicsCanvasSize, opacity: number): Promise<Buffer> {
	const fitted = await sharp(png).resize(size.width, size.height, { fit: 'contain', background: '#00000000' })
		.linear([1, 1, 1, opacity], [0, 0, 0, 0]).timeout({ seconds: 1 }).png({ compressionLevel: 1, adaptiveFiltering: true }).toBuffer();
	return clipGraphicsCanvasPng(fitted, size);
}

/** Sample fades on the same cadence for live frames and fitted opening pixels. */
function fadeStep(fade: number): number {
	return Math.min(125, Math.ceil(fade / 2));
}

/** Find the first authored frame with nonzero opacity. */
function openingFade(appearance: WeatherAppearance): number {
	return weatherOpacity(appearance, appearance.start)
		|| weatherOpacity(appearance, appearance.start + fadeStep(appearance.fade));
}

/** Share fitted pixels by generation, region size, and effective opacity. */
function poseKey(image: CustomGraphicsImage, settings: Descriptor, fade: number): string {
	return JSON.stringify([image.id, settings.width, settings.height, Math.round(fade * settings.layer.opacity) / 100, settings.crop]);
}

/** Join an existing fit or start one in the partition for this frame. */
function fitPose(
	prior: CanvasPose | undefined,
	image: CustomGraphicsImage,
	settings: Descriptor,
	appearance: WeatherAppearance,
	fade: number,
	rasters: WeatherRasters,
	signal: AbortSignal,
): CanvasPose {
	const key = poseKey(image, settings, fade);
	const kind = fade === 1 || fade === openingFade(appearance) ? 'poster' : 'motion';
	const pose = prior?.key === key ? prior : { key, png: rasters.get(kind, key) };
	if (!pose.png && !pose.pending) {
		const pending = rasters.request(kind, key, signal, () => regionPng(image.png, settings, Math.round(fade * settings.layer.opacity) / 100));
		if (pending) {
			pose.pending = pending.then(result => {
				pose.png = result;
				if (!result && !signal.aborted) {
					pose.failed = true;
				}
				else {
					delete pose.failed;
				}
				delete pose.pending;
				return result;
			});
		}
	}
	return pose;
}

/** Resolve boundaries from the original item, including when a canvas starts mid-ramp. */
function spans(target: Descriptor, start: number, finish: number): Span[] {
	const result: Span[] = [];
	for (let cursor = start; cursor < finish;) {
		const appearance = weatherAppearance(target, cursor);
		if (!appearance || cursor < appearance.start) {
			const end = Math.min(finish, appearance?.start ?? finish);
			result.push({ start: cursor, finish: end, step: 500 });
			cursor = end;
			continue;
		}
		const inEnd = appearance.origin + appearance.fade;
		const outStart = appearance.end - appearance.fade;
		const boundary = cursor < inEnd ? inEnd : cursor < outStart ? outStart : appearance.finish;
		const end = Math.min(finish, appearance.finish, boundary);
		const ramp = appearance.fade > 0 && (cursor < inEnd || cursor >= outStart);
		result.push({ start: cursor, finish: end, step: ramp ? fadeStep(appearance.fade) : 500 });
		cursor = end;
	}
	return result;
}

/** Give an admitted job a bounded chance to finish without leaving a timer behind. */
async function waitForCanvas<T>(pending: Promise<T> | undefined, budget: number, signal: AbortSignal): Promise<T | undefined> {
	if (!pending || budget < 1 || signal.aborted) {
		return undefined;
	}
	const timer = new AbortController();
	try {
		return await Promise.race([pending, delay(budget, undefined, { signal: AbortSignal.any([signal, timer.signal]), ref: false })
			.catch(() => undefined)]);
	}
	finally {
		timer.abort();
	}
}

/** Restrict the encoder to a short future window and give the first visible image a bounded wait. */
async function* frames(
	settings: Descriptor,
	target: CustomGraphicsTarget | undefined,
	start: number,
	finish: number,
	openedAt: number,
	readAheadMs: number,
	refreshes: CustomGraphicsRefreshes,
	rasters: WeatherRasters,
	signal: AbortSignal,
) {
	const { width, height } = graphicsCanvasVisibleSize(settings);
	const schedule = spans(settings, start, finish);
	const tile = await transparentTile;
	const header = Buffer.from(tile.subarray(16, 29));
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	const animation = Buffer.alloc(8);
	animation.writeUInt32BE(schedule.reduce((count, span) => count + Math.ceil((span.finish - span.start) / span.step), 0));
	animation.writeUInt32BE(1, 4);
	yield tile.subarray(0, 8);
	yield pngChunk('IHDR', header);
	yield pngChunk('acTL', animation);

	const sequence = { next: 0 };
	let displayed: Buffer | undefined;
	let blank: Buffer | undefined;
	let pose: CanvasPose | undefined;
	let fallbackPose: CanvasPose | undefined;
	let appearanceStart: number | undefined;
	let shownGeneration = 0;
	let attemptedOpening = false;
	// Advance from the requested window at a steady pace even when Next starts far ahead.
	const began = performance.now();
	for (const span of schedule) {
		for (let at = span.start; at < span.finish && !signal.aborted; at += span.step) {
			const due = at - openedAt - readAheadMs;
			for (let remaining = due - (performance.now() - began); remaining > 0; remaining = due - (performance.now() - began)) {
				await delay(remaining, undefined, { signal });
			}
			if (target) {
				target.cursor = at;
			}
			const appearance = target && weatherAppearance(target, at);
			const fade = appearance && weatherOpacity(appearance, at);
			if (appearance?.start !== appearanceStart) {
				appearanceStart = appearance?.start;
				shownGeneration = 0;
				refreshes.wake();
			}
			const opening = !attemptedOpening && target && appearance && fade;
			const deadline = opening ? performance.now() + openingWaitMs : 0;
			let image = target && appearance && fade ? refreshes.image(target, appearance) : undefined;
			if (opening && target && appearance) {
				attemptedOpening = true;
				const pending = refreshes.prepareOpening(target, appearance);
				if (!image) {
					await waitForCanvas(pending, deadline - performance.now(), signal);
					image = refreshes.image(target, appearance);
				}
			}
			let png: Buffer | undefined;
			if (target && appearance && image && fade) {
				// Fit the new generation and use the prior one at the same opacity until it is ready.
				const previousPose = pose;
				const cachedPose = fallbackPose?.key === poseKey(image, settings, fade) ? fallbackPose : pose;
				pose = fitPose(cachedPose, image, settings, appearance, fade, rasters, signal);
				png = pose.png;
				let used = image;
				const prior = !png && refreshes.fallback(target, appearance, image, pose.failed);
				if (prior && prior.id >= shownGeneration) {
					if (previousPose?.key === poseKey(prior, settings, fade)) {
						fallbackPose = previousPose;
					}
					fallbackPose = fitPose(fallbackPose, prior, settings, appearance, fade, rasters, signal);
					const fitted = fallbackPose.png ?? await waitForCanvas(fallbackPose.pending, opening ? deadline - performance.now() : 20, signal);
					png = pose.png ?? fitted;
					if (!pose.png && fitted) {
						used = prior;
					}
				}
				else if (!png) {
					png = await waitForCanvas(pose.pending, opening ? deadline - performance.now() : 20, signal);
				}
				if (png) {
					const held = refreshes.hold(target, appearance, used);
					if (!held) {
						png = undefined;
					}
					else if (held !== used) {
						pose = fitPose(pose, held, settings, appearance, fade, rasters, signal);
						png = pose.png ?? await waitForCanvas(pose.pending, opening ? deadline - performance.now() : 20, signal);
					}
					if (png && held) {
						shownGeneration = held.id;
						if (held === image) {
							fallbackPose = undefined;
						}
					}
				}
			}
			else {
				pose = undefined;
				fallbackPose = undefined;
			}

			const hold = sequence.next > 0 && png === displayed;
			if (!hold && !png) {
				blank ??= await sharp({ create: { width, height, channels: 4, background: '#00000000' } }).png({ compressionLevel: 1 }).toBuffer();
			}
			yield* apngFrameChunks(hold ? tile : png ?? blank!, sequence, hold ? 2 : width, hold ? 2 : height, Math.min(span.step, span.finish - at), hold);
			displayed = png;
		}
	}
	yield pngChunk('IEND', Buffer.alloc(0));
}

/** Render a real preview as local pixels using exactly the same box and opacity as live playback. */
export async function prepareCustomStill(
	runtime: Pick<CustomGraphicsRuntime, 'renderPreview'>,
	layer: CustomLayer,
	context: GraphicsContext,
	at: number,
	opacity: number,
	video: Channel['video'],
	primary: GraphicsPrimary | undefined,
	probe: string,
	snapshots: GraphicsSnapshots,
	signal: AbortSignal,
	renders: Map<string, Promise<Buffer>>,
): Promise<EtvMediaGraphicsLayer | null> {
	const box = await customRegion(layer, video, primary, probe);
	if (!box || !opacity) {
		return null;
	}
	let render = renders.get(layer.customLayerId);
	if (!render) {
		render = runtime.renderPreview(layer.customLayerId, context, at, signal);
		renders.set(layer.customLayerId, render);
	}
	const png = await render;
	const key = createHash('sha256').update(png).update(JSON.stringify([box.width, box.height, opacity, ...(box.crop ? [box.crop] : [])])).digest('hex');
	const file = await snapshots.use(key + '.png', async destination =>
		publishGraphicsFile(destination, await regionPng(png, box, opacity / 100)));
	return { kind: 'media', source: { source_type: 'local', path: file }, location: 'top_left', within_source_content: false,
		opacity_percent: 100, horizontal_margin_percent: box.x * 100 / box.frame.width, vertical_margin_percent: box.y * 100 / box.frame.height };
}

/** Warm committed placements and serve signed Next canvas inputs from memory-resident context. */
export async function openCustomGraphicsCanvas(
	runtime: Pick<CustomGraphicsRuntime, 'get' | 'timeZone'> & Partial<Pick<CustomGraphicsRuntime, 'subscribe'>>,
	consumerActive: (channelId: string) => boolean = () => false,
	canWarm: () => boolean = () => true,
) {
	const secret = randomBytes(32);
	const wakeup = new DeadlineWakeup(warm);
	const refreshes = new CustomGraphicsRefreshes(runtime, canWarm);
	refreshes.onReady = wakeFrames;
	const rasters = new WeatherRasters(wakeFrames);
	const active = new Set<AbortController>();
	const contexts = new Map<string, { context: GraphicsContext; expires: number; bytes: number }>();
	const committed = new Map<string, Descriptor[]>();
	const warming = new Map<string, Map<Descriptor, WarmPlacement>>();
	const retryFits = new Map<string, number>();
	let contextBytes = 0;
	let contextExpiry = Infinity;
	let closed = false;

	/** Fit new pixels or reconsider blocked fits after a render frees capacity. */
	function wakeFrames(): void {
		if (!closed && warming.size) {
			wakeup.sooner();
		}
	}

	/** Reconsider the placement priority and resume refreshes after a tune or a definition edit. */
	function wake(): void {
		refreshes.wake();
		if (!closed && committed.size) {
			wakeup.sooner();
		}
	}

	/** Reserve a short preparation lease until a descriptor is about to be published. */
	function remember(channelId: string, context: GraphicsContext, start: number, finish: number, initialLead: number): string | undefined {
		const input = JSON.stringify([channelId, start, finish, context]);
		const key = createHash('sha256').update(input).digest('hex');
		const now = Date.now();
		expireContexts(now);
		const existing = contexts.get(key);
		if (existing) {
			existing.expires = Math.max(existing.expires, now + contextLimit.grace);
			return key;
		}
		const bytes = Buffer.byteLength(input);
		const imminent = start <= now + customGraphicsHorizon(Math.max(initialLead, customCanvasLeadMs));
		const share = imminent ? 1 : contextLimit.futureShare;
		if (contexts.size >= contextLimit.count * share || contextBytes + bytes > contextLimit.bytes * share) {
			return undefined;
		}
		const expires = now + contextLimit.grace;
		contexts.set(key, { context, expires, bytes });
		contextBytes += bytes;
		contextExpiry = Math.min(contextExpiry, expires);
		wakeup.sooner(contextExpiry);
		return key;
	}

	/** Bind descriptors to this loopback listener using a per-process key. */
	function sign(token: string): Buffer {
		return createHmac('sha256', secret).update(token).digest();
	}

	/** Accept only paths previously issued by this listener. */
	function parse(path: string): Descriptor | undefined {
		const match = /^\/custom\/([\w-]{1,4096})\.([a-f0-9]{64})$/u.exec(path);
		if (!match || !timingSafeEqual(sign(match[1]!), Buffer.from(match[2]!, 'hex'))) {
			return undefined;
		}
		return JSON.parse(Buffer.from(match[1]!, 'base64url').toString()) as Descriptor;
	}

	/** Build a signed local URL without exposing any upstream information. */
	function uri(settings: Descriptor): string {
		const token = Buffer.from(JSON.stringify(settings)).toString('base64url');
		return 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/custom/' + token + '.' + sign(token).toString('hex');
	}

	/** Find on-air and imminent placements without probing the source or starting an endpoint request. */
	function* nearby(channelId: string, now: number, revisit?: (at: number) => void): Generator<Descriptor> {
		const descriptors = committed.get(channelId) ?? [];
		const horizon = customGraphicsHorizon(Math.max(customCanvasLeadMs, descriptors[0]?.initialLead ?? 0));
		const through = now + horizon;
		for (const descriptor of descriptors) {
			if (descriptor.start > through) {
				revisit?.(descriptor.start - horizon);
				break;
			}
			const appearance = weatherAppearance(descriptor, now);
			if (appearance && appearance.start <= through) {
				revisit?.(appearance.finish);
				yield descriptor;
			}
			else if (appearance) {
				revisit?.(appearance.start - horizon);
			}
		}
	}

	/** Hold first-image demand through worker startup, allowing HTTP readers to share the result. */
	function prepareOpening(channelId: string): () => void {
		const now = Date.now();
		const releases: (() => void)[] = [];
		for (const descriptor of nearby(channelId, now)) {
			const context = contexts.get(descriptor.contextKey)?.context;
			if (context) {
				const target = { ...descriptor, context, cursor: now, readAheadMs: Math.max(customCanvasLeadMs, descriptor.initialLead) };
				releases.push(refreshes.watch(target));
				void refreshes.prepareOpening(target);
			}
		}
		return () => {
			for (const release of releases) {
				release();
			}
		};
	}

	/** Update one channel's warm demand on publication and as its visible windows approach. */
	function warmChannel(channelId: string, now: number, revisit?: (at: number) => void): void {
		const upcoming = new Set(nearby(channelId, now, revisit));
		const placements = warming.get(channelId) ?? new Map<Descriptor, WarmPlacement>();
		const idle = !consumerActive(channelId);
		// Retain replacement demand before releasing identical work from an older publication.
		for (const descriptor of upcoming) {
			const context = contexts.get(descriptor.contextKey)?.context;
			const existing = placements.get(descriptor);
			if (existing) {
				const changed = idle !== Boolean(existing.target.idle);
				if (idle) {
					existing.target.idle = true;
				}
				else {
					delete existing.target.idle;
				}
				if (changed) {
					refreshes.wake();
				}
			}
			else if (context) {
				const target: CustomGraphicsTarget = { ...descriptor, context, readAheadMs: Math.max(customCanvasLeadMs, descriptor.initialLead),
					...(idle && { idle: true }) };
				placements.set(descriptor, { target, controller: new AbortController(), release: refreshes.watch(target) });
			}
		}
		for (const [descriptor, { controller, release }] of placements) {
			if (!upcoming.has(descriptor)) {
				controller.abort();
				release();
				placements.delete(descriptor);
			}
		}
		if (placements.size) {
			warming.set(channelId, placements);
		}
		else {
			warming.delete(channelId);
		}
	}

	/** Fit opening and held frames in the speculative poster slot, shared with live requests. */
	function warmFrames(now: number, revisit: (at: number) => void): void {
		const keep = new Map<string, { signal: AbortSignal; render: () => Promise<Buffer> }>();
		for (const placements of warming.values()) {
			for (const [descriptor, { target, controller }] of placements) {
				const appearance = weatherAppearance(target, now);
				const next = appearance && weatherAppearance(target, appearance.finish);
				for (const window of [appearance, next]) {
					if (!window) {
						continue;
					}
					const due = window.start - customGraphicsHorizon(target.readAheadMs);
					if (due > now) {
						revisit(due);
						continue;
					}
					const image = refreshes.image(target, window);
					for (const ready of image ? [image, refreshes.fallback(target, window, image)] : []) {
						if (!ready) {
							continue;
						}
						for (const fade of new Set([openingFade(window), 1])) {
							if (!fade) {
								continue;
							}
							const key = poseKey(ready, descriptor, fade);
							if (!keep.has(key)) {
								const opacity = Math.round(fade * descriptor.layer.opacity) / 100;
								keep.set(key, { signal: controller.signal, render: () => regionPng(ready.png, descriptor, opacity) });
							}
						}
					}
				}
			}
		}
		rasters.discardPrefetched(new Set(keep.keys()));
		for (const key of retryFits.keys()) {
			if (!keep.has(key)) {
				retryFits.delete(key);
			}
		}
		if (!canWarm()) {
			return;
		}
		for (const [key, { signal, render }] of keep) {
			const retry = retryFits.get(key) ?? -Infinity;
			if (retry > now) {
				revisit(retry);
				continue;
			}
			const pending = rasters.prefetch(key, signal, render);
			void pending?.then(() => {
				if (!closed && !signal.aborted && !rasters.hasPoster(key)) {
					retryFits.set(key, Date.now() + fitRetryMs);
				}
				wakeFrames();
			});
		}
	}

	/** Release expired leases before allocating more context or waiting for the next deadline. */
	function expireContexts(now: number): void {
		if (contextExpiry > now) {
			return;
		}
		contextExpiry = Infinity;
		for (const [key, value] of contexts) {
			if (value.expires <= now) {
				contextBytes -= value.bytes;
				contexts.delete(key);
			}
			else {
				contextExpiry = Math.min(contextExpiry, value.expires);
			}
		}
	}

	/** Advance warm demand and release expired context leases independently of live readers. */
	function warm(): void {
		const now = Date.now();
		expireContexts(now);
		let next = contextExpiry;
		const revisit = (at: number) => {
			next = Math.min(next, at);
		};
		for (const channelId of committed.keys()) {
			warmChannel(channelId, now, revisit);
		}
		warmFrames(now, revisit);
		wakeup.schedule(Math.max(next, now + placementWakeSpacingMs));
	}

	const server = createServer((request, response) => {
		const settings = request.method === 'GET' ? parse(request.url ?? '') : undefined;
		const offset = Number(request.headers['x-etv-offset-ms']);
		const duration = Number(request.headers['x-etv-duration-ms']);
		const start = settings ? (settings.resumeFrom ?? settings.start) + offset : NaN;
		if (!settings || !Number.isSafeInteger(offset) || offset < 0 || start >= settings.finish) {
			response.writeHead(404).end();
			return;
		}
		const finish = Math.min(settings.finish, start + (Number.isSafeInteger(duration) && duration > 0 ? duration : maxDuration));
		const openedAt = Date.now();
		const readAheadMs = Math.max(customCanvasLeadMs, settings.initialLead, start - openedAt + 2_000);
		const controller = new AbortController();
		const context = contexts.get(settings.contextKey)?.context;
		const target = context && { ...settings, context, cursor: start, readAheadMs };
		const release = target && refreshes.watch(target);
		if (target) {
			void refreshes.prepareOpening(target);
			wakeFrames();
		}
		active.add(controller);
		response.once('close', () => controller.abort());
		response.writeHead(200, { 'Content-Type': 'image/apng', 'Cache-Control': 'no-store' });
		response.flushHeaders();
		void pipeline(Readable.from(frames(settings, target, start, finish, openedAt, readAheadMs, refreshes, rasters, controller.signal)), response, { signal: controller.signal })
			.catch(() => response.destroy()).finally(() => {
				release?.();
				active.delete(controller);
			});
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				server.off('error', reject);
				resolve();
			});
		});
	}
	catch (error) {
		refreshes.close();
		rasters.close();
		throw error;
	}
	const unsubscribe = runtime.subscribe?.(wake);

	return {
		prepareOpening,
		wake,
		/** Publish only geometry and committed context on the playback preparation path. */
		async layer(
			layer: CustomLayer,
			channel: Pick<Channel, 'id' | 'video' | 'readySegmentCount'>,
			context: GraphicsContext,
			start: number,
			finish: number,
			primary: GraphicsPrimary | undefined,
			probe: string,
			appearanceOrigin?: number,
		): Promise<EtvCanvasGraphicsLayer | null | undefined> {
			graphicsTiming(layer.timing, finish - start, appearanceOrigin === undefined ? undefined : { start, origin: appearanceOrigin });
			if (finish - start > maxDuration || !weatherAppearance({ start, finish, layer, appearanceOrigin }, start)) {
				return null;
			}
			const box = await customRegion(layer, channel.video, primary, probe);
			const initialLead = ((channel.readySegmentCount ?? CHANNEL_STARTUP_SEGMENTS.default) + 1) * ETV_HLS_SEGMENT_MS;
			if (!box) {
				return null;
			}
			const contextKey = remember(channel.id, context, start, finish, initialLead);
			if (!contextKey) {
				return undefined;
			}
			const { x, y, width, height, crop } = box;
			const visible = graphicsCanvasVisibleSize(box);
			return { kind: 'canvas', location: 'top_left', layout: { mode: 'region', origin: { x, y } },
				source: { source_type: 'http', uri: uri({ channelId: channel.id, contextKey, layer, start, finish, appearanceOrigin, width, height, crop, initialLead }),
					reconnect: false, timeout_us: 5_000_000,
					probe_hint: { format_name: 'apng', video: [{ codec: 'apng', ...visible, pix_fmt: 'rgba', stream_index: 0, frame_rate: '8/1' }] } } };
		},
		/** Preserve the effective appearance and base item context through a join or generated chunk. */
		resume(layer: EtvCanvasGraphicsLayer, offset: number, finish = Infinity): EtvCanvasGraphicsLayer | null | undefined {
			const settings = parse(new URL(layer.source.uri).pathname);
			if (!settings || offset < 0) {
				return undefined;
			}
			const start = settings.start + offset;
			if (!weatherAppearance({ ...settings, finish: Math.min(settings.finish, finish) }, start)) {
				return null;
			}
			return start === (settings.resumeFrom ?? settings.start) ? layer
				: { ...layer, source: { ...layer.source, uri: uri({ ...settings, resumeFrom: start }) } };
		},
		/** Read the active status for the channel's existing graphics warning. */
		issue(channelId: string): string | undefined {
			return refreshes.issue(channelId);
		},
		/** Keep readers of either set of files working through an atomic publication. */
		retain(canvases: EtvCanvasGraphicsLayer[]): void {
			for (const canvas of canvases) {
				const descriptor = parse(new URL(canvas.source.uri).pathname);
				const entry = descriptor && contexts.get(descriptor.contextKey);
				if (descriptor && entry) {
					entry.expires = Math.max(entry.expires, descriptor.finish + contextLimit.grace);
				}
			}
		},
		/** Update prefetch demand only after the new engine documents have been published. */
		replace(channelId: string, canvases: EtvCanvasGraphicsLayer[]): void {
			const descriptors = canvases.flatMap(canvas => parse(new URL(canvas.source.uri).pathname) ?? []);
			if (descriptors.length) {
				committed.set(channelId, descriptors.sort((left, right) => left.start - right.start));
			}
			else if (!committed.delete(channelId)) {
				return;
			}
			warmChannel(channelId, Date.now());
			refreshes.update();
			wakeup.sooner();
		},
		/** Release consumers before closing the loopback listener. */
		async close(): Promise<void> {
			closed = true;
			wakeup.schedule(Infinity);
			unsubscribe?.();
			committed.clear();
			for (const placements of warming.values()) {
				for (const { controller } of placements.values()) {
					controller.abort();
				}
			}
			warming.clear();
			for (const controller of active) {
				controller.abort();
			}
			refreshes.close();
			rasters.close();
			contexts.clear();
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}

/** Loopback Custom Layer canvas service used by playout publication. */
export type CustomGraphicsCanvas = Awaited<ReturnType<typeof openCustomGraphicsCanvas>>;
