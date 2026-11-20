import { randomUUID } from 'node:crypto';
import { eq, sql, type SQL } from 'drizzle-orm';
import { programConfigSchema, type ExternalMediaSourceType } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { externalSourceCutovers, schedulingPrograms } from '../db/schema.js';
import { instantMilliseconds } from '../db/instant.js';
import { externalMediaUrl } from '../media/external-media-url.js';
import { SchedulingValidationError } from '../scheduling/validation.js';
import { currentTimestamp } from '../time.js';
import { StaleSemanticDecisionError } from './semantic.js';

/** Rotate an address without replaying identity or scheduling fields from an earlier read. */
export function updateExternalProgramSource(db: MoiraiDatabase, id: string, sourceUrl: string, metadataPatch?: SQL) {
	return db.transaction(tx => {
		const current = tx.select({ config: schedulingPrograms.config }).from(schedulingPrograms)
			.where(eq(schedulingPrograms.id, id)).get();
		if (!current) {
			return undefined;
		}
		const config = programConfigSchema.parse(current.config);
		if (config.type !== 'external-media') {
			throw new SchedulingValidationError('Only External Media Programs accept a source URL');
		}
		return tx.update(schedulingPrograms).set({
			externalMediaUrl: externalMediaUrl(sourceUrl, config.sourceType).href,
			updatedAt: currentTimestamp(),
			config: metadataPatch,
		}).where(eq(schedulingPrograms.id, id)).returning().get();
	});
}

/** Check the latest URL and type in the same transaction as a configuration or address edit. */
export function prepareExternalProgramUpdate(
	db: Pick<MoiraiDatabase, 'select'>,
	id: string,
	nextType: ExternalMediaSourceType | undefined,
	sourceUrl: string | undefined,
): { source?: string; sourceTypeChanged: boolean } | undefined {
	const latest = db.select({ config: schedulingPrograms.config, url: schedulingPrograms.externalMediaUrl })
		.from(schedulingPrograms).where(eq(schedulingPrograms.id, id)).get();
	if (!latest) {
		return undefined;
	}
	const current = programConfigSchema.parse(latest.config);
	if (current.type !== 'external-media') {
		throw new SchedulingValidationError('Only External Media Programs accept a source URL');
	}

	const sourceType = nextType ?? current.sourceType;
	const sourceTypeChanged = sourceType !== current.sourceType;
	if (sourceUrl !== undefined) {
		return { source: externalMediaUrl(sourceUrl, sourceType).href, sourceTypeChanged };
	}
	if (sourceTypeChanged) {
		if (!latest.url) {
			throw new SchedulingValidationError('A source URL is required to change the External Media source type');
		}
		externalMediaUrl(latest.url, sourceType);
	}
	return { sourceTypeChanged };
}

/** Queue a format change for authored assignments and channels still airing a removed assignment. */
export function requestExternalSourceCutover(db: Pick<MoiraiDatabase, 'run'>, programId: string, requestedAt: string): void {
	db.run(sql`
		INSERT INTO external_source_cutovers (channel_id, revision, requested_at)
		SELECT schedule.channel_id, ${randomUUID()}, ${requestedAt}
		FROM channel_schedules AS schedule
		WHERE schedule.default_program_id = ${programId}
			OR schedule.default_template_id IN (SELECT template_id FROM schedule_slots WHERE program_id = ${programId})
			OR EXISTS (
				SELECT 1 FROM channel_schedule_layers AS layer
				WHERE layer.channel_id = schedule.channel_id AND (
					layer.program_id = ${programId}
					OR layer.template_id IN (SELECT template_id FROM schedule_slots WHERE program_id = ${programId})
				)
			)
			OR EXISTS (
				SELECT 1 FROM materialized_timeline_segments AS segment
				WHERE segment.channel_id = schedule.channel_id AND segment.program_id = ${programId}
					AND ${instantMilliseconds(sql`segment.finishes_at`)} > ${Date.parse(requestedAt)}
			)
		ON CONFLICT (channel_id) DO UPDATE SET revision = excluded.revision, requested_at = excluded.requested_at
	`);
}

/** Consume only the cutover seen by this timeline proposal, inside its commit transaction. */
export function consumeExternalSourceCutover(db: Pick<MoiraiDatabase, 'select' | 'delete'>, channelId: string, expectedRevision: string | null): void {
	const request = db.select({ revision: externalSourceCutovers.revision }).from(externalSourceCutovers)
		.where(eq(externalSourceCutovers.channelId, channelId)).get();
	if ((request?.revision ?? null) !== expectedRevision) {
		throw new StaleSemanticDecisionError('External source changed during timeline generation; retry scheduling');
	}
	if (request) {
		db.delete(externalSourceCutovers).where(eq(externalSourceCutovers.channelId, channelId)).run();
	}
}
