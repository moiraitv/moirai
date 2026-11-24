import { createHmac } from 'node:crypto';
import type { RtspProbeHintRepository } from '../repository/rtsp-probe-hints.js';
import { externalMediaUrl } from './external-media-url.js';
import { parseRtspProbeHint, rtspProbeHintSchema } from './rtsp-probe-hint.js';
import { IdleExternalProbes } from './idle-external-probes.js';
import { displayedVideoGeometry, type DisplayedVideoGeometry } from './video-geometry.js';

/** Keep a successful observation available across restarts for up to one day. */
const HINT_TTL_MS = 24 * 60 * 60 * 1_000;
/** Invoke the metadata reader within one admitted external probe. */
type CollectHint = (signal: AbortSignal, probe: (uri: string) => Promise<unknown>) => Promise<void>;

/**
 * Serve persisted RTSP metadata without waiting for collection. Validate the selected peer
 * before providing a native worker hint, and collect missing hints through the shared idle queue.
 */
export class RtspProbeHints {
	constructor(
		private readonly repository: RtspProbeHintRepository,
		private readonly secret: string,
		private readonly resolvePeer: (url: URL, signal: AbortSignal) => Promise<string>,
		private readonly withProbe: (signal: AbortSignal, collect: CollectHint) => Promise<void>,
		readonly idleProbes = new IdleExternalProbes(),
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

	/** Keep the last measured dimensions for placement while an expired hint awaits refresh. */
	graphicsGeometry(programId: string): DisplayedVideoGeometry | undefined {
		const row = this.repository.source(programId);
		const geometry = displayedVideoGeometry(rtspProbeHintSchema.safeParse(row?.cached?.hint).data?.video[0]);
		if (row?.url && (!geometry || (row.cached?.expiresAt ?? 0) <= Date.now())) {
			this.enqueue(programId);
		}
		return geometry;
	}

	/** Refresh an authored source or cancel work for the previous URL. */
	sourceChanged(programId: string): void {
		this.cancelProgram(programId);
		this.enqueue(programId);
	}

	/** Cancel queued or running collection after a Program is replaced or removed. */
	cancelProgram(programId: string): void {
		this.idleProbes.cancel(`rtsp:${programId}`);
	}

	/** Clear a possibly stale hint before existing live recovery starts another worker. */
	async discard(programId: string): Promise<void> {
		this.cancelProgram(programId);
		await this.repository.discard(programId);
	}

	/** Schedule topology collection without waiting for upstream media. */
	private enqueue(programId: string): void {
		this.idleProbes.enqueue(`rtsp:${programId}`, signal =>
			this.withProbe(signal, (budget, probe) => this.collect(programId, budget, probe)));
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
