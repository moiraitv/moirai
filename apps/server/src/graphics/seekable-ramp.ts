import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { EtvLocalCanvasGraphicsLayer, EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import type { GraphicsRect, GraphicsSize } from '@moirai/shared';
import { graphicsDecoder, runGraphicsProcess } from './assets.js';
import { graphicsDimensions, nativeGraphicsSize } from './dimensions.js';
import { MAX_PREPARED_GRAPHICS_BYTES } from './media.js';
import { resumeMediaLayer } from './rtsp-playout.js';
import type { GraphicsSnapshots } from './snapshots.js';

/** Identify a scheduled boundary inside either ramp of a single appearance. */
export function crossesGraphicsRamp(timing: { hold: number; fade: number }, elapsed: number): boolean {
	return (elapsed > 0 && elapsed < timing.fade)
		|| (elapsed > timing.hold + timing.fade && elapsed < timing.hold + 2 * timing.fade);
}

/** Match the pinned player's native sizing and anchor before switching to a region canvas. */
function nativeRegion(layer: EtvMediaGraphicsLayer, picture: GraphicsSize, frame: GraphicsSize, content: GraphicsRect) {
	const { width, height } = layer.width_percent === undefined ? picture : nativeGraphicsSize(picture, layer.width_percent, frame.width);
	const aligned = layer.within_source_content ? content : { ...frame, x: 0, y: 0 };
	const left = Math.round(Math.fround(Math.fround(Math.fround(layer.horizontal_margin_percent) / 100) * aligned.width));
	const top = Math.round(Math.fround(Math.fround(Math.fround(layer.vertical_margin_percent) / 100) * aligned.height));
	const freeX = Math.max(0, frame.width - width);
	const freeY = Math.max(0, frame.height - height);
	const x = layer.location.endsWith('left') ? aligned.x + left
		: layer.location.endsWith('right') ? Math.max(0, freeX - left - aligned.x) : Math.floor(freeX / 2) + left;
	const y = layer.location.startsWith('top') ? aligned.y + top
		: layer.location.startsWith('bottom') ? Math.max(0, freeY - top - aligned.y) : Math.floor(freeY / 2) + top;
	return { x, y, width, height, visibleWidth: Math.min(width, frame.width - x), visibleHeight: Math.min(height, frame.height - y) };
}

/** Prepare a seekable continuation using the same alpha filter as the RTSP callback. */
export async function seekableGraphicsRamp(
	layer: EtvMediaGraphicsLayer,
	output: { frame: GraphicsSize; content: GraphicsRect },
	start: number,
	duration: number,
	remaining: number,
	snapshots: GraphicsSnapshots,
	ffmpeg: string | null,
	ffprobe: string,
): Promise<EtvLocalCanvasGraphicsLayer | null | undefined> {
	const resumed = resumeMediaLayer(layer, start, 0);
	if (resumed?.source.source_type !== 'lavfi') {
		return undefined;
	}
	const { params } = resumed.source;
	const picture = await graphicsDimensions(layer.source.path, /\.(?:mkv|mp4|webm)$/iu.test(layer.source.path), ffprobe);
	const { x, y, width, height, visibleWidth, visibleHeight } = nativeRegion(layer, picture, output.frame, output.content);
	if (visibleWidth <= 0 || visibleHeight <= 0) {
		return null;
	}

	// Encode through the first transparent frames so the compositor can safely hold the tail.
	const renderMs = Math.min(duration, remaining + 50);
	const filter = [
		...(width === picture.width && height === picture.height ? [] : [`scale=${width}:${height}:flags=bicubic+accurate_rnd`]),
		...(width === visibleWidth && height === visibleHeight ? [] : [`crop=${visibleWidth}:${visibleHeight}:0:0:exact=1`]),
		`colorchannelmixer=aa=${layer.opacity_percent / 100}`,
	].join(',');
	const key = createHash('sha256').update(JSON.stringify(['seekable-graphics-ramp', params, renderMs, filter])).digest('hex');
	const file = await snapshots.use(`${key}.mkv`, async destination => {
		const decoder = ffmpeg ?? await graphicsDecoder(ffprobe);
		await mkdir(path.dirname(destination), { recursive: true });
		const temporary = `${destination}.${randomUUID()}`;
		try {
			const { stdout } = await runGraphicsProcess(decoder, [
				'-nostdin', '-v', 'error', '-xerror', '-filter_threads', '1', '-progress', 'pipe:1',
				'-f', 'lavfi', '-i', params,
				'-vf', filter, '-t', String(renderMs / 1000),
				'-c:v', 'ffv1', '-pix_fmt', 'bgra', '-g', '120', '-threads', '2',
				'-fs', String(MAX_PREPARED_GRAPHICS_BYTES), '-f', 'matroska', temporary,
			], { timeout: 15_000, maxBuffer: 64 * 1024 });
			const { size } = await stat(temporary);
			const encodedMs = Number([...stdout.matchAll(/^out_time_us=(\d+)$/gmu)].at(-1)?.[1] ?? 0) / 1_000;
			if (!size || size >= MAX_PREPARED_GRAPHICS_BYTES || encodedMs < renderMs - 50) {
				throw new Error('The prepared graphics continuation is empty or exceeds the size limit');
			}
			await rename(temporary, destination);
		}
		finally {
			await rm(temporary, { force: true });
		}
	});
	return {
		kind: 'canvas', location: 'top_left',
		layout: { mode: 'region', origin: { x, y } },
		source: { source_type: 'local', path: file },
	};
}
