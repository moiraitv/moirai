import type { ExternalMediaService } from '../media/external-media-service.js';
import type { PlayoutSynchronizer } from './playout-synchronizer.js';
import { ACTIVE_CLIENT_WINDOW_MS } from './session-observability.js';
import type { ActiveSession } from './playback-session.js';

/**
 * Connect provider checks to actual viewers, including worker read-ahead for the next airing.
 * The engine owns the sessions and their viewer trackers. This adapter never starts a timer.
 */
export class ExternalPlaybackDemand {
	constructor(
		private readonly media: ExternalMediaService,
		private readonly playout: PlayoutSynchronizer,
		sessions: ReadonlyMap<string, ActiveSession>,
	) {
		media.watched = (programId, segmentId) => {
			for (const [id, session] of sessions) {
				const airing = this.playout.externalAiring(id, segmentId);
				if (session.state === 'stopping' || airing?.programId !== programId) {
					continue;
				}
				const viewer = session.clients.active()[0];
				if (viewer) {
					// Credit read-ahead only up to the existing viewer deadline, never the worker request time.
					if (segmentId && airing.start > Date.now()) {
						this.media.health.viewed(programId, Math.min(airing.finish, Date.parse(viewer.lastSeenAt) + ACTIVE_CLIENT_WINDOW_MS));
					}
					return true;
				}
			}
			return false;
		};
	}

	/** Count a real client request against the scheduled Program even when it plays fallback. */
	viewing(channelId: string) {
		const airing = this.playout.externalAiring(channelId);
		if (airing) {
			this.media.health.viewed(airing.programId, Math.min(airing.finish, Date.now() + ACTIVE_CLIENT_WINDOW_MS));
		}
		return airing;
	}

	/** Substitute the configured filler before a known-offline feed reaches the worker. */
	async preflight(channelId: string): Promise<void> {
		const airing = this.viewing(channelId);
		if (airing?.sourceType === 'hls-live' && !await this.media.tune(airing.programId, true)
			&& this.playout.externalAiring(channelId)?.segmentId === airing.segmentId) {
			this.playout.externalFallbacks.set(channelId, airing.segmentId);
		}
	}

	/** Recheck cached HLS resolutions even if the worker no longer needs the root playlist. */
	async tune(channelId: string): Promise<void> {
		const airing = this.playout.externalAiring(channelId);
		if (airing?.sourceType === 'hls-live') {
			await this.media.tune(airing.programId);
		}
	}

	/** Never count fallback output as evidence that the RTSP source succeeded. */
	failed(session: ActiveSession, segmentId: string): void {
		if (this.playout.externalAiring(session.channel.id, segmentId)?.sourceType === 'rtsp-live') {
			session.lastRtspSegment = segmentId;
		}
	}

	/** RTSP goes directly to the worker, so observe delivery once after startup for each airing. */
	delivered(session: ActiveSession): void {
		if (session.state === 'stopping') {
			return;
		}
		const airing = this.viewing(session.channel.id);
		if (session.state !== 'starting' && airing?.sourceType === 'rtsp-live' && session.lastRtspSegment !== airing.segmentId) {
			session.lastRtspSegment = airing.segmentId;
			this.media.health.playback(airing.programId, true);
		}
	}
}
