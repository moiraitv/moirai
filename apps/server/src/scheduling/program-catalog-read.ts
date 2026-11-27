import { catalogPageSlice, eligibleSequenceEntries, filterProgramCatalog, programCatalogDefinition, programDefinitionLabel } from '@moirai/shared';
import { programCatalogRowSchema, type ProgramCatalogQuery, type ProgramCatalogResult, type ProgramInspection } from '@moirai/shared/api-contracts';
import type { Repository } from '../repository/index.js';
import { publicSchedulingProgram } from './ai-cursor.js';
import { timePhase } from './job-timing.js';
import { schedulingProgramStatuses } from './status.js';

/** Filter the global index before loading full definitions and status for the current page. */
export async function readProgramCatalog(repository: Repository, query: ProgramCatalogQuery, readComplete: () => void): Promise<ProgramCatalogResult> {
	const index = repository.programCatalogIndex();
	const filtered = filterProgramCatalog(index, query);
	const { page, start, end, pageCount } = catalogPageSlice(filtered.length, query.page, query.pageSize);
	const rows = filtered.slice(start, end);
	const ids = rows.map(row => row.id);
	const programs = ids.length ? await repository.listProgramDependencies(ids) : [];
	const catalog = ids.length ? await repository.getSchedulingCatalog(programs, ids) : null;
	readComplete();

	return timePhase('compute', () => {
		const statuses = new Map((catalog ? schedulingProgramStatuses(programs, catalog, ids) : []).map(status => [status.programId, status]));
		return {
			entries: rows.map(row => ({ id: row.id, name: row.name, type: row.type, definition: programDefinitionLabel(row), referenceCount: row.referenceCount,
				status: programCatalogRowSchema.shape.status.parse(statuses.get(row.id)) })),
			totalPrograms: index.length,
			pagination: { page, pageSize: query.pageSize, totalEntries: filtered.length, totalPages: pageCount },
		};
	});
}

/** Read a Program and its direct display relationships, including off-page and inactive steps. */
export async function readProgramInspection(repository: Repository, id: string, readComplete: () => void): Promise<ProgramInspection | null> {
	const programs = await repository.listProgramDependencies([id]);
	const program = programs.find(entry => entry.id === id);
	if (!program) {
		return null;
	}

	const config = program.config;
	const relatedIds = config.type === 'sequence' ? [...new Set(config.entries.map(entry => entry.programId))]
		: config.type === 'similarity' ? [config.sourceProgramId] : [];
	const statusIds = config.type === 'sequence' ? [...new Set(eligibleSequenceEntries(config).map(entry => entry.programId))] : [];
	const [catalog, related] = await Promise.all([
		repository.getSchedulingCatalog(programs, [id]),
		repository.guideProgramsForIds(relatedIds),
	]);
	readComplete();

	return timePhase('compute', () => {
		const [status, ...relatedStatuses] = schedulingProgramStatuses(programs, catalog, [id, ...statusIds]);
		const sourceName = config.type === 'similarity' ? related.find(entry => entry.id === config.sourceProgramId)?.name ?? null : null;
		return {
			program: publicSchedulingProgram(program),
			definition: programDefinitionLabel(programCatalogDefinition(config, sourceName)),
			status: status!,
			relatedPrograms: related.map(({ id, name }) => ({ id, name })),
			relatedStatuses,
		};
	});
}
