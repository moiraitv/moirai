import { randomUUID } from 'node:crypto';
import type { LiveEvent } from '@moirai/shared';
import type { BackgroundActivitySnapshot, MarkerActivityItem, RecentActivity } from '@moirai/shared/api-contracts';
import type { ScheduleActivity } from '../scheduling/activity.js';
import type { LiveEventPublisher } from './live-events.js';

/** Retain operator-visible outcomes for ten minutes within the current server process. */
export const BACKGROUND_ACTIVITY_HISTORY_MS = 10 * 60_000;

/** Cap individual outcomes independently of the automatic marker aggregate. */
export const BACKGROUND_ACTIVITY_HISTORY_LIMIT = 100;

/** Limit invalidations from concurrent scanners and short marker jobs. */
const ACTIVITY_UPDATE_INTERVAL_MS = 1_000;

/** Aggregate automatic outcomes in one-second buckets so high-volume work has bounded storage. */
const MARKER_BUCKET_MS = 1_000;

/** Include the partial bucket at the older edge of the history window. */
const MARKER_BUCKET_LIMIT = BACKGROUND_ACTIVITY_HISTORY_MS / MARKER_BUCKET_MS + 1;

/** One individually retained terminal operation. */
type IndividualActivity = Exclude<RecentActivity, { kind: 'marker-checks' }>;

/** Count one outcome per automatic marker job that performed work. */
type MarkerCounts = Extract<RecentActivity, { kind: 'marker-checks' }>['counts'];

/** Aggregate terminal counts and remember when the latest job finished in a bucket. */
interface MarkerBucket {
	counts: MarkerCounts;
	finishedAt: number;
}

/**
 * Observe work owned by the scanner, materializer, and marker service. Snapshots are in memory and
 * can be read independently of the job queues and the database.
 */
export class BackgroundActivity {
	private readonly scans = new Map<string, BackgroundActivitySnapshot['scans'][number]>();
	private readonly channels = new Map<string, BackgroundActivitySnapshot['schedules'][number]>();
	private schedulePass: BackgroundActivitySnapshot['schedules'][number] | null = null;
	private markers: BackgroundActivitySnapshot['markers'] = null;
	private readonly recent: IndividualActivity[] = [];
	private readonly markerBuckets = new Map<number, MarkerBucket>();
	private notification: ReturnType<typeof setTimeout> | undefined;
	private closed = false;

	constructor(private readonly events: LiveEventPublisher, private readonly now = Date.now) {}

	/** Mirror the scanner's throttled phase counts and terminal events. */
	observeScan(data: Extract<LiveEvent, { type: 'scan.changed' }>['data']): void {
		if (data.status === 'running') {
			this.scans.set(data.libraryId, {
				id: data.scanId, libraryId: data.libraryId,
				progress: data.progress ?? { phase: 'discovering', processedCount: 0, totalCount: null },
			});
		}
		else {
			this.scans.delete(data.libraryId);
			this.record({
				kind: 'scan', id: data.scanId, libraryId: data.libraryId, outcome: data.status,
				finishedAt: new Date(this.now()).toISOString(),
			});
		}
		this.changed();
	}

	/** Clear live progress if a scan exits before it could publish a terminal record. */
	failScan(libraryId: string): void {
		const scan = this.scans.get(libraryId);
		if (scan) {
			this.scans.delete(libraryId);
			this.record({ kind: 'scan', id: scan.id, libraryId, outcome: 'failed', finishedAt: new Date(this.now()).toISOString() });
			this.changed();
		}
	}

	/** Show admitted passes and channel work, retaining outcomes only for actual attempts. */
	observeSchedule(update: Parameters<ScheduleActivity>[0]): void {
		if ('channelId' in update) {
			const { channelId, phase } = update;
			if (phase === 'generating') {
				this.channels.set(channelId, { id: randomUUID(), channelId, phase });
			}
			else {
				this.finishSchedule(this.channels.get(channelId)?.id ?? randomUUID(), channelId, phase);
				this.channels.delete(channelId);
			}
		}
		else if (update.phase === 'failed') {
			for (const channel of this.channels.values()) {
				this.finishSchedule(channel.id, channel.channelId, 'failed');
			}
			if (!this.channels.size) {
				this.finishSchedule(this.schedulePass?.id ?? randomUUID(), null, 'failed');
			}
		}
		else if (update.phase === 'ended') {
			this.channels.clear();
			this.schedulePass = null;
		}
		else {
			this.schedulePass = { id: this.schedulePass?.id ?? randomUUID(), channelId: null, phase: update.phase };
		}
		this.changed();
	}

	/** Replace the summary of the current marker lookup and admitted queue. */
	updateMarkers(markers: BackgroundActivitySnapshot['markers']): void {
		if (!markers && !this.markers) {
			return;
		}
		this.markers = markers;
		this.changed();
	}

	/** Retain manual refreshes individually and group automatic checks by terminal outcome. */
	finishMarker(id: string, item: MarkerActivityItem, outcome: IndividualActivity['outcome'], manual: boolean): void {
		const now = this.now();
		if (manual) {
			this.record({ kind: 'marker-refresh', id, item, outcome, finishedAt: new Date(now).toISOString() });
		}
		else if (outcome !== 'partial') {
			const key = Math.floor(now / MARKER_BUCKET_MS);
			const bucket = this.markerBuckets.get(key) ?? {
				counts: { complete: 0, failed: 0, cancelled: 0 }, finishedAt: now,
			};
			bucket.counts[outcome]++;
			bucket.finishedAt = now;
			this.markerBuckets.set(key, bucket);
			this.prune(now);
			if (this.markerBuckets.size > MARKER_BUCKET_LIMIT) {
				this.markerBuckets.delete(this.markerBuckets.keys().next().value!);
			}
		}
		this.changed();
	}

	/** Read a complete snapshot, including work that began before the browser connected. */
	snapshot(): BackgroundActivitySnapshot {
		this.prune(this.now());
		const recent: RecentActivity[] = [...this.recent];
		const automatic = this.recentAutomaticMarkers();
		if (automatic) {
			recent.push(automatic);
		}
		recent.sort((left, right) => right.finishedAt.localeCompare(left.finishedAt));

		return {
			scans: [...this.scans.values()],
			schedules: this.channels.size ? [...this.channels.values()] : this.schedulePass ? [this.schedulePass] : [],
			markers: this.markers,
			recent,
		};
	}

	/** Release a pending notification during application shutdown. */
	close(): void {
		this.closed = true;
		clearTimeout(this.notification);
		this.notification = undefined;
	}

	/** Append an outcome after a channel write acknowledgement or an interrupted attempt. */
	private finishSchedule(id: string, channelId: string | null, outcome: IndividualActivity['outcome']): void {
		this.record({ kind: 'schedule', id, channelId, outcome, finishedAt: new Date(this.now()).toISOString() });
	}

	/** Keep the newest individual results inside both the time and count limits. */
	private record(activity: IndividualActivity): void {
		this.prune(this.now());
		this.recent.unshift(activity);
		if (this.recent.length > BACKGROUND_ACTIVITY_HISTORY_LIMIT) {
			this.recent.pop();
		}
	}

	/** Drop outcomes outside the display window even when no work is currently running. */
	private prune(now: number): void {
		const cutoff = now - BACKGROUND_ACTIVITY_HISTORY_MS;
		while (this.recent.length && Date.parse(this.recent.at(-1)!.finishedAt) <= cutoff) {
			this.recent.pop();
		}
		for (const [key, bucket] of this.markerBuckets) {
			if (bucket.finishedAt > cutoff) {
				break;
			}
			this.markerBuckets.delete(key);
		}
	}

	/** Roll recent automatic marker jobs up into a single Status row. */
	private recentAutomaticMarkers(): Extract<RecentActivity, { kind: 'marker-checks' }> | undefined {
		const counts = { complete: 0, failed: 0, cancelled: 0 };
		let finishedAt = 0;
		for (const bucket of this.markerBuckets.values()) {
			counts.complete += bucket.counts.complete;
			counts.failed += bucket.counts.failed;
			counts.cancelled += bucket.counts.cancelled;
			finishedAt = Math.max(finishedAt, bucket.finishedAt);
		}
		if (this.markerBuckets.size) {
			return { kind: 'marker-checks', counts, finishedAt: new Date(finishedAt).toISOString() };
		}
	}

	/** Notify browsers that the snapshot changed, regardless of how many producers updated it. */
	private changed(): void {
		if (this.closed) {
			return;
		}
		this.notification ??= setTimeout(() => {
			this.notification = undefined;
			this.events.publish({ type: 'background-activity.changed', data: {} });
		}, ACTIVITY_UPDATE_INTERVAL_MS).unref();
	}
}
