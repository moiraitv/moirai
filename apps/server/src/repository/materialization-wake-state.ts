import { createHash } from 'node:crypto';
import type { MoiraiDatabase } from '../db/index.js';

/** Scheduling deadlines from persisted checkpoints, including channels without a successful commit. */
export interface MaterializationCheckpoint {
	channelId: string;
	health: 'ready' | 'pending' | 'generating' | 'failed' | null;
	windowEnd: string | null;
	continuationAt: string | null;
	applyAfter: string | null;
	cutover: number;
}

/** Read deadline columns without loading segments, issues, or cursor state. */
export function readMaterializationDeadlines(db: MoiraiDatabase): MaterializationCheckpoint[] {
	return db.$client.prepare(`
		SELECT s.channel_id AS channelId, m.status AS health, m.window_end AS windowEnd,
			m.continuation_at AS continuationAt, m.apply_after AS applyAfter,
			EXISTS(SELECT 1 FROM external_source_cutovers c WHERE c.channel_id = s.channel_id) AS cutover
		FROM channel_schedules s LEFT JOIN timeline_materializations m ON m.channel_id = s.channel_id
	`).all() as MaterializationCheckpoint[];
}

/** Identify authoritative scheduling edits from durable revision columns without loading the catalog. */
export function readMaterializationInputRevision(db: MoiraiDatabase): string {
	const updates = db.$client.prepare(`
		SELECT 'schedule' AS domain, channel_id AS id, updated_at AS stamp FROM channel_schedules
		UNION ALL SELECT 'channel-marker', c.id, json_extract(c.config, '$.introCreditSkipping')
			FROM channel_schedules s JOIN channels c ON c.id = s.channel_id
			WHERE json_type(c.config, '$.introCreditSkipping') = 'object'
		UNION ALL SELECT 'program', id, updated_at FROM scheduling_programs
		UNION ALL SELECT 'template', id, coalesce(scheduling_updated_at, updated_at) FROM schedule_templates
		UNION ALL SELECT 'filler', id, updated_at FROM filler_presets
		UNION ALL SELECT 'library', id, json_array(enabled, source_availability, last_indexed_change_at, reconciliation_revision) FROM libraries
		UNION ALL SELECT 'playback', key, updated_at FROM settings WHERE key = 'playback'
		ORDER BY domain, id
	`).raw().all();
	return createHash('sha256').update(JSON.stringify(updates)).digest('hex');
}
