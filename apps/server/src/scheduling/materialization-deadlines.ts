import type { MaterializationCheckpoint } from '../repository/materialization-wake-state.js';

/** Check durable checkpoints and authored revisions on this slower recovery cadence. */
export const MATERIALIZATION_RECOVERY_MS = 30 * 60_000;
/** Wait this long before retrying failed work or a channel with no usable checkpoint. */
export const MATERIALIZATION_RETRY_MS = 60_000;
/** Cap a persistently failing channel's retry delay. */
const MAX_RETRY_MS = 15 * 60_000;
/** Request an extension before the remaining committed schedule can run out. */
const COVERAGE_LEAD_MS = 2 * 60 * 60_000;

/** Time of the next eligible attempt and the delay used by the preceding attempt. */
interface Retry {
	at: number;
	delay: number;
}

/** Track deadline and backoff decisions from the latest durable checkpoint inventory. */
export class MaterializationDeadlines {
	private readonly retries = new Map<string, Retry>();

	/** Exclude channels that are still waiting for their next retry. */
	excluded(now: number): ReadonlySet<string> {
		return new Set([...this.retries].filter(([, retry]) => retry.at > now).map(([id]) => id));
	}

	/** Compute the earliest due checkpoint and advance retries only after eligible attempts. */
	update(
		checkpoints: MaterializationCheckpoint[],
		advertisedEnd: number,
		now: number,
		attemptedAt?: number,
		excluded: ReadonlySet<string> = new Set(),
	): number {
		const pending = new Set<string>();
		let earliest = Infinity;
		for (const record of checkpoints) {
			const tail = Math.min(Date.parse(record.windowEnd ?? ''), Date.parse(record.continuationAt ?? ''));
			const application = record.applyAfter ? Date.parse(record.applyAfter) : Infinity;
			// A staged edit retains its committed programming until application or actual expiry.
			if (record.applyAfter && application > now && tail > now && !record.cutover && record.health !== 'failed') {
				earliest = Math.min(earliest, application, tail);
				continue;
			}
			const needsRepair = !Number.isFinite(tail) || tail < advertisedEnd || record.cutover || record.health === 'failed';
			const due = needsRepair ? now : Math.min(application, tail - COVERAGE_LEAD_MS);
			if (due > now) {
				earliest = Math.min(earliest, due);
				continue;
			}

			pending.add(record.channelId);
			let retry = this.retries.get(record.channelId);
			if (attemptedAt !== undefined && (needsRepair || due <= attemptedAt) && !excluded.has(record.channelId) && (!retry || retry.at <= attemptedAt)) {
				const delay = retry ? Math.min(MAX_RETRY_MS, 2 * retry.delay) : MATERIALIZATION_RETRY_MS;
				retry = { at: now + delay, delay };
				this.retries.set(record.channelId, retry);
			}
			earliest = Math.min(earliest, retry?.at ?? now);
		}
		for (const id of this.retries.keys()) {
			if (!pending.has(id)) {
				this.retries.delete(id);
			}
		}
		return earliest;
	}
}
