import type { GraphicsSize } from '@moirai/shared';

/** FFprobe fields needed to calculate displayed, rather than coded, video geometry. */
export const VIDEO_GEOMETRY_PROBE_ENTRIES = 'stream=width,height,sample_aspect_ratio,display_aspect_ratio:stream_side_data=rotation';

/** Stream geometry from FFprobe or an existing worker hint. */
export interface VideoGeometryTrack {
	width?: number;
	height?: number;
	sample_aspect_ratio?: string | undefined;
	display_aspect_ratio?: string | undefined;
	rotation?: number | undefined;
	side_data_list?: Array<{ rotation?: number }>;
}

/** Dimensions after rotation and display aspect ratio after accounting for pixel shape. */
export type DisplayedVideoGeometry = GraphicsSize & { aspect: number };

/** Convert a positive FFprobe ratio to a display multiplier. */
function aspectRatio(value: string | undefined): number | undefined {
	const [numerator, denominator] = String(value ?? '').split(/[:/]/u).map(Number);
	if (numerator && numerator > 0 && denominator && denominator > 0
		&& Number.isFinite(numerator) && Number.isFinite(denominator)) {
		return numerator / denominator;
	}
	return undefined;
}

/** Apply the display matrix and pixel aspect shared by native and padded layouts. */
export function displayedVideoGeometry(track: VideoGeometryTrack | undefined): DisplayedVideoGeometry | undefined {
	const { width, height } = track ?? {};
	if (!width || !height || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
		return undefined;
	}
	const pixelAspect = aspectRatio(track?.sample_aspect_ratio);
	const aspect = pixelAspect ? width * pixelAspect / height : aspectRatio(track?.display_aspect_ratio) ?? width / height;
	const rotation = track?.rotation ?? track?.side_data_list?.find(entry => typeof entry?.rotation === 'number')?.rotation ?? 0;
	return Math.abs(rotation) % 180 === 90 ? { width: height, height: width, aspect: 1 / aspect } : { width, height, aspect };
}
