import { describe, expect, it } from 'vitest';
import type {
	ChannelSchedule,
	ProgramConfig,
	ScheduleBoundary,
	ScheduleSlot,
	ScheduleTemplate,
	SchedulableMedia,
	SchedulingProgram,
	SelectedMediaSort,
	SelectionStateRecord,
} from '@moirai/shared';
import {
	catalogProgramItemFilterSchema,
	defaultFillerAssignment,
	MAX_MEDIA_DURATION_MILLISECONDS,
	MAX_TIMELINE_ISSUE_OCCURRENCES,
	MAX_TIMELINE_SEGMENTS,
	SECONDS_PER_SCHEDULING_DAY,
} from '@moirai/shared';
import {
	generateTimeline,
	generateTimelineDetailed,
	TimelineMaterializationLimitError,
	type GenerateTimelineInput,
} from '@server/scheduling/engine.js';
import { stableJsonFingerprint } from '@server/stable-json.js';
import { mergeTimelineIssues, timelineIssuesInRange, TimelineIssueLimitError } from '@server/scheduling/timeline-issues.js';

const uuid = (value: number): string =>
	`00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;

function media(
	value: number,
	durationSeconds: number | null,
	options: Partial<SchedulableMedia> = {},
): SchedulableMedia {
	return {
		id: uuid(value),
		libraryId: uuid(900),
		groupId: null,
		kind: 'movie',
		title: `Item ${value}`,
		sortTitle: `Item ${value.toString().padStart(3, '0')}`,
		playbackPath: `/media/${value}.mkv`,
		durationSeconds,
		seasonNumber: null,
		episodeNumber: null,
		genres: [],
		genreNames: [],
		plot: null,
		year: null,
		artworkUrl: null,
		availability: 'available',
		...options,
	};
}

function program(value: number, config: ProgramConfig): SchedulingProgram {
	return {
		id: uuid(value),
		name: `Program ${value}`,
		config,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
	};
}

function contentProgram(
	value: number,
	itemIds: number[] | number,
	strategy: 'sequential' | 'shuffle' | 'random' | 'weighted-random' = 'sequential',
): SchedulingProgram {
	const ids = Array.isArray(itemIds) ? itemIds : [itemIds];
	return program(value, {
		type: 'content',
		source:
      ids.length === 1
      	? { type: 'item', itemId: uuid(ids[0]!) }
      	: { type: 'library-query', libraryId: uuid(900), kinds: [], genres: [] },
		strategy: strategy === 'sequential' ? { type: strategy } : { type: strategy, seed: 'fixture' },
	});
}

interface SlotFixture {
	programId: string | null;
	startSeconds: number;
	startEligibility?: ScheduleSlot['startEligibility'];
	filler?: ScheduleSlot['filler'];
	boundary?: Partial<Omit<ScheduleBoundary, 'id' | 'leftSlotId' | 'rightSlotId' | 'targetSeconds'>>;
}

it('loops a finite external Program, clips the final airing when allowed, and uses no library cursor', () => {
	const file = program(401, { type: 'external-media', sourceType: 'http-file', durationMs: 70_500 });
	const daily = template([{ programId: file.id, startSeconds: 0, startEligibility: { type: 'allow-truncate' } },
		{ programId: null, startSeconds: 180, filler: { mode: 'disabled' } }]);
	const timeline = generateTimeline(input([file], [], daily));
	const episodes = timeline.segments.filter(item => item.externalSourceType);
	expect(episodes.map(item => item.sourceFinishSeconds)).toEqual([70.5, 70.5, 39]);
	expect(episodes.every(item => item.mediaItemId === null && item.playbackPath === null)).toBe(true);
	expect(episodes.at(-1)?.truncated).toBe(true);
	expect(timeline.proposedState).toEqual([]);
});

it.each([false, true])('reports a finite file excluded by a strict slot even with full filler coverage (%s)', filled => {
	const file = program(401, { type: 'external-media', sourceType: 'http-file', durationMs: 70_500 });
	const filler = contentProgram(405, 1);
	const daily = template(
		[{ programId: file.id, startSeconds: 0 }, { programId: null, startSeconds: 60, filler: { mode: 'disabled' } }],
		filled ? { programId: filler.id, policy: 'next-fit-only' } : null,
	);
	const timeline = generateTimeline(input([file, filler], [media(1, 60)], daily));
	expect(timeline.segments[0]).toMatchObject({
		role: filled ? 'filler' : 'dead-air', start: '2026-01-05T00:00:00Z', finish: '2026-01-05T00:01:00Z',
	});
	expect(timeline.issues.find(issue => issue.code === 'boundary-start-rejected')).toMatchObject({
		programId: file.id, mediaItemId: null, occurrences: [
			{ start: '2026-01-05T00:00:00Z', finish: '2026-01-05T00:01:00Z', boundaryOrigin: 'template' },
		],
	});
});

it('keeps a live Program on the resolved wall-clock schedule across daylight saving and an unlimited overrun', () => {
	const live = program(402, { type: 'external-media', sourceType: 'rtsp-live' });
	const daily = template([{ programId: live.id, startSeconds: 0,
		boundary: { policy: 'finish-left', maxDriftSeconds: null } }]);
	const timeline = generateTimeline(input([live], [], daily, {
		startDate: '2026-03-08', days: 2, timeZone: 'America/Los_Angeles',
	}));
	expect(timeline.segments.map(item => [item.start, item.finish, item.sourceFinishSeconds])).toEqual([
		['2026-03-08T08:00:00Z', '2026-03-09T07:00:00Z', null],
		['2026-03-09T07:00:00Z', '2026-03-10T07:00:00Z', null],
	]);
});

it('resolves a live conditional Program between the two parts of the live base', () => {
	const base = program(403, { type: 'external-media', sourceType: 'rtsp-live' });
	const overlay = program(404, { type: 'external-media', sourceType: 'hls-live' });
	const daily = template([{ programId: base.id, startSeconds: 0 }]);
	const conditional = template([{ programId: overlay.id, startSeconds: 0 }], null, 101);
	const args = input([base, overlay], [], daily, { templates: [daily, conditional] });
	args.schedule.layers = [{
		id: uuid(500), templateId: conditional.id, programId: null,
		predicate: { type: 'time-range', startSeconds: 3_600, endSeconds: 7_200, negated: false },
		entryBoundary: { policy: 'finish-left', maxDriftSeconds: null, fallback: 'reject-start' },
		exitBoundary: { policy: 'finish-left', maxDriftSeconds: null, fallback: 'reject-start' },
	}];
	expect(generateTimeline(args).segments.map(item => [item.programId, item.start, item.finish])).toEqual([
		[base.id, '2026-01-05T00:00:00Z', '2026-01-05T01:00:00Z'],
		[overlay.id, '2026-01-05T01:00:00Z', '2026-01-05T02:00:00Z'],
		[base.id, '2026-01-05T02:00:00Z', '2026-01-06T00:00:00Z'],
	]);
});

it.each([
	{ date: '2026-11-01', start: 5400, end: 6300, expected: [['08:30', '08:45'], ['09:30', '09:45']] },
	{ date: '2026-11-01', start: 5400, end: 8100, expected: [['08:30', '09:00'], ['09:30', '10:15']] },
	{ date: '2026-03-08', start: 9000, end: 11700, expected: [['10:00', '10:15']] },
])('resolves local time ranges and guide occurrences across the $date clock change at $start–$end', ({ date, start, end, expected }) => {
	const base = program(403, { type: 'external-media', sourceType: 'rtsp-live' });
	const overlay = program(404, { type: 'external-media', sourceType: 'hls-live' });
	const daily = template([{ programId: base.id, startSeconds: 0 }]);
	const conditional = template([{ programId: overlay.id, startSeconds: 0 }], null, 101);
	const args = input([base, overlay], [], daily, { templates: [daily, conditional], timeZone: 'America/Los_Angeles', startDate: date });
	args.schedule.layers = [{
		id: uuid(500), templateId: conditional.id, programId: null,
		predicate: { type: 'time-range', startSeconds: start, endSeconds: end, negated: false },
		entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
		exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
	}];

	const result = generateTimelineDetailed(args);
	const intervals = expected.map(pair => pair.map(time => date + 'T' + time + ':00Z'));
	const occurrences = result.guideOccurrences.filter(item => item.programId === overlay.id);
	expect(result.segments.filter(item => item.programId === overlay.id).map(item => [item.start, item.finish])).toEqual(intervals);
	expect(occurrences.map(item => [item.start, item.finish])).toEqual(intervals);
	expect(new Set(occurrences.map(item => item.id)).size).toBe(intervals.length);
});

function template(
	slotFixtures: SlotFixture[],
	defaultFiller: ScheduleTemplate['defaultFiller'] = null,
	idValue = 100,
) {
	const slots: ScheduleSlot[] = slotFixtures.map((fixture, index) => ({
		id: uuid(200 + index),
		startSeconds: fixture.startSeconds,
		programId: fixture.programId,
		stateScope: 'persistent',
		startEligibility: fixture.startEligibility ?? { type: 'require-fit' },
		filler: fixture.filler ?? { mode: 'inherit' },
	}));
	const boundaries: ScheduleBoundary[] = slots.map((slot, index) => ({
		id: uuid(300 + index),
		leftSlotId: slot.id,
		rightSlotId: slots[(index + 1) % slots.length]!.id,
		targetSeconds:
      index === slots.length - 1 ? SECONDS_PER_SCHEDULING_DAY : slots[index + 1]!.startSeconds,
		policy: slotFixtures[index]!.boundary?.policy ?? 'hard',
		maxDriftSeconds:
      slotFixtures[index]!.boundary?.maxDriftSeconds === undefined
      	? 0
      	: slotFixtures[index]!.boundary!.maxDriftSeconds,
		fallback: slotFixtures[index]!.boundary?.fallback ?? 'reject-start',
		earlyStartMaxDriftSeconds:
      slotFixtures[index]!.boundary?.earlyStartMaxDriftSeconds ?? 0,
	}));
	const result: ScheduleTemplate = {
		id: uuid(idValue),
		name: 'Daily',
		period: 'day',
		defaultFiller,
		slots,
		boundaries,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
	};
	return result;
}

function input(
	programs: SchedulingProgram[],
	catalogMedia: SchedulableMedia[],
	dailyTemplate: ScheduleTemplate,
	options: Partial<GenerateTimelineInput> = {},
): GenerateTimelineInput {
	const schedule: ChannelSchedule = {
		channelId: uuid(50),
		defaultTemplateId: dailyTemplate.id,
		layers: [],
		defaultFiller: null,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
	};
	return {
		channelId: schedule.channelId,
		timeZone: 'UTC',
		startDate: '2026-01-05',
		days: 1,
		schedule,
		template: dailyTemplate,
		programs,
		catalog: {
			media: catalogMedia,
			groupParents: {},
			libraryAvailability: { [uuid(900)]: 'available' },
			groupTitles: {},
			libraryNames: { [uuid(900)]: 'Library' },
		},
		state: [],
		...options,
	};
}

function primaryTitles(result: ReturnType<typeof generateTimeline>, slotIndex = 0): string[] {
	const slotId = result.segments.find((segment) => segment.role === 'primary')?.slotId;
	const slots = [...new Set(result.segments.map((segment) => segment.slotId))];
	return result.segments
		.filter(
			(segment) => segment.role === 'primary' && segment.slotId === (slots[slotIndex] ?? slotId),
		)
		.map((segment) => segment.title);
}

describe('schedule timeline engine', () => {
	it('schedules only music matching both artist and album filters', () => {
		const query = program(10, {
			type: 'content',
			source: { type: 'library-query', libraryId: uuid(900), kinds: [], genres: [], artist: 'guest', album: 'live' },
			strategy: { type: 'sequential' },
		});
		const items = [
			media(1, 3600, { artists: ['Main', 'Guest'], albumNames: ['Live Sessions'] }),
			media(2, 3600, { artists: ['Guest'], albumNames: ['Studio'] }),
			media(3, 3600, { artists: ['Other'], albumNames: ['Live Sessions'] }),
			media(4, 3600),
		];
		const daily = template([{ programId: query.id, startSeconds: 0 }]);
		expect(new Set(primaryTitles(generateTimeline(input([query], items, daily))))).toEqual(new Set(['Item 1']));
	});

	it.each(['unavailable', 'unmeasured'] as const)(
		'does not replace an %s limited query match with an item outside the preview',
		(reason) => {
			const query = program(10, {
				type: 'content',
				source: {
					type: 'library-query', libraryId: uuid(900), kinds: ['movie'], genres: [],
					sort: { type: 'name', direction: 'asc' }, itemLimit: 1,
				},
				strategy: { type: 'sequential' },
			});
			const first = media(1, reason === 'unmeasured' ? null : 3600, {
				availability: reason === 'unavailable' ? 'unconfirmed' : 'available',
			});
			const daily = template([{ programId: query.id, startSeconds: 0 }]);
			const fixture = input([query], [media(2, 3600), first], daily);
			expect(primaryTitles(generateTimeline(fixture))).toEqual([]);

			first.availability = 'available';
			first.durationSeconds = 3600;
			const titles = primaryTitles(generateTimeline(fixture));
			expect(titles.length).toBeGreaterThan(0);
			expect(new Set(titles)).toEqual(new Set([first.title]));
		},
	);

	it.each(['best-fit-only', 'next-fit-only', 'best-fit-or-truncate', 'next-truncate'] as const)('fits early incoming %s filler against its nominal boundary across midnight', (policy) => {
		const outgoing = contentProgram(10, 1);
		const filler = contentProgram(11, 2);
		const daily = template([
			{ programId: null, startSeconds: 0 },
			{
				programId: outgoing.id, startSeconds: 3600,
				boundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'favor-right', earlyStartMaxDriftSeconds: 3600 },
			},
		]);
		const options = input([outgoing, filler], [media(1, 22 * 3600), media(2, 90 * 60)], daily);
		options.schedule.defaultFiller = { programId: filler.id, policy };
		const first = generateTimelineDetailed(options);
		expect(first.segments.at(-1)).toMatchObject({
			role: 'filler', start: '2026-01-05T23:00:00Z', finish: '2026-01-06T00:30:00Z', truncated: false,
		});
		expect(first.continuation).toMatchObject({ date: '2026-01-06', phase: 'fallback', hadPrimary: false });
		const tail = generateTimelineDetailed({
			...options, startDate: '2026-01-06', initialCursor: first.continuationAt,
			state: first.proposedState, initialContinuation: JSON.parse(JSON.stringify(first.continuation)),
		});
		const whole = generateTimelineDetailed({ ...options, days: 2 });
		expect([...first.segments, ...tail.segments]).toEqual(whole.segments);
		expect(tail.proposedState.map((record) => ({ ...record, updatedAt: '' })))
			.toEqual(whole.proposedState.map((record) => ({ ...record, updatedAt: '' })));
	});

	it('retains primary progress for an early incoming favor-right slot across continuation', () => {
		const incoming = program(10, {
			type: 'content', source: { type: 'collection', libraryId: uuid(900), itemIds: [uuid(1), uuid(2)], sort: { type: 'date-added', direction: 'asc' } },
			strategy: { type: 'sequential' },
		});
		const outgoing = contentProgram(11, 3);
		const daily = template([
			{ programId: incoming.id, startSeconds: 0, boundary: { policy: 'favor-right', maxDriftSeconds: 40 * 60 } },
			{
				programId: outgoing.id, startSeconds: 3600,
				boundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'favor-right', earlyStartMaxDriftSeconds: 40 * 60 },
			},
		]);
		daily.slots[0]!.stateScope = 'occurrence';
		const options = input([incoming, outgoing], [media(1, 40 * 60), media(2, 2 * 3600), media(3, 23 * 3600)], daily);
		const first = generateTimelineDetailed(options);
		expect(first.segments.at(-1)).toMatchObject({ start: '2026-01-05T23:40:00Z', finish: '2026-01-06T00:20:00Z', programId: incoming.id });
		expect(first.continuation).toMatchObject({ phase: 'primary', hadPrimary: true, date: '2026-01-06' });
		const tail = generateTimelineDetailed({
			...options, startDate: '2026-01-06', initialCursor: first.continuationAt,
			state: first.proposedState, initialContinuation: JSON.parse(JSON.stringify(first.continuation)),
		});
		expect(tail.segments[0]).toMatchObject({ programId: outgoing.id, start: '2026-01-06T00:20:00Z' });
		expect([...first.segments, ...tail.segments]).toEqual(generateTimelineDetailed({ ...options, days: 2 }).segments);
	});

	it.each(['random', 'weighted-random', 'shuffle'] as const)('tries a fitting outgoing %s item before an ordinary early fallback', (strategy) => {
		const outgoing = program(10, {
			type: 'content',
			source: { type: 'collection', libraryId: uuid(900), itemIds: [uuid(1), uuid(2)], sort: { type: 'date-added', direction: 'asc' } },
			strategy: { type: strategy, seed: 'late-first' },
		});
		const incoming = contentProgram(11, 3);
		const daily = template([
			{
				programId: outgoing.id, startSeconds: 0, startEligibility: { type: 'allow-overrun' },
				boundary: { policy: 'finish-left', maxDriftSeconds: 1800, fallback: 'favor-right', earlyStartMaxDriftSeconds: 3600 },
			},
			{ programId: incoming.id, startSeconds: 3600 },
		]);
		const options = input([outgoing, incoming], [media(1, 3600), media(2, 3600), media(3, 3600)], daily);
		const preferredId = generateTimeline(options).segments[0]!.mediaItemId;
		// Make the strategy's first choice too long, leaving one eligible late finish.
		for (const item of options.catalog.media.slice(0, 2)) {
			item.durationSeconds = item.id === preferredId ? 3 * 3600 : 75 * 60;
		}
		const result = generateTimeline(options);
		expect(result.segments[0]).toMatchObject({
			programId: outgoing.id, start: '2026-01-05T00:00:00Z', finish: '2026-01-05T01:15:00Z', truncated: false,
		});
		expect(result.segments[0]?.mediaItemId).not.toBe(preferredId);
		if (strategy === 'shuffle') {
			const value = result.proposedState.find((record) => record.consumerKey.endsWith(outgoing.id))?.value;
			expect(value).toMatchObject({ remainingItemIds: [preferredId] });
		}
	});

	it.each([
		{ eligibility: { type: 'require-fit' } as const, fittingMinutes: 60 },
		{ eligibility: { type: 'within-drift', maxDriftSeconds: 900 } as const, fittingMinutes: 75 },
	])('respects $eligibility.type when searching before early fallback', ({ eligibility, fittingMinutes }) => {
		const outgoing = program(10, {
			type: 'content',
			source: { type: 'collection', libraryId: uuid(900), itemIds: [uuid(1), uuid(2)], sort: { type: 'date-added', direction: 'asc' } },
			strategy: { type: 'random', seed: 'slot-eligibility' },
		});
		const incoming = contentProgram(11, 3);
		const daily = template([
			{
				programId: outgoing.id, startSeconds: 0, startEligibility: eligibility,
				boundary: { policy: 'finish-left', maxDriftSeconds: 3600, fallback: 'favor-right', earlyStartMaxDriftSeconds: 3600 },
			},
			{ programId: incoming.id, startSeconds: 3600 },
		]);
		const options = input([outgoing, incoming], [media(1, 3600), media(2, 3600), media(3, 3600)], daily);
		const preferredId = generateTimeline(options).segments[0]!.mediaItemId;
		for (const item of options.catalog.media.slice(0, 2)) {
			item.durationSeconds = item.id === preferredId ? 90 * 60 : fittingMinutes * 60;
		}
		const result = generateTimeline(options);
		expect(result.segments[0]?.programId).toBe(outgoing.id);
		expect(result.segments[0]?.mediaItemId).not.toBe(preferredId);
		expect(Date.parse(result.segments[0]!.finish) - Date.parse(result.segments[0]!.start)).toBe(fittingMinutes * 60_000);
	});

	it.each(['template', 'layer-entry', 'layer-exit'] as const)('only warns about the gap left after a %s filler handoff', (origin) => {
		const primary = contentProgram(10, 1);
		const filler = contentProgram(11, 2);
		const next = contentProgram(12, 3);
		const base = template([
			{ programId: primary.id, startSeconds: 0 },
			{ programId: next.id, startSeconds: 3600 },
		], { programId: filler.id, policy: 'best-fit-only' });
		const options = input([primary, filler, next], [media(1, 50 * 60), media(2, 5 * 60), media(3, 3600)], base);
		if (origin !== 'template') {
			const overlay = template([{ programId: origin === 'layer-entry' ? next.id : primary.id, startSeconds: 0 }], base.defaultFiller, 101);
			options.templates = [base, overlay];
			options.schedule.layers = [{
				id: uuid(600), templateId: overlay.id,
				predicate: { type: 'time-range', startSeconds: origin === 'layer-entry' ? 3600 : 0, endSeconds: origin === 'layer-entry' ? 86400 : 3600, negated: false },
				entryBoundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'reject-start' },
				exitBoundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'reject-start' },
			}];
		}
		const filled = generateTimeline(options);
		expect(filled.segments.filter((entry) => entry.role === 'filler')).toHaveLength(2);
		expect(filled.segments.some((entry) => entry.role === 'dead-air')).toBe(false);
		expect(filled.issues.filter((entry) => entry.code === 'boundary-start-rejected')).toEqual([]);

		options.catalog.media[1]!.durationSeconds = 7 * 60;
		const partial = generateTimeline(options);
		const gap = partial.segments.find((entry) => entry.role === 'dead-air');
		expect(gap).toMatchObject({ start: '2026-01-05T00:57:00Z', finish: '2026-01-05T01:00:00Z' });
		const warning = partial.issues.find((entry) => entry.code === 'boundary-start-rejected');
		expect(warning?.occurrences).toEqual([{ start: gap!.start, finish: gap!.finish, boundaryOrigin: origin }]);
		expect(warning?.occurrenceCount).toBe(1);
	});

	it('chains conditional entry and exit fallbacks before the requested end', () => {
		const rejected = contentProgram(10, 1);
		const playable = contentProgram(11, 2);
		const early = { policy: 'finish-left' as const, maxDriftSeconds: 0, fallback: 'favor-right' as const, earlyStartMaxDriftSeconds: 2 * 3600 };
		const base = template([{ programId: playable.id, startSeconds: 0, boundary: early }]);
		const overlay = template([{ programId: rejected.id, startSeconds: 0 }], null, 101);
		const options = input([rejected, playable], [media(1, 4 * 3600), media(2, 22 * 3600)], base, { templates: [base, overlay] });
		options.schedule.layers = [{
			id: uuid(600), templateId: overlay.id,
			predicate: { type: 'all', children: [
				{ type: 'dates', values: ['2026-01-06'], negated: false },
				{ type: 'time-range', startSeconds: 0, endSeconds: 3600, negated: false },
			] },
			entryBoundary: early, exitBoundary: { ...early, earlyStartMaxDriftSeconds: 3 * 3600 },
		}];
		const first = generateTimelineDetailed(options);
		const whole = generateTimelineDetailed({ ...options, days: 2 });
		expect(first.segments).toEqual(whole.segments.filter((segment) => segment.start < '2026-01-06T00:00:00Z'));
		expect(first.segments[1]).toMatchObject({ role: 'primary', programId: playable.id, start: '2026-01-05T22:00:00Z' });
		expect(first.issues.filter((issue) => issue.code === 'boundary-start-rejected')).toEqual([]);
	});

	it('chains early handoffs past nominal midnight without changing the committed prefix', () => {
		const rejected = contentProgram(10, 1);
		const playable = contentProgram(11, 2);
		const daily = template([
			{
				programId: rejected.id, startSeconds: 0,
				boundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'favor-right', earlyStartMaxDriftSeconds: 3 * 3600 },
			},
			{
				programId: playable.id, startSeconds: 3600,
				boundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'favor-right', earlyStartMaxDriftSeconds: 2 * 3600 },
			},
		]);
		const options = input([rejected, playable], [media(1, 4 * 3600), media(2, 22 * 3600)], daily);
		const first = generateTimelineDetailed(options);
		const whole = generateTimelineDetailed({ ...options, days: 2 });
		expect(first.segments).toEqual(whole.segments.filter((segment) => segment.start < '2026-01-06T00:00:00Z'));
		expect(first.segments[1]).toMatchObject({ role: 'primary', programId: playable.id, start: '2026-01-05T22:00:00Z' });
		const tail = generateTimelineDetailed({ ...options, startDate: '2026-01-06', initialCursor: first.continuationAt, state: first.proposedState });
		expect([...first.segments, ...tail.segments]).toEqual(whole.segments);
	});

	it('records next-day displacement while its boundary cause is still known and preserves it across a split', () => {
		const short = contentProgram(10, 1);
		const long = contentProgram(11, 2);
		const daily = template([
			{ programId: short.id, startSeconds: 0 },
			{
				programId: long.id, startSeconds: 3600, startEligibility: { type: 'allow-overrun' },
				boundary: { policy: 'finish-left', maxDriftSeconds: null },
			},
		]);
		const options = input([short, long], [media(1, 3600), media(2, 29 * 3600)], daily);
		const first = generateTimelineDetailed(options);
		expect(first.continuationAt).toBe('2026-01-06T06:00:00Z');
		expect(first.issues.find((entry) => entry.code === 'slot-displaced')?.occurrences).toEqual([{
			start: '2026-01-06T00:00:00Z', finish: '2026-01-06T01:00:00Z', boundaryOrigin: 'template',
		}]);
		const tail = generateTimelineDetailed({ ...options, startDate: '2026-01-06', initialCursor: first.continuationAt, state: first.proposedState });
		const merged = mergeTimelineIssues(first.issues, tail.issues, '2026-01-05T00:00:00Z', first.continuationAt, tail.continuationAt);
		const whole = generateTimelineDetailed({ ...options, days: 2 });
		expect([...first.segments, ...tail.segments]).toEqual(whole.segments);
		expect(timelineIssuesInRange(merged, '2026-01-05T00:00:00Z', tail.continuationAt))
			.toEqual(timelineIssuesInRange(whole.issues, '2026-01-05T00:00:00Z', tail.continuationAt));
	});

	it.each([1, 14])('completes a %i-day window after an early midnight fallback without consuming the following day', (days) => {
		const incoming = program(10, {
			type: 'content', source: { type: 'collection', libraryId: uuid(900), itemIds: [uuid(1), uuid(2)], sort: { type: 'date-added', direction: 'asc' } },
			strategy: { type: 'sequential' },
		});
		const outgoing = contentProgram(11, 3);
		const daily = template([
			{ programId: incoming.id, startSeconds: 0 },
			{
				programId: outgoing.id, startSeconds: 3600, startEligibility: { type: 'allow-overrun' },
				boundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'favor-right', earlyStartMaxDriftSeconds: 3600 },
			},
		]);
		const options = input([incoming, outgoing], [media(1, 3600), media(2, 3600), media(3, 22 * 3600)], daily, { days });
		const result = generateTimelineDetailed(options);
		const expectedEnd = new Date(Date.parse(`${options.startDate}T00:00:00Z`) + days * 86400_000).toISOString();
		expect(Date.parse(result.continuationAt)).toBe(Date.parse(expectedEnd));
		expect(result.segments.at(-1)).toMatchObject({ programId: incoming.id, role: 'primary' });
		expect(Date.parse(result.segments.at(-1)!.finish)).toBe(Date.parse(expectedEnd));
		expect(result.segments.every((entry) => entry.role === 'primary')).toBe(true);
		for (let index = 1; index < result.segments.length; index += 1) {
			expect(result.segments[index]?.start).toBe(result.segments[index - 1]?.finish);
		}
		const continued = generateTimelineDetailed({
			...options, startDate: expectedEnd.slice(0, 10), days: 1,
			initialCursor: result.continuationAt, state: result.proposedState,
		});
		const uninterrupted = generateTimelineDetailed({ ...options, days: days + 1 });
		expect([...result.segments, ...continued.segments]).toEqual(uninterrupted.segments);
	});

	it.each(['entry', 'exit'] as const)('completes early midnight layer-%s handoffs using the correct next-day program', (side) => {
		const incoming = contentProgram(10, 1);
		const outgoing = contentProgram(11, 2);
		const base = template([{ programId: side === 'entry' ? outgoing.id : incoming.id, startSeconds: 0 }]);
		const overlay = template([{ programId: side === 'entry' ? incoming.id : outgoing.id, startSeconds: 0 }], null, 101);
		const options = input([incoming, outgoing], [media(1, 7200), media(2, 23 * 3600)], base, { templates: [base, overlay] });
		const hard = { policy: 'hard' as const, maxDriftSeconds: 0, fallback: 'truncate-left' as const, earlyStartMaxDriftSeconds: 0 };
		const early = { policy: 'finish-left' as const, maxDriftSeconds: 0, fallback: 'favor-right' as const, earlyStartMaxDriftSeconds: 3600 };
		options.schedule.layers = [{
			id: uuid(600), templateId: overlay.id,
			predicate: { type: 'dates', values: [side === 'entry' ? '2026-01-06' : '2026-01-05'], negated: false },
			entryBoundary: side === 'entry' ? early : hard,
			exitBoundary: side === 'exit' ? early : hard,
		}];
		const result = generateTimelineDetailed(options);
		expect(result.segments).toHaveLength(2);
		expect(result.segments[1]).toMatchObject({
			programId: incoming.id, start: '2026-01-05T23:00:00Z', finish: '2026-01-06T01:00:00Z',
			scheduleLayerId: side === 'entry' ? uuid(600) : null,
		});
		expect(result.continuationAt).toBe('2026-01-06T01:00:00Z');
	});

	it('indexes large invalid-media catalogs within the aggregate diagnostic budget', () => {
		const invalidItems = Array.from({ length: 1000 }, (_, index) => media(index + 2, null));
		const selected = contentProgram(10, [1, 2]);
		const daily = template([{ programId: selected.id, startSeconds: 0 }]);
		const result = generateTimelineDetailed(input([selected], [media(1, 3600), ...invalidItems], daily));
		expect(result.segments).toHaveLength(24);
		expect(result.issues).toHaveLength(invalidItems.length);
		for (const issue of result.issues) {
			expect(issue.occurrenceCount).toBe(24);
			expect(issue.occurrences).toHaveLength(24);
		}
	}, 30_000);

	it('rejects a dense fourteen-day catalog before its diagnostic state can grow without bound', () => {
		const selected = contentProgram(10, [1, 2]);
		const daily = template([{ programId: selected.id, startSeconds: 0 }]);
		const invalid = Array.from({ length: 1000 }, (_, index) => media(index + 2, null));
		expect(() => generateTimelineDetailed(input([selected], [media(1, 30), ...invalid], daily, { days: 14 })))
			.toThrow(TimelineIssueLimitError);
	});

	it('completes an early midnight handoff with explicit dead air when the next-day source is unavailable', () => {
		const outgoing = contentProgram(10, 1);
		const missing = contentProgram(11, 2);
		const base = template([{ programId: outgoing.id, startSeconds: 0 }]);
		const overlay = template([{ programId: missing.id, startSeconds: 0 }], null, 101);
		const options = input([outgoing, missing], [media(1, 23 * 3600)], base, { templates: [base, overlay] });
		const early = { policy: 'finish-left' as const, maxDriftSeconds: 0, fallback: 'favor-right' as const, earlyStartMaxDriftSeconds: SECONDS_PER_SCHEDULING_DAY };
		options.schedule.layers = [{
			id: uuid(600), templateId: overlay.id,
			predicate: { type: 'dates', values: ['2026-01-06'], negated: false },
			entryBoundary: early, exitBoundary: early,
		}];
		const result = generateTimelineDetailed(options);
		expect(result.segments.at(-1)).toMatchObject({ role: 'dead-air', start: '2026-01-05T23:00:00Z', finish: '2026-01-06T00:00:00Z' });
		expect(result.continuationAt).toBe('2026-01-06T00:00:00Z');
		expect(result.issues.some((issue) => issue.code === 'source-reference-missing')).toBe(true);
	});

	it('uses decayed preference weights while retaining baseline variety and no immediate repeat', () => {
		const items = [media(1, 60), media(2, 60), media(3, 60)];
		const weighted = contentProgram(10, [1, 2, 3], 'weighted-random');
		const daily = template([{ programId: weighted.id, startSeconds: 0 }]);
		const result = generateTimeline(input([weighted], items, daily, {
			viewingPreferences: {
				itemScores: { [uuid(1)]: 1_000 },
				showScores: {},
			},
		}));
		const titles = primaryTitles(result);
		const favoredCount = titles.filter((title) => title === 'Item 1').length;
		expect(favoredCount).toBeGreaterThan(titles.filter((title) => title === 'Item 2').length);
		expect(new Set(titles)).toEqual(new Set(['Item 1', 'Item 2', 'Item 3']));
		expect(titles.some((title, index) => index > 0 && title === titles[index - 1])).toBe(false);
	});

	it('preserves sequential order despite an exact-media cross-channel overlap', () => {
		const items = [media(1, 3_600), media(2, 3_600)];
		const sequential = contentProgram(10, [1, 2]);
		const daily = template([{ programId: sequential.id, startSeconds: 0 }]);
		const result = generateTimeline(input([sequential], items, daily, {
			occupiedMedia: [{
				mediaItemId: uuid(1),
				start: '2026-01-05T00:00:00Z',
				finish: '2026-01-06T00:00:00Z',
			}],
		}));
		expect(primaryTitles(result).slice(0, 4)).toEqual(['Item 1', 'Item 2', 'Item 1', 'Item 2']);
	});

	it('continues sequential state from a temporarily colliding last item', () => {
		const items = [media(1, 60), media(2, 60), media(3, 60)];
		const sequential = contentProgram(10, [1, 2, 3]);
		const daily = template([{ programId: sequential.id, startSeconds: 0 }]);
		const first = generateTimeline(input([sequential], items, daily, {
			initialCursor: '2026-01-05T23:59:00Z',
		}));

		const resumed = generateTimeline(input([sequential], items, daily, {
			startDate: '2026-01-06',
			initialCursor: '2026-01-06T23:59:00Z',
			state: first.proposedState,
			occupiedMedia: [{
				mediaItemId: uuid(1),
				start: '2026-01-06T00:00:00Z',
				finish: '2026-01-07T00:00:00Z',
			}],
		}));

		expect(first.segments.find((segment) => segment.role === 'primary')?.mediaItemId).toBe(uuid(1));
		expect(resumed.segments.find((segment) => segment.role === 'primary')?.mediaItemId).toBe(uuid(2));
	});

	it('does not report slots ending before an incremental cursor as displaced', () => {
		const earlier = contentProgram(10, 1);
		const current = contentProgram(11, 2);
		const daily = template([
			{ programId: earlier.id, startSeconds: 0 },
			{ programId: current.id, startSeconds: 3 * 3_600 },
		]);

		const result = generateTimeline(input(
			[earlier, current],
			[media(1, 60 * 60), media(2, 60 * 60)],
			daily,
			{ initialCursor: '2026-01-05T04:00:00Z' },
		));

		expect(result.issues.some((issue) => issue.code === 'slot-displaced')).toBe(false);
		expect(result.segments.find((segment) => segment.role === 'primary')?.start)
			.toBe('2026-01-05T04:00:00Z');
	});

	it('reports the exact future slot consumed by a genuine boundary overrun', () => {
		const overrunning = contentProgram(10, 1);
		const displaced = contentProgram(11, 2);
		const resumed = contentProgram(12, 3);
		const daily = template([
			{
				programId: overrunning.id,
				startSeconds: 0,
				startEligibility: { type: 'allow-overrun' },
				boundary: { policy: 'finish-left', maxDriftSeconds: 2 * 3_600 },
			},
			{ programId: displaced.id, startSeconds: 3 * 3_600 },
			{ programId: resumed.id, startSeconds: 4 * 3_600 },
		]);

		const result = generateTimeline(input(
			[overrunning, displaced, resumed],
			[media(1, 5 * 3_600), media(2, 60 * 60), media(3, 60 * 60)],
			daily,
		));
		const issue = result.issues.find((candidate) => candidate.code === 'slot-displaced');

		expect(issue?.message).toContain('Reduce its boundary drift');
		expect(issue).toMatchObject({
			occurrenceCount: 1,
			occurrences: [{
				start: '2026-01-05T03:00:00Z',
				finish: '2026-01-05T04:00:00Z',
				boundaryOrigin: 'template',
			}],
		});
	});

	it('counts fit-then-fallback filler warnings once per cursor beyond the detail cap', () => {
		const filler = contentProgram(10, [1, 2]);
		const daily = template([{ programId: null, startSeconds: 0 }]);
		const testInput = input([filler], [media(1, 1_000), media(2, null)], daily);
		testInput.schedule.defaultFiller = { programId: filler.id, policy: 'best-fit-or-truncate' };

		const result = generateTimelineDetailed(testInput);
		const warning = result.issues.find((entry) => entry.code === 'media-duration-missing');
		const fillerSegments = result.segments.filter((entry) => entry.role === 'filler');
		expect(fillerSegments.length).toBeGreaterThan(MAX_TIMELINE_ISSUE_OCCURRENCES);
		expect(fillerSegments.at(-1)?.truncated).toBe(true);
		expect(warning?.occurrenceCount).toBe(fillerSegments.length);
		expect(warning?.occurrenceCounts).toHaveLength(fillerSegments.length);
		expect(warning?.occurrences).toHaveLength(MAX_TIMELINE_ISSUE_OCCURRENCES);
		expect(generateTimeline(testInput).issues[0]).not.toHaveProperty('occurrenceCounts');
	});

	it('keeps the causative entry boundary while an outgoing item displaces a whole conditional window', () => {
		const outgoing = contentProgram(10, 1);
		const incoming = contentProgram(11, 2);
		const base = template([{ programId: outgoing.id, startSeconds: 0 }]);
		const overlay = template([
			{ programId: incoming.id, startSeconds: 0 },
			{ programId: incoming.id, startSeconds: 2 * 3_600 },
		], null, 101);
		const testInput = input([outgoing, incoming], [media(1, 6 * 3_600), media(2, 3_600)], base);
		const layerId = uuid(600);
		testInput.templates = [base, overlay];
		testInput.schedule.layers = [{
			id: layerId,
			templateId: overlay.id,
			predicate: { type: 'time-range', startSeconds: 3_600, endSeconds: 3 * 3_600, negated: false },
			entryBoundary: { policy: 'finish-left', maxDriftSeconds: 6 * 3_600, fallback: 'reject-start' },
			exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' },
		}];

		const result = generateTimeline(testInput);
		const displaced = result.issues.filter((entry) => entry.code === 'slot-displaced');
		expect(displaced).toHaveLength(2);
		expect(displaced.map((entry) => entry.slotId)).toEqual(overlay.slots.map((slot) => slot.id));
		for (const [index, entry] of displaced.entries()) {
			expect(entry).toMatchObject({
				scheduleLayerId: layerId,
				templateId: overlay.id,
				occurrences: [{
					start: `2026-01-05T0${index + 1}:00:00Z`,
					finish: `2026-01-05T0${index + 2}:00:00Z`,
					boundaryOrigin: 'layer-entry',
				}],
			});
		}
	});

	it('retains a temporarily colliding item in shuffle cycle state', () => {
		const items = [media(1, 60), media(2, 60), media(3, 60)];
		const shuffled = contentProgram(10, [1, 2, 3], 'shuffle');
		const daily = template([{ programId: shuffled.id, startSeconds: 0 }]);
		const first = generateTimeline(input([shuffled], items, daily, {
			initialCursor: '2026-01-05T23:59:00Z',
		}));
		const firstState = first.proposedState.find((record) => record.value.type === 'shuffle');
		if (!firstState || firstState.value.type !== 'shuffle' || !firstState.value.lastItemId) {
			throw new Error('Expected initialized shuffle state');
		}

		const resumed = generateTimeline(input([shuffled], items, daily, {
			startDate: '2026-01-06',
			initialCursor: '2026-01-06T23:59:00Z',
			state: first.proposedState,
			occupiedMedia: [{
				mediaItemId: firstState.value.lastItemId,
				start: '2026-01-06T00:00:00Z',
				finish: '2026-01-07T00:00:00Z',
			}],
		}));
		const resumedState = resumed.proposedState.find((record) => record.value.type === 'shuffle');
		if (!resumedState || resumedState.value.type !== 'shuffle') {
			throw new Error('Expected resumed shuffle state');
		}

		expect(resumed.segments.find((segment) => segment.role === 'primary')?.mediaItemId)
			.not.toBe(firstState.value.lastItemId);
		expect(new Set(resumedState.value.cycleItemIds)).toEqual(new Set(items.map((item) => item.id)));
	});

	it('falls back to normal selection when every candidate conflicts', () => {
		const item = media(1, 3_600);
		const sequential = contentProgram(10, 1);
		const daily = template([{ programId: sequential.id, startSeconds: 0 }]);
		const result = generateTimeline(input([sequential], [item], daily, {
			occupiedMedia: [{
				mediaItemId: item.id,
				start: '2026-01-05T00:00:00Z',
				finish: '2026-01-06T00:00:00Z',
			}],
		}));
		expect(primaryTitles(result)).toContain('Item 1');
	});
	it('uses the highest matching conditional template only inside its predicate window', () => {
		const baseMedia = media(1, 60 * 60);
		const overlayMedia = media(2, 60 * 60);
		const baseProgram = contentProgram(10, 1);
		const overlayProgram = contentProgram(11, 2);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const schedule: ChannelSchedule = {
			channelId: uuid(50),
			defaultTemplateId: base.id,
			layers: [
				{
					id: uuid(600),
					templateId: overlay.id,
					predicate: {
						type: 'all',
						children: [
							{ type: 'weekdays', values: [1], negated: false },
							{
								type: 'time-range',
								startSeconds: 12 * 3_600,
								endSeconds: 17 * 3_600,
								negated: false,
							},
						],
					},
					entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' },
					exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' },
				},
			],
			defaultFiller: null,
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
		};

		const result = generateTimeline(
			input([baseProgram, overlayProgram], [baseMedia, overlayMedia], base, {
				schedule,
				templates: [base, overlay],
			}),
		);

		const overlaySegments = result.segments.filter(
			(segment) => segment.scheduleLayerId === schedule.layers[0]!.id,
		);
		expect(overlaySegments).toHaveLength(5);
		expect(overlaySegments[0]?.start).toBe('2026-01-05T12:00:00Z');
		expect(overlaySegments.at(-1)?.finish).toBe('2026-01-05T17:00:00Z');
		expect(
			result.segments.find((segment) => segment.start === '2026-01-05T17:00:00Z'),
		).toMatchObject({
			mediaItemId: baseMedia.id,
			scheduleLayerId: null,
		});
	});

	it('lets a conditional entry boundary finish outgoing content despite the template requiring fit', () => {
		const baseMedia = media(1, 150 * 60);
		const overlayMedia = media(2, 60 * 60);
		const baseProgram = contentProgram(10, 1);
		const overlayProgram = contentProgram(11, 2);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const layerId = uuid(600);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [baseMedia], base).schedule,
			layers: [
				{
					id: layerId,
					templateId: overlay.id,
					predicate: {
						type: 'time-range',
						startSeconds: 12 * 3_600,
						endSeconds: 17 * 3_600,
						negated: false,
					},
					entryBoundary: {
						policy: 'finish-left',
						maxDriftSeconds: 90 * 60,
						fallback: 'reject-start',
					},
					exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
				},
			],
		};

		const result = generateTimeline(
			input([baseProgram, overlayProgram], [baseMedia, overlayMedia], base, {
				schedule,
				templates: [base, overlay],
			}),
		);
		const baseSegments = result.segments.filter(
			(segment) => segment.role === 'primary' && segment.scheduleLayerId === null,
		);
		expect(baseSegments[4]).toMatchObject({
			start: '2026-01-05T10:00:00Z',
			finish: '2026-01-05T12:30:00Z',
			truncated: false,
		});
		expect(result.segments.find((segment) => segment.scheduleLayerId === layerId)).toMatchObject({
			start: '2026-01-05T12:30:00Z',
		});
	});

	it('lets an unlimited conditional entry consume its window and cross midnight', () => {
		const baseMedia = media(1, 26 * 3_600);
		const overlayMedia = media(2, 60 * 60);
		const baseProgram = contentProgram(10, 1);
		const overlayProgram = contentProgram(11, 2);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const layerId = uuid(600);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [baseMedia], base).schedule,
			layers: [
				{
					id: layerId,
					templateId: overlay.id,
					predicate: {
						type: 'time-range',
						startSeconds: 12 * 3_600,
						endSeconds: 17 * 3_600,
						negated: false,
					},
					entryBoundary: {
						policy: 'finish-left',
						maxDriftSeconds: null,
						fallback: 'reject-start',
					},
					exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
				},
			],
		};

		const result = generateTimeline(
			input([baseProgram, overlayProgram], [baseMedia, overlayMedia], base, {
				schedule,
				templates: [base, overlay],
			}),
		);
		const primaries = result.segments.filter((segment) => segment.role === 'primary');
		expect(primaries).toHaveLength(1);
		expect(primaries[0]).toMatchObject({
			scheduleLayerId: null,
			start: '2026-01-05T00:00:00Z',
			finish: '2026-01-06T02:00:00Z',
			truncated: false,
		});
		expect(result.segments.some((segment) => segment.scheduleLayerId === layerId)).toBe(false);
	});

	it('lets a conditional exit boundary finish the outgoing layer item within drift', () => {
		const baseMedia = media(1, 60 * 60);
		const overlayMedia = media(2, 2 * 3_600);
		const baseProgram = contentProgram(10, 1);
		const overlayProgram = contentProgram(11, 2);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const layerId = uuid(600);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [baseMedia], base).schedule,
			layers: [
				{
					id: layerId,
					templateId: overlay.id,
					predicate: {
						type: 'time-range',
						startSeconds: 12 * 3_600,
						endSeconds: 17 * 3_600,
						negated: false,
					},
					entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
					exitBoundary: {
						policy: 'finish-left',
						maxDriftSeconds: 90 * 60,
						fallback: 'reject-start',
					},
				},
			],
		};

		const result = generateTimeline(
			input([baseProgram, overlayProgram], [baseMedia, overlayMedia], base, {
				schedule,
				templates: [base, overlay],
			}),
		);
		expect(
			result.segments.filter((segment) => segment.scheduleLayerId === layerId).at(-1),
		).toMatchObject({
			start: '2026-01-05T16:00:00Z',
			finish: '2026-01-05T18:00:00Z',
			truncated: false,
		});
		expect(
			result.segments.find(
				(segment) => segment.scheduleLayerId === null && segment.start === '2026-01-05T18:00:00Z',
			),
		).toBeDefined();
	});

	it.each(['shuffle', 'random'] as const)(
		'finds the first fitting %s item without consuming rejected candidates',
		(strategy) => {
			const longItems = [media(1, 4 * 3_600), media(2, 5 * 3_600)];
			const fitting = media(3, 2 * 3_600);
			const overlayMedia = media(4, 60 * 60);
			const baseProgram = contentProgram(10, [1, 2, 3], strategy);
			const overlayProgram = contentProgram(11, 4);
			const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
			const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
			const schedule: ChannelSchedule = {
				...input([baseProgram], [...longItems, fitting], base).schedule,
				layers: [
					{
						id: uuid(600),
						templateId: overlay.id,
						predicate: {
							type: 'time-range',
							startSeconds: 3_600,
							endSeconds: 23 * 3_600,
							negated: false,
						},
						entryBoundary: {
							policy: 'finish-left',
							maxDriftSeconds: 90 * 60,
							fallback: 'reject-start',
						},
						exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
					},
				],
			};
			const fixture = input(
				[baseProgram, overlayProgram],
				[...longItems, fitting, overlayMedia],
				base,
				{ schedule, templates: [base, overlay] },
			);

			const first = generateTimeline(fixture);
			const regenerated = generateTimeline(fixture);
			expect(first.segments.find((segment) => segment.scheduleLayerId === null)).toMatchObject({
				mediaItemId: fitting.id,
				finish: '2026-01-05T02:00:00Z',
			});
			expect(first.segments).toEqual(regenerated.segments);
			const state = first.proposedState.find((record) => record.consumerKey.startsWith('primary:'));
			if (strategy === 'shuffle') {
				expect(state?.value).toMatchObject({
					type: 'shuffle',
					remainingItemIds: expect.arrayContaining(longItems.map((item) => item.id)),
				});
			}
			else {
				expect(state?.value).toMatchObject({ type: 'random', counter: 1 });
			}
		},
	);

	it('preserves sequential and composite order when the next item cannot fit layer drift', () => {
		const long = media(1, 4 * 3_600);
		const short = media(2, 2 * 3_600);
		const overlayMedia = media(3, 60 * 60);
		const sequential = contentProgram(10, [1, 2]);
		const later = contentProgram(11, 2);
		const sequence = program(12, {
			type: 'sequence',
			entries: [
				{ id: uuid(701), programId: sequential.id, count: 1 },
				{ id: uuid(702), programId: later.id, count: 1 },
			],
			repeat: true,
		});
		const overlayProgram = contentProgram(13, 3);
		const base = template([{ programId: sequence.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const schedule: ChannelSchedule = {
			...input([sequence], [long, short], base).schedule,
			layers: [
				{
					id: uuid(600),
					templateId: overlay.id,
					predicate: {
						type: 'time-range',
						startSeconds: 3_600,
						endSeconds: 23 * 3_600,
						negated: false,
					},
					entryBoundary: {
						policy: 'finish-left',
						maxDriftSeconds: 90 * 60,
						fallback: 'reject-start',
					},
					exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
				},
			],
		};

		const result = generateTimeline(
			input([sequential, later, sequence, overlayProgram], [long, short, overlayMedia], base, {
				schedule,
				templates: [base, overlay],
			}),
		);
		expect(result.segments.some((segment) => segment.mediaItemId === short.id)).toBe(false);
		expect(result.proposedState.some((record) => record.consumerKey.includes(base.id))).toBe(false);
		expect(result.issues.find((issue) => issue.code === 'boundary-start-rejected')?.message)
			.toBe('No outgoing item can finish within 90 minutes of the conditional boundary. Selection state was preserved.');
	});

	it('finishes an outgoing item before using the early incoming fallback', () => {
		const first = media(1, 2 * 3_600);
		const fitting = media(2, 2 * 3_600);
		const overlayMedia = media(3, 60 * 60);
		const baseProgram = contentProgram(10, [1, 2]);
		const overlayProgram = contentProgram(11, 3);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const layerId = uuid(600);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [first, fitting], base).schedule,
			layers: [{
				id: layerId,
				templateId: overlay.id,
				predicate: {
					type: 'time-range',
					startSeconds: 3 * 3_600,
					endSeconds: 23 * 3_600,
					negated: false,
				},
				entryBoundary: {
					policy: 'finish-left',
					maxDriftSeconds: 90 * 60,
					fallback: 'favor-right',
					earlyStartMaxDriftSeconds: 75 * 60,
				},
				exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
			}],
		};

		const result = generateTimeline(input(
			[baseProgram, overlayProgram],
			[first, fitting, overlayMedia],
			base,
			{ schedule, templates: [base, overlay] },
		));
		const firstLayerSegment = result.segments.find((segment) => segment.scheduleLayerId === layerId);
		expect(firstLayerSegment?.start).toBe('2026-01-05T04:00:00Z');
		expect(result.segments.some((segment) => segment.role === 'dead-air')).toBe(false);
	});

	it('starts incoming layer content early when no outgoing item fits the late drift', () => {
		const first = media(1, 2 * 3_600);
		const tooLong = media(2, 4 * 3_600);
		const overlayMedia = media(3, 60 * 60);
		const baseProgram = contentProgram(10, [1, 2]);
		const overlayProgram = contentProgram(11, 3);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const layerId = uuid(600);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [first, tooLong], base).schedule,
			layers: [{
				id: layerId,
				templateId: overlay.id,
				predicate: {
					type: 'time-range',
					startSeconds: 3 * 3_600,
					endSeconds: 23 * 3_600,
					negated: false,
				},
				entryBoundary: {
					policy: 'finish-left',
					maxDriftSeconds: 90 * 60,
					fallback: 'favor-right',
					earlyStartMaxDriftSeconds: 75 * 60,
				},
				exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
			}],
		};

		const result = generateTimeline(input(
			[baseProgram, overlayProgram],
			[first, tooLong, overlayMedia],
			base,
			{ schedule, templates: [base, overlay] },
		));
		const firstLayerSegment = result.segments.find((segment) => segment.scheduleLayerId === layerId);
		expect(firstLayerSegment?.start).toBe('2026-01-05T02:00:00Z');
		expect(result.segments.some((segment) =>
			segment.role === 'dead-air'
			&& segment.start === '2026-01-05T02:00:00Z'
			&& segment.finish === '2026-01-05T03:00:00Z')).toBe(false);
		const state = result.proposedState.find((record) => record.consumerKey.includes(base.id));
		expect(state?.value).toMatchObject({ type: 'sequential', lastItemId: first.id });
	});

	it('starts lower-priority content early through a conditional exit fallback', () => {
		const first = media(1, 2 * 3_600);
		const tooLong = media(2, 4 * 3_600);
		const baseMedia = media(3, 60 * 60);
		const overlayProgram = contentProgram(10, [1, 2]);
		const baseProgram = contentProgram(11, 3);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const layerId = uuid(600);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [baseMedia], base).schedule,
			layers: [{
				id: layerId,
				templateId: overlay.id,
				predicate: {
					type: 'time-range',
					startSeconds: 0,
					endSeconds: 3 * 3_600,
					negated: false,
				},
				entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
				exitBoundary: {
					policy: 'finish-left',
					maxDriftSeconds: 90 * 60,
					fallback: 'favor-right',
					earlyStartMaxDriftSeconds: 75 * 60,
				},
			}],
		};

		const result = generateTimeline(input(
			[baseProgram, overlayProgram],
			[first, tooLong, baseMedia],
			base,
			{ schedule, templates: [base, overlay] },
		));
		const firstBaseSegment = result.segments.find((segment) =>
			segment.programId === baseProgram.id && segment.role === 'primary');

		expect(firstBaseSegment?.start).toBe('2026-01-05T02:00:00Z');
		expect(result.segments.some((segment) =>
			segment.role === 'dead-air'
			&& segment.start === '2026-01-05T02:00:00Z'
			&& segment.finish === '2026-01-05T03:00:00Z')).toBe(false);
		expect(result.proposedState.find((record) => record.consumerKey.includes(overlayProgram.id))?.value)
			.toMatchObject({ type: 'sequential', lastItemId: first.id });
	});

	it('starts an ordinary incoming slot early after a finish-left attempt cannot fit', () => {
		const first = media(1, 2 * 3_600);
		const tooLong = media(2, 4 * 3_600);
		const incoming = media(3, 60 * 60);
		const outgoingProgram = contentProgram(10, [1, 2]);
		const incomingProgram = contentProgram(11, 3);
		const daily = template([
			{
				programId: outgoingProgram.id,
				startSeconds: 0,
				startEligibility: { type: 'allow-overrun' },
				boundary: {
					policy: 'finish-left',
					maxDriftSeconds: 90 * 60,
					fallback: 'favor-right',
					earlyStartMaxDriftSeconds: 75 * 60,
				},
			},
			{ programId: incomingProgram.id, startSeconds: 3 * 3_600 },
		]);

		const result = generateTimeline(input(
			[outgoingProgram, incomingProgram],
			[first, tooLong, incoming],
			daily,
		));
		const incomingSegment = result.segments.find((segment) =>
			segment.programId === incomingProgram.id && segment.role === 'primary');
		expect(incomingSegment?.start).toBe('2026-01-05T02:00:00Z');
		expect(result.proposedState.find((record) => record.consumerKey.includes(outgoingProgram.id))?.value)
			.toMatchObject({ type: 'sequential', lastItemId: first.id });
	});

	it('retains dead air and an occurrence when the early fallback limit is exceeded', () => {
		const first = media(1, 2 * 3_600);
		const tooLong = media(2, 4 * 3_600);
		const overlayMedia = media(3, 60 * 60);
		const baseProgram = contentProgram(10, [1, 2]);
		const overlayProgram = contentProgram(11, 3);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const layerId = uuid(600);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [first, tooLong], base).schedule,
			layers: [{
				id: layerId,
				templateId: overlay.id,
				predicate: {
					type: 'time-range',
					startSeconds: 3 * 3_600,
					endSeconds: 23 * 3_600,
					negated: false,
				},
				entryBoundary: {
					policy: 'finish-left',
					maxDriftSeconds: 90 * 60,
					fallback: 'favor-right',
					earlyStartMaxDriftSeconds: 30 * 60,
				},
				exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
			}],
		};

		const result = generateTimeline(input(
			[baseProgram, overlayProgram],
			[first, tooLong, overlayMedia],
			base,
			{ schedule, templates: [base, overlay] },
		));
		expect(result.segments.find((segment) => segment.role === 'dead-air')).toMatchObject({
			start: '2026-01-05T02:00:00Z',
			finish: '2026-01-05T03:00:00Z',
		});
		expect(result.issues.find((issue) => issue.code === 'boundary-start-rejected'))
			.toMatchObject({
				scheduleLayerId: layerId,
				occurrenceCount: 1,
				occurrences: [{
					start: '2026-01-05T02:00:00Z',
					finish: '2026-01-05T03:00:00Z',
					boundaryOrigin: 'layer-entry',
				}],
			});
	});

	it('uses a layer truncate fallback without requiring the outgoing template to allow truncation', () => {
		const baseMedia = media(1, 2 * 3_600);
		const overlayMedia = media(2, 60 * 60);
		const baseProgram = contentProgram(10, 1);
		const overlayProgram = contentProgram(11, 2);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [baseMedia], base).schedule,
			layers: [
				{
					id: uuid(600),
					templateId: overlay.id,
					predicate: {
						type: 'time-range',
						startSeconds: 3_600,
						endSeconds: 23 * 3_600,
						negated: false,
					},
					entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' },
					exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'reject-start' },
				},
			],
		};

		const result = generateTimeline(
			input([baseProgram, overlayProgram], [baseMedia, overlayMedia], base, {
				schedule,
				templates: [base, overlay],
			}),
		);
		expect(result.segments[0]).toMatchObject({
			mediaItemId: baseMedia.id,
			finish: '2026-01-05T01:00:00Z',
			sourceFinishSeconds: 3_600,
			truncated: true,
		});
	});

	it('falls through explicit no-program slots but not unavailable overlay programs', () => {
		const baseMedia = media(1, 60 * 60);
		const unavailableMedia = media(2, 60 * 60, { availability: 'unconfirmed' });
		const baseProgram = contentProgram(10, 1);
		const unavailableProgram = contentProgram(11, 2);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const fallThrough = template([{ programId: null, startSeconds: 0 }], null, 101);
		const unavailable = template(
			[{ programId: unavailableProgram.id, startSeconds: 0 }],
			null,
			102,
		);
		const layer = {
			id: uuid(600),
			predicate: { type: 'months' as const, values: [1], negated: false },
			entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' } as const,
			exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' } as const,
		};
		const fallThroughResult = generateTimeline(
			input([baseProgram], [baseMedia], base, {
				schedule: {
					...input([baseProgram], [baseMedia], base).schedule,
					layers: [{ ...layer, templateId: fallThrough.id }],
				},
				templates: [base, fallThrough],
			}),
		);
		expect(
			fallThroughResult.segments.every((segment) => segment.mediaItemId === baseMedia.id),
		).toBe(true);

		const unavailableResult = generateTimeline(
			input([baseProgram, unavailableProgram], [baseMedia, unavailableMedia], base, {
				schedule: {
					...input([baseProgram], [baseMedia], base).schedule,
					layers: [{ ...layer, templateId: unavailable.id }],
				},
				templates: [base, unavailable],
			}),
		);
		expect(unavailableResult.segments.every((segment) => segment.role === 'dead-air')).toBe(true);
	});

	it('uses the next calendar day when resolving a conditional layer exit at midnight', () => {
		const baseMedia = media(1, 60 * 60);
		const overlayMedia = media(2, 100 * 60);
		const baseProgram = contentProgram(10, 1);
		const overlayProgram = contentProgram(11, 2);
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template(
			[
				{
					programId: overlayProgram.id,
					startSeconds: 0,
					startEligibility: { type: 'allow-overrun' },
					boundary: {
						policy: 'finish-left',
						maxDriftSeconds: 3_600,
						fallback: 'truncate-left',
					},
				},
			],
			null,
			101,
		);
		const layerId = uuid(600);
		const schedule: ChannelSchedule = {
			...input([baseProgram], [baseMedia], base).schedule,
			layers: [
				{
					id: layerId,
					templateId: overlay.id,
					predicate: { type: 'weekdays', values: [1], negated: false },
					entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' },
					exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' },
				},
			],
		};
		const result = generateTimeline(
			input([baseProgram, overlayProgram], [baseMedia, overlayMedia], base, {
				days: 2,
				schedule,
				templates: [base, overlay],
			}),
		);
		const finalOverlay = result.segments
			.filter((segment) => segment.scheduleLayerId === layerId)
			.at(-1);
		expect(finalOverlay).toMatchObject({
			finish: '2026-01-06T00:00:00Z',
			truncated: true,
		});
		expect(
			result.segments.find((segment) => segment.start === '2026-01-06T00:00:00Z'),
		).toMatchObject({ scheduleLayerId: null, mediaItemId: baseMedia.id });
	});

	it('shares persistent cursor state when one template is reused by multiple layers', () => {
		const baseMedia = media(1, 60 * 60);
		const overlayMedia = [media(2, 30 * 60), media(3, 30 * 60), media(4, 30 * 60)];
		const baseProgram = contentProgram(10, 1);
		const overlayProgram = program(11, {
			type: 'content',
			source: {
				type: 'collection',
				libraryId: uuid(900),
				itemIds: overlayMedia.map((item) => item.id),
				sort: { type: 'date-added', direction: 'asc' },
			},
			strategy: { type: 'sequential' },
		});
		const base = template([{ programId: baseProgram.id, startSeconds: 0 }]);
		const overlay = template([{ programId: overlayProgram.id, startSeconds: 0 }], null, 101);
		const layer = (id: number, startHour: number) => ({
			id: uuid(id),
			templateId: overlay.id,
			predicate: {
				type: 'time-range' as const,
				startSeconds: startHour * 3_600,
				endSeconds: (startHour + 1) * 3_600,
				negated: false,
			},
			entryBoundary: {
				policy: 'hard' as const,
				maxDriftSeconds: 0,
				fallback: 'truncate-left' as const,
			},
			exitBoundary: {
				policy: 'hard' as const,
				maxDriftSeconds: 0,
				fallback: 'truncate-left' as const,
			},
		});
		const schedule: ChannelSchedule = {
			...input([baseProgram], [baseMedia], base).schedule,
			layers: [layer(600, 0), layer(601, 2)],
		};
		const result = generateTimeline(
			input([baseProgram, overlayProgram], [baseMedia, ...overlayMedia], base, {
				schedule,
				templates: [base, overlay],
			}),
		);
		expect(
			result.segments
				.filter((segment) => segment.scheduleLayerId === schedule.layers[0]!.id)
				.map((segment) => segment.title),
		).toEqual(['Item 2', 'Item 3']);
		expect(
			result.segments
				.filter((segment) => segment.scheduleLayerId === schedule.layers[1]!.id)
				.map((segment) => segment.title),
		).toEqual(['Item 4', 'Item 2']);
	});

	it('rejects previews whose media granularity exceeds the segment resource limit', () => {
		const ident = media(1, 1);
		const stationIds = contentProgram(10, 1);
		const daily = template([{ programId: stationIds.id, startSeconds: 0 }]);
		let caught: unknown;
		try {
			generateTimeline(input([stationIds], [ident], daily));
		}
		catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(TimelineMaterializationLimitError);
		expect(caught).toMatchObject({ limit: MAX_TIMELINE_SEGMENTS, statusCode: 422 });
	}, 20_000);

	it('materializes a fourteen-day channel made of thirty-second items', () => {
		const clip = media(1, 30);
		const clips = contentProgram(10, 1);
		const daily = template([{ programId: clips.id, startSeconds: 0 }]);

		const result = generateTimeline(input([clips], [clip], daily, { days: 14 }));

		expect(result.segments).toHaveLength(14 * 24 * 60 * 2);
		expect(result.segments.length).toBeLessThan(MAX_TIMELINE_SEGMENTS);
	}, 20_000);

	it('continues sequential episode playback across repeated daily templates', () => {
		const episodes = Array.from({ length: 20 }, (_, index) =>
			media(index + 1, 3_600, {
				kind: 'episode',
				title: `Episode ${index + 1}`,
				seasonNumber: 1,
				episodeNumber: index + 1,
			}));
		const show = contentProgram(
			10,
			episodes.map((_, index) => index + 1),
		);
		const empty = contentProgram(11, 999);
		const daily = template([
			{ programId: show.id, startSeconds: 0 },
			{ programId: empty.id, startSeconds: 6 * 3_600 },
		]);
		const result = generateTimeline(input([show, empty], episodes, daily, { days: 2 }));
		const showSegments = result.segments.filter(
			(segment) => segment.role === 'primary' && segment.slotId === daily.slots[0]!.id,
		);
		expect(showSegments.slice(0, 6).map((segment) => segment.title)).toEqual(
			episodes.slice(0, 6).map((episode) => episode.title),
		);
		expect(showSegments[6]?.title).toBe(episodes[6]?.title);
	});

	it('plays only selected seasons in season and episode order', () => {
		const showId = uuid(700);
		const seasonIds = [uuid(701), uuid(702), uuid(703)];
		const episodes = seasonIds.flatMap((groupId, seasonIndex) =>
			[1, 2].map((episodeNumber) =>
				media(710 + seasonIndex * 2 + episodeNumber, 3_600, {
					groupId,
					kind: 'episode',
					title: `S${seasonIndex + 1}E${episodeNumber}`,
					sortTitle: `Episode ${episodeNumber}`,
					seasonNumber: seasonIndex + 1,
					episodeNumber,
				})));
		const selectedSeasons = program(20, {
			type: 'content',
			source: {
				type: 'group-collection',
				libraryId: uuid(900),
				groupIds: [seasonIds[0]!, seasonIds[2]!],
			},
			strategy: { type: 'sequential' },
		});
		const daily = template([{ programId: selectedSeasons.id, startSeconds: 0 }]);
		const timelineInput = input([selectedSeasons], episodes, daily);
		timelineInput.catalog.groupParents = {
			[showId]: null,
			[seasonIds[0]!]: showId,
			[seasonIds[1]!]: showId,
			[seasonIds[2]!]: showId,
		};

		expect(primaryTitles(generateTimeline(timelineInput)).slice(0, 4)).toEqual([
			'S1E1',
			'S1E2',
			'S3E1',
			'S3E2',
		]);
	});

	it('resumes from a persisted cursor and preserves it across nominal slot edits', () => {
		const episodes = [1, 2, 3, 4, 5].map((value) =>
			media(value, 3_600, {
				kind: 'episode',
				title: `Episode ${value}`,
				seasonNumber: 1,
				episodeNumber: value,
			}));
		const show = contentProgram(10, [1, 2, 3, 4, 5]);
		const empty = contentProgram(11, 999);
		const initialTemplate = template([
			{ programId: show.id, startSeconds: 0 },
			{ programId: empty.id, startSeconds: 2 * 3_600 },
		]);
		const first = generateTimeline(input([show, empty], episodes, initialTemplate));
		const resizedTemplate = template([
			{ programId: show.id, startSeconds: 0 },
			{ programId: empty.id, startSeconds: 3 * 3_600 },
		]);
		const resumed = generateTimeline(
			input([show, empty], episodes, resizedTemplate, {
				startDate: '2026-01-06',
				state: first.proposedState,
			}),
		);
		expect(primaryTitles(resumed).slice(0, 3)).toEqual(['Episode 3', 'Episode 4', 'Episode 5']);
	});

	it('exhausts a deterministic shuffle before beginning another cycle', () => {
		const items = [
			media(1, 6 * 3_600),
			media(2, 6 * 3_600),
			media(3, 6 * 3_600),
			media(4, 6 * 3_600),
		];
		const shuffled = contentProgram(10, [1, 2, 3, 4], 'shuffle');
		const daily = template([{ programId: shuffled.id, startSeconds: 0 }]);
		const fixture = input([shuffled], items, daily, { days: 2 });
		const first = generateTimeline(fixture);
		const second = generateTimeline(fixture);
		const titles = first.segments
			.filter((entry) => entry.role === 'primary')
			.map((entry) => entry.title);
		expect(new Set(titles.slice(0, items.length))).toHaveLength(items.length);
		expect(first.segments).toEqual(second.segments);
	});

	it('reconciles removed and newly eligible media without reshuffling remaining items', () => {
		const items = [
			media(1, 6 * 3_600),
			media(2, 6 * 3_600),
			media(3, 6 * 3_600),
			media(4, 6 * 3_600),
		];
		const shuffled = contentProgram(10, [1, 2, 3, 4], 'shuffle');
		const sixHours = template([
			{ programId: shuffled.id, startSeconds: 0 },
			{ programId: contentProgram(11, 999).id, startSeconds: 6 * 3_600 },
		]);
		const first = generateTimeline(input([shuffled], items, sixHours));
		const state = first.proposedState;
		const shuffleState = state.find((record) => record.value.type === 'shuffle')?.value;
		if (!shuffleState || shuffleState.type !== 'shuffle') {
			throw new Error('Expected shuffle state');
		}

		const previousRemaining = [...shuffleState.remainingItemIds];
		const removedId = previousRemaining[0]!;
		const added = media(5, 6 * 3_600);
		const changedCatalog = [...items.filter((item) => item.id !== removedId), added];
		const resumed = generateTimeline(
			input([shuffled], changedCatalog, sixHours, { startDate: '2026-01-06', state }),
		);
		const expectedNext = previousRemaining.find((id) => id !== removedId);
		expect(resumed.segments.find((segment) => segment.role === 'primary')?.mediaItemId).toBe(
			expectedNext,
		);
	});

	it('composes counted child programs without flattening the authored sequence', () => {
		const items = [media(1, 3_600), media(2, 3_600)];
		const a = contentProgram(10, 1);
		const b = contentProgram(11, 2);
		const sequence = program(12, {
			type: 'sequence',
			entries: [
				{ id: uuid(401), programId: a.id, count: 2 },
				{ id: uuid(402), programId: b.id, count: 1 },
			],
			repeat: true,
		});
		const daily = template([
			{ programId: sequence.id, startSeconds: 0 },
			{ programId: contentProgram(13, 999).id, startSeconds: 6 * 3_600 },
		]);
		const result = generateTimeline(input([a, b, sequence], items, daily));
		expect(primaryTitles(result).slice(0, 6)).toEqual([
			'Item 1',
			'Item 1',
			'Item 2',
			'Item 1',
			'Item 1',
			'Item 2',
		]);
	});

	it('leaves an item unconsumed when it cannot start before a hard boundary', () => {
		const movie = media(1, 90 * 60);
		const movies = contentProgram(10, 1);
		const empty = contentProgram(11, 999);
		const daily = template([
			{ programId: movies.id, startSeconds: 0 },
			{ programId: empty.id, startSeconds: 60 * 60 },
		]);
		const result = generateTimeline(input([movies, empty], [movie], daily));
		expect(result.segments[0]).toMatchObject({ role: 'dead-air', truncated: false });
		expect(result.proposedState).toHaveLength(0);
	});

	it('supports truncation at a hard boundary', () => {
		const movie = media(1, 90 * 60);
		const movies = contentProgram(10, 1);
		const empty = contentProgram(11, 999);
		const daily = template([
			{
				programId: movies.id,
				startSeconds: 0,
				startEligibility: { type: 'allow-truncate' },
			},
			{ programId: empty.id, startSeconds: 60 * 60 },
		]);
		const result = generateTimeline(input([movies, empty], [movie], daily));
		expect(result.segments[0]).toMatchObject({
			role: 'primary',
			truncated: true,
			sourceFinishSeconds: 3_600,
		});
	});

	it('finishes the left item within drift but rejects excessive drift', () => {
		const movie = media(1, 70 * 60);
		const movies = contentProgram(10, 1);
		const empty = contentProgram(11, 999);
		const allowed = template([
			{
				programId: movies.id,
				startSeconds: 0,
				startEligibility: { type: 'allow-overrun' },
				boundary: { policy: 'finish-left', maxDriftSeconds: 15 * 60 },
			},
			{ programId: empty.id, startSeconds: 60 * 60 },
		]);
		const expanded = generateTimeline(input([movies, empty], [movie], allowed));
		expect(expanded.segments[0]).toMatchObject({ role: 'primary', truncated: false });
		expect(Date.parse(expanded.segments[0]!.finish) - Date.parse(expanded.segments[0]!.start)).toBe(
			movie.durationSeconds! * 1_000,
		);

		const rejectedTemplate = {
			...allowed,
			boundaries: allowed.boundaries.map((boundary, index) =>
				index === 0 ? { ...boundary, maxDriftSeconds: 5 * 60 } : boundary),
		};
		const rejected = generateTimeline(input([movies, empty], [movie], rejectedTemplate));
		expect(rejected.segments[0]?.role).toBe('dead-air');
	});

	it('finishes one crossing template item when boundary drift is unlimited', () => {
		const longMovie = media(1, 3 * 3_600);
		const movies = contentProgram(10, 1);
		const empty = contentProgram(11, 999);
		const daily = template([
			{
				programId: movies.id,
				startSeconds: 0,
				startEligibility: { type: 'allow-overrun' },
				boundary: { policy: 'finish-left', maxDriftSeconds: null },
			},
			{ programId: empty.id, startSeconds: 3_600 },
		]);

		const result = generateTimeline(input([movies, empty], [longMovie], daily));
		const primaries = result.segments.filter((segment) => segment.role === 'primary');
		expect(primaries).toHaveLength(1);
		expect(primaries[0]).toMatchObject({
			start: '2026-01-05T00:00:00Z',
			finish: '2026-01-05T03:00:00Z',
			truncated: false,
		});
	});

	it('allows the right slot to begin early at a primary item boundary', () => {
		const short = media(1, 50 * 60);
		const right = media(2, 60 * 60);
		const leftProgram = contentProgram(10, 1);
		const rightProgram = contentProgram(11, 2);
		const daily = template([
			{
				programId: leftProgram.id,
				startSeconds: 0,
				boundary: { policy: 'favor-right', maxDriftSeconds: 15 * 60 },
			},
			{ programId: rightProgram.id, startSeconds: 60 * 60 },
		]);
		const result = generateTimeline(input([leftProgram, rightProgram], [short, right], daily));
		const primaries = result.segments.filter((entry) => entry.role === 'primary');
		expect(primaries[1]?.start).toBe(primaries[0]?.finish);
		expect(Date.parse(primaries[1]!.start) - Date.parse(primaries[0]!.start)).toBe(50 * 60 * 1_000);
	});

	it('uses Program-ordered filler, truncates a fallback, and never delays the next slot', () => {
		const primary = media(1, 47 * 60);
		const fillerShort = media(2, 10 * 60);
		const fillerLong = media(3, 20 * 60);
		const next = media(4, 60 * 60);
		const primaryProgram = contentProgram(10, 1);
		const fillerProgram = program(11, { type: 'content', source: { type: 'collection', libraryId: uuid(900), itemIds: [fillerShort.id, fillerLong.id], sort: { type: 'manual', itemIds: [fillerShort.id, fillerLong.id] } }, strategy: { type: 'sequential' } });
		const nextProgram = contentProgram(12, 4);
		const daily = template(
			[
				{ programId: primaryProgram.id, startSeconds: 0 },
				{ programId: nextProgram.id, startSeconds: 60 * 60 },
			],
			{ programId: fillerProgram.id, policy: 'best-fit-or-truncate' },
		);
		const result = generateTimeline(
			input(
				[primaryProgram, fillerProgram, nextProgram],
				[primary, fillerShort, fillerLong, next],
				daily,
			),
		);
		const filler = result.segments.filter((entry) => entry.role === 'filler');
		expect(filler.map((entry) => entry.mediaItemId)).toEqual([fillerShort.id, fillerLong.id]);
		expect(filler[1]).toMatchObject({ truncated: true, sourceFinishSeconds: 3 * 60 });
		const nextSegment = result.segments.find(
			(entry) => entry.role === 'primary' && entry.slotId === daily.slots[1]!.id,
		);
		expect(nextSegment?.start).toBe('2026-01-05T01:00:00Z');
		expect(result.proposedState.some((record) => record.consumerKey.startsWith('primary:'))).toBe(
			true,
		);
		expect(result.proposedState.some((record) => record.consumerKey.startsWith('filler:'))).toBe(
			true,
		);
	});

	it('skips missing durations with a diagnostic and preserves deterministic regeneration state', () => {
		const invalid = media(1, null);
		const valid = media(2, 60 * 60);
		const movies = contentProgram(10, [1, 2], 'shuffle');
		const daily = template([{ programId: movies.id, startSeconds: 0 }]);
		const state: SelectionStateRecord[] = [];
		const fixture = input([movies], [invalid, valid], daily, { state });
		const first = generateTimeline(fixture);
		const regenerated = generateTimeline(fixture);
		expect(first.issues.map((issue) => issue.code)).toContain('media-duration-missing');
		expect(first.segments).toEqual(regenerated.segments);
		expect(state).toEqual([]);
	});

	it('rejects catalog durations above the media scheduling limit', () => {
		const invalid = media(1, MAX_MEDIA_DURATION_MILLISECONDS / 1_000 + 1);
		const movies = contentProgram(10, 1);
		const daily = template([{ programId: movies.id, startSeconds: 0 }]);

		const result = generateTimeline(input([movies], [invalid], daily));

		expect(result.segments.every((segment) => segment.mediaItemId === null)).toBe(true);
		expect(result.issues).toEqual(expect.arrayContaining([
			expect.objectContaining({ code: 'media-duration-missing' }),
		]));
	});

	it('reports invalid multipart sequences separately from ordinary missing durations', () => {
		const invalid = media(1, null, { multipartStatus: 'incomplete' });
		const movies = contentProgram(10, 1);
		const daily = template([{ programId: movies.id, startSeconds: 0 }]);

		const result = generateTimeline(input([movies], [invalid], daily));

		expect(result.issues).toEqual(expect.arrayContaining([
			expect.objectContaining({ code: 'media-multipart-invalid' }),
		]));
	});

	it('resolves absorbed physical item IDs to their logical multipart item', () => {
		const logical = media(2, 60 * 60);
		const movies = contentProgram(10, 1);
		const daily = template([{ programId: movies.id, startSeconds: 0 }]);
		const fixture = input([movies], [logical], daily);
		fixture.catalog.mediaAliases = { [uuid(1)]: logical.id };

		const result = generateTimeline(fixture);

		expect(result.segments.find((segment) => segment.role === 'primary')?.mediaItemId)
			.toBe(logical.id);
		expect(result.issues.some((issue) => issue.code === 'source-reference-missing')).toBe(false);
	});

	it('orders music-video library queries by artist, album, disc, and track metadata', () => {
		const trackTwo = media(1, 6 * 60 * 60, {
			kind: 'music-video',
			title: 'Track 2',
			groupSortKey: 'artist a/album a',
			discNumber: 1,
			trackNumber: 2,
		});
		const trackOne = media(2, 6 * 60 * 60, {
			kind: 'music-video',
			title: 'Track 1',
			groupSortKey: 'artist a/album a',
			discNumber: 1,
			trackNumber: 1,
		});
		const laterAlbum = media(3, 6 * 60 * 60, {
			kind: 'music-video',
			title: 'Later Album',
			groupSortKey: 'artist a/album b',
			discNumber: 1,
			trackNumber: 1,
		});
		const videos = contentProgram(10, [1, 2, 3]);
		const daily = template([{ programId: videos.id, startSeconds: 0 }]);

		const result = generateTimeline(input([videos], [laterAlbum, trackTwo, trackOne], daily));

		expect(primaryTitles(result).slice(0, 3)).toEqual(['Track 1', 'Track 2', 'Later Album']);
	});

	it('continues an explicit collection when one selected item has been removed', () => {
		const surviving = media(2, 60 * 60);
		const collection = program(10, {
			type: 'content',
			source: {
				type: 'collection',
				libraryId: uuid(900),
				itemIds: [uuid(1), surviving.id],
				sort: { type: 'date-added', direction: 'asc' },
			},
			strategy: { type: 'sequential' },
		});
		const daily = template([{ programId: collection.id, startSeconds: 0 }]);

		const result = generateTimeline(input([collection], [surviving], daily));

		expect(
			result.segments
				.filter((segment) => segment.role === 'primary')
				.every((segment) => segment.mediaItemId === surviving.id),
		).toBe(true);
		expect(result.issues.find((issue) => issue.code === 'source-reference-missing')?.message)
			.toBe('1 selected item is no longer indexed.');
		expect(result.proposedState.length).toBeGreaterThan(0);
	});

	it.each(['asc', 'desc'] as const)('orders AI playback by indexed date (%s), independently of model order', direction => {
		const items = [media(1, 3600, { dateAddedAt: '2026-03-01', title: 'Newest' }),
			media(2, 3600, { dateAddedAt: '2026-01-01', title: 'Oldest' }),
			media(3, 3600, { dateAddedAt: '2026-02-01', title: 'Middle' })];
		const ai = program(10, { type: 'content', source: { type: 'ai', libraryId: uuid(900), prompt: 'Movies',
			itemIds: items.map(item => item.id), sort: { type: 'date-added', direction } }, strategy: { type: 'sequential' } });
		const daily = template([{ programId: ai.id, startSeconds: 0 }]);
		expect(primaryTitles(generateTimeline(input([ai], items, daily))).slice(0, 3))
			.toEqual(direction === 'asc' ? ['Oldest', 'Middle', 'Newest'] : ['Newest', 'Middle', 'Oldest']);
	});

	it('uses the selected-media sort for sequential collection playback', () => {
		const oldestAdded = media(1, 60 * 60, {
			title: 'Zulu',
			sortTitle: 'Zulu',
			year: null,
			releaseDate: null,
		});
		const middleAdded = media(2, 60 * 60, {
			title: 'Alpha Later',
			sortTitle: 'Alpha',
			year: 2001,
			releaseDate: '2001-06-01',
		});
		const newestAdded = media(3, 60 * 60, {
			title: 'Alpha Earlier',
			sortTitle: 'Alpha',
			year: 2001,
			releaseDate: null,
		});
		const items = [oldestAdded, middleAdded, newestAdded];
		const orderedTitles = (sort: SelectedMediaSort, excludedItemIds: string[] = []): string[] => {
			const collection = program(10, {
				type: 'content',
				source: {
					type: 'collection',
					libraryId: uuid(900),
					itemIds: items.map((item) => item.id),
					exclusions: { itemIds: excludedItemIds, groupIds: [] },
					additionBatches: [[oldestAdded.id], [middleAdded.id, newestAdded.id]],
					sort,
				},
				strategy: { type: 'sequential' },
			});
			const daily = template([{ programId: collection.id, startSeconds: 0 }]);
			return primaryTitles(generateTimeline(input([collection], items, daily))).slice(0, 3);
		};

		expect(orderedTitles({ type: 'date-added', direction: 'asc' }))
			.toEqual(['Zulu', 'Alpha Later', 'Alpha Earlier']);
		expect(orderedTitles({ type: 'date-added', direction: 'desc' }))
			.toEqual(['Alpha Later', 'Alpha Earlier', 'Zulu']);
		expect(orderedTitles({ type: 'name', direction: 'asc' }))
			.toEqual(['Alpha Later', 'Alpha Earlier', 'Zulu']);
		expect(orderedTitles({ type: 'release-date', direction: 'desc' }))
			.toEqual(['Alpha Later', 'Alpha Earlier', 'Zulu']);
		expect(orderedTitles({
			type: 'manual',
			itemIds: [newestAdded.id, oldestAdded.id, middleAdded.id],
		})).toEqual(['Alpha Earlier', 'Zulu', 'Alpha Later']);
		expect(orderedTitles({ type: 'manual', itemIds: [newestAdded.id, oldestAdded.id, middleAdded.id] }, [oldestAdded.id]).slice(0, 2))
			.toEqual(['Alpha Earlier', 'Alpha Later']);
	});

	it.each(['sequential', 'shuffle'] as const)(
		'skips excluded query members while continuing %s playback from a saved cursor',
		(strategy) => {
			const items = Array.from({ length: 7 }, (_, index) => media(index + 1, 6 * 3600));
			const original = contentProgram(10, [1, 2], strategy);
			if (original.config.type !== 'content' || original.config.source.type !== 'library-query') {
				throw new Error('Expected a library query');
			}
			const daily = template([{ programId: original.id, startSeconds: 0 }]);
			const first = generateTimeline(input([original], items, daily));
			const played = new Set(first.segments.map(segment => segment.mediaItemId));
			const upcoming = items.filter(item => !played.has(item.id));
			const excluded = upcoming[0]!;
			const edited: SchedulingProgram = { ...original, config: { ...original.config,
				source: { ...original.config.source, exclusions: { itemIds: [excluded.id], groupIds: [] } } } };
			const resumed = generateTimeline(input([edited], items, daily, { startDate: '2026-01-06', state: first.proposedState }));
			const primary = resumed.segments.filter(segment => segment.role === 'primary').map(segment => segment.mediaItemId);
			expect(new Set(primary.slice(0, 2))).toEqual(new Set(upcoming.slice(1).map(item => item.id)));
			expect(primary).not.toContain(excluded.id);
		},
	);

	it.each(['limited query', 'manual collection'] as const)('resumes a %s after the last aired item is excluded', mode => {
		const items = Array.from({ length: 7 }, (_, index) => media(index + 1, 6 * 3600));
		const ids = items.map(item => item.id);
		const source = mode === 'limited query'
			? { type: 'library-query' as const, libraryId: uuid(900), kinds: [], genres: [], itemLimit: 5 }
			: { type: 'collection' as const, libraryId: uuid(900), itemIds: ids, sort: { type: 'manual' as const, itemIds: [...ids].reverse() } };
		const original = program(10, { type: 'content', source, strategy: { type: 'sequential' } });
		const daily = template([{ programId: original.id, startSeconds: 0 }]);
		const first = generateTimeline(input([original], items, daily));
		const aired = first.segments.filter(segment => segment.role === 'primary').map(segment => segment.mediaItemId);
		const last = aired.at(-1)!;
		const edited = program(10, { type: 'content', strategy: { type: 'sequential' },
			source: { ...source, exclusions: { itemIds: [last], groupIds: [] } } });
		const resumed = generateTimeline(input([edited], items, daily, { startDate: '2026-01-06', state: first.proposedState }));
		const next = resumed.segments.filter(segment => segment.role === 'primary').map(segment => segment.mediaItemId);
		expect(aired).toEqual((mode === 'limited query' ? [1, 2, 3, 4] : [7, 6, 5, 4]).map(uuid));
		expect(next).toEqual((mode === 'limited query' ? [5, 6, 1, 2] : [3, 2, 1, 7]).map(uuid));
	});

	it('resumes after the canonical last aired item when an earlier collection item is excluded', () => {
		const items = Array.from({ length: 4 }, (_, index) => media(index + 1, SECONDS_PER_SCHEDULING_DAY / 2));
		const ids = items.map(item => item.id);
		const source = { type: 'collection' as const, libraryId: uuid(900), itemIds: ids,
			sort: { type: 'manual' as const, itemIds: ids } };
		const original = program(10, { type: 'content', source, strategy: { type: 'sequential' } });
		const daily = template([{ programId: original.id, startSeconds: 0 }]);
		const first = generateTimeline(input([original], items, daily));
		expect(primaryTitles(first)).toEqual(['Item 1', 'Item 2']);

		const catalog = input([original], items, daily).catalog;
		const canonical = { ...items[1]!, id: uuid(20) };
		const edited = program(10, { type: 'content', strategy: { type: 'sequential' },
			source: { ...source, exclusions: { itemIds: [ids[0]!], groupIds: [] } } });
		const resumed = generateTimeline(input([edited], items, daily, {
			startDate: '2026-01-06', state: first.proposedState,
			catalog: { ...catalog, media: [items[0]!, canonical, ...items.slice(2)], mediaAliases: { [ids[1]!]: canonical.id } },
		}));
		expect(primaryTitles(resumed)).toEqual(['Item 3', 'Item 4']);
	});

	it('wraps to the first query match when restored items push the cursor beyond the limit', () => {
		const items = Array.from({ length: 4 }, (_, index) => media(index + 1, SECONDS_PER_SCHEDULING_DAY));
		const source = { type: 'library-query' as const, libraryId: uuid(900), kinds: [], genres: [], itemLimit: 2 };
		const original = program(10, { type: 'content', strategy: { type: 'sequential' },
			source: { ...source, exclusions: { itemIds: items.slice(0, 2).map(item => item.id), groupIds: [] } } });
		const daily = template([{ programId: original.id, startSeconds: 0 }]);
		const first = generateTimeline(input([original], items, daily));
		expect(primaryTitles(first)).toEqual(['Item 3']);

		const edited = program(10, { type: 'content', source, strategy: { type: 'sequential' } });
		const resumed = generateTimeline(input([edited], items, daily, { startDate: '2026-01-06', state: first.proposedState }));
		expect(primaryTitles(resumed)).toEqual(['Item 1']);
	});

	it.each(['sequential', 'shuffle'] as const)(
		'preserves %s query playback when a rename saves explicit defaults',
		(strategy) => {
			const items = Array.from({ length: 5 }, (_, index) => media(index + 1, 6 * 3600));
			const original = contentProgram(10, [1, 2, 3, 4, 5], strategy);
			if (original.config.type !== 'content' || original.config.source.type !== 'library-query') {
				throw new Error('Expected a library query');
			}
			const daily = template([{ programId: original.id, startSeconds: 0 }]);
			const first = generateTimeline(input([original], items, daily));
			const expected = generateTimeline(input([original], items, daily, {
				startDate: '2026-01-06', state: first.proposedState,
			}));
			const edited: SchedulingProgram = {
				...original,
				name: 'Renamed program',
				config: {
					...original.config,
					source: {
						...original.config.source,
						...catalogProgramItemFilterSchema.parse(original.config.source),
						sort: { type: 'name', direction: 'asc' },
						itemLimit: null,
					},
				},
			};

			// Accept both legacy omitted-default and previously persisted explicit-default identities.
			for (const config of [original.config, edited.config]) {
				const state = first.proposedState.map((record) => ({
					...record, configFingerprint: stableJsonFingerprint(config),
				}));
				const continued = generateTimeline(input([edited], items, daily, {
					startDate: '2026-01-06', state,
				}));
				expect(primaryTitles(continued)).toEqual(primaryTitles(expected));
			}
		},
	);

	it('preserves a legacy sequential collection cursor after adding the default sort', () => {
		const items = [media(1, 60 * 60), media(2, 60 * 60), media(3, 60 * 60)];
		const collection = program(10, {
			type: 'content',
			source: {
				type: 'collection',
				libraryId: uuid(900),
				itemIds: items.map((item) => item.id),
				sort: { type: 'date-added', direction: 'asc' },
			},
			strategy: { type: 'sequential' },
		});
		const daily = template([{ programId: collection.id, startSeconds: 0 }]);
		const first = generateTimeline(input([collection], items, daily));
		const currentState = first.proposedState[0]!;
		const legacyConfig = {
			type: 'content',
			source: {
				type: 'collection',
				libraryId: uuid(900),
				itemIds: items.map((item) => item.id),
			},
			strategy: { type: 'sequential' },
		};
		const legacyState: SelectionStateRecord = {
			...currentState,
			configFingerprint: stableJsonFingerprint(legacyConfig),
			value: { type: 'sequential', nextIndex: 1, lastItemId: items[0]!.id },
		};

		const continued = generateTimeline(input([collection], items, daily, { state: [legacyState] }));

		expect(primaryTitles(continued)[0]).toBe(items[1]!.title);
	});

	it('migrates legacy set-strategy fingerprints without resetting their state', () => {
		const items = [
			media(1, SECONDS_PER_SCHEDULING_DAY),
			media(2, SECONDS_PER_SCHEDULING_DAY),
			media(3, SECONDS_PER_SCHEDULING_DAY),
		];
		const itemIds = [items[2]!.id, items[0]!.id, items[1]!.id];
		const daily = template([{ programId: uuid(10), startSeconds: 0 }]);

		for (const strategyType of ['random', 'weighted-random'] as const) {
			const strategy = { type: strategyType, seed: 'fixture' };
			const collection = program(10, {
				type: 'content',
				source: {
					type: 'collection',
					libraryId: uuid(900),
					itemIds,
					sort: { type: 'date-added', direction: 'asc' },
				},
				strategy,
			});
			const initialized = generateTimeline(input([collection], items, daily));
			const legacyConfig = {
				type: 'content',
				source: { type: 'collection', libraryId: uuid(900), itemIds },
				strategy,
			};
			const legacyFingerprint = stableJsonFingerprint(legacyConfig);
			const legacyState: SelectionStateRecord = {
				...initialized.proposedState[0]!,
				configFingerprint: legacyFingerprint,
				value: { type: strategyType, counter: 17, lastItemId: items[0]!.id },
			};

			const continued = generateTimeline(input([collection], items, daily, {
				state: [legacyState],
			}));
			const migrated = continued.proposedState[0]!;

			expect(migrated.value).toMatchObject({ type: strategyType, counter: 18 });
			expect(migrated.configFingerprint).not.toBe(legacyFingerprint);
		}

		const shuffleStrategy = { type: 'shuffle' as const, seed: 'fixture' };
		const shuffled = program(10, {
			type: 'content',
			source: {
				type: 'collection',
				libraryId: uuid(900),
				itemIds,
				sort: { type: 'date-added', direction: 'asc' },
			},
			strategy: shuffleStrategy,
		});
		const initialized = generateTimeline(input([shuffled], items, daily));
		const legacyFingerprint = stableJsonFingerprint({
			type: 'content',
			source: { type: 'collection', libraryId: uuid(900), itemIds },
			strategy: shuffleStrategy,
		});
		const legacyState: SelectionStateRecord = {
			...initialized.proposedState[0]!,
			configFingerprint: legacyFingerprint,
			value: {
				type: 'shuffle',
				cycle: 7,
				cycleItemIds: itemIds,
				remainingItemIds: itemIds.slice(1),
				lastItemId: itemIds[0]!,
			},
		};

		const continued = generateTimeline(input([shuffled], items, daily, { state: [legacyState] }));
		const migrated = continued.proposedState[0]!;

		expect(migrated.value).toMatchObject({ type: 'shuffle', cycle: 7 });
		expect(migrated.configFingerprint).not.toBe(legacyFingerprint);
	});

	it('uses available members without dropping temporarily unavailable collection members', () => {
		const firstUnavailable = media(1, 60 * 60, { availability: 'unconfirmed' });
		const available = media(2, 60 * 60);
		const secondUnavailable = media(3, 60 * 60, { availability: 'unconfirmed' });
		const collection = program(10, {
			type: 'content',
			source: {
				type: 'collection',
				libraryId: uuid(900),
				itemIds: [firstUnavailable.id, available.id, secondUnavailable.id],
				sort: { type: 'date-added', direction: 'asc' },
			},
			strategy: { type: 'sequential' },
		});
		const daily = template([{ programId: collection.id, startSeconds: 0 }]);

		const result = generateTimeline(input(
			[collection],
			[firstUnavailable, available, secondUnavailable],
			daily,
		));

		expect(
			result.segments
				.filter((segment) => segment.role === 'primary')
				.every((segment) => segment.mediaItemId === available.id),
		).toBe(true);
		expect(result.issues.find((issue) => issue.code === 'source-unavailable')?.message)
			.toBe('2 indexed items are temporarily unavailable.');
	});

	it('uses dead air without advancing state when an indexed source is temporarily unavailable', () => {
		const unavailable = media(1, 30 * 60, { availability: 'unconfirmed' });
		const movies = contentProgram(10, 1);
		const daily = template([{ programId: movies.id, startSeconds: 0 }]);

		const result = generateTimeline(input([movies], [unavailable], daily));

		expect(result.segments.every((segment) => segment.role === 'dead-air')).toBe(true);
		expect(result.issues.find((issue) => issue.code === 'source-unavailable')?.message)
			.toBe('1 indexed item is temporarily unavailable.');
		expect(result.proposedState).toHaveLength(0);
	});

	it('does not advance a composite sequence past a temporarily unavailable entry', () => {
		const unavailable = media(1, 30 * 60, { availability: 'unconfirmed' });
		const available = media(2, 30 * 60);
		const first = contentProgram(10, 1);
		const second = contentProgram(11, 2);
		const sequence = program(12, {
			type: 'sequence',
			entries: [
				{ id: uuid(701), programId: first.id, count: 1 },
				{ id: uuid(702), programId: second.id, count: 1 },
			],
			repeat: true,
		});
		const daily = template([{ programId: sequence.id, startSeconds: 0 }]);

		const result = generateTimeline(
			input([first, second, sequence], [unavailable, available], daily),
		);

		expect(result.segments.some((segment) => segment.mediaItemId === available.id)).toBe(false);
		expect(result.proposedState).toHaveLength(0);
	});

	it('uses real instants across DST and permits media to cross midnight', () => {
		const marathon = media(1, 24 * 3_600);
		const program = contentProgram(10, 1);
		const daily = template([
			{
				programId: program.id,
				startSeconds: 0,
				startEligibility: { type: 'allow-overrun' },
				boundary: { policy: 'finish-left', maxDriftSeconds: 2 * 3_600 },
			},
		]);
		const result = generateTimeline(
			input([program], [marathon], daily, {
				timeZone: 'America/Los_Angeles',
				startDate: '2026-03-08',
			}),
		);
		expect(result.segments[0]?.start).toBe('2026-03-08T08:00:00Z');
		expect(result.segments[0]?.finish).toBe('2026-03-09T08:00:00Z');
	});

	it('preserves measured millisecond duration across consecutive items', () => {
		const measured = media(1, 3_600.125);
		const movies = contentProgram(10, 1);
		const daily = template([{ programId: movies.id, startSeconds: 0 }]);
		const result = generateTimeline(input([movies], [measured], daily));

		expect(result.segments[0]?.finish).toContain('01:00:00.125');
		expect(result.segments[1]?.finish).toContain('02:00:00.25');
	});
});

it('captures nested program ancestry without changing selection state for presentation edits', () => {
	const leaf = contentProgram(10, [1, 2]);
	const sequence = program(12, { type: 'sequence', entries: [{ id: uuid(401), programId: leaf.id, count: 1 }], repeat: true });
	const daily = template([{ programId: sequence.id, startSeconds: 0 }]);
	const initial = input([leaf, sequence], [media(1, 3600), media(2, 3600)], daily);
	const before = generateTimeline(initial);
	expect(before.segments.filter((entry) => entry.role === 'primary').every((entry) => JSON.stringify(entry.programAncestry) === JSON.stringify([sequence.id, leaf.id]))).toBe(true);
	leaf.config.subtitlePreferences = { language: 'en', policy: 'forced' };
	leaf.config.graphicsAssignment = { mode: 'add', presetId: uuid(601) };
	const after = generateTimeline(initial);
	expect(after.proposedState).toEqual(before.proposedState);
	expect(primaryTitles(after)).toEqual(primaryTitles(before));
});

it.each([1, 2])('preserves sequence progress after presentation edits with entry count %i', (count) => {
	const a = contentProgram(10, 1);
	const b = contentProgram(11, 2);
	const sequence = program(12, { type: 'sequence', repeat: false, entries: [
		{ id: uuid(401), programId: a.id, count },
		{ id: uuid(402), programId: b.id, count: 1 },
	] });
	const daily = template([{ programId: sequence.id, startSeconds: 0 }]);
	const fixture = input([a, b, sequence], [media(1, SECONDS_PER_SCHEDULING_DAY), media(2, SECONDS_PER_SCHEDULING_DAY)], daily);
	let result = generateTimeline(fixture);
	expect(primaryTitles(result)).toEqual(['Item 1']);
	for (let day = 1; day <= count + 1; day += 1) {
		const continued = { ...fixture, startDate: `2026-01-${String(5 + day).padStart(2, '0')}`, state: result.proposedState };
		const baseline = generateTimeline(continued);
		sequence.config.subtitlePreferences = { language: day % 2 ? 'en' : 'fr', policy: 'forced' };
		sequence.config.graphicsAssignment = { mode: 'add', presetId: uuid(601 + day) };
		result = generateTimeline(continued);
		expect(primaryTitles(result)).toEqual(primaryTitles(baseline));
		expect(result.proposedState).toEqual(baseline.proposedState);
	}
	expect(primaryTitles(result)).toEqual([]);
});

it.each([1, 2])('preserves sequence progress after audio edits with entry count %i', (count) => {
	const a = contentProgram(10, 1);
	const b = contentProgram(11, 2);
	const sequence = program(12, { type: 'sequence', repeat: false, entries: [
		{ id: uuid(401), programId: a.id, count },
		{ id: uuid(402), programId: b.id, count: 1 },
	] });
	const daily = template([{ programId: sequence.id, startSeconds: 0 }]);
	const fixture = input([a, b, sequence], [media(1, SECONDS_PER_SCHEDULING_DAY), media(2, SECONDS_PER_SCHEDULING_DAY)], daily);
	let result = generateTimeline(fixture);
	expect(primaryTitles(result)).toEqual(['Item 1']);
	for (let day = 1; day <= count + 1; day += 1) {
		const continued = { ...fixture, startDate: `2026-01-${String(5 + day).padStart(2, '0')}`, state: result.proposedState };
		const baseline = generateTimeline(continued);
		sequence.config.audioPreferences = { language: day % 2 ? 'en' : 'fr', title: 'Original' };
		a.config.audioPreferences = { title: 'Surround' };
		result = generateTimeline(continued);
		expect(primaryTitles(result)).toEqual(primaryTitles(baseline));
		expect(result.proposedState).toEqual(baseline.proposedState);
	}
	expect(primaryTitles(result)).toEqual([]);
});

it('continues a random tail budget across midnight without restarting or resampling it', () => {
	const outgoing = contentProgram(10, 1);
	const tailProgram = contentProgram(11, 2);
	const unavailableFit = contentProgram(12, 3);
	const fallback = contentProgram(13, 4);
	const daily = template([
		{ programId: unavailableFit.id, startSeconds: 0 },
		{ programId: outgoing.id, startSeconds: 3600,
			boundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'favor-right', earlyStartMaxDriftSeconds: 3600 } },
	]);
	const options = input([outgoing, tailProgram, unavailableFit, fallback], [media(1, 22.5 * 3600), media(2, 20 * 60), media(3, 4 * 3600), media(4, 15 * 60)], daily);
	daily.defaultFiller = { programId: tailProgram.id, presetId: uuid(401), policy: 'next-fit-only' };
	options.catalog.fillerPresets = { [uuid(401)]: { budget: { type: 'random-count', minimum: 3, maximum: 3 } } };
	options.schedule.defaultFiller = { programId: fallback.id, policy: 'next-truncate' };
	const first = generateTimelineDetailed(options);
	expect(first.continuation).toMatchObject({ phase: 'tail', fillerProgress: { unit: 'count', remaining: 1 } });
	const continued = generateTimelineDetailed({ ...options, startDate: '2026-01-06', initialCursor: first.continuationAt,
		state: first.proposedState, initialContinuation: JSON.parse(JSON.stringify(first.continuation)) });
	const whole = generateTimelineDetailed({ ...options, days: 2 });
	expect([...first.segments, ...continued.segments]).toEqual(whole.segments);
	expect(continued.segments.filter(span => span.mediaItemId === uuid(2)).every(span => span.fillerStage === 'tail')).toBe(true);
	expect(continued.segments.filter(span => span.mediaItemId === uuid(4)).every(span => span.fillerStage === 'fallback')).toBe(true);
	expect(continued.proposedState.map(record => ({ ...record, updatedAt: '' }))).toEqual(whole.proposedState.map(record => ({ ...record, updatedAt: '' })));
});

it('checkpoints fallback progress independently when an exhausted tail hands off to unavailable fallback', () => {
	const outgoing = contentProgram(10, 1);
	const tailProgram = contentProgram(11, 2);
	const unavailableFit = contentProgram(12, 3);
	const fallback = contentProgram(13, 4);
	const fallbackMedia = media(4, 15 * 60, { availability: 'unconfirmed' });
	const daily = template([
		{ programId: unavailableFit.id, startSeconds: 0 },
		{ programId: outgoing.id, startSeconds: 3600,
			boundary: { policy: 'finish-left', maxDriftSeconds: 0, fallback: 'favor-right', earlyStartMaxDriftSeconds: 3600 } },
	]);
	const options = input(
		[outgoing, tailProgram, unavailableFit, fallback],
		[media(1, 22.5 * 3600), media(2, 20 * 60), media(3, 4 * 3600), fallbackMedia],
		daily,
	);
	daily.defaultFiller = { programId: tailProgram.id, presetId: uuid(401), policy: 'next-fit-only' };
	options.catalog.fillerPresets = { [uuid(401)]: { budget: { type: 'count', count: 1 } } };
	options.schedule.defaultFiller = { programId: fallback.id, policy: 'next-truncate' };
	const first = generateTimelineDetailed(options);
	expect(first.continuation).toMatchObject({ phase: 'fallback', fillerProgress: { unit: 'seconds' } });
	expect(first.continuation!.fillerProgress!.remaining).toBeGreaterThan(0);

	fallbackMedia.availability = 'available';
	const continued = generateTimelineDetailed({ ...options, startDate: '2026-01-06', initialCursor: first.continuationAt,
		state: first.proposedState, initialContinuation: JSON.parse(JSON.stringify(first.continuation)) });
	expect(continued.segments.slice(0, 4).map(entry => entry.mediaItemId)).toEqual(Array(4).fill(fallbackMedia.id));
	expect(continued.segments.slice(0, 4).map(entry => entry.fillerStage)).toEqual(Array(4).fill('fallback'));
	expect(continued.segments[0]!.start).toBe('2026-01-06T00:00:00Z');
	expect(continued.segments[3]!.finish).toBe('2026-01-06T01:00:00Z');
});

function slotRollFixture() {
	const videos = program(10, { type: 'content', source: {
		type: 'collection', libraryId: uuid(900), itemIds: [1, 2, 3, 4, 5].map(uuid), sort: { type: 'name', direction: 'asc' },
	}, strategy: { type: 'sequential' } });
	const opener = contentProgram(11, 6);
	const closer = contentProgram(12, 7);
	const pad = contentProgram(13, 8);
	const daily = template([
		{ programId: null, startSeconds: 0, filler: { mode: 'disabled' } },
		{ programId: videos.id, startSeconds: 15 * 3600 },
		{ programId: null, startSeconds: 18 * 3600, filler: { mode: 'disabled' } },
	]);
	const args = input([videos, opener, closer, pad], [
		...Array.from({ length: 5 }, (_, index) => media(index + 1, 2_400)),
		media(6, 60), media(7, 60), media(8, 1_200),
	], daily);
	const pre = { ...defaultFillerAssignment('pre-roll', opener.id), frequency: 'once-per-slot' as const };
	const post = { ...defaultFillerAssignment('post-roll', closer.id), frequency: 'once-per-slot' as const };
	daily.defaultPreRoll = pre;
	daily.defaultPostRoll = post;
	args.catalog.fillerPresets = { [pre.presetId]: { budget: { type: 'count', count: 1 } },
		[post.presetId]: { budget: { type: 'count', count: 1 } } };
	return { args, daily, videos, opener, closer, pad, pre, post, slot: daily.slots[1]! };
}

describe('once-per-slot rolls', () => {
	it('reserves the 6 PM handoff and covers the gap ahead of the outro with tail and fallback', () => {
		const { args, daily, videos, pad, post, slot } = slotRollFixture();
		slot.startEligibility = { type: 'allow-overrun' };
		daily.boundaries[1] = { ...daily.boundaries[1]!, policy: 'finish-left', maxDriftSeconds: null };
		const tailPresetId = uuid(400);
		args.catalog.fillerPresets![tailPresetId] = { budget: { type: 'duration', seconds: 120, policy: 'next-truncate' } };
		slot.filler = { mode: 'configured', config: { programId: pad.id, policy: 'next-truncate', presetId: tailPresetId } };
		args.schedule.defaultFiller = { programId: pad.id, policy: 'next-truncate' };

		const result = generateTimelineDetailed(args);
		const segments = result.segments.filter(segment => segment.slotId === slot.id);
		expect(segments.map(segment => [segment.fillerStage ?? segment.role, segment.start.slice(11), segment.finish.slice(11)])).toEqual([
			['pre-roll', '15:00:00Z', '15:01:00Z'],
			['primary', '15:01:00Z', '15:41:00Z'],
			['primary', '15:41:00Z', '16:21:00Z'],
			['primary', '16:21:00Z', '17:01:00Z'],
			['primary', '17:01:00Z', '17:41:00Z'],
			['tail', '17:41:00Z', '17:43:00Z'],
			['fallback', '17:43:00Z', '17:59:00Z'],
			['post-roll', '17:59:00Z', '18:00:00Z'],
		]);
		expect(segments.at(-1)).toMatchObject({ fillerPresetId: post.presetId, truncated: false });
		expect(result.guideOccurrences.find(occurrence => occurrence.slotId === slot.id)).toMatchObject({
			primaryStart: segments[1]!.start, primaryFinish: segments[4]!.finish, playbackComplete: true,
		});
		expect(result.proposedState.find(record => record.consumerKey.endsWith(videos.id))?.value)
			.toMatchObject({ lastItemId: uuid(4) });
	});

	it.each(['pre-roll', 'post-roll'] as const)('configures %s independently from the other roll', stage => {
		const { args, daily, pre, post, slot } = slotRollFixture();
		args.schedule.defaultPreRoll = daily.defaultPreRoll = { ...pre, frequency: 'per-item' };
		args.schedule.defaultPostRoll = daily.defaultPostRoll = { programId: post.programId, presetId: post.presetId };
		if (stage === 'pre-roll') {
			slot.preRoll = { mode: 'configured', config: pre };
		}
		else {
			slot.postRoll = { mode: 'configured', config: post };
		}
		const segments = generateTimeline(args).segments.filter(segment => segment.slotId === slot.id);
		const other = stage === 'pre-roll' ? 'post-roll' : 'pre-roll';
		expect(segments.filter(segment => segment.fillerStage === stage)).toHaveLength(1);
		expect(segments.filter(segment => segment.fillerStage === other)).toHaveLength(4);
		expect(segments.find(segment => segment.fillerStage === other)?.airing).toBeTruthy();
	});

	it.each([true, false])('discards bookends and keeps filler cursors untouched when primary playable is %s', playable => {
		const { args, daily, videos, opener, closer, slot } = slotRollFixture();
		daily.slots[2]!.startSeconds = daily.boundaries[1]!.targetSeconds = 15 * 3600 + 2_400;
		if (!playable) {
			args.catalog.media.slice(0, 5).forEach(item => {
				item.durationSeconds = null;
			});
		}

		const result = generateTimelineDetailed(args);
		const segments = result.segments.filter(segment => segment.slotId === slot.id);
		expect(segments.map(segment => segment.role)).toEqual([playable ? 'primary' : 'dead-air']);
		expect(result.issues.some(issue => issue.code === 'slot-roll-skipped')).toBe(playable);
		expect(result.proposedState.some(record => [opener.id, closer.id].includes(record.consumerKey.split(':').at(-1)!))).toBe(false);
		expect(result.proposedState.some(record => record.consumerKey.endsWith(videos.id))).toBe(playable);
	});

	it('keeps boundary drift when a whole-clip outro cannot fit and respects shortfall tolerance', () => {
		const { args, daily, post, slot } = slotRollFixture();
		daily.defaultPreRoll = null;
		slot.startEligibility = { type: 'allow-overrun' };
		daily.boundaries[1] = { ...daily.boundaries[1]!, policy: 'finish-left', maxDriftSeconds: null };
		args.catalog.media.find(item => item.id === uuid(7))!.durationSeconds = 10_801;
		for (const threshold of [0, 100]) {
			const result = generateTimelineDetailed({ ...args, fillerShortfallWarningThresholdPercent: threshold });
			const segments = result.segments.filter(segment => segment.slotId === slot.id);
			expect(segments.at(-1)?.finish).toBe('2026-01-05T18:20:00Z');
			expect(segments.some(segment => segment.fillerPresetId === post.presetId)).toBe(false);
			expect(result.issues.some(issue => issue.code === 'slot-roll-shortfall')).toBe(threshold === 100);
		}
	});

	it('reserves one clock interval and truncates the primary at its start when allowed', () => {
		const { args, daily, post, slot } = slotRollFixture();
		daily.defaultPreRoll = null;
		slot.startEligibility = { type: 'allow-truncate' };
		args.catalog.fillerPresets![post.presetId]!.budget = { type: 'pad', minutes: 5, policy: 'next-truncate' };
		const result = generateTimeline(args);
		const segments = result.segments.filter(segment => segment.slotId === slot.id);
		expect(segments.filter(segment => segment.fillerStage === 'post-roll')).toHaveLength(5);
		expect(segments.find(segment => segment.fillerStage === 'post-roll')?.start).toBe('2026-01-05T17:55:00Z');
		expect(segments.findLast(segment => segment.role === 'primary')).toMatchObject({ finish: '2026-01-05T17:55:00Z', truncated: true });
		expect(segments.at(-1)?.finish).toBe('2026-01-05T18:00:00Z');
	});

	it('bookends each base interval when another layer takes the channel for an hour', () => {
		const { args, daily, videos } = slotRollFixture();
		const overlay = template([{ programId: videos.id, startSeconds: 0, startEligibility: { type: 'allow-truncate' } }], null, 101);
		args.templates = [daily, overlay];
		args.schedule.layers = [{
			id: uuid(500), templateId: overlay.id, programId: null,
			predicate: { type: 'time-range', startSeconds: 16 * 3600, endSeconds: 17 * 3600, negated: false },
			entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' },
			exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left' },
		}];
		const rolls = generateTimeline(args).segments.filter(segment => segment.fillerStage);
		expect(rolls.map(segment => [segment.fillerStage, segment.start.slice(11), segment.finish.slice(11)])).toEqual([
			['pre-roll', '15:00:00Z', '15:01:00Z'], ['post-roll', '15:59:00Z', '16:00:00Z'],
			['pre-roll', '17:00:00Z', '17:01:00Z'], ['post-roll', '17:59:00Z', '18:00:00Z'],
		]);
	});

	it('restores the exact remaining schedule from inside the intro, primary, tail, and outro', () => {
		const { args, pre, post, pad, slot } = slotRollFixture();
		args.catalog.fillerPresets![pre.presetId]!.budget = { type: 'count', count: 2 };
		args.catalog.fillerPresets![post.presetId]!.budget = { type: 'random-count', minimum: 2, maximum: 3 };
		args.schedule.defaultFiller = { programId: pad.id, policy: 'next-truncate' };
		const full = generateTimelineDetailed(args);
		const state = new Map<string, SelectionStateRecord>();
		const phases = new Set<string>();
		for (const [index, transition] of full.stateTransitions.entries()) {
			for (const record of transition.stateDelta) {
				state.set(record.consumerKey, record);
			}
			const { continuation } = transition;
			if (continuation?.slotId !== slot.id || phases.has(continuation.phase)) {
				continue;
			}
			phases.add(continuation.phase);
			const rest = generateTimelineDetailed({ ...args, state: [...state.values()],
				initialCursor: continuation.at, initialContinuation: continuation });
			expect(rest.segments.filter(segment => segment.slotId === slot.id)).toEqual(
				full.segments.slice(index + 1).filter(segment => segment.slotId === slot.id),
			);
		}
		expect(phases).toEqual(new Set(['intro', 'primary', 'fallback', 'outro']));
		const rebuilt = generateTimelineDetailed({ ...args, initialCursor: '2026-01-05T15:10:00Z' });
		expect(rebuilt.segments.some(segment => segment.fillerStage === 'pre-roll')).toBe(false);
		expect(rebuilt.segments.filter(segment => segment.fillerStage === 'post-roll').at(-1)?.finish)
			.toBe('2026-01-05T18:00:00Z');
	});
});

it('continues an early-started intro across the rolling window without losing its reserved outro', () => {
	const video = contentProgram(10, 1);
	const evening = contentProgram(11, 2);
	const bumper = contentProgram(12, 3);
	const daily = template([
		{ programId: video.id, startSeconds: 0 },
		{ programId: evening.id, startSeconds: 3600, boundary: { policy: 'finish-left', maxDriftSeconds: 0,
			fallback: 'favor-right', earlyStartMaxDriftSeconds: 300 } },
	]);
	const pre = { ...defaultFillerAssignment('pre-roll', bumper.id), frequency: 'once-per-slot' as const };
	const post = { ...defaultFillerAssignment('post-roll', bumper.id), frequency: 'once-per-slot' as const };
	daily.slots[0]!.preRoll = { mode: 'configured', config: pre };
	daily.slots[0]!.postRoll = { mode: 'configured', config: post };
	const args = input([video, evening, bumper], [media(1, 900), media(2, 22 * 3600 + 58 * 60), media(3, 180)], daily);
	args.catalog.fillerPresets = { [pre.presetId]: { budget: { type: 'count', count: 2 } }, [post.presetId]: { budget: { type: 'count', count: 1 } } };

	const first = generateTimelineDetailed(args);
	expect(first.segments.at(-1)).toMatchObject({ fillerStage: 'pre-roll', start: '2026-01-05T23:58:00Z', finish: '2026-01-06T00:01:00Z' });
	expect(first.continuation).toMatchObject({ phase: 'intro', fillerProgress: { unit: 'count', remaining: 1 },
		slotOutro: { start: '2026-01-06T00:57:00Z' } });
	const continued = generateTimelineDetailed({ ...args, startDate: '2026-01-06', initialCursor: first.continuationAt,
		initialContinuation: first.continuation, state: first.proposedState });
	expect(continued.segments[0]).toMatchObject({ fillerStage: 'pre-roll', start: '2026-01-06T00:01:00Z', finish: '2026-01-06T00:04:00Z' });
	const whole = generateTimelineDetailed({ ...args, days: 2 });
	expect([...first.segments, ...continued.segments]).toEqual(whole.segments);
});

it.each([
	{ initialOverlap: '15:00', resumedOverlap: '15:00' },
	{ initialOverlap: '17:59', resumedOverlap: '17:59' },
	{ initialOverlap: '15:00', resumedOverlap: '17:59' },
])('keeps a fitting outro with overlaps at $initialOverlap during planning and $resumedOverlap during recovery', ({ initialOverlap, resumedOverlap }) => {
	const { args, daily, closer, slot } = slotRollFixture();
	daily.defaultPreRoll = null;
	closer.config = { type: 'content', source: {
		type: 'collection', libraryId: uuid(900), itemIds: [uuid(7), uuid(8)], sort: { type: 'name', direction: 'asc' },
	}, strategy: { type: 'shuffle', seed: 'closing' } };
	args.catalog.media.find(item => item.id === uuid(8))!.durationSeconds = 11_000;
	const occupied = (time: string) => {
		const overlap = new Date(`2026-01-05T${time}:00Z`);
		return [{ mediaItemId: uuid(7), start: overlap.toISOString(), finish: new Date(+overlap + 60_000).toISOString() }];
	};
	args.occupiedMedia = occupied(initialOverlap);

	const result = generateTimelineDetailed(args);
	const closing = result.segments.find(segment => segment.slotId === slot.id && segment.fillerStage === 'post-roll');
	expect(closing).toMatchObject({ mediaItemId: uuid(7), start: '2026-01-05T17:59:00Z', finish: '2026-01-05T18:00:00Z' });

	const cut = result.segments.findLastIndex(segment => segment.slotId === slot.id && segment.role === 'primary');
	const state = new Map(result.stateTransitions.slice(0, cut + 1).flatMap(transition =>
		transition.stateDelta.map(record => [record.consumerKey, record] as const)));
	const resumed = generateTimelineDetailed({ ...args, state: [...state.values()], occupiedMedia: occupied(resumedOverlap),
		initialCursor: result.segments[cut]!.finish, initialContinuation: result.stateTransitions[cut]!.continuation ?? null });
	expect(resumed.segments.find(segment => segment.fillerStage === 'post-roll')).toEqual(closing);
});

it('prefers a nonconflicting outro at the actual handoff when a same-length clip fits', () => {
	const { args, daily, closer, slot } = slotRollFixture();
	daily.defaultPreRoll = null;
	closer.config = { type: 'content', source: {
		type: 'collection', libraryId: uuid(900), itemIds: [uuid(7), uuid(8)], sort: { type: 'name', direction: 'asc' },
	}, strategy: { type: 'shuffle', seed: 'closing' } };
	args.catalog.media.find(item => item.id === uuid(8))!.durationSeconds = 60;
	const initial = generateTimeline(args).segments.find(segment => segment.slotId === slot.id && segment.fillerStage === 'post-roll')!;
	args.occupiedMedia = [{ mediaItemId: initial.mediaItemId!, start: initial.start, finish: initial.finish }];
	const replacement = generateTimeline(args).segments.find(segment => segment.slotId === slot.id && segment.fillerStage === 'post-roll');
	expect(replacement).toMatchObject({ start: initial.start, finish: initial.finish });
	expect(replacement?.mediaItemId).not.toBe(initial.mediaItemId);
});

it('uses retained primary playback only for the matching slot when spring-forward slots share an instant', () => {
	const { args, videos, post } = slotRollFixture();
	const daily = template([
		{ programId: null, startSeconds: 0, filler: { mode: 'disabled' } },
		{ programId: videos.id, startSeconds: 2 * 3600 },
		{ programId: videos.id, startSeconds: 3 * 3600 },
		{ programId: null, startSeconds: 4 * 3600, filler: { mode: 'disabled' } },
	]);
	daily.defaultPostRoll = post;
	args.template = daily;
	args.schedule.defaultTemplateId = daily.id;
	args.startDate = '2026-03-08';
	args.timeZone = 'America/Los_Angeles';
	const full = generateTimelineDetailed(args);
	const cut = full.segments.findIndex(segment => segment.role === 'primary');
	const { at, date, templateId, slotId, scheduleLayerId, intervalStart, intervalEnd, hadPrimary } = full.stateTransitions[cut]!.continuation!;
	const input = { ...args, initialCursor: at, initialContinuation: { at, date, templateId, slotId, scheduleLayerId, intervalStart, intervalEnd, hadPrimary },
		state: full.stateTransitions[cut]!.stateDelta };
	expect(generateTimeline(input).segments.find(segment => segment.fillerStage === 'post-roll')).toMatchObject({
		slotId: daily.slots[2]!.id, start: '2026-03-08T10:59:00Z', finish: '2026-03-08T11:00:00Z',
	});

	daily.slots[3]!.startSeconds += 60;
	daily.boundaries[2]!.targetSeconds += 60;
	expect(generateTimeline(input).segments.some(segment => segment.fillerStage === 'post-roll')).toBe(false);
});
