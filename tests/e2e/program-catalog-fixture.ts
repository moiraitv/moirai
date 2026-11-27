import type { Page } from '@playwright/test';
import { catalogPageSlice, eligibleSequenceEntries, filterProgramCatalog, programCatalogDefinition, programDefinitionLabel, type SchedulingProgram, type SchedulingProgramStatus } from '@moirai/shared';
import { programCatalogQuerySchema, programCatalogRowSchema } from '@moirai/shared/api-contracts';

export const programCatalogRoute = /\/api\/v1\/programs\/catalog(?:\?|$)/u;

interface ProgramCatalogFixture {
	programs: readonly SchedulingProgram[];
	programStatuses?: readonly SchedulingProgramStatus[];
}

export async function mockProgramCatalog(page: Page, getFixture: () => ProgramCatalogFixture) {
	await page.route(programCatalogRoute, route => {
		const query = programCatalogQuerySchema.parse(Object.fromEntries(new URL(route.request().url()).searchParams));
		const { programs, programStatuses } = getFixture();
		const byId = new Map(programs.map(program => [program.id, program]));
		const statusById = new Map(programStatuses?.map(status => [status.programId, status]));
		const counts = new Map<string, number>();
		for (const { config } of programs) {
			const refs = config.type === 'similarity' ? [config.sourceProgramId]
				: config.type === 'sequence' ? config.entries.map(entry => entry.programId) : [];
			for (const id of refs) {
				counts.set(id, (counts.get(id) ?? 0) + 1);
			}
		}
		const results = filterProgramCatalog(programs.map(({ id, name, updatedAt, config }) => ({
			id, name, updatedAt, referenceCount: counts.get(id) ?? 0,
			...programCatalogDefinition(config, config.type === 'similarity' ? byId.get(config.sourceProgramId)?.name ?? null : null),
		})), query);
		const { page, pageCount, start, end } = catalogPageSlice(results.length, query.page, query.pageSize);
		return route.fulfill({ json: {
			entries: results.slice(start, end).map(row => ({
				id: row.id, name: row.name, type: row.type, definition: programDefinitionLabel(row), referenceCount: row.referenceCount,
				status: programCatalogRowSchema.shape.status.parse(statusById.get(row.id) ?? emptyStatus(row.id)),
			})),
			totalPrograms: programs.length,
			pagination: { page, pageSize: query.pageSize, totalEntries: results.length, totalPages: pageCount },
		} });
	});
	await page.route('**/api/v1/programs/*/inspection', route => {
		const id = new URL(route.request().url()).pathname.split('/').at(-2);
		const { programs, programStatuses = [] } = getFixture();
		const program = programs.find(program => program.id === id);
		if (!program) {
			return route.fulfill({ status: 404, json: { message: 'Program not found' } });
		}
		const { config } = program;
		const relatedIds = config.type === 'sequence' ? config.entries.map(entry => entry.programId)
			: config.type === 'similarity' ? [config.sourceProgramId] : [];
		const statusIds = config.type === 'sequence' ? eligibleSequenceEntries(config).map(entry => entry.programId) : [];
		const relatedPrograms = programs.filter(entry => relatedIds.includes(entry.id)).map(({ id, name }) => ({ id, name }));
		return route.fulfill({ json: {
			program, relatedPrograms,
			definition: programDefinitionLabel(programCatalogDefinition(config, config.type === 'similarity' ? relatedPrograms[0]?.name ?? null : null)),
			status: programStatuses.find(status => status.programId === program.id) ?? emptyStatus(program.id),
			relatedStatuses: programStatuses.filter(status => statusIds.includes(status.programId)),
		} });
	});
}

function emptyStatus(id: string): SchedulingProgramStatus {
	return { programId: id, health: 'empty', sourceLabel: '', indexedItemCount: 0, availableItemCount: 0, previewItems: [] };
}
