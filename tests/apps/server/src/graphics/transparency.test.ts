import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { channelCreateSchema, sampleGraphicsContext, type GraphicsAsset, type GraphicsLayer } from '@moirai/shared';
import { toEtvChannelConfig } from '@moirai/ersatztv-contract';
import { graphicsFolder, runGraphicsProcess } from '@server/graphics/assets.js';
import { prepareGraphicsLayer } from '@server/graphics/render.js';
import { GraphicsSnapshots } from '@server/graphics/snapshots.js';
import { transformedGraphics } from '@server/graphics/transforms.js';

const ffmpeg = process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg';

it.each([
	{ codec: 'libvpx', transparent: true },
	{ codec: 'libvpx-vp9', transparent: true },
	{ codec: 'libvpx-vp9', transparent: false },
])('preserves alpha when preparing $codec with transparency $transparent', async ({ codec, transparent }) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'moirai-webm-alpha-'));
	try {
		const folder = graphicsFolder(root);
		const asset: GraphicsAsset = { id: randomUUID(), name: 'Animation', kind: 'video', format: 'webm', protected: false };
		const source = path.join(folder, 'assets', `${asset.id}.webm`);
		const raw = path.join(root, 'fixture.rgba');
		const width = 64;
		const height = 64;
		const frame = Buffer.alloc(width * height * 4);
		for (let pixel = 0; pixel < width * height; pixel++) {
			const x = pixel % width;
			const y = Math.floor(pixel / width);
			frame[pixel * 4] = 255;
			frame[pixel * 4 + 3] = x >= 12 && x < 52 && y >= 12 && y < 52 ? 255 : 0;
		}
		await mkdir(path.dirname(source), { recursive: true });
		await writeFile(raw, Buffer.concat([frame, frame]));
		await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${width}x${height}`, '-framerate', '2',
			'-i', raw, '-c:v', codec, '-auto-alt-ref', '0', '-pix_fmt', transparent ? 'yuva420p' : 'yuv420p', source,
		], { timeout: 10_000 });

		const layer: GraphicsLayer = {
			id: randomUUID(), kind: 'media', assetId: asset.id, anchor: 'top_left', horizontalMargin: 0, verticalMargin: 0,
			opacity: 100, withinSource: false, timing: { mode: 'always' },
		};
		const assets = new Map([[asset.id, asset]]);
		const snapshots = await GraphicsSnapshots.open(path.join(root, 'snapshots'));
		const video = { ...channelCreateSchema.parse({ name: 'Test TV', number: '1' }).video, width: 320, height: 180 };
		const native = await prepareGraphicsLayer(folder, layer, assets, sampleGraphicsContext, 1000, snapshots, video);
		const rotatedLayer = { ...layer, rotation: 10 };
		const rotated = await transformedGraphics(folder, [rotatedLayer], assets, sampleGraphicsContext, snapshots, video, undefined, ffmpeg, 'ffprobe')(rotatedLayer, 1000);
		expect(path.extname(native!.source.path)).toBe(transparent ? '.mkv' : '.webm');
		const { stdout: nativePixels } = await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-i', native!.source.path, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 5000 });
		expect(nativePixels[3]).toBe(transparent ? 0 : 255);
		expect(nativePixels[(32 * width + 32) * 4 + 3]).toBe(255);

		const { stdout: rotatedPixels } = await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-i', rotated!.source.path, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 5000 });
		const opaque = rotatedPixels.filter((value, index) => index % 4 === 3 && value === 255).length;
		expect(rotatedPixels[3]).toBe(0);
		expect(opaque).toBeGreaterThan(1200);
		if (transparent) {
			expect(opaque).toBeLessThan(2000);
		}
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);

it('preserves the transparent area of a downscaled GIF and returns to the background after a fade', async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'moirai-gif-alpha-'));
	try {
		const gif = path.join(root, 'overlay.gif');
		await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-f', 'lavfi', '-i', 'color=black@0:s=500x500:r=25:d=0.4,format=rgba,drawbox=x=200:y=200:w=100:h=100:color=red@1:t=fill:replace=1',
			'-filter_complex', '[0:v]split[p][s];[p]palettegen[pal];[s][pal]paletteuse', gif,
		], { timeout: 5000 });
		const channel = { ...channelCreateSchema.parse({ number: '2', name: 'Test TV' }), video: { ...channelCreateSchema.parse({ number: '2', name: 'Test TV' }).video, accel: null } };
		const config = toEtvChannelConfig({
			...channel, id: randomUUID(), createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
		}) as { normalization: { video: { filters: { scale: { flags: string } } } } };
		const flags = config.normalization.video.filters.scale.flags;
		const size = 192;
		const frameBytes = size * size * 3 / 2;
		const color = ['-f', 'lavfi', '-i', `color=c=0x244c75:s=${size}x${size}:r=25:d=0.4`];
		const output = ['-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-'];
		const options = { encoding: 'buffer' as const, timeout: 5000 };
		const { stdout: baseline } = await runGraphicsProcess(ffmpeg, [...color, ...output], options);
		const { stdout: result } = await runGraphicsProcess(ffmpeg, [
			...color, '-ignore_loop', '1', '-i', gif,
			'-filter_complex', `[1:v]scale=${size}:${size}:flags=${flags},format=yuva420p,fade=out:st=0.12:d=0.12:alpha=1[over];[0:v][over]overlay=format=yuv420`,
			...output,
		], options);
		expect(result.length).toBe(baseline.length);
		expect(result[0]).toBe(baseline[0]);
		const center = size * 96 + 96;
		expect(result[center]).not.toBe(baseline[center]);
		expect(result.subarray(-frameBytes)).toEqual(baseline.subarray(-frameBytes));
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
}, 15_000);
