import { Temporal } from '@js-temporal/polyfill';
import { BackgroundActivity } from '@server/operations/background-activity.js';
import type { MarkerRequests, ScheduleMarkers } from '@server/scheduling/marker-spans.js';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	SECONDS_PER_SCHEDULING_DAY,
	XMLTV_EPG_DAYS,
	TOP_BILLED_ACTOR_COUNT,
	playbackSettingsSchema,
	type ChannelSchedule,
	type ScheduleTemplate,
	type SchedulingCatalog,
	type SchedulingProgram,
	type SelectionStateRecord,
	type TimelineIssue,
} from '@moirai/shared';
import type {
	MaterializedSegmentRecord,
	Repository,
	TimelineCommit,
	TimelineMaterializationRecord,
} from '@server/repository/index.js';
import { indexSchedulingCatalog } from '@server/scheduling/catalog.js';
import { generateTimelineDetailed } from '@server/scheduling/engine.js';
import { SchedulingWorkerPool } from '@server/scheduling/worker-pool.js';
import { MATERIALIZATION_RECOVERY_MS, MATERIALIZATION_RETRY_MS } from '@server/scheduling/materialization-deadlines.js';
import { timelineIssuesInRange } from '@server/scheduling/timeline-issues.js';
import {
	mergeTimelineIssues,
	TimelineMaterializer,
} from '@server/scheduling/timeline-materializer.js';

function fixture() {
	const channelId = randomUUID();
	const programId = randomUUID();
	const templateId = randomUUID();
	const slotId = randomUUID();
	const libraryId = randomUUID();
	const schedule: ChannelSchedule = {
		channelId,
		defaultTemplateId: templateId,
		layers: [],
		defaultFiller: null,
		createdAt: '2026-08-01T00:00:00Z',
		updatedAt: '2026-08-01T00:00:00Z',
	};
	const template: ScheduleTemplate = {
		id: templateId,
		name: 'Daily',
		period: 'day',
		defaultFiller: null,
		slots: [
			{
				id: slotId,
				startSeconds: 0,
				programId,
				stateScope: 'persistent',
				startEligibility: { type: 'require-fit' },
				filler: { mode: 'inherit' },
			},
		],
		boundaries: [
			{
				id: randomUUID(),
				leftSlotId: slotId,
				rightSlotId: slotId,
				targetSeconds: SECONDS_PER_SCHEDULING_DAY,
				policy: 'hard',
				maxDriftSeconds: 0,
				fallback: 'reject-start',
				earlyStartMaxDriftSeconds: 0,
			},
		],
		createdAt: '2026-08-01T00:00:00Z',
		updatedAt: '2026-08-01T00:00:00Z',
	};
	const program: SchedulingProgram = {
		id: programId,
		name: 'Five films',
		config: {
			type: 'content',
			source: { type: 'library-query', libraryId, kinds: ['movie'], genres: [] },
			strategy: { type: 'sequential' },
		},
		createdAt: '2026-08-01T00:00:00Z',
		updatedAt: '2026-08-01T00:00:00Z',
	};
	const catalog: SchedulingCatalog = indexSchedulingCatalog({
		media: Array.from({ length: 5 }, (_, index) => ({
			id: randomUUID(),
			libraryId,
			groupId: null,
			kind: 'movie',
			title: `Film ${index + 1}`,
			sortTitle: `film ${index + 1}`,
			playbackPath: `/media/${index + 1}.mkv`,
			durationSeconds: 3600,
			seasonNumber: null,
			episodeNumber: null,
			genres: [],
			genreNames: [],
			plot: null,
			year: 2026,
			artworkUrl: null,
			availability: 'available' as const,
		})),
		groupParents: {},
		groupTitles: {},
		libraryNames: { [libraryId]: 'Movies' },
		libraryAvailability: { [libraryId]: 'available' },
		libraryEnabled: { [libraryId]: true },
	});
	const programs = [program];
	let materialization: TimelineMaterializationRecord | null = null;
	let segments: MaterializedSegmentRecord[] = [];
	let state: SelectionStateRecord[] = [];
	const repository = {
		listChannelSchedules: vi.fn(async () => [schedule]),
		listChannelIntroCreditSkipping: vi.fn(async () => new Map()),
		listScheduleTemplates: vi.fn(async () => [template]),
		listPrograms: vi.fn(async () => programs),
		getPlaybackSettings: vi.fn(async () => playbackSettingsSchema.parse({})),
		viewingPreferenceScores: vi.fn(() => ({ itemScores: {}, showScores: {} })),
		getSchedulingCatalog: vi.fn(async () => catalog),
		withSchedulingCursorAliases: vi.fn<Repository['withSchedulingCursorAliases']>(async catalog => catalog),
		getTimelineMaterialization: vi.fn(async () => materialization),
		listMaterializedTimelineSegments: vi.fn(
			async (start: string, finish: string, requestedChannel?: string) =>
				segments.filter(
					(entry) =>
						(!requestedChannel || entry.segment.channelId === requestedChannel)
						&& Date.parse(entry.segment.finish) > Date.parse(start)
						&& Date.parse(entry.segment.start) < Date.parse(finish),
				),
		),
		listOccupiedMediaIntervals: vi.fn(
			async (start: string, finish: string) =>
				segments
					.filter((entry) =>
						Boolean(entry.segment.mediaItemId)
						&& Date.parse(entry.segment.finish) > Date.parse(start)
						&& Date.parse(entry.segment.start) < Date.parse(finish))
					.map((entry) => ({
						channelId: entry.segment.channelId,
						mediaItemId: entry.segment.mediaItemId!,
						start: entry.segment.start,
						finish: entry.segment.finish,
					})),
		),
		getSelectionState: vi.fn(async () => state),
		markTimelinePending: vi.fn((channelIds: string[], applyAfter: string, pendingSince: string) => {
			if (materialization && channelIds.includes(materialization.channelId)) {
				materialization = {
					...materialization,
					health: 'pending',
					applyAfter,
					pendingSince,
					lastError: null,
				};
			}
		}),
		resetChannelScheduleState: vi.fn(() => {
			segments = [];
			state = [];
			materialization = null;
			schedule.generationSeed = randomUUID();
		}),
		markTimelineFailed: vi.fn(),
		commitMaterializedTimeline: vi.fn((commit: TimelineCommit) => {
			segments = [
				...segments.filter(
					(entry) =>
						entry.segment.channelId !== commit.channelId
						|| (Date.parse(entry.segment.finish) <= Date.parse(commit.replaceFrom)
							&& Date.parse(entry.segment.finish) > Date.parse(commit.windowStart)),
				),
				...commit.segments,
			];
			state = structuredClone(commit.finalState);
			materialization = {
				channelId: commit.channelId,
				health: 'ready',
				windowStart: commit.windowStart,
				windowEnd: commit.windowEnd,
				continuationAt: commit.continuationAt,
				inputFingerprint: commit.inputFingerprint,
				baseState: structuredClone(commit.baseState),
				issues: commit.issues,
				...(commit.guideOccurrences && { guideOccurrences: structuredClone(commit.guideOccurrences) }),
				committedAt: commit.committedAt,
				pendingSince: null,
				applyAfter: null,
				lastError: null,
			};
		}),
	} as unknown as Repository;
	return {
		template,
		programs,
		schedule,
		channelId,
		libraryId,
		catalog,
		repository,
		events: { publish: vi.fn() },
		segments: () => segments,
		materialization: () => materialization,
		truncateCommittedTail: (at: string) => {
			segments = segments.filter((entry) => entry.segment.finish <= at);
			materialization!.continuationAt = at;
		},
		setSourceAvailable: (available: boolean) => {
			catalog.libraryAvailability[libraryId] = available ? 'available' : 'unavailable';
			for (const media of catalog.media) {
				media.availability = available ? 'available' : 'unconfirmed';
			}
		},
		setLibraryEnabled: (enabled: boolean) => {
			catalog.libraryEnabled![libraryId] = enabled;
			catalog.libraryAvailability[libraryId] = enabled ? 'available' : 'unavailable';
		},
		failCommittedTimeline: () => {
			if (materialization) {
				materialization.health = 'failed';
				materialization.lastError = 'Scheduled media requires technical inspection before playback';
			}
		},
		changeStrategy: () => {
			program.config = {
				type: 'content',
				source: program.config.type === 'content' ? program.config.source : {
					type: 'library-query',
					libraryId,
					kinds: ['movie'],
					genres: [],
				},
				strategy: { type: 'random', seed: 'changed' },
			};
			program.updatedAt = '2026-08-22T12:15:00Z';
		},
		removeFirstMedia: () => catalog.media.shift()!.id,
		clearFirstDuration: () => {
			catalog.media[0]!.durationSeconds = null;
		},
		restoreFirstDuration: () => {
			catalog.media[0]!.durationSeconds = 3600;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

it('keeps a channel active until its in-process commit settles and records a failed write', async () => {
	const test = fixture();
	const activity = new BackgroundActivity(test.events);
	const materializer = new TimelineMaterializer(
		test.repository,
		test.events,
		'UTC',
		undefined,
		undefined,
		1,
		undefined,
		update => activity.observeSchedule(update),
	);
	const commit = vi.mocked(test.repository.commitMaterializedTimeline);
	let finish!: () => void;
	const blocked = new Promise<void>(resolve => {
		finish = resolve;
	});
	commit.mockImplementationOnce(async () => {
		await blocked;
		throw new Error('Commit failed');
	});
	const pass = materializer.runNow(true);
	try {
		await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
		expect(activity.snapshot()).toMatchObject({
			schedules: [expect.objectContaining({ channelId: test.channelId, phase: 'generating' })], recent: [],
		});
		finish();
		await pass;
		expect(activity.snapshot()).toMatchObject({
			schedules: [],
			recent: [expect.objectContaining({ kind: 'schedule', channelId: test.channelId, outcome: 'failed' })],
		});
	}
	finally {
		finish();
		await materializer.close();
		activity.close();
	}
});

it('ignores a later channel preparation after the containing schedule pass fails', async () => {
	const test = fixture();
	const activity = new BackgroundActivity(test.events);
	const second = { ...test.schedule, channelId: randomUUID() };
	vi.mocked(test.repository.listChannelSchedules).mockResolvedValue([test.schedule, second]);
	let release!: (state: SelectionStateRecord[]) => void;
	const blocked = new Promise<SelectionStateRecord[]>(resolve => {
		release = resolve;
	});
	vi.mocked(test.repository.getSelectionState).mockResolvedValueOnce([]).mockImplementationOnce(() => blocked);
	const materializer = new TimelineMaterializer(
		test.repository,
		test.events,
		'UTC',
		undefined,
		async () => {
			throw new Error('Schedule writer unavailable');
		},
		1,
		undefined,
		update => activity.observeSchedule(update),
	);
	try {
		await expect(materializer.runNow(true)).rejects.toThrow('Schedule writer unavailable');
		expect(activity.snapshot().schedules).toEqual([]);
		release([]);
		await vi.waitFor(() => expect(test.repository.withSchedulingCursorAliases).toHaveBeenCalledTimes(2));
		expect(activity.snapshot().schedules).toEqual([]);
	}
	finally {
		release([]);
		await materializer.close();
		activity.close();
	}
});

it('shares one marker snapshot across channels and rereads only requested media after resolution', async () => {
	const test = fixture();
	const [firstItem, secondItem] = test.catalog.media;
	const program = test.programs[0]!;
	program.config = { type: 'content', source: { type: 'item', itemId: firstItem!.id }, strategy: { type: 'sequential' } };
	const secondProgram: SchedulingProgram = { ...program, id: randomUUID(),
		config: { type: 'content', source: { type: 'item', itemId: secondItem!.id }, strategy: { type: 'sequential' } } };
	test.programs.push(secondProgram);
	test.schedule.introCreditSkipping = { intro: 'skip' };
	const second = { ...test.schedule, channelId: randomUUID(), defaultTemplateId: null, defaultProgramId: secondProgram.id };
	vi.mocked(test.repository.listChannelSchedules).mockResolvedValue([test.schedule, second]);

	const stored: ScheduleMarkers = {};
	const snapshot = vi.fn((ids: string[]): ScheduleMarkers => Object.fromEntries(ids.filter(id => stored[id]).map(id => [id, stored[id]!])));
	Object.assign(test.repository, { introCreditMarkers: { snapshot } });
	const request: MarkerRequests = async demand => {
		for (const { id } of demand) {
			stored[id] = { intro: [{ start: 0, end: 25 }] };
		}
		return true;
	};
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC', undefined, undefined, 1, request);
	try {
		await materializer.runNow(true);
		expect(snapshot).toHaveBeenCalledTimes(3);
		expect(snapshot.mock.calls[0]?.[0]).toEqual(test.catalog.media.map(item => item.id));
		expect(snapshot.mock.calls.slice(1)).toEqual(expect.arrayContaining([[[firstItem!.id]], [[secondItem!.id]]]));
		const primary = test.segments().filter(row => row.segment.role === 'primary').map(row => row.segment);
		expect(new Set(primary.map(segment => segment.mediaItemId))).toEqual(new Set([firstItem!.id, secondItem!.id]));
		expect(primary.every(segment => segment.sourceStartSeconds === 25)).toBe(true);
	}
	finally {
		await materializer.close();
	}
});

function scheduledFixture(at: string, zone = 'UTC') {
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
	vi.setSystemTime(new Date(at));
	const test = fixture();
	test.repository.materializationDeadlines = vi.fn(() => {
		const checkpoint = test.materialization();
		return [{
			channelId: test.channelId,
			health: checkpoint?.health ?? null,
			windowEnd: checkpoint?.windowEnd ?? null,
			continuationAt: checkpoint?.continuationAt ?? null,
			applyAfter: checkpoint?.applyAfter ?? null,
			cutover: 0,
		}];
	});
	test.repository.materializationInputRevision = vi.fn(() => test.programs.map(program => program.updatedAt).join());
	test.repository.invalidateSchedulingCatalog = vi.fn();
	const materializer = new TimelineMaterializer(test.repository, test.events, zone);
	return { ...test, materializer };
}

it('uses only lightweight recovery reads on a healthy lineup and repairs a missed edit', async () => {
	const test = scheduledFixture('2026-08-22T12:00:00Z');
	test.materializer.start();
	try {
		await vi.waitFor(() => expect(test.repository.materializationDeadlines).toHaveBeenCalledOnce());
		test.materializer.handleEvent({
			type: 'embeddings.changed', data: { pending: 1, failed: 0, status: 'model-missing' },
			eventId: randomUUID(), protocolVersion: 1, occurredAt: new Date().toISOString(),
		});
		await vi.advanceTimersByTimeAsync(MATERIALIZATION_RECOVERY_MS);
		expect(test.repository.materializationDeadlines).toHaveBeenCalledTimes(2);
		expect(test.repository.getSchedulingCatalog).toHaveBeenCalledOnce();
		expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledOnce();

		test.changeStrategy();
		await vi.advanceTimersByTimeAsync(MATERIALIZATION_RECOVERY_MS);
		await vi.waitFor(() => expect(test.materialization()?.health).toBe('pending'));
		expect(test.repository.invalidateSchedulingCatalog).toHaveBeenCalledOnce();
		expect(test.repository.getSchedulingCatalog).toHaveBeenCalledTimes(2);
	}
	finally {
		await test.materializer.close();
	}
});

it('stages a programming event promptly and wakes at local midnight after a DST transition', async () => {
	const test = scheduledFixture('2026-11-02T07:50:00Z', 'America/Los_Angeles');
	test.materializer.start();
	try {
		await vi.waitFor(() => expect(test.repository.materializationDeadlines).toHaveBeenCalledOnce());
		test.changeStrategy();
		test.materializer.handleEvent({
			type: 'scheduling.changed', data: { entity: 'program', change: 'updated', id: test.programs[0]!.id },
			eventId: randomUUID(), protocolVersion: 1, occurredAt: new Date().toISOString(),
		});
		await vi.waitFor(() => expect(test.materialization()?.health).toBe('pending'));
		const midnight = Date.parse('2026-11-02T08:00:00Z');
		expect(Date.parse(test.materialization()?.applyAfter ?? '')).toBe(midnight);
		await vi.advanceTimersByTimeAsync(midnight - Date.now() - 1);
		expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() => expect(test.materialization()?.health).toBe('ready'));
		expect(Date.parse(test.materialization()?.windowStart ?? '')).toBe(midnight);
	}
	finally {
		await test.materializer.close();
	}
});

it('honors a persisted afternoon application deadline after startup', async () => {
	const test = scheduledFixture('2026-08-22T12:00:00Z');
	await test.materializer.runNow();
	const due = Date.now() + 5 * 60_000;
	test.repository.markTimelinePending([test.channelId], new Date(due).toISOString(), new Date().toISOString());
	test.materializer.start();
	try {
		await vi.waitFor(() => expect(test.repository.materializationDeadlines).toHaveBeenCalledOnce());
		await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
		expect(test.materialization()?.health).toBe('pending');
		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() => expect(test.materialization()?.health).toBe('ready'));
	}
	finally {
		await test.materializer.close();
	}
});

it('backs off failed channel attempts and stops retrying after the checkpoint is healthy', async () => {
	const test = scheduledFixture('2026-08-22T12:00:00Z');
	const commit = vi.mocked(test.repository.commitMaterializedTimeline);
	for (let attempt = 0; attempt < 2; attempt++) {
		commit.mockImplementationOnce(() => {
			throw new Error('Temporary write failure');
		});
	}
	test.materializer.start();
	try {
		await vi.waitFor(() => expect(test.repository.materializationDeadlines).toHaveBeenCalledOnce());
		expect(commit).toHaveBeenCalledOnce();
		await expect(test.materializer.repairCoverage([test.channelId])).resolves.toBe(false);
		await expect(test.materializer.waitForChannel(test.channelId)).resolves.toBe(false);
		expect(commit).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(MATERIALIZATION_RETRY_MS);
		await vi.waitFor(() => expect(test.repository.materializationDeadlines).toHaveBeenCalledTimes(2));
		expect(commit).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(MATERIALIZATION_RETRY_MS);
		await expect(test.materializer.repairCoverage([test.channelId])).resolves.toBe(false);
		expect(commit).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(MATERIALIZATION_RETRY_MS);
		await vi.waitFor(() => expect(test.materialization()?.health).toBe('ready'));
		await vi.advanceTimersByTimeAsync(3 * MATERIALIZATION_RETRY_MS);
		expect(commit).toHaveBeenCalledTimes(3);
	}
	finally {
		await test.materializer.close();
	}
});

it('repairs missing coverage on request immediately after a successful pass', async () => {
	const test = scheduledFixture('2026-08-22T12:00:00Z');
	await test.materializer.runNow();
	test.truncateCommittedTail('2026-08-22T13:00:00Z');
	await expect(test.materializer.repairCoverage([test.channelId])).resolves.toBe(true);
	expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledTimes(2);
	expect(Date.parse(test.materialization()!.continuationAt)).toBeGreaterThan(Date.parse('2026-08-22T13:00:00Z'));
});

it('follows an automatic pass with a repair once excluded live coverage is eligible', async () => {
	const test = scheduledFixture('2026-08-22T12:00:00Z');
	const automatic = test.materializer.runNow(true, new Set([test.channelId]));
	await Promise.all([automatic, test.materializer.waitForChannel(test.channelId)]);
	expect(test.repository.getSchedulingCatalog).toHaveBeenCalledOnce();
	expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledOnce();
});

describe('durable timeline materializer', () => {
	it('retains displacement beyond the original window through a restart and roll', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const long = test.programs[0]!;
		long.config = { type: 'content', source: { type: 'item', itemId: test.catalog.media[0]!.id }, strategy: { type: 'sequential' } };
		test.catalog.media[0]!.durationSeconds = 29 * 3600;
		const short: SchedulingProgram = {
			...long, id: randomUUID(),
			config: { type: 'content', source: { type: 'item', itemId: test.catalog.media[1]!.id }, strategy: { type: 'sequential' } },
		};
		test.programs.push(short);
		const longSlot = test.template.slots[0]!;
		longSlot.startSeconds = 3600;
		longSlot.startEligibility = { type: 'allow-overrun' };
		const shortSlot = { ...longSlot, id: randomUUID(), startSeconds: 0, programId: short.id };
		test.template.slots = [shortSlot, longSlot];
		const boundary = test.template.boundaries[0]!;
		test.template.boundaries = [
			{ ...boundary, id: randomUUID(), leftSlotId: shortSlot.id, rightSlotId: longSlot.id, targetSeconds: 3600 },
			{ ...boundary, rightSlotId: shortSlot.id, policy: 'finish-left', maxDriftSeconds: null },
		];
		await new TimelineMaterializer(test.repository, test.events, 'UTC').runNow();
		const first = structuredClone(test.materialization()!);
		const deferred = timelineIssuesInRange(first.issues, first.windowEnd, first.continuationAt);
		expect(deferred.some((issue) => issue.code === 'slot-displaced')).toBe(true);

		vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));
		await new TimelineMaterializer(test.repository, test.events, 'UTC').runNow();
		const rolled = test.materialization()!;
		expect(timelineIssuesInRange(rolled.issues, first.windowEnd, first.continuationAt)).toEqual(deferred);
		const whole = generateTimelineDetailed({
			channelId: test.channelId, startDate: '2026-08-22', days: XMLTV_EPG_DAYS + 2, timeZone: 'UTC',
			schedule: test.schedule, template: test.template, programs: test.programs, catalog: test.catalog, state: [],
		});
		expect(timelineIssuesInRange(rolled.issues, rolled.windowStart, rolled.continuationAt))
			.toEqual(timelineIssuesInRange(whole.issues, rolled.windowStart, rolled.continuationAt));
	});

	it('repairs an older commit with a short continuation instead of trusting its advertised window', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		await new TimelineMaterializer(test.repository, test.events, 'UTC').runNow();
		const original = test.segments().map((entry) => entry.segment);
		test.truncateCommittedTail(original.at(-1)!.start);
		await new TimelineMaterializer(test.repository, test.events, 'UTC').runNow();
		expect(test.segments().map((entry) => entry.segment)).toEqual(original);
		expect(test.materialization()?.continuationAt).toBe(test.materialization()?.windowEnd);
	});

	it('commits full early-midnight windows and resumes an incoming occurrence across daily rolls', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const outgoing = test.programs[0]!;
		outgoing.config = { type: 'content', source: { type: 'item', itemId: test.catalog.media[0]!.id }, strategy: { type: 'sequential' } };
		test.catalog.media[0]!.durationSeconds = 22 * 3600;
		const incoming: SchedulingProgram = {
			...outgoing, id: randomUUID(),
			config: {
				type: 'content',
				source: { type: 'collection', libraryId: test.libraryId, itemIds: test.catalog.media.slice(1, 3).map((item) => item.id), sort: { type: 'date-added', direction: 'asc' } },
				strategy: { type: 'sequential' },
			},
		};
		test.programs.push(incoming);
		const outgoingSlot = test.template.slots[0]!;
		outgoingSlot.startSeconds = 3600;
		outgoingSlot.startEligibility = { type: 'allow-overrun' };
		const incomingSlot = { ...outgoingSlot, id: randomUUID(), startSeconds: 0, programId: incoming.id, stateScope: 'occurrence' as const };
		test.template.slots = [incomingSlot, outgoingSlot];
		const boundary = test.template.boundaries[0]!;
		test.template.boundaries = [
			{ ...boundary, id: randomUUID(), leftSlotId: incomingSlot.id, rightSlotId: outgoingSlot.id, targetSeconds: 3600 },
			{ ...boundary, rightSlotId: incomingSlot.id, policy: 'finish-left', fallback: 'favor-right', earlyStartMaxDriftSeconds: 3600 },
		];
		const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
		await materializer.runNow();
		expect(test.repository.markTimelineFailed).not.toHaveBeenCalled();
		expect(test.materialization()?.continuationAt).toBe(test.materialization()?.windowEnd);
		expect(test.segments().at(-1)?.segment.finish).toBe(test.materialization()?.windowEnd);

		// A restart and two rolls must preserve an occurrence that started early the preceding day.
		for (const day of [23, 24]) {
			vi.setSystemTime(new Date(`2026-08-${day}T12:00:00Z`));
			await new TimelineMaterializer(test.repository, test.events, 'UTC').runNow();
		}
		const uninterrupted = generateTimelineDetailed({
			channelId: test.channelId, startDate: '2026-08-22', days: XMLTV_EPG_DAYS + 3, timeZone: 'UTC',
			schedule: test.schedule, template: test.template, programs: test.programs, catalog: test.catalog, state: [],
		});
		const retained = uninterrupted.segments.filter((segment) => segment.finish > test.materialization()!.windowStart);
		expect(test.segments().map((entry) => entry.segment)).toEqual(retained);
		expect(test.materialization()?.continuationAt).toBe(uninterrupted.continuationAt);
	});

	it('restores an early favor-right handoff from committed segments after restart', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const outgoing = test.programs[0]!;
		outgoing.config = { type: 'content', source: { type: 'item', itemId: test.catalog.media[0]!.id }, strategy: { type: 'sequential' } };
		test.catalog.media[0]!.durationSeconds = 23 * 3600;
		test.catalog.media[1]!.durationSeconds = 40 * 60;
		test.catalog.media[2]!.durationSeconds = 2 * 3600;
		const incoming: SchedulingProgram = {
			...outgoing, id: randomUUID(), config: {
				type: 'content', strategy: { type: 'sequential' },
				source: { type: 'collection', libraryId: test.libraryId, itemIds: test.catalog.media.slice(1, 3).map((item) => item.id), sort: { type: 'date-added', direction: 'asc' } },
			},
		};
		test.programs.push(incoming);
		const outgoingSlot = test.template.slots[0]!;
		outgoingSlot.startSeconds = 3600;
		const incomingSlot = { ...outgoingSlot, id: randomUUID(), startSeconds: 0, programId: incoming.id, stateScope: 'occurrence' as const };
		test.template.slots = [incomingSlot, outgoingSlot];
		const boundary = test.template.boundaries[0]!;
		test.template.boundaries = [
			{ ...boundary, id: randomUUID(), leftSlotId: incomingSlot.id, rightSlotId: outgoingSlot.id, targetSeconds: 3600, policy: 'favor-right', maxDriftSeconds: 40 * 60 },
			{ ...boundary, rightSlotId: incomingSlot.id, policy: 'finish-left', fallback: 'favor-right', earlyStartMaxDriftSeconds: 40 * 60 },
		];
		await new TimelineMaterializer(test.repository, test.events, 'UTC').runNow();
		const uninterrupted = structuredClone(test.segments());
		test.truncateCommittedTail('2026-08-23T00:20:00Z');
		expect(test.segments().at(-1)?.continuation).toMatchObject({ date: '2026-08-23', phase: 'primary', hadPrimary: true });
		await new TimelineMaterializer(test.repository, test.events, 'UTC').runNow();
		expect(test.repository.markTimelineFailed).not.toHaveBeenCalled();
		expect(test.segments().map((entry) => entry.segment)).toEqual(uninterrupted.map((entry) => entry.segment));
		expect(test.segments().find((entry) => entry.segment.start === '2026-08-23T00:20:00Z')?.segment.programId).toBe(outgoing.id);
	});

	it('merges retained and regenerated issue occurrences inside the committed window', () => {
		const issue = (occurrences: NonNullable<TimelineIssue['occurrences']>): TimelineIssue => ({
			code: 'boundary-start-rejected',
			message: 'An outgoing item could not finish in time.',
			templateId: 'template',
			scheduleLayerId: 'layer',
			slotId: 'slot',
			programId: 'program',
			mediaItemId: null,
			occurrences,
			occurrenceCount: occurrences.length,
		});
		const merged = mergeTimelineIssues(
			[issue([
				{
					start: '2026-08-22T08:00:00Z',
					finish: '2026-08-22T08:05:00Z',
					boundaryOrigin: 'layer-entry',
				},
				{
					start: '2026-08-22T10:00:00Z',
					finish: '2026-08-22T10:05:00Z',
					boundaryOrigin: 'layer-entry',
				},
			])],
			[issue([
				{
					start: '2026-08-22T10:00:00Z',
					finish: '2026-08-22T10:05:00Z',
					boundaryOrigin: 'layer-entry',
				},
				{
					start: '2026-08-22T12:00:00Z',
					finish: '2026-08-22T12:05:00Z',
					boundaryOrigin: 'layer-entry',
				},
				{
					start: '2026-08-23T02:00:00Z',
					finish: '2026-08-23T02:05:00Z',
					boundaryOrigin: 'layer-entry',
				},
			])],
			'2026-08-22T07:00:00Z',
			'2026-08-22T11:00:00Z',
			'2026-08-23T00:00:00Z',
		);

		expect(merged).toHaveLength(1);
		expect(merged[0]?.occurrenceCount).toBe(3);
		expect(merged[0]?.occurrences?.map((occurrence) => occurrence.start)).toEqual([
			'2026-08-22T08:00:00Z',
			'2026-08-22T10:00:00Z',
			'2026-08-22T12:00:00Z',
		]);
	});

	it('preserves uncapped occurrence totals independently from bounded details', () => {
		const issue = (
			start: string,
			occurrenceCount: number,
		): TimelineIssue => ({
			code: 'boundary-start-rejected',
			message: 'An outgoing item could not finish in time.',
			templateId: 'template',
			scheduleLayerId: 'layer',
			slotId: 'slot',
			programId: 'program',
			mediaItemId: null,
			occurrences: [{ start, finish: null, boundaryOrigin: 'layer-entry' }],
			occurrenceCount,
		});

		const merged = mergeTimelineIssues(
			[issue('2026-08-22T08:00:00Z', 75)],
			[issue('2026-08-22T12:00:00Z', 25)],
			'2026-08-22T07:00:00Z',
			'2026-08-22T11:00:00Z',
			'2026-08-23T00:00:00Z',
		);

		expect(merged[0]?.occurrenceCount).toBe(100);
		expect(merged[0]?.occurrences).toHaveLength(2);
	});

	it('keeps legacy issues through partial regeneration until the full window is replaced', () => {
		const legacyIssue: TimelineIssue = {
			code: 'source-unavailable',
			message: 'A source was unavailable.',
			templateId: 'template',
			scheduleLayerId: null,
			slotId: 'slot',
			programId: 'program',
			mediaItemId: null,
		};

		expect(mergeTimelineIssues(
			[legacyIssue],
			[],
			'2026-08-22T07:00:00Z',
			'2026-08-22T11:00:00Z',
			'2026-08-23T00:00:00Z',
		)).toEqual([{
			...legacyIssue,
			occurrences: [],
			occurrenceCount: 1,
			occurrenceCounts: [],
			unlocatedOccurrenceCount: 1,
			unlocatedUntil: '2026-08-22T11:00:00Z',
		}]);
		expect(mergeTimelineIssues(
			[legacyIssue],
			[],
			'2026-08-22T07:00:00Z',
			'2026-08-22T07:00:00Z',
			'2026-08-23T00:00:00Z',
		)).toEqual([]);
	});

	it('commits measured media and retains diagnostics for skipped unprobed items', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		test.clearFirstDuration();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);

		await materializer.runNow();

		expect(test.repository.markTimelineFailed).not.toHaveBeenCalled();
		expect(test.materialization()?.health).toBe('ready');
		expect(test.materialization()?.issues).toEqual(expect.arrayContaining([
			expect.objectContaining({ code: 'media-duration-missing', mediaItemId: test.catalog.media[0]!.id }),
		]));
		expect(test.segments()).toHaveLength((XMLTV_EPG_DAYS + 1) * 24);
		expect(test.segments().every(({ segment }) =>
			segment.role === 'primary' && segment.mediaItemId !== test.catalog.media[0]!.id)).toBe(true);
	});

	it('recovers an unprobed empty timeline after restart and a scan without waiting for midnight', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		for (const media of test.catalog.media) {
			media.durationSeconds = null;
		}
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await materializer.runNow();
		expect(test.repository.markTimelineFailed).not.toHaveBeenCalled();
		expect(test.segments().every(({ segment }) => segment.role === 'dead-air')).toBe(true);
		expect(test.segments().every((record) => record.stateDelta.length === 0)).toBe(true);
		const restarted = new TimelineMaterializer(test.repository, test.events, 'America/Los_Angeles');
		await restarted.runNow();
		expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledOnce();
		test.repository.markTimelinePending([test.channelId], '2026-08-23T07:00:00Z', '2026-08-22T12:00:00Z');
		test.restoreFirstDuration();

		restarted.handleEvent({
			protocolVersion: 1,
			eventId: randomUUID(),
			occurredAt: new Date().toISOString(),
			type: 'scan.changed',
			data: {
				libraryId: test.libraryId,
				scanId: randomUUID(),
				trigger: 'manual',
				status: 'complete',
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				discoveredCount: test.catalog.media.length,
				changedCount: 1,
				removedCount: 0,
				issueCount: 0,
				affectsProgramming: true,
			},
		});

		await vi.waitFor(() => {
			expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledTimes(2);
		});
		expect(test.materialization()?.health).toBe('ready');
		const primary = test.segments().filter(({ segment }) => segment.role === 'primary');
		expect(primary.length).toBeGreaterThan(24);
		expect(Date.parse(primary[0]!.segment.start) - Date.now()).toBeLessThanOrEqual(1_000);
		expect(primary.every(({ segment }) => segment.mediaItemId === test.catalog.media[0]!.id)).toBe(true);
		expect(test.segments()[0]?.segment).toMatchObject({
			role: 'dead-air', start: '2026-08-22T07:00:00Z', finish: primary[0]!.segment.start,
		});
		for (let index = 1; index < test.segments().length; index += 1) {
			expect(test.segments()[index]!.segment.start).toBe(test.segments()[index - 1]!.segment.finish);
		}
		await restarted.runNow(true);
		expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledTimes(2);
		expect(test.events.publish).toHaveBeenCalledWith({
			type: 'timeline.changed',
			data: { channelId: test.channelId, status: 'ready' },
		});
	});

	it('keeps authored changes pending while recovering catalog-caused dead air', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		for (const media of test.catalog.media) {
			media.durationSeconds = null;
		}
		const materializer = new TimelineMaterializer(test.repository, test.events, 'America/Los_Angeles');
		await materializer.runNow();
		test.changeStrategy();
		test.restoreFirstDuration();
		vi.setSystemTime(new Date('2026-08-22T12:30:00Z'));
		await materializer.runNow(true);

		expect(test.materialization()?.health).toBe('pending');
		expect(test.materialization()?.applyAfter).toBe('2026-08-23T07:00:00Z');
		expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledOnce();
	});

	it('isolates live and committed catalog availability when reusing a worker', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		test.setSourceAvailable(false);
		test.catalog.cacheKey = 'outage-catalog';
		const workers = new SchedulingWorkerPool(1, 4);
		const previewInput = {
			channelId: test.channelId,
			timeZone: 'America/Los_Angeles',
			startDate: '2026-08-22',
			days: 1,
			schedule: test.schedule,
			template: test.template,
			programs: test.programs,
			catalog: test.catalog,
			state: [],
		};
		try {
			const before = await workers.generate(previewInput);
			expect(before.segments.every((segment) => segment.role === 'dead-air')).toBe(true);
			const materializer = new TimelineMaterializer(test.repository, test.events, 'America/Los_Angeles', workers);
			await materializer.runNow();
			expect(test.repository.markTimelineFailed).not.toHaveBeenCalled();
			expect(test.segments()).toHaveLength((XMLTV_EPG_DAYS + 1) * 24);
			expect(test.segments().every(({ segment }) => segment.role === 'primary')).toBe(true);
			expect(test.materialization()?.issues.some((issue) => issue.code === 'source-unavailable')).toBe(false);

			const after = await workers.generate(previewInput);
			expect(after.segments).toEqual(before.segments);
			expect(after.issues).toEqual(before.issues);

			// An explicit disable remains authoritative even though outage flags are normalized.
			test.setLibraryEnabled(false);
			test.catalog.cacheKey = 'disabled-catalog';
			await materializer.applyNow(test.channelId);
			expect(test.segments().filter(({ segment }) => segment.start >= '2026-08-22T12:00:00Z')
				.every(({ segment }) => segment.role === 'dead-air')).toBe(true);
		}
		finally {
			await workers.close();
		}
	});

	it('rechecks a failed committed timeline even when its rolling window is already full', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await materializer.runNow();
		expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledOnce();
		test.failCommittedTimeline();

		materializer.handleEvent({
			protocolVersion: 1,
			eventId: randomUUID(),
			occurredAt: new Date().toISOString(),
			type: 'scan.changed',
			data: {
				libraryId: test.libraryId,
				scanId: randomUUID(),
				trigger: 'manual',
				status: 'complete',
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				discoveredCount: test.catalog.media.length,
				changedCount: 0,
				removedCount: 0,
				issueCount: 0,
				affectsProgramming: true,
			},
		});

		await vi.waitFor(() => {
			expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledTimes(2);
		});
		expect(test.materialization()?.health).toBe('ready');
	});

	it('runs a recovery recheck queued during an active materialization without waiting', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		let releaseCatalog!: (catalog: SchedulingCatalog) => void;
		vi.mocked(test.repository.getSchedulingCatalog)
			.mockImplementationOnce(() => new Promise((resolve) => {
				releaseCatalog = resolve;
			}))
			.mockResolvedValue(test.catalog);
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		const active = materializer.runNow();
		await vi.waitFor(() => {
			expect(test.repository.getSchedulingCatalog).toHaveBeenCalledOnce();
		});

		materializer.handleEvent({
			protocolVersion: 1,
			eventId: randomUUID(),
			occurredAt: new Date().toISOString(),
			type: 'scan.changed',
			data: {
				libraryId: test.libraryId,
				scanId: randomUUID(),
				trigger: 'manual',
				status: 'complete',
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				discoveredCount: test.catalog.media.length,
				changedCount: 1,
				removedCount: 0,
				issueCount: 0,
				affectsProgramming: true,
			},
		});
		releaseCatalog(test.catalog);
		await active;

		await vi.waitFor(() => {
			expect(test.repository.getSchedulingCatalog).toHaveBeenCalledTimes(2);
		});
	});

	it('preserves the overlapping window and continues sequential state after a restart', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const first = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await first.runNow();
		const initial = structuredClone(test.segments());
		const initialEnd = test.materialization()!.windowEnd;
		expect(initial).toHaveLength((XMLTV_EPG_DAYS + 1) * 24);

		vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));
		const restarted = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await restarted.runNow();

		expect(test.repository.withSchedulingCursorAliases).toHaveBeenLastCalledWith(test.catalog, expect.arrayContaining([
			expect.objectContaining({ value: expect.objectContaining({ type: 'sequential', lastItemId: initial.at(-1)?.segment.mediaItemId }) }),
		]));
		const rolled = test.segments();
		const originalOverlap = initial.filter((entry) => entry.segment.start >= '2026-08-23T07:00:00Z');
		const rolledIds = new Set(rolled.map((entry) => entry.segment.id));
		expect(originalOverlap.every((entry) => rolledIds.has(entry.segment.id))).toBe(true);
		const lastTitle = initial.at(-1)?.segment.title ?? '';
		const nextTitle = lastTitle.replace(/\d+$/, (value) => String(Number(value) % 5 + 1));
		expect(rolled.find((entry) => entry.segment.start === initialEnd)?.segment.title).toBe(nextTitle);
	});

	it('extends from retained catalog data during a temporary source outage', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await materializer.runNow();
		const initialEnd = test.materialization()!.windowEnd;
		test.setSourceAvailable(false);
		vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));

		await materializer.runNow();

		expect(test.materialization()!.health).toBe('ready');
		expect(test.segments().some((entry) => entry.segment.start === initialEnd)).toBe(true);
		expect(test.segments().filter((entry) => entry.segment.role === 'dead-air')).toHaveLength(0);
	});

	it('marks disabled-library output pending and excludes it from the replacement window', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await materializer.runNow();
		test.setLibraryEnabled(false);

		await materializer.runNow(true);

		expect(test.materialization()!.health).toBe('pending');
		vi.setSystemTime(new Date('2026-08-23T07:00:01Z'));
		await materializer.runNow(true);
		expect(test.materialization()!.health).toBe('ready');
		expect(
			test
				.segments()
				.filter((entry) => entry.segment.start >= '2026-08-23T07:00:00Z')
				.every((entry) => entry.segment.mediaItemId === null),
		).toBe(true);
	});

	it.each(['shuffle', 'random', 'weighted-random'] as const)('fully resets %s state and refreshes only implicit seeds', async (type) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:30:00Z'));
		const test = fixture();
		const program = test.programs[0]!;
		if (program.config.type !== 'content') {
			throw new Error('Expected content fixture');
		}
		program.config.strategy = { type, seed: '' };
		const materializer = new TimelineMaterializer(test.repository, test.events, 'America/Los_Angeles');
		await materializer.runNow();
		const prior = test.segments().map(({ segment }) => segment.mediaItemId);
		await materializer.regenerate(test.channelId);
		const refreshed = test.segments().map(({ segment }) => segment.mediaItemId);
		expect(refreshed).not.toEqual(prior);
		expect(test.materialization()?.baseState).toEqual([]);
		expect(test.repository.resetChannelScheduleState).toHaveBeenCalledWith(test.channelId);

		program.config.strategy = { type, seed: 'explicit-user-seed' };
		await materializer.regenerate(test.channelId);
		const seeded = test.segments().map(({ segment }) => segment.mediaItemId);
		await materializer.regenerate(test.channelId);
		expect(test.segments().map(({ segment }) => segment.mediaItemId)).toEqual(seeded);
		expect(program.config.strategy).toMatchObject({ seed: 'explicit-user-seed' });
	});

	it('waits for active generation before clearing state', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:30:00Z'));
		const test = fixture();
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		vi.spyOn(test.repository, 'getSchedulingCatalog').mockImplementationOnce(async () => {
			await gate;
			return test.catalog;
		});
		const materializer = new TimelineMaterializer(test.repository, test.events, 'America/Los_Angeles');
		const initial = materializer.runNow();
		const reset = materializer.regenerate(test.channelId);
		expect(test.repository.resetChannelScheduleState).not.toHaveBeenCalled();
		release();
		await Promise.all([initial, reset]);
		expect(test.repository.resetChannelScheduleState).toHaveBeenCalledOnce();
		expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledTimes(2);
		expect(test.materialization()?.health).toBe('ready');
	});

	it('starts sequential programming over instead of retaining rolling progress', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:30:00Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(test.repository, test.events, 'America/Los_Angeles');
		await materializer.runNow();
		vi.setSystemTime(new Date('2026-08-23T12:30:00Z'));
		await materializer.runNow(true);
		expect(test.materialization()?.baseState.length).toBeGreaterThan(0);

		await materializer.regenerate(test.channelId);

		expect(test.materialization()?.baseState).toEqual([]);
		expect(test.segments()[0]?.segment.mediaItemId).toBe(test.catalog.media[0]!.id);
		expect(test.materialization()?.health).toBe('ready');
	});

	it('applies pending configuration after the current item without replacing it', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:30:00Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await materializer.runNow();
		const active = test
			.segments()
			.find(
				(entry) =>
					entry.segment.start < '2026-08-22T12:30:00Z'
					&& entry.segment.finish > '2026-08-22T12:30:00Z',
			)!;
		test.changeStrategy();
		await materializer.runNow(true);
		expect(test.materialization()!.health).toBe('pending');

		await materializer.applyNow(test.channelId);

		expect(test.materialization()!.health).toBe('ready');
		expect(test.segments().some((entry) => entry.segment.id === active.segment.id)).toBe(true);
		expect(
			test.segments().some((entry) => entry.segment.start === active.segment.finish),
		).toBe(true);
	});

	it('preserves the current item across a fractional-second apply boundary', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T07:00:00Z'));
		const test = fixture();
		test.catalog.media[0]!.durationSeconds = 3_600.71;
		const materializer = new TimelineMaterializer(test.repository, test.events, 'America/Los_Angeles');
		await materializer.runNow();
		const active = test.segments()[0]!;
		expect(active.segment.finish).toBe('2026-08-22T08:00:00.71Z');
		vi.setSystemTime(new Date('2026-08-22T07:59:59.001Z'));
		test.changeStrategy();
		await materializer.runNow(true);
		await materializer.applyNow(test.channelId);

		expect(test.segments().some(entry => entry.segment.id === active.segment.id)).toBe(true);
		const replacement = vi.mocked(test.repository.commitMaterializedTimeline).mock.calls.at(-1)![0];
		expect(Date.parse(replacement.replaceFrom)).toBe(Date.parse(active.segment.finish));
		expect(replacement.segments[0]?.segment.start).toBe(active.segment.finish);
	});

	it('rebuilds unlocked future rows after a healthy catalog deletion', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await materializer.runNow();
		const removedId = test.removeFirstMedia();
		await materializer.runNow(true);
		expect(test.materialization()!.health).toBe('pending');

		vi.setSystemTime(new Date('2026-08-23T07:00:01Z'));
		await materializer.runNow(true);

		expect(test.materialization()!.health).toBe('ready');
		expect(
			test
				.segments()
				.filter((entry) => entry.segment.start >= '2026-08-23T07:00:00Z')
				.some((entry) => entry.segment.mediaItemId === removedId),
		).toBe(false);
	});

	it('keeps the advertised XMLTV window covered across local midnight without an intervening pass', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await materializer.runNow();
		const committed = test.materialization()!;
		expect(committed.windowEnd).toBe(Temporal.PlainDate.from('2026-08-22').add({ days: XMLTV_EPG_DAYS + 1 }).toZonedDateTime('America/Los_Angeles').toInstant().toString());

		vi.setSystemTime(new Date('2026-08-23T07:00:01Z'));
		expect(committed.windowEnd).toBe(Temporal.PlainDate.from('2026-08-22').add({ days: XMLTV_EPG_DAYS + 1 }).toZonedDateTime('America/Los_Angeles').toInstant().toString());

		await materializer.runNow();
		expect(test.materialization()?.windowStart).toBe('2026-08-23T07:00:00Z');
		expect(test.materialization()?.windowEnd).toBe(Temporal.PlainDate.from('2026-08-23').add({ days: XMLTV_EPG_DAYS + 1 }).toZonedDateTime('America/Los_Angeles').toInstant().toString());
	});

	it('skips a recent pass on the same local date and runs after midnight', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-08-23T06:59:30Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
		);
		await materializer.runNow();
		expect(test.repository.listChannelSchedules).toHaveBeenCalledTimes(1);

		await materializer.runNow();
		expect(test.repository.listChannelSchedules).toHaveBeenCalledTimes(1);

		vi.setSystemTime(new Date('2026-08-23T07:00:01Z'));
		await materializer.runNow();
		expect(test.repository.listChannelSchedules).toHaveBeenCalledTimes(2);
	});

	it('loads occupancy through the stored local window plus one extra local day', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-10-18T07:00:01Z'));
		const test = fixture();
		const materializer = new TimelineMaterializer(
			test.repository,
			test.events,
			'America/Los_Angeles',
			undefined,
			undefined,
			14,
		);
		await materializer.runNow();

		expect(test.materialization()?.windowEnd).toBe('2026-11-02T08:00:00Z');
		expect(vi.mocked(test.repository.listOccupiedMediaIntervals).mock.calls[0]?.slice(0, 2))
			.toEqual(['2026-10-18T07:00:01.000Z', '2026-11-03T08:00:00Z']);
	});
});


it('keeps committed playback and selection state unchanged after a guide-only edit', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));
	const test = fixture();
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	await materializer.runNow();
	const before = await test.repository.listMaterializedTimelineSegments('2026-08-23T00:00:00Z', '2026-09-06T00:00:00Z');
	const state = await test.repository.getSelectionState(test.channelId);
	test.template.schedulingUpdatedAt = test.template.updatedAt;
	test.template.updatedAt = '2026-08-23T12:01:00Z';
	test.template.slots[0]!.guide = { mode: 'block', title: 'Rock Music', description: '', boundary: 'scheduled', artworkId: randomUUID() };
	materializer.handleEvent({ protocolVersion: 1, eventId: randomUUID(), occurredAt: '2026-08-23T12:01:00Z',
		type: 'scheduling.changed', data: { entity: 'template', change: 'updated', id: test.template.id } });
	await materializer.runNow();
	expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledOnce();
	expect(test.repository.markTimelinePending).not.toHaveBeenCalled();
	expect(await test.repository.listMaterializedTimelineSegments('2026-08-23T00:00:00Z', '2026-09-06T00:00:00Z')).toEqual(before);
	expect(await test.repository.getSelectionState(test.channelId)).toEqual(state);
});

it('records nominal slots displaced by an overrun without changing realized playback', () => {
	const test = fixture();
	for (const media of test.catalog.media) {
		media.durationSeconds = 7200;
	}
	const initial = test.template.slots[0]!;
	initial.startEligibility = { type: 'allow-overrun' };
	test.template.slots = [initial, { ...initial, id: randomUUID(), startSeconds: 3600 },
		{ ...initial, id: randomUUID(), startSeconds: 7200 }];
	test.template.boundaries = test.template.slots.map((slot, index, slots) => ({
		id: randomUUID(), leftSlotId: slot.id, rightSlotId: slots[(index + 1) % slots.length]!.id,
		targetSeconds: slots[index + 1]?.startSeconds ?? SECONDS_PER_SCHEDULING_DAY,
		policy: 'finish-left', maxDriftSeconds: 7200, fallback: 'favor-right', earlyStartMaxDriftSeconds: 0,
	}));
	const generated = generateTimelineDetailed({
		channelId: test.channelId, schedule: test.schedule, template: test.template,
		programs: test.programs, catalog: test.catalog, state: [], timeZone: 'UTC', startDate: '2026-08-23', days: 1,
	});
	expect(generated.guideOccurrences[0]).toMatchObject({
		start: '2026-08-23T00:00:00Z', finish: '2026-08-23T01:00:00Z',
		actualStart: '2026-08-23T00:00:00Z', actualFinish: '2026-08-23T02:00:00Z',
	});
	expect(generated.guideOccurrences[1]).toMatchObject({
		start: '2026-08-23T01:00:00Z', finish: '2026-08-23T02:00:00Z', actualStart: null, actualFinish: null,
	});
	expect(generated.segments[0]?.finish).toBe('2026-08-23T02:00:00Z');
});

it('uses a custom horizon plus one day and preserves commits when the horizon shrinks', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC', undefined, undefined, 3);
	await materializer.runNow();
	expect(test.materialization()?.windowEnd).toBe('2026-08-26T00:00:00Z');
	expect(test.segments()).toHaveLength(4 * 24);
	const original = structuredClone(test.segments());
	await new TimelineMaterializer(test.repository, test.events, 'UTC', undefined, undefined, 1).runNow();
	expect(test.segments()).toEqual(original);
	await new TimelineMaterializer(test.repository, test.events, 'UTC', undefined, undefined, 5).runNow();
	expect(test.materialization()?.windowEnd).toBe('2026-08-28T00:00:00Z');
	expect(test.segments().slice(0, original.length)).toEqual(original);
	vi.setSystemTime(new Date('2026-08-28T00:00:01Z'));
	await new TimelineMaterializer(test.repository, test.events, 'UTC', undefined, undefined, 1).runNow();
	expect(test.materialization()?.windowEnd).toBe('2026-08-30T00:00:00Z');
});

it('commits cross-window mid-roll airings completely and waits through a break before applying changes', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-23T00:00:00Z'));
	const setup = fixture();
	const fillerId = randomUUID();
	setup.programs[0]!.config = { type: 'content', source: { type: 'item', itemId: setup.catalog.media[0]!.id }, strategy: { type: 'sequential' } };
	setup.catalog.media[1]!.durationSeconds = 61;
	setup.programs.push({ ...setup.programs[0]!, id: fillerId, name: 'Mid-roll',
		config: { type: 'content', source: { type: 'item', itemId: setup.catalog.media[1]!.id }, strategy: { type: 'sequential' } } });
	setup.template.defaultMidRoll = { programId: fillerId, presetId: randomUUID() };
	setup.catalog.midRollPresets = { [setup.template.defaultMidRoll.presetId]: { fallbackIntervalSeconds: 1_800,
		predicate: { type: 'always', negated: false }, budget: { type: 'count', count: 1 } } };
	setup.template.slots[0]!.startEligibility = { type: 'allow-overrun' };
	setup.template.boundaries[0]!.policy = 'finish-left';
	setup.template.boundaries[0]!.maxDriftSeconds = null;
	const materializer = new TimelineMaterializer(setup.repository, setup.events, 'UTC', undefined, undefined, 1);
	await materializer.runNow(true);
	const initial = setup.segments();
	const lastAiring = initial.findLast(record => record.segment.airing)?.segment.airing;
	expect(lastAiring).toBeTruthy();
	expect(Date.parse(lastAiring!.start)).toBeLessThan(Date.parse(setup.materialization()!.windowEnd));
	expect(Date.parse(lastAiring!.finish)).toBeGreaterThan(Date.parse(setup.materialization()!.windowEnd));
	expect(initial.filter(record => record.segment.airing?.id === lastAiring!.id).at(-1)?.segment.finish).toBe(lastAiring!.finish);
	const midRoll = initial.find(record => record.segment.role === 'filler')!.segment;
	vi.setSystemTime(new Date(Date.parse(midRoll.start) + 1_000));
	setup.template.defaultMidRoll = null;
	setup.template.updatedAt = '2026-08-23T00:30:01Z';
	await materializer.applyNow(setup.channelId);
	const commit = vi.mocked(setup.repository.commitMaterializedTimeline).mock.calls.at(-1)![0];
	expect(commit.replaceFrom).toBe(midRoll.airing!.finish);
	expect(setup.segments().filter(record => record.segment.airing?.id === midRoll.airing!.id))
		.toEqual(initial.filter(record => record.segment.airing?.id === midRoll.airing!.id));
});

it('stages preset behavior edits without changing assignments and applies them after the current airing', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-23T00:00:00Z'));
	const setup = fixture();
	const presetId = randomUUID();
	const fillerId = randomUUID();
	setup.programs[0]!.config = { type: 'content', source: { type: 'item', itemId: setup.catalog.media[0]!.id }, strategy: { type: 'sequential' } };
	setup.catalog.media[1]!.durationSeconds = 30;
	setup.programs.push({ ...setup.programs[0]!, id: fillerId, name: 'Mid-roll',
		config: { type: 'content', source: { type: 'item', itemId: setup.catalog.media[1]!.id }, strategy: { type: 'sequential' } } });
	setup.template.defaultMidRoll = { programId: fillerId, presetId };
	setup.catalog.midRollPresets = { [presetId]: { fallbackIntervalSeconds: 1_800,
		predicate: { type: 'always', negated: false }, budget: { type: 'count', count: 1 } } };
	const materializer = new TimelineMaterializer(setup.repository, setup.events, 'UTC', undefined, undefined, 1);
	await materializer.runNow(true);
	const assignment = structuredClone(setup.template.defaultMidRoll);
	const original = structuredClone(setup.segments());
	const first = original.find(record => record.segment.airing)!.segment;
	setup.catalog.midRollPresets[presetId]!.budget = { type: 'count', count: 2 };
	vi.setSystemTime(new Date(Date.parse(first.start) + 1_000));
	await materializer.runNow(true);
	expect(setup.materialization()?.health).toBe('pending');
	expect(setup.segments()).toEqual(original);
	expect(setup.template.defaultMidRoll).toEqual(assignment);
	await materializer.applyNow(setup.channelId);
	const commit = vi.mocked(setup.repository.commitMaterializedTimeline).mock.calls.at(-1)![0];
	expect(commit.replaceFrom).toBe(first.airing!.finish);
	const next = commit.segments.find(record => record.segment.airing)!.segment.airing!;
	expect(commit.segments.filter(record => record.segment.airing?.id === next.id && record.segment.role === 'filler')).toHaveLength(2);
});


it('skips deferred channels before catalog, occupancy, and state-bearing segment reads', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	await materializer.runNow();
	const record = test.materialization()!;
	test.repository.listMaterializationCheckpoints = vi.fn(async () => [{ ...record, health: 'pending' as const, pendingSince: '2026-08-22T12:00:00Z', applyAfter: '2026-08-23T00:00:00Z' }]);
	vi.clearAllMocks();
	await materializer.runNow(true);
	expect(test.repository.listMaterializationCheckpoints).toHaveBeenCalledTimes(1);
	expect(test.repository.getSchedulingCatalog).not.toHaveBeenCalled();
	expect(test.repository.listOccupiedMediaIntervals).not.toHaveBeenCalled();
	expect(test.repository.listMaterializedTimelineSegments).not.toHaveBeenCalled();
	expect(test.repository.getSelectionState).not.toHaveBeenCalled();
});

it('waits for a fresh catalog before applying a channel that becomes due during a midnight pass', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const deferred = fixture();
	const eligible = fixture();
	const midnight = '2026-08-23T00:00:00Z';
	const materializer = new TimelineMaterializer(deferred.repository, deferred.events, 'UTC');
	await materializer.runNow();
	const expectedMedia = deferred.segments().find(record => record.segment.start === midnight)?.segment.mediaItemId;
	expect(expectedMedia).toBeTruthy();
	deferred.repository.markTimelinePending([deferred.channelId], midnight, '2026-08-22T12:00:00Z');
	deferred.repository.listMaterializationCheckpoints = vi.fn(async () => [deferred.materialization()!]);
	const pending = deferred.materialization();

	// Model a scoped catalog read that finishes after the pending channel becomes due.
	vi.mocked(deferred.repository.listChannelSchedules).mockResolvedValueOnce([deferred.schedule, eligible.schedule]);
	vi.mocked(deferred.repository.listScheduleTemplates).mockResolvedValueOnce([deferred.template, eligible.template]);
	vi.mocked(deferred.repository.listPrograms).mockResolvedValueOnce([...deferred.programs, ...eligible.programs]);
	vi.mocked(deferred.repository.getSchedulingCatalog).mockImplementationOnce(async (_programs, programIds) => {
		expect([...programIds!]).toEqual([eligible.programs[0]!.id]);
		vi.setSystemTime(new Date('2026-08-23T00:00:01Z'));
		return eligible.catalog;
	});
	const commit = vi.mocked(deferred.repository.commitMaterializedTimeline);
	const saveDeferred = commit.getMockImplementation()!;
	commit.mockImplementation((input) => {
		if (input.channelId === deferred.channelId) {
			saveDeferred(input);
		}
	});
	commit.mockClear();

	vi.setSystemTime(new Date('2026-08-22T23:59:58Z'));
	await materializer.runNow(true);
	expect(commit.mock.calls.map(([input]) => input.channelId)).toEqual([eligible.channelId]);
	expect(deferred.materialization()).toEqual(pending);

	await materializer.runNow();
	expect(deferred.materialization()).toMatchObject({ health: 'ready', applyAfter: null });
	expect(deferred.materialization()?.issues.some(issue => issue.code === 'source-reference-missing')).toBe(false);
	expect(deferred.segments().find(record => record.segment.start === midnight)?.segment.mediaItemId).toBe(expectedMedia);
	expect(deferred.repository.resetChannelScheduleState).not.toHaveBeenCalled();
});

it.each([false, true])('recovers expired coverage before midnight with an existing deferral of %s', async (deferred) => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	await materializer.runNow();
	const original = test.materialization()!;

	vi.setSystemTime(new Date(Date.parse(original.continuationAt) + 36 * 60 * 60 * 1000));
	const today = new Date().toISOString().slice(0, 10);
	const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	test.template.updatedAt = new Date().toISOString();
	if (deferred) {
		test.repository.markTimelinePending([test.channelId], `${tomorrow}T00:00:00Z`, new Date().toISOString());
	}
	test.repository.listMaterializationCheckpoints = vi.fn(async () => [test.materialization()!]);
	vi.clearAllMocks();

	await materializer.runNow(true);
	expect(test.repository.markTimelinePending).not.toHaveBeenCalled();
	expect(test.materialization()).toMatchObject({ health: 'ready', applyAfter: null, windowStart: `${today}T00:00:00Z` });
	expect(test.segments()[0]?.segment.start).toBe(`${today}T00:00:00Z`);
	expect(test.segments().some(({ segment }) => Date.parse(segment.start) <= Date.now() && Date.parse(segment.finish) > Date.now())).toBe(true);
});

it('releases a channel after its acknowledged commit while the next channel is still writing', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	const today = Temporal.PlainDate.from('2026-08-22');
	vi.setSystemTime(new Date(today.toString() + 'T12:00:00Z'));
	const test = fixture();
	const secondId = randomUUID();
	vi.mocked(test.repository.listChannelSchedules).mockResolvedValue([test.schedule, { ...test.schedule, channelId: secondId }]);
	const ids = [test.channelId, secondId].sort((left, right) => left.localeCompare(right));
	const rotation = Temporal.PlainDate.from('1970-01-01').until(today, { largestUnit: 'days' }).days % ids.length;
	const requested = ids[rotation]!;
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	let release!: () => void;
	const blocked = new Promise<void>(resolve => {
		release = resolve;
	});
	const committed: string[] = [];
	const write = vi.mocked(test.repository.commitMaterializedTimeline);
	const original = write.getMockImplementation()!;
	write.mockImplementation(async input => {
		if (input.channelId !== requested) {
			await blocked;
		}
		await original(input);
		committed.push(input.channelId);
	});
	try {
		await materializer.waitForChannel(requested);
		expect(committed).toEqual([requested]);
		expect(test.events.publish).toHaveBeenCalledWith({ type: 'timeline.changed', data: { channelId: requested, status: 'ready' } });
		await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
		expect(committed).toEqual([requested]);
	}
	finally {
		release();
		await materializer.close();
	}
});

it('identifies a rolling append only after the commit preserving the old tail is acknowledged', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	const appends: Array<number | undefined> = [];
	test.events.publish.mockImplementation((event) => {
		if (event.type === 'timeline.changed' && event.data.status === 'ready') {
			appends.push(materializer.takeTailAppend(event.data.channelId));
		}
	});
	try {
		await materializer.runNow();
		const first = test.materialization()!;
		vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));
		await materializer.runNow();
		expect(appends).toEqual([undefined, Date.parse(first.continuationAt)]);
		expect(Date.parse(test.materialization()!.continuationAt)).toBeGreaterThan(Date.parse(first.continuationAt));
	}
	finally {
		await materializer.close();
	}
});

it('does not reconstruct state-bearing spans for unchanged channels with complete coverage', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	await materializer.runNow();
	test.repository.listMaterializationCheckpoints = vi.fn(async () => [test.materialization()!]);
	vi.clearAllMocks();
	await materializer.runNow(true);
	expect(test.repository.getTimelineMaterialization).not.toHaveBeenCalled();
	expect(test.repository.listMaterializedTimelineSegments).not.toHaveBeenCalled();
	expect(test.repository.getSelectionState).not.toHaveBeenCalled();
	expect(test.repository.commitMaterializedTimeline).not.toHaveBeenCalled();
});

it('loads warning tolerance once per pass, forwards it to generation, and retains committed coverage after a change', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const workers = new SchedulingWorkerPool(1, 4);
	const generate = vi.spyOn(workers, 'generate');
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC', workers);
	try {
		await materializer.runNow();
		expect(test.repository.getPlaybackSettings).toHaveBeenCalledTimes(1);
		expect(generate.mock.calls[0]?.[0].fillerShortfallWarningThresholdPercent).toBe(80);
		const original = structuredClone(test.materialization());
		const spans = structuredClone(test.segments());
		const commits = vi.mocked(test.repository.commitMaterializedTimeline).mock.calls.length;
		vi.mocked(test.repository.getPlaybackSettings).mockResolvedValue(playbackSettingsSchema.parse({ fillerShortfallWarningThresholdPercent: 0 }));
		await materializer.runNow(true);
		expect(test.repository.getPlaybackSettings).toHaveBeenCalledTimes(2);
		expect(generate).toHaveBeenCalledTimes(1);
		expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledTimes(commits);
		expect(test.materialization()).toEqual(original);
		expect(test.segments()).toEqual(spans);
	}
	finally {
		await workers.close();
	}
});


it('keeps committed programming when new graphics display fields become available', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	await materializer.runNow();
	const materialization = structuredClone(test.materialization());
	const segments = structuredClone(test.segments());
	const commits = vi.mocked(test.repository.commitMaterializedTimeline).mock.calls.length;

	for (const certification of [null, 'PG']) {
		test.catalog.media[0]!.displayMetadata = {
			originalTitle: null, edition: null, album: null, certification, cast: [], writers: [], studios: [], countries: [],
		};
		await materializer.runNow(true);
		expect(test.materialization()).toEqual(materialization);
		expect(test.segments()).toEqual(segments);
	}
	expect(test.repository.commitMaterializedTimeline).toHaveBeenCalledTimes(commits);
});

it('rebuilds future actor-filtered programming after cast billing changes', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const program = test.programs[0]!;
	if (program.config.type !== 'content' || program.config.source.type !== 'library-query') {
		throw new Error('Expected a library-query fixture');
	}
	program.config.source.actor = 'Featured actor';
	program.config.source.actorTopBilledOnly = true;
	for (const media of test.catalog.media) {
		media.actors = ['Featured actor', ...Array.from({ length: TOP_BILLED_ACTOR_COUNT }, (_, index) => `Actor ${index}`)];
		media.displayMetadata = {
			originalTitle: null, edition: null, album: null, certification: null,
			cast: media.actors.map(name => ({ name, role: null })), writers: [], studios: [], countries: [],
		};
	}
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	await materializer.runNow();
	const originalFingerprint = test.materialization()!.inputFingerprint;
	const originalSegments = structuredClone(test.segments());
	const demoted = test.catalog.media[0]!;
	const cast = demoted.displayMetadata!.cast;
	demoted.displayMetadata = { ...demoted.displayMetadata!, cast: [...cast.slice(1), cast[0]!] };
	await materializer.runNow(true);

	expect(test.materialization()!.health).toBe('pending');
	expect(test.segments()).toEqual(originalSegments);
	vi.setSystemTime(new Date('2026-08-23T00:00:00Z'));
	await materializer.runNow(true);
	const future = test.segments().filter(({ segment }) => segment.start >= '2026-08-23T00:00:00Z' && segment.role === 'primary');
	expect(future.length).toBeGreaterThan(0);
	expect(future.every(({ segment }) => segment.mediaItemId !== demoted.id)).toBe(true);
	expect(test.materialization()!.inputFingerprint).not.toBe(originalFingerprint);
	expect(test.repository.resetChannelScheduleState).not.toHaveBeenCalled();
});

it('stages duplicate-avoidance changes at midnight without resetting selection progress', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T12:00:00Z'));
	const test = fixture();
	const materializer = new TimelineMaterializer(test.repository, test.events, 'UTC');
	await materializer.runNow();
	const before = structuredClone(test.segments());
	const fingerprint = test.materialization()!.inputFingerprint;
	test.schedule.avoidCrossChannelDuplicates = false;
	await materializer.runNow(true);
	expect(test.materialization()).toMatchObject({ health: 'pending', applyAfter: '2026-08-23T00:00:00Z' });
	expect(test.segments()).toEqual(before);
	vi.setSystemTime(new Date('2026-08-23T00:00:00Z'));
	await materializer.runNow();
	expect(test.materialization()!.inputFingerprint).not.toBe(fingerprint);
	expect(test.materialization()!.health).toBe('ready');
	expect(test.repository.resetChannelScheduleState).not.toHaveBeenCalled();
	const expected = before.filter(entry => entry.segment.start === '2026-08-23T00:00:00Z')[0]!.segment;
	expect(test.segments().find(entry => entry.segment.start === expected.start)!.segment.mediaItemId).toBe(expected.mediaItemId);
});

it('finishes a committed slot outro before applying a schedule change between its clips', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-23T00:00:00Z'));
	const setup = fixture();
	const fillerId = randomUUID();
	const presetId = randomUUID();
	setup.catalog.media[1]!.durationSeconds = 60;
	setup.programs.push({ ...setup.programs[0]!, id: fillerId, name: 'Closing',
		config: { type: 'content', source: { type: 'item', itemId: setup.catalog.media[1]!.id }, strategy: { type: 'sequential' } } });
	setup.template.defaultPostRoll = { programId: fillerId, presetId, frequency: 'once-per-slot' };
	setup.catalog.fillerPresets = { [presetId]: { budget: { type: 'count', count: 2 } } };
	const materializer = new TimelineMaterializer(setup.repository, setup.events, 'UTC', undefined, undefined, 1);
	await materializer.runNow(true);
	const first = setup.segments().filter(record => record.segment.fillerStage === 'post-roll').slice(0, 2);
	expect(first).toHaveLength(2);
	const before = setup.materialization()!.guideOccurrences?.find(occurrence => occurrence.actualFinish === first[1]!.segment.finish);
	const lastPrimary = setup.segments().findLast(({ segment }) => segment.role === 'primary' && segment.finish <= first[0]!.segment.start);
	vi.setSystemTime(new Date(first[0]!.segment.finish));
	setup.template.defaultPostRoll = null;
	setup.template.updatedAt = first[0]!.segment.finish;
	await materializer.applyNow(setup.channelId);
	const commit = vi.mocked(setup.repository.commitMaterializedTimeline).mock.calls.at(-1)![0];
	expect(commit.replaceFrom).toBe(first[1]!.segment.finish);
	expect(setup.segments().filter(record => record.segment.fillerStage === 'post-roll')).toEqual(first);
	expect(before).toMatchObject({ primaryFinish: lastPrimary!.segment.finish, playbackComplete: true });
	expect(commit.guideOccurrences?.find(occurrence => occurrence.id === before!.id)).toMatchObject({
		primaryStart: before!.primaryStart, primaryFinish: before!.primaryFinish, playbackComplete: true,
	});
});

it.each([
	{ gap: false, updatedClip: false },
	{ gap: true, updatedClip: true },
])('replans an outro after retained primary playback (gap=$gap, updated clip=$updatedClip)', async ({ gap, updatedClip }) => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-23T00:00:00Z'));
	const setup = fixture();
	const fillerId = randomUUID();
	const updatedFillerId = randomUUID();
	const presetId = randomUUID();
	setup.catalog.media[0]!.durationSeconds = SECONDS_PER_SCHEDULING_DAY - (gap ? 120 : 60);
	setup.catalog.media[1]!.durationSeconds = 60;
	setup.catalog.media[2]!.durationSeconds = 45;
	setup.programs[0]!.config = { type: 'content', source: { type: 'item', itemId: setup.catalog.media[0]!.id }, strategy: { type: 'sequential' } };
	setup.programs.push(
		{ ...setup.programs[0]!, id: fillerId, name: 'Closing',
			config: { type: 'content', source: { type: 'item', itemId: setup.catalog.media[1]!.id }, strategy: { type: 'sequential' } } },
		{ ...setup.programs[0]!, id: updatedFillerId, name: 'New closing',
			config: { type: 'content', source: { type: 'item', itemId: setup.catalog.media[2]!.id }, strategy: { type: 'sequential' } } },
	);
	setup.template.defaultPostRoll = { programId: fillerId, presetId, frequency: 'once-per-slot' };
	setup.catalog.fillerPresets = { [presetId]: { budget: { type: 'count', count: 1 } } };
	const materializer = new TimelineMaterializer(setup.repository, setup.events, 'UTC', undefined, undefined, 1);
	await materializer.runNow(true);
	const firstDayClosing = () => setup.segments().find(record => record.segment.fillerStage === 'post-roll');
	expect(firstDayClosing()?.segment).toMatchObject({
		start: '2026-08-23T23:59:00Z', finish: '2026-08-24T00:00:00Z', programId: fillerId,
	});

	vi.setSystemTime(new Date('2026-08-23T23:58:30Z'));
	if (updatedClip) {
		setup.template.defaultPostRoll.programId = updatedFillerId;
	}
	else {
		setup.schedule.avoidCrossChannelDuplicates = false;
	}
	await materializer.applyNow(setup.channelId);

	expect(firstDayClosing()?.segment).toMatchObject({
		start: updatedClip ? '2026-08-23T23:59:15Z' : '2026-08-23T23:59:00Z',
		finish: '2026-08-24T00:00:00Z', programId: updatedClip ? updatedFillerId : fillerId,
	});
	if (gap) {
		// The earlier edit committed a shortened prefix of this gap without a checkpoint.
		vi.setSystemTime(new Date('2026-08-23T23:58:45Z'));
		setup.schedule.avoidCrossChannelDuplicates = false;
		await materializer.applyNow(setup.channelId);
		expect(firstDayClosing()?.segment).toMatchObject({
			start: '2026-08-23T23:59:15Z', finish: '2026-08-24T00:00:00Z', programId: updatedFillerId,
		});
	}
});
