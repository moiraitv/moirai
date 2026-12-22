import { afterEach, expect, it, vi } from 'vitest';
import { ExternalSourceMonitor, SOURCE_HEALTH_RETENTION_MS } from '@server/media/external-source-health.js';
import type { ExternalMediaService } from '@server/media/external-media-service.js';
import type { ExternalResolverRepository } from '@server/repository/external-resolvers.js';
import { ExternalPlaybackDemand } from '@server/playback/external-playback-demand.js';
import type { ActiveSession } from '@server/playback/playback-session.js';
import type { PlayoutSynchronizer } from '@server/playback/playout-synchronizer.js';
import { ACTIVE_CLIENT_WINDOW_MS, PlaybackClientTracker } from '@server/playback/session-observability.js';

const programId = 'camera';
const hidden = { state: 'unknown', checkedAt: null, lastAvailableAt: null, outageSince: null, reason: null };

function fixture(sourceType = 'hls-live') {
	const now = vi.spyOn(Date, 'now').mockReturnValue(0);
	const sources = { healthSources: () => [{ programId, name: 'View', enabled: 1, hook: 1 }] } as unknown as ExternalResolverRepository;
	const health = new ExternalSourceMonitor(sources);
	const tune = vi.fn(async () => {
		health.record(programId, 'degraded', 'Inconclusive');
		return true;
	});
	const media = { health, tune } as unknown as ExternalMediaService;
	const finish = new Map<string, number>();
	const playout = {
		externalAiring: (channelId: string) => ({
			programId, sourceType, segmentId: channelId, start: 0, finish: finish.get(channelId) ?? Infinity,
		}),
	} as unknown as PlayoutSynchronizer;
	const sessions = new Map<string, ActiveSession>();
	const session = (id: string, state = 'ready') => {
		const worker = { channel: { id }, state, clients: new PlaybackClientTracker() } as unknown as ActiveSession;
		sessions.set(id, worker);
		return worker;
	};
	const demand = new ExternalPlaybackDemand(media, playout, sessions);
	return { demand, health, finish, now, session, tune, status: () => health.list()[0]! };
}

afterEach(() => vi.restoreAllMocks());

it('uses the latest viewer across channels and caps each viewer window at its own airing end', () => {
	const { demand, health, finish, now, session, status, tune } = fixture();
	const first = session('first');
	const second = session('second', 'stale');
	finish.set('first', ACTIVE_CLIENT_WINDOW_MS + 100);
	finish.set('second', ACTIVE_CLIENT_WINDOW_MS + 500);
	demand.delivered(first);
	health.playback(programId, true);
	now.mockReturnValue(1_000);
	demand.delivered(second);
	now.mockReturnValue(2_000);
	demand.delivered(first);

	const expires = finish.get('second')! + SOURCE_HEALTH_RETENTION_MS;
	now.mockReturnValue(expires - 1);
	health.playback(programId, false);
	expect(status()).toMatchObject({ state: 'available', checkedAt: 0 });
	now.mockReturnValue(expires);
	expect(status()).toMatchObject(hidden);
	expect(tune).not.toHaveBeenCalled();
});

it.each(['rtsp-live', 'http-file'])('keeps long %s viewing visible without inventing fresh checks', type => {
	const { demand, health, now, session, status } = fixture(type);
	const worker = session('channel');
	demand.delivered(worker);
	if (type === 'http-file') {
		health.playback(programId, true);
	}
	for (let at = 0; at <= SOURCE_HEALTH_RETENTION_MS * 2; at += ACTIVE_CLIENT_WINDOW_MS / 2) {
		now.mockReturnValue(at);
		demand.delivered(worker);
	}
	expect(status()).toMatchObject({ state: 'available', checkedAt: 0, lastAvailableAt: 0 });
});

it('keeps watched fallback visible and never restores expired evidence on a retune without an intervening read', () => {
	const { demand, health, now, session, status } = fixture('rtsp-live');
	const worker = session('channel');
	demand.failed(worker, 'channel');
	demand.delivered(worker);
	health.playback(programId, false);
	now.mockReturnValue(SOURCE_HEALTH_RETENTION_MS);
	demand.delivered(worker);
	expect(status()).toMatchObject({ state: 'unavailable', checkedAt: 0 });
	now.mockReturnValue(2 * SOURCE_HEALTH_RETENTION_MS + ACTIVE_CLIENT_WINDOW_MS);
	demand.delivered(worker);
	expect(status()).toMatchObject(hidden);
	health.playback(programId, true);
	expect(status()).toMatchObject({ state: 'available', lastAvailableAt: Date.now() });
});

it('retains cold preflight evidence through startup and expires degraded results even with idle worker reads', async () => {
	const { demand, health, now, session, status, tune } = fixture();
	await demand.preflight('channel');
	now.mockReturnValue(1_000);
	demand.delivered(session('channel', 'starting'));
	now.mockReturnValue(SOURCE_HEALTH_RETENTION_MS + ACTIVE_CLIENT_WINDOW_MS);
	expect(status()).toMatchObject({ state: 'degraded', checkedAt: 0 });
	now.mockReturnValue(Date.now() + 1_000);
	health.playback(programId, true);
	expect(status()).toMatchObject(hidden);
	expect(tune).toHaveBeenCalledOnce();
});
