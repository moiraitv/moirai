import { type GraphicsRect, type GraphicsSize } from '@moirai/shared';
import sharp from 'sharp';
import { z } from 'zod';

/** Leading pixels that must be removed before placing a canvas at an unsigned origin. */
export const graphicsCanvasCrop = z.object({ left: z.number().int().nonnegative(), top: z.number().int().nonnegative() }).strict();

/** Original raster dimensions and optional crop carried by signed canvas descriptors. */
export type GraphicsCanvasSize = GraphicsSize & { crop?: z.infer<typeof graphicsCanvasCrop> | undefined };

/** Resolve the visible origin while keeping layout dimensions for the full artwork. */
export function graphicsCanvasPlacement(frame: GraphicsSize, { x, y, width, height }: GraphicsRect) {
	const left = Math.max(0, -x);
	const top = Math.max(0, -y);
	if (x >= frame.width || y >= frame.height || width - left < 2 || height - top < 2) {
		return undefined;
	}
	return { frame, x: Math.max(0, x), y: Math.max(0, y), width, height, crop: left || top ? { left, top } : undefined };
}

/** Dimensions of the clipped PNG or APNG presented to Next. */
export function graphicsCanvasVisibleSize({ width, height, crop }: GraphicsCanvasSize): GraphicsSize {
	return { width: width - (crop?.left ?? 0), height: height - (crop?.top ?? 0) };
}

/** Clip a finished raster at the top or left edge without reflowing the original artwork. */
export async function clipGraphicsCanvasPng(png: Buffer, size: GraphicsCanvasSize): Promise<Buffer> {
	return size.crop ? sharp(png).extract({ ...size.crop, ...graphicsCanvasVisibleSize(size) }).timeout({ seconds: 1 })
		.png({ compressionLevel: 1 }).toBuffer() : png;
}
