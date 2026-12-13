import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pngChunk } from './apng.js';
import sharp from 'sharp';
import { z } from 'zod';
import { graphicsClockSize, graphicsClockSvg, graphicsTimeFormatter, resolveGraphicsGeometry, type Channel, type GraphicsLayer } from '@moirai/shared';
import type { EtvCanvasGraphicsLayer, EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import { publishGraphicsFile } from './assets.js';
import { canvasReadAheadMs, remainingCanvasLeadMs, waitForCanvasFrame } from './canvas-pacing.js';
import { clipGraphicsCanvasPng, graphicsCanvasCrop, graphicsCanvasPlacement, graphicsCanvasVisibleSize } from './canvas-placement.js';
import { configureGraphicsFonts } from './fonts.js';
import type { GraphicsSnapshots } from './snapshots.js';
import { outputGeometry, type GraphicsPrimary } from './transforms.js';

/** An always-on badge whose pixels are generated against the broadcast timeline. */
type ClockLayer = Extract<GraphicsLayer, { kind: 'clock' }>;

/** Maximum supported item duration, including a long broadcast day across a clock change. */
const maximumDuration = 26 * 60 * 60 * 1000;

/** Maximum raster dimensions for both clock previews and live streams. */
export const graphicsClockRasterLimit = { width: 1024, height: 288 } as const;

/** The requested badge exceeds the clock raster budget at this output size. */
export class GraphicsClockSizeError extends Error {
	constructor() {
		super(`The clock badge exceeds ${graphicsClockRasterLimit.width} × ${graphicsClockRasterLimit.height} pixels. Reduce its width for this channel.`);
	}
}

/** Bound the clock producer to a small region and a single frame per second. */
const clockRequest = z.object({
	start: z.number().int().min(0).max(8_640_000_000_000_000 - maximumDuration),
	duration: z.number().int().positive().max(maximumDuration),
	readAheadMs: z.number().int().positive(),
	width: z.number().int().min(2).max(graphicsClockRasterLimit.width),
	height: z.number().int().min(2).max(graphicsClockRasterLimit.height),
	color: z.string().regex(/^#[0-9a-f]{6}$/i),
	background: z.string().regex(/^#[0-9a-f]{6}$/i),
	backgroundOpacity: z.number().min(0).max(100),
	opacity: z.number().min(0).max(100),
	crop: graphicsCanvasCrop.optional(),
}).refine(settings => {
	const visible = graphicsCanvasVisibleSize(settings);
	return visible.width >= 2 && visible.height >= 2;
});

/** Signed settings for a single clock region. */
type ClockRequest = z.infer<typeof clockRequest>;

/** Stream the timed badge as APNG without launching a second FFmpeg for each viewer. */
async function* clockFrames(settings: ClockRequest, start: number, finish: number, formatter: Intl.DateTimeFormat, signal: AbortSignal, sample: boolean) {
	// Supply a final frame past the requested window so downstream framesync covers the tail.
	const end = Math.ceil(finish / 1000) * 1000 + 1000;
	const visible = graphicsCanvasVisibleSize(settings);
	const began = performance.now();
	const lead = remainingCanvasLeadMs(start, settings.readAheadMs);
	let sequence = 0;
	for (let instant = start; instant <= end && !signal.aborted; instant = Math.floor(instant / 1000) * 1000 + 1000) {
		if (!sample && instant - start > lead) {
			await waitForCanvasFrame(began + (instant - start) - lead, signal);
		}
		const first = sequence === 0;
		const svg = graphicsClockSvg(settings, formatter.format(instant), settings.width, settings.height, settings.opacity);
		const png = await clipGraphicsCanvasPng(await sharp(Buffer.from(svg)).ensureAlpha().png({ compressionLevel: 1 }).toBuffer(), settings);
		if (first) {
			yield png.subarray(0, 33); // Signature and IHDR.
			const animation = Buffer.alloc(8);
			animation.writeUInt32BE((end - Math.floor(start / 1000) * 1000) / 1000 + 1);
			animation.writeUInt32BE(1, 4);
			yield pngChunk('acTL', animation);
		}

		const control = Buffer.alloc(26);
		control.writeUInt32BE(sequence++);
		control.writeUInt32BE(visible.width, 4);
		control.writeUInt32BE(visible.height, 8);
		control.writeUInt16BE(1000 - instant % 1000, 20);
		control.writeUInt16BE(1000, 22);
		yield pngChunk('fcTL', control);

		for (let cursor = 33; cursor < png.length;) {
			const length = png.readUInt32BE(cursor);
			if (png.toString('ascii', cursor + 4, cursor + 8) === 'IDAT') {
				const data = png.subarray(cursor + 8, cursor + 8 + length);
				if (first) {
					yield pngChunk('IDAT', data);
				}
				else {
					const payload = Buffer.alloc(4 + length);
					payload.writeUInt32BE(sequence++);
					data.copy(payload, 4);
					yield pngChunk('fdAT', payload);
				}
			}
			cursor += 12 + length;
		}
	}
	yield pngChunk('IEND', Buffer.alloc(0));
}

/** Resolve a single badge region for still previews and the live canvas. */
async function clockRegion(layer: ClockLayer, video: Channel['video'], primary: GraphicsPrimary | undefined, probe: string) {
	const { frame, content } = await outputGeometry(video, primary, layer.withinSource, probe);
	const geometry = resolveGraphicsGeometry([layer], new Map([[layer.id, graphicsClockSize]]), frame, content).get(layer.id);
	if (!geometry || !layer.opacity || geometry.bounds.x >= frame.width || geometry.bounds.y >= frame.height) {
		return null;
	}
	const { size, bounds } = geometry;
	if (size.width > graphicsClockRasterLimit.width || size.height > graphicsClockRasterLimit.height) {
		throw new GraphicsClockSizeError();
	}

	return graphicsCanvasPlacement(frame, {
		...size,
		x: Math.min(frame.width - 2, Math.round(bounds.x / 2) * 2),
		y: Math.min(frame.height - 2, Math.round(bounds.y / 2) * 2),
	}) ?? null;
}

/** Render the exact selected second into the still preview with the same badge placement. */
export async function prepareClockStill(
	layer: ClockLayer,
	instant: number,
	timeZone: string,
	video: Channel['video'],
	primary: GraphicsPrimary | undefined,
	probe: string,
	snapshots: GraphicsSnapshots,
): Promise<EtvMediaGraphicsLayer | null> {
	const region = await clockRegion(layer, video, primary, probe);
	if (!region) {
		return null;
	}
	const { x, y, width, height, crop, frame } = region;
	const svg = graphicsClockSvg(layer.badge, graphicsTimeFormatter(timeZone, true).format(instant), width, height, layer.opacity);
	const key = createHash('sha256').update(svg).update(crop ? JSON.stringify(crop) : '').digest('hex');
	const file = await snapshots.use(`${key}.png`, async destination => {
		const png = await sharp(Buffer.from(svg)).png().toBuffer();
		await publishGraphicsFile(destination, await clipGraphicsCanvasPng(png, region));
	});
	return {
		kind: 'media', source: { source_type: 'local', path: file }, location: 'top_left', within_source_content: false,
		opacity_percent: 100, horizontal_margin_percent: x * 100 / frame.width, vertical_margin_percent: y * 100 / frame.height,
	};
}

/** Open the private clock renderer. Offline gallery samples can render without live pacing. */
export async function openGraphicsClock(timeZone: string, sample = false) {
	configureGraphicsFonts();
	await sharp(Buffer.from(graphicsClockSvg({ color: '#FFFFFF', background: '#000000', backgroundOpacity: 100 }, '00:00:00'))).png().toBuffer();

	const secret = randomBytes(32);
	const formatter = graphicsTimeFormatter(timeZone, true);
	const active = new Set<AbortController>();
	/** Recover render settings only from a descriptor issued by this clock. */
	function signedSettings(path: string): ClockRequest | undefined {
		const match = /^\/clock\/([\w-]{1,512})\.([a-f0-9]{64})$/.exec(path);
		const token = match?.[1];
		if (!token || !timingSafeEqual(Buffer.from(match[2]!, 'hex'), signature(token))) {
			return undefined;
		}
		return clockRequest.safeParse(JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))).data;
	}

	const server = createServer((request, response) => {
		const settings = request.method === 'GET' ? signedSettings(request.url ?? '') : undefined;
		if (!settings) {
			response.writeHead(404).end();
			return;
		}

		const offsetHeader = request.headers['x-etv-offset-ms'];
		const offset = typeof offsetHeader === 'string' && /^\d{1,8}$/.test(offsetHeader) ? Number(offsetHeader) : NaN;
		if (!Number.isFinite(offset) || offset >= settings.duration || active.size >= 256) {
			response.writeHead(503).end();
			return;
		}

		const start = settings.start + offset;
		const duration = Number(request.headers['x-etv-duration-ms']);
		const finish = Math.min(settings.start + settings.duration, start + (Number.isSafeInteger(duration) && duration > 0 ? duration : settings.duration));
		response.writeHead(200, { 'Content-Type': 'image/apng', 'Cache-Control': 'no-store' });
		response.flushHeaders();
		const controller = new AbortController();
		active.add(controller);
		response.once('close', () => controller.abort());
		void pipeline(Readable.from(clockFrames(settings, start, finish, formatter, controller.signal, sample)), response, { signal: controller.signal })
			.catch(() => response.destroy()).finally(() => active.delete(controller));
	});

	/** Authenticate a bounded render request without storing state for every published item. */
	function signature(token: string): Buffer {
		return createHmac('sha256', secret).update(token).digest();
	}

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});
	const port = (server.address() as AddressInfo).port;

	/** Sign a render window including the wall-clock time at its first frame. */
	function clockUri(settings: ClockRequest): string {
		const token = Buffer.from(JSON.stringify(settings)).toString('base64url');
		return `http://127.0.0.1:${port}/clock/${token}.${signature(token).toString('hex')}`;
	}

	return {
		/** Produce an internal source descriptor with probe metadata and no disk lease. */
		async layer(layer: ClockLayer, start: number, duration: number, video: Channel['video'], primary: GraphicsPrimary | undefined, probe: string, readySegmentCount?: number): Promise<EtvCanvasGraphicsLayer | null> {
			const region = await clockRegion(layer, video, primary, probe);
			if (!region) {
				return null;
			}
			const { x, y, width, height, crop } = region;
			const settings = clockRequest.parse({
				...layer.badge, start, duration, width, height, crop,
				opacity: layer.opacity, readAheadMs: canvasReadAheadMs(readySegmentCount),
			});
			const visible = graphicsCanvasVisibleSize(settings);
			return {
				kind: 'canvas', location: 'top_left', layout: { mode: 'region', origin: { x, y } },
				source: {
					source_type: 'http', uri: clockUri(settings),
					reconnect: false, timeout_us: 5_000_000,
					probe_hint: { format_name: 'apng', video: [{
						codec: 'apng', ...visible, pix_fmt: 'rgba', stream_index: 0, frame_rate: '1/1',
					}] },
				},
			};
		},
		/** Keep the published end while rebasing a dynamic item's clock to the join position. */
		resume(layer: EtvCanvasGraphicsLayer, offset: number): EtvCanvasGraphicsLayer | undefined {
			const address = URL.parse(layer.source.uri);
			const settings = address && signedSettings(address.pathname);
			if (!settings || offset < 0 || offset >= settings.duration) {
				return undefined;
			}
			const uri = clockUri({ ...settings, start: settings.start + offset, duration: settings.duration - offset });
			return { ...layer, source: { ...layer.source, uri } };
		},
		/** End producers before releasing the loopback listener. */
		async close(): Promise<void> {
			for (const controller of active) {
				controller.abort();
			}
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}

/** Clock renderer shared by playout and isolated previews. */
export type GraphicsClock = Awaited<ReturnType<typeof openGraphicsClock>>;
