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
		const [poster, loop] = await Promise.all([readWeatherArt(name + '.png'), withLoops ? readWeatherArt(name + '.webp') : undefined]);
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
async function resizeWeatherArt(source: Buffer, page: number, size: number, opacity: number): Promise<Buffer> {
	const input = await sharp(source, { page }).resize(size, size).ensureAlpha().raw().toBuffer();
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
	{ cache, timeoutSeconds = 1 }: { cache?: WeatherRasterCache; timeoutSeconds?: number } = {},
): Promise<Buffer> {
	const placements: WeatherArtworkPlacement[] = [];
	const svg = weatherGraphicSvg(settings, view, width, height, () => undefined, opacity, placement => {
		if (!assets.has(placement.name)) {
			return false;
		}
		placements.push(placement);
		return true;
	});

	if (!placements.length) {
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
		const frame = art.loop && motionFrame !== null ? motionFrame % art.frames : null;
		const key = `${placement.name}:${frame}:${size}:${opacity}`;
		const render = () => resizeWeatherArt(frame === null ? art.poster : art.loop!, frame ?? 0, size, opacity);
		const pixels = await (cache?.get(key, size * size * 4, render) ?? render());
		return {
			input: cropWeatherArt(pixels, size, x, y, overlayWidth, overlayHeight),
			raw: { width: overlayWidth, height: overlayHeight, channels: 4 as const },
			left: left + x, top: top + y,
		};
	}));
	const render = () => sharp(Buffer.from(svg)).ensureAlpha().timeout({ seconds: timeoutSeconds }).raw().toBuffer();
	const background = cache?.get(svg, width * height * 4, render) ?? render();
	return sharp(await background, { raw: { width, height, channels: 4 } }).composite(overlays.filter(overlay => overlay !== undefined))
		.timeout({ seconds: timeoutSeconds }).png({ compressionLevel: 1 }).toBuffer();
}
