import { setTimeout as delay } from 'node:timers/promises';
import type { ExternalMediaService } from '../media/external-media-service.js';
import type { Repository } from '../repository/index.js';
import { externalPlayoutSegmentId } from './external-media-reference.js';
import { workerPlayoutTimestamp, type PlaybackClientObservation, type PlaybackClientTracker } from './session-observability.js';

/** Check a failed external source promptly, then back off while the same airing is on. */
const FIRST_RETRY_MS = 3_000;
/** Bound the retry interval so a recovered source can still be seen in a short slot. */
const MAX_RETRY_MS = 30_000;

/** The physical chunk selected by the worker, which can end before its airing does. */
interface FailedPlayoutChunk {
	id: string;
	start: number;
	finish: number;
}

/** A worker fallback notice identifies the committed airing and any failed physical chunk. */
export interface ExternalItemFailure {
	segmentId: string;
	chunk?: FailedPlayoutChunk;
	/** First missing playout time when the worker reached EOF during read-ahead. */
	endedAt?: number;
}

/** A failure notice retained until its playback interval ends or the session stops. */
interface RecoveryAttempt {
	segmentId: string | undefined;
	chunk: FailedPlayoutChunk | undefined;
	endedAt: number | undefined;
	controller: AbortController;
	waitingForViewer?: AbortController;
}

/** Retain the worker's viewer tracker only while at least one airing is awaiting recovery. */
interface ChannelRecovery {
	clients: PlaybackClientTracker;
	attempts: Set<RecoveryAttempt>;
}

/** Probe the feed and invalidate any stored metadata when Next falls back. */
type RecoveryMedia = Pick<ExternalMediaService, 'healthy'> & {
	health?: Pick<ExternalMediaService['health'], 'playback'>;
	rtspHints?: Pick<ExternalMediaService['rtspHints'], 'discard'>;
};

/** Recognize the pinned worker's fallback notice without consuming diagnostic details. */
export function externalFailedItem(line: string): ExternalItemFailure | undefined {
	if (!line.startsWith('{') || !line.includes('item external:')) {
		return undefined;
	}
	try {
		const event = JSON.parse(line);
		if (typeof event.message === 'string' && /replacing with fallback/u.test(event.message)) {
			const id = /^item (\S+) /u.exec(event.message)?.[1];
			const segmentId = id && externalPlayoutSegmentId(id);
			if (!id || !segmentId) {
				return undefined;
			}
			const failure: ExternalItemFailure = { segmentId };
			const reached = / source ended at ([^,]+), replacing with fallback/u.exec(event.message);
			const endedAt = reached && workerPlayoutTimestamp(reached[1]!);
			if (typeof endedAt === 'number') {
				failure.endedAt = endedAt;
			}
			const chunk = /:chunk:(-?\d+)(?::(-?\d+))?$/u.exec(id);
			if (!chunk) {
				return failure;
			}

			// Older published chunk IDs carry only the start. The worker also logs the end
			// on both ordinary fallback and premature EOF, including after a mid-chunk tune.
			const start = Number(chunk[1]);
			const loggedFinish = / \(.*? \.\. ([^)]+)\) (?:is invalid|failed),|replacing with fallback until (.+)$/u.exec(event.message);
			const finish = chunk[2] === undefined ? workerPlayoutTimestamp(loggedFinish?.[1] ?? loggedFinish?.[2] ?? '') : Number(chunk[2]);
			return Number.isSafeInteger(start) && finish !== undefined && Number.isSafeInteger(finish) && finish > start
				? { ...failure, chunk: { id, start, finish } } : undefined;
		}
	}
	catch {
		// Other worker messages may be plain text.
	}
	return undefined;
}

/**
 * Retain failures reported while a worker plays ahead and probe only during the failed airing.
 * Switch to channel filler once for an active failure, then let the replacement worker retry.
 */
export class ExternalMediaRecovery {
	private readonly pending = new Map<string, ChannelRecovery>();

	constructor(
		private readonly repository: Pick<Repository, 'getMaterializedTimelineSegment' | 'listCurrentPlaybackSegments'>,
		private readonly media: RecoveryMedia,
	) {}

	/** Track each failed worker item independently, including notices from an idle worker. */
	watch(
		channelId: string,
		failure: ExternalItemFailure | undefined,
		clients: PlaybackClientTracker,
		ownsSession: () => boolean,
		restart: (signal: AbortSignal) => Promise<void>,
		substitute?: (signal: AbortSignal) => Promise<void>,
	): void {
		const segmentId = failure?.segmentId;
		const chunk = failure?.chunk;
		const active = () => ownsSession() && clients.active().length > 0;
		const channel = this.pending.get(channelId) ?? { clients, attempts: new Set<RecoveryAttempt>() };
		const { attempts } = channel;
		if ((!segmentId && !active()) || [...attempts].some(attempt => attempt.segmentId === segmentId && attempt.chunk?.id === chunk?.id)) {
			return;
		}

		const attempt = { segmentId, chunk, endedAt: failure?.endedAt, controller: new AbortController() };
		attempts.add(attempt);
		this.pending.set(channelId, channel);
		void this.recover(channelId, attempt, attempts, active, restart, substitute)
			.catch(() => undefined).finally(() => {
				attempts.delete(attempt);
				if (attempts.size === 0 && this.pending.get(channelId) === channel) {
					this.pending.delete(channelId);
				}
			});
	}

	/** Wake pending retries, recording stable playlist polls even while their worker is down. */
	resume(channelId: string, disconnectedClient?: PlaybackClientObservation): boolean {
		const channel = this.pending.get(channelId);
		if (!channel) {
			return false;
		}
		if (disconnectedClient) {
			channel.clients.observe(disconnectedClient);
		}
		channel.attempts.forEach(attempt => attempt.waitingForViewer?.abort());
		return true;
	}

	/** Cancel retries associated with one worker after a stop or idle expiry. */
	cancel(channelId: string): void {
		for (const attempt of this.pending.get(channelId)?.attempts ?? []) {
			attempt.controller.abort();
		}
		this.pending.delete(channelId);
	}

	/** Cancel all retry timers and running probes before application shutdown. */
	close(): void {
		for (const channelId of this.pending.keys()) {
			this.cancel(channelId);
		}
	}

	/** Check the committed airing before and after the network probe to avoid late restarts. */
	private async recover(
		channelId: string,
		attempt: RecoveryAttempt,
		attempts: Set<RecoveryAttempt>,
		active: () => boolean,
		restart: (signal: AbortSignal) => Promise<void>,
		substitute?: (signal: AbortSignal) => Promise<void>,
	): Promise<void> {
		// A fallback notice identifies the exact airing while a generic worker exit reports no item.
		const { segmentId, chunk, controller: { signal } } = attempt;
		const current = async () => (await this.repository.listCurrentPlaybackSegments(new Date().toISOString(), [channelId]))[0]?.segment;
		const first = segmentId ? (await this.repository.getMaterializedTimelineSegment(channelId, segmentId))?.segment
			: await current();
		const type = first?.externalSourceType;
		if (!first?.programId || !type || signal.aborted) {
			return;
		}
		const start = Math.max(Date.parse(first.start), chunk?.start ?? -Infinity, attempt.endedAt ?? -Infinity);
		const finish = Math.min(Date.parse(first.finish), chunk?.finish ?? Infinity);
		if (start >= finish || finish <= Date.now()
			|| [...attempts].some(other => other !== attempt && other.segmentId === first.id && other.chunk?.id === chunk?.id)) {
			return;
		}
		attempt.segmentId = first.id;
		if (segmentId) {
			this.media.health?.playback(first.programId, false);
		}
		if (type === 'rtsp-live') {
			try {
				await this.media.rtspHints?.discard(first.programId);
			}
			catch {
				// A cache write failure must not stop the existing live recovery attempt.
			}
		}

		// Keep preceding Programs and buffered video on air until the first missing output.
		const startsIn = start - Date.now();
		if (startsIn > 0 || !substitute) {
			await delay(startsIn > 0 ? startsIn : FIRST_RETRY_MS, undefined, { ref: false, signal });
		}
		for (let wait = startsIn > 0 ? FIRST_RETRY_MS : FIRST_RETRY_MS * 2; ; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
			// Park an idle worker's failure until demand returns, the airing expires, or the worker stops.
			const remaining = finish - Date.now();
			if (!signal.aborted && remaining > 0 && !active()) {
				const demand = new AbortController();
				attempt.waitingForViewer = demand;
				await delay(remaining, undefined, { ref: false, signal: AbortSignal.any([signal, demand.signal]) })
					.catch(() => undefined);
				delete attempt.waitingForViewer;
			}
			if (signal.aborted || finish <= Date.now() || !active() || (await current())?.id !== first.id || finish <= Date.now()) {
				return;
			}
			if (substitute) {
				// The replacement worker takes ownership of retries after it starts.
				await substitute(signal).catch(() => undefined);
				substitute = undefined;
				if (signal.aborted) {
					return;
				}
			}
			const position = first.sourceStartSeconds + (Date.now() - Date.parse(first.start)) / 1_000;
			if (await this.media.healthy(first.programId, type, signal, position)) {
				if ((await current())?.id !== first.id || signal.aborted || finish <= Date.now()) {
					return;
				}
				if (active()) {
					this.media.health?.playback(first.programId, true);
					try {
						await restart(signal);
						return;
					}
					catch {
						// Capacity or playout preparation can fail before a new worker takes ownership.
					}
				}
			}
			await delay(wait, undefined, { ref: false, signal });
		}
	}
}
