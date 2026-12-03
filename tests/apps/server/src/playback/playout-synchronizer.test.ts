import { ETV_EXTERNAL_RTSP_CALLBACK_TIMEOUT_MS, ETV_PLAYOUT_VERSION, toEtvPlayout } from '@ersatztv-source/index.js';
import { Temporal } from '@js-temporal/polyfill';
import { LIVE_EVENT_PROTOCOL_VERSION, channelCreateSchema, graphicsDocumentSchema, playbackSettingsSchema, type Channel, type ScheduleGuide, type LiveEventInput, type TimelineSegment } from '@moirai/shared';
import { createDatabase } from '@server/db/index.js';
import * as graphicsPlayout from '@server/graphics/playout.js';
import { preparePlayoutGraphicsLabels } from '@server/graphics/segments.js';
import { openGraphicsWeather, type GraphicsWeather } from '@server/graphics/weather.js';
import * as scheduleGuide from '@server/guide/schedule-guide.js';
import { MarkerProviders } from '@server/media/intro-credit-markers/providers.js';
import { IntroCreditMarkerService } from '@server/media/intro-credit-markers/service.js';
import * as mediaStreams from '@server/playback/audio-selection.js';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, symlink, writeFile, readFile, readdir, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { FallbackFillerStore } from '@server/playback/fallback-filler-store.js';
import { EMPTY_RTSP_GRAPHICS_REVISION, verifyExternalMediaWorkerUrl } from '@server/playback/external-media-reference.js';
import { buildEtvPlayoutFiles, playoutItems } from '@server/playback/playout-output.js';
import type { PlayoutReadRequest } from '@server/playback/playout-preparation.js';
import { PLAYOUT_FILENAME } from '@server/playback/playout-publisher.js';
import { PlayoutSynchronizer } from '@server/playback/playout-synchronizer.js';
import { PLAYOUT_READER_GRACE_MS, PLAYOUT_REFILL_MS } from '@server/playback/playout-window.js';
import type { LiveEventPublisher } from '@server/operations/live-events.js';
import { Repository } from '@server/repository/index.js';
import { SchedulingWorkerPool } from '@server/scheduling/worker-pool.js';
import { WeatherDemandCoordinator, WEATHER_LEAD_MS, WEATHER_PREFETCH_MS } from '@server/weather/demand.js';
import { WeatherKit } from '@server/weather/weatherkit.js';

/** Create independent log spies for each synchronizer, including publication timing. */
function loggerFixture(): FastifyBaseLogger {
	return { error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
}

function publicationFixture(files = new Map<string, string>(), usedGraphics = new Map<string, number>()) {
	return { files, usedGraphics, rtspGraphics: new Map(), weatherDemands: [], customCanvases: new Map(), retryGraphics: false, geometry: [] };
}

function documentsFixture(files = new Map<string, string>()) {
	return { files, remoteVideoGeometry: new Map() };
}

function emptyGuideFixture(): ScheduleGuide {
	return { timeZone: 'UTC', startDate: '2026-08-23', requestedDays: 1, days: 1, segmentLimitApplied: false, channels: [] };
}

type PublicationFixture = { channelFiles(): ReturnType<typeof publicationFixture> };

it('reuses a healthy on-disk runway and refills on the deadline even with a longer timer interval', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-runway-'));
	const now = Date.parse('2026-11-25T12:00:00Z');
	const channel = { ...channelCreateSchema.parse({ name: 'Rolling', number: '1' }),
		id: randomUUID(), createdAt: '', updatedAt: '' };
	const guide = { channels: [], timeZone: 'UTC', startDate: '2026-11-25', days: 3 } as unknown as ScheduleGuide;
	const fallback = { path: '/fallback.mp4', durationMilliseconds: 60_000, hasAudio: false };
	const read = vi.fn(async (request: { kind: string; window: { start: number; finish: number } }) => request.kind === 'playout-preparation'
		? { channel, guide, programs: [] }
		: documentsFixture(buildEtvPlayoutFiles([channel], guide, new Map([[channel.id, fallback]]), undefined, undefined, undefined, undefined, request.window)));
	const events = { publish: vi.fn() };
	const synchronizer = new PlayoutSynchronizer(
		{ getChannel: async () => channel, listChannels: async () => [channel] } as unknown as Repository,
		root,
		'UTC',
		86_400,
		async () => {},
		{ resolve: async () => fallback, reconcileChannels: async () => {} } as unknown as FallbackFillerStore,
		events,
		loggerFixture(),
		{ databaseBacked: true, playoutRevision: () => 'current', playoutRead: read } as unknown as SchedulingWorkerPool,
	);
	const subtitles = vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
	vi.setSystemTime(now);
	try {
		synchronizer.start();
		await vi.waitFor(() => expect(events.publish).toHaveBeenCalledTimes(1));
		await synchronizer.syncAll(true);
		await synchronizer.syncAll(true);
		expect(read).toHaveBeenCalledTimes(2);

		const folder = synchronizer.playoutFolder(channel.id);
		const file = path.join(folder, (await readdir(folder))[0]!);
		const initial = JSON.parse(await readFile(file, 'utf8'));
		const refillAt = Date.parse(initial.items.at(-1).finish) - PLAYOUT_REFILL_MS;
		await vi.advanceTimersByTimeAsync(refillAt - Date.now() + 1);
		await vi.waitFor(() => expect(events.publish).toHaveBeenCalledTimes(4));
		expect(read).toHaveBeenCalledTimes(4);
		const document = JSON.parse(await readFile(file, 'utf8'));
		expect(Date.parse(document.items.at(-1).finish)).toBeGreaterThanOrEqual(now + 3 * PLAYOUT_REFILL_MS);

		await rm(file);
		await synchronizer.syncAll(true);
		expect(read).toHaveBeenCalledTimes(6);
		await expect(access(file)).resolves.toBeUndefined();

		subtitles.mockResolvedValueOnce(Object.assign(new Map(), { retry: true }));
		await synchronizer.syncChannel(channel.id);
		await synchronizer.syncAll(true);
		expect(read).toHaveBeenCalledTimes(8);
		await vi.advanceTimersByTimeAsync(60_000);
		await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(10));
	}
	finally {
		await synchronizer.close();
		vi.useRealTimers();
		await rm(root, { recursive: true, force: true });
	}
});

it('publishes video before detection and adds intro graphics at the next retry with skipping off', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-markers-'));
	const database = createDatabase(':memory:', 'drizzle');
	const repository = new Repository(database.db);
	let release!: () => void;
	const pending = new Promise<void>(resolve => {
		release = resolve;
	});
	const provider = vi.fn<typeof fetch>(async () => {
		await pending;
		return Response.json({ intro: { start_ms: 4000, end_ms: 15_000 } });
	});
	const markers = new IntroCreditMarkerService(repository.introCreditMarkers, async () => new Map(), 'ffmpeg', new MarkerProviders(provider));
	const now = Date.parse('2026-11-25T12:00:00Z');
	let synchronizer: PlayoutSynchronizer | undefined;
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
	vi.setSystemTime(now);
	try {
		const mediaItemId = randomUUID();
		database.sqlite.exec("INSERT INTO libraries (id, name, type_key, source_type, source_config) VALUES ('movies', 'Movies', 'movies', 'on-disk', '{}')");
		database.sqlite.prepare(`INSERT INTO media_items (id, library_id, stable_key, kind, title, sort_title, relative_path, playback_path,
			metadata_status, metadata, fingerprint, duration_milliseconds, external_ids) VALUES (?, 'movies', 'feature', 'movie', 'Feature',
			'Feature', 'feature.mp4', '/media/feature.mp4', 'complete', '{}', 'fixture', 100000, '[{"provider":"imdb","value":"tt0123456"}]')`).run(mediaItemId);
		const preset = repository.graphics.save({ name: 'On the intro', yaml: JSON.stringify({ version: 1, layers: [{
			id: randomUUID(), kind: 'shape', anchor: 'top_left', horizontalMargin: 0, verticalMargin: 0, opacity: 100, withinSource: false,
			shape: { primitive: 'rectangle', width: 120, height: 80, radius: 0, fill: '#FFFFFF', stroke: '#FFFFFF', strokeWidth: 0 },
			timing: { mode: 'once', anchor: 'intro-start', phase: 1000, fade: 500, hold: 4000 },
		}] }) });
		const channel = await repository.createChannel(channelCreateSchema.parse({ name: 'Marker Graphics', number: '1',
			graphicsPresetId: preset.id, introCreditSkipping: { intro: 'play', credits: 'play' } }));
		const segment: TimelineSegment = { id: randomUUID(), channelId: channel.id, scheduleLayerId: null,
			templateId: randomUUID(), slotId: randomUUID(), programId: null, mediaItemId, role: 'primary', title: 'Feature', playbackPath: '/media/feature.mp4',
			start: new Date(now + 180_000).toISOString(), finish: new Date(now + 280_000).toISOString(),
			sourceStartSeconds: 0, sourceFinishSeconds: 100, truncated: false };
		const guide = { timeZone: 'UTC', startDate: '2026-11-25', days: 3,
			channels: [{ channelId: channel.id, preview: { segments: [segment] } }] } as ScheduleGuide;
		const fallback = { path: '/fallback.mp4', durationMilliseconds: 60_000, hasAudio: false };
		const fallbacks = new Map([[channel.id, fallback]]);
		const read = async (request: PlayoutReadRequest) => request.kind === 'playout-preparation' ? {
			channel, guide, programs: [], graphics: await preparePlayoutGraphicsLabels(repository, channel, [segment], 'UTC', 'http://localhost', 1000, undefined, request.window, null),
		} : documentsFixture(buildEtvPlayoutFiles([channel], guide, fallbacks, undefined, undefined, undefined, undefined, request.window));
		synchronizer = new PlayoutSynchronizer(
			repository,
			root,
			'UTC',
			3600,
			async () => {},
			{ resolve: async () => fallback, reconcileChannels: async () => {} } as unknown as FallbackFillerStore,
			{ publish: vi.fn() },
			loggerFixture(),
			{ databaseBacked: true, playoutRevision: () => 'current', playoutRead: read } as unknown as SchedulingWorkerPool,
		);
		vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
		synchronizer.requestGraphicsMarkers = vi.fn(demand => markers.request(demand, 0));
		const folder = synchronizer.playoutFolder(channel.id);
		const feature = async () => {
			const file = path.join(folder, (await readdir(folder)).find(name => PLAYOUT_FILENAME.test(name))!);
			return JSON.parse(await readFile(file, 'utf8')).items.find((item: { id: string }) => item.id.startsWith(segment.id));
		};

		synchronizer.start();
		await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1));
		expect(synchronizer.requestGraphicsMarkers).toHaveBeenCalledExactlyOnceWith([{ id: mediaItemId, kind: 'intro' }]);
		const initial = await feature();
		expect(Date.parse(initial.start)).toBe(Date.parse(segment.start));
		expect(initial.source.source_type).toBe('local');
		expect(initial.graphics).toBeUndefined();
		expect(repository.introCreditMarkers.snapshot([mediaItemId])[mediaItemId]).toBeUndefined();

		release();
		await vi.waitFor(() => expect(repository.introCreditMarkers.snapshot([mediaItemId])[mediaItemId]?.intro).toEqual([{ start: 4, end: 15 }]));
		await vi.advanceTimersByTimeAsync(60_000);
		await vi.waitFor(async () => expect((await feature()).graphics).toEqual([
			expect.objectContaining({ timing: expect.objectContaining({ clock: 'content', phase_offset_ms: 5000 }) }),
		]));
		expect(provider).toHaveBeenCalledTimes(1);
	}
	finally {
		release();
		await synchronizer?.close();
		await markers.close();
		database.close();
		vi.useRealTimers();
		await rm(root, { recursive: true, force: true });
	}
});

describe('playout synchronizer', () => {
	it.each(['reserved tune', 'launched reader'])('repairs a lost subtitle payload with a %s', async ownership => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-lost-subtitle-'));
		const now = Date.parse('2026-11-25T12:00:00Z');
		const channel = { ...channelCreateSchema.parse({
			name: 'Running Movie', number: '1', subtitleMode: 'burn', subtitlePreferences: { policy: 'any' },
		}), id: randomUUID(), createdAt: '', updatedAt: '' };
		const segment = {
			id: randomUUID(), channelId: channel.id, mediaItemId: randomUUID(), role: 'primary', title: 'Movie',
			playbackPath: '/movie.mkv', start: '2026-11-25T11:59:00Z', finish: '2026-11-25T12:29:00Z',
			sourceStartSeconds: 0, sourceFinishSeconds: null,
		} as TimelineSegment;
		const guide = { timeZone: 'UTC', startDate: '2026-11-25', days: 3,
			channels: [{ channelId: channel.id, preview: { segments: [segment] } }] } as ScheduleGuide;
		const fallback = { path: '/fallback.mp4', durationMilliseconds: 60_000, hasAudio: false };
		const repository = { getChannel: async () => channel, creditTemplates: {
			media: async () => new Map([[segment.mediaItemId, {
				id: segment.mediaItemId, kind: 'movie', title: segment.title, playbackPath: segment.playbackPath,
				durationSeconds: 1800, parts: [], subtitleTracks: [],
			}]]), list: async () => [],
		} } as unknown as Repository;
		let preparations = 0;
		const read = async (request: PlayoutReadRequest) => {
			if (request.kind === 'playout-preparation') {
				if (++preparations > 2) {
					throw new Error('Tune tried to prepare the missing subtitle a second time');
				}
				return { channel, guide, programs: [], subtitleMode: channel.subtitleMode };
			}
			return documentsFixture(buildEtvPlayoutFiles(
				[channel],
				guide,
				new Map([[channel.id, fallback]]),
				request.subtitles,
				undefined,
				undefined,
				undefined,
				request.window,
			));
		};
		const synchronizer = new PlayoutSynchronizer(
			repository,
			root,
			'UTC',
			60,
			async () => {},
			{ resolve: async () => fallback } as unknown as FallbackFillerStore,
			{ publish: vi.fn() },
			loggerFixture(),
			{ databaseBacked: true, playoutRevision: () => 'current', promotePlayout() {}, playoutRead: read } as unknown as SchedulingWorkerPool,
		);
		const subtitleDir = path.join(synchronizer.channelFolder(channel.id), 'subtitles');
		const index = path.join(subtitleDir, 'airing.idx');
		const payload = path.join(subtitleDir, 'airing.sub');
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		try {
			await mkdir(subtitleDir, { recursive: true });
			await Promise.all([writeFile(index, 'index'), writeFile(payload, 'payload')]);
			vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValueOnce(new Map([[segment.id, [{ path: index }]]]));
			const folder = await synchronizer.syncChannel(channel.id);
			const file = path.join(folder, (await readdir(folder))[0]!);
			expect(await readFile(file, 'utf8')).toContain('airing.idx');
			await rm(payload);

			synchronizer.consumerActive = () => true;
			if (ownership === 'launched reader') {
				synchronizer.readerActive = () => true;
				await synchronizer.syncChannel(channel.id);
			}
			else {
				const launch = vi.fn(async () => readFile(file, 'utf8'));
				await expect(synchronizer.withTuneConfiguration(channel, async () => undefined, launch)).resolves.not.toContain('airing.idx');
				expect(launch).toHaveBeenCalledOnce();
			}
			const repaired = await readFile(file, 'utf8');
			expect(repaired).toContain(segment.playbackPath);
			expect(repaired).not.toContain('airing.idx');
			expect(preparations).toBe(2);
		}
		finally {
			clock.mockRestore();
			await synchronizer.close();
			await rm(root, { force: true, recursive: true });
		}
	});

	it('resolves new launch options when a channel edit publishes during a tune', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-tune-edit-'));
		const original = { ...channelCreateSchema.parse({ name: 'Original', number: '1' }), id: randomUUID(),
			createdAt: '2026-11-25T12:00:00Z', updatedAt: '2026-11-25T12:00:00Z' };
		let channel = original;
		const fallback = { path: '/fallback.mp4', durationMilliseconds: 60_000, hasAudio: false };
		const guide = { channels: [], timeZone: 'UTC', startDate: '2026-11-25', days: 3 } as unknown as ScheduleGuide;
		const synchronizer = new PlayoutSynchronizer(
			{ getChannel: async () => channel } as unknown as Repository,
			root,
			'UTC',
			60,
			async () => {},
			{ resolve: async () => fallback } as unknown as FallbackFillerStore,
			{ publish: vi.fn() },
			loggerFixture(),
			{ databaseBacked: true, playoutRevision: () => channel.updatedAt, promotePlayout() {},
				playoutRead: async (request: { kind: string; window: { start: number; finish: number } }) => request.kind === 'playout-preparation'
					? { channel, guide, programs: [] }
					: documentsFixture(buildEtvPlayoutFiles([channel], guide, new Map([[channel.id, fallback]]), undefined, undefined, undefined, undefined, request.window)),
			} as unknown as SchedulingWorkerPool,
		);
		vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
		const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(original.createdAt));
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		const configure = vi.fn(async (input: Channel) => {
			if (input.updatedAt === original.updatedAt) {
				await gate;
			}
			return input.video;
		});
		try {
			await synchronizer.syncChannel(channel.id);
			const launch = vi.fn(async (video, input) => ({ video, input }));
			const tune = synchronizer.withTuneConfiguration(original, configure, launch);
			void tune.catch(() => undefined);
			await vi.waitFor(() => expect(configure).toHaveBeenCalledOnce());
			channel = { ...original, name: 'Edited', updatedAt: '2026-11-25T12:00:01Z', video: { ...original.video, bitrateKbps: 5000 } };
			await synchronizer.syncChannel(channel.id);
			release();
			await expect(tune).resolves.toEqual({ video: channel.video, input: channel });
			expect(configure.mock.calls.map(([input]) => input.updatedAt)).toEqual([original.updatedAt, channel.updatedAt]);
			expect(launch).toHaveBeenCalledOnce();
		}
		finally {
			release();
			clock.mockRestore();
			await synchronizer.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(['replacement', 'rollover'] as const)('preserves usable RTSP graphics through %s', async scenario => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-rtsp-graphics-revision-'));
		const midnight = Date.parse('2026-11-26T00:00:00Z');
		const now = midnight - 120_000;
		const start = now + 60_000;
		const finish = start + 60_000;
		const preset = randomUUID();
		const remote = { origin: 'http://127.0.0.1:9', secret: 'fixture' };
		const channel = { ...channelCreateSchema.parse({ name: 'RTSP', number: '1', graphicsPresetId: preset }),
			id: randomUUID(), createdAt: '', updatedAt: '' };
		const segment = { id: randomUUID(), programId: randomUUID(), externalSourceType: 'rtsp-live', role: 'primary',
			title: 'RTSP', mediaItemId: null, sourceStartSeconds: 0, start: new Date(start).toISOString(), finish: new Date(finish).toISOString() } as TimelineSegment;
		const guide = { channels: [{ preview: { segments: [segment] } }] } as ScheduleGuide;
		const filename = '20261125T000000.000000000+0000_20261126T000000.000000000+0000.json';
		const base = playoutItems(
			segment,
			Temporal.Instant.fromEpochMilliseconds(start),
			Temporal.Instant.fromEpochMilliseconds(finish),
			segment.start.slice(0, 10),
			undefined,
			undefined,
			undefined,
			remote,
		);
		let documents = documentsFixture(new Map([[filename, JSON.stringify(toEtvPlayout(base))]]));
		const document = graphicsDocumentSchema.parse({ version: 1, layers: [{
			id: randomUUID(), kind: 'shape', anchor: 'top_left', horizontalMargin: 0, verticalMargin: 0,
			opacity: 100, withinSource: false, timing: { mode: 'always' },
			shape: { primitive: 'rectangle', width: 32, height: 32, fill: '#ffffff', stroke: '#000000', strokeWidth: 0, radius: 0 },
		}] });
		const graphics = { segments: [segment], presets: new Map([[preset, { assets: new Map(), document }]]) };
		const repository = { getChannel: async () => channel } as unknown as Repository;
		const workers = { databaseBacked: true, playoutRevision: () => 'stable',
			playoutRead: async (request: { kind: string }) => request.kind === 'playout-preparation'
				? { channel, guide, programs: [], ...(channel.graphicsPresetId ? { graphics } : {}) }
				: documents } as unknown as SchedulingWorkerPool;
		const synchronizer = new PlayoutSynchronizer(
			repository,
			root,
			'UTC',
			60,
			async () => {},
			{ resolve: async () => ({}) } as unknown as FallbackFillerStore,
			{ publish: vi.fn() },
			loggerFixture(),
			workers,
			undefined,
			undefined,
			undefined,
			undefined,
			remote,
		);
		vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		const file = path.join(synchronizer.playoutFolder(channel.id), filename);
		try {
			await synchronizer.syncChannel(channel.id);
			const [old] = JSON.parse(await readFile(file, 'utf8')).items;
			const oldRevision = new URL(old.source.uri).searchParams.get('rev')!;
			const snapshot = old.graphics[0].source.path;
			expect(oldRevision).not.toBe(EMPTY_RTSP_GRAPHICS_REVISION);
			await synchronizer.syncChannel(channel.id);
			expect(JSON.parse(await readFile(file, 'utf8')).items[0].source.uri).toBe(old.source.uri);

			channel.graphicsPresetId = null;
			if (scenario === 'rollover') {
				const tomorrow = '20261126T000000.000000000+0000_20261127T000000.000000000+0000.json';
				documents = documentsFixture(new Map([[tomorrow, JSON.stringify(toEtvPlayout([{
					type: 'local', id: 'tomorrow', path: '/fixture.mp4', start: new Date(midnight).toISOString(),
					finish: new Date(midnight + 2 * PLAYOUT_REFILL_MS).toISOString(), inPointMs: null, outPointMs: null, silentAudio: true,
				}]))]]));
				synchronizer.consumerProgress = () => start;
				clock.mockReturnValue(midnight + 1_000);
				await synchronizer.syncChannel(channel.id);
				clock.mockReturnValue(midnight + PLAYOUT_READER_GRACE_MS + 2_000);
				await synchronizer.syncChannel(channel.id);
				expect(JSON.parse(await readFile(file, 'utf8')).items[0].source.uri).toBe(old.source.uri);
				expect(synchronizer.externalRtspGraphics(old.id, start, oldRevision, finish)).toMatchObject([{ source: { path: snapshot } }]);
				await expect(access(snapshot)).resolves.toBeUndefined();

				synchronizer.consumerProgress = () => undefined;
				await synchronizer.syncChannel(channel.id);
				await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
				expect(synchronizer.externalRtspGraphics(old.id, start, oldRevision, finish)).toBeDefined();
				return;
			}
			await synchronizer.syncChannel(channel.id);
			const [replacement] = JSON.parse(await readFile(file, 'utf8')).items;
			const params = new URL(replacement.source.uri).searchParams;
			expect(replacement.id).toBe(old.id);
			expect(params.get('rev')).toBe(EMPTY_RTSP_GRAPHICS_REVISION);
			expect(verifyExternalMediaWorkerUrl(
				remote.secret,
				segment.programId!,
				'rtsp-live',
				replacement.id,
				Number(params.get('exp')),
				params.get('sig')!,
				EMPTY_RTSP_GRAPHICS_REVISION,
			)).toBe(true);
			expect(synchronizer.externalRtspGraphics(replacement.id, start, EMPTY_RTSP_GRAPHICS_REVISION, finish)).toEqual([]);
			await expect(access(snapshot)).resolves.toBeUndefined();
			expect(synchronizer.externalRtspGraphics(old.id, start, oldRevision, finish)).toMatchObject([{ source: { path: snapshot } }]);

			clock.mockReturnValue(now + PLAYOUT_READER_GRACE_MS - 1);
			await synchronizer.syncChannel(channel.id);
			expect(synchronizer.externalRtspGraphics(old.id, start, oldRevision, finish)).toMatchObject([{ source: { path: snapshot } }]);
			clock.mockReturnValue(now + PLAYOUT_READER_GRACE_MS);
			await synchronizer.syncChannel(channel.id);
			expect(synchronizer.externalRtspGraphics(old.id, start, oldRevision, finish)).toBeUndefined();
			await expect(access(snapshot)).resolves.toBeUndefined();

			clock.mockReturnValue(now + PLAYOUT_READER_GRACE_MS + 2 * ETV_EXTERNAL_RTSP_CALLBACK_TIMEOUT_MS);
			await synchronizer.syncChannel(channel.id);
			await expect(access(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
		}
		finally {
			clock.mockRestore();
			await synchronizer.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('republishes hidden weather canvases when source availability changes and keeps the unavailable message canvas', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-weather-'));
		let canvas: GraphicsWeather | undefined;
		const preset = randomUUID();
		const source = randomUUID();
		const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Weather', graphicsPresetId: preset, enabled: true }),
			id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
		const start = Date.now() + 2 * WEATHER_PREFETCH_MS;
		const segment = { id: randomUUID(), role: 'primary' as const, start: new Date(start).toISOString(),
			finish: new Date(start + 6_000).toISOString(), title: 'Feature', mediaItemId: null, programId: null };
		const guide = { channels: [], timeZone: 'UTC', days: 1 } as unknown as ScheduleGuide;
		const repository = { listChannels: async () => [channel], getChannel: async () => channel } as unknown as Repository;
		const workers = new SchedulingWorkerPool(0, 32, { repository } as ConstructorParameters<typeof SchedulingWorkerPool>[2]);
		vi.spyOn(workers, 'databaseBacked', 'get').mockReturnValue(true);
		const filename = '20261122T000000.000000000+0000_20261123T000000.000000000+0000.json';
		const graphics = { segments: [segment], presets: new Map([[preset, {
			assets: new Map(), document: graphicsDocumentSchema.parse({ version: 1, layers: ['hide', 'message'].map(unavailable => ({
				id: randomUUID(), kind: 'weather', anchor: 'center', horizontalMargin: 0, verticalMargin: 0, opacity: 100,
				withinSource: false, timing: { mode: 'always' }, width: 40, height: 40,
				weather: { source, location: { latitude: 37, longitude: -122 }, units: 'imperial',
					presentation: { mode: 'current' }, fields: ['temperature'], unavailable },
			})) }),
		}]]) };
		vi.spyOn(workers, 'playoutRead').mockImplementation(async request => request.kind === 'playout-preparation'
			? { channel, guide, programs: [], graphics }
			: documentsFixture(new Map([[filename, JSON.stringify(toEtvPlayout([{ type: 'local', id: segment.id, path: '/feature.mp4',
				start: segment.start, finish: segment.finish, inPointMs: null, outPointMs: null }]))]])));
		const events = { publish: vi.fn() };
		const synchronizer = new PlayoutSynchronizer(
			repository,
			root,
			'UTC',
			60,
			async () => {},
			{ resolve: async () => ({}), reconcileChannels: async () => {} } as unknown as FallbackFillerStore,
			events,
			loggerFixture(),
			workers,
		);
		vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
		let available = false;
		const provider = new WeatherKit();
		const fetch = vi.spyOn(provider, 'fetch').mockResolvedValue({ zone: 'UTC', fetchedAt: start });
		const coordinator = new WeatherDemandCoordinator({
			active: id => id === source && available ? { refreshMinutes: 10, fetch: (location, signal) => provider.fetch({
				teamId: 'ABCDE12345', keyId: 'FGHIJ67890', serviceId: 'test.weather', privateKey: 'fixture',
			}, location, signal) } : undefined,
			available: id => id === source && available,
		});
		try {
			canvas = await openGraphicsWeather(coordinator);
			synchronizer.graphicsWeather = canvas;
			synchronizer.weatherDemand = coordinator;
			synchronizer.start();
			const output = path.join(synchronizer.playoutFolder(channel.id), filename);
			const published = async () => JSON.parse(await readFile(output, 'utf8')).items[0].graphics;
			await vi.waitFor(() => expect(events.publish).toHaveBeenCalledWith({ type: 'playback.changed',
				data: { channelId: channel.id, reason: 'playout-synced' } }));
			expect(await published()).toHaveLength(2);
			expect(synchronizer.graphicsIssues.get(channel.id)).toContain('weather source is missing or needs credentials');

			available = true;
			coordinator.invalidate(source);
			await synchronizer.reconcileWeatherAvailability(source);
			expect(await published()).toHaveLength(4);
			expect(synchronizer.graphicsIssues.has(channel.id)).toBe(false);

			available = false;
			coordinator.invalidate(source);
			await synchronizer.reconcileWeatherAvailability(source);
			expect(await published()).toHaveLength(2);
			expect(synchronizer.graphicsIssues.get(channel.id)).toContain('Settings → Data Sources');
			expect(fetch).not.toHaveBeenCalled();

			available = true;
			channel.enabled = false;
			segment.start = new Date(Date.now() + WEATHER_LEAD_MS).toISOString();
			segment.finish = new Date(Date.parse(segment.start) + 6_000).toISOString();
			coordinator.invalidate(source);
			await synchronizer.syncChannel(channel.id, true);
			expect(await published()).toHaveLength(4);
			expect(fetch).not.toHaveBeenCalled();
		}
		finally {
			await synchronizer.close();
			coordinator.close();
			await canvas?.close();
			await workers.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(['before the affected airing', 'after the boundary during preparation', 'after the worker has reached the boundary'] as const)('checks the old source before publishing a cutover %s', async (timing) => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-cutover-'));
		const boundary = '2026-10-02T01:00:00Z';
		const before = '2026-10-02T00:59:59Z';
		const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Cutover' }), id: randomUUID(),
			createdAt: before, updatedAt: before };
		const affected = randomUUID();
		const unrelated = randomUUID();
		const segment = (programId: string, start: string, finish: string, externalSourceType: 'hls-live' | 'rtsp-live') => ({
			programId, start, finish, externalSourceType,
		});
		let segments = [
			segment(unrelated, '2026-10-02T00:00:00Z', boundary, 'hls-live'),
			segment(affected, boundary, '2026-10-02T02:00:00Z', 'hls-live'),
		];
		const repository = {
			getChannel: async () => channel,
			getProgram: async (id: string) => ({ config: { type: 'external-media', sourceType: id === affected ? 'rtsp-live' : 'hls-live' } }),
		} as unknown as Repository;
		const workers = new SchedulingWorkerPool(0, 32, { repository } as ConstructorParameters<typeof SchedulingWorkerPool>[2]);
		vi.spyOn(workers, 'databaseBacked', 'get').mockReturnValue(true);
		const filename = '20261002T000000.000000000+0000_20261003T000000.000000000+0000.json';
		const output = path.join(root, channel.id, 'current', filename);
		let replacement = false;
		vi.spyOn(workers, 'playoutRead').mockImplementation(async request => {
			if (request.kind === 'playout-preparation') {
				const guide = { channels: [{ preview: { segments } }] } as unknown as ScheduleGuide;
				return { channel, guide, programs: [] };
			}
			if (replacement && timing === 'after the boundary during preparation') {
				vi.setSystemTime(new Date(boundary));
			}
			return documentsFixture(new Map([[filename, JSON.stringify({ items: segments })]]));
		});
		const synchronizer = new PlayoutSynchronizer(
			repository,
			root,
			'UTC',
			60,
			async () => {},
			{ resolve: async () => ({}) } as unknown as FallbackFillerStore,
			{ publish: vi.fn() },
			loggerFixture(),
			workers,
		);
		vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
		const restart = vi.fn(async (_id, _mode, _external, cutover) => {
			if (cutover) {
				expect(JSON.parse(await readFile(output, 'utf8')).items[1].externalSourceType).toBe('hls-live');
			}
		});
		synchronizer.beforeSubtitleModeChange = restart;
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(before));
		try {
			await synchronizer.syncChannel(channel.id);
			restart.mockClear();
			replacement = true;
			segments = [segments[0]!, { ...segments[1]!, externalSourceType: 'rtsp-live' }];
			if (timing === 'after the worker has reached the boundary') {
				synchronizer.consumerProgress = () => Date.parse(boundary);
			}
			synchronizer.handleEvent({
				protocolVersion: LIVE_EVENT_PROTOCOL_VERSION, eventId: randomUUID(), occurredAt: before,
				type: 'timeline.changed', data: { channelId: channel.id, status: 'ready', sourceTypeCutover: true },
			});
			await synchronizer.syncChannel(channel.id, true);
			expect(restart.mock.calls.filter(call => call[3] === true)).toHaveLength(timing === 'before the affected airing' ? 0 : 1);
			expect(JSON.parse(await readFile(output, 'utf8')).items[1].externalSourceType).toBe('rtsp-live');
		}
		finally {
			vi.useRealTimers();
			await synchronizer.close();
			await workers.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		['another channel timeline', false], ['another channel edit', false], ['scan progress', false],
		['embedding progress', false], ['guide template', false], ['guide template with text graphics', true], ['watcher status', false],
		['this channel timeline', true], ['this channel edit', true], ['this channel edit during decoration', true], ['scan reconciliation', true],
		['global audio defaults', true], ['program preferences', true], ['credit template', true], ['library edit', true],
		['compatibility mid-roll edit', true], ['program metadata', false], ['program metadata with text graphics', true],
	] as const)('publishes live playout with the correct retry behavior during %s', async (change, retry) => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-invalidation-'));
		const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Live' }), id: randomUUID(),
			createdAt: '2026-10-02T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z' };
		const channelsUsingScope = vi.fn(() => [channel.id]);
		const repository = { graphics: { assignments: () => new Map(), channelsUsingScope },
			getChannel: async () => channel, schedulingCatalogRevision: 0 } as unknown as Repository;
		const workers = new SchedulingWorkerPool(0, 32, { repository } as ConstructorParameters<typeof SchedulingWorkerPool>[2]);
		vi.spyOn(workers, 'databaseBacked', 'get').mockReturnValue(true);
		const otherId = randomUUID();
		let event: LiveEventInput;
		if (change.includes('channel')) {
			const channelId = change.startsWith('this') ? channel.id : otherId;
			event = change.endsWith('timeline') ? { type: 'timeline.changed', data: { channelId, status: 'ready' } }
				: { type: 'channel.changed', data: { channelId, change: 'updated' } };
		}
		else if (change === 'compatibility mid-roll edit') {
			event = { type: 'scheduling.changed', data: { entity: 'mid-roll-preset', change: 'updated', id: otherId } };
		}
		else if (change.startsWith('program metadata')) {
			event = { type: 'scheduling.changed', data: { entity: 'program', change: 'updated', id: otherId, affectsProgramming: false } };
		}
		else if (change === 'global audio defaults') {
			event = { type: 'playback.changed', data: { channelId: null, reason: 'settings-changed' } };
		}
		else if (change.startsWith('scan')) {
			event = { type: 'scan.changed', data: { libraryId: otherId, scanId: randomUUID(), trigger: 'manual',
				status: 'running', startedAt: channel.createdAt, completedAt: null, discoveredCount: 1,
				changedCount: 0, removedCount: 0, issueCount: 0, affectsProgramming: retry } };
		}
		else if (change === 'embedding progress') {
			event = { type: 'embeddings.changed', data: { pending: 1, failed: 0, status: 'working' } };
		}
		else if (change === 'library edit' || change === 'watcher status') {
			event = { type: 'library.changed', data: { libraryId: otherId, change: retry ? 'updated' : 'watcher-status' } };
		}
		else {
			event = { type: 'scheduling.changed', data: { id: otherId, change: 'updated',
				entity: change === 'program preferences' ? 'program' : change === 'credit template' ? 'credit-template' : 'guide-template' } };
		}
		const guide = { channels: [], timeZone: 'UTC', startDate: '2026-10-02', days: 3 } as unknown as ScheduleGuide;
		const filename = '20261002T000000.000000000+0000_20261003T000000.000000000+0000.json';
		let documentReads = 0;
		const duringDecoration = change === 'this channel edit during decoration';
		const destination = path.join(root, channel.id, 'current', filename);
		const decorate = duringDecoration ? vi.spyOn(graphicsPlayout, 'decorateGraphics').mockImplementation(async (...args) => {
			if (documentReads <= 3) {
				workers.invalidateReads(event);
			}
			return { files: args[4], used: new Map(), rtspSizes: new Map(), rtspGraphics: new Map(), weatherDemands: [], customCanvases: new Map(), retry: false };
		}) : undefined;
		const read = vi.spyOn(workers, 'playoutRead').mockImplementation(async request => {
			if (request.kind === 'playout-preparation') {
				if (duringDecoration) {
					await expect(access(destination)).rejects.toMatchObject({ code: 'ENOENT' });
					return { channel, guide, programs: [], graphics: { presets: new Map(), segments: [] } };
				}
				return { channel, guide, programs: [], ...(change.endsWith('with text graphics')
					? { graphics: { presets: new Map(), segments: [], contexts: new Map() } } : {}) };
			}
			documentReads += 1;
			if (!duringDecoration && documentReads <= 3) {
				// Read caches still refresh globally, just as the app's event subscription requires.
				workers.invalidateReads(event);
			}
			return documentsFixture(new Map([[filename, JSON.stringify({ pass: documentReads, items: [] })]]));
		});
		const synchronizer = new PlayoutSynchronizer(
			repository,
			root,
			'UTC',
			60,
			async () => {},
			{ resolve: async () => ({}) } as unknown as FallbackFillerStore,
			{ publish: vi.fn() },
			loggerFixture(),
			workers,
		);
		try {
			await synchronizer.syncChannel(channel.id, true);
			const passes = retry ? 4 : 1;
			expect(documentReads).toBe(passes);
			expect(read).toHaveBeenCalledTimes(passes * 2);
			expect(await readFile(destination, 'utf8')).toBe(JSON.stringify({ pass: passes, items: [] }));
			if (change === 'compatibility mid-roll edit' || change === 'program metadata with text graphics') {
				const sync = vi.spyOn(synchronizer, 'syncChannel').mockResolvedValue(path.dirname(destination));
				synchronizer.handleEvent({ ...event, protocolVersion: LIVE_EVENT_PROTOCOL_VERSION,
					eventId: randomUUID(), occurredAt: channel.updatedAt });
				expect(channelsUsingScope).toHaveBeenCalledExactlyOnceWith(change.startsWith('program') ? 'program' : 'filler', otherId);
				expect(sync).toHaveBeenCalledExactlyOnceWith(channel.id);
			}
		}
		finally {
			decorate?.mockRestore();
			await synchronizer.close();
			await workers.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('promotes a shared periodic pass for a live tune and carries priority through publication', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-live-playout-'));
		const channel = channelCreateSchema.parse({ number: '1', name: 'Live' });
		const saved = { ...channel, id: randomUUID(), createdAt: '2026-10-02T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z' };
		const guide = { channels: [], timeZone: 'UTC', startDate: '2026-10-02', days: 3 } as unknown as ScheduleGuide;
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		const preparation = { channel: saved, guide, programs: [] };
		const workers = {
			databaseBacked: true, playoutRevision: () => 'unchanged', promotePlayout: vi.fn(),
			playoutRead: vi.fn().mockImplementationOnce(async () => {
				await gate;
				return preparation;
			}).mockResolvedValueOnce(documentsFixture()).mockResolvedValueOnce(preparation).mockResolvedValueOnce(documentsFixture()),
		};
		const synchronizer = new PlayoutSynchronizer(
			{ graphics: { assignments: () => new Map() }, getChannel: vi.fn(async () => saved) } as unknown as Repository,
			root,
			'UTC',
			60,
			vi.fn(async () => {}),
			{ resolve: vi.fn(async () => ({})) } as unknown as FallbackFillerStore,
			{ publish: vi.fn() } as LiveEventPublisher,
			loggerFixture(),
			workers as unknown as SchedulingWorkerPool,
		);
		const periodic = synchronizer.syncChannel(saved.id);
		try {
			await vi.waitFor(() => expect(workers.playoutRead).toHaveBeenCalledTimes(1));
			const live = synchronizer.syncChannel(saved.id, true);
			expect(live).toBe(periodic);
			expect(workers.promotePlayout).toHaveBeenCalledWith(saved.id);
			release();
			await live;
			expect(workers.playoutRead).toHaveBeenCalledTimes(2);
			expect(workers.playoutRead.mock.calls[0]?.[1]).toBe(false);
			expect(workers.playoutRead.mock.calls[1]?.[1]).toBe(true);
			await synchronizer.syncChannel(saved.id);
			expect(workers.playoutRead.mock.calls.slice(2).map(call => call[1])).toEqual([false, false]);
		}
		finally {
			release();
			await periodic.catch(() => {});
			await synchronizer.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('removes orphaned playout before reconciling deleted-channel fallback state', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-reconcile-'));
		const channelId = randomUUID();
		const channelFolder = path.join(root, channelId);
		await mkdir(channelFolder, { recursive: true });
		const reconcileChannels = vi.fn(async () => {
			await expect(access(channelFolder)).rejects.toMatchObject({ code: 'ENOENT' });
		});
		const repository = {
			listChannels: vi.fn(async () => []),
		} as unknown as Repository;
		const fallbackFillers = {
			reconcileChannels,
		} as unknown as FallbackFillerStore;
		const synchronizer = new PlayoutSynchronizer(
			repository,
			root,
			'UTC',
			60,
			vi.fn(async () => undefined),
			fallbackFillers,
			{ publish: vi.fn() } as LiveEventPublisher,
			loggerFixture(),
		);

		try {
			await synchronizer.syncAll();
			expect(reconcileChannels).toHaveBeenCalledWith(new Set());
		}
		finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it('runs a queued invalidation after an active synchronization fails', async () => {
		let releaseFailure: (() => void) | undefined;
		let markStarted: (() => void) | undefined;
		const failureGate = new Promise<void>((resolve) => {
			releaseFailure = resolve;
		});
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const events = { publish: vi.fn() } as LiveEventPublisher;
		const synchronizer = new PlayoutSynchronizer(
			{} as Repository,
			'/playout',
			'UTC',
			60,
			vi.fn(async () => undefined),
			{} as FallbackFillerStore,
			events,
			loggerFixture(),
		);
		const perform = vi.spyOn(
			synchronizer as unknown as {
				performChannelSync(channelId: string): Promise<string>;
			},
			'performChannelSync',
		)
			.mockImplementationOnce(async () => {
				markStarted?.();
				await failureGate;
				throw new Error('first pass failed');
			})
			.mockResolvedValueOnce('/playout/recovered');
		const channelId = randomUUID();

		const first = synchronizer.syncChannel(channelId);
		await started;
		const queued = synchronizer.syncChannel(channelId);
		releaseFailure?.();

		await expect(first).resolves.toBe('/playout/recovered');
		await expect(queued).resolves.toBe('/playout/recovered');
		expect(perform).toHaveBeenCalledTimes(2);
		expect(synchronizer.channelFailure(channelId)).toBeNull();
		expect(events.publish).toHaveBeenCalledOnce();
	});

	it('starts a new pass when invalidation arrives as the prior pass completes', async () => {
		let releaseFirst: (() => void) | undefined;
		let markStarted: (() => void) | undefined;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const synchronizer = new PlayoutSynchronizer(
			{} as Repository,
			'/playout',
			'UTC',
			60,
			vi.fn(async () => undefined),
			{} as FallbackFillerStore,
			{ publish: vi.fn() } as LiveEventPublisher,
			loggerFixture(),
		);
		const perform = vi.spyOn(
			synchronizer as unknown as {
				performChannelSync(channelId: string): Promise<string>;
			},
			'performChannelSync',
		)
			.mockImplementationOnce(async () => {
				markStarted?.();
				await firstGate;
				return '/playout/first';
			})
			.mockResolvedValueOnce('/playout/second');
		const channelId = randomUUID();

		const first = synchronizer.syncChannel(channelId);
		await started;
		let queued: Promise<string> | null = null;
		const pending = (synchronizer as unknown as { pending: Set<string> }).pending;
		const pendingHas = pending.has.bind(pending);
		vi.spyOn(pending, 'has').mockImplementationOnce((value) => {
			const result = pendingHas(value);
			queueMicrotask(() => {
				queued = synchronizer.syncChannel(channelId);
			});
			return result;
		});
		releaseFirst?.();

		await expect(first).resolves.toBe('/playout/first');
		await expect(queued).resolves.toBe('/playout/second');
		expect(perform).toHaveBeenCalledTimes(2);
	});

	it('does not materialize when committed playout coverage is already available', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-ready-'));
		const channelId = randomUUID();
		const channel = {
			...channelCreateSchema.parse({ number: '1', name: 'Ready' }),
			id: channelId,
			createdAt: '',
			updatedAt: '',
		};
		const ensureMaterialized = vi.fn(async () => undefined);
		const synchronizer = new PlayoutSynchronizer(
			{
				graphics: { assignments: () => new Map() }, getChannel: async () => channel,
				getPlaybackSettings: async () => playbackSettingsSchema.parse({ audioPreferences: { language: 'fr' } }),
				listPrograms: async () => [],
			} as unknown as Repository,
			root,
			'UTC',
			60,
			ensureMaterialized,
			{ resolve: async () => ({}) } as unknown as FallbackFillerStore,
			{ publish: vi.fn() } as LiveEventPublisher,
			loggerFixture(),
		);
		const guide = vi.spyOn(scheduleGuide, 'readCommittedChannelScheduleSnapshot')
			.mockResolvedValue({ guide: emptyGuideFixture(), status: null });
		vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
		vi.spyOn(
			synchronizer as unknown as PublicationFixture,
			'channelFiles',
		).mockReturnValue(publicationFixture());
		try {
			await synchronizer.syncChannel(channelId);
			expect(ensureMaterialized).not.toHaveBeenCalled();
			expect(synchronizer.channelFailure(channelId)).toBeNull();
		}
		finally {
			guide.mockRestore();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('materializes once when committed coverage is initially unavailable', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-retry-'));
		const channelId = randomUUID();
		const channel = {
			...channelCreateSchema.parse({ number: '1', name: 'Retry' }),
			id: channelId,
			createdAt: '',
			updatedAt: '',
		};
		const ensureMaterialized = vi.fn<(channelId: string) => Promise<void>>().mockResolvedValue(undefined);
		const synchronizer = new PlayoutSynchronizer(
			{
				graphics: { assignments: () => new Map() }, getChannel: async () => channel,
				getPlaybackSettings: async () => playbackSettingsSchema.parse({ audioPreferences: { language: 'fr' } }),
				listPrograms: async () => [],
			} as unknown as Repository,
			root,
			'UTC',
			60,
			ensureMaterialized,
			{ resolve: async () => ({}) } as unknown as FallbackFillerStore,
			{ publish: vi.fn() } as LiveEventPublisher,
			loggerFixture(),
		);
		const guide = vi.spyOn(scheduleGuide, 'readCommittedChannelScheduleSnapshot')
			.mockRejectedValueOnce(new scheduleGuide.CommittedGuideUnavailableError([channel.id]))
			.mockResolvedValueOnce({ guide: emptyGuideFixture(), status: null });
		vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
		vi.spyOn(
			synchronizer as unknown as PublicationFixture,
			'channelFiles',
		).mockReturnValue(publicationFixture());
		try {
			await synchronizer.syncChannel(channelId);
			expect(ensureMaterialized).toHaveBeenCalledExactlyOnceWith(channelId);
			expect(synchronizer.channelFailure(channelId)).toBeNull();
		}
		finally {
			guide.mockRestore();
			await rm(root, { recursive: true, force: true });
		}
	});
});

it.each(['ass', 'idx'])('retains referenced %s assets through a symlinked playback root and tolerates cleanup failures', async (extension) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-symlink-'));
	const actual = path.join(root, 'actual');
	const linked = path.join(root, 'linked');
	const channelId = randomUUID();
	await mkdir(path.join(actual, channelId, 'subtitles'), { recursive: true });
	await symlink(actual, linked);
	const retained = path.join(linked, channelId, 'subtitles', `retained.${extension}`);
	const paired = path.join(linked, channelId, 'subtitles', 'retained.sub');
	const obsolete = path.join(linked, channelId, 'subtitles', 'obsolete.ass');
	await writeFile(retained, 'retained');
	if (extension === 'idx') {
		await writeFile(paired, 'paired');
	}
	await writeFile(obsolete, 'obsolete');
	const configured = { ...channelCreateSchema.parse({ number: '1', name: 'Music', subtitleMode: 'convert' }), id: channelId, createdAt: '', updatedAt: '' };
	const logger = loggerFixture();
	const synchronizer = new PlayoutSynchronizer(
		{ graphics: { assignments: () => new Map() }, getChannel: async () => configured, getPlaybackSettings: async () => playbackSettingsSchema.parse({ audioPreferences: { language: 'fr' } }), listPrograms: async () => [] } as unknown as Repository,
		linked,
		'UTC',
		60,
		async () => undefined,
		{ resolve: async () => ({}) } as unknown as FallbackFillerStore,
		{ publish: vi.fn() } as LiveEventPublisher,
		logger,
	);
	const guide = vi.spyOn(scheduleGuide, 'readCommittedChannelScheduleSnapshot')
		.mockResolvedValue({ guide: emptyGuideFixture(), status: null });
	const selections = new Map([['segment', [{ path: retained }]]]);
	vi.spyOn(synchronizer.subtitles, 'prepare')
		.mockResolvedValue(selections)
		.mockResolvedValueOnce(Object.assign(new Map(selections), { subtitleMode: 'burn' as const }));
	vi.spyOn(synchronizer as unknown as PublicationFixture, 'channelFiles')
		.mockReturnValue(publicationFixture(new Map([['20260909T000000.000000000+0000_20260910T000000.000000000+0000.json', JSON.stringify({ path: retained })]])));
	try {
		await synchronizer.syncChannel(channelId);
		await expect(readFile(retained, 'utf8')).resolves.toBe('retained');
		if (extension === 'idx') {
			await expect(readFile(paired, 'utf8')).resolves.toBe('paired');
		}

		await expect(access(obsolete)).rejects.toMatchObject({ code: 'ENOENT' });
		await synchronizer.syncChannel(channelId);
		await expect(readFile(retained, 'utf8')).resolves.toBe('retained');
		await rm(retained);
		await expect(synchronizer.syncChannel(channelId)).resolves.toBeTruthy();
		expect(synchronizer.channelFailure(channelId)).toBeNull();
		expect(logger.warn).toHaveBeenCalled();
		expect(synchronizer.subtitleMode(configured)).toBe('convert');
	}
	finally {
		guide.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});

it.each(['0.0.3', '0.0.4', '0.0.5'])('replaces %s playout while preserving media offsets, selected tracks, and fallback', async (version) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-upgrade-'));
	const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Upgrade' }), id: randomUUID(), createdAt: '', updatedAt: '' };
	const segment = {
		id: randomUUID(), channelId: channel.id, role: 'primary', title: 'Movie',
		mediaItemId: randomUUID(), programId: null, playbackPath: '/media/movie.mkv',
		start: '2026-09-13T12:00:00Z', finish: '2026-09-13T12:01:00Z',
		sourceStartSeconds: 30, sourceFinishSeconds: 90,
	} as TimelineSegment;
	const guideValue = {
		timeZone: 'UTC', startDate: '2026-09-13', requestedDays: 1, days: 1, segmentLimitApplied: false,
		channels: [{ channelId: channel.id, preview: { segments: [segment] } }],
	} as ScheduleGuide;
	const synchronizer = new PlayoutSynchronizer(
		{
			graphics: { assignments: () => new Map() }, getChannel: async () => channel,
			getPlaybackSettings: async () => playbackSettingsSchema.parse({ audioPreferences: { language: 'fr' } }),
			listPrograms: async () => [],
			audioMetadata: async () => new Map([['/media/movie.mkv', { streams: [
				{ type: 'video', index: 0 }, { type: 'audio', index: 1, language: 'eng' },
				{ type: 'audio', index: 2, language: 'fra' },
			] }]]),
		} as unknown as Repository,
		root,
		'UTC',
		60,
		async () => {},
		{ resolve: async () => ({ path: '/fallback/custom.mp4', durationMilliseconds: 60_000, hasAudio: true }) } as unknown as FallbackFillerStore,
		{ publish: vi.fn() } as LiveEventPublisher,
		loggerFixture(),
	);
	const guide = vi.spyOn(scheduleGuide, 'readCommittedChannelScheduleSnapshot').mockResolvedValue({ guide: guideValue, status: null });
	vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map([[segment.id, [{ streamIndex: 4 }]]]));
	const streams = vi.spyOn(mediaStreams, 'prepareMediaStreams');
	const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-13T11:59:30Z'));
	try {
		const folder = await synchronizer.syncChannel(channel.id);
		const file = path.join(folder, (await readdir(folder)).find((name) => name.endsWith('.json'))!);
		const current = JSON.parse(await readFile(file, 'utf8'));
		await writeFile(file, JSON.stringify({ ...current, version: `https://ersatztv.org/playout/version/${version}` }));

		await synchronizer.syncChannel(channel.id);
		const updated = JSON.parse(await readFile(file, 'utf8'));
		expect(streams).toHaveBeenCalledWith(expect.anything(), channel, guideValue, [], { language: 'fr' }, expect.anything());
		expect(updated.version).toBe(ETV_PLAYOUT_VERSION);
		expect(updated.items.length).toBeGreaterThan(0);
		expect(updated.items).toEqual(current.items);
		expect(updated.items[0].source.path).toBe('/fallback/custom.mp4');
		expect(updated.items.find((item: { source: { path: string } }) => item.source.path === segment.playbackPath))
			.toMatchObject({
				source: { in_point_ms: 30_000, out_point_ms: 90_000 },
				tracks: { audio: { stream_index: 2 }, video: { stream_index: 0 }, subtitle: { stream_index: 4 } },
			});
	}
	finally {
		clock.mockRestore();
		guide.mockRestore();
		streams.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);

it('reclaims completed graphics during playback while retaining a replaced item that is still in flight', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-graphics-lease-'));
	const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Graphics' }), id: randomUUID(), createdAt: '', updatedAt: '' };
	const repository = { graphics: { assignments: () => new Map(), preparePresets: () => new Map() }, getChannel: async () => channel, listPrograms: async () => [], getPlaybackSettings: async () => playbackSettingsSchema.parse({}) } as unknown as Repository;
	const synchronizer = new PlayoutSynchronizer(
		repository,
		root,
		'UTC',
		60,
		async () => {},
		{ resolve: async () => null } as unknown as FallbackFillerStore,
		{ publish: vi.fn() } as LiveEventPublisher,
		loggerFixture(),
	);
	const guide = vi.spyOn(scheduleGuide, 'readCommittedChannelScheduleSnapshot').mockResolvedValue({
		guide: { channels: [{ preview: { segments: [{ id: randomUUID(), role: 'primary', start: new Date().toISOString(), finish: new Date(Date.now() + 60_000).toISOString() }] } }] } as ScheduleGuide,
		status: null,
	});
	const streams = vi.spyOn(mediaStreams, 'prepareMediaStreams').mockResolvedValue({ audio: new Map(), video: new Map(), remoteVideoGeometry: new Map() });
	vi.spyOn(synchronizer.subtitles, 'prepare').mockResolvedValue(new Map());
	const graphics = path.join(synchronizer.channelFolder(channel.id), 'graphics');
	const expired = path.join(graphics, 'a'.repeat(64) + '.png');
	const retained = path.join(graphics, 'b'.repeat(64) + '.png');
	const unleased = path.join(graphics, 'c'.repeat(64) + '.png');
	const warmed = path.join(graphics, 'd'.repeat(64) + '.png');
	const files = new Map<string, string>();
	const publish = vi.spyOn(synchronizer as unknown as PublicationFixture, 'channelFiles');
	let cursor: number | undefined;
	synchronizer.consumerActive = () => true;
	synchronizer.consumerProgress = () => cursor;
	try {
		await mkdir(graphics, { recursive: true });
		await Promise.all([writeFile(expired, 'expired'), writeFile(retained, 'retained')]);
		publish.mockReturnValueOnce(publicationFixture(files, new Map([[expired, 1000], [retained, 3000]])));
		await synchronizer.syncChannel(channel.id);

		channel.graphicsPresetId = randomUUID();
		await Promise.all([writeFile(unleased, 'unpublished'), writeFile(warmed, 'late render')]);
		const retries = (synchronizer as unknown as {
			graphicsRetries: Map<string, { pending: Map<string, Promise<void>>; warmed: Set<string> }>;
		}).graphicsRetries;
		retries.set(channel.id, { pending: new Map(), warmed: new Set([path.basename(warmed)]) });
		publish.mockReturnValue(publicationFixture(files));
		await synchronizer.syncChannel(channel.id);
		await expect(access(unleased)).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(access(warmed)).resolves.toBeUndefined();
		await expect(access(expired)).resolves.toBeUndefined();
		await expect(access(retained)).resolves.toBeUndefined();

		cursor = 1000;
		await synchronizer.syncChannel(channel.id);
		await expect(access(expired)).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(access(warmed)).resolves.toBeUndefined();
		retries.get(channel.id)!.warmed.delete(path.basename(warmed));
		await expect(access(retained)).resolves.toBeUndefined();

		cursor = 3000;
		await synchronizer.syncChannel(channel.id);
		await expect(access(warmed)).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(access(retained)).rejects.toMatchObject({ code: 'ENOENT' });
	}
	finally {
		guide.mockRestore();
		streams.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});

it('republishes playout for a changed private origin and protects unchanged existing documents', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-private-playout-'));
	const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Private' }), id: randomUUID(), createdAt: '', updatedAt: '' };
	const repository = { getChannel: async () => channel } as unknown as Repository;
	const guide = { channels: [], timeZone: 'UTC', startDate: '2026-10-02', days: 3 } as unknown as ScheduleGuide;
	const filename = '20261002T000000.000000000+0000_20261003T000000.000000000+0000.json';
	const workers = {
		databaseBacked: true, playoutRevision: () => 'stable',
		playoutRead: async (request: { kind: string; remoteMedia?: { origin: string } }) => request.kind === 'playout-preparation'
			? { channel, guide, programs: [] }
			: documentsFixture(new Map([[filename, JSON.stringify({ origin: request.remoteMedia?.origin })]])),
	} as unknown as SchedulingWorkerPool;
	let synchronizer: PlayoutSynchronizer | undefined;
	try {
		for (const origin of ['http://127.0.0.1:31001', 'http://127.0.0.1:31002']) {
			synchronizer = new PlayoutSynchronizer(
				repository,
				root,
				'UTC',
				60,
				async () => {},
				{ resolve: async () => ({}) } as unknown as FallbackFillerStore,
				{ publish: vi.fn() },
				loggerFixture(),
				workers,
				undefined,
				undefined,
				undefined,
				undefined,
				{ origin, secret: 'synthetic-private-secret' },
			);
			await synchronizer.syncChannel(channel.id);
			const document = path.join(root, channel.id, 'current', filename);
			expect(JSON.parse(await readFile(document, 'utf8'))).toEqual({ origin });
			expect((await stat(root)).mode & 0o777).toBe(0o700);
			expect((await stat(path.dirname(document))).mode & 0o777).toBe(0o700);
			expect((await stat(document)).mode & 0o777).toBe(0o600);
			await chmod(document, 0o644);
			await synchronizer.syncChannel(channel.id);
			expect((await stat(document)).mode & 0o777).toBe(0o600);
			await synchronizer.close();
		}
	}
	finally {
		await synchronizer?.close();
		await rm(root, { recursive: true, force: true });
	}
});
