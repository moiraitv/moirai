import sharp from 'sharp';
import { runGraphicsProcess } from './assets.js';
import type { GraphicsSize } from '@moirai/shared';

/** Intrinsic size and any decoder required to retain the first video stream's alpha. */
interface Dimensions {
	width: number;
	height: number;
	alphaDecoder?: 'libvpx' | 'libvpx-vp9';
}

/** Reuse metadata for immutable files without accumulating paths across schedule changes. */
const dimensions = new Map<string, Promise<Dimensions>>();

/** Read dimensions without decoding an entire overlay during playout preparation. */
async function readDimensions(source: string, video: boolean, ffprobe: string): Promise<Dimensions> {
	if (video) {
		const { stdout } = await runGraphicsProcess(ffprobe, [
			'-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0',
			'-show_entries', 'stream=width,height,codec_name:stream_tags=alpha_mode,ALPHA_MODE', '-of', 'json', source,
		], { timeout: 2000, maxBuffer: 4096 });
		const stream = JSON.parse(stdout).streams?.[0];
		const alpha = /\.webm$/i.test(source) && (stream?.tags?.alpha_mode ?? stream?.tags?.ALPHA_MODE) === '1';
		const alphaDecoder = stream?.codec_name === 'vp9' ? 'libvpx-vp9' : stream?.codec_name === 'vp8' ? 'libvpx' : undefined;
		return {
			width: stream?.width ?? 0, height: stream?.height ?? 0,
			...(alpha && alphaDecoder ? { alphaDecoder } : {}),
		};
	}
	const image = await sharp(source, { limitInputPixels: 24_000_000 }).metadata();
	return { width: image.width, height: image.pageHeight ?? image.height };
}

/** Mirror Next's proportional scaling and reject sizes that exceed the output frame. */
export async function validateGraphicsScale(
	source: string,
	video: boolean,
	ffprobe: string,
	percent: number | undefined,
	output: { width: number | null; height: number | null },
): Promise<void> {
	if (percent === undefined || output.width === null || output.height === null) {
		return;
	}
	assertGraphicsScale(await graphicsDimensions(source, video, ffprobe), percent, output);
}

/** Share intrinsic dimensions between native validation and transformed placement. */
export async function graphicsDimensions(source: string, video: boolean, ffprobe: string): Promise<Dimensions> {
	const key = JSON.stringify([source, video ? ffprobe : null]);
	let reading = dimensions.get(key);
	if (!reading) {
		if (dimensions.size >= 512) {
			dimensions.delete(dimensions.keys().next().value!);
		}
		reading = readDimensions(source, video, ffprobe).catch(error => {
			dimensions.delete(key);
			throw error;
		});
		dimensions.set(key, reading);
	}
	return await reading;
}

/** Validate known image dimensions before writing a generated snapshot. */
export function assertGraphicsScale(
	dimensions: Dimensions,
	percent: number | undefined,
	output: { width: number | null; height: number | null },
): void {
	if (percent === undefined || output.width === null || output.height === null) {
		return;
	}
	const { width, height } = dimensions;
	const scaled = nativeGraphicsSize(dimensions, percent, output.width);
	if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
		|| scaled.width < 1 || scaled.height < 1 || scaled.width > output.width || scaled.height > output.height) {
		throw new Error('Scaled graphics dimensions exceed the output frame or round to zero');
	}
}

/** Match the pinned player's single-precision proportional sizing and even dimensions. */
export function nativeGraphicsSize(picture: GraphicsSize, percent: number, outputWidth: number): GraphicsSize {
	const width = Math.round(Math.fround(Math.fround(Math.fround(percent) / 100) * Math.fround(outputWidth)));
	const height = Math.round(Math.fround(width * Math.fround(picture.height / picture.width)));
	return { width: width + width % 2, height: height + height % 2 };
}
