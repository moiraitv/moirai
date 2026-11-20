import { setTimeout as delay } from 'node:timers/promises';
import type { ExternalMediaService } from '../media/external-media-service.js';
import type { Repository } from '../repository/index.js';
import { externalPlayoutSegmentId } from './external-media-reference.js';
import type { PlaybackClientObservation, PlaybackClientTracker } from './session-observability.js';

/** Check a failed live source promptly, then back off while the same airing is on. */
const FIRST_RETRY_MS = 3_000;
/** Bound the retry interval so a recovered source can still be seen in a short slot. */
const MAX_RETRY_MS = 30_000;

/** A failure notice retained until its airing ends or the playback session stops. */
interface RecoveryAttempt {
	segmentId: string | undefined;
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
	rtspHints?: Pick<ExternalMediaService['rtspHints'], 'discard'>;
};

/** Recognize the pinned worker's fallback notice without consuming diagnostic details. */
export function externalFailedItem(line: string): string | undefined {
	if (!line.startsWith('{') || !line.includes('item external:')) {
		return undefined;
	}
	try {
		const event = JSON.parse(line);
		if (typeof event.message === 'string' && /replacing with fallback/u.test(event.message)) {
			const itemId = /^item (\S+) /u.exec(event.message)?.[1];
			return itemId ? externalPlayoutSegmentId(itemId) : undefined;
		}
	}
	catch {
		// Other worker messages may be plain text.
	}
	return undefined;
}

/**
 * Retain failures reported while a worker plays ahead and probe only during the failed airing.
 * The channel engine remains responsible for HLS output and fallback while the probe runs.
 */
export class ExternalMediaRecovery {
	private readonly pending = new Map<string, ChannelRecovery>();

	constructor(
		private readonly repository: Pick<Repository, 'getMaterializedTimelineSegment' | 'listCurrentPlaybackSegments'>,
		private readonly media: RecoveryMedia,
	) {}

	/** Keep one recovery attempt per failed airing, including notices from an idle worker. */
	watch(channelId: string, segmentId: string | undefined, clients: PlaybackClientTracker, ownsSession: () => boolean, restart: (signal: AbortSignal) => Promise<void>): void {
		const active = () => ownsSession() && clients.active().length > 0;
		const channel = this.pending.get(channelId) ?? { clients, attempts: new Set<RecoveryAttempt>() };
		const { attempts } = channel;
		if ((!segmentId && !active()) || [...attempts].some(attempt => attempt.segmentId === segmentId)) {
			return;
		}

		const attempt = { segmentId, controller: new AbortController() };
		attempts.add(attempt);
		this.pending.set(channelId, channel);
		void this.recover(channelId, attempt, attempts, active, restart)
			.catch(() => undefined).finally(() => {
				attempts.delete(attempt);
				if (attempts.size === 0 && this.pending.get(channelId) === channel) {
					this.pending.delete(channelId);
				}
			});
	}

	/** Wake pending retries, recording stable playlist polls even while their worker is down. */
	resume(channelId: string, disconnectedClient?: PlaybackClientObservation): void {
		const channel = this.pending.get(channelId);
		if (!channel) {
			return;
		}
		if (disconnectedClient) {
			channel.clients.observe(disconnectedClient);
		}
		channel.attempts.forEach(attempt => attempt.waitingForViewer?.abort());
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
	): Promise<void> {
		// A fallback notice identifies the exact airing while a generic worker exit reports no item.
		const { segmentId, controller: { signal } } = attempt;
		const current = async () => (await this.repository.listCurrentPlaybackSegments(new Date().toISOString(), [channelId]))[0]?.segment;
		const first = segmentId ? (await this.repository.getMaterializedTimelineSegment(channelId, segmentId))?.segment
			: await current();
		const type = first?.externalSourceType;
		if (!first?.programId || !type || type === 'http-file' || signal.aborted
			|| Date.parse(first.finish) <= Date.now()
			|| [...attempts].some(other => other !== attempt && other.segmentId === first.id)) {
			return;
		}
		attempt.segmentId = first.id;
		if (type === 'rtsp-live') {
			try {
				await this.media.rtspHints?.discard(first.programId);
			}
			catch {
				// A cache write failure must not stop the existing live recovery attempt.
			}
		}

		// Leave the preceding Program on air and recheck the committed schedule at the boundary.
		const startsIn = Date.parse(first.start) - Date.now();
		await delay(startsIn > 0 ? startsIn : FIRST_RETRY_MS, undefined, { ref: false, signal });
		for (let wait = startsIn > 0 ? FIRST_RETRY_MS : FIRST_RETRY_MS * 2; ; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
			// Park an idle worker's failure until demand returns, the airing expires, or the worker stops.
			const remaining = Date.parse(first.finish) - Date.now();
			if (!signal.aborted && remaining > 0 && !active()) {
				const demand = new AbortController();
				attempt.waitingForViewer = demand;
				await delay(remaining, undefined, { ref: false, signal: AbortSignal.any([signal, demand.signal]) })
					.catch(() => undefined);
				delete attempt.waitingForViewer;
			}
			if (signal.aborted || Date.parse(first.finish) <= Date.now() || !active() || (await current())?.id !== first.id) {
				return;
			}
			if (await this.media.healthy(first.programId, type, signal)) {
				if ((await current())?.id !== first.id || signal.aborted) {
					return;
				}
				if (active()) {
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
