import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { BUILTIN_ENCODING_PROFILES, channelCreateSchema, sampleGraphicsContext, type GraphicsLayer } from '@moirai/shared';
import { runGraphicsProcess } from '@server/graphics/assets.js';
import { openCustomGraphicsCanvas, prepareCustomStill } from '@server/graphics/custom-canvas.js';
import { CustomGraphicsRefreshes } from '@server/graphics/custom-refresh.js';
import * as customRuntime from '@server/graphics/custom-runtime.js';
import { GraphicsSnapshots } from '@server/graphics/snapshots.js';
import { WeatherRasters } from '@server/graphics/weather-rasters.js';

const fullFrame: Extract<GraphicsLayer, { kind: 'custom' }> = {
	id: randomUUID(), customLayerId: randomUUID(), kind: 'custom', anchor: 'top_left', width: 100, height: 100,
	horizontalMargin: 0, verticalMargin: 0, opacity: 100, withinSource: false, timing: { mode: 'always' },
};
const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Test' }), id: randomUUID() };
const runtime = { get: () => undefined, timeZone: 'UTC' };

it('keeps the Custom Layer canvas idle without published placements or context leases', async () => {
	vi.useFakeTimers();
	let canvas: Awaited<ReturnType<typeof openCustomGraphicsCanvas>> | undefined;
	try {
		canvas = await openCustomGraphicsCanvas(runtime);
		canvas.replace(channel.id, []);
		canvas.wake();
		expect(vi.getTimerCount()).toBe(0);
	}
	finally {
		await canvas?.close();
		vi.useRealTimers();
	}
});

it('reserves canvas context for an on-air layer and reclaims discarded preparations', async () => {
	const canvas = await openCustomGraphicsCanvas(runtime);
	const start = Date.now();
	const clock = vi.spyOn(Date, 'now');
	const opening = vi.spyOn(CustomGraphicsRefreshes.prototype, 'prepareOpening');
	let release: (() => void) | undefined;
	try {
		const future = start + 7_200_000;
		const duration = 10_000;
		const prepare = (from: number) => canvas.layer(fullFrame, channel, sampleGraphicsContext, from, from + duration, undefined, 'ffprobe');
		const published = (await prepare(future))!;
		canvas.retain([published]);
		canvas.replace(channel.id, [published]);
		let refused: number | undefined;
		for (let index = 1; index < 10_000; index++) {
			const from = future + index * duration;
			if (!await prepare(from)) {
				refused = from;
				break;
			}
		}
		expect(refused).toBeGreaterThan(future);
		expect(await prepare(start)).toBeDefined();
		clock.mockReturnValue(start + 3_600_000);
		await vi.waitFor(async () => expect(await prepare(refused!)).toBeDefined(), { timeout: 3_000 });
		clock.mockReturnValue(future);
		release = canvas.prepareOpening(channel.id);
		expect(opening).toHaveBeenCalledWith(expect.objectContaining({ context: sampleGraphicsContext }));
	}
	finally {
		release?.();
		opening.mockRestore();
		clock.mockRestore();
		await canvas.close();
	}
}, 15_000);

it('keeps fitted pixels during a refresh and clears them when Hide withholds the image', async () => {
	const video = { ...channel.video, width: 32, height: 18 };
	const png = (background: string) => sharp({ create: { width: video.width, height: video.height, channels: 4, background } }).png().toBuffer();
	const [red, green] = await Promise.all([png('#f00'), png('#0f0')]);
	const start = Date.now();
	let finishFit!: (pixels: Buffer) => void;
	const greenFit = new Promise<Buffer>(resolve => {
		finishFit = resolve;
	});
	let fittingReads = 0;
	const image = vi.spyOn(CustomGraphicsRefreshes.prototype, 'image').mockImplementation(target => {
		const elapsed = target.cursor! - start;
		if (elapsed === 500 && ++fittingReads === 2) {
			queueMicrotask(() => finishFit(green));
		}
		return elapsed < 500 ? { id: 1, revision: 1, png: red, at: start }
			: elapsed < 1_500 ? { id: 2, revision: 1, png: green, at: start + 500 } : undefined;
	});
	const fallback = vi.spyOn(CustomGraphicsRefreshes.prototype, 'fallback').mockImplementation((_target, _appearance, selected) =>
		selected.id === 2 ? { id: 1, revision: 1, png: red, at: start } : undefined);
	const hold = vi.spyOn(CustomGraphicsRefreshes.prototype, 'hold').mockImplementation((_target, _appearance, displayed) => displayed);
	const rasters = vi.spyOn(WeatherRasters.prototype, 'request').mockImplementation((_kind, key) =>
		key.startsWith('[1,') ? Promise.resolve(red) : greenFit);
	const canvas = await openCustomGraphicsCanvas(runtime);
	let folder: string | undefined;
	try {
		const layer = await canvas.layer(fullFrame, { ...channel, video }, sampleGraphicsContext, start, start + 2_000, undefined, 'ffprobe');
		const joined = await fetch(layer!.source.uri, { headers: { 'x-etv-offset-ms': '500', 'x-etv-duration-ms': '500' } });
		const firstPixels = await sharp(Buffer.from(await joined.arrayBuffer())).raw().toBuffer();
		expect([...firstPixels.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
		const response = await fetch(layer!.source.uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(5_000) });
		expect(response.ok).toBe(true);
		folder = await mkdtemp(path.join(os.tmpdir(), 'moirai-custom-refresh-'));
		const file = path.join(folder, 'refresh.apng');
		await writeFile(file, Buffer.from(await response.arrayBuffer()));
		const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
			'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 5_000 });
		const frameBytes = video.width * video.height * 4;
		expect(stdout).toHaveLength(4 * frameBytes);
		expect([0, 1, 2, 3].map(index => [...stdout.subarray(index * frameBytes, index * frameBytes + 4)]))
			.toEqual([[255, 0, 0, 255], [255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 0, 0]]);
	}
	finally {
		finishFit(green);
		image.mockRestore();
		fallback.mockRestore();
		hold.mockRestore();
		rasters.mockRestore();
		await canvas.close();
		if (folder) {
			await rm(folder, { recursive: true, force: true });
		}
	}
});

it.each(['idle prewarm', 'cold tune', 'direct input open'])('sends the first Custom Layer image during %s', async mode => {
	const config = { name: 'Scoreboard', endpoint: null, refresh: { mode: 'appearance' as const }, onFailure: 'hide' as const, script: '' };
	const definition = { version: 1, controller: new AbortController(), record: { id: fullFrame.customLayerId, nameKey: 'scoreboard', config, credentials: null } };
	const png = await sharp({ create: { width: 16, height: 9, channels: 4, background: '#ff0000' } }).png().toBuffer();
	let completeRender!: (image: Buffer) => void;
	const render = new Promise<Buffer>(resolve => {
		completeRender = resolve;
	});
	const scripted = vi.spyOn(customRuntime, 'renderCustomGraphics').mockReturnValue(render);
	const canvas = await openCustomGraphicsCanvas({ ...runtime, get: () => definition }, () => false, () => mode === 'idle prewarm');
	let releaseOpening: (() => void) | undefined;
	try {
		const start = Date.now();
		const video = { ...channel.video, width: 160, height: 90 };
		const layer = await canvas.layer(fullFrame, { ...channel, video }, sampleGraphicsContext, start, start + 10_000, undefined, 'ffprobe');
		canvas.replace(channel.id, [layer!]);
		if (mode === 'cold tune') {
			releaseOpening = canvas.prepareOpening(channel.id);
		}
		if (mode !== 'direct input open') {
			await vi.waitFor(() => expect(scripted).toHaveBeenCalledOnce(), { timeout: 3_000 });
		}

		const response = await fetch(layer!.source.uri, {
			headers: { 'x-etv-offset-ms': '0', 'x-etv-duration-ms': '1000' }, signal: AbortSignal.timeout(5_000),
		});
		expect(response.ok).toBe(true);
		await vi.waitFor(() => expect(scripted).toHaveBeenCalledOnce());
		completeRender(png);
		const firstFrame = await sharp(Buffer.from(await response.arrayBuffer())).raw().toBuffer();
		expect([...firstFrame.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
		expect(scripted).toHaveBeenCalledOnce();
	}
	finally {
		completeRender(png);
		releaseOpening?.();
		await canvas.close();
		scripted.mockRestore();
	}
});

it.each(['periodic', 'slot-end'] as const)('warms and fits a %s appearance at publication before the channel is tuned', async mode => {
	const config = { name: 'Scoreboard', endpoint: null, refresh: { mode: 'appearance' as const }, onFailure: 'hide' as const, script: '' };
	const definition = { version: 1, controller: new AbortController(), record: { id: fullFrame.customLayerId, nameKey: 'scoreboard', config, credentials: null } };
	const png = await sharp({ create: { width: 16, height: 9, channels: 4, background: '#ff0000' } }).png().toBuffer();
	const scripted = vi.spyOn(customRuntime, 'renderCustomGraphics').mockResolvedValue(png);
	const fits = vi.spyOn(WeatherRasters.prototype, 'prefetch');
	const requests = vi.spyOn(WeatherRasters.prototype, 'request');
	const canvas = await openCustomGraphicsCanvas({ ...runtime, get: () => definition });
	let release: (() => void) | undefined;
	try {
		const start = Date.now();
		const appearance = { phase: 40_000, hold: 19_500, fade: 250 };
		const timing = mode === 'periodic' ? { mode, clock: 'content' as const, frequency: 60_000, ...appearance }
			: { mode: 'once' as const, anchor: mode, ...appearance };
		const layer = { ...fullFrame, timing };
		const video = { ...channel.video, width: 160, height: 90 };
		const origin = mode === 'slot-end' ? start + appearance.phase : undefined;
		const output = await canvas.layer(layer, { ...channel, video }, sampleGraphicsContext, start, start + 120_000, undefined, 'ffprobe', origin);
		canvas.retain([output!]);
		canvas.replace(channel.id, [output!]);
		await Promise.resolve();
		expect(scripted).toHaveBeenCalledOnce();
		expect(scripted.mock.calls[0]?.[3]).toBe(start + layer.timing.phase);
		await vi.waitFor(() => expect(fits.mock.results.filter(result => result.value instanceof Promise)).toHaveLength(2), { timeout: 3_000 });
		await Promise.all(fits.mock.results.map(result => result.value));

		release = canvas.prepareOpening(channel.id);
		const firstPixels = async (offset: number) => {
			const response = await fetch(output!.source.uri, {
				headers: { 'x-etv-offset-ms': String(offset), 'x-etv-duration-ms': '100' }, signal: AbortSignal.timeout(5_000),
			});
			expect(response.ok).toBe(true);
			return (await sharp(Buffer.from(await response.arrayBuffer())).raw().toBuffer()).subarray(0, 4);
		};
		const fade = await firstPixels(layer.timing.phase + layer.timing.fade / 2);
		expect([...fade.subarray(0, 3)]).toEqual([255, 0, 0]);
		expect(fade[3]).toBeGreaterThanOrEqual(127);
		expect(fade[3]).toBeLessThanOrEqual(128);
		expect([...(await firstPixels(layer.timing.phase + layer.timing.fade))]).toEqual([255, 0, 0, 255]);
		expect(scripted).toHaveBeenCalledOnce();
		expect(requests).not.toHaveBeenCalled();
	}
	finally {
		release?.();
		await canvas.close();
		scripted.mockRestore();
		fits.mockRestore();
		requests.mockRestore();
	}
});

it('cancels idle rendering when a channel is unpublished', async () => {
	const config = { name: 'Scoreboard', endpoint: null, refresh: { mode: 'appearance' as const }, onFailure: 'hide' as const, script: '' };
	const definition = { version: 1, controller: new AbortController(), record: { id: fullFrame.customLayerId, nameKey: 'scoreboard', config, credentials: null } };
	let started!: (signal: AbortSignal) => void;
	const opening = new Promise<AbortSignal>(resolve => {
		started = resolve;
	});
	const scripted = vi.spyOn(customRuntime, 'renderCustomGraphics').mockImplementation(async (_config, _context, _response, _at, _zone, signal) => {
		started(signal);
		return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
	});
	const canvas = await openCustomGraphicsCanvas({ ...runtime, get: () => definition });
	try {
		const start = Date.now();
		const output = await canvas.layer(fullFrame, channel, sampleGraphicsContext, start, start + 60_000, undefined, 'ffprobe');
		canvas.replace(channel.id, [output!]);
		const signal = await opening;
		canvas.replace(channel.id, []);
		expect(signal.aborted).toBe(true);
	}
	finally {
		await canvas.close();
		scripted.mockRestore();
	}
});

it('sends the complete canvas when Next requests an item far ahead of airtime', async () => {
	const canvas = await openCustomGraphicsCanvas(runtime);
	try {
		const start = Date.now() + 50_000;
		const duration = 4_000;
		const layer = await canvas.layer(fullFrame, { ...channel, video: { ...channel.video, width: 320, height: 180 } }, sampleGraphicsContext, start, start + duration, undefined, 'ffprobe');
		expect(layer).toBeTruthy();
		const response = await fetch(layer!.source.uri, {
			headers: { 'x-etv-offset-ms': '0', 'x-etv-duration-ms': String(duration) },
			signal: AbortSignal.timeout(10_000),
		});
		expect(response.ok).toBe(true);
		const apng = Buffer.from(await response.arrayBuffer());
		const control = apng.indexOf('acTL');
		expect(control).toBeGreaterThan(0);
		expect(apng.readUInt32BE(control + 4)).toBe(duration / 500);
		expect(apng.subarray(-8, -4).toString()).toBe('IEND');
	}
	finally {
		await canvas.close();
	}
}, 15_000);

it('keeps a full-frame placement at the built-in 4K profile in live playout and preview', async () => {
	const folder = await mkdtemp(path.join(os.tmpdir(), 'moirai-custom-preview-'));
	try {
		const canvas = await openCustomGraphicsCanvas(runtime);
		try {
			const { video } = BUILTIN_ENCODING_PROFILES.find(profile => profile.name === '4K')!;
			const start = Date.now();
			const layer = await canvas.layer(fullFrame, { ...channel, video }, sampleGraphicsContext, start, start + 1_000, undefined, 'ffprobe');
			expect(layer).toMatchObject({ layout: { origin: { x: 0, y: 0 } },
				source: { probe_hint: { video: [expect.objectContaining({ width: video.width, height: video.height })] } } });
			const response = await fetch(layer!.source.uri, {
				headers: { 'x-etv-offset-ms': '0', 'x-etv-duration-ms': '1000' }, signal: AbortSignal.timeout(10_000),
			});
			expect(response.ok).toBe(true);
			const canvasImage = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
			expect(canvasImage).toMatchObject({ width: video.width, height: video.height });

			const png = await sharp({ create: { width: 32, height: 18, channels: 4, background: '#ff0000' } }).png().toBuffer();
			const snapshots = await GraphicsSnapshots.open(folder);
			const still = await prepareCustomStill(
				{ renderPreview: async () => png },
				fullFrame,
				sampleGraphicsContext,
				start,
				100,
				video,
				undefined,
				'ffprobe',
				snapshots,
				AbortSignal.timeout(10_000),
				new Map(),
			);
			expect(still).toMatchObject({ horizontal_margin_percent: 0, vertical_margin_percent: 0 });
			const { width, height } = await sharp(still!.source.path).metadata();
			expect({ width, height }).toEqual({ width: video.width, height: video.height });
		}
		finally {
			await canvas.close();
		}
	}
	finally {
		await rm(folder, { recursive: true, force: true });
	}
});
