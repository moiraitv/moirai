import { sql } from 'drizzle-orm';
import type { ProgramCatalogIndexEntry } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { schedulingPrograms } from '../db/schema.js';
import type { CursorCompatibleProgram } from '../scheduling/ai-cursor.js';
import { programFromRow } from './program-record.js';
import { programReferences } from './resource-usage.js';

/** Read stable display fields and count authored references in a single catalog-wide projection. */
export function readProgramCatalogIndex(db: MoiraiDatabase): ProgramCatalogIndexEntry[] {
	return db.all<ProgramCatalogIndexEntry>(sql`
		WITH refs AS (${programReferences()}), counts AS (
			SELECT target, count(*) AS uses FROM refs GROUP BY target
		)
		SELECT p.id, p.name, p.updated_at AS updatedAt, json_extract(p.config, '$.type') AS type,
			coalesce(json_extract(p.config, '$.source.type'), json_extract(p.config, '$.sourceType')) AS sourceType,
			source.name AS sourceName, json_extract(p.config, '$.theme') AS theme,
			json_array_length(p.config, '$.entries') AS stepCount, coalesce(counts.uses, 0) AS referenceCount
		FROM scheduling_programs p
		LEFT JOIN scheduling_programs source ON source.id = json_extract(p.config, '$.sourceProgramId')
		LEFT JOIN counts ON counts.target = p.id
		ORDER BY p.name, p.id`);
}

/** Load the page or inspection roots and the Programs needed to evaluate their status. */
export async function listProgramDependencies(db: MoiraiDatabase, ids: readonly string[]): Promise<CursorCompatibleProgram[]> {
	if (!ids.length) {
		return [];
	}

	// Follow only eligible Sequence steps, with UNION deduplication for shared or cyclic input.
	const rows = await db.select().from(schedulingPrograms).where(sql`${schedulingPrograms.id} IN (
		WITH RECURSIVE reachable(id) AS (
			SELECT value FROM json_each(${JSON.stringify(ids)})
			UNION
			SELECT json_extract(p.config, '$.sourceProgramId') FROM reachable r JOIN scheduling_programs p ON p.id = r.id
			WHERE json_extract(p.config, '$.type') = 'similarity'
			UNION
			SELECT json_extract(e.value, '$.programId') FROM reachable r JOIN scheduling_programs p ON p.id = r.id,
				json_each(p.config, '$.entries') e
			WHERE json_extract(p.config, '$.type') = 'sequence'
				AND (coalesce(json_extract(p.config, '$.ordering.type'), '') <> 'chance' OR json_extract(e.value, '$.count') > 0)
		)
		SELECT id FROM reachable
	)`);
	return rows.map(row => programFromRow(row));
}
