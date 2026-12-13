import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sensible from '@fastify/sensible';
import { toEtvChannelConfig, toEtvPlayout, type EtvPlayoutItem } from '@moirai/ersatztv-contract';
import { channelCreateSchema, DEFAULT_WEATHER_REFRESH_MINUTES, MOCK_WEATHER_SOURCE, type Channel, type GraphicsLayer } from '@moirai/shared';
import Fastify from 'fastify';
import { validatorCompiler } from 'fastify-type-provider-zod';
import { runGraphicsProcess } from '@server/graphics/assets.js';
import { parseGraphics } from '@server/graphics/document.js';
import { GRAPHICS_FADE_BUDGET_WARNING, publishGraphicsChunks, type PublishedGraphicsPlayoutItem } from '@server/graphics/playout-chunks.js';
import { decorateGraphics } from '@server/graphics/playout.js';
import { graphicsPreviewExecutable } from '@server/graphics/preview.js';
import { graphicsTiming } from '@server/graphics/render.js';
import { resumeRtspGraphics } from '@server/graphics/rtsp-playout.js';
import { type GraphicsSegment } from '@server/graphics/segments.js';
import { GraphicsSnapshots } from '@server/graphics/snapshots.js';
import { openGraphicsWeather } from '@server/graphics/weather.js';
import { ExternalMediaService } from '@server/media/external-media-service.js';
import { externalMediaWorkerUrl, rtspGraphicsPublicationKey, verifyExternalMediaWorkerUrl } from '@server/playback/external-media-reference.js';
import { externalFailedItem } from '@server/playback/external-media-recovery.js';
import type { Repository } from '@server/repository/index.js';
import { responseSerializerCompiler } from '@server/routes/contracts.js';
import { registerExternalMediaWorkerRoutes } from '@server/routes/external-media.js';
import * as weatherArt from '@server/graphics/weather-art.js';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';

const splitModes = ['local', 'http-file', 'rtsp-live'] as const;
type Mode = typeof splitModes[number] | 'hls-live';
const origin = 'http://127.0.0.1:5000';
const secret = 'playout-chunks-test';
const engine = process.env.MOIRAI_TEST_GRAPHICS_ENGINE;
const ffmpeg = process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg';

async function playlistRuns(output: string): Promise<string[][]> {
	const playlist = await readFile(path.join(output, 'live.m3u8'), 'utf8');
	return playlist.split('#EXT-X-DISCONTINUITY\n').map(run => run.match(/^live\d+\.ts$/gm) ?? []).filter(run => run.length);
}

function shape(frequency: number, phase = 0, cutoff?: number): GraphicsLayer {
	return {
		id: randomUUID(), kind: 'shape', anchor: 'top_left', horizontalMargin: 0, verticalMargin: 0, opacity: 100, withinSource: false,
		width: 20, shape: { primitive: 'rectangle', width: 32, height: 32, fill: '#ffffff', stroke: '#000000', strokeWidth: 0, radius: 0 },
		timing: { mode: 'periodic', clock: 'content', frequency, phase, fade: 10, hold: frequency - 20, ...(cutoff ? { cutoff } : {}) },
	};
}

function weatherOnce(phase: number): Extract<GraphicsLayer, { kind: 'weather' }> {
	return {
		id: randomUUID(), kind: 'weather', anchor: 'center', horizontalMargin: 0, verticalMargin: 0, opacity: 100,
		withinSource: false, width: 50, height: 50, timing: { mode: 'once', phase, fade: 250, hold: 500 },
		weather: { source: MOCK_WEATHER_SOURCE, location: { latitude: 47, longitude: -115 }, units: 'imperial',
			presentation: { mode: 'current' }, fields: ['temperature'], unavailable: 'hide' },
	};
}

async function fixture(mode: Mode, layers: GraphicsLayer[], duration: number, start = Math.ceil(Date.now() / 30_000) * 30_000 + 60_000) {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-chunk-test-'));
	const preset = randomUUID();
	const segmentId = randomUUID();
	const programId = randomUUID();
	const finish = start + duration;
	const from = new Date(start).toISOString();
	const to = new Date(finish).toISOString();
	const date = from.slice(0, 10);
	const segment: GraphicsSegment = { id: segmentId, role: 'primary', start: from, finish: to, title: 'Recorded original',
		programId, mediaItemId: null, ...(mode === 'local' ? {} : { externalSourceType: mode }) };
	const channel: Channel = { ...channelCreateSchema.parse({ number: '7', name: 'Chunked', video: { width: 320, height: 180 },
		graphicsPresetId: preset }), id: randomUUID(), createdAt: from, updatedAt: from };
	const id = mode === 'local' ? `${segmentId}:${date}` : `external:${segmentId}:${date}`;
	const item = { id, start: from, finish: to, inPointMs: null, outPointMs: null };
	const uri = mode === 'local' ? '' : externalMediaWorkerUrl(origin, secret, programId, mode, id, finish + 60_000);
	const seekable = mode === 'local' || mode === 'http-file';
	const seek = { inPointMs: 2_000, outPointMs: duration + 2_000, subtitle: { path: '/fixture.ass', offsetMs: 250 },
		audioStreamIndex: 2, videoStreamIndex: 1 };
	const source: EtvPlayoutItem = mode === 'local' ? { type: 'local', path: '/fixture.mp4', ...item, ...seek }
		: mode === 'rtsp-live' ? { type: 'external-rtsp', uri, ...item }
			: { type: 'http', uri, live: !seekable, ...item, ...(seekable ? seek : {}) };
	const filename = 'fixture.json';
	const document = parseGraphics(JSON.stringify({ version: 1, layers }));
	async function publish(weather?: Awaited<ReturnType<typeof openGraphicsWeather>>, signing = true) {
		const files = new Map([[filename, JSON.stringify(toEtvPlayout([source]))]]);
		const snapshots = await GraphicsSnapshots.open(path.join(root, 'snapshots'));
		const result = await decorateGraphics(
			root,
			new Map([[preset, { document, assets: new Map() }]]),
			channel,
			[segment],
			files,
			() => false,
			snapshots,
			undefined,
			'UTC',
			undefined,
			undefined,
			weather,
			undefined,
			undefined,
			signing ? { origin, secret } : undefined,
		);
		const { items } = JSON.parse(result.files.get(filename)!) as { items: PublishedGraphicsPlayoutItem[] };
		return { ...result, items };
	}
	return { publish, root, channel, id, segmentId, programId, start, finish, cleanup: () => rm(root, { recursive: true, force: true }) };
}

it.each(splitModes)('publishes contiguous, repeatable chunks for %s with intact tracks and timing', async mode => {
	const frequency = 1_000;
	const duration = 130 * frequency;
	const layers = [shape(frequency), shape(frequency, frequency - 5)];
	const setup = await fixture(mode, layers, duration);
	try {
		const result = await setup.publish();
		const republished = await setup.publish();
		expect(result.issue).toBeUndefined();
		expect(result.items).toHaveLength(2);
		expect(republished.files).toEqual(result.files);
		const [first, second] = result.items;
		const boundary = Date.parse(second!.start);
		const elapsed = boundary - setup.start;
		expect(first!.id).not.toBe(second!.id);
		expect(Date.parse(first!.start)).toBe(setup.start);
		expect(first!.finish).toBe(second!.start);
		expect(Date.parse(second!.finish)).toBe(setup.finish);
		expect(first!.graphics).toHaveLength(layers.length);
		expect(second!.graphics).toHaveLength(layers.length);
		expect(second!.graphics?.[0]).toMatchObject({ timing: { clock: 'wall', phase_offset_ms: setup.start % frequency } });
		if (mode === 'local' || mode === 'http-file') {
			expect(first!.source).toMatchObject({ in_point_ms: 2_000, out_point_ms: elapsed + 2_000 });
			expect(second!.source).toMatchObject({ in_point_ms: elapsed + 2_000, out_point_ms: duration + 2_000 });
			expect(second!.tracks).toMatchObject({ audio: { stream_index: 2 }, video: { stream_index: 1 },
				subtitle: { source: { in_point_ms: elapsed + 2_250, out_point_ms: duration + 2_250 } } });
		}
		else {
			expect(first!.source?.in_point_ms).toBeUndefined();
			expect(second!.source?.in_point_ms).toBeUndefined();
			expect(elapsed).toBeGreaterThanOrEqual(60_000);
			expect(setup.finish - boundary).toBeGreaterThanOrEqual(60_000);
		}
		if (mode === 'rtsp-live') {
			expect(externalFailedItem(JSON.stringify({ message: `item ${second!.id} failed, replacing with fallback` }))).toEqual({
				segmentId: setup.segmentId, chunk: { id: second!.id, start: boundary, finish: setup.finish },
			});
			const params = new URL(second!.source!.uri!).searchParams;
			expect(params.get('item')).toBe(second!.id);
			const revision = params.get('rev')!;
			expect(verifyExternalMediaWorkerUrl(secret, setup.programId, mode, second!.id, Number(params.get('exp')), params.get('sig')!, revision)).toBe(true);
			expect(verifyExternalMediaWorkerUrl(secret, setup.programId, mode, second!.id, Number(params.get('exp')), params.get('sig')!)).toBe(false);
			expect(second!.graphics?.[1]?.source.source_type).toBe('lavfi');
			const repo = { rtspProbeHints: { source: () => ({ url: 'rtsp://192.168.40.2/feed', cached: null }) } } as unknown as Repository;
			const service = new ExternalMediaService(repo, secret, '');
			service.origin = origin;
			let retainOldDocument = true;
			service.rtspGraphics = (id, at, version) => retainOldDocument
				? resumeRtspGraphics(result.rtspGraphics.get(rtspGraphicsPublicationKey(id, version))!, at) : undefined;
			let release = () => {};
			const gate = new Promise<void>(resolve => {
				release = resolve;
			});
			const lookup = vi.spyOn(service.rtspHints, 'resolve').mockImplementation(async () => {
				await gate;
				return { uri: 'rtsp://192.168.40.2/feed', hint: undefined };
			});
			const app = Fastify();
			try {
				await app.register(sensible);
				app.setValidatorCompiler(validatorCompiler);
				app.setSerializerCompiler(responseSerializerCompiler);
				registerExternalMediaWorkerRoutes(app, service);
				const tuneAt = new Date(boundary + 50).toISOString();
				const callback = app.inject({ url: second!.source!.uri!, headers: {
					'x-etv-dynamic-id': second!.id, 'x-etv-now': tuneAt, 'x-etv-until': second!.finish,
				} }).then(response => response);
				await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
				retainOldDocument = false;
				release();
				const response = await callback;
				expect(response.statusCode).toBe(200);
				const resumed = response.json();
				expect(resumed).toMatchObject({ id: second!.id, start: tuneAt, finish: second!.finish, source: { source_type: 'rtsp' } });
				expect(resumed.graphics[1]).toMatchObject({ source: { source_type: 'local' }, timing: { clock: 'wall',
					phase_offset_ms: (setup.start + frequency - 5) % frequency } });
			}
			finally {
				release();
				await app.close();
				service.closeResolvers();
			}
		}
	}
	finally {
		await setup.cleanup();
	}
});

it('keeps RTSP playback whole and drops the densest layer when even a one-minute chunk is too expensive', async () => {
	const duration = 240_000;
	const setup = await fixture('rtsp-live', [shape(100), shape(1_000)], duration);
	try {
		const { issue, items } = await setup.publish();
		expect(issue).toBe(GRAPHICS_FADE_BUDGET_WARNING);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ id: setup.id, graphics: [{ timing: { frequency_ms: 1_000 } }] });
	}
	finally {
		await setup.cleanup();
	}
});

it('keeps subtitle-conversion items whole so Next can reuse the original subtitle cache key', async () => {
	const setup = await fixture('http-file', [shape(500), shape(3_000)], 130_000);
	setup.channel.subtitleMode = 'convert';
	try {
		const { issue, items } = await setup.publish();
		expect(issue).toBe(GRAPHICS_FADE_BUDGET_WARNING);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ id: setup.id, graphics: [{ timing: { frequency_ms: 3_000 } }] });
	}
	finally {
		await setup.cleanup();
	}
});

it('keeps an animated overlay on the original item when another layer exceeds the fade budget', () => {
	const duration = 130_000;
	const start = Date.now();
	const logo = { kind: 'media', source: { source_type: 'local', path: '/fixture.apng' },
		location: 'top_left', horizontal_margin_percent: 0, vertical_margin_percent: 0, opacity_percent: 100, within_source_content: false } as const;
	const fast = { ...logo, source: { source_type: 'local', path: '/fixture.png' } as const,
		timing: graphicsTiming(shape(500).timing, duration)! };
	const original = { id: 'feature', start: new Date(start).toISOString(), finish: new Date(start + duration).toISOString(),
		source: { source_type: 'local', path: '/feature.mp4' }, graphics: [logo, fast] };
	const { items, omitted } = publishGraphicsChunks(original, { rtsp: new Map(), sizes: new Map(), subtitleMode: 'burn' });
	expect(omitted).toBe(true);
	expect(items).toEqual([{ ...original, graphics: [logo] }]);
});

it('keeps the original signed RTSP item if its continuation cannot be signed', async () => {
	const setup = await fixture('rtsp-live', [shape(500), shape(3_000)], 130_000);
	try {
		const { issue, items } = await setup.publish(undefined, false);
		expect(issue).toBe(GRAPHICS_FADE_BUDGET_WARNING);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ id: setup.id, source: { source_type: 'dynamic' }, graphics: [{ timing: { frequency_ms: 3_000 } }] });
	}
	finally {
		await setup.cleanup();
	}
});

it.each(['local', 'http-file', 'hls-live', 'rtsp-live'] as const)('publishes independent current conditions for %s at safe boundaries', async mode => {
	const interval = DEFAULT_WEATHER_REFRESH_MINUTES * 60_000;
	const tail = 12_000;
	const setup = await fixture(mode, [{ ...weatherOnce(0), timing: { mode: 'always' } }], interval + tail);
	let weather: Awaited<ReturnType<typeof openGraphicsWeather>> | undefined;
	try {
		weather = await openGraphicsWeather();
		const result = await setup.publish(weather);
		const seekable = mode === 'local' || mode === 'http-file';
		expect(result.issue).toBeUndefined();
		expect(result.items).toHaveLength(seekable ? 2 : 1);
		for (const item of result.items) {
			expect(item.graphics).toMatchObject([
				{ kind: 'canvas', source: { probe_hint: { video: [{ frame_rate: '2/1' }] } } },
				{ kind: 'canvas', source: { probe_hint: { video: [{ frame_rate: '8/1' }] } } },
			]);
		}
		const [first, next] = result.items;
		if (seekable) {
			expect(first!.finish).toBe(next!.start);
			expect(Date.parse(next!.start)).toBe(setup.start + interval);
			expect(first!.source).toMatchObject({ in_point_ms: 2_000, out_point_ms: interval + 2_000 });
			expect(next!.source).toMatchObject({ in_point_ms: interval + 2_000, out_point_ms: interval + tail + 2_000 });
		}
		else {
			expect(Date.parse(first!.finish)).toBe(setup.finish);
		}
		expect((await setup.publish(weather)).files).toEqual(result.files);
	}
	finally {
		await weather?.close();
		await setup.cleanup();
	}
});

it('keeps both 30-second weather layers on a single full-day live item', async () => {
	const layers = [0, 15_000].map((phase, index): GraphicsLayer => ({
		id: randomUUID(), kind: 'weather', anchor: 'top_center', horizontalMargin: 0, verticalMargin: 0, opacity: 100, withinSource: false,
		width: 41.1, height: 12.8, timing: { mode: 'periodic', clock: 'wall', frequency: 30_000, phase, fade: 1_000, hold: 13_000 },
		weather: { source: 'mock', location: { latitude: 47, longitude: -115 }, units: 'imperial',
			presentation: index ? { mode: 'forecast', start: 0, end: 6 } : { mode: 'current' }, fields: ['temperature'], unavailable: 'last-known' },
	}));
	const setup = await fixture('hls-live', layers, 86_400_000);
	let weather: Awaited<ReturnType<typeof openGraphicsWeather>> | undefined;
	try {
		weather = await openGraphicsWeather();
		const { issue, items, weatherDemands } = await setup.publish(weather);
		expect(issue).toBeUndefined();
		expect(items).toHaveLength(1);
		expect(items[0]?.graphics?.map(layer => layer.kind)).toEqual(['canvas', 'canvas', 'canvas']);
		expect(weatherDemands.map(demand => demand.components ?? false)).toEqual([false, true]);
	}
	finally {
		await weather?.close();
		await setup.cleanup();
	}
});

it('serves an anchored weather canvas already in progress at a physical boundary', async () => {
	const raster = vi.spyOn(weatherArt, 'rasterWeather').mockImplementation(async (_layer, _view, width, height) =>
		sharp({ create: { width, height, channels: 4, background: '#ff0000' } }).png().toBuffer());
	const weather = await openGraphicsWeather();
	try {
		const start = Date.now();
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 160, height: 90 } }).video;
		const layer = { ...weatherOnce(1000), timing: { mode: 'once', anchor: 'slot-start', phase: 1000, fade: 250, hold: 1000 } } as const;
		const canvas = await weather.layer(layer, start, start + 3000, video, undefined, 'ffprobe', start - 750);
		expect(canvas).toBeTruthy();
		const visible = async (offset: number) => {
			const response = await fetch(canvas!.source.uri, {
				headers: { 'x-etv-offset-ms': String(offset), 'x-etv-duration-ms': '100' }, signal: AbortSignal.timeout(5000),
			});
			expect(response.ok).toBe(true);
			const pixels = await sharp(Buffer.from(await response.arrayBuffer())).ensureAlpha().raw().toBuffer();
			return pixels.some((value, index) => index % 4 === 3 && value > 0);
		};
		expect(await visible(0)).toBe(true);
		expect(await visible(2000)).toBe(false);
	}
	finally {
		await weather.close();
		raster.mockRestore();
	}
});

it.skipIf(!engine || !existsSync(engine)).each([
	{ join: 'hold', phase: 4000, fade: 500, hold: 6000, level: 1 },
	{ join: 'fade-in', phase: 7000, fade: 2000, hold: 2000, level: 0.5 },
	{ join: 'fade-out', phase: 3500, fade: 2000, hold: 2000, level: 0.75 },
])('preserves a slot appearance across a video cut during $join', async ({ phase, fade, hold, level, join: stage }) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-slot-graphics-'));
	try {
		const start = Date.parse('2026-11-25T12:00:00Z');
		const boundary = start + 8_000;
		const finish = start + 16_000;
		const stamp = (at: number) => new Date(at).toISOString();
		const playout = path.join(root, 'playout');
		const output = path.join(root, 'output');
		const video = path.join(root, 'video.mp4');
		await mkdir(playout);
		await runGraphicsProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=10',
			'-t', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video], { timeout: 10_000 });
		const preset = randomUUID();
		const channel: Channel = { ...channelCreateSchema.parse({ number: '7', name: 'Slot graphics', graphicsPresetId: preset,
			video: { width: 160, height: 90, accel: null }, audio: { normalizeLoudness: false } }),
		id: randomUUID(), createdAt: stamp(start), updatedAt: stamp(start) };
		const layer: GraphicsLayer = { ...shape(1000), timing: { mode: 'once', anchor: 'slot-start', phase, fade, hold } };
		const segments: GraphicsSegment[] = [[start, boundary], [boundary, finish]].map(([from, to]) => ({
			id: randomUUID(), role: 'primary', start: stamp(from!), finish: stamp(to!), title: 'Music video',
			fillerPresetId: undefined, mediaItemId: null, programId: null, externalSourceType: undefined,
			timingBounds: { slot: { start, finish } },
		}));
		const name = `${start}_${finish}.json`;
		const files = new Map([[name, JSON.stringify(toEtvPlayout(segments.map(segment => ({
			type: 'local', id: segment.id, path: video, inPointMs: null, outPointMs: null, silentAudio: true,
			start: segment.start, finish: segment.finish,
		}))))]]);
		const published = await decorateGraphics(
			root,
			new Map([[preset, { document: { version: 1, layers: [layer] }, assets: new Map() }]]),
			channel,
			segments,
			files,
			() => false,
			await GraphicsSnapshots.open(path.join(root, 'snapshots')),
			'ffprobe',
			'UTC',
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			start,
		);
		expect(published.issue).toBeUndefined();
		const config = toEtvChannelConfig({ ...channel, video: { ...channel.video, accel: null } }, playout);
		(config.playout as { virtual_start: string }).virtual_start = stamp(start + 1000);
		await Promise.all([
			writeFile(path.join(root, 'config.json'), JSON.stringify(config)),
			writeFile(path.join(playout, name), published.files.get(name)!),
		]);
		await runGraphicsProcess(engine!, ['run', path.join(root, 'config.json'), '--output-folder', output,
			'--number', channel.number, '--troubleshoot'], { timeout: 20_000 });
		const runs = await playlistRuns(output);
		expect(runs).toHaveLength(2);
		const pixels = async (folder: string, file: string) => (await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-i', path.join(folder, file), '-vf', 'fps=10,crop=2:2:8:8', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
		], { encoding: 'buffer' })).stdout;
		const afterCut = await pixels(output, runs[1]![0]!);
		expect(afterCut[0]).toBeGreaterThan(255 * level - 45);
		expect(afterCut[0]).toBeLessThanOrEqual(255 * level + 45);
		if (stage === 'fade-in') {
			expect(afterCut[2 * 10 * 12]).toBeGreaterThan(220);
		}
		expect((await pixels(output, runs[1]!.at(-1)!)).at(-1)).toBeLessThan(30);

		if (stage === 'fade-out') {
			// Once the continuation file has ended, a later tune still plays the main picture.
			const tuned = path.join(root, 'late');
			(config.playout as { virtual_start: string }).virtual_start = stamp(start + 12_000);
			await writeFile(path.join(root, 'config.json'), JSON.stringify(config));
			await runGraphicsProcess(engine!, ['run', path.join(root, 'config.json'), '--output-folder', tuned,
				'--number', channel.number, '--troubleshoot'], { timeout: 20_000 });
			const [tunedRun] = await playlistRuns(tuned);
			const frame = await pixels(tuned, tunedRun![0]!);
			expect(frame.length).toBeGreaterThan(0);
			expect(frame[0]).toBeLessThan(30);
		}
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);

it.skipIf(!engine || !existsSync(engine))('changes the weather icon over a live HLS input in one Next pipeline', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-weather-live-source-'));
	const start = Date.parse('2026-11-25T12:00:00Z');
	const duration = 8_000;
	const finish = start + duration;
	const sourceId = randomUUID();
	const playout = path.join(root, 'playout');
	const output = path.join(root, 'output');
	const files = new Map<string, Buffer>();
	const camera = createServer((request, response) => {
		const content = files.get(request.url ?? '');
		if (content) {
			response.end(content);
		}
		else {
			response.writeHead(404).end();
		}
	});
	const raster = vi.spyOn(weatherArt, 'rasterWeather');
	let weather: Awaited<ReturnType<typeof openGraphicsWeather>> | undefined;
	try {
		await mkdir(playout);
		await runGraphicsProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=10',
			'-t', String(duration / 1_000), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '10', '-sc_threshold', '0',
			'-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod', path.join(root, 'camera.m3u8')], { timeout: 10_000 });
		const manifest = await readFile(path.join(root, 'camera.m3u8'));
		files.set('/camera.m3u8', manifest);
		for (const segment of manifest.toString().split('\n').filter(line => /^camera\d+\.ts$/u.test(line))) {
			files.set('/' + segment, await readFile(path.join(root, segment)));
		}
		camera.listen(0, '127.0.0.1');
		await once(camera, 'listening');
		const address = camera.address();
		expect(typeof address).toBe('object');

		weather = await openGraphicsWeather({
			revision: 0,
			warm() {},
			read: (_settings, at) => ({
				stale: false, refreshMinutes: DEFAULT_WEATHER_REFRESH_MINUTES, recheckAt: finish,
				snapshot: { zone: 'UTC', fetchedAt: start, current: { asOf: start, expires: finish, attribution: '',
					value: { condition: at < start + duration / 2 ? 'rain' : 'snow', conditionLabel: null, daylight: true, temperature: 4 } } },
			}),
		});
		const channel = channelCreateSchema.parse({ number: '7', name: 'Live weather',
			video: { width: 160, height: 90, accel: null }, audio: { normalizeLoudness: false } });
		const layer = weatherOnce(0);
		const { canvases } = (await weather.layers({ ...layer, timing: { mode: 'always' },
			weather: { ...layer.weather, source: sourceId } }, start, finish, channel.video, undefined, 'ffprobe'))!;
		const { width, height } = canvases[0]!.source.probe_hint.video[0]!;
		const png = (background: string) => sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();
		const [clear, red, green] = await Promise.all([png('#0000'), png('#f00'), png('#0f0')]);
		raster.mockImplementation(async (...[, view, , , , , , options]) =>
			options?.component === 'readings' ? clear : view.tiles[0]?.readings?.condition === 'rain' ? red : green);
		const from = new Date(start).toISOString();
		const to = new Date(finish).toISOString();
		const config = toEtvChannelConfig({ ...channel, video: { ...channel.video, accel: null }, id: randomUUID(),
			createdAt: from, updatedAt: from }, playout);
		(config.playout as { virtual_start: string }).virtual_start = from;
		const uri = 'http://127.0.0.1:' + (address as { port: number }).port + '/camera.m3u8';
		const document = toEtvPlayout([{ id: 'camera', type: 'http', live: true, start: from, finish: to,
			uri, inPointMs: null, outPointMs: null, silentAudio: true, graphics: canvases }]);
		await Promise.all([
			writeFile(path.join(root, 'config.json'), JSON.stringify(config)),
			writeFile(path.join(playout, `${start}_${finish}.json`), JSON.stringify(document)),
		]);
		await runGraphicsProcess(engine!, ['run', path.join(root, 'config.json'), '--output-folder', output,
			'--number', channel.number, '--troubleshoot'], { timeout: 20_000 });
		expect(await playlistRuns(output)).toHaveLength(1);
		const { stdout } = await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-i', path.join(output, 'live.m3u8'), '-vf', 'fps=2,crop=2:2:78:44', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
		], { encoding: 'buffer' });
		const colors = Array.from({ length: stdout.length / 12 }, (_, index) => {
			const [red, green] = stdout.subarray(index * 12, index * 12 + 2);
			return red! > green! + 70 ? 'red' : green! > red! + 70 ? 'green' : 'other';
		});
		expect(colors.indexOf('red')).toBeGreaterThanOrEqual(0);
		expect(colors.indexOf('green')).toBeGreaterThan(colors.lastIndexOf('red'));
	}
	finally {
		raster.mockRestore();
		await weather?.close();
		camera.closeAllConnections();
		await new Promise<void>(resolve => camera.close(() => resolve()));
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);

it('omits weather before probing an inactive native-size external item', async () => {
	const setup = await fixture('hls-live', [weatherOnce(9_000)], 8_000);
	setup.channel.video.width = null;
	setup.channel.video.height = null;
	try {
		const { issue, items, weatherDemands } = await setup.publish();
		expect(issue).toBeUndefined();
		expect(items).toHaveLength(1);
		expect(items[0]?.graphics).toBeUndefined();
		expect(weatherDemands).toHaveLength(1);
	}
	finally {
		await setup.cleanup();
	}
});

it.each(['local', 'rtsp-live'] as const)('keeps only the visible weather in each existing %s chunk', async mode => {
	const setup = await fixture(mode, [shape(1_000), shape(1_000, 995), weatherOnce(0), weatherOnce(129_000)], 130_000);
	let weather: Awaited<ReturnType<typeof openGraphicsWeather>> | undefined;
	try {
		weather = await openGraphicsWeather();
		const { issue, items, rtspGraphics } = await setup.publish(weather);
		expect(issue).toBeUndefined();
		expect(items).toHaveLength(2);
		const [early, late] = items;
		expect(early!.finish).toBe(late!.start);
		const weatherUris = (item: PublishedGraphicsPlayoutItem) => item.graphics!.flatMap(layer =>
			layer.kind === 'canvas' && layer.source.source_type === 'http' ? [layer.source.uri] : []);
		const earlyWeather = weatherUris(early!);
		const lateWeather = weatherUris(late!);
		expect(earlyWeather).toHaveLength(1);
		expect(lateWeather).toHaveLength(1);
		expect(earlyWeather[0]).not.toBe(lateWeather[0]);

		if (mode === 'rtsp-live') {
			const revision = new URL(early!.source!.uri!).searchParams.get('rev')!;
			const published = rtspGraphics.get(rtspGraphicsPublicationKey(early!.id, revision))!;
			const canvases = (from: number, until?: number) => resumeRtspGraphics(published, from, undefined, weather, until)
				.filter(layer => layer.kind === 'canvas');
			expect(canvases(setup.start + 500)).toHaveLength(1);
			expect(canvases(setup.start + 1_000)).toHaveLength(0);
			expect(canvases(setup.start, setup.start)).toHaveLength(0);
		}
	}
	finally {
		await weather?.close();
		await setup.cleanup();
	}
});

it.skipIf(!engine || !existsSync(engine))('retains video copy when the only weather layer falls outside the item', async () => {
	const setup = await fixture('local', [weatherOnce(7_000)], 6_000);
	setup.channel.video.format = null;
	try {
		const { items } = await setup.publish();
		const [item] = items;
		expect(item?.graphics).toBeUndefined();
		const playout = path.join(setup.root, 'playout');
		const output = path.join(setup.root, 'output');
		const configFile = path.join(setup.root, 'channel.json');
		const config = toEtvChannelConfig({ ...setup.channel, ffmpegPath: await graphicsPreviewExecutable(ffmpeg, 'ffmpeg'),
			video: { ...setup.channel.video, accel: null }, audio: { ...setup.channel.audio, normalizeLoudness: false } }, playout);
		(config.playout as { virtual_start: string }).virtual_start = item!.start;
		const document = toEtvPlayout([{ type: 'local', id: item!.id, start: item!.start, finish: item!.finish,
			inPointMs: null, outPointMs: null, path: path.resolve('apps/server/assets/dead-air.mp4') }]);
		await mkdir(playout);
		await Promise.all([
			writeFile(configFile, JSON.stringify(config)),
			writeFile(path.join(playout, `${setup.start}_${setup.finish}.json`), JSON.stringify(document)),
		]);
		const { stderr, stdout } = await runGraphicsProcess(engine!, ['run', configFile, '--output-folder', output,
			'--number', setup.channel.number, '--troubleshoot'], { env: { ...process.env, RUST_LOG: 'debug' }, timeout: 15_000 });
		expect(`${stdout}\n${stderr}`).toMatch(/-vcodec copy\b/u);
		expect((await playlistRuns(output)).flat().length).toBeGreaterThan(0);
	}
	finally {
		await setup.cleanup();
	}
}, 25_000);

it.skipIf(!engine || !existsSync(engine)).each([
	{ mode: 'current' },
	{ mode: 'forecast', start: 0, end: 6 },
] as const)('delivers changing $mode weather artwork in successive HLS segments from a prewarmed poster', async presentation => {
	const authored = weatherOnce(0);
	const layer = { ...authored, width: 90, height: 46, timing: { mode: 'always' } as const,
		weather: { ...authored.weather, layout: 'broadcast' as const, presentation } };
	const duration = 16_000;
	const setup = await fixture('local', [layer], duration);
	setup.channel.video.width = 1280;
	setup.channel.video.height = 720;
	let weather: Awaited<ReturnType<typeof openGraphicsWeather>> | undefined;
	try {
		weather = await openGraphicsWeather();
		const { files, items, weatherDemands, issue } = await setup.publish(weather);
		expect(issue).toBeUndefined();
		const [demand] = weatherDemands;
		expect(demand?.size).toBeDefined();
		expect(await weather.preparePosters([{ demand: { ...demand!, size: demand!.size! }, at: setup.start }], true, setup.start)).toBeTruthy();

		const playout = path.join(setup.root, 'playout');
		const output = path.join(setup.root, 'output');
		const input = path.join(setup.root, 'feature.mp4');
		const configFile = path.join(setup.root, 'channel.json');
		const config = toEtvChannelConfig({ ...setup.channel, ffmpegPath: await graphicsPreviewExecutable(ffmpeg, 'ffmpeg'),
			video: { ...setup.channel.video, accel: null }, audio: { ...setup.channel.audio, normalizeLoudness: false } }, playout);
		(config.playout as { virtual_start: string }).virtual_start = items[0]!.start;
		const document = JSON.parse(files.values().next().value!);
		document.items = items.map(item => ({ ...item, source: { source_type: 'local', path: input }, tracks: undefined }));

		await mkdir(playout);
		await runGraphicsProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x203449:s=1280x720:r=25',
			'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(duration / 1000), '-c:v', 'libx264', '-preset', 'ultrafast',
			'-threads', '2', '-c:a', 'aac', input], { timeout: 10_000 });
		await Promise.all([
			writeFile(configFile, JSON.stringify(config)),
			writeFile(path.join(playout, `${setup.start}_${setup.finish}.json`), JSON.stringify(document)),
		]);
		await runGraphicsProcess(engine!, ['run', configFile, '--output-folder', output, '--number', setup.channel.number, '--troubleshoot'], {
			// A full buffer paces the canvas in real time on top of worker startup and encoding.
			timeout: duration + 20_000, maxBuffer: 2 * 1024 * 1024,
		});

		const segments = (await playlistRuns(output)).flat();
		expect(segments.length).toBeGreaterThanOrEqual(3);
		const pixels = 320 * 180;
		for (const segment of segments.slice(0, 3)) {
			const { stdout } = await runGraphicsProcess(ffmpeg, [
				'-v', 'error', '-i', path.join(output, segment), '-vf', 'fps=8,scale=320:180:flags=area,format=gray', '-f', 'rawvideo', '-',
			], { encoding: 'buffer', timeout: 5_000, maxBuffer: 4 * 1024 * 1024 });
			const first = stdout.subarray(0, pixels);
			expect(first.some(value => value > first[0]! + 30)).toBe(true);
			let maximumChanges = 0;
			for (let offset = pixels; offset + pixels <= stdout.length; offset += pixels) {
				let changes = 0;
				for (let pixel = 0; pixel < pixels; pixel++) {
					changes += Number(Math.abs(first[pixel]! - stdout[offset + pixel]!) > 15);
				}
				maximumChanges = Math.max(maximumChanges, changes);
			}
			expect(maximumChanges, segment).toBeGreaterThan(25);
		}
	}
	finally {
		await weather?.close();
		await setup.cleanup();
	}
}, 51_000);

it.skipIf(!engine || !existsSync(engine))('decodes the selected tracks across a cut and fades out at the original cutoff', { timeout: 30_000 }, async () => {
	const rapid = { ...shape(40), anchor: 'bottom_right' } as const;
	const once = { ...shape(1_000), timing: { mode: 'once', phase: 5_500, fade: 500, hold: 1_500 } } as const;
	const setup = await fixture('local', [rapid, once], 11_000);
	try {
		const { items, issue, files } = await setup.publish();
		expect(issue).toBeUndefined();
		expect(items).toHaveLength(2);
		expect(Date.parse(items[1]!.start) - setup.start).toBe(7_000);
		const playout = path.join(setup.root, 'playout');
		const output = path.join(setup.root, 'output');
		const input = path.join(setup.root, 'fixture.mp4');
		const subtitle = path.join(setup.root, 'fixture.srt');
		const configFile = path.join(setup.root, 'channel.json');
		const config = toEtvChannelConfig({ ...setup.channel, video: { ...setup.channel.video, accel: null },
			ffmpegPath: await graphicsPreviewExecutable(ffmpeg, 'ffmpeg'),
			audio: { ...setup.channel.audio, normalizeLoudness: false } }, playout);
		(config.playout as { virtual_start: string }).virtual_start = items[0]!.start;

		await mkdir(playout);
		await runGraphicsProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
			"color=black:s=320x180:r=25,drawbox=x=0:y=100:w=32:h=32:color=white:t=fill:enable='gte(t,9)'",
			'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
			'-map', '1:a', '-map', '0:v', '-map', '2:a', '-t', '13.5', '-c:v', 'libx264', '-g', '25',
			'-c:a', 'aac', '-threads', '1', input]);
		const document = JSON.parse(files.values().next().value!);
		document.items = items.map(item => ({ ...item, source: { ...item.source, path: input },
			tracks: { ...item.tracks, subtitle: { source: { ...item.tracks?.subtitle?.source, path: subtitle } } } }));
		await Promise.all([
			writeFile(configFile, JSON.stringify(config)),
			writeFile(path.join(playout, `${setup.start}_${setup.finish}.json`), JSON.stringify(document)),
			writeFile(subtitle, '1\n00:00:08,500 --> 00:00:10,500\nContinuous captions\n'),
		]);
		await runGraphicsProcess(engine!, ['run', configFile, '--output-folder', output, '--number', setup.channel.number, '--troubleshoot'], {
			timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
		});

		const runs = await playlistRuns(output);
		expect(runs).toHaveLength(2);
		const before = runs[0]!.at(-1)!;
		const after = runs[1]![0]!;
		const frames = (segment: string, crop = '2:2:8:8') => runGraphicsProcess(ffmpeg, ['-v', 'error', '-i', path.join(output, segment),
			'-vf', `fps=20,crop=${crop},format=gray`, '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 5_000 });
		const [pre, post] = await Promise.all([frames(before), frames(after)]);
		expect(pre.stdout.at(-1)).toBeGreaterThan(200);
		expect(post.stdout[4 * 2]).toBeGreaterThan(200);
		expect(post.stdout[4 * 24]).toBeLessThan(15);
		const [sourceBefore, sourceAfter, captions, audio] = await Promise.all([
			frames(before, '2:2:8:112'),
			frames(after, '2:2:8:112'),
			frames(after, '160:28:80:150'),
			runGraphicsProcess(ffmpeg, ['-v', 'error', '-i', path.join(output, after), '-vn', '-t', '0.25',
				'-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer', timeout: 5_000 }),
		]);
		expect(sourceBefore.stdout.at(-1)).toBeLessThan(15);
		expect(sourceAfter.stdout[4 * 2]).toBeGreaterThan(200);
		expect(captions.stdout.subarray(0, 160 * 28 * 12).some(pixel => pixel > 180)).toBe(true);
		expect(audio.stdout.some(sample => sample > 16)).toBe(true);
	}
	finally {
		await setup.cleanup();
	}
});

it.skipIf(!engine || !existsSync(engine))('delivers live HTTP without creating an extra pipeline for over-budget graphics', { timeout: 30_000 }, async () => {
	const requests = new Set<string>();
	const { stdout: input } = await runGraphicsProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=320x180:r=25',
		'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '10', '-c:v', 'mpeg2video', '-g', '25',
		'-c:a', 'aac', '-threads', '1', '-f', 'mpegts', '-'], { encoding: 'buffer' });
	const setup = await fixture('hls-live', [shape(500)], 130_000);
	const upstream = createServer((request, response) => {
		requests.add(request.url ?? '');
		response.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': input.length }).end(input);
	});
	try {
		upstream.listen(0, '127.0.0.1');
		await once(upstream, 'listening');
		const address = upstream.address();
		if (!address || typeof address === 'string') {
			throw new Error('The synthetic live feed did not listen on a port');
		}

		const { items, issue, files } = await setup.publish();
		expect(issue).toBe(GRAPHICS_FADE_BUDGET_WARNING);
		expect(items).toHaveLength(1);
		expect(items[0]?.id).toBe(setup.id);
		const playout = path.join(setup.root, 'playout');
		const output = path.join(setup.root, 'output');
		const configFile = path.join(setup.root, 'channel.json');
		const config = toEtvChannelConfig({ ...setup.channel, video: { ...setup.channel.video, accel: null },
			ffmpegPath: await graphicsPreviewExecutable(ffmpeg, 'ffmpeg'),
			audio: { ...setup.channel.audio, normalizeLoudness: false } }, playout);

		// Start near the original end, so a short synthetic feed can complete this live run.
		(config.playout as { virtual_start: string }).virtual_start = new Date(setup.finish - 6_000).toISOString();
		const document = JSON.parse(files.values().next().value!);
		document.items = items.map(item => ({ ...item,
			source: { ...item.source, uri: `http://127.0.0.1:${address.port}/live.ts` },
		}));
		await mkdir(playout);
		await Promise.all([
			writeFile(configFile, JSON.stringify(config)),
			writeFile(path.join(playout, `${setup.start}_${setup.finish}.json`), JSON.stringify(document)),
		]);
		await runGraphicsProcess(engine!, ['run', configFile, '--output-folder', output, '--number', setup.channel.number, '--troubleshoot'], {
			timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
		});

		const runs = await playlistRuns(output);
		expect(runs).toHaveLength(1);
		expect(requests).toEqual(new Set(['/live.ts']));
		expect(runs[0]!.length).toBeGreaterThan(1);
		for (const segment of runs[0]!) {
			const { stdout } = await runGraphicsProcess(ffmpeg, ['-v', 'error', '-i', path.join(output, segment),
				'-vf', 'scale=1:1,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 5_000 });
			expect(stdout.length).toBe(3);
			expect(stdout[2]).toBeGreaterThan(stdout[0]!);
		}
	}
	finally {
		upstream.closeAllConnections();
		await new Promise<void>(resolve => upstream.close(() => resolve()));
		await setup.cleanup();
	}
});
