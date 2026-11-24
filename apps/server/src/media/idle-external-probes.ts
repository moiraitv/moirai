/** Bound deferred work independently of the number of saved Programs. */
const MAX_PENDING_PROBES = 64;

/** Collect one source's metadata under the scheduler's cancellation signal. */
type Probe = (signal: AbortSignal) => Promise<void>;

/** Optional work, with steady-playback admission reserved for HTTP graphics geometry. */
interface PendingProbe {
	probe: Probe;
	duringPlayback: boolean;
}

/** Hold one optional probe until its subprocess and admission slot are released. */
interface Collection extends PendingProbe {
	key: string;
	controller: AbortController;
	done?: Promise<void>;
}

/**
 * Run at most one optional external probe between tunes. Geometry needed by graphics
 * can run during steady playback, and a new tune cancels collection without waiting.
 */
export class IdleExternalProbes {
	canCollect: (duringPlayback: boolean) => boolean = () => false;
	private readonly queued = new Map<string, PendingProbe>();
	private scheduled: NodeJS.Immediate | undefined;
	private active: Collection | undefined;
	private closed = false;

	constructor(private readonly probeAvailable: () => boolean = () => true) {}

	/** Coalesce requests for one source and discard the oldest pending entry at capacity. */
	enqueue(key: string, probe: Probe, duringPlayback = false): void {
		if (this.closed || this.queued.has(key)
			|| (this.active?.key === key && !this.active.controller.signal.aborted)) {
			return;
		}
		if (this.queued.size >= MAX_PENDING_PROBES) {
			this.queued.delete(this.queued.keys().next().value!);
		}
		this.queued.set(key, { probe, duringPlayback });
		this.kick();
	}

	/** Cancel queued or running collection for a superseded source. */
	cancel(key: string): void {
		this.queued.delete(key);
		if (this.active?.key === key) {
			this.active.controller.abort();
		}
	}

	/** Release resources promptly when a live tune arrives. */
	yieldToTune(): void {
		const active = this.active;
		if (active && !active.controller.signal.aborted) {
			active.controller.abort();
			this.enqueue(active.key, active.probe, active.duringPlayback);
		}
	}

	/** Resume pending work once playback and shared probe admission allow it. */
	kick(): void {
		if (this.scheduled || this.active || !this.next()) {
			return;
		}
		this.scheduled = setImmediate(() => {
			this.scheduled = undefined;
			const job = this.next();
			if (!job) {
				return;
			}
			const [key, pending] = job;
			this.queued.delete(key);
			const active: Collection = { key, ...pending, controller: new AbortController() };
			this.active = active;
			active.done = active.probe(active.controller.signal).catch(() => undefined).finally(() => {
				this.active = undefined;
				this.kick();
			});
		}).unref();
	}

	/** Abort background I/O and drain it before application resources close. */
	async close(): Promise<void> {
		this.closed = true;
		if (this.scheduled) {
			clearImmediate(this.scheduled);
		}
		this.queued.clear();
		this.active?.controller.abort();
		await this.active?.done;
	}

	/** Find the oldest eligible job under the playback gate and shared probe cap. */
	private next(): [string, PendingProbe] | undefined {
		if (!this.closed && this.probeAvailable()) {
			for (const job of this.queued) {
				if (this.canCollect(job[1].duringPlayback)) {
					return job;
				}
			}
		}
		return undefined;
	}
}
