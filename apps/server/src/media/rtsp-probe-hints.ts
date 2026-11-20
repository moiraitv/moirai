import { createHmac } from 'node:crypto';
import type { RtspProbeHintRepository } from '../repository/rtsp-probe-hints.js';
import { externalMediaUrl } from './external-media-url.js';
import { parseRtspProbeHint, rtspProbeHintSchema } from './rtsp-probe-hint.js';

/** Keep a successful observation available across restarts for up to one day. */
const HINT_TTL_MS = 24 * 60 * 60 * 1_000;
/** Bound deferred work independently of the number of saved Programs. */
const MAX_PENDING_HINTS = 64;

/** Invoke the metadata reader within one admitted external probe. */
type CollectHint = (signal: AbortSignal, probe: (uri: string) => Promise<unknown>) => Promise<void>;

/** Hold one interruptible background probe until its subprocess and admission slot are released. */
interface Collection {
	programId: string;
	controller: AbortController;
	done?: Promise<void>;
}

/**
 * Serve persisted RTSP metadata without waiting for collection. Run at most one background
 * collection when playback is idle, cancelling promptly when live playback needs the host.
 */
export class RtspProbeHints {
	canCollect = () => false;
	private readonly queued = new Set<string>();
	private scheduled: NodeJS.Immediate | undefined;
	private active: Collection | undefined;
	private closed = false;

	constructor(
		private readonly repository: RtspProbeHintRepository,
		private readonly secret: string,
		private readonly resolvePeer: (url: URL, signal: AbortSignal) => Promise<string>,
		private readonly withProbe: (signal: AbortSignal, collect: CollectHint) => Promise<void>,
		private readonly probeAvailable: () => boolean = () => true,
	) {}

	/** Use only metadata observed at the current, validated source and selected peer. */
	async resolve(programId: string, signal: AbortSignal) {
		const row = this.repository.source(programId, Date.now());
		if (!row?.url) {
			return null;
		}
		const url = externalMediaUrl(row.url, 'rtsp-live');
		const uri = await this.resolvePeer(url, signal);
		signal.throwIfAborted();
		const cached = row.cached;
		const hint = cached && cached.expiresAt > Date.now() && cached.fingerprint === this.fingerprint(url, uri)
			? rtspProbeHintSchema.safeParse(cached.hint).data : undefined;
		if (!hint) {
			this.enqueue(programId);
		}
		return { uri, hint };
	}

	/** Refresh an authored source or cancel work for the previous URL. */
	sourceChanged(programId: string): void {
		this.cancelProgram(programId);
		this.enqueue(programId);
	}

	/** Cancel queued or running collection after a Program is replaced or removed. */
	cancelProgram(programId: string): void {
		this.queued.delete(programId);
		if (this.active?.programId === programId) {
			this.active.controller.abort();
		}
	}

	/** Clear a possibly stale hint before existing live recovery starts another worker. */
	async discard(programId: string): Promise<void> {
		this.cancelProgram(programId);
		await this.repository.discard(programId);
	}

	/** Pause an optional probe so an incoming tune can use the host without waiting. */
	yieldToTune(): void {
		const active = this.active;
		if (active && !active.controller.signal.aborted) {
			active.controller.abort();
			this.enqueue(active.programId);
		}
	}

	/** Resume queued collection after the last worker and pending start have finished. */
	kick(): void {
		if (this.scheduled || this.active || this.queued.size === 0 || !this.canRun()) {
			return;
		}
		this.scheduled = setImmediate(() => {
			this.scheduled = undefined;
			if (!this.canRun()) {
				return;
			}
			const programId = this.queued.values().next().value;
			if (programId === undefined) {
				return;
			}
			this.queued.delete(programId);
			const active: Collection = { programId, controller: new AbortController() };
			this.active = active;
			active.done = this.withProbe(active.controller.signal, (signal, probe) => this.collect(programId, signal, probe))
				.catch(() => undefined).finally(() => {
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

	/** Check both the playback gate and shared external probe admission. */
	private canRun(): boolean {
		return !this.closed && this.canCollect() && this.probeAvailable();
	}

	/** Coalesce misses by Program and discard the oldest entry at capacity. */
	private enqueue(programId: string): void {
		if (this.closed || this.queued.has(programId)
			|| (this.active?.programId === programId && !this.active.controller.signal.aborted)) {
			return;
		}
		if (this.queued.size >= MAX_PENDING_HINTS) {
			this.queued.delete(this.queued.values().next().value!);
		}
		this.queued.add(programId);
		this.kick();
	}

	/** Keep raw addresses in the probe call, using only a keyed identity in SQLite. */
	private fingerprint(url: URL, uri: string): string {
		return createHmac('sha256', this.secret).update(JSON.stringify(['rtsp-probe-hint-v1', url.href, uri])).digest('base64url');
	}

	/** Recheck the saved address and peer before issuing a bounded FFprobe command. */
	private async collect(programId: string, signal: AbortSignal, probe: (uri: string) => Promise<unknown>): Promise<void> {
		const row = this.repository.source(programId, Date.now());
		if (!row?.url) {
			return;
		}
		const url = externalMediaUrl(row.url, 'rtsp-live');
		const uri = await this.resolvePeer(url, signal);
		signal.throwIfAborted();
		const fingerprint = this.fingerprint(url, uri);
		if (row.cached?.fingerprint === fingerprint && row.cached.expiresAt > Date.now()
			&& rtspProbeHintSchema.safeParse(row.cached.hint).success) {
			return;
		}

		const hint = parseRtspProbeHint(await probe(uri));
		if (hint && !signal.aborted) {
			await this.repository.store(programId, row.url, fingerprint, Date.now() + HINT_TTL_MS, hint);
		}
	}
}
