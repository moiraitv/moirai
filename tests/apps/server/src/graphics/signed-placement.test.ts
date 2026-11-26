import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { channelCreateSchema, graphicsClockSize, graphicsSampleStart, hasGraphicsTransform, MAX_GRAPHICS_MARGIN_PERCENT, sampleGraphicsContext } from '@moirai/shared';
import { openGraphicsClock, prepareClockStill } from '@server/graphics/clock.js';
import { openCustomGraphicsCanvas, prepareCustomStill } from '@server/graphics/custom-canvas.js';
import { parseGraphics } from '@server/graphics/document.js';
import { graphicsExamples } from '@server/graphics/examples.js';
import { GraphicsSnapshots } from '@server/graphics/snapshots.js';
import { transformedGraphics } from '@server/graphics/transforms.js';
import { openGraphicsWeather, prepareWeatherStill } from '@server/graphics/weather.js';

const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Test' }), id: 'test-channel' };
const video = { ...channel.video, width: 640, height: 360 };
const inset = -MAX_GRAPHICS_MARGIN_PERCENT / 20;
const position = { anchor: 'top_left' as const, horizontalMargin: inset, verticalMargin: inset, withinSource: false };
const left = -video.width * inset / 100;
const top = -video.height * inset / 100;
const start = graphicsSampleStart;

async function snapshotsFixture() {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-signed-graphics-'));
	return { root, snapshots: await GraphicsSnapshots.open(root), close: () => rm(root, { recursive: true, force: true }) };
}

async function canvasImage(uri: string) {
	const response = await fetch(uri, { headers: { 'x-etv-offset-ms': '0', 'x-etv-duration-ms': '500' }, signal: AbortSignal.timeout(10_000) });
	expect(response.ok).toBe(true);
	return sharp(Buffer.from(await response.arrayBuffer()));
}

it('resolves a negative media offset before passing a cropped raster to Next', async () => {
	const fixture = await snapshotsFixture();
	try {
		const source = parseGraphics(graphicsExamples[1]!.yaml).layers.find(layer => layer.kind === 'shape')!;
		const rect = { ...source, ...position, width: undefined, rotation: undefined,
			shape: { ...source.shape, skewX: 0, skewY: 0, width: 200, height: 100 } };
		const layer = parseGraphics(JSON.stringify({ version: 1, layers: [rect] })).layers[0]!;
		expect(hasGraphicsTransform(layer)).toBe(true);
		const prepare = transformedGraphics(fixture.root, [layer], new Map(), sampleGraphicsContext, fixture.snapshots, video, undefined, null, 'ffprobe');
		const placed = await prepare(layer, 5_000);
		expect(placed).toMatchObject({ location: 'top_left', horizontal_margin_percent: 0, vertical_margin_percent: 0 });
		expect(await sharp(placed!.source.path).metadata()).toMatchObject({ width: rect.shape.width - left, height: rect.shape.height - top });
	}
	finally {
		await fixture.close();
	}
});

it('clips the same leading clock pixels from the still and signed APNG', async () => {
	const fixture = await snapshotsFixture();
	const clock = await openGraphicsClock('UTC');
	try {
		const [example] = parseGraphics(graphicsExamples[4]!.yaml).layers;
		if (example?.kind !== 'clock') {
			throw new Error('Expected the clock example');
		}
		const layer = { ...example, ...position, width: 20 };
		const fullWidth = video.width * layer.width / 100;
		const visible = { width: fullWidth - left, height: fullWidth * graphicsClockSize.height / graphicsClockSize.width - top };
		const still = await prepareClockStill(layer, start, 'UTC', video, undefined, 'ffprobe', fixture.snapshots);
		const full = await prepareClockStill({ ...layer, horizontalMargin: 0, verticalMargin: 0 }, start, 'UTC', video, undefined, 'ffprobe', fixture.snapshots);
		const canvas = await clock.layer(layer, start, 1_000, video, undefined, 'ffprobe');
		expect(still).toMatchObject({ horizontal_margin_percent: 0, vertical_margin_percent: 0 });
		expect(canvas?.layout.origin).toEqual({ x: 0, y: 0 });
		expect(canvas?.source.probe_hint?.video?.[0]).toMatchObject(visible);
		const intended = await sharp(full!.source.path).extract({ left, top, ...visible }).ensureAlpha().raw().toBuffer();
		expect(await sharp(still!.source.path).ensureAlpha().raw().toBuffer()).toEqual(intended);
		expect(await (await canvasImage(canvas!.source.uri)).ensureAlpha().raw().toBuffer()).toEqual(intended);
	}
	finally {
		await clock.close();
		await fixture.close();
	}
});

it('clips weather previews and both signed weather components without changing their layout size', async () => {
	const fixture = await snapshotsFixture();
	const weather = await openGraphicsWeather(undefined, 'UTC');
	try {
		const example = parseGraphics(graphicsExamples[6]!.yaml).layers.find(layer => layer.kind === 'weather')!;
		const layer = { ...example, ...position, width: 50, height: 50, timing: { mode: 'always' as const } };
		const width = video.width / 2 - left;
		const height = video.height / 2 - top;
		const still = await prepareWeatherStill(layer, start, 100, video, undefined, 'ffprobe', fixture.snapshots, 'UTC');
		const uncropped = await prepareWeatherStill({ ...layer, horizontalMargin: 0, verticalMargin: 0 }, start, 100, video, undefined, 'ffprobe', fixture.snapshots, 'UTC');
		const intended = await sharp(uncropped!.source.path).extract({ left, top, width, height }).raw().toBuffer();
		expect(await sharp(still!.source.path).raw().toBuffer()).toEqual(intended);
		const split = await weather.layers(layer, start, start + 1_000, video, undefined, 'ffprobe');
		expect(split?.canvases).toHaveLength(2);
		for (const canvas of split!.canvases) {
			expect(canvas.layout.origin).toEqual({ x: 0, y: 0 });
			expect(canvas.source.probe_hint?.video?.[0]).toMatchObject({ width, height });
			expect(await (await canvasImage(canvas.source.uri)).metadata()).toMatchObject({ width, height });
		}
	}
	finally {
		await weather.close();
		await fixture.close();
	}
});

it('clips the output of custom canvases and omits fully offscreen layers', async () => {
	const fixture = await snapshotsFixture();
	const custom = await openCustomGraphicsCanvas({ get: () => undefined, timeZone: 'UTC' });
	try {
		const layer = { ...position, id: randomUUID(), customLayerId: randomUUID(), kind: 'custom' as const, width: 50, height: 50, opacity: 100, timing: { mode: 'always' as const } };
		const image = await sharp({ create: { width: 320, height: 180, channels: 4, background: '#ff0000' } }).png().toBuffer();
		const still = await prepareCustomStill({ renderPreview: async () => image }, layer, sampleGraphicsContext, start, 100, video, undefined, 'ffprobe', fixture.snapshots, new AbortController().signal, new Map());
		const visible = { width: 320 - left, height: 180 - top };
		expect(await sharp(still!.source.path).metadata()).toMatchObject(visible);
		const now = Date.now();
		const describe = (layer: Parameters<typeof custom.layer>[0]) => custom.layer(layer, { ...channel, video }, sampleGraphicsContext, now, now + 1_000, undefined, 'ffprobe');
		const canvas = await describe(layer);
		expect(canvas?.layout.origin).toEqual({ x: 0, y: 0 });
		expect(await (await canvasImage(canvas!.source.uri)).metadata()).toMatchObject(visible);
		expect(await describe({ ...layer, horizontalMargin: -MAX_GRAPHICS_MARGIN_PERCENT })).toBeNull();
	}
	finally {
		await custom.close();
		await fixture.close();
	}
});
