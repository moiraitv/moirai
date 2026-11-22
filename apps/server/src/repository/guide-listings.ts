import { sql } from 'drizzle-orm';
import type { MoiraiDatabase } from '../db/index.js';
import { scheduleSlots, schedulingPrograms } from '../db/schema.js';

/** Read only block presentation settings referenced by committed slot occurrences. */
export async function guideBlockSlotsForIds(db: MoiraiDatabase, ids: readonly string[]) {
	if (!ids.length) {
		return [];
	}
	return db.select({ id: scheduleSlots.id, templateId: scheduleSlots.templateId, guide: scheduleSlots.guide })
		.from(scheduleSlots).where(sql`
			${scheduleSlots.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
			AND json_extract(${scheduleSlots.guide}, '$.mode') = 'block'`);
}

/** Batch Program identities for block titles and legacy direct assignments. */
export async function guideProgramsForIds(db: MoiraiDatabase, ids: readonly string[]) {
	if (!ids.length) {
		return [];
	}
	return db.select({
		id: schedulingPrograms.id, name: schedulingPrograms.name,
		createdAt: schedulingPrograms.createdAt, updatedAt: schedulingPrograms.updatedAt,
	}).from(schedulingPrograms).where(sql`${schedulingPrograms.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`);
}
