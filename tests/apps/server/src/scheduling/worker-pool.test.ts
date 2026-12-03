import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { channelCreateSchema, libraryCreateSchema, MAX_TIMELINE_SEGMENTS, SECONDS_PER_SCHEDULING_DAY, XMLTV_EPG_DAYS } from '@moirai/shared';
import { createDatabase } from '@server/db/index.js';
import { readCommittedGuideAfterMaterializing } from '@server/guide/schedule-guide.js';
import { Repository } from '@server/repository/index.js';
import { BackgroundActivity } from '@server/operations/background-activity.js';
import { publicError } from '@server/routes/public-errors.js';
import { TimelineMaterializer } from '@server/scheduling/timeline-materializer.js';
import { TimelineMaterializationLimitError } from '@server/scheduling/engine.js';
import { TimelineIssueLimitError } from '@server/scheduling/timeline-issues.js';
import { SchedulingWorkerPool, schedulingWorkerError } from '@server/scheduling/worker-pool.js';

async function markerChannel(database: ReturnType<typeof createDatabase>, repository: Repository, libraryId: string, directory: string, number: string) {
	const channel = await repository.createChannel(channelCreateSchema.parse({
		name: `Film channel ${number}`, number, introCreditSkipping: { intro: 'skip' },
	}));
	const mediaId = randomUUID();
	const filename = `film-${number}.mp4`;
	database.sqlite.prepare(`INSERT INTO media_items (id, library_id, stable_key, kind, title, sort_title,
		relative_path, playback_path, metadata_status, metadata, fingerprint, duration_seconds, duration_milliseconds, probe_status)
		VALUES (?, ?, ?, 'movie', 'Film', 'Film', ?, ?, 'complete', '{}', 'film', 3600, 3600000, 'complete')`)
		.run(mediaId, libraryId, filename, filename, path.join(directory, filename));
	const program = await repository.createProgram({
		name: `Film ${number}`, config: { type: 'content', source: { type: 'item', itemId: mediaId }, strategy: { type: 'sequential' } },
	});
	const slot = randomUUID();
	const template = await repository.createScheduleTemplate({
		name: `Daily ${number}`, period: 'day', defaultFiller: null, slots: [{ id: slot, startSeconds: 0, programId: program.id, stateScope: 'persistent',
			filler: { mode: 'inherit' }, startEligibility: { type: 'require-fit' } }],
		boundaries: [{ id: randomUUID(), leftSlotId: slot, rightSlotId: slot, targetSeconds: SECONDS_PER_SCHEDULING_DAY,
			policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' }],
	});
	await repository.setChannelSchedule(channel.id, { defaultTemplateId: template.id, layers: [], defaultFiller: null });
	return { channel, mediaId };
}

it('keeps capacity reserved by declining speculative guide reads with one worker or an occupied spare', async () => {
	const directory = await mkdtemp(path.join(tmpdir(), 'moirai-snapshot-capacity-'));
	const database = createDatabase(path.join(directory, 'first-day.sqlite'), path.resolve('drizzle'));
	const repository = new Repository(database.db);
	const single = new SchedulingWorkerPool(1, 4, { db: database.db, repository });
	const dual = new SchedulingWorkerPool(2, 4, { db: database.db, repository });
	const request = { kind: 'guide', startDate: new Date().toISOString().slice(0, 10), days: 1,
		guideDays: XMLTV_EPG_DAYS, timeZone: 'UTC', publicUrl: 'http://localhost', snapshot: true } as const;
	try {
		expect(await single.warmGuide(request)).toBeUndefined();
		const running = dual.warmGuide(request);
		void running.catch(() => undefined);
		expect(await dual.warmGuide(request)).toBeUndefined();
		expect(await running).toMatchObject({ snapshotKey: expect.any(String) });
	}
	finally {
		await Promise.all([single.close(), dual.close()]);
		database.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 20_000);

it('repairs cold-tune coverage without waiting for optional marker work', async () => {
	const directory = await mkdtemp(path.join(tmpdir(), 'moirai-marker-cold-tune-'));
	const database = createDatabase(path.join(directory, 'timelines.sqlite'), path.resolve('drizzle'));
	const repository = new Repository(database.db);
	const pool = new SchedulingWorkerPool(2, 4, { db: database.db, repository });
	const requestMarkers = vi.fn(async () => false);
	const materializer = new TimelineMaterializer(repository, { publish: () => {} }, 'UTC', pool, undefined, 1, requestMarkers);
	try {
		const library = await repository.createLibrary(libraryCreateSchema.parse({
			name: 'Films', typeKey: 'movies', sourceType: 'on-disk', sourceConfig: { scanRoot: directory }, watcherEnabled: false,
		}));
		const { channel, mediaId } = await markerChannel(database, repository, library.id, directory, '1');
		const startDate = new Date().toISOString().slice(0, 10);
		const read = vi.fn(() => pool.playoutRead({
			kind: 'playout-documents', channelId: channel.id, timeZone: 'UTC', startDate, days: 1,
			fallback: { path: path.join(directory, 'fallback.mp4'), durationMilliseconds: 60_000, hasAudio: false },
		}, true));

		const publication = await readCommittedGuideAfterMaterializing(read, () => materializer.waitForChannel(channel.id));
		expect(read).toHaveBeenCalledTimes(2);
		expect(requestMarkers).toHaveBeenCalledWith([{ id: mediaId, kind: 'intro' }], 0, expect.any(AbortSignal));
		expect('files' in publication && [...publication.files.values()].flatMap(file => JSON.parse(file).items))
			.toContainEqual(expect.objectContaining({ source: expect.objectContaining({ path: path.join(directory, 'film-1.mp4') }) }));
	}
	finally {
		await materializer.close();
		await pool.close();
		database.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 20_000);

describe('scheduling worker error transport', () => {
	it('restores diagnostic count limits for actionable public errors', () => {
		const error = schedulingWorkerError({
			name: 'TimelineIssueLimitError',
			message: 'serialized worker message',
			statusCode: 422,
		});

		expect(error).toBeInstanceOf(TimelineIssueLimitError);
		expect(publicError(error, 'diagnostics-request')).toMatchObject({
			statusCode: 422,
			body: { code: 'request_failed', requestId: 'diagnostics-request' },
			expected: true,
		});
	});

	it('restores materialization limit errors for public 422 mapping', () => {
		const error = schedulingWorkerError({
			name: 'TimelineMaterializationLimitError',
			message: 'serialized worker message',
			statusCode: 422,
			limit: MAX_TIMELINE_SEGMENTS,
		});

		expect(error).toBeInstanceOf(TimelineMaterializationLimitError);
		expect(error).toMatchObject({ limit: MAX_TIMELINE_SEGMENTS, statusCode: 422 });
		expect(publicError(error, 'worker-request')).toMatchObject({
			statusCode: 422,
			body: { code: 'request_failed', requestId: 'worker-request' },
			expected: true,
		});
	});
});

it('uses markers resolved during the bounded wait in the committed worker schedule', async () => {
	const directory = await mkdtemp(path.join(tmpdir(), 'moirai-marker-worker-'));
	const database = createDatabase(path.join(directory, 'timelines.sqlite'), path.resolve('drizzle'));
	const repository = new Repository(database.db);
	const pool = new SchedulingWorkerPool(2, 4, { db: database.db, repository });
	const activity = new BackgroundActivity({ publish: () => {} });
	const observe = vi.fn(activity.observeSchedule.bind(activity));
	try {
		const library = await repository.createLibrary(libraryCreateSchema.parse({
			name: 'Films', typeKey: 'movies', sourceType: 'on-disk', sourceConfig: { scanRoot: directory }, watcherEnabled: false,
		}));
		const { channel, mediaId } = await markerChannel(database, repository, library.id, directory, '1');

		const materializer = new TimelineMaterializer(repository, { publish: () => {} }, 'UTC', pool, undefined, 1, async (demand, waitMs) => {
			expect(demand).toEqual([{ id: mediaId, kind: 'intro' }]);
			expect(waitMs).toBeGreaterThan(0);
			expect(activity.snapshot().schedules).toEqual([expect.objectContaining({ channelId: channel.id, phase: 'generating' })]);
			expect(activity.snapshot().recent).toEqual([]);
			const [media] = repository.introCreditMarkers.media([mediaId]);
			repository.introCreditMarkers.store(media!, 'intro', 'introdb.app', [{ start: 0, end: 25 }]);
			return true;
		}, observe);
		try {
			await materializer.runNow(true);
			expect(observe.mock.calls.map(([update]) => update.phase)).toEqual(['waiting', 'checking', 'generating', 'complete', 'ended']);
			expect(activity.snapshot().recent).toEqual([expect.objectContaining({ kind: 'schedule', channelId: channel.id, outcome: 'complete' })]);
			const rows = await repository.listMaterializedTimelineSegments('2020-01-01T00:00:00Z', '2035-01-01T00:00:00Z', channel.id);
			const primary = rows.filter(row => row.segment.role === 'primary');
			expect(primary.length).toBeGreaterThan(0);
			expect(primary.map(row => row.segment.sourceStartSeconds)).toEqual(primary.map(() => 25));

			await repository.updateChannel(channel.id, { introCreditSkipping: { intro: 'play' } });
			await materializer.runNow(true);
			const pending = await repository.getTimelineMaterialization(channel.id);
			expect(pending?.health).toBe('pending');
			expect(Date.parse(pending!.applyAfter!)).toBeGreaterThan(Date.now());
			expect(activity.snapshot().recent).toHaveLength(1);
			expect(await repository.listMaterializedTimelineSegments('2020-01-01T00:00:00Z', '2035-01-01T00:00:00Z', channel.id)).toEqual(rows);

			const appliedAt = Math.ceil(Date.now() / 1_000) * 1_000;
			const active = primary.find(({ segment }) => Date.parse(segment.start) <= appliedAt && Date.parse(segment.finish) > appliedAt);
			await materializer.applyNow(channel.id);
			const updated = await repository.listMaterializedTimelineSegments('2020-01-01T00:00:00Z', '2035-01-01T00:00:00Z', channel.id);
			const futureStart = active ? Date.parse(active.segment.finish) : appliedAt + 1_000;
			const future = updated.filter(({ segment }) => segment.role === 'primary' && Date.parse(segment.start) >= futureStart);
			expect(future.length).toBeGreaterThan(0);
			expect(future.every(({ segment }) => segment.sourceStartSeconds === 0)).toBe(true);
			if (active) {
				expect(updated).toContainEqual(active);
			}
		}
		finally {
			await materializer.close();
		}
	}
	finally {
		await pool.close();
		activity.close();
		database.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 20_000);

it('releases a later channel’s marker wait when a failed write ends the worker pass', async () => {
	const directory = await mkdtemp(path.join(tmpdir(), 'moirai-marker-worker-abort-'));
	const database = createDatabase(path.join(directory, 'timelines.sqlite'), path.resolve('drizzle'));
	const repository = new Repository(database.db);
	const pool = new SchedulingWorkerPool(2, 4, { db: database.db, repository });
	let startSecond!: () => void;
	const second = new Promise<void>(resolve => {
		startSecond = resolve;
	});
	try {
		const library = await repository.createLibrary(libraryCreateSchema.parse({
			name: 'Films', typeKey: 'movies', sourceType: 'on-disk', sourceConfig: { scanRoot: directory }, watcherEnabled: false,
		}));
		const first = await markerChannel(database, repository, library.id, directory, '1');
		const next = await markerChannel(database, repository, library.id, directory, '2');

		const writes = vi.fn(async () => {
			await second;
			throw new Error('Schedule writer unavailable');
		});
		let lookups = 0;
		let waiting: AbortSignal | undefined;
		const pass = pool.materialize('UTC', writes, () => {}, 1, [], async (_demand, _waitMs, signal) => {
			if (++lookups === 1) {
				return false;
			}
			waiting = signal;
			return new Promise(resolve => {
				signal!.addEventListener('abort', () => resolve(false), { once: true });
				startSecond();
			});
		});
		await expect(pass).rejects.toThrow('Schedule writer unavailable');
		expect(waiting?.aborted).toBe(true);
		expect(writes).toHaveBeenCalledTimes(2);

		const commits = new Set<string>();
		await pool.materialize('UTC', async command => {
			if (command.kind === 'commit') {
				commits.add(command.input.channelId);
			}
		}, () => {}, 1);
		expect(commits).toEqual(new Set([first.channel.id, next.channel.id]));
	}
	finally {
		startSecond();
		await pool.close();
		database.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 20_000);
