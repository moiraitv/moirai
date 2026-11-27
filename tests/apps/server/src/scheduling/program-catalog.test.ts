import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { catalogPageSizes, programCreateSchema, scheduleTemplateCreateSchema, SECONDS_PER_SCHEDULING_DAY, type ProgramConfig } from '@moirai/shared';
import { programCatalogQuerySchema, programCatalogResultSchema } from '@moirai/shared/api-contracts';
import { DatabaseJobReader } from '@server/scheduling/database-jobs.js';
import { readProgramCatalog, readProgramInspection } from '@server/scheduling/program-catalog-read.js';
import { SemanticRepository } from '@server/repository/semantic.js';
import { fixture } from '../semantic/fixtures.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

async function setup() {
	const f = await fixture(3);
	cleanups.push(() => f.close());
	const content: ProgramConfig = { type: 'content', source: { type: 'item', itemId: f.ids[1]! }, strategy: { type: 'sequential' } };
	const create = (name: string, config: ProgramConfig = content) => f.repository.createProgram(programCreateSchema.parse({ name, config }));
	const browse = (query: Record<string, unknown> = {}) =>
		readProgramCatalog(f.repository, programCatalogQuerySchema.parse({ pageSize: catalogPageSizes[0], ...query }), () => {});
	return { ...f, create, browse };
}

it('filters and sorts the full index, then resolves status only for the effective page', async () => {
	const f = await setup();
	const size = catalogPageSizes[0];
	const firstPage = [];
	for (let i = 0; i < size; i += 1) {
		firstPage.push(await f.create(`A Acorn ${String(i).padStart(2, '0')}`));
	}
	const last = await f.create('The Zebra');
	const getCatalog = vi.spyOn(f.repository, 'getSchedulingCatalog');
	const getDefinitions = vi.spyOn(f.repository, 'listProgramDependencies');
	const first = await f.browse();
	expect(first.entries.map(row => row.id)).toEqual(firstPage.map(row => row.id));
	expect(first.pagination).toEqual({ page: 1, pageSize: size, totalEntries: size + 3, totalPages: 2 });
	expect(new Set(getCatalog.mock.calls[0]?.[0]?.map(row => row.id))).toEqual(new Set(firstPage.map(row => row.id)));
	expect(getCatalog.mock.calls[0]?.[1]).toEqual(firstPage.map(row => row.id));

	const second = await f.browse({ page: 999 });
	expect(second.pagination.page).toBe(2);
	expect(second.entries.map(row => row.id)).toEqual([f.source.id, f.program.id, last.id]);
	expect((await f.browse({ sort: 'name-desc' })).entries[0]?.id).toBe(last.id);
	const match = await f.browse({ q: '  zEBra ', type: 'content', subtype: 'items', usage: 'unused' });
	expect(match.pagination.totalEntries).toBe(1);
	expect(match.totalPrograms).toBe(size + 3);
	expect(match.entries.map(row => row.id)).toEqual([last.id]);
	expect(match.entries[0]).not.toHaveProperty('config');
	expect(match.entries[0]?.status.previewItems.map(item => item.id)).toEqual([f.ids[1]]);
	expect((await f.browse({ q: 'anchors', type: 'similarity' })).entries.map(row => row.id)).toEqual([f.program.id]);

	getCatalog.mockClear();
	getDefinitions.mockClear();
	const noMatch = await f.browse({ q: 'Film 1', page: 7 });
	expect(noMatch.entries).toEqual([]);
	expect(noMatch.pagination).toEqual({ page: 1, pageSize: size, totalEntries: 0, totalPages: 1 });
	expect(getCatalog).not.toHaveBeenCalled();
	expect(getDefinitions).not.toHaveBeenCalled();
});

it('counts all authored uses and limits inspection to the selected Program and its direct sources', async () => {
	const f = await setup();
	const unusedByPlayback = await f.create('Disabled source');
	const nested = await f.create('Nested', { type: 'sequence', repeat: true, entries: [
		{ id: randomUUID(), programId: f.source.id, count: 1 },
	] });
	const sequence = await f.create('Sequence', { type: 'sequence', repeat: true, ordering: { type: 'chance', seed: '' }, entries: [
		{ id: randomUUID(), programId: nested.id, count: 100 },
		{ id: randomUUID(), programId: nested.id, count: 20 },
		{ id: randomUUID(), programId: unusedByPlayback.id, count: 0 },
	] });
	const filler = { programId: nested.id, policy: 'best-fit-or-truncate' } as const;
	const slotId = randomUUID();
	await f.repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
		name: 'Daily', defaultFiller: filler,
		slots: [{ id: slotId, programId: nested.id, startSeconds: 0, filler: { mode: 'configured', config: filler } }],
		boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId, targetSeconds: SECONDS_PER_SCHEDULING_DAY }],
	}));
	await f.repository.setChannelSchedule(f.channel.id, {
		defaultTemplateId: null, defaultProgramId: nested.id, defaultFiller: filler, layers: [],
	});

	const used = await f.browse({ usage: 'used', sort: 'usage' });
	expect(used.entries.map(row => [row.id, row.referenceCount])).toEqual([[nested.id, 7], [f.source.id, 2], [unusedByPlayback.id, 1]]);
	const direct = await f.repository.resourceUsage('program', nested.id, 1, 20);
	expect(direct?.items.reduce((count, row) => count + row.referenceCount, 0)).toBe(used.entries[0]?.referenceCount);

	const getCatalog = vi.spyOn(f.repository, 'getSchedulingCatalog');
	const inspection = await readProgramInspection(f.repository, sequence.id, () => {});
	expect(inspection?.program.id).toBe(sequence.id);
	expect(inspection?.relatedPrograms).toEqual(expect.arrayContaining([{ id: nested.id, name: nested.name }, { id: unusedByPlayback.id, name: unusedByPlayback.name }]));
	expect(inspection?.relatedPrograms).toHaveLength(2);
	expect(inspection?.relatedStatuses.map(status => status.programId)).toEqual([nested.id]);
	expect(new Set(getCatalog.mock.calls[0]?.[0]?.map(row => row.id))).toEqual(new Set([sequence.id, nested.id, f.source.id]));
	expect(inspection?.status.previewItems.map(item => item.id)).toEqual([f.ids[0]]);
});

it('preserves legacy Content subtypes and keeps AI selections separate from manual items', async () => {
	const f = await setup();
	const group = await f.create('Legacy group', {
		type: 'content', source: { type: 'group', groupId: randomUUID(), includeDescendants: true }, strategy: { type: 'sequential' },
	});
	const item = await f.create('Legacy item');
	const ai = await f.create('AI items', {
		type: 'content', source: { type: 'ai', libraryId: f.library.id, prompt: 'Science fiction', itemIds: [f.ids[1]!], sort: { type: 'date-added', direction: 'asc' } },
		strategy: { type: 'sequential' },
	});
	expect((await f.browse({ type: 'content', subtype: 'groups' })).entries.map(row => row.id)).toEqual([group.id]);
	expect((await f.browse({ type: 'content', subtype: 'items' })).entries.map(row => row.id)).toEqual([f.source.id, item.id]);
	expect((await f.browse({ type: 'content', subtype: 'ai' })).entries.map(row => row.id)).toEqual([ai.id]);

	f.database.sqlite.prepare('UPDATE scheduling_programs SET updated_at = ? WHERE id = ?').run('2099-01-01T00:00:00.000Z', item.id);
	expect((await f.browse({ sort: 'updated' })).entries[0]?.id).toBe(item.id);
});

it('shares decoded library media across the catalog and individual inspections', async () => {
	const f = await setup();
	const other = await f.create('Alternate Matches', { type: 'similarity', sourceProgramId: f.source.id, quantity: 3, variety: 35 });
	await f.embeddings();
	const readCorpora = vi.spyOn(SemanticRepository.prototype, 'mediaCorpora');
	const page = await f.browse({ type: 'similarity' });
	expect(page.entries.map(row => row.id)).toEqual([other.id, f.program.id]);
	expect((await readProgramInspection(f.repository, f.program.id, () => {}))?.program.id).toBe(f.program.id);
	expect((await readProgramInspection(f.repository, other.id, () => {}))?.program.id).toBe(other.id);
	expect(readCorpora.mock.calls).toEqual([[[f.library.id]]]);
});

it('retries and reclamps a local catalog page when a concurrent delete removes its only row', async () => {
	const f = await setup();
	const pageSize = catalogPageSizes[0];
	for (let index = 0; index < pageSize - 2; index += 1) {
		await f.create(`Extra ${index}`);
	}
	const last = await f.create('Zebra');
	const writer = new Database(f.database.sqlite.name);
	cleanups.unshift(async () => {
		writer.close();
	});
	const reader = new DatabaseJobReader(f.database.db);
	const readIndex = reader.repository.programCatalogIndex.bind(reader.repository);
	const reads = vi.spyOn(reader.repository, 'programCatalogIndex').mockImplementationOnce(() => {
		const index = readIndex();
		writer.prepare('DELETE FROM scheduling_programs WHERE id = ?').run(last.id);
		return index;
	});

	const result = await reader.read({ kind: 'program-catalog', query: programCatalogQuerySchema.parse({ page: 2, pageSize }) }, '1:0');
	const page = programCatalogResultSchema.parse(JSON.parse(result.body));
	expect(page).toMatchObject({ totalPrograms: pageSize, pagination: { page: 1, totalEntries: pageSize, totalPages: 1 } });
	expect(page.entries).toHaveLength(pageSize);
	expect(page.entries.some(row => row.id === last.id)).toBe(false);
	expect(reads).toHaveBeenCalledTimes(2);
});
