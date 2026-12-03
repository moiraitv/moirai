import { SettingsRepository } from '@server/repository/settings.js';
import { EpgService } from '@server/guide/epg.js';
import { DatabaseJobReader } from '@server/scheduling/database-jobs.js';
import { buildEtvPlayoutFiles } from '@server/playback/playout-output.js';
import { Temporal } from '@js-temporal/polyfill';
import { applyMaterializationWrite } from '@server/scheduling/materialization-writes.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
	BUILTIN_GUIDE_TEMPLATE, defaultFillerAssignment, programCreateSchema, channelCreateSchema, channelScheduleDraftPreviewSchema, quickChannelSetupCreateSchema, scheduleTemplateCreateSchema, timelineDraftPreviewSchema,
	guideTemplatePreviewResultSchema, mergeProgramMetadata, SECONDS_PER_SCHEDULING_DAY, segmentFadePresetIds, type ScheduleGuide,
} from '@moirai/shared';
import { timelinePreviewSchema, quickChannelSetupPreviewResultSchema } from '@moirai/shared/api-contracts';
import { createDatabase } from '@server/db/index.js';
import { openReadOnlyDatabase } from '@server/db/read-only.js';
import { guideTimelinePreview } from '@server/guide/preview.js';
import { materializeScheduleGuide } from '@server/guide/schedule-guide.js';
import { Repository } from '@server/repository/index.js';
import { SchedulingRepository } from '@server/repository/scheduling.js';
import { schedulingRootProgramIds } from '@server/scheduling/catalog.js';
import { resolveProgramSchedule } from '@server/scheduling/direct-program-templates.js';
import { generateTimelineDetailed } from '@server/scheduling/engine.js';
import { PreviewExecutor, type PreviewRequest } from '@server/scheduling/preview.js';
import { schedulingRead } from '@server/scheduling/read-jobs.js';
import { TimelineMaterializer } from '@server/scheduling/timeline-materializer.js';
import { schedulingProgramStatuses } from '@server/scheduling/status.js';
import { SchedulingQueueFullError, SchedulingWorkerPool } from '@server/scheduling/worker-pool.js';
import { publicError } from '@server/routes/public-errors.js';
import { fixture } from '../semantic/fixtures.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

async function setup() {
	const f = await fixture();
	cleanups.push(() => f.close());
	f.database.sqlite.exec('UPDATE media_items SET duration_seconds=21600, duration_milliseconds=21600000');
	f.repository.invalidateSchedulingCatalog();
	const workers = new SchedulingWorkerPool(1, 4, { db: f.database.db, repository: f.repository });
	cleanups.push(() => workers.close());
	return { ...f, workers };
}

async function template(f: Awaited<ReturnType<typeof setup>>, programId: string | null, name = 'Daily') {
	const slotId = randomUUID();
	return f.repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({ name,
		slots: [{ id: slotId, programId, startSeconds: 0, ...(programId === null ? { filler: { mode: 'disabled' } } : {}) }],
		boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId, targetSeconds: SECONDS_PER_SCHEDULING_DAY }],
	}));
}

function quick(f: Awaited<ReturnType<typeof setup>>): Extract<PreviewRequest, { kind: 'quick' }> {
	return { kind: 'quick', timeZone: 'UTC', startDate: '2026-09-19', maxExplicitMediaItems: 5_000,
		input: quickChannelSetupCreateSchema.parse({ scenario: 'movies', libraryId: f.library.id,
			programName: 'Movies', source: { type: 'library-query', genres: [] }, strategy: { type: 'sequential' },
			channel: { number: '2', name: 'Movies' } }),
	};
}

async function channel(f: Awaited<ReturnType<typeof setup>>, programId = f.source.id) {
	const base = await template(f, programId);
	return { kind: 'channel' as const, timeZone: 'UTC', input: channelScheduleDraftPreviewSchema.parse({
		channelId: f.channel.id, startDate: '2026-09-19', days: 1,
		schedule: { defaultTemplateId: base.id, layers: [] },
	}) };
}

it('matches independent generation for semantic programs, conditional layers, and filler without writes', async () => {
	const f = await setup();
	await f.embeddings();
	f.repository.invalidateSchedulingCatalog();
	const request = await channel(f, f.program.id);
	const layer = await template(f, f.source.id, 'Override');
	request.input.schedule.layers.push({
		id: randomUUID(), templateId: layer.id, programId: null,
		predicate: { type: 'time-range', startSeconds: 3600, endSeconds: 7200, negated: false },
		entryBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left', earlyStartMaxDriftSeconds: 0 },
		exitBoundary: { policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left', earlyStartMaxDriftSeconds: 0 },
	});
	request.input.schedule.defaultFiller = { programId: f.source.id, policy: 'best-fit-or-truncate' };
	const templates = await f.repository.listScheduleTemplates();
	const programs = await f.repository.listPrograms();
	const catalog = await f.repository.getSchedulingCatalog(programs, schedulingRootProgramIds(templates, [{ ...request.input.schedule, channelId: f.channel.id, createdAt: '', updatedAt: '' }]));
	const base = templates.find((item) => item.id === request.input.schedule.defaultTemplateId)!;
	const generated = generateTimelineDetailed({ channelId: f.channel.id, timeZone: request.timeZone,
		startDate: request.input.startDate, days: 1, schedule: { ...request.input.schedule, channelId: f.channel.id,
			createdAt: base.createdAt, updatedAt: base.updatedAt }, template: base, templates, programs, catalog, state: [] });
	const expected = guideTimelinePreview(generated, templates, programs);
	const before = f.database.sqlite.serialize();
	const result = await f.workers.preview(request);
	expect(result).toEqual(expected);
	expect(result.segments.some((segment) => segment.scheduleLayerId !== null)).toBe(true);
	expect(result.segments.some((segment) => segment.role === 'filler')).toBe(true);
	expect(f.database.sqlite.serialize()).toEqual(before);
}, 20_000);

it('saves and previews direct programs in base and conditional layers without creating templates', async () => {
	const f = await setup();
	const special = await f.repository.createProgram({ name: 'Special', config: {
		type: 'content', source: { type: 'item', itemId: f.ids[1]! }, strategy: { type: 'sequential' },
	} });
	const layerId = randomUUID();
	const schedule = channelScheduleDraftPreviewSchema.parse({ channelId: f.channel.id,
		startDate: '2026-09-19', days: 1, schedule: {
			defaultProgramId: f.source.id,
			layers: [{ id: layerId, programId: special.id,
				predicate: { type: 'time-range', startSeconds: 3600, endSeconds: 7200, negated: false } }],
		} }).schedule;
	await f.repository.setChannelSchedule(f.channel.id, schedule);
	const saved = (await f.repository.getChannelSchedule(f.channel.id))!;
	const before = await f.repository.listScheduleTemplates();
	const preview = await f.workers.preview({ kind: 'channel', timeZone: 'UTC', input: {
		channelId: f.channel.id, startDate: '2026-09-19', days: 1, schedule,
	} });
	const guide = await materializeScheduleGuide(f.repository, 'UTC', '2026-09-19', 1);
	const persisted = await schedulingRead(f.repository, { kind: 'persisted', id: f.channel.id,
		input: { startDate: '2026-09-19', days: 1 }, timeZone: 'UTC' });
	const again = await f.workers.preview({ kind: 'channel', timeZone: 'UTC', input: {
		channelId: f.channel.id, startDate: '2026-09-19', days: 1,
		schedule: channelScheduleDraftPreviewSchema.parse({
			channelId: f.channel.id, startDate: '2026-09-19', days: 1, schedule: saved,
		}).schedule,
	} });
	expect(saved).toMatchObject({ defaultTemplateId: null, defaultProgramId: f.source.id,
		layers: [{ templateId: null, programId: special.id }] });
	const virtual = resolveProgramSchedule(f.channel.id, saved, [], [f.source, special]);
	expect(virtual.template?.slots[0]?.programId).toBe(f.source.id);
	expect(virtual.templates.map((template) => template.slots[0]?.programId)).toEqual([f.source.id, special.id]);
	expect(preview.segments.some((segment) => segment.scheduleLayerId === layerId)).toBe(true);
	expect(preview.segments.some((segment) => segment.scheduleLayerId === null)).toBe(true);
	expect(new Set(preview.segments.map((segment) => segment.templateId)).size).toBe(2);
	expect(again.segments.map((segment) => segment.templateId)).toEqual(preview.segments.map((segment) => segment.templateId));
	expect(again.proposedState.map((state) => state.consumerKey)).toEqual(
		preview.proposedState.map((state) => state.consumerKey),
	);
	expect(guide.guide.channels[0]?.preview.segments).toEqual(preview.segments);
	expect(JSON.parse(persisted.body).segments).toEqual(preview.segments);
	expect(await f.repository.listScheduleTemplates()).toEqual(before);
	await expect(f.repository.deleteProgram(special.id)).rejects.toThrow('still referenced');
	await expect(f.repository.setChannelSchedule(f.channel.id, {
		defaultTemplateId: null, defaultProgramId: randomUUID(), layers: [], defaultFiller: null,
	})).rejects.toThrow('does not exist');
}, 20_000);

it('rejects a draft with a missing base program even when a conditional program exists', async () => {
	const f = await setup();
	const layerId = randomUUID();
	const schedule = channelScheduleDraftPreviewSchema.parse({
		channelId: f.channel.id, startDate: '2026-09-19', days: 1,
		schedule: { defaultProgramId: randomUUID(), layers: [{ id: layerId, programId: f.source.id,
			predicate: { type: 'weekdays', values: [6], negated: false } }] },
	}).schedule;
	expect(() => resolveProgramSchedule(f.channel.id, schedule, [], [f.source]))
		.toThrow('Direct schedule program');
	await expect(f.workers.preview({ kind: 'channel', timeZone: 'UTC', input: {
		channelId: f.channel.id, startDate: '2026-09-19', days: 1, schedule,
	} })).rejects.toThrow('Direct schedule program');
}, 20_000);

it('uses cached markers in channel and template previews with the appropriate inheritance', async () => {
	const f = await setup();
	const [item] = f.repository.introCreditMarkers.media([f.ids[0]!]);
	f.repository.introCreditMarkers.store(item!, 'intro', 'introdb.app', [{ start: 0, end: 25 }]);
	f.repository.introCreditMarkers.store(item!, 'credits', 'introdb.app', [{ start: 21550, end: 21600 }]);
	await f.repository.updateChannel(f.channel.id, { introCreditSkipping: { intro: 'skip' } });
	const request = await channel(f);
	const draft = (await f.repository.getScheduleTemplate(request.input.schedule.defaultTemplateId!))!;
	const saved = await f.repository.setChannelSchedule(f.channel.id, { ...request.input.schedule, introCreditSkipping: { credits: 'skip' } });
	request.input = channelScheduleDraftPreviewSchema.parse({ ...request.input, schedule: saved });
	const firstPrimary = (preview: { segments: Array<{ role: string; sourceStartSeconds: number; sourceFinishSeconds: number | null }> }) => {
		const segment = preview.segments.find(item => item.role === 'primary')!;
		return [segment.sourceStartSeconds, segment.sourceFinishSeconds];
	};
	const templateRequest = timelineDraftPreviewSchema.parse({ startDate: request.input.startDate, days: 1, template: draft });
	const scoped = await schedulingRead(f.repository, { kind: 'template', timeZone: 'UTC',
		input: { ...templateRequest, channelId: f.channel.id } });
	const standalone = await schedulingRead(f.repository, { kind: 'template', timeZone: 'UTC', input: templateRequest });
	const persisted = await schedulingRead(f.repository, { kind: 'persisted', timeZone: 'UTC',
		id: f.channel.id, input: { startDate: request.input.startDate, days: 1 } });
	expect(firstPrimary(await f.workers.preview(request))).toEqual([25, 21550]);
	expect(firstPrimary(JSON.parse(scoped.body))).toEqual([25, 21550]);
	expect(firstPrimary(JSON.parse(persisted.body))).toEqual([25, 21550]);
	expect(firstPrimary(JSON.parse(standalone.body))).toEqual([0, 21600]);

	request.input.schedule = { ...request.input.schedule, defaultTemplateId: null, defaultProgramId: f.source.id };
	expect(firstPrimary(await f.workers.preview(request))).toEqual([25, 21550]);

	const special = await template(f, f.source.id, 'Conditional');
	await f.repository.updateScheduleTemplate(special.id, { introCreditSkipping: { intro: 'play' } });
	const layerId = randomUUID();
	request.input.schedule = channelScheduleDraftPreviewSchema.parse({ ...request.input, schedule: {
		...saved, layers: [{ id: layerId, templateId: special.id,
			predicate: { type: 'time-range', startSeconds: 21600, endSeconds: 43200, negated: false } }],
	} }).schedule;
	const layered = await f.workers.preview(request);
	expect(firstPrimary({ segments: layered.segments.filter(segment => segment.scheduleLayerId === layerId) })).toEqual([0, 21550]);
}, 20_000);

it('keeps explicit slot choices on legacy saves and lets newer clients restore inheritance', async () => {
	const f = await setup();
	const daily = await template(f, f.source.id);
	const [slot] = daily.slots;
	const update = (fields: Partial<typeof slot>) => f.repository.updateScheduleTemplate(daily.id, { slots: [{ ...slot!, ...fields }] });
	expect((await update({ introCreditSkipping: { intro: 'play', credits: 'skip' } }))?.slots[0]).toMatchObject({
		introCreditSkipping: { intro: 'play', credits: 'skip' }, skipIntro: false, skipCredits: true,
	});
	expect((await update({ skipIntro: false, skipCredits: true }))?.slots[0]?.introCreditSkipping)
		.toEqual({ intro: 'play', credits: 'skip' });
	expect((await update({ skipIntro: false, skipCredits: false }))?.slots[0]?.introCreditSkipping).toEqual({ intro: 'play' });
	expect((await update({ introCreditSkipping: { intro: 'inherit' } }))?.slots[0]?.introCreditSkipping).toBeUndefined();
});

it('retains both saved slot transition pairs when omitted and clears explicitly empty pairs', async () => {
	const f = await setup();
	const daily = await template(f, f.source.id);
	const [slot] = daily.slots;
	const update = async (fields: Partial<typeof slot>) => (await f.repository.updateScheduleTemplate(daily.id, { slots: [{ ...slot!, ...fields }] }))?.slots[0];
	const transitions = { ...segmentFadePresetIds };
	await update({ introCreditSkipping: { intro: 'skip', transitions }, fillerTransitions: transitions });

	const legacy = await update({ skipIntro: true, startEligibility: { type: 'allow-truncate' } });
	expect(legacy).toMatchObject({ introCreditSkipping: { intro: 'skip', transitions }, fillerTransitions: transitions,
		startEligibility: { type: 'allow-truncate' } });

	const withoutPairs = await update({ introCreditSkipping: { intro: 'play' } });
	expect(withoutPairs).toMatchObject({ introCreditSkipping: { intro: 'play', transitions }, fillerTransitions: transitions });

	const oneEdge = await update({ introCreditSkipping: { intro: 'skip', transitions: { enter: null } }, fillerTransitions: { leave: transitions.leave } });
	expect(oneEdge?.introCreditSkipping).toEqual({ intro: 'skip', transitions: { enter: null } });
	expect(oneEdge?.fillerTransitions).toEqual({ leave: transitions.leave });

	const cleared = await update({ introCreditSkipping: { intro: 'skip', transitions: {} }, fillerTransitions: {} });
	expect(cleared?.introCreditSkipping).toEqual({ intro: 'skip' });
	expect(cleared?.fillerTransitions).toBeUndefined();
});

it('rejects a draft with a missing conditional program rather than previewing the base', async () => {
	const f = await setup();
	const schedule = channelScheduleDraftPreviewSchema.parse({
		channelId: f.channel.id, startDate: '2026-09-19', days: 1,
		schedule: { defaultProgramId: f.source.id, layers: [{ id: randomUUID(), programId: randomUUID(),
			predicate: { type: 'weekdays', values: [6], negated: false } }] },
	}).schedule;
	await expect(f.workers.preview({ kind: 'channel', timeZone: 'UTC', input: {
		channelId: f.channel.id, startDate: '2026-09-19', days: 1, schedule,
	} })).rejects.toThrow('Direct schedule program');
}, 20_000);

it('replaces a direct base with a legacy template-only repository assignment', async () => {
	const f = await setup();
	const base = await template(f, f.source.id);
	await f.repository.setChannelSchedule(f.channel.id, {
		defaultTemplateId: null, defaultProgramId: f.source.id, layers: [], defaultFiller: null,
	});
	const saved = await f.repository.setChannelSchedule(f.channel.id, {
		defaultTemplateId: base.id, layers: [], defaultFiller: null,
	});
	expect(saved).toMatchObject({ defaultTemplateId: base.id, defaultProgramId: null });
}, 20_000);

it('materializes a channel whose only scheduling source is a direct program', async () => {
	const f = await setup();
	await f.repository.setChannelSchedule(f.channel.id, {
		defaultTemplateId: null, defaultProgramId: f.source.id, layers: [], defaultFiller: null,
	});
	await new TimelineMaterializer(f.repository, { publish: () => {} }, 'UTC', undefined, undefined, 1).runNow();
	const status = await f.repository.getTimelineMaterialization(f.channel.id);
	expect(status?.health).toBe('ready');
	expect((await f.repository.listScheduleTemplates()).length).toBe(0);
}, 20_000);

it('matches the previous Quick Setup calculation and refreshes cached media after invalidation', async () => {
	const f = await setup();
	const request = quick(f);
	const { program, schedule, channel: draft } = f.repository.previewQuickChannelSetup(request.input, request.maxExplicitMediaItems);
	const resolved = resolveProgramSchedule(draft.id, schedule, [], [program]);
	const base = resolved.template!;
	const libraryProgram = { ...program, id: '00000000-0000-4000-8000-000000000006' };
	const catalog = await f.repository.getSchedulingCatalog([program, libraryProgram]);
	const [library, programming] = schedulingProgramStatuses([libraryProgram, program], catalog);
	const generated = generateTimelineDetailed({ channelId: draft.id, timeZone: request.timeZone, startDate: request.startDate,
		days: 1, schedule: { ...schedule, ...resolved.schedule }, template: base,
		templates: resolved.templates, programs: [program], catalog, state: [] });
	const expected = quickChannelSetupPreviewResultSchema.parse({
		library: { items: library!.previewItems, indexedItemCount: library!.indexedItemCount },
		programming: { items: programming!.previewItems, indexedItemCount: programming!.indexedItemCount },
		templateName: program.name, schedule: generated,
	});
	const before = f.database.sqlite.serialize();
	expect(await f.workers.preview(request)).toEqual(expected);
	expect(await f.workers.preview(request)).toEqual(expected);
	expect(f.database.sqlite.serialize()).toEqual(before);

	f.database.sqlite.prepare('UPDATE media_items SET title=? WHERE id=?').run('Updated film', f.ids[0]);
	f.repository.invalidateSchedulingCatalog();
	const updated = await f.workers.preview(request);
	expect(updated.library.items.find((item) => item.id === f.ids[0])?.title).toBe('Updated film');
}, 20_000);

it('reads missing semantic preferences without queuing writes in either execution mode', async () => {
	const f = await setup();
	await f.embeddings();
	if (f.program.config.type !== 'similarity') {
		throw new Error('Expected similarity fixture');
	}
	await f.repository.updateProgram(f.program.id, { config: { ...f.program.config, softPreferences: 'Unprepared concept' } });
	const request = await channel(f, f.program.id);
	const local = new SchedulingWorkerPool(0, 4, { db: f.database.db, repository: f.repository });
	cleanups.push(() => local.close());
	const before = f.database.sqlite.serialize();
	const result = await f.workers.preview(request);
	expect(result).toEqual(await local.preview(request));
	expect(f.database.sqlite.prepare('SELECT COUNT(*) AS count FROM semantic_preferences').get()).toEqual({ count: 0 });
	expect(f.database.sqlite.serialize()).toEqual(before);
}, 20_000);

it('uses a coherent read snapshot and releases it after success and missing-resource errors', async () => {
	const f = await setup();
	const request = await channel(f);
	const reader = openReadOnlyDatabase(f.database.sqlite.name);
	cleanups.push(() => reader.close());
	const executor = new PreviewExecutor(reader.db);
	const original = SchedulingRepository.prototype.listPrograms;
	const spy = vi.spyOn(SchedulingRepository.prototype, 'listPrograms').mockImplementationOnce(async function (this: SchedulingRepository) {
		f.database.sqlite.prepare('UPDATE media_items SET title=? WHERE id=?').run('Concurrent edit', f.ids[0]);
		return original.call(this);
	});
	const result = await executor.run({ request, revision: f.repository.schedulingCatalogRevision });
	spy.mockRestore();
	expect('segments' in result && result.segments.some((segment) => segment.title === 'Concurrent edit')).toBe(false);
	expect(reader.sqlite.inTransaction).toBe(false);
	f.repository.invalidateSchedulingCatalog();
	const next = await executor.run({ request, revision: f.repository.schedulingCatalogRevision });
	expect('segments' in next && next.segments.some((segment) => segment.title === 'Concurrent edit')).toBe(true);
	await expect(executor.run({ request: { ...request, input: { ...request.input, channelId: randomUUID() } }, revision: 100 }))
		.rejects.toMatchObject({ statusCode: 404 });
	expect(reader.sqlite.inTransaction).toBe(false);
});

it('preserves public missing-resource and validation errors and keeps the worker usable', async () => {
	const f = await setup();
	const request = await channel(f);
	const missing = await f.workers.preview({ ...request, input: { ...request.input, channelId: randomUUID() } }).catch((error: unknown) => error);
	expect(publicError(missing, 'missing')).toMatchObject({ statusCode: 404, body: { code: 'not_found' } });
	const invalid = quick(f);
	invalid.input.libraryId = randomUUID();
	const error = await f.workers.preview(invalid).catch((cause: unknown) => cause);
	expect(publicError(error, 'validation')).toMatchObject({ statusCode: 400, body: { code: 'validation_error' } });
	expect((await f.workers.preview(request)).segments.length).toBeGreaterThan(0);
	await f.workers.retireIdleWorkers();
	expect((await f.workers.preview(request)).segments.length).toBeGreaterThan(0);
}, 20_000);

it('keeps background catalogs isolated and shares capacity across both job kinds', async () => {
	const f = await setup();
	const request = quick(f);
	const resources = f.repository.previewQuickChannelSetup(request.input, request.maxExplicitMediaItems);
	const resolved = resolveProgramSchedule(resources.channel.id, resources.schedule, [], [resources.program]);
	const catalog = await f.repository.getSchedulingCatalog([resources.program]);
	const input = { channelId: resources.channel.id, timeZone: request.timeZone, startDate: request.startDate,
		days: 1, schedule: { ...resources.schedule, ...resolved.schedule }, template: resolved.template!,
		templates: resolved.templates,
		programs: [resources.program], state: [], catalog: { ...catalog, cacheKey: 'background-test',
			media: catalog.media.map((item) => ({ ...item, title: 'Background snapshot' })) } };
	const workers = new SchedulingWorkerPool(1, 1, { db: f.database.db, repository: f.repository });
	cleanups.push(() => workers.close());
	const expected = await workers.generate(input);
	expect(expected.segments[0]?.title).toBe('Background snapshot');
	const pending = workers.preview(request);
	await expect(workers.generate(input)).rejects.toBeInstanceOf(SchedulingQueueFullError);
	const preview = await pending;
	expect(preview.schedule.segments[0]?.title).not.toBe('Background snapshot');
	expect(await workers.generate(input)).toEqual(expected);

	const failed = workers.preview({ ...request, startDate: 'invalid-date' });
	await expect(failed).rejects.toMatchObject({ name: 'RangeError' });
	expect(await workers.preview(request)).toEqual(preview);
}, 20_000);

it('bounds preview admission and rejects pending work on shutdown', async () => {
	const f = await setup();
	const workers = new SchedulingWorkerPool(1, 1, { db: f.database.db, repository: f.repository });
	cleanups.push(() => workers.close());
	const pending = workers.preview(quick(f));
	const rejected = expect(pending).rejects.toThrow('shut down');
	await expect(workers.preview({ ...quick(f), startDate: '2026-09-20' })).rejects.toBeInstanceOf(SchedulingQueueFullError);
	await workers.close();
	await rejected;
	await expect(workers.preview(quick(f))).rejects.toThrow('shutting down');
});

it('supports in-memory databases with workers enabled', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	cleanups.push(() => database.close());
	const repository = new Repository(database.db);
	const workers = new SchedulingWorkerPool(1, 4, { db: database.db, repository });
	cleanups.push(() => workers.close());
	const library = await repository.createLibrary({ name: 'Movies', typeKey: 'movies', sourceType: 'on-disk',
		sourceConfig: { scanRoot: '/media', playbackRoot: null }, scanIntervalMinutes: 15, watcherEnabled: false, enabled: true });
	const input = quickChannelSetupCreateSchema.parse({ scenario: 'movies', libraryId: library.id,
		programName: 'Movies', source: { type: 'library-query', genres: [] }, strategy: { type: 'sequential' },
		channel: { number: '1', name: 'Movies' } });
	const result = await workers.preview({ kind: 'quick', input, timeZone: 'UTC', startDate: '2026-09-19', maxExplicitMediaItems: 5_000 });
	expect(result.library.indexedItemCount).toBe(0);
	expect(result.schedule.issues.length).toBeGreaterThan(0);
	expect(await repository.listChannels()).toEqual([]);
});

it('matches serialized overview and template results without writing and invalidates read caches', async () => {
	const f = await setup();
	const request = await channel(f);
	const base = (await f.repository.listScheduleTemplates())[0]!;
	const local = new SchedulingWorkerPool(0, 4, { db: f.database.db, repository: f.repository });
	cleanups.push(() => local.close());
	const before = f.database.sqlite.serialize();
	for (const read of [{ kind: 'overview' as const }, { kind: 'template' as const, timeZone: 'UTC',
		input: timelineDraftPreviewSchema.parse({ channelId: f.channel.id, template: base, startDate: request.input.startDate, days: 1 }) }]) {
		expect(JSON.parse((await f.workers.read(read)).body)).toEqual(JSON.parse((await local.read(read)).body));
	}
	expect(f.database.sqlite.serialize()).toEqual(before);
	await f.repository.updateProgram(f.source.id, { name: 'Renamed source' });
	f.workers.invalidateReads();
	expect(JSON.parse((await f.workers.read({ kind: 'overview' })).body).programs)
		.toContainEqual(expect.objectContaining({ id: f.source.id, name: 'Renamed source' }));
}, 20_000);

it('keeps interactive reads available while a background commit waits for its authoritative writer', async () => {
	const f = await setup();
	const base = await template(f, f.source.id);
	await f.repository.setChannelSchedule(f.channel.id, { defaultTemplateId: base.id, layers: [], defaultFiller: null });
	const workers = new SchedulingWorkerPool(2, 4, { db: f.database.db, repository: f.repository });
	cleanups.push(() => workers.close());
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	let writes = 0;
	const background = workers.materialize('UTC', async () => {
		writes += 1;
		await gate;
	}, () => undefined);
	try {
		await vi.waitFor(() => expect(writes).toBeGreaterThan(0), { timeout: 10_000 });
		const result = await workers.read({ kind: 'overview' });
		expect(JSON.parse(result.body).channelSchedules).toHaveLength(1);
	}
	finally {
		release();
		await background;
	}
}, 20_000);

it('prepares and builds playout on the reserved worker before a background commit is released', async () => {
	const f = await setup();
	const base = await template(f, f.source.id);
	await f.repository.setChannelSchedule(f.channel.id, { defaultTemplateId: base.id, layers: [], defaultFiller: null });
	const channel = await f.repository.createChannel(channelCreateSchema.parse({ number: '41', name: 'Fallback' }));
	const workers = new SchedulingWorkerPool(2, 4, { db: f.database.db, repository: f.repository });
	cleanups.push(() => workers.close());
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	let writes = 0;
	const background = workers.materialize('UTC', async () => {
		writes += 1;
		await gate;
	}, () => undefined);
	try {
		await vi.waitFor(() => expect(writes).toBeGreaterThan(0), { timeout: 10_000 });
		const request = { channelId: channel.id, timeZone: 'UTC', startDate: Temporal.Now.plainDateISO('UTC').toString(), days: 3 };
		const preparation = await workers.playoutRead({ ...request, kind: 'playout-preparation' }, true);
		expect(preparation).toMatchObject({ channel: { id: channel.id } });
		const documents = await workers.playoutRead({ ...request, kind: 'playout-documents', fallback: { path: '/fixture/fallback.mp4', durationMilliseconds: 60_000, hasAudio: false } }, true);
		expect(documents).toHaveProperty('files');
		expect('files' in documents && documents.files.size).toBeGreaterThan(0);
	}
	finally {
		release();
		await background;
	}
}, 20_000);

it('shares reads, cancels only abandoned queued work, and frees bounded queue capacity', async () => {
	const f = await setup();
	const base = await template(f, f.source.id);
	await f.repository.setChannelSchedule(f.channel.id, { defaultTemplateId: base.id, layers: [], defaultFiller: null });
	const workers = new SchedulingWorkerPool(1, 2, { db: f.database.db, repository: f.repository });
	cleanups.push(() => workers.close());
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	let writes = 0;
	const background = workers.materialize('UTC', async () => {
		writes += 1;
		await gate;
	}, () => undefined);
	try {
		await vi.waitFor(() => expect(writes).toBeGreaterThan(0), { timeout: 10_000 });
		const first = new AbortController();
		const second = new AbortController();
		const a = workers.read({ kind: 'overview' }, first.signal);
		const b = workers.read({ kind: 'overview' }, second.signal);
		const settled = Promise.allSettled([a, b]);
		first.abort();
		expect(() => workers.read({ kind: 'persisted', id: f.channel.id, timeZone: 'UTC', input: { days: 1 } }))
			.toThrow(SchedulingQueueFullError);
		second.abort();
		expect((await settled).map(result => result.status)).toEqual(['rejected', 'rejected']);
		const replacement = workers.read({ kind: 'overview' });
		release();
		expect(JSON.parse((await replacement).body).channelSchedules).toHaveLength(1);
	}
	finally {
		release();
		await background;
	}
}, 20_000);

it('commits worker-prepared timelines through the owner and matches local guide and XMLTV reads', async () => {
	const f = await setup();
	const base = await template(f, f.source.id);
	await f.repository.setChannelSchedule(f.channel.id, { defaultTemplateId: base.id, layers: [], defaultFiller: null });
	const before = await f.repository.listTimelineMaterializationStatuses();
	expect(before).toEqual([expect.objectContaining({ channelId: f.channel.id, health: 'generating' })]);
	const commands: string[] = [];
	await f.workers.materialize('UTC', async command => {
		commands.push(command.kind);
		await applyMaterializationWrite(f.repository, command);
	}, () => f.workers.invalidateReads());
	expect(commands).toContain('commit');
	expect(await f.repository.getTimelineMaterializationStatus(f.channel.id)).toMatchObject({ health: 'ready' });
	const local = new SchedulingWorkerPool(0, 4, { db: f.database.db, repository: f.repository });
	cleanups.push(() => local.close());
	const startDate = Temporal.Now.plainDateISO('UTC').toString();
	for (const kind of ['guide', 'xmltv'] as const) {
		const request = { kind, timeZone: 'UTC', publicUrl: 'http://localhost:3000', startDate, days: 1 };
		const beforeRead = f.database.sqlite.serialize();
		expect((await f.workers.read(request)).body).toBe((await local.read(request)).body);
		expect(f.database.sqlite.serialize()).toEqual(beforeRead);
	}
}, 30_000);

it('gives queued background work a turn after three interactive jobs with one worker', async () => {
	const f = await setup();
	const base = await template(f, f.source.id);
	await f.repository.setChannelSchedule(f.channel.id, { defaultTemplateId: base.id, layers: [], defaultFiller: null });
	const workers = new SchedulingWorkerPool(1, 8, { db: f.database.db, repository: f.repository });
	cleanups.push(() => workers.close());
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	let waiting = false;
	const first = workers.materialize('UTC', async () => {
		waiting = true;
		await gate;
	}, () => undefined);
	const order: string[] = [];
	try {
		await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 10_000 });
		const background = workers.materialize('UTC', async () => {
			order.push('background');
		}, () => undefined);
		const reads = [1, 2, 3, 4].map(days => workers.read({ kind: 'persisted', id: f.channel.id,
			timeZone: 'UTC', input: { days } }).then(() => {
			order.push(`read-${days}`);
		}));
		release();
		await Promise.all([first, background, ...reads]);
		expect(order).toEqual(['read-1', 'read-2', 'read-3', 'background', 'read-4']);
	}
	finally {
		release();
		await first;
	}
}, 30_000);

it('uses a coherent overview snapshot and releases it after the read', async () => {
	const f = await setup();
	const reader = openReadOnlyDatabase(f.database.sqlite.name);
	cleanups.push(() => reader.close());
	const executor = new DatabaseJobReader(reader.db);
	const original = Repository.prototype.listScheduleTemplates;
	vi.spyOn(Repository.prototype, 'listScheduleTemplates').mockImplementationOnce(async function (this: Repository) {
		const templates = await original.call(this);
		f.database.sqlite.prepare('UPDATE media_items SET title=? WHERE id=?').run('Concurrent overview edit', f.ids[0]);
		return templates;
	});
	const first = JSON.parse((await executor.read({ kind: 'overview' }, '1:0')).body);
	expect(first.programStatuses.find((status: { programId: string }) => status.programId === f.source.id).previewItems[0].title)
		.not.toBe('Concurrent overview edit');
	expect(reader.sqlite.inTransaction).toBe(false);
	const next = JSON.parse((await executor.read({ kind: 'overview' }, '2:0')).body);
	expect(next.programStatuses.find((status: { programId: string }) => status.programId === f.source.id).previewItems[0].title)
		.toBe('Concurrent overview edit');
});

it('preserves exact fallback playout output for an unassigned channel in workers', async () => {
	const f = await setup();
	const guide = { timeZone: 'UTC', startDate: '2026-09-19', requestedDays: 2, days: 2,
		segmentLimitApplied: false, channels: [] };
	const input: Parameters<typeof buildEtvPlayoutFiles> = [[f.channel], guide,
		new Map([[f.channel.id, { path: '/fallback.mp4', durationMilliseconds: 161_000, hasAudio: false }]])];
	expect(await f.workers.playout(input)).toEqual(buildEtvPlayoutFiles(...input));
	expect(await f.repository.getChannelSchedule(f.channel.id)).toBeNull();
	expect(await f.repository.getTimelineMaterialization(f.channel.id)).toBeNull();
}, 20_000);

it('matches semantic ranking in workers and reports missing draft preparation without writes', async () => {
	const f = await setup();
	await f.embeddings();
	f.repository.invalidateSchedulingCatalog();
	if (f.program.config.type !== 'similarity') {
		throw new Error('Expected similarity program');
	}
	const local = new SchedulingWorkerPool(0, 4, { db: f.database.db, repository: f.repository });
	cleanups.push(() => local.close());
	const before = f.database.sqlite.serialize();
	const request = { kind: 'similarity' as const, config: { ...f.program.config, softPreferences: 'A new draft concept' } };
	const result = await f.workers.read(request);
	expect(result).toEqual(await local.read(request));
	expect(result.preferences).toContain('A new draft concept');
	expect(f.database.sqlite.serialize()).toEqual(before);
}, 20_000);

it('uses the configured horizon for worker materialization, XMLTV, and guide bounds', async () => {
	const f = await setup();
	const base = await template(f, f.source.id);
	await f.repository.setChannelSchedule(f.channel.id, { defaultTemplateId: base.id, layers: [], defaultFiller: null });
	const guideDays = 3;
	await f.workers.materialize('UTC', async command => applyMaterializationWrite(f.repository, command), () => f.workers.invalidateReads(), guideDays);
	const today = Temporal.Now.plainDateISO('UTC');
	const end = today.add({ days: guideDays });
	const storedEnd = today.add({ days: guideDays + 1 }).toZonedDateTime('UTC').toInstant().toString();
	expect((await f.repository.getTimelineMaterialization(f.channel.id))?.windowEnd).toBe(storedEnd);
	const request = { timeZone: 'UTC', publicUrl: 'http://localhost:3000', startDate: today.toString(), days: guideDays, guideDays };
	const guide = JSON.parse((await f.workers.read({ kind: 'guide', ...request })).body);
	expect(guide.days).toBe(guideDays);
	expect(guide.committedEndDate).toBe(end.toString());
	const local = new SchedulingWorkerPool(0, 4, { db: f.database.db, repository: f.repository });
	cleanups.push(() => local.close());
	const xml = (await f.workers.read({ kind: 'xmltv', ...request })).body;
	const epg = new EpgService(f.repository, 'UTC', request.publicUrl, undefined, undefined, f.workers, guideDays);
	const localEpg = new EpgService(f.repository, 'UTC', request.publicUrl, undefined, undefined, undefined, guideDays);
	expect((await epg.document()).body).toBe(xml);
	expect((await localEpg.document()).body).toBe(xml);
	expect(xml).toBe((await local.read({ kind: 'xmltv', ...request })).body);
	const stops = [...xml.matchAll(/<programme\b[^>]*\bstop="(\d{14})/gu)].map(match => match[1]!);
	expect(stops.length).toBeGreaterThan(0);
	expect(stops.sort().at(-1)).toBe(`${end.toString().replaceAll('-', '')}000000`);
	await expect(f.workers.read({ kind: 'guide', ...request, days: guideDays + 1 })).rejects.toThrow(/committed/i);
}, 30_000);

it('renders Program metadata from committed pairs and refreshes presentation without reselection', async () => {
	const f = await setup();
	const actor = (name: string, metadata: Record<string, string>) => f.repository.createProgram(programCreateSchema.parse({
		name, metadata, config: { type: 'content', source: {
			type: 'collection', libraryId: f.library.id, itemIds: f.ids.slice(0, 2),
		}, strategy: { type: 'sequential' } },
	}));
	const firstActor = await actor('First actor', { showcase_actor: 'A & <B>', tagline: '' });
	const secondActor = await actor('Second actor', { showcase_actor: 'C' });
	const pairSequence = (name: string, programIds: string[], count: number, metadata: Record<string, string>) =>
		f.repository.createProgram(programCreateSchema.parse({ name, metadata, config: {
			type: 'sequence', entries: programIds.map(programId => ({ id: randomUUID(), programId, count })),
		} }));
	const rotation = await pairSequence('Actor rotation', [firstActor.id, secondActor.id], 2, {});
	const outer = await pairSequence('Double Feature', [rotation.id], 4, { tagline: 'Double Feature' });
	const movie = '<programme start="{{ start }}" stop="{{ stop }}" channel="{{ channel.id }}">'
		+ '<title>{{ program.metadata.showcase_actor }}: {{ item.title }}</title><sub-title>{{ program.metadata.tagline }}</sub-title></programme>';
	const sources = { ...BUILTIN_GUIDE_TEMPLATE.sources, movie };
	const layout = await f.repository.guideTemplates.save({ name: 'Showcase', description: '', sources });
	await f.repository.guideTemplates.setDefault(layout.id);
	await f.repository.setChannelSchedule(f.channel.id, { defaultProgramId: outer.id, defaultTemplateId: null, layers: [], defaultFiller: null });

	const guideDays = 2;
	const materializer = new TimelineMaterializer(f.repository, { publish: () => {} }, 'UTC', undefined, undefined, guideDays);
	await materializer.runNow();
	const materialization = await f.repository.getTimelineMaterialization(f.channel.id);
	const state = await f.repository.getSelectionState(f.channel.id);
	expect(state).not.toHaveLength(0);
	const startDate = Temporal.Now.plainDateISO('UTC').add({ days: 1 }).toString();
	const request = { timeZone: 'UTC', publicUrl: 'http://localhost:3000', startDate, days: 1, guideDays };
	const readGuide = async () => (JSON.parse((await f.workers.read({ kind: 'guide', ...request })).body) as ScheduleGuide).channels[0]!;
	const initial = await readGuide();
	const titles = initial.preview.segments.map(segment => segment.title);
	expect(titles.map((title: string) => title.split(':')[0])).toEqual(['A & <B>', 'A & <B>', 'C', 'C']);
	expect(initial.preview.segments.map(segment => segment.subtitle)).toEqual(['', '', 'Double Feature', 'Double Feature']);
	const selection = (value: typeof initial) => value.preview.segments.map(({ id, mediaItemId }) => [id, mediaItemId]);
	expect(selection(initial).slice(0, 2).map(([, mediaId]) => mediaId))
		.toEqual(selection(initial).slice(2).map(([, mediaId]) => mediaId));
	const xml = (await f.workers.read({ kind: 'xmltv', ...request })).body;
	expect(xml).toContain('A &amp; &lt;B&gt;');
	const preview = guideTemplatePreviewResultSchema.parse(JSON.parse((await f.workers.read({ kind: 'guide-template', ...request,
		preview: { channelId: f.channel.id, sources },
	})).body));
	const { byId, listingProgramIds } = preview.programMetadata!;
	expect(byId).toEqual({
		[outer.id]: { tagline: 'Double Feature' },
		[rotation.id]: {},
		[firstActor.id]: { showcase_actor: 'A & <B>', tagline: '' },
		[secondActor.id]: { showcase_actor: 'C' },
	});
	for (const entry of preview.entries) {
		expect(preview.listingValues[entry.id]?.some(value => value.name.startsWith('program.metadata'))).toBe(false);
	}
	const inspectionFields = preview.entries.map(entry => mergeProgramMetadata(listingProgramIds[entry.id]!.map(id => byId[id])));
	expect(inspectionFields).toEqual([
		{ showcase_actor: 'A & <B>', tagline: '' }, { showcase_actor: 'A & <B>', tagline: '' },
		{ showcase_actor: 'C', tagline: 'Double Feature' }, { showcase_actor: 'C', tagline: 'Double Feature' },
	]);

	await f.repository.updateProgram(firstActor.id, { metadata: { showcase_actor: 'Updated actor' } });
	const event = { type: 'scheduling.changed', data: { entity: 'program', change: 'updated', id: firstActor.id, affectsProgramming: false } } as const;
	f.workers.invalidateReads(event);
	const refreshed = await readGuide();
	expect(refreshed.preview.segments[0]!.title).toContain('Updated actor');
	expect(refreshed.preview.segments[0]!.subtitle).toBe('Double Feature');
	expect(selection(refreshed)).toEqual(selection(initial));
	await materializer.runNow(true);
	expect(await f.repository.getTimelineMaterialization(f.channel.id)).toEqual(materialization);
	expect(await f.repository.getSelectionState(f.channel.id)).toEqual(state);
}, 20_000);

it.each(['ordered', 'shuffled-blocks', 'shuffled-allocations', 'balanced-rotation', 'chance'] as const)('previews fresh $0 sequences with distinct entry attribution and no writes', async type => {
	const f = await setup();
	const a = randomUUID();
	const b = randomUUID();
	const chance = type === 'chance';
	const request: Extract<PreviewRequest, { kind: 'sequence' }> = { kind: 'sequence', timeZone: 'UTC', input: {
		id: randomUUID(), startDate: '2026-09-19', config: {
			type: 'sequence', repeat: false,
			ordering: type === 'shuffled-blocks' || type === 'shuffled-allocations' || type === 'chance' ? { type, seed: 'fixture' } : { type },
			entries: [{ id: a, programId: f.source.id, count: chance ? 100 : 2 }, { id: b, programId: f.source.id, count: chance ? 100 : 1 }],
		},
	} };
	const before = f.database.sqlite.serialize();
	const result = await f.workers.preview(request);
	const primary = result.segments.filter(segment => segment.role === 'primary');
	expect(primary).toHaveLength(chance ? 2 : 3);
	expect(timelinePreviewSchema.parse(result).segments.filter(segment => segment.role === 'primary').map(segment => segment.sequenceEntryPath)).toEqual(primary.map(segment => segment.sequenceEntryPath));
	expect(primary.filter(segment => segment.sequenceEntryPath?.[0] === a)).toHaveLength(chance ? 1 : 2);
	expect(primary.filter(segment => segment.sequenceEntryPath?.[0] === b)).toHaveLength(1);
	expect(result.segments.some(segment => segment.role === 'dead-air')).toBe(true);
	expect(await f.workers.preview(request)).toEqual(result);
	expect(f.database.sqlite.serialize()).toEqual(before);
	request.input.config.repeat = true;
	expect((await f.workers.preview(request)).segments.every(segment => segment.role === 'primary')).toBe(true);
}, 20_000);

it('attributes nested selections to the outer step and rejects cyclic preview drafts', async () => {
	const f = await setup();
	const childEntry = randomUUID();
	const nested = await f.repository.createProgram({ name: 'Nested', config: { type: 'sequence', repeat: true,
		entries: [{ id: childEntry, programId: f.source.id, count: 2 }] } });
	const outerEntry = randomUUID();
	const request: Extract<PreviewRequest, { kind: 'sequence' }> = { kind: 'sequence', timeZone: 'UTC', input: {
		id: randomUUID(), startDate: '2026-09-19', config: { type: 'sequence', repeat: true,
			entries: [{ id: outerEntry, programId: nested.id, count: 3 }] },
	} };
	const result = await f.workers.preview(request);
	expect(result.segments.every(segment => JSON.stringify(segment.sequenceEntryPath) === JSON.stringify([outerEntry, childEntry]))).toBe(true);
	request.input.id = nested.id;
	await expect(f.workers.preview(request)).rejects.toThrow(/cycle/);
}, 20_000);

it.each([
	['2026-03-08', '2026-03-08T05:00:00Z'],
	['2026-11-01', '2026-11-01T04:00:00Z'],
])('starts a Sequence sample at local midnight on DST date %s', async (startDate, midnight) => {
	const f = await setup();
	const result = await f.workers.preview({ kind: 'sequence', timeZone: 'America/New_York', input: {
		id: randomUUID(), startDate: startDate!, config: { type: 'sequence', repeat: true,
			entries: [{ id: randomUUID(), programId: f.source.id, count: 1 }] },
	} });
	expect(result.startDate).toBe(startDate);
	expect(result.days).toBe(1);
	expect(result.segments[0]!.start).toBe(midnight);
}, 20_000);

it.each([false, true])('preserves Sequence filler turns in preview responses with repeat = %s', async repeat => {
	const f = await setup();
	const shortId = f.ids[1]!;
	f.database.sqlite.prepare('UPDATE media_items SET duration_seconds=60, duration_milliseconds=60000 WHERE id = ?').run(shortId);
	f.repository.invalidateSchedulingCatalog();
	const short = await f.repository.createProgram({ name: 'Short clip', config: {
		type: 'content', source: { type: 'item', itemId: shortId }, strategy: { type: 'sequential' },
	} });
	const sequence = await f.repository.createProgram({ name: 'Filler sequence', config: { type: 'sequence', repeat,
		entries: [f.source, short].map(child => ({ id: randomUUID(), programId: child.id, count: 1 })),
	} });
	const { preset } = await f.repository.fillerPresets.save({ kind: 'pre-roll', name: 'One minute', description: '',
		budget: { type: 'duration', seconds: 60, policy: 'next-fit-only' } });
	const request = await channel(f);
	await f.repository.updateScheduleTemplate(request.input.schedule.defaultTemplateId!, { defaultPreRoll: { presetId: preset.id, programId: sequence.id } });

	const result = await f.workers.preview(request);
	const { proposedState } = timelinePreviewSchema.parse(result);
	expect(result.segments.some(segment => segment.role === 'filler' && segment.mediaItemId === shortId)).toBe(true);
	expect(proposedState.find(record => record.value.type === 'sequence')?.value).toMatchObject({
		rotation: repeat ? { deferred: [1, 0] } : { waiting: [0], deferred: [0, 0] },
	});
	expect(proposedState).toEqual(result.proposedState);
}, 20_000);

it('reads roll warning tolerance once per preview and applies it in local and worker generation', async () => {
	const f = await setup();
	const saved = await f.repository.fillerPresets.save({ kind: 'pre-roll', name: 'Partial introduction', description: '', budget: { type: 'duration', seconds: 24000, policy: 'next-fit-only' } });
	const base = await template(f, f.source.id);
	await f.repository.updateScheduleTemplate(base.id, { defaultPreRoll: { presetId: saved.preset.id, programId: f.source.id } });
	const request = { kind: 'channel' as const, timeZone: 'UTC', input: channelScheduleDraftPreviewSchema.parse({ channelId: f.channel.id, startDate: '2026-09-19', days: 1, schedule: { defaultTemplateId: base.id, layers: [] } }) };
	const executor = new PreviewExecutor(f.database.db);
	const settings = await f.repository.getPlaybackSettings();
	for (const threshold of [100, 90, 0]) {
		await f.repository.setPlaybackSettings({ ...settings, fillerShortfallWarningThresholdPercent: threshold });
		const reads = vi.spyOn(SettingsRepository.prototype, 'getPlaybackSettings');
		const local = await executor.run({ request, revision: 1 });
		expect(reads).toHaveBeenCalledTimes(1);
		reads.mockRestore();
		const worker = await f.workers.preview(request);
		expect(local).toHaveProperty('segments');
		expect(worker).toEqual(local);
		if ('issues' in local) {
			expect(local.issues.some(issue => issue.code === 'mid-roll-shortfall')).toBe(threshold === 100);
		}
	}
});

it('matches a committed slot outro to preview and preserves roll frequency through repository reads', async () => {
	const f = await setup();
	const request = await channel(f);
	const base = await f.repository.getScheduleTemplate(request.input.schedule.defaultTemplateId!);
	const fillerItemId = f.ids[1]!;
	f.database.sqlite.prepare('UPDATE media_items SET duration_seconds=60, duration_milliseconds=60000 WHERE id = ?').run(fillerItemId);
	f.repository.invalidateSchedulingCatalog();
	const source = await f.repository.createProgram({ name: 'Slot bumper', config: {
		type: 'content', source: { type: 'item', itemId: fillerItemId }, strategy: { type: 'sequential' },
	} });
	const pre = { ...defaultFillerAssignment('pre-roll', source.id), frequency: 'once-per-slot' as const };
	const post = { ...defaultFillerAssignment('post-roll', source.id), frequency: 'once-per-slot' as const };
	await f.repository.updateScheduleTemplate(base!.id, {
		slots: [{ ...base!.slots[0]!, preRoll: { mode: 'configured', config: pre },
			guide: { mode: 'block', boundary: 'scheduled', title: 'Daily block', description: '' } }],
		defaultPostRoll: post,
	});
	await f.repository.setChannelSchedule(f.channel.id, { ...request.input.schedule, defaultPreRoll: pre });
	const reloaded = await f.repository.getScheduleTemplate(base!.id);
	expect(reloaded?.defaultPostRoll).toEqual(post);
	expect(reloaded?.slots[0]?.preRoll).toEqual({ mode: 'configured', config: pre });
	const schedule = await f.repository.getChannelSchedule(f.channel.id);
	expect(schedule?.defaultPreRoll).toEqual(pre);

	const date = Temporal.Now.plainDateISO('UTC');
	request.input.startDate = date.toString();
	const preview = await f.workers.preview({ ...request, input: { ...request.input, schedule: { ...request.input.schedule, defaultPreRoll: pre } } });
	expect(preview.entries?.find(entry => entry.kind === 'block')?.title).toBe('Daily block');
	await new TimelineMaterializer(f.repository, { publish: () => {} }, 'UTC', undefined, undefined, 1).runNow();
	const start = date.toZonedDateTime('UTC').toInstant().toString();
	const end = date.add({ days: 1 }).toZonedDateTime('UTC').toInstant().toString();
	const committed = await f.repository.listMaterializedTimelineSegments(start, end, f.channel.id);
	const rolls = preview.segments.filter(segment => segment.fillerStage === 'pre-roll' || segment.fillerStage === 'post-roll');
	expect(rolls.map(segment => [segment.fillerStage, segment.fillerPresetId])).toEqual([['pre-roll', pre.presetId], ['post-roll', post.presetId]]);
	expect(rolls[0]?.start).toBe(start);
	expect(rolls[1]?.finish).toBe(end);
	expect(committed.filter(record => record.segment.role === 'filler')
		.map(({ segment }) => [segment.id, segment.fillerPresetId, segment.start, segment.finish]))
		.toEqual(rolls.map(segment => [segment.id, segment.fillerPresetId, segment.start, segment.finish]));
}, 30_000);
