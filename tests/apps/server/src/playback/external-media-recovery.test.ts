import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { FastifyBaseLogger } from 'fastify';
import { PLAYBACK_IDLE_TIMEOUT, channelCreateSchema, playbackSettingsSchema } from '@moirai/shared';
import { PlaybackEngine } from '@server/playback/playback-engine.js';
import { PlaybackClientTracker } from '@server/playback/session-observability.js';
import type { PlayoutSynchronizer } from '@server/playback/playout-synchronizer.js';
import type { HardwareAccelerationResolver } from '@server/playback/hardware-acceleration.js';
import type { ExternalMediaService } from '@server/media/external-media-service.js';
import type { Repository } from '@server/repository/index.js';
import { ExternalMediaRecovery, externalFailedItem, type ExternalItemFailure } from '@server/playback/external-media-recovery.js';
import type { MaterializedSegmentRecord } from '@server/repository/contracts.js';

// Use the timeline's fake clock for both retry and cancellable viewer waits.
vi.mock('node:timers/promises', () => ({
	setTimeout: (ms: number, _value: undefined, { signal }: { signal: AbortSignal }) => new Promise<void>((resolve, reject) => {
		signal.throwIfAborted();
		const cancel = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', cancel);
			resolve();
		}, ms);
		signal.addEventListener('abort', cancel, { once: true });
	}),
}));

const anchor = Date.parse('2026-03-01T12:00:00Z');
const lead = 15_000;
const viewer = { address: '127.0.0.1', userAgent: null };
const channel = '11111111-1111-4111-8111-111111111111';
const previousId = '22222222-2222-4222-8222-222222222222';
const nextId = '33333333-3333-4333-8333-333333333333';

function airing(id: string, start: number, finish: number): MaterializedSegmentRecord {
	return {
		segment: {
			id, role: 'primary', channelId: channel, scheduleLayerId: null, templateId: id, slotId: id,
			programId: id, mediaItemId: null, title: 'Live feed', playbackPath: null, playbackParts: [], externalSourceType: 'rtsp-live',
			start: new Date(start).toISOString(), finish: new Date(finish).toISOString(),
			sourceStartSeconds: 0, sourceFinishSeconds: null, truncated: false,
		},
		mediaSnapshot: null,
		stateDelta: [],
	};
}

it.each([
	'(2026-03-01 12:00:00.0 +00:00:00 .. 2026-03-01 12:01:00.0 +00:00:00) failed, replacing with fallback: lost source',
	'source ended at 2026-03-01 12:00:30.0 +00:00:00, replacing with fallback until 2026-03-01 12:01:00.0 +00:00:00',
])('reads the end of an already-published chunk from the pinned fallback notice (%s)', detail => {
	const id = `external:${nextId}:2026-03-01:chunk:${anchor}`;
	expect(externalFailedItem(JSON.stringify({ message: `item ${id} ${detail}` }))).toEqual({
		segmentId: nextId, chunk: { id, start: anchor, finish: anchor + 60_000 },
		...(detail.startsWith('source ended') && { endedAt: anchor + 30_000 }),
	});
});

it.each(['', `:chunk:${anchor}:${anchor + 60_000}`])('preserves buffered file output until the reported EOF (%s)', async suffix => {
	vi.useFakeTimers();
	vi.setSystemTime(anchor);
	const record = airing(nextId, anchor, anchor + 60_000);
	record.segment.externalSourceType = 'http-file';
	record.segment.sourceStartSeconds = 12;
	const healthy = vi.fn(async () => false);
	const substitute = vi.fn(async () => {});
	const restart = vi.fn(async () => {});
	const clients = new PlaybackClientTracker();
	clients.observe(viewer);
	const recovery = new ExternalMediaRecovery({
		listCurrentPlaybackSegments: async () => [record],
		getMaterializedTimelineSegment: async () => record,
	}, { healthy });
	try {
		const failure = externalFailedItem(JSON.stringify({
			message: `item external:${nextId}:2026-03-01${suffix} source ended at 2026-03-01 12:00:15.0 +00:00:00, replacing with fallback until 2026-03-01 12:01:00.0 +00:00:00`,
		}));
		recovery.watch(channel, failure, clients, () => true, restart, substitute);
		await vi.advanceTimersByTimeAsync(lead - 1);
		expect(substitute).not.toHaveBeenCalled();
		expect(healthy).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(substitute).toHaveBeenCalledOnce();
		expect(healthy).toHaveBeenCalledWith(nextId, 'http-file', expect.any(AbortSignal), 12 + lead / 1_000);
		expect(restart).not.toHaveBeenCalled();
	}
	finally {
		recovery.close();
		vi.useRealTimers();
	}
});

it('expires recovery for the failed chunk and independently tries a failure in the next chunk', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(anchor);
	const boundary = anchor + 4_000;
	const start = boundary - 60_000;
	const finish = boundary + 60_000;
	const record = airing(nextId, start, finish);
	let complete: (healthy: boolean) => void = () => {};
	const pendingProbe = new Promise<boolean>(resolve => {
		complete = resolve;
	});
	const healthy = vi.fn(async () => true).mockReturnValueOnce(pendingProbe);
	const restart = vi.fn(async () => {});
	const recovery = new ExternalMediaRecovery({
		listCurrentPlaybackSegments: async () => [record],
		getMaterializedTimelineSegment: async () => record,
	}, { healthy });
	const clients = new PlaybackClientTracker();
	clients.observe(viewer);
	try {
		recovery.watch(channel, { segmentId: nextId, chunk: { id: 'first', start, finish: boundary } }, clients, () => true, restart);
		await vi.advanceTimersByTimeAsync(3_000);
		expect(healthy).toHaveBeenCalledOnce();

		recovery.watch(channel, { segmentId: nextId, chunk: { id: 'next', start: boundary, finish } }, clients, () => true, restart);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(healthy).toHaveBeenCalledTimes(2);
		expect(restart).toHaveBeenCalledOnce();

		complete(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(restart).toHaveBeenCalledOnce();
	}
	finally {
		complete(false);
		recovery.close();
		vi.useRealTimers();
	}
});

it('holds a failure reported ahead of its slot even while the preceding feed is retrying', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(anchor);
	const boundary = anchor + lead;
	const earlier = airing(previousId, anchor, boundary);
	const next = airing(nextId, boundary, boundary + 60_000);
	const healthy = vi.fn(async (id: string) => id === nextId);
	const restart = vi.fn(async () => {});
	const repo = {
		listCurrentPlaybackSegments: async (at: string) => [Date.parse(at) < boundary ? earlier : next],
		getMaterializedTimelineSegment: async (_channel: string, id: string) => id === previousId ? earlier : next,
	};
	const recovery = new ExternalMediaRecovery(repo, { healthy });
	const clients = new PlaybackClientTracker();
	clients.observe(viewer);
	try {
		recovery.watch(channel, { segmentId: previousId }, clients, () => true, restart);
		recovery.watch(channel, { segmentId: nextId }, clients, () => true, restart);
		recovery.watch(channel, { segmentId: nextId }, clients, () => true, restart);
		await vi.advanceTimersByTimeAsync(lead - 1);
		expect(healthy.mock.calls.map(([id]) => id)).toContain(previousId);
		expect(healthy.mock.calls.map(([id]) => id)).not.toContain(nextId);
		expect(restart).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(healthy.mock.calls.filter(([id]) => id === nextId)).toHaveLength(1);
		expect(restart).toHaveBeenCalledOnce();
	}
	finally {
		recovery.close();
		vi.useRealTimers();
	}
});

it.each(['canceled', 'replaced'] as const)('skips a pending recovery when the airing is %s before its start', async action => {
	vi.useFakeTimers();
	vi.setSystemTime(anchor);
	const next = airing(nextId, anchor + lead, anchor + lead + 60_000);
	const healthy = vi.fn(async () => true);
	const restart = vi.fn(async () => {});
	const recovery = new ExternalMediaRecovery({
		listCurrentPlaybackSegments: async () => action === 'replaced' ? [] : [next],
		getMaterializedTimelineSegment: async () => next,
	}, { healthy });
	const clients = new PlaybackClientTracker();
	clients.observe(viewer);
	try {
		recovery.watch(channel, { segmentId: nextId }, clients, () => true, restart);
		await vi.advanceTimersByTimeAsync(0);
		if (action === 'canceled') {
			recovery.cancel(channel);
		}
		await vi.advanceTimersByTimeAsync(lead);
		expect(healthy).not.toHaveBeenCalled();
		expect(restart).not.toHaveBeenCalled();
	}
	finally {
		recovery.close();
		vi.useRealTimers();
	}
});

it('retains a live fallback without probing until a viewer arrives during the airing', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(anchor);
	const record = airing(nextId, anchor, anchor + 60_000);
	const current = vi.fn(async () => [record]);
	const healthy = vi.fn(async () => true);
	const discard = vi.fn<(programId: string) => Promise<void>>().mockResolvedValue(undefined);
	const restart = vi.fn(async () => {
		expect(discard).toHaveBeenCalledWith(nextId);
	});
	const recovery = new ExternalMediaRecovery({ listCurrentPlaybackSegments: current, getMaterializedTimelineSegment: async () => record }, { healthy, rtspHints: { discard } });
	const clients = new PlaybackClientTracker();
	try {
		recovery.watch(channel, { segmentId: nextId }, clients, () => true, restart);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(current).not.toHaveBeenCalled();
		expect(healthy).not.toHaveBeenCalled();

		recovery.resume(channel, viewer);
		await vi.advanceTimersByTimeAsync(0);
		expect(healthy).toHaveBeenCalledOnce();
		expect(restart).toHaveBeenCalledOnce();
	}
	finally {
		recovery.close();
		vi.useRealTimers();
	}
});

it('cancels an in-flight recovery when its worker expires and waits for a new tune', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(anchor);
	const idleTimeoutSeconds = PLAYBACK_IDLE_TIMEOUT.min;
	const settings = playbackSettingsSchema.parse({ maxActiveSessions: 1, idleTimeoutSeconds });
	const record = airing(nextId, anchor, anchor + 60_000);
	const clients = new PlaybackClientTracker();
	clients.observe(viewer);
	let finishProbe: (online: boolean) => void = () => {};
	const probe = new Promise<boolean>(resolve => {
		finishProbe = resolve;
	});
	const healthy = vi.fn<ExternalMediaService['healthy']>().mockReturnValue(probe);
	const engine = new PlaybackEngine(
		{
			listCurrentPlaybackSegments: async () => [record],
			getMaterializedTimelineSegment: async () => record,
			getPlaybackSettings: async () => settings,
		} as unknown as Repository,
		{ syncChannel: async () => '/playout' } as unknown as PlayoutSynchronizer,
		{ publish: vi.fn() },
		{} as FastifyBaseLogger,
		{} as HardwareAccelerationResolver,
		'/engine',
		'/streams',
		'http://localhost',
		1000,
		1000,
		undefined,
		false,
		{ healthy } as unknown as ExternalMediaService,
	);
	const child = new EventEmitter();
	const channelRecord = { ...channelCreateSchema.parse({ name: 'Camera', number: '1' }), id: channel, createdAt: '', updatedAt: '' };
	const session = { child, clients, channel: channelRecord, idleTimeoutSeconds, state: 'ready', rejectReady: vi.fn() };
	const runtime = engine as unknown as {
		running: boolean; engineError: string | null; sessions: Map<string, typeof session>; observeExit(session: unknown): void;
		externalRecovery: ExternalMediaRecovery; watchExternalRecovery(session: unknown, failure: ExternalItemFailure): void;
		launchSession(channel: unknown, timeout: number, client: unknown, clients?: PlaybackClientTracker): Promise<void>;
	};
	const launch = vi.spyOn(runtime, 'launchSession').mockResolvedValue();
	const restart = vi.spyOn(engine, 'restart').mockResolvedValue();
	try {
		runtime.running = true;
		runtime.engineError = null;
		runtime.sessions.set(channel, session);
		runtime.observeExit(session);
		runtime.watchExternalRecovery(session, { segmentId: nextId });
		await vi.advanceTimersByTimeAsync(idleTimeoutSeconds * 1000);
		expect(healthy).toHaveBeenCalledOnce();
		const signal = healthy.mock.calls[0]![2];

		child.emit('exit', 0, null);
		await expect(engine.openSessionFile(channel, 'live.m3u8', viewer)).rejects.toThrow();
		finishProbe(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(clients.active()).toHaveLength(1);
		expect(signal.aborted).toBe(true);
		expect(restart).not.toHaveBeenCalled();
		expect(launch).not.toHaveBeenCalled();

		await engine.ensureSession(channelRecord, viewer);
		expect(launch).toHaveBeenCalledExactlyOnceWith(channelRecord, idleTimeoutSeconds, viewer, undefined);
	}
	finally {
		runtime.externalRecovery.close();
		finishProbe(false);
		vi.useRealTimers();
	}
});

it.each(['live.m3u8', 'live_sub.m3u8'])('retries capacity and preparation failures after a viewer resumes polling %s', async filename => {
	vi.useFakeTimers();
	vi.setSystemTime(anchor);
	const record = airing(nextId, anchor, anchor + 600_000);
	const clients = new PlaybackClientTracker();
	clients.observe(viewer);
	let online = false;
	const healthy = vi.fn(async () => online);
	const settings = playbackSettingsSchema.parse({ maxActiveSessions: 1 });
	const capacity = vi.fn(async () => settings);
	const channelRecord = { ...channelCreateSchema.parse({ number: '1', name: 'Live feed' }), id: channel };
	const configuration = vi.fn(async () => ({ ready: Promise.resolve() }))
		.mockRejectedValueOnce(new Error('Preparing playout'));
	const engine = new PlaybackEngine(
		{ listCurrentPlaybackSegments: async () => [record], getChannel: async () => channelRecord, getPlaybackSettings: capacity } as unknown as Repository,
		{ hasExternalMedia: () => true, playoutFolder: () => '/playout', withTuneConfiguration: configuration,
			channelFailure: () => undefined } as unknown as PlayoutSynchronizer,
		{ publish: vi.fn() },
		{} as FastifyBaseLogger,
		{} as HardwareAccelerationResolver,
		'/engine',
		'/streams',
		'http://localhost',
		1000,
		1000,
		undefined,
		false,
		{ healthy } as unknown as ExternalMediaService,
	);
	const child = new EventEmitter();
	const session = { child, clients, channel: { id: channel }, state: 'ready', rejectReady: vi.fn() };
	const runtime = engine as unknown as {
		running: boolean; engineError: string | null; sessions: Map<string, typeof session>; observeExit(session: unknown): void;
		externalRecovery: ExternalMediaRecovery; launchSession(channel: unknown, timeout: number, client: unknown, clients: PlaybackClientTracker): Promise<void>;
		waitUntilReady(session: unknown): Promise<void>;
	};
	const launch = vi.spyOn(runtime, 'launchSession');
	const ready = vi.spyOn(runtime, 'waitUntilReady').mockResolvedValue();
	try {
		runtime.running = true;
		runtime.engineError = null;
		runtime.sessions.set(channel, session);
		runtime.observeExit(session);
		child.emit('exit', 1, null);

		await vi.advanceTimersByTimeAsync(180_000);
		expect(healthy).toHaveBeenCalled();
		expect(clients.active()).toHaveLength(0);
		online = true;
		await expect(engine.openSessionFile(channel, filename, viewer, 'stale')).rejects.toThrow();
		await expect(engine.openSessionFile(channel, 'live000000.ts', viewer)).rejects.toThrow();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(clients.active()).toHaveLength(0);
		expect(capacity).not.toHaveBeenCalled();

		runtime.sessions.set('competing-channel', session);
		await expect(engine.openSessionFile(channel, filename, viewer)).rejects.toThrow();
		await vi.advanceTimersByTimeAsync(0);
		expect(capacity).toHaveBeenCalledOnce();
		expect(configuration).not.toHaveBeenCalled();
		runtime.sessions.delete('competing-channel');
		await vi.advanceTimersByTimeAsync(30_000);
		expect(configuration).toHaveBeenCalledOnce();
		expect(ready).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(configuration).toHaveBeenCalledTimes(2);
		expect(ready).toHaveBeenCalledOnce();
		expect(launch).toHaveBeenLastCalledWith(channelRecord, settings.idleTimeoutSeconds, undefined, clients);
		expect(clients.active()).toHaveLength(1);
	}
	finally {
		runtime.externalRecovery.close();
		vi.useRealTimers();
	}
});
