import { setTimeout as delay } from 'node:timers/promises';
import type { ExternalSourceHealth } from '@moirai/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { ExternalResolverRepository, SavedExternalHlsSource } from '../repository/external-resolvers.js';
import { AVAILABILITY_TIMEOUT_MS, type ExternalResolverRuntime } from './external-resolver-runtime.js';

/** Keep observations independent of channel lifetime and omit all source addresses. */
type Observation = Omit<ExternalSourceHealth, 'name' | 'programId' | 'providerCheck'> & {
	providerOffline: boolean;
};

/** Keep results for one hour after the last viewer leaves an airing of this Program. */
export const SOURCE_HEALTH_RETENTION_MS = 60 * 60_000;

/** Viewer demand is shared across channels and does not constitute a health observation. */
interface SourceActivity {
	activeUntil: number;
	observation?: Observation;
}

/** A provider can continue serving video while showing a camera outage notice. */
const OFFLINE = 'Provider reported the source offline.';
/** Retry rejected writes briefly before leaving the next attempt to a viewer-backed check. */
const OUTAGE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

/**
 * Keep the latest result per Program, logging transitions only. The database retains
 * explicit outages independently of these observations and of the worker's fallback.
 */
export class ExternalSourceMonitor {
	private readonly activity = new Map<string, SourceActivity>();

	constructor(private readonly sources: ExternalResolverRepository, private readonly logger?: FastifyBaseLogger) {}

	/** Expire before both reads and retunes, even if nobody opened Status during the idle hour. */
	private recent(id: string, now: number): SourceActivity | undefined {
		const activity = this.activity.get(id);
		if (activity && now >= activity.activeUntil + SOURCE_HEALTH_RETENTION_MS) {
			this.activity.delete(id);
			return undefined;
		}
		return activity;
	}

	/** Extend visibility using viewer requests only, without changing the last check time. */
	viewed(id: string, activeUntil: number): void {
		const activity = this.recent(id, Date.now());
		if (activity) {
			activity.activeUntil = Math.max(activity.activeUntil, activeUntil);
		}
		else {
			this.activity.set(id, { activeUntil });
		}
	}

	/** Build a snapshot without treating a saved outage as a new check after restart. */
	list(): ExternalSourceHealth[] {
		const now = Date.now();
		return this.sources.healthSources().map(({ programId, name, enabled, hook }) => {
			const disabled = enabled === 0;
			const current = disabled ? undefined : this.recent(programId, now)?.observation;
			return {
				programId, name, providerCheck: hook === null ? null : Boolean(hook),
				state: disabled ? 'disabled' : current?.state ?? 'unknown',
				reason: disabled ? 'Resolver disabled.' : current?.reason ?? null,
				outageSince: current?.outageSince ?? null,
				checkedAt: current?.checkedAt ?? null,
				lastAvailableAt: current?.lastAvailableAt ?? null,
			};
		});
	}

	/** Forget observations when a Program is deleted or its source changes. */
	forget(id: string): void {
		this.activity.delete(id);
	}

	/** Record actual worker failures or successful media reads without overriding provider evidence. */
	playback(id: string, available: boolean): void {
		const previous = this.recent(id, Date.now())?.observation;
		if (previous?.providerOffline || (available && previous?.state === 'degraded')) {
			return;
		}
		this.record(id, available ? 'available' : 'unavailable', available ? null : 'Playback failed.');
	}

	/** A provider may recover before the upstream playlist or its video becomes readable. */
	providerOnline(id: string, elapsedMs: number, priorOutage: number | null): void {
		const previous = this.recent(id, Date.now())?.observation;
		if (priorOutage !== null || previous?.state === 'unavailable') {
			this.record(id, 'unavailable', 'Waiting for readable media.', undefined, elapsedMs);
		}
		else {
			this.record(id, 'available', null, undefined, elapsedMs);
		}
	}

	/** Preserve the first failure time across retries and distinguish unknown from degraded. */
	record(id: string, state: Observation['state'], reason: string | null, since?: number, elapsedMs?: number): void {
		const now = Date.now();
		const activity = this.recent(id, now);
		if (!activity || now > activity.activeUntil) {
			return;
		}

		const previous = activity.observation;
		activity.observation = {
			state, reason, checkedAt: now, providerOffline: since !== undefined,
			lastAvailableAt: state === 'available' ? now : previous?.lastAvailableAt ?? null,
			outageSince: state === 'unavailable' ? since ?? previous?.outageSince ?? now : null,
		};
		if ((previous?.state ?? 'unknown') !== state) {
			const timing = elapsedMs === undefined ? {} : { elapsedMs, overrunMs: Math.max(0, elapsedMs - AVAILABILITY_TIMEOUT_MS) };
			this.logger?.info({ programId: id, state, reason, ...timing }, 'External source health changed');
		}
	}

	/** Keep the playback decision even if the database is temporarily unable to store it. */
	async persist(id: string, source: SavedExternalHlsSource, since: number | null): Promise<boolean> {
		try {
			await this.sources.setOutage(id, source, since);
			return true;
		}
		catch {
			this.logger?.warn({ programId: id }, 'Could not save external source outage change');
			return false;
		}
	}
}

/**
 * Share a bounded check among viewers of one saved HLS source. An explicit outage
 * blocks cached media until this provider reports recovery, including after restart.
 */
export class ProviderAvailability {
	private pending: Promise<void> | undefined;
	private readonly airings = new Set<string>();
	private lastCheck = -Infinity;
	private since: number | null;
	private unsaved = false;
	private saving = false;

	constructor(
		private readonly id: string,
		private readonly source: SavedExternalHlsSource,
		private readonly monitor: ExternalSourceMonitor,
		private readonly runtime: ExternalResolverRuntime,
		private readonly watched: (segmentId?: string) => boolean,
	) {
		this.since = source.outageSince ?? null;
	}

	/** Reject previously issued playlist and segment capabilities during a confirmed outage. */
	assertAvailable(): void {
		if (this.since !== null) {
			throw new Error(OFFLINE);
		}
	}

	/** Check on entry to a watched airing, including an existing feed shared across airings. */
	async enter(segmentId: string | undefined, signal: AbortSignal): Promise<void> {
		if (segmentId && !this.airings.has(segmentId) && this.watched(segmentId)) {
			for (const id of this.airings) {
				if (!this.watched(id)) {
					this.airings.delete(id);
				}
			}
			this.airings.add(segmentId);
			await this.check(signal);
		}
		else {
			await this.pending;
		}
		this.assertAvailable();
	}

	/** Use the same check on a warm tune, active resolver refresh or viewer-backed retry. */
	async check(signal: AbortSignal, refresh = false): Promise<void> {
		if (refresh && !this.watched()) {
			return;
		}

		// A tune, URL refresh and worker restart can all request the same result in one burst.
		if (!this.pending && Date.now() - this.lastCheck >= 1_000) {
			this.pending = this.observe(signal).finally(() => {
				this.lastCheck = Date.now();
				this.pending = undefined;
				if (this.unsaved && !this.saving) {
					void this.saveChanges(signal);
				}
			});
		}
		await this.pending;
		this.assertAvailable();
	}

	/** A failed or indeterminate status request cannot establish or end an outage. */
	private async observe(signal: AbortSignal): Promise<void> {
		const { url, resolver } = this.source;
		if (!url || !resolver?.enabled) {
			return;
		}
		const start = performance.now();
		const result = await this.runtime.availability(resolver, new URL(url), signal).catch(() => null);
		if (signal.aborted || result === undefined) {
			return;
		}

		const elapsedMs = Math.round(performance.now() - start);
		const previous = this.since;
		if (result === null) {
			if (previous !== null) {
				this.monitor.record(this.id, 'unavailable', OFFLINE + ' Latest check inconclusive.', previous, elapsedMs);
			}
			else {
				this.monitor.record(this.id, 'degraded', 'Provider check inconclusive.', undefined, elapsedMs);
			}
			return;
		}

		this.since = result ? null : previous ?? Date.now();
		if (this.since === null) {
			this.monitor.providerOnline(this.id, elapsedMs, previous);
		}
		else {
			this.monitor.record(this.id, 'unavailable', OFFLINE, this.since, elapsedMs);
		}
		if (previous !== this.since) {
			this.unsaved = true;
		}
	}

	/** Keep one write in flight and coalesce newer decisions without blocking playback. */
	private async saveChanges(signal: AbortSignal): Promise<void> {
		this.saving = true;
		try {
			let retries = 0;
			while (!signal.aborted) {
				const since = this.since;
				const saved = await this.monitor.persist(this.id, this.source, since);
				if (since !== this.since) {
					retries = 0;
					continue;
				}
				if (saved) {
					this.unsaved = false;
					return;
				}

				const wait = OUTAGE_RETRY_DELAYS_MS[retries++];
				if (wait === undefined) {
					return;
				}
				await delay(wait, undefined, { signal, ref: false }).catch(() => undefined);
			}
		}
		finally {
			this.saving = false;
		}
	}
}
