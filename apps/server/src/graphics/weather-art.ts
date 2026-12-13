import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { weatherArtwork, weatherArtworkGeometry, weatherConditions, weatherGraphicSvg, type WeatherArtworkPlacement, type WeatherCondition, type WeatherPresentation, type WeatherView } from '@moirai/shared';

/** Number of poses in one cycle of precipitation, lightning, and short artwork loops. */
export const weatherLoopFrames = 24;
/** Milliseconds between successive artwork poses at full cadence. */
export const weatherLoopFrameMs = 125;

/** Give slowly moving formations and suspended dust more time to complete a loop. */
export function weatherArtworkFrames(condition: WeatherCondition): number {
	switch (condition) {
		case 'partly-cloudy':
		case 'overcast':
		case 'rain':
		case 'snow':
		case 'mixed':
		case 'thunderstorms':
		case 'smoky':
		case 'blowing-dust':
		case 'hurricane':
		case 'hail': return 2 * weatherLoopFrames;
		default: return weatherLoopFrames;
	}
}

/** Bundled cutout with its poster and optional transparent motion poses. */
interface WeatherArtwork {
	poster: Buffer;
	loop: Buffer | undefined;
	frames: number;
}

/** Render either the readings or the animated artwork as an independent alpha input. */
export type WeatherComponent = 'readings' | 'artwork';

/** Return the visible artwork placements independently of the text, attribution, and readings. */
export function weatherArtworkLayout(
	settings: WeatherPresentation,
	view: WeatherView,
	width: number,
	height: number,
	assets: ReadonlyMap<string, WeatherArtwork>,
): WeatherArtworkPlacement[] {
	const placements: WeatherArtworkPlacement[] = [];
	weatherGraphicSvg(settings, view, width, height, () => undefined, 1, placement => {
		if (!assets.has(placement.name)) {
			return false;
		}
		placements.push(placement);
		return true;
	});
	return placements;
}

/** Look up a bundled cutout in the source checkout or the packaged server. */
function readWeatherArt(filename: string): Promise<Buffer | undefined> {
	const source = new URL('../../assets/weather/' + filename, import.meta.url);
	const built = new URL('./assets/weather/' + filename, import.meta.url);
	return readFile(source).catch(() => readFile(built)).catch(() => undefined);
}

/** Preload local cutouts so opening a weather stream cannot block on asset I/O. */
export async function loadWeatherArt(withLoops = true): Promise<ReadonlyMap<string, WeatherArtwork>> {
	const art = new Map<string, WeatherArtwork>();
	await Promise.all(weatherConditions.flatMap(condition => [true, false].map(async daylight => {
		const name = weatherArtwork(condition, daylight);
		const [still, loop] = await Promise.all([readWeatherArt(name + '-poster.png'), withLoops ? readWeatherArt(name + '.webp') : undefined]);
		let poster = still;
		if (!poster) {
			const sourceLoop = loop ?? (withLoops ? undefined : await readWeatherArt(name + '.webp'));
			poster = sourceLoop && await sharp(sourceLoop, { page: 0 }).ensureAlpha().png().toBuffer().catch(() => undefined);
			poster ??= await readWeatherArt(name + '.png');
		}
		if (poster) {
			art.set(name, { poster, loop, frames: weatherArtworkFrames(condition) });
		}
	})));
	return art;
}

/** Bound decoded background and cutout buffers across every canvas served by one renderer. */
export const weatherRasterBytes = 24 * 1024 * 1024;
/** Bound cache bookkeeping for very small graphics. */
const weatherRasterEntries = 128;
/** Bound decoded loops across artwork sizes and viewers. */
const weatherAnimationBytes = 24 * 1024 * 1024;
/** Bound bookkeeping for small forecast cutouts. */
const weatherAnimationEntries = 128;
/** Keep actively rendered loops resident when a forecast uses more artwork than fits in memory. */
const weatherAnimationIdleMs = 15_000;

/** Dimensions used to budget a full loop before decoding it. */
interface WeatherLoopDimensions {
	width: number;
	height: number;
	pages: number;
}

/** Decoded RGBA poses in the source or fitted size. */
interface DecodedWeatherAnimation {
	source: Buffer;
	size: number | undefined;
	pixels: Buffer;
	width: number;
	height: number;
	lastUsed: number;
}

/** Key larger placements on the native loop so decoding never upscales the source. */
function fittedLoopSize(dimensions: WeatherLoopDimensions | null | undefined, size: number | undefined): number | undefined {
	return dimensions && size !== undefined && dimensions.width === dimensions.height && size < dimensions.width ? size : undefined;
}

/**
 * Decode selected loops during idle weather preparation so late animation frames can be read
 * directly. Live rendering uses individual page decoding whenever a loop has not been warmed.
 */
export class WeatherAnimationCache {
	private readonly ready = new Set<DecodedWeatherAnimation>();
	private readonly dimensions = new WeakMap<Buffer, WeatherLoopDimensions | null>();
	private bytes = 0;
	private warming = false;
	private closed = false;

	/** Read a fitted pose or fall back to the source-size decode. */
	get(source: Buffer, frame: number, size?: number): { pixels: Buffer; width: number; height: number } | undefined {
		const fitted = fittedLoopSize(this.dimensions.get(source), size);
		const entry = this.find(source, fitted) ?? (fitted === undefined ? undefined : this.find(source, undefined));
		if (entry) {
			const { width, height, pixels } = entry;
			const bytes = width * height * 4;
			if (frame >= 0 && (frame + 1) * bytes <= pixels.length) {
				entry.lastUsed = performance.now();
				return { width, height, pixels: pixels.subarray(frame * bytes, (frame + 1) * bytes) };
			}
		}
	}

	/** Keep demanded loops resident even when every encoded pose is already cached. */
	retainDemand(sources: ReadonlyMap<Buffer, ReadonlySet<number | undefined>>): void {
		const now = performance.now();
		for (const entry of this.ready) {
			const sizes = sources.get(entry.source);
			if (sizes && [...sizes].some(size => fittedLoopSize(this.dimensions.get(entry.source), size) === entry.size)) {
				entry.lastUsed = now;
			}
		}
	}

	/** Start optional work only when the loop can fit without evicting artwork still in use. */
	prepare(source: Buffer, size?: number): Promise<void> | undefined {
		const dimensions = this.dimensions.get(source);
		const fitted = fittedLoopSize(dimensions, size);
		if (this.closed || this.warming || dimensions === null || this.find(source, fitted)) {
			return undefined;
		}

		const idleBefore = performance.now() - weatherAnimationIdleMs;
		const available = weatherAnimationBytes - this.bytes;
		const reclaimable = [...this.ready].reduce((bytes, entry) =>
			bytes + (entry.lastUsed <= idleBefore ? entry.pixels.length : 0), 0);
		const bytes = dimensions ? (fitted ?? dimensions.width) * (fitted ?? dimensions.height) * dimensions.pages * 4 : 1;
		if (bytes > available + reclaimable || (this.ready.size >= weatherAnimationEntries && !reclaimable)) {
			return undefined;
		}

		this.warming = true;
		return this.decode(source, size).catch(() => {
			this.dimensions.set(source, null);
		}).finally(() => {
			this.warming = false;
		});
	}

	/** Release retained pixels and discard any native decode that completes after shutdown. */
	close(): void {
		this.closed = true;
		this.ready.clear();
		this.bytes = 0;
	}

	/** Find one size variant within the bounded set of ready loops. */
	private find(source: Buffer, size: number | undefined): DecodedWeatherAnimation | undefined {
		for (const entry of this.ready) {
			if (entry.source === source && entry.size === size) {
				return entry;
			}
		}
	}

	/** Check the decoded size before admitting the full loop to native memory. */
	private async decode(source: Buffer, requestedSize: number | undefined): Promise<void> {
		const metadata = this.dimensions.get(source) ?? await sharp(source).metadata();
		const { pages } = metadata;
		if (!pages) {
			this.dimensions.set(source, null);
			return;
		}
		const dimensions = { width: metadata.width, height: metadata.height, pages };
		this.dimensions.set(source, dimensions);
		const size = fittedLoopSize(dimensions, requestedSize);
		const width = size ?? dimensions.width;
		const height = size ?? dimensions.height;
		const bytes = width * height * pages * 4;
		if (this.closed || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > weatherAnimationBytes) {
			return;
		}

		// A pose may have reused a loop while metadata was being read.
		const idleBefore = performance.now() - weatherAnimationIdleMs;
		for (const entry of this.ready) {
			if (this.bytes + bytes <= weatherAnimationBytes && this.ready.size < weatherAnimationEntries) {
				break;
			}
			if (entry.lastUsed <= idleBefore) {
				this.ready.delete(entry);
				this.bytes -= entry.pixels.length;
			}
		}
		if (this.bytes + bytes > weatherAnimationBytes || this.ready.size >= weatherAnimationEntries) {
			return;
		}

		const loop = sharp(source, { animated: true });
		if (size !== undefined) {
			loop.resize(size, size);
		}
		const { data, info } = await loop.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
		if (data.length !== bytes || info.channels !== 4 || info.width !== width || info.pageHeight !== height) {
			this.dimensions.set(source, null);
		}
		else if (!this.closed) {
			this.ready.add({ source, size, pixels: data, width, height, lastUsed: performance.now() });
			this.bytes += bytes;
		}
	}
}

/** Share reusable RGBA pixels across streams under a fixed byte and entry budget. */
export class WeatherRasterCache {
	private readonly entries = new Map<string, { pixels: Promise<Buffer>; bytes: number }>();
	private retained = 0;

	/** Reserve space for decoded pixels before starting work and forget failed renders. */
	get(key: string, bytes: number, render: () => Promise<Buffer>): Promise<Buffer> {
		const existing = this.entries.get(key);
		if (existing) {
			this.entries.delete(key);
			this.entries.set(key, existing);
			return existing.pixels;
		}
		if (bytes > weatherRasterBytes) {
			return render();
		}
		while (this.retained + bytes > weatherRasterBytes || this.entries.size >= weatherRasterEntries) {
			const oldest = this.entries.keys().next().value!;
			this.retained -= this.entries.get(oldest)!.bytes;
			this.entries.delete(oldest);
		}

		const entry = { bytes, pixels: render().catch(error => {
			if (this.entries.get(key) === entry) {
				this.entries.delete(key);
				this.retained -= bytes;
			}
			throw error;
		}) };
		this.entries.set(key, entry);
		this.retained += bytes;
		return entry.pixels;
	}
}

/** Resize a cutout and apply the broadcast fade to its alpha channel. */
async function resizeWeatherArt(source: Buffer, page: number, size: number, opacity: number, decoded?: ReturnType<WeatherAnimationCache['get']>): Promise<Buffer> {
	let input: Buffer;
	if (decoded?.width === size && decoded.height === size) {
		input = Buffer.from(decoded.pixels);
	}
	else {
		const image = decoded ? sharp(decoded.pixels, { raw: { width: decoded.width, height: decoded.height, channels: 4 } }) : sharp(source, { page });
		input = await image.resize(size, size).ensureAlpha().raw().toBuffer();
	}
	if (opacity < 1) {
		for (let index = 3; index < input.length; index += 4) {
			input[index] = Math.round(input[index]! * opacity);
		}
	}
	return input;
}

/** Copy the visible intersection of a resized square into a raw overlay without altering its scale. */
function cropWeatherArt(input: Buffer, size: number, x: number, y: number, width: number, height: number): Buffer {
	if (width === size && height === size) {
		return input;
	}
	const output = Buffer.allocUnsafe(width * height * 4);
	for (let row = 0; row < height; row++) {
		const start = ((y + row) * size + x) * 4;
		input.copy(output, row * width * 4, start, start + width * 4);
	}
	return output;
}

/** Composite decoded art over lightweight vector text to avoid parsing large base64 images per frame. */
export async function rasterWeather(
	settings: WeatherPresentation,
	view: WeatherView,
	width: number,
	height: number,
	assets: ReadonlyMap<string, WeatherArtwork>,
	motionFrame: number | null,
	opacity: number,
	{ cache, animation, component, artwork, timeoutSeconds = 1 }: {
		cache?: WeatherRasterCache;
		animation?: WeatherAnimationCache;
		component?: WeatherComponent;
		artwork?: WeatherArtworkPlacement[];
		timeoutSeconds?: number;
	} = {},
): Promise<Buffer> {
	const placements = artwork ?? [];
	const svg = component === 'artwork' ? undefined : weatherGraphicSvg(settings, view, width, height, () => undefined, opacity, placement => {
		if (!assets.has(placement.name)) {
			return false;
		}
		if (component !== 'readings') {
			placements.push(placement);
		}
		return true;
	});

	if (svg && (component === 'readings' || !placements.length)) {
		return sharp(Buffer.from(svg)).ensureAlpha().timeout({ seconds: timeoutSeconds }).png({ compressionLevel: 1 }).toBuffer();
	}

	const overlays = await Promise.all(placements.map(async placement => {
		const size = Math.max(1, Math.round(placement.size));
		const { center } = weatherArtworkGeometry(placement.name);
		const sizeDelta = placement.size - size;
		const left = Math.round(placement.left + center[0] * sizeDelta);
		const top = Math.round(placement.top + center[1] * sizeDelta);
		const x = Math.max(0, -left);
		const y = Math.max(0, -top);
		const overlayWidth = Math.min(size, width - left) - x;
		const overlayHeight = Math.min(size, height - top) - y;
		if (overlayWidth <= 0 || overlayHeight <= 0) {
			return undefined;
		}

		const art = assets.get(placement.name)!;
		const frame = art.loop && motionFrame !== null ? motionFrame % art.frames : 0;
		const decoded = frame === 0 ? undefined : animation?.get(art.loop!, frame, size);
		let pixels: Buffer;
		if (opacity === 1 && decoded?.width === size && decoded.height === size) {
			// This view shares the full loop's backing store. Never retain it in the raster cache.
			pixels = decoded.pixels;
		}
		else {
			const key = `${placement.name}:${frame}:${size}:${opacity}`;
			const render = () => resizeWeatherArt(frame === 0 ? art.poster : art.loop!, frame, size, opacity, decoded);
			pixels = await (cache?.get(key, size * size * 4, render) ?? render());
		}
		return {
			input: cropWeatherArt(pixels, size, x, y, overlayWidth, overlayHeight),
			raw: { width: overlayWidth, height: overlayHeight, channels: 4 as const },
			left: left + x, top: top + y,
		};
	}));
	if (!svg) {
		// A single illustration only needs transparent padding. Avoid blending an empty canvas.
		const overlay = overlays[0];
		if (overlays.length === 1 && overlay) {
			const { input, raw, top, left } = overlay;
			return sharp(input, { raw }).extend({
				top, left, right: width - left - raw.width, bottom: height - top - raw.height, background: '#00000000',
			}).timeout({ seconds: timeoutSeconds }).png({ compressionLevel: 1 }).toBuffer();
		}
		return sharp({ create: { width, height, channels: 4, background: '#00000000' } })
			.composite(overlays.filter(overlay => overlay !== undefined))
			.timeout({ seconds: timeoutSeconds }).png({ compressionLevel: 1 }).toBuffer();
	}
	const render = () => sharp(Buffer.from(svg)).ensureAlpha().timeout({ seconds: timeoutSeconds }).raw().toBuffer();
	const background = cache?.get(svg, width * height * 4, render) ?? render();
	return sharp(await background, { raw: { width, height, channels: 4 } }).composite(overlays.filter(overlay => overlay !== undefined))
		.timeout({ seconds: timeoutSeconds }).png({ compressionLevel: 1 }).toBuffer();
}
