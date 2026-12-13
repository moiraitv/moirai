import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { CHANNEL_STARTUP_SEGMENTS, channelCreateSchema, graphicsTimeFormatter } from '@moirai/shared';
import * as pacing from '@server/graphics/canvas-pacing.js';
import { loadConfig } from '@server/config.js';
import { createDatabase } from '@server/db/index.js';
import { GraphicsClockSizeError, graphicsClockRasterLimit, openGraphicsClock, prepareClockStill, type GraphicsClock } from '@server/graphics/clock.js';
import { runGraphicsProcess } from '@server/graphics/assets.js';
import { parseGraphics } from '@server/graphics/document.js';
import { graphicsExamples } from '@server/graphics/examples.js';
import { configureGraphicsFonts } from '@server/graphics/fonts.js';
import { renderGraphicsSampleClip } from '@server/graphics/preview.js';
import { GraphicsSnapshots } from '@server/graphics/snapshots.js';
import { resumeRtspGraphics } from '@server/graphics/rtsp-playout.js';
import { Repository } from '@server/repository/index.js';

const engine = process.env.MOIRAI_TEST_GRAPHICS_ENGINE;

it('selects Fontconfig only on a configured Mac and respects an explicit font backend', async () => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-clock-fonts-'));
	const config = path.join(directory, 'fonts.conf');
	try {
		vi.stubEnv('FONTCONFIG_FILE', config);
		vi.stubEnv('PANGOCAIRO_BACKEND', undefined);
		configureGraphicsFonts();
		expect(process.env.PANGOCAIRO_BACKEND).toBeUndefined();

		await writeFile(config, '<fontconfig/>');
		configureGraphicsFonts();
		expect(process.env.PANGOCAIRO_BACKEND).toBe(process.platform === 'darwin' ? 'fontconfig' : undefined);

		vi.stubEnv('PANGOCAIRO_BACKEND', 'coretext');
		configureGraphicsFonts();
		expect(process.env.PANGOCAIRO_BACKEND).toBe('coretext');
	}
	finally {
		vi.unstubAllEnvs();
		await rm(directory, { recursive: true, force: true });
	}
});

it.each([CHANNEL_STARTUP_SEGMENTS.min, CHANNEL_STARTUP_SEGMENTS.max])(
	'limits a joined clock to the requested window and the remaining lead with %i startup segments',
	async readySegmentCount => {
		const [layer] = parseGraphics(graphicsExamples[4]!.yaml).layers;
		if (layer?.kind !== 'clock') {
			throw new Error('Expected the clock example');
		}
		const video = channelCreateSchema.parse({ number: '1', name: 'Test', video: { width: 320, height: 180 } }).video;
		const service = await openGraphicsClock('UTC');
		const start = Date.parse('2026-03-08T09:00:00Z');
		const offset = 60_000;
		const lead = pacing.canvasReadAheadMs(readySegmentCount);
		const wall = vi.spyOn(Date, 'now').mockReturnValue(start + offset - lead + 5_000);
		const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0);
		const wait = vi.spyOn(pacing, 'waitForCanvasFrame').mockResolvedValue(undefined);
		try {
			const canvas = await service.layer(layer, start, 3_600_000, video, undefined, 'ffprobe', readySegmentCount);
			const response = await fetch(canvas!.source.uri, {
				headers: { 'x-etv-offset-ms': String(offset), 'x-etv-duration-ms': '8000', connection: 'close' },
				signal: AbortSignal.timeout(20_000),
			});
			expect(response.ok).toBe(true);
			const png = Buffer.from(await response.arrayBuffer());
			// Eight seconds plus the end boundary and the extra framesync frame.
			expect(png.readUInt32BE(png.indexOf('acTL') + 4)).toBe(10);
			expect(png.toString('latin1').split('fcTL')).toHaveLength(11);
			expect(wait.mock.calls.map(([deadline]) => deadline)).toEqual([1000, 2000, 3000, 4000]);
		}
		finally {
			wait.mockRestore();
			elapsed.mockRestore();
			wall.mockRestore();
			await service.close();
		}
	},
	30_000,
);

it('formats midnight and the spring-forward boundary in the broadcast zone', () => {
	const format = graphicsTimeFormatter('America/Los_Angeles', true);
	expect(format.format(new Date('2026-01-02T08:00:00Z'))).toBe('00:00:00');
	expect(format.format(new Date('2026-03-08T09:59:59Z'))).toBe('01:59:59');
	expect(format.format(new Date('2026-03-08T10:00:00Z'))).toBe('03:00:00');
});

it('uses the same clock raster size limit for still previews and live layers', async () => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-clock-size-'));
	let service: GraphicsClock | undefined;
	try {
		const [example] = parseGraphics(graphicsExamples[4]!.yaml).layers;
		if (example?.kind !== 'clock') {
			throw new Error('Expected the clock example');
		}
		const snapshots = await GraphicsSnapshots.open(directory);
		const layer = { ...example, width: 25 };
		const video = {
			...channelCreateSchema.parse({ number: '1', name: 'Test' }).video,
			width: graphicsClockRasterLimit.width * 4,
			height: graphicsClockRasterLimit.height * 8,
		};
		const start = Date.parse('2026-03-08T09:59:54Z');
		const still = await prepareClockStill(layer, start, 'UTC', video, undefined, 'ffprobe', snapshots);
		expect(await sharp(still!.source.path).metadata()).toMatchObject(graphicsClockRasterLimit);

		service = await openGraphicsClock('UTC');
		const canvas = await service.layer(layer, start, 9000, video, undefined, 'ffprobe');
		expect(canvas?.source.probe_hint?.video?.[0]).toMatchObject(graphicsClockRasterLimit);

		const oversized = { ...video, width: video.width + 8 };
		await expect(prepareClockStill(layer, start, 'UTC', oversized, undefined, 'ffprobe', snapshots))
			.rejects.toBeInstanceOf(GraphicsClockSizeError);
		await expect(service.layer(layer, start, 9000, oversized, undefined, 'ffprobe'))
			.rejects.toBeInstanceOf(GraphicsClockSizeError);
	}
	finally {
		await service?.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 15_000);

it.skipIf(!engine || !existsSync(engine))('streams signed clock pixels with alpha and the correct mid-item timestamp', async () => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-clock-stream-'));
	const service = await openGraphicsClock('America/Los_Angeles');
	try {
		const [layer] = parseGraphics(graphicsExamples[4]!.yaml).layers;
		if (layer?.kind !== 'clock') {
			throw new Error('Expected the clock example');
		}
		const video = channelCreateSchema.parse({ number: '1', name: 'Test' }).video;
		const start = Date.parse('2026-03-08T09:59:54Z');
		const canvas = (await service.layer(layer, start, 9000, video, undefined, 'ffprobe'))!;
		const alternate = (await service.layer(layer, start + 6000, 3000, video, undefined, 'ffprobe'))!;
		const rejected = await fetch(canvas.source.uri + '0', { headers: { 'x-etv-offset-ms': '6000' } });
		expect(rejected.status).toBe(404);
		const download = async (uri: string, offset: number) => {
			const response = await fetch(uri, { headers: { 'x-etv-offset-ms': String(offset) }, signal: AbortSignal.timeout(20_000) });
			expect(response.ok).toBe(true);
			const file = path.join(directory, `clock-${offset}.apng`);
			await writeFile(file, Buffer.from(await response.arrayBuffer()));
			return file;
		};
		const frame = async (file: string) => {
			const { stdout } = await runGraphicsProcess('ffmpeg', [
				'-v', 'error', '-i', file, '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-',
			], { encoding: 'buffer', timeout: 8000 });
			return await sharp(stdout).raw().toBuffer();
		};
		const actual = await frame(await download(canvas.source.uri, 6000));
		expect(actual).toEqual(await frame(await download(alternate.source.uri, 0)));
		const [resumed] = resumeRtspGraphics({ start, layers: [canvas] }, start + 6000, service);
		if (resumed?.kind !== 'canvas' || resumed.source.source_type !== 'http') {
			throw new Error('Expected a clock rebased for the RTSP join');
		}
		expect(await frame(await download(resumed.source.uri, 0))).toEqual(actual);
		expect(actual[3]).toBe(0);
		const { stdout: timestamps } = await runGraphicsProcess('ffprobe', [
			'-v', 'error', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', await download(canvas.source.uri, 6250),
		], { timeout: 8000 });
		expect(timestamps.trim().split('\n').map(Number).slice(0, 3)).toEqual([0, 0.75, 1.75]);
	}
	finally {
		await service.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 60_000);

it.skipIf(!engine || !existsSync(engine))('renders an advancing clock through Next in the sample gallery clip', async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'moirai-clock-test-'));
	const database = createDatabase(':memory:', 'drizzle');
	try {
		const config = loadConfig({ dataDir: root, playbackEnginePath: engine! });
		const document = parseGraphics(graphicsExamples[4]!.yaml);
		const clip = await renderGraphicsSampleClip(config, new Repository(database.db), document);
		const file = path.join(root, 'clock.mp4');
		await writeFile(file, clip);
		const { stdout } = await runGraphicsProcess('ffmpeg', [
			'-v', 'error', '-i', file, '-vf', 'crop=145:50:480:6,fps=1', '-f', 'framemd5', '-',
		], { timeout: 10_000 });
		expect(new Set(stdout.split('\n').filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1))).size).toBeGreaterThan(2);
	}
	finally {
		database.close();
		await rm(root, { recursive: true, force: true });
	}
}, 35_000);
