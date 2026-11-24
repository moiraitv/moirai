import { and, eq, gt, sql } from 'drizzle-orm';
import type { MoiraiDatabase } from '../db/index.js';
import { rtspProbeHints, schedulingPrograms } from '../db/schema.js';

/** Match only configured RTSP Programs, including when writing asynchronous probe results. */
function rtspProgram(programId: string) {
	return and(
		eq(schedulingPrograms.id, programId),
		sql`json_extract(${schedulingPrograms.config}, '$.type') = 'external-media'`,
		sql`json_extract(${schedulingPrograms.config}, '$.sourceType') = 'rtsp-live'`,
	);
}

/** Persist disposable probe metadata without including it in catalog reads or backups. */
export class RtspProbeHintRepository {
	constructor(private readonly db: MoiraiDatabase) {}

	/** Read a saved source and its hint, applying a freshness cutoff for worker use. */
	source(programId: string, now?: number) {
		const eligible = now === undefined ? undefined : gt(rtspProbeHints.expiresAt, now);
		return this.db.select({
			url: schedulingPrograms.externalMediaUrl,
			cached: { fingerprint: rtspProbeHints.fingerprint, expiresAt: rtspProbeHints.expiresAt, hint: rtspProbeHints.hint },
		}).from(schedulingPrograms)
			.leftJoin(rtspProbeHints, and(eq(rtspProbeHints.programId, schedulingPrograms.id), eligible))
			.where(rtspProgram(programId)).get();
	}

	/** Commit the sample only if its Program still owns the address that was probed. */
	async store(programId: string, url: string, fingerprint: string, expiresAt: number, hint: unknown): Promise<void> {
		this.db.transaction(tx => {
			const source = tx.select({ id: schedulingPrograms.id }).from(schedulingPrograms)
				.where(and(rtspProgram(programId), eq(schedulingPrograms.externalMediaUrl, url))).get();
			if (source) {
				tx.insert(rtspProbeHints).values({ programId, fingerprint, expiresAt, hint })
					.onConflictDoUpdate({ target: rtspProbeHints.programId, set: { fingerprint, expiresAt, hint } }).run();
			}
		});
	}

	/** Force the next worker attempt to discover the stream topology again. */
	async discard(programId: string): Promise<void> {
		this.db.delete(rtspProbeHints).where(eq(rtspProbeHints.programId, programId)).run();
	}
}
