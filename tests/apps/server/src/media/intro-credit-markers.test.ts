import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { libraryCreateSchema, mediaServerCreateSchema, remotePlaybackReference } from '@moirai/shared';
import { createDatabase } from '@server/db/index.js';
import { IntroCreditMarkerRepository, type MarkerMedia } from '@server/repository/intro-credit-markers.js';
import { MarkerProviders } from '@server/media/intro-credit-markers/providers.js';
import { IntroCreditMarkerService } from '@server/media/intro-credit-markers/service.js';
import { BackgroundActivity } from '@server/operations/background-activity.js';
import { LocalMarkerDetector, matchAudioWindow, recurringAudioRange, visualCreditRanges, type AudioWindow } from '@server/media/intro-credit-markers/detector.js';
import { mediaProbeFingerprint } from '@server/media/media-probe.js';
import { Repository } from '@server/repository/index.js';
import { MediaServerSourceAdapter } from '@server/scanner/media-server-adapter.js';
import { readProgramMarkerScope } from '@server/scheduling/program-markers.js';

const ffmpeg = process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg';

function databaseFixture() {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	const sqlite = database.db.$client;
	sqlite.exec(`INSERT INTO libraries (id, name, type_key, source_type, source_config) VALUES ('library', 'Movies', 'movies', 'on-disk', '{}');
		INSERT INTO media_items (id, library_id, stable_key, kind, title, sort_title, relative_path, playback_path,
			metadata_status, metadata, fingerprint, duration_milliseconds, external_ids) VALUES
			('film', 'library', 'film', 'movie', 'Film', 'Film', 'film.mkv', '/media/film.mkv',
			'complete', '{}', 'original', 100000, '[{"provider":"imdb","value":"tt0123456"}]');`);
	return { database, repository: new IntroCreditMarkerRepository(database.db) };
}

describe('intro and credit markers', () => {
	it('queues only missing kinds for saved Sequence members and clears their shared cache', async () => {
		const { database, repository: markers } = databaseFixture();
		const filmId = randomUUID();
		database.sqlite.prepare("UPDATE media_items SET id = ? WHERE id = 'film'").run(filmId);
		const repository = new Repository(database.db);
		const fetchMarkers = vi.fn<typeof fetch>(async () => Response.json({
			intro: { start_ms: 4_000, end_ms: 15_000 }, outro: { start_ms: 80_000, end_ms: 100_000 },
		}));
		const service = new IntroCreditMarkerService(markers, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers));
		try {
			const child = await repository.createProgram({ name: 'Movie', config: { type: 'content',
				source: { type: 'item', itemId: filmId }, strategy: { type: 'sequential' } } });
			const program = await repository.createProgram({ name: 'Rotation', config: { type: 'sequence', repeat: true,
				entries: [{ id: randomUUID(), programId: child.id, count: 1 }, { id: randomUUID(), programId: child.id, count: 2 }] } });
			const media = markers.media([filmId])[0]!;
			markers.store(media, 'intro', 'introdb.app', [{ start: 3, end: 12 }]);

			const refresh = await readProgramMarkerScope(repository, program.id, 'refresh', () => {});
			const demand = [{ id: filmId, kind: 'credits' }] as const;
			expect(refresh).toEqual({ action: 'refresh', counts: { populatedItems: 0, missingItems: 1 }, eligibleIds: [filmId], demand });
			expect(service.queueMissing([...demand])).toEqual({ queuedItems: 1, alreadyQueuedItems: 0 });
			expect(service.queueMissing([...demand])).toEqual({ queuedItems: 0, alreadyQueuedItems: 1 });
			expect(service.workingItems([filmId, 'unrelated'])).toBe(1);
			await vi.waitFor(() => expect(markers.snapshot([filmId])[filmId]).toEqual({
				intro: [{ start: 3, end: 12 }], credits: [{ start: 80, end: 100 }],
			}));
			expect(fetchMarkers).toHaveBeenCalledTimes(1);
			expect(service.workingItems([filmId])).toBe(0);
			markers.store(media, 'credits', 'missing', [], Date.now() + 10_000);
			expect(await readProgramMarkerScope(repository, program.id, 'refresh', () => {}))
				.toEqual({ action: 'refresh', counts: { populatedItems: 1, missingItems: 0 }, eligibleIds: [filmId], demand: [] });
			expect(await readProgramMarkerScope(repository, program.id, 'status', () => {}))
				.toEqual({ action: 'status', counts: { populatedItems: 1, missingItems: 0 }, eligibleIds: [filmId] });

			const scope = await readProgramMarkerScope(repository, program.id, 'clear', () => {});
			expect(scope).toEqual({ action: 'clear', ids: [filmId], eligibleItems: 1 });
			expect(await service.clearItems(scope?.action === 'clear' ? scope.ids : [])).toBe(1);
			expect(markers.snapshot([filmId])[filmId]).toBeUndefined();
		}
		finally {
			await service.close();
			database.close();
		}
	});

	it('looks up a movie with both providers using its canonical IMDb ID', async () => {
		const { database, repository } = databaseFixture();
		const itemIds = [{ provider: 'imdb', value: 'TT0123456' }];
		database.sqlite.prepare('UPDATE media_items SET external_ids = ? WHERE id = ?').run(JSON.stringify(itemIds), 'film');
		const fetchMarkers = vi.fn<typeof fetch>(async url => new URL(String(url)).hostname === 'api.introdb.app'
			? Response.json({ intro: { start_ms: 4_000, end_ms: 15_000 } })
			: Response.json({ credits: [{ start_ms: 80_000, end_ms: 100_000 }] }));
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers));
		try {
			await expect(service.request([{ id: 'film', kind: 'intro' }, { id: 'film', kind: 'credits' }], 1_000)).resolves.toBe(true);
			const requests = fetchMarkers.mock.calls.map(([url]) => new URL(String(url)));
			expect(requests.map(url => [url.hostname, url.searchParams.get('imdb_id')])).toEqual([
				['api.introdb.app', 'tt0123456'], ['api.theintrodb.org', 'tt0123456'],
			]);
			expect(service.inspect('film')).toMatchObject({ introSource: 'introdb.app', creditsSource: 'theintrodb.org' });
			expect(JSON.parse(repository.media(['film'])[0]!.itemIds)).toEqual(itemIds);
		}
		finally {
			await service.close();
			database.close();
		}
	});

	it('coalesces forced refreshes and keeps a positive and negative cached result until both replacements are ready', async () => {
		const { database, repository } = databaseFixture();
		const [media] = repository.media(['film']);
		const old = [{ start: 1, end: 2 }];
		repository.store(media!, 'intro', 'introdb.app', old);
		repository.store(media!, 'credits', 'missing', [], Date.now() + 60_000);
		let release!: (result: Response) => void;
		const credits = new Promise<Response>(resolve => {
			release = resolve;
		});
		const fetchMarkers = vi.fn<typeof fetch>(async url => new URL(String(url)).hostname === 'api.introdb.app'
			? Response.json({ intro: { start_ms: 4000, end_ms: 15000 }, post_credits: { start_ms: 85000, end_ms: 95000 } })
			: credits);
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers));
		try {
			expect(service.inspect('film')).toMatchObject({ intro: old, introSource: 'introdb.app', credits: [], creditsSource: null, refresh: null });
			expect(fetchMarkers).not.toHaveBeenCalled();
			const admitted = service.queueRefresh('film');
			expect(service.queueRefresh('film')).toEqual(admitted);
			await vi.waitFor(() => expect(fetchMarkers).toHaveBeenCalledTimes(2));
			expect(service.inspect('film')).toMatchObject({ intro: old, introSource: 'introdb.app', credits: [], creditsSource: null, refresh: { status: 'running' } });
			release(Response.json({ credits: [{ start_ms: 80000, end_ms: null }] }));
			await vi.waitFor(() => expect(service.inspect('film')).toMatchObject({
				intro: [{ start: 4, end: 15 }], credits: [{ start: 80, end: 85 }, { start: 95, end: 100 }],
				introSource: 'introdb.app', creditsSource: 'theintrodb.org',
				refresh: { ...admitted as { id: string }, status: 'complete' },
			}));
		}
		finally {
			release(Response.json({}));
			await service.close();
			database.close();
		}
	});

	it.each(['clear', 'replace'])('discards an in-flight refresh after %s', async action => {
		const { database, repository } = databaseFixture();
		let release!: (result: Response) => void;
		const response = new Promise<Response>(resolve => {
			release = resolve;
		});
		const fetchMarkers = vi.fn<typeof fetch>(() => response);
		const activity = new BackgroundActivity({ publish: () => {} });
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers), activity);
		try {
			service.queueRefresh('film');
			expect(fetchMarkers).toHaveBeenCalledTimes(1);
			if (action === 'clear') {
				await service.clear('film');
			}
			else {
				database.db.$client.exec("UPDATE media_items SET fingerprint = 'replacement'");
			}
			release(Response.json({ intro: { start_ms: 4000, end_ms: 15000 }, no_outro: true }));
			await vi.waitFor(() => expect(service.inspect('film')).toMatchObject({
				intro: null, credits: null, refresh: { status: action === 'clear' ? 'cancelled' : 'failed' },
			}));
			await service.close();
			expect(repository.snapshot(['film']).film).toBeUndefined();
			expect(activity.snapshot()).toMatchObject({ markers: null, recent: [
				expect.objectContaining({ kind: 'marker-refresh', outcome: action === 'clear' ? 'cancelled' : 'failed' }),
			] });
		}
		finally {
			release(Response.json({}));
			await service.close();
			activity.close();
			database.close();
		}
	});

	it('runs per-item refresh and scheduling demand before a Program backlog and drops cleared work', async () => {
		const { database, repository } = databaseFixture();
		const insert = database.db.$client.prepare(`INSERT INTO media_items (id, library_id, stable_key, kind, title, sort_title,
			relative_path, playback_path, metadata_status, metadata, fingerprint, duration_milliseconds, external_ids)
			VALUES (?, 'library', ?, 'movie', 'Film', 'Film', ?, '/media/film.mkv', 'complete', '{}', 'original', 100000, ?)`);
		insert.run('first', 'first', 'first.mkv', '[{"provider":"imdb","value":"tt1111111"}]');
		insert.run('automatic', 'automatic', 'automatic.mkv', '[{"provider":"imdb","value":"tt2222222"}]');
		insert.run('bulk', 'bulk', 'bulk.mkv', '[{"provider":"imdb","value":"tt3333333"}]');
		insert.run('cancelled', 'cancelled', 'cancelled.mkv', '[{"provider":"imdb","value":"tt4444444"}]');
		let release!: (result: Response) => void;
		const first = new Promise<Response>(resolve => {
			release = resolve;
		});
		const fetched: string[] = [];
		const fetchMarkers = vi.fn<typeof fetch>(async url => {
			const id = new URL(String(url)).searchParams.get('imdb_id')!;
			fetched.push(id);
			return id === 'tt1111111' ? first : Response.json({ no_intro: true, no_outro: true });
		});
		const activity = new BackgroundActivity({ publish: () => {} });
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers), activity);
		try {
			await service.request([{ id: 'first', kind: 'intro' }, { id: 'automatic', kind: 'intro' }], 0);
			expect(service.queueMissing([{ id: 'bulk', kind: 'intro' }, { id: 'cancelled', kind: 'intro' }]))
				.toMatchObject({ queuedItems: 2 });
			expect(service.workingItems(['first', 'bulk', 'other'])).toBe(2);
			expect(await service.clearItems(['cancelled'])).toBe(0);
			service.queueRefresh('film');
			expect(service.inspect('film')?.refresh?.status).toBe('queued');
			expect(activity.snapshot().markers).toMatchObject({ active: { item: { id: 'first' }, phase: 'lookup' }, queuedCount: 3 });
			release(Response.json({ no_intro: true }));
			await vi.waitFor(() => expect(repository.snapshot(['bulk']).bulk?.intro).toEqual([]));
			expect(fetched).toEqual(['tt1111111', 'tt0123456', 'tt2222222', 'tt3333333']);
			await vi.waitFor(() => expect(activity.snapshot()).toMatchObject({
				markers: null,
				recent: expect.arrayContaining([
					expect.objectContaining({ kind: 'marker-refresh', outcome: 'complete' }),
					expect.objectContaining({ kind: 'marker-checks', counts: { complete: 3, failed: 0, cancelled: 0 } }),
				]),
			}));
		}
		finally {
			release(Response.json({}));
			await service.close();
			activity.close();
			database.close();
		}
	});

	it('counts an unavailable automatic lookup as failed when local detection cannot recover it', async () => {
		const { database, repository } = databaseFixture();
		const activity = new BackgroundActivity({ publish: () => {} });
		const providers = new MarkerProviders(async () => new Response(null, { status: 429 }));
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, providers, activity);
		try {
			await service.request([{ id: 'film', kind: 'intro' }], 0);
			await vi.waitFor(() => expect(activity.snapshot().recent).toEqual([
				expect.objectContaining({ kind: 'marker-checks', counts: { complete: 0, failed: 1, cancelled: 0 } }),
			]));
		}
		finally {
			await service.close();
			activity.close();
			database.close();
		}
	});

	it('reports an unreadable local file as a failed refresh in both activity and media details', async () => {
		const { database, repository } = databaseFixture();
		database.sqlite.exec("UPDATE media_items SET external_ids = '[]', probe_fingerprint = 'indexed'");
		const [media] = repository.media(['film']);
		const previous = [{ start: 80, end: 100 }];
		repository.store(media!, 'credits', 'introdb.app', previous);
		const activity = new BackgroundActivity({ publish: () => {} });
		const detector = vi.spyOn(LocalMarkerDetector.prototype, 'detect').mockResolvedValue(undefined);
		const service = new IntroCreditMarkerService(repository, async () => new Map([['library', ['/media']]]), ffmpeg, undefined, activity);
		try {
			service.queueRefresh('film');
			await vi.waitFor(() => expect(service.inspect('film')).toMatchObject({ refresh: { status: 'failed' }, credits: previous }));
			expect(activity.snapshot().recent).toEqual([
				expect.objectContaining({ kind: 'marker-refresh', outcome: 'failed' }),
			]);
		}
		finally {
			await service.close();
			detector.mockRestore();
			activity.close();
			database.close();
		}
	});

	it('keeps inconclusive markers through backoff and replaces them after a confirmed miss', async () => {
		const { database, repository } = databaseFixture();
		const [media] = repository.media(['film']);
		const previous = [{ start: 80, end: 100 }];
		repository.store(media!, 'credits', 'introdb.app', previous);
		let limited = true;
		const fetchMarkers = vi.fn<typeof fetch>(async url => {
			if (new URL(String(url)).hostname === 'api.introdb.app') {
				return Response.json({ no_intro: true });
			}
			return limited ? new Response(null, { status: 429 }) : new Response(null, { status: 404 });
		});
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers));
		try {
			service.queueRefresh('film');
			await vi.waitFor(() => expect(service.inspect('film')).toMatchObject({ intro: [], credits: previous, refresh: { status: 'partial' } }));
			limited = false;
			service.queueRefresh('film');
			await vi.waitFor(() => expect(service.inspect('film')).toMatchObject({ credits: previous, refresh: { status: 'partial' } }));
			expect(fetchMarkers).toHaveBeenCalledTimes(3);
			await service.save({ theIntroDbEnabled: true, apiKey: 'new-key' });
			service.queueRefresh('film');
			await vi.waitFor(() => expect(service.inspect('film')).toMatchObject({ intro: [], credits: [], refresh: { status: 'complete' } }));
		}
		finally {
			await service.close();
			database.close();
		}
	});

	it('falls through provider failures and completes a forced refresh with local markers', async () => {
		const { database, repository } = databaseFixture();
		const fetchMarkers = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
		const detect = vi.spyOn(LocalMarkerDetector.prototype, 'detect').mockImplementation(async (...args) => args[3] === 'intro'
			? { ranges: [{ start: 4, end: 15 }], source: 'local-audio' }
			: { ranges: [{ start: 80, end: 100 }], source: 'local-visual-audio' });
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers));
		try {
			service.queueRefresh('film');
			await vi.waitFor(() => expect(service.inspect('film')).toMatchObject({
				intro: [{ start: 4, end: 15 }], credits: [{ start: 80, end: 100 }], refresh: { status: 'complete' },
				introSource: 'local-audio', creditsSource: 'local-visual-audio',
			}));
			expect(fetchMarkers.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual(['api.introdb.app', 'api.theintrodb.org']);
			expect(detect.mock.calls.map(args => args[3])).toEqual(['intro', 'credits']);
		}
		finally {
			await service.close();
			detect.mockRestore();
			database.close();
		}
	});

	it('fills provider gaps per type, caches results, and expires the old file identity', async () => {
		const { database, repository } = databaseFixture();
		repository.save({ theIntroDbEnabled: true, apiKey: 'example-key' });
		const request = vi.fn<typeof fetch>(async url => {
			return String(url).includes('introdb.app') ? Response.json({ intro: { start_ms: 4000, end_ms: 15000 } })
				: Response.json({ credits: [{ start_ms: 80000, end_ms: 85000 }, { start_ms: 95000, end_ms: null }] });
		});
		const service = new IntroCreditMarkerService(repository, async () => new Map(), 'ffmpeg', new MarkerProviders(request));
		try {
			const demand = [{ id: 'film', kind: 'intro' }, { id: 'film', kind: 'credits' }] as const;
			expect(await service.request([...demand], 1_000)).toBe(true);
			expect(repository.snapshot(['film']).film).toEqual({
				intro: [{ start: 4, end: 15 }], credits: [{ start: 80, end: 85 }, { start: 95, end: 100 }],
			});
			expect(request.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual(['api.introdb.app', 'api.theintrodb.org']);
			expect(request.mock.calls[1]![1]!.headers).toEqual({ Authorization: 'Bearer example-key' });
			expect(service.settings()).toEqual({ theIntroDbEnabled: true, hasApiKey: true });
			await service.save({ theIntroDbEnabled: false });
			expect(repository.snapshot(['film']).film).toEqual({ intro: [{ start: 4, end: 15 }] });
			database.db.$client.exec("UPDATE media_items SET fingerprint = 'replacement'");
			expect(repository.snapshot(['film']).film).toBeUndefined();
		}
		finally {
			await service.close();
			database.close();
		}
	});

	it('clears a media item while a provider lookup is in flight', async () => {
		const { database, repository } = databaseFixture();
		let finish!: (result: Response) => void;
		const response = new Promise<Response>(resolve => {
			finish = resolve;
		});
		const service = new IntroCreditMarkerService(
			repository,
			async () => new Map(),
			'ffmpeg',
			new MarkerProviders(vi.fn<typeof fetch>(() => response)),
		);
		try {
			const pending = service.request([{ id: 'film', kind: 'intro' }], 1_000);
			expect(await service.clear('film')).toBe(true);
			finish(Response.json({ intro: { start_ms: 4000, end_ms: 15000 } }));
			expect(await pending).toBe(false);
			await service.close();
			expect(repository.snapshot(['film']).film).toBeUndefined();
		}
		finally {
			await service.close();
			database.close();
		}
	});

	it('keeps a published marker without requesting regeneration after a live tune cancels the wait', async () => {
		const { database, repository } = databaseFixture();
		const stopWaiting = new AbortController();
		let startSecondary!: () => void;
		let finishSecondary!: (response: Response) => void;
		const secondaryStarted = new Promise<void>(resolve => {
			startSecondary = resolve;
		});
		const secondaryResponse = new Promise<Response>(resolve => {
			finishSecondary = resolve;
		});
		const request = vi.fn<typeof fetch>(async url => {
			if (new URL(String(url)).hostname === 'api.introdb.app') {
				return Response.json({ intro: { start_ms: 4000, end_ms: 15000 } });
			}
			startSecondary();
			return secondaryResponse;
		});
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(request));
		try {
			const waiting = service.request([{ id: 'film', kind: 'intro' }, { id: 'film', kind: 'credits' }], 30_000, stopWaiting.signal);
			await secondaryStarted;
			stopWaiting.abort();
			await expect(waiting).resolves.toBe(false);
			expect(repository.snapshot(['film']).film?.intro).toEqual([{ start: 4, end: 15 }]);
		}
		finally {
			finishSecondary(Response.json({}));
			await service.close();
			database.close();
		}
	});

	it.each(['introdb.app', 'theintrodb.org', 'local-visual'])('preserves a known post-credit scene when credits come from %s', async source => {
		const { database, repository } = databaseFixture();
		const range = { start_ms: 80_000, end_ms: 100_000 };
		const fetchMarkers = vi.fn<typeof fetch>(async url => new URL(String(url)).hostname === 'api.introdb.app'
			? Response.json({
				outro: source === 'introdb.app' ? range : null,
				post_credits: { start_ms: 85_000, end_ms: 95_000 },
			})
			: Response.json(source === 'theintrodb.org' ? { credits: [range] } : {}));
		const detect = vi.spyOn(LocalMarkerDetector.prototype, 'detect').mockResolvedValue({ ranges: [{ start: 80, end: 100 }], source: 'local-visual' });
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers));
		try {
			await expect(service.request([{ id: 'film', kind: 'credits' }], 1_000)).resolves.toBe(true);
			expect(repository.snapshot(['film']).film?.credits).toEqual([{ start: 80, end: 85 }, { start: 95, end: 100 }]);
			expect(repository.inspect('film')?.creditsSource).toBe(source);
			expect(detect).toHaveBeenCalledTimes(source === 'local-visual' ? 1 : 0);
			expect(fetchMarkers).toHaveBeenCalledTimes(source === 'introdb.app' ? 1 : 2);
		}
		finally {
			await service.close();
			detect.mockRestore();
			database.close();
		}
	});

	it.each(['introdb.app', 'theintrodb.org', 'local-visual'])('preserves indexed scene chapters when credits come from %s', async source => {
		const { database, repository } = databaseFixture();
		database.sqlite.prepare('UPDATE media_items SET technical_metadata = ? WHERE id = ?').run(JSON.stringify({ chapters: [
			{ startSeconds: 80, finishSeconds: 85, title: 'Credits' },
			{ startSeconds: 85, finishSeconds: 90, title: 'Mid-Credits Scene' },
			{ startSeconds: 95, finishSeconds: 99, title: 'Post-Credit Scene' },
		] }), 'film');
		const range = { start_ms: 80_000, end_ms: 100_000 };
		const fetchMarkers = vi.fn<typeof fetch>(async url => new URL(String(url)).hostname === 'api.introdb.app'
			? Response.json(source === 'introdb.app' ? { outro: range } : {})
			: Response.json(source === 'theintrodb.org' ? { credits: [range] } : {}));
		const detect = vi.spyOn(LocalMarkerDetector.prototype, 'detect').mockResolvedValue({ ranges: [{ start: 80, end: 100 }], source: 'local-visual' });
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(fetchMarkers));
		try {
			await expect(service.request([{ id: 'film', kind: 'credits' }], 1_000)).resolves.toBe(true);
			expect(repository.snapshot(['film']).film?.credits).toEqual([{ start: 80, end: 85 }, { start: 90, end: 95 }, { start: 99, end: 100 }]);
			expect(repository.inspect('film')?.creditsSource).toBe(source);
		}
		finally {
			await service.close();
			detect.mockRestore();
			database.close();
		}
	});

	it.each(['introdb.app', 'local-chapter'])('rechecks cached credits and preserves a scene in a later media part using %s', async source => {
		const { database, repository } = databaseFixture();
		const sqlite = database.sqlite;
		const previous = repository.media(['film'])[0]!;
		repository.store(previous, 'credits', 'introdb.app', [{ start: 80, end: 100 }]);
		repository.store(previous, 'intro', 'introdb.app', [{ start: 5, end: 10 }]);
		sqlite.exec("UPDATE libraries SET source_type = 'plex' WHERE id = 'library'");
		sqlite.prepare("UPDATE media_items SET multipart_status = 'complete', technical_metadata = ? WHERE id = 'film'").run(JSON.stringify({
			chapters: [], parts: [{ durationMilliseconds: 50_000, chapters: [] }, { durationMilliseconds: 50_000, chapters: [
				{ startSeconds: 30, finishSeconds: 50, title: 'Credits' },
				{ startSeconds: 35, finishSeconds: 40, title: 'Post-Credit Scene' },
			] }],
		}));
		const lookup = vi.fn<typeof fetch>(async () => Response.json(source === 'introdb.app' ? { outro: { start_ms: 80_000, end_ms: 100_000 } } : {}));
		const service = new IntroCreditMarkerService(repository, async () => new Map(), ffmpeg, new MarkerProviders(lookup));
		try {
			expect(repository.snapshot(['film']).film).toEqual({ intro: [{ start: 5, end: 10 }] });
			await expect(service.request([{ id: 'film', kind: 'credits' }], 1_000)).resolves.toBe(true);
			expect(repository.inspect('film')).toMatchObject({ credits: [{ start: 80, end: 85 }, { start: 90, end: 100 }], creditsSource: source });
		}
		finally {
			await service.close();
			database.close();
		}
	});

	it('matches shifted recurring audio and requires agreement from two peers', () => {
		const words = Array.from({ length: 150 }, (_, index) => Math.imul(index + 1, 0x9e3779b9) >>> 0);
		const clip = { offset: 5, words };
		const match = matchAudioWindow(clip, { offset: 0, words: [0, 0, ...words] })!;
		expect(match.start).toBeCloseTo(6.5);
		expect(match.end - match.start).toBeGreaterThan(12);
		expect(recurringAudioRange([match])).toBeUndefined();
		expect(recurringAudioRange([match, { start: match.start + 1, end: match.end }])).toEqual({ start: match.start + 1, end: match.end });
		expect(matchAudioWindow(clip, { offset: 0, words: words.map(word => ~word >>> 0) })).toBeUndefined();
	});

	it('ends a sustained visual credit range before a following scene', () => {
		expect(visualCreditRanges(creditFrames(), 70, 100)).toEqual([{ start: 75, end: 90 }]);
	});

	it('rejects bottom captions in dark footage and keeps them out of an adjacent credit cut', () => {
		const captions = creditFrames(true);
		expect(visualCreditRanges(captions, 70, 100)).toEqual([]);

		const pixels = 96 * 54;
		const adjacent = Buffer.concat([
			captions.subarray(0, 40 * pixels),
			creditFrames().subarray(10 * pixels, 40 * pixels),
			captions.subarray(10 * pixels),
		]);
		expect(visualCreditRanges(adjacent, 70, 120)).toEqual([{ start: 90, end: 105 }]);
	});

	it.each(['introdb.app', 'theintrodb.org', 'local', 'local-chapter', 'local-visual', 'local-visual-audio'] as const)('rechecks older cached %s credit cuts', source => {
		const { database, repository } = databaseFixture();
		try {
			const [media] = repository.media(['film']);
			const insert = database.sqlite.prepare(`INSERT INTO intro_credit_marker_cache
				(media_item_id, kind, media_version, source, ranges) VALUES ('film', 'credits', ?, ?, ?)`);
			const credits = [{ start: 80, end: 100 }];
			const intro = [{ start: 1, end: 3 }];
			repository.store(media!, 'intro', 'local', intro);
			insert.run(media!.version, source, JSON.stringify(credits));
			expect(repository.snapshot(['film']).film).toEqual({ intro });
			expect(repository.inspect('film')).toMatchObject({ credits: null, creditsSource: null });

			repository.store(media!, 'credits', 'local-visual', credits);
			expect(repository.snapshot(['film']).film).toEqual({ intro, credits });
			expect(repository.inspect('film')).toMatchObject({ credits, creditsSource: 'local-visual' });
		}
		finally {
			database.close();
		}
	});

	it('rechecks older cached audio intro cuts while retaining current ones', () => {
		const { database, repository } = databaseFixture();
		try {
			const [media] = repository.media(['film']);
			const ranges = [{ start: 1, end: 3 }];
			database.sqlite.prepare(`INSERT INTO intro_credit_marker_cache (media_item_id, kind, media_version, source, ranges)
				VALUES ('film', 'intro', ?, 'local-audio', ?)`).run(media!.version, JSON.stringify(ranges));
			expect(repository.snapshot(['film']).film).toBeUndefined();
			expect(repository.inspect('film')?.intro).toBeNull();
			repository.store(media!, 'intro', 'local-audio', ranges);
			expect(repository.snapshot(['film']).film?.intro).toEqual(ranges);
		}
		finally {
			database.close();
		}
	});

	it('uses at most one indexed copy of each other episode to corroborate an intro', async () => {
		const { database, repository } = databaseFixture();
		const sqlite = database.sqlite;
		sqlite.exec(`INSERT INTO media_groups (id, library_id, stable_key, kind, title, sort_title, metadata)
			VALUES ('season', 'library', 'season', 'season', 'Season 1', 'Season 1', '{}')`);
		const insert = sqlite.prepare(`INSERT INTO media_items (id, library_id, group_id, stable_key, kind, title, sort_title,
			relative_path, playback_path, metadata_status, metadata, fingerprint, probe_fingerprint, duration_milliseconds, season_number, episode_number)
			VALUES (?, 'library', 'season', ?, 'episode', ?, ?, ?, ?, 'complete', '{}', 'original', ?, 100000, 1, ?)`);
		for (const [id, number, fingerprint] of [['target', 1, 'indexed'], ['target-copy-a', 1, 'indexed'], ['target-copy-b', 1, 'indexed'],
			['peer-a-pending', 2, null], ['peer-b', 2, 'indexed'], ['peer-c', 2, 'indexed']] as const) {
			insert.run(id, id, id, id, id, `/media/${id}.mkv`, fingerprint, number);
		}
		const detector = LocalMarkerDetector.prototype as unknown as { fingerprint(media: MarkerMedia): Promise<AudioWindow | undefined> };
		const words = Array.from({ length: 150 }, (_, i) => Math.imul(i + 1, 0x9e3779b9) >>> 0);
		const fingerprint = vi.spyOn(detector, 'fingerprint').mockResolvedValue({ offset: 0, words });
		const service = new IntroCreditMarkerService(repository, async () => new Map([['library', ['/media']]]), ffmpeg, new MarkerProviders(vi.fn<typeof fetch>()));
		try {
			await expect(service.request([{ id: 'target', kind: 'intro' }], 1_000)).resolves.toBe(false);
			expect(repository.inspect('target')).toMatchObject({ intro: [], introSource: null });
			expect(fingerprint).not.toHaveBeenCalled();

			for (const number of [3, 4, 5, 6]) {
				const id = `episode-${number}`;
				insert.run(id, id, id, id, id, `/media/${id}.mkv`, 'indexed', number);
			}
			await service.clear('target');
			await expect(service.request([{ id: 'target', kind: 'intro' }], 1_000)).resolves.toBe(true);
			expect(repository.inspect('target')?.introSource).toBe('local-audio');
			expect(fingerprint.mock.calls.map(([media]) => media.id)).toEqual(['target', 'peer-b', 'episode-3', 'episode-4', 'episode-5']);
		}
		finally {
			await service.close();
			fingerprint.mockRestore();
			database.close();
		}
	});

	it('finds distinct mapped peers before duplicate selection and cohort limits', async () => {
		const { database, repository } = databaseFixture();
		const sqlite = database.sqlite;
		sqlite.exec(`UPDATE libraries SET source_type = 'plex' WHERE id = 'library';
			INSERT INTO media_groups (id, library_id, stable_key, kind, title, sort_title, metadata)
			VALUES ('season', 'library', 'season', 'season', 'Season 1', 'Season 1', '{}')`);
		const insert = sqlite.prepare(`INSERT INTO media_items (id, library_id, group_id, stable_key, kind, title, sort_title, relative_path,
			playback_path, metadata_status, metadata, fingerprint, probe_fingerprint, technical_metadata, duration_milliseconds, season_number, episode_number)
			VALUES (?, 'library', 'season', ?, 'episode', ?, ?, ?, ?, 'complete', '{}', 'original', 'provider-etag', ?, 100000, 1, ?)`);
		const mediaServerId = randomUUID();
		for (const [id, episode, mapped] of [
			['target', 1, true], ['a-remote', 2, false], ['b-mapped', 2, true],
			['remote-3', 3, false], ['remote-4', 4, false], ['remote-5', 5, false], ['remote-6', 6, false], ['later-mapped', 7, true],
		] as const) {
			const file = mapped ? `/media/${id}.mkv` : remotePlaybackReference(mediaServerId, id);
			insert.run(id, id, id, id, id, file, JSON.stringify(mapped ? { mappedFileFingerprint: 'mapped' } : {}), episode);
		}
		const target = repository.media(['target'])[0]!;
		sqlite.prepare(`INSERT INTO intro_credit_marker_cache (media_item_id, kind, media_version, source, ranges)
			VALUES ('target', 'intro', ?, 'missing', '[]')`).run(target.version);
		const detector = LocalMarkerDetector.prototype as unknown as { fingerprint(media: MarkerMedia): Promise<AudioWindow | undefined> };
		const words = Array.from({ length: 150 }, (_, i) => Math.imul(i + 1, 0x9e3779b9) >>> 0);
		const fingerprint = vi.spyOn(detector, 'fingerprint').mockResolvedValue({ offset: 0, words });
		const service = new IntroCreditMarkerService(repository, async () => new Map([['library', ['/media']]]), ffmpeg, new MarkerProviders(vi.fn<typeof fetch>()));
		try {
			expect(repository.inspect('target')?.intro).toBeNull();
			await expect(service.request([{ id: 'target', kind: 'intro' }], 1_000)).resolves.toBe(true);
			expect(fingerprint.mock.calls.map(([media]) => media.id)).toEqual(['target', 'b-mapped', 'later-mapped']);
			expect(repository.inspect('target')?.introSource).toBe('local-audio');
		}
		finally {
			await service.close();
			fingerprint.mockRestore();
			database.close();
		}
	});

	it('uses a short retry when a peer decode leaves too little evidence to rule out an intro', async () => {
		const { database, repository } = databaseFixture();
		const sqlite = database.db.$client;
		sqlite.exec(`INSERT INTO media_groups (id, library_id, stable_key, kind, title, sort_title, metadata)
			VALUES ('season', 'library', 'season', 'season', 'Season 1', 'Season 1', '{}')`);
		const insert = sqlite.prepare(`INSERT INTO media_items (id, library_id, group_id, stable_key, kind, title, sort_title,
			relative_path, playback_path, metadata_status, metadata, fingerprint, probe_fingerprint, duration_milliseconds, season_number, episode_number)
			VALUES (?, 'library', 'season', ?, 'episode', ?, ?, ?, ?, 'complete', '{}', 'original', 'indexed', 100000, 1, ?)`);
		for (const [episode, id] of ['target', 'peer', 'failed'].entries()) {
			insert.run(id, id, id, id, id, `/media/${id}.mkv`, episode + 1);
		}

		const detector = LocalMarkerDetector.prototype as unknown as { fingerprint(media: MarkerMedia): Promise<AudioWindow | undefined> };
		const words = Array.from({ length: 150 }, (_, i) => Math.imul(i + 1, 0x9e3779b9) >>> 0);
		const fingerprint = vi.spyOn(detector, 'fingerprint').mockImplementation(async item => item.id === 'failed' ? undefined : { offset: 0, words });
		const providers = new MarkerProviders(vi.fn<typeof fetch>());
		const service = new IntroCreditMarkerService(repository, async () => new Map([['library', ['/media']]]), ffmpeg, providers);
		try {
			const demand = [{ id: 'target', kind: 'intro' }] as const;
			await expect(service.request([...demand], 1_000)).resolves.toBe(false);
			expect(fingerprint.mock.calls.map(([media]) => media.id)).toEqual(['target', 'peer', 'failed']);
			expect(repository.snapshot(['target']).target?.intro).toEqual([]);
			expect(repository.snapshot(['target'], Date.now() + 60 * 60_000).target).toBeUndefined();

			await service.clear('target');
			fingerprint.mockResolvedValue({ offset: 0, words });
			await expect(service.request([...demand], 1_000)).resolves.toBe(true);
			expect(repository.inspect('target')).toMatchObject({ introSource: 'local-audio' });
		}
		finally {
			await service.close();
			fingerprint.mockRestore();
			database.close();
		}
	});

	it('identifies a marker from embedded chapters without needing to decode the file', async () => {
		const { database, repository } = databaseFixture();
		try {
			database.db.$client.prepare('UPDATE media_items SET technical_metadata = ? WHERE id = ?').run(JSON.stringify({
				chapters: [{ startSeconds: 5, finishSeconds: 20, title: 'Opening Credits' }],
			}), 'film');
			const [media] = repository.media(['film']);
			const detector = new LocalMarkerDetector(ffmpeg);
			await expect(detector.detect(media!, [], [], 'intro', new AbortController().signal)).resolves.toEqual({
				ranges: [{ start: 5, end: 20 }], source: 'local-chapter',
			});
		}
		finally {
			database.close();
		}
	});

	it('revalidates cached audio windows against their indexed files before comparing peers', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-marker-audio-'));
		const { database, repository } = databaseFixture();
		try {
			const clip = path.join(root, 'audio.mka');
			execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=20', '-c:a', 'flac', clip]);
			const fpcalc = path.join(root, 'fpcalc');
			const words = Array.from({ length: 120 }, (_, i) => Math.imul(i + 1, 0x9e3779b9) >>> 0);
			await writeFile(fpcalc, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => console.log(${JSON.stringify(JSON.stringify({ fingerprint: words }))}));
`, { mode: 0o700 });
			const [template] = repository.media(['film']);
			const [target, ...peers] = await Promise.all(['target', 'peer1', 'peer2'].map(async id => {
				const file = path.join(root, `${id}.mka`);
				await copyFile(clip, file);
				return { ...template!, id, playbackPath: file, durationSeconds: 20, probeFingerprint: mediaProbeFingerprint(await stat(file)) };
			}));
			const detector = new LocalMarkerDetector(ffmpeg, fpcalc);
			const signal = new AbortController().signal;
			await expect(detector.detect(target!, peers, [root], 'intro', signal)).resolves.toMatchObject({
				ranges: [{ start: expect.any(Number), end: expect.any(Number) }], source: 'local-audio',
			});
			await utimes(peers[1]!.playbackPath, 1_700_000_000, 1_700_000_000);
			await expect(detector.detect(target!, peers, [root], 'intro', signal)).resolves.toBeUndefined();
		}
		finally {
			database.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('detects credits under a separate scan root with a fractional millisecond modification time', async () => {
		const { database, repository } = databaseFixture();
		let root: string | undefined;
		try {
			root = await mkdtemp(path.join(tmpdir(), 'moirai-marker-decode-'));
			const file = path.join(root, 'film.mkv');
			execFileSync(ffmpeg, ['-v', 'error', '-f', 'rawvideo', '-pixel_format', 'gray', '-video_size', '96x54',
				'-framerate', '2', '-i', 'pipe:0', '-c:v', 'ffv1', file], { input: creditFrames() });
			await utimes(file, 1_700_000_000, 1_700_000_000.123456);
			const info = await stat(file);
			expect(Number.isInteger(info.mtimeMs)).toBe(false);
			const playbackRoot = path.join(root, 'engine-only');
			database.sqlite.prepare('UPDATE libraries SET source_config = ?')
				.run(JSON.stringify({ scanRoot: root, playbackRoot }));
			database.sqlite.prepare('UPDATE media_items SET playback_path = ?, probe_fingerprint = ?, duration_milliseconds = ?')
				.run(path.join(playbackRoot, 'film.mkv'), mediaProbeFingerprint(info), 30_000);
			const [media] = repository.media(['film']);
			const detector = new LocalMarkerDetector(ffmpeg);
			const signal = new AbortController().signal;
			await expect(detector.detect(media!, [], [playbackRoot], 'credits', signal)).resolves.toEqual({
				ranges: [{ start: 5, end: 20 }], source: 'local-visual',
			});
			await utimes(file, 1_700_000_000, 1_700_000_010);
			await expect(detector.detect(media!, [], [playbackRoot], 'credits', signal)).resolves.toBeUndefined();
		}
		finally {
			database.close();
			if (root) {
				await rm(root, { recursive: true, force: true });
			}
		}
	});

	it('detects markers in a mapped media server file and rejects a file changed after indexing', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-markers-mapped-'));
		const database = createDatabase(':memory:', path.resolve('drizzle'));
		const repository = new Repository(database.db);
		const service = new IntroCreditMarkerService(
			repository.introCreditMarkers,
			ids => repository.getLibrarySubtitleRoots(ids),
			ffmpeg,
			new MarkerProviders(vi.fn<typeof fetch>()),
		);
		try {
			const file = path.join(root, 'film.mkv');
			execFileSync(ffmpeg, ['-v', 'error', '-f', 'rawvideo', '-pixel_format', 'gray', '-video_size', '96x54',
				'-framerate', '2', '-i', 'pipe:0', '-c:v', 'ffv1', file], { input: creditFrames() });
			const server = await repository.mediaServers.createMediaServer(mediaServerCreateSchema.parse({
				provider: 'plex', name: 'Plex', baseUrl: 'https://media.example', accessToken: 'synthetic-token',
				pathReplacements: [{ remotePrefix: '/remote', localPrefix: root }],
			}), { serverKey: 'plex', serverName: 'Plex', libraries: [] });
			const library = await repository.createLibrary(libraryCreateSchema.parse({
				name: 'Movies', typeKey: 'movies', sourceType: 'plex',
				sourceConfig: { mediaServerId: server.id, remoteLibraryId: 'movies', remoteLibraryName: 'Movies' },
			}));
			const adapter = new MediaServerSourceAdapter('plex', repository.mediaServers, undefined, () => async () => Response.json({
				MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: 'film', title: 'Film',
					Media: [{ Part: [{ id: 1, file: '/remote/film.mkv', duration: 30_000 }] }],
				}] },
			}));
			const found = await adapter.discover(library, { signal: new AbortController().signal, probeCache: new Map(), onProgress: () => undefined });
			const run = await repository.beginScan(library.id, 'manual');
			await repository.reconcileScan(run, found.groups, found.items, found.issues, true, found.sourceIdentity);
			const id = found.items[0]!.id;
			await expect(service.request([{ id, kind: 'credits' }], 1_000)).resolves.toBe(true);
			expect(service.inspect(id)).toMatchObject({ credits: [{ start: 5, end: 20 }], creditsSource: 'local-visual' });

			await utimes(file, 1_700_000_000, 1_700_000_000);
			await service.clear(id);
			await expect(service.request([{ id, kind: 'credits' }], 1_000)).resolves.toBe(false);
			expect(service.inspect(id)).toMatchObject({ credits: [], creditsSource: null });
		}
		finally {
			await service.close();
			database.close();
			await rm(root, { recursive: true, force: true });
		}
	});
});

function creditFrames(captionsOnly = false) {
	const width = 96;
	const pixelCount = width * 54;
	const frames = Buffer.alloc(pixelCount * 60, 80);
	const textRows = captionsOnly ? [44, 45, 46, 48, 49, 50] : [12, 13, 14, 20, 21, 22, 28, 29, 30, 36, 37, 38];
	for (let index = 10; index < 40; index++) {
		const start = index * pixelCount;
		const length = 12 + index % 10 * 2;
		const left = Math.floor((width - length) / 2);
		frames.fill(0, start, start + pixelCount);
		for (const row of textRows) {
			const from = start + row * width + left;
			frames.fill(240, from, from + length);
		}
	}
	return frames;
}

it('honors provider-wide backoff across titles without making another upstream request', async () => {
	const { database, repository } = databaseFixture();
	try {
		const [media] = repository.media(['film']);
		const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
			status: 429, headers: { 'Retry-After': '120' },
		}));
		const providers = new MarkerProviders(request);
		const signal = new AbortController().signal;
		const first = await providers.lookup('theintrodb.org', media!, undefined, signal);
		expect(first.retryAt).toBeGreaterThan(Date.now() + 60_000);
		const another = { ...media!, itemIds: '[{"provider":"imdb","value":"tt0654321"}]' };
		expect(await providers.lookup('theintrodb.org', another, undefined, signal)).toEqual(first);
		expect(request).toHaveBeenCalledTimes(1);
	}
	finally {
		database.close();
	}
});

it('keeps a specific-media cooldown local to one title and credential across release durations', async () => {
	const { database, repository } = databaseFixture();
	try {
		const [media] = repository.media(['film']);
		const request = vi.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ code: 'specific_media_usage_limit_exceeded' }, {
				status: 429, headers: { 'x-usagelimit-specificmedia-reset': '120', 'x-usagelimit-reset': '3600' },
			}))
			.mockImplementation(async () => Response.json({ credits: [{ start_ms: 80000, end_ms: null }] }));
		const providers = new MarkerProviders(request);
		const signal = new AbortController().signal;
		const first = await providers.lookup('theintrodb.org', media!, undefined, signal);
		expect(first.retryAt).toBeGreaterThan(Date.now() + 60_000);
		expect(first.retryAt).toBeLessThan(Date.now() + 180_000);
		expect(await providers.lookup('theintrodb.org', { ...media!, durationSeconds: 110 }, undefined, signal)).toEqual(first);
		expect(request).toHaveBeenCalledTimes(1);

		const another = { ...media!, itemIds: '[{"provider":"imdb","value":"tt0654321"}]' };
		await expect(providers.lookup('theintrodb.org', another, undefined, signal))
			.resolves.toEqual({ markers: { credits: [{ start: 80, end: 100 }] } });
		await expect(providers.lookup('theintrodb.org', media!, 'new-key', signal))
			.resolves.toEqual({ markers: { credits: [{ start: 80, end: 100 }] } });
		expect(request).toHaveBeenCalledTimes(3);
	}
	finally {
		database.close();
	}
});
