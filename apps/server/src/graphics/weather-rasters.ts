/** Separate opening and fade rasters from optional animation poses. */
export type WeatherRasterKind = 'poster' | 'motion';

/** Retain encoded poses across viewers and keep motion from evicting posters. */
const cacheLimits = {
	poster: { bytes: 8 * 1024 * 1024, entries: 128 },
	motion: { bytes: 24 * 1024 * 1024, entries: 128 },
} as const;

/** Limit unused warmed posters within the existing poster partition. */
const prefetchLimits = { bytes: 4 * 1024 * 1024, entries: 64 } as const;

/** Reserve two active slots for posters and bound the distinct posters waiting for admission. */
const rasterLimit = { active: 6, motion: 4, waitingPosters: 8 } as const;

/** Pending work shared by streams that need the same encoded pixels. */
interface RasterJob {
	kind: WeatherRasterKind;
	key: string;
	render: () => Promise<Buffer>;
	promise: Promise<Buffer | undefined>;
	complete: (png: Buffer | undefined) => void;
	consumers: Set<AbortSignal>;
	speculative: boolean;
	prefetchSignal?: AbortSignal;
}

/**
 * Bound live weather raster work and retain its encoded output across streams. Pending
 * posters take priority over animation, and disconnected streams can release queued work.
 */
export class WeatherRasters {
	private readonly ready = { poster: new Map<string, Buffer>(), motion: new Map<string, Buffer>() };
	private readonly bytes = { poster: 0, motion: 0 };
	private readonly jobs = new Map<string, RasterJob>();
	private readonly waiting = new Set<RasterJob>();
	private readonly prefetched = new Set<string>();
	private prefetchedBytes = 0;
	private prefetchActive = false;
	private active = 0;
	private activeMotion = 0;
	private closed = false;
	private prefetchBlocked = false;

	constructor(private readonly onPrefetchSlot?: () => void) {}

	/** Read a finished raster and keep frequently reused frames resident. */
	get(kind: WeatherRasterKind, key: string): Buffer | undefined {
		const entries = this.ready[kind];
		const png = entries.get(key);
		if (png) {
			if (kind === 'poster' && this.prefetched.delete(key)) {
				this.prefetchedBytes -= png.length;
			}
			entries.delete(key);
			entries.set(key, png);
		}
		return png;
	}

	/** Join matching work or admit a new render without queuing optional poses. */
	request(kind: WeatherRasterKind, key: string, signal: AbortSignal, render: () => Promise<Buffer>): Promise<Buffer | undefined> | undefined {
		if (signal.aborted || this.closed) {
			return undefined;
		}
		const png = this.get(kind, key);
		if (png) {
			return Promise.resolve(png);
		}

		this.discardAbandoned();
		const id = kind + ':' + key;
		const existing = this.jobs.get(id);
		if (existing) {
			existing.speculative = false;
			if (this.waiting.has(existing)) {
				existing.consumers.add(signal);
			}
			return existing.promise;
		}
		const full = this.active >= rasterLimit.active;
		if (kind === 'motion' ? full || this.activeMotion + Number(this.prefetchActive) >= rasterLimit.motion || this.waiting.size > 0
			: full && this.waiting.size >= rasterLimit.waitingPosters) {
			return undefined;
		}

		const job = this.createJob(kind, key, signal, render);
		if (full) {
			this.waiting.add(job);
		}
		else {
			this.start(job);
		}
		return job.promise;
	}

	/** Check the poster cache without promoting unused background output. */
	hasPoster(key: string): boolean {
		return this.ready.poster.has(key);
	}

	/** Reclaim speculative posters that no longer match a planned appearance. */
	discardPrefetched(keep: ReadonlySet<string>): void {
		for (const key of this.prefetched) {
			if (!keep.has(key)) {
				this.evict('poster', key);
			}
		}
	}

	/** Start one unqueued poster when at least two other live slots can remain free. */
	prefetch(key: string, signal: AbortSignal, render: () => Promise<Buffer>): Promise<Buffer | undefined> | undefined {
		if (signal.aborted || this.ready.poster.has(key)
			|| this.prefetchedBytes >= prefetchLimits.bytes || this.prefetched.size >= prefetchLimits.entries
			|| this.bytes.poster >= cacheLimits.poster.bytes || this.ready.poster.size >= cacheLimits.poster.entries) {
			return undefined;
		}
		if (!this.canPrefetch() || this.jobs.has('poster:' + key)) {
			this.prefetchBlocked = true;
			return undefined;
		}
		const job = this.createJob('poster', key, signal, render);
		job.speculative = true;
		job.prefetchSignal = signal;
		this.prefetchActive = true;
		this.start(job);
		return job.promise;
	}

	/** Share the poster prefetch slot with an optional decode of source artwork. */
	prefetchArtwork(decode: () => Promise<void> | undefined): Promise<void> | undefined {
		if (!this.canPrefetch()) {
			this.prefetchBlocked = true;
			return undefined;
		}
		const pending = decode();
		if (pending) {
			this.prefetchActive = true;
			this.active++;
			return pending.finally(() => {
				this.prefetchActive = false;
				this.releaseSlot();
			});
		}
	}

	/** Keep room for live rasters and give already queued posters priority over idle work. */
	private canPrefetch(): boolean {
		return !this.closed && !this.prefetchActive && this.active < rasterLimit.motion && this.waiting.size === 0;
	}

	/** Store a pending promise under the same identity used by live requests. */
	private createJob(kind: WeatherRasterKind, key: string, signal: AbortSignal, render: () => Promise<Buffer>): RasterJob {
		let complete!: RasterJob['complete'];
		const promise = new Promise<Buffer | undefined>(resolve => {
			complete = resolve;
		});
		const job = { kind, key, render, promise, complete, consumers: new Set([signal]), speculative: false };
		this.jobs.set(kind + ':' + key, job);
		return job;
	}

	/** Drop work that has yet to start and release completed cache entries on shutdown. */
	close(): void {
		this.closed = true;
		this.discardAbandoned();
		this.ready.poster.clear();
		this.ready.motion.clear();
		this.prefetched.clear();
		this.prefetchedBytes = 0;
		this.bytes.poster = 0;
		this.bytes.motion = 0;
	}

	/** Forget queued posters once all their viewers have left. */
	private discardAbandoned(): void {
		for (const job of this.waiting) {
			if (this.closed || [...job.consumers].every(signal => signal.aborted)) {
				this.waiting.delete(job);
				this.jobs.delete(job.kind + ':' + job.key);
				job.complete(undefined);
			}
		}
	}

	/** Release admission after encoding and start the oldest waiting poster. */
	private start(job: RasterJob): void {
		this.active++;
		this.activeMotion += Number(job.kind === 'motion');
		job.consumers.clear();
		void Promise.resolve().then(() => job.speculative && job.prefetchSignal?.aborted ? undefined : job.render()).catch(() => undefined).then(png => {
			if (png && !this.closed && (!job.speculative || !job.prefetchSignal?.aborted)) {
				this.retain(job.kind, job.key, png, job.speculative);
			}
			if (job.prefetchSignal) {
				this.prefetchActive = false;
			}
			this.jobs.delete(job.kind + ':' + job.key);
			job.complete(this.closed ? undefined : png);
			this.activeMotion -= Number(job.kind === 'motion');
			this.releaseSlot();
		});
	}

	/** Return a slot to live work and start the oldest waiting poster, if any. */
	private releaseSlot(): void {
		this.active--;
		this.discardAbandoned();
		const next = this.waiting.values().next().value;
		if (next) {
			this.waiting.delete(next);
			this.start(next);
		}
		if (this.prefetchBlocked && this.canPrefetch()) {
			this.prefetchBlocked = false;
			this.onPrefetchSlot?.();
		}
	}

	/** Evict the least recently used output using actual encoded sizes. */
	private retain(kind: WeatherRasterKind, key: string, png: Buffer, speculative: boolean): void {
		const limits = cacheLimits[kind];
		if (png.length > limits.bytes) {
			return;
		}
		const entries = this.ready[kind];
		if (speculative) {
			if (this.prefetchedBytes + png.length > prefetchLimits.bytes || this.prefetched.size >= prefetchLimits.entries
				|| this.bytes[kind] + png.length > limits.bytes || entries.size >= limits.entries) {
				return;
			}
			this.prefetched.add(key);
			this.prefetchedBytes += png.length;
		}
		while (this.bytes[kind] + png.length > limits.bytes || entries.size >= limits.entries) {
			const prefetched = kind === 'poster' ? this.prefetched.values().next().value : undefined;
			this.evict(kind, prefetched ?? entries.keys().next().value!);
		}
		entries.set(key, png);
		this.bytes[kind] += png.length;
	}

	/** Release the shared byte reservation and any speculative accounting for one entry. */
	private evict(kind: WeatherRasterKind, key: string): void {
		const entries = this.ready[kind];
		const bytes = entries.get(key)!.length;
		entries.delete(key);
		this.bytes[kind] -= bytes;
		if (kind === 'poster' && this.prefetched.delete(key)) {
			this.prefetchedBytes -= bytes;
		}
	}
}
