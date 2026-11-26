/** Shared wait for optional opening subtitle and credit assets on a live tune. */
export const OPENING_SUBTITLE_BUDGET_MS = 120;
/** Limit retained snapshots and pending operations when the schedule is dense. */
const MAX_QUEUED_ASSETS = 128;
/** Give the next publication time to reference a newly completed snapshot. */
const SNAPSHOT_GRACE_MS = 2 * 60_000;
/** Let a follow-up pass try the next eligible candidate after a failed preparation. */
const FAILURE_RETRY_MS = 2 * 60_000;

/** Optional work was accepted for later preparation or admission is temporarily full. */
export class SubtitleAssetDeferredError extends Error {
	constructor(message = 'Some subtitle or credit assets are still being prepared') {
		super(message);
	}
}

/** An expired part can still use a cache hit, but never starts another extraction. */
export class SubtitleAssetExpiredError extends Error {}

/** Submit an immutable asset operation identified by its versioned source. */
export type SubtitleAssetPreparation = <T>(key: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T>;

/** One source operation shared by repeated airings and multiple publication attempts. */
interface SubtitleAssetJob {
	channelId: string;
	airtime: number;
	finish: number;
	airings: Map<number, number>;
	work: (signal: AbortSignal) => Promise<unknown>;
	result: Promise<unknown>;
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
	deferred: boolean;
}

/**
 * Prepare missing snapshots in airtime order with a single active extraction. Publications use
 * existing snapshots immediately and can release their wait while the same operation continues.
 */
export class SubtitleAssetQueue {
	private readonly queued = new Map<string, SubtitleAssetJob>();
	private readonly warmed = new Map<string, number>();
	private readonly failures = new Map<string, { channelId: string; expires: number; cause: unknown }>();
	private active: { job: SubtitleAssetJob; key: string; controller: AbortController } | undefined;
	private scheduled: NodeJS.Immediate | undefined;
	private closed = false;

	constructor(private readonly ready: (channelId: string) => void) {}

	/** Return a live-wait callback for one part, sharing the absolute deadline across a tune. */
	at(channelId: string, airtime: number, finish: number, remaining: () => number): SubtitleAssetPreparation {
		return (key, work) => {
			if (finish <= Date.now()) {
				return Promise.reject(new SubtitleAssetExpiredError());
			}
			return this.prepare(channelId, airtime, finish, key, work, remaining());
		};
	}

	/** Keep in-flight and recently prepared files long enough to publish them. */
	protects(channelId: string): boolean {
		return this.active?.job.channelId === channelId || (this.warmed.get(channelId) ?? 0) > Date.now();
	}

	/** Discard a removed channel's queued work and stop its active extraction. */
	async remove(channelId: string): Promise<void> {
		this.warmed.delete(channelId);
		for (const [key, job] of this.queued) {
			if (job.channelId === channelId) {
				this.queued.delete(key);
				job.reject(new SubtitleAssetDeferredError());
			}
		}
		for (const [key, failure] of this.failures) {
			if (failure.channelId === channelId) {
				this.failures.delete(key);
			}
		}
		if (this.active?.job.channelId === channelId) {
			this.active.controller.abort();
			await this.active.job.result.catch(() => undefined);
		}
	}

	/** Stop queued work and drain the single active operation before deleting private files. */
	async close(): Promise<void> {
		this.closed = true;
		clearImmediate(this.scheduled);
		for (const job of this.queued.values()) {
			job.reject(new SubtitleAssetDeferredError());
		}
		this.queued.clear();
		this.warmed.clear();
		this.failures.clear();
		this.active?.controller.abort();
		await this.active?.job.result.catch(() => undefined);
	}

	/** Share an existing job or admit a missing asset under the same bounded queue. */
	private async prepare<T>(channelId: string, airtime: number, finish: number, key: string, work: (signal: AbortSignal) => Promise<T>, wait: number): Promise<T> {
		key = JSON.stringify([channelId, key]);
		const failed = this.failures.get(key);
		if (failed && failed.expires > Date.now()) {
			throw failed.cause;
		}
		this.failures.delete(key);
		let job = this.active?.key === key ? this.active.job : this.queued.get(key);
		if (!job) {
			if (this.closed) {
				throw new SubtitleAssetDeferredError();
			}
			if (this.queued.size >= MAX_QUEUED_ASSETS) {
				this.pruneExpired();
			}
			if (this.queued.size >= MAX_QUEUED_ASSETS) {
				const farthest = [...this.queued].sort((left, right) => right[1].airtime - left[1].airtime)[0]!;
				if (farthest[1].airtime <= airtime) {
					throw new SubtitleAssetDeferredError();
				}
				this.queued.delete(farthest[0]);
				farthest[1].reject(new SubtitleAssetDeferredError());
			}
			let resolve!: SubtitleAssetJob['resolve'];
			let reject!: SubtitleAssetJob['reject'];
			const result = new Promise<unknown>((done, fail) => {
				resolve = done;
				reject = fail;
			});
			void result.catch(() => undefined);
			job = { channelId, airtime, finish, airings: new Map(), result, resolve, reject, work, deferred: false };
			this.queued.set(key, job);
			this.kick();
		}
		job.airings.set(airtime, Math.max(job.airings.get(airtime) ?? -Infinity, finish));
		job.airtime = Math.min(job.airtime, airtime);
		if (finish > job.finish) {
			job.finish = finish;
			job.work = work;
		}
		if (wait <= 0) {
			job.deferred = true;
			throw new SubtitleAssetDeferredError();
		}
		let timeout: NodeJS.Timeout | undefined;
		try {
			const elapsed = new Promise<never>((_, reject) => {
				timeout = setTimeout(() => {
					job.deferred = true;
					reject(new SubtitleAssetDeferredError());
				}, wait);
			});
			return await Promise.race([job.result as Promise<T>, elapsed]);
		}
		finally {
			clearTimeout(timeout);
		}
	}

	/** Drop expired airings and prioritize each shared asset by its earliest remaining use. */
	private pruneExpired(): void {
		const now = Date.now();
		for (const [key, job] of this.queued) {
			if (job.finish <= now) {
				this.queued.delete(key);
				job.reject(new SubtitleAssetExpiredError());
				continue;
			}
			job.airtime = Infinity;
			for (const [airtime, finish] of job.airings) {
				if (finish <= now) {
					job.airings.delete(airtime);
				}
				else {
					job.airtime = Math.min(job.airtime, airtime);
				}
			}
		}
	}

	/** Start the earliest admitted operation and notify publications only after usable output exists. */
	private kick(): void {
		if (this.closed || this.active || this.scheduled || !this.queued.size) {
			return;
		}
		this.scheduled = setImmediate(() => {
			this.scheduled = undefined;
			this.pruneExpired();
			const earliest = [...this.queued].sort((left, right) => left[1].airtime - right[1].airtime)[0];
			if (!earliest || this.closed) {
				return;
			}
			const [key, job] = earliest;
			this.queued.delete(key);
			const controller = new AbortController();
			this.active = { key, job, controller };
			void Promise.resolve().then(() => job.work(controller.signal)).then(value => {
				job.resolve(value);
				if (job.deferred && !controller.signal.aborted) {
					this.warmed.set(job.channelId, Date.now() + SNAPSHOT_GRACE_MS);
					this.ready(job.channelId);
				}
			}, error => {
				job.reject(error);
				if (!controller.signal.aborted && !(error instanceof SubtitleAssetDeferredError)) {
					this.failures.set(key, { channelId: job.channelId, expires: Date.now() + FAILURE_RETRY_MS, cause: error });
					if (this.failures.size > MAX_QUEUED_ASSETS) {
						this.failures.delete(this.failures.keys().next().value!);
					}
					if (job.deferred) {
						this.ready(job.channelId);
					}
				}
			}).finally(() => {
				this.active = undefined;
				this.kick();
			});
		}).unref();
	}
}
