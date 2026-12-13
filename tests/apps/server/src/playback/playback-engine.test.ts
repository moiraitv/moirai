import { PLAYBACK_LOG_LINE_LIMIT } from '@server/playback/worker-log-lines.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHANNEL_STARTUP_SEGMENTS, channelCreateSchema, type Channel } from '@moirai/shared';
import type { FallbackFillerStore } from '@server/playback/fallback-filler-store.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import sensible from '@fastify/sensible';
import { validatorCompiler } from 'fastify-type-provider-zod';
import type { LiveEventPublisher } from '@server/operations/live-events.js';
import type { HardwareAccelerationResolver } from '@server/playback/hardware-acceleration.js';
import { ViewingPreferenceObserver } from '@server/playback/viewing-preference-observer.js';
import { PlaybackEngine } from '@server/playback/playback-engine.js';
import { supportsDiagnosticLaunchers } from '@server/playback/diagnostic-launchers.js';
import { ETV_HLS_SEGMENT_MS } from '@moirai/ersatztv-contract';
import type { ExternalMediaRecovery } from '@server/playback/external-media-recovery.js';
import type { ExternalMediaService } from '@server/media/external-media-service.js';
import { IdleExternalProbes } from '@server/media/idle-external-probes.js';
import { PlaybackClientTracker } from '@server/playback/session-observability.js';
import { PlayoutSynchronizer } from '@server/playback/playout-synchronizer.js';
import type { Repository } from '@server/repository/index.js';
import { responseSerializerCompiler } from '@server/routes/contracts.js';
import { registerPlaybackRoutes } from '@server/routes/playback.js';
import { publicError } from '@server/routes/public-errors.js';

it.each([false, true])('rearms recovery after a timed-out live worker exits only with recent demand (%s)', demand => {
	const channel = { id: randomUUID() };
	const engine = new PlaybackEngine(
		{} as Repository,
		{ hasExternalMedia: () => true } as unknown as PlayoutSynchronizer,
		{ publish: vi.fn() },
		{} as FastifyBaseLogger,
		{} as HardwareAccelerationResolver,
		'/engine',
		'/streams',
		'http://localhost',
		0,
		1000,
		undefined,
		false,
		{} as ExternalMediaService,
	);
	const child = new EventEmitter();
	const session = { channel, child, liveExternalMedia: true,
		clients: new PlaybackClientTracker(), state: 'starting', rejectReady: vi.fn() };
	const internals = engine as unknown as {
		running: boolean;
		sessions: Map<string, typeof session>;
		externalRecovery: ExternalMediaRecovery;
		signal(session: unknown, signal: string): void;
		waitUntilReady(session: unknown): Promise<void>;
		observeExit(session: unknown): void;
	};
	internals.running = true;
	if (demand) {
		session.clients.observe({ address: '127.0.0.1', userAgent: null });
	}
	internals.sessions.set(channel.id, session);
	internals.observeExit(session);
	let watchedWithDemand = false;
	const watch = vi.spyOn(internals.externalRecovery, 'watch').mockImplementation((_id, _segment, clients, ownsSession) => {
		expect(internals.sessions.has(channel.id)).toBe(false);
		watchedWithDemand = ownsSession() && clients.active().length > 0;
	});
	vi.spyOn(internals, 'signal').mockImplementation(() => {
		expect(watch).not.toHaveBeenCalled();
		queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
	});
	return internals.waitUntilReady(session).then(() => {
		expect(session.rejectReady.mock.calls[0]?.[0]?.message).toContain('did not become ready');
		expect(watch).toHaveBeenCalledOnce();
		expect(watchedWithDemand).toBe(demand);
	});
});

it('accepts a ready marker after the base timeout when the channel requests extra segments', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-startup-buffer-'));
	const channel = { id: randomUUID(), readySegmentCount: CHANNEL_STARTUP_SEGMENTS.default + 1 };
	const readyTimeoutMs = 1_000;
	const engine = new PlaybackEngine(
		{} as Repository,
		{} as PlayoutSynchronizer,
		{ publish: vi.fn() },
		{} as FastifyBaseLogger,
		{} as HardwareAccelerationResolver,
		'/engine',
		root,
		'http://localhost',
		readyTimeoutMs,
		1_000,
	);
	const session = { channel, state: 'starting', resolveReady: vi.fn(), rejectReady: vi.fn(), liveExternalMedia: false };
	const runtime = engine as unknown as {
		sessions: Map<string, typeof session>;
		waitUntilReady(session: unknown): Promise<void>;
		stop(id: string): Promise<void>;
	};
	const stop = vi.spyOn(runtime, 'stop').mockResolvedValue();
	const now = vi.spyOn(Date, 'now');
	try {
		await mkdir(path.join(root, channel.id));
		await writeFile(path.join(root, channel.id, '.ready'), '');
		runtime.sessions.set(channel.id, session);
		const start = Date.now();
		now.mockReturnValueOnce(start).mockReturnValue(start + readyTimeoutMs + ETV_HLS_SEGMENT_MS / 2);

		await runtime.waitUntilReady(session);
		expect(session.resolveReady).toHaveBeenCalledOnce();
		expect(session.rejectReady).not.toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled();
	}
	finally {
		now.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});

it.each(['000000', '1000000'])('continues both public HLS timelines when a worker reuses segment %s', async counter => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-session-generation-'));
	const app = Fastify();
	const channelId = randomUUID();
	const repository = {} as Repository;
	const engine = new PlaybackEngine(
		repository,
		{} as PlayoutSynchronizer,
		{ publish: vi.fn() },
		{} as FastifyBaseLogger,
		{} as HardwareAccelerationResolver,
		'/engine',
		root,
		'http://localhost',
		1000,
		1000,
	);
	const internals = engine as unknown as { sessions: Map<string, unknown> };
	const directory = path.join(root, channelId);
	const sessionUrl = `/iptv/session/${channelId}`;
	const video = 'live' + counter + '.ts';
	const subtitle = 'live' + counter + '.vtt';
	const publish = async (text: string, sequence: number, discontinuity: number, marker: boolean, generation = randomUUID()) => {
		const manifest = (file: string) => ['#EXTM3U', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
			...(discontinuity ? [`#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuity}`] : []),
			...(marker ? ['#EXT-X-DISCONTINUITY'] : []), '#EXTINF:2,', file, ''].join('\n');
		await Promise.all([
			writeFile(path.join(directory, 'live.m3u8'), manifest(video)),
			writeFile(path.join(directory, 'live_sub.m3u8'), manifest(subtitle)),
			writeFile(path.join(directory, video), text),
			writeFile(path.join(directory, subtitle), `WEBVTT\n\n${text}`),
		]);
		internals.sessions.set(channelId, { channel: { id: channelId }, generation, state: 'ready',
			ready: Promise.resolve(), clients: new PlaybackClientTracker() });
		return generation;
	};
	const member = async (filename: string, sequence: number, discontinuity: number, marker: boolean) => {
		const response = await app.inject(`${sessionUrl}/${filename}`);
		expect(response.statusCode).toBe(200);
		expect(response.headers['cache-control']).toBe('no-cache');
		const lines = response.body.trim().split('\n');
		expect(lines).toContain(`#EXT-X-MEDIA-SEQUENCE:${sequence}`);
		expect(lines.filter(line => line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:'))).toEqual([`#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuity}`]);
		expect(lines.includes('#EXT-X-DISCONTINUITY')).toBe(marker);
		return `${sessionUrl}/${response.body.trim().split('\n').at(-1)}`;
	};
	try {
		await mkdir(directory);
		await app.register(sensible);
		app.setValidatorCompiler(validatorCompiler);
		app.setSerializerCompiler(responseSerializerCompiler);
		app.setErrorHandler((error, request, reply) => {
			const mapped = publicError(error, request.id);
			reply.status(mapped.statusCode).send(mapped.body);
		});
		registerPlaybackRoutes(app, { repository, playback: engine, publicUrl: 'http://localhost' });

		const previous = await publish('fallback', 47, 6, true);
		const oldVideo = await member('live.m3u8', 47, 6, true);
		const oldSubtitle = await member('live_sub.m3u8', 47, 6, true);
		expect((await app.inject(oldVideo)).body).toBe('fallback');
		const current = await publish('recovered', 0, 0, true);
		const newSubtitle = await member('live_sub.m3u8', 48, 7, true);
		expect(engine.sessionPlaylist(channelId, previous, '')).toBeNull();
		const newVideo = await member('live.m3u8', 48, 7, true);
		expect(newVideo).not.toBe(oldVideo);
		expect(newSubtitle).not.toBe(oldSubtitle);
		expect((await app.inject(oldVideo)).statusCode).toBe(404);
		expect((await app.inject(oldSubtitle)).statusCode).toBe(404);
		const recovered = await app.inject(newVideo);
		expect(recovered.body).toBe('recovered');
		expect(recovered.headers['cache-control']).toBe('private, max-age=30');
		expect((await app.inject(newSubtitle)).body).toContain('recovered');
		expect((await app.inject(`${sessionUrl}/${video}`)).headers['cache-control']).toBe('no-store');

		await publish('following', 1, 1, false, current);
		await member('live.m3u8', 49, 8, false);
		await member('live_sub.m3u8', 49, 8, false);
	}
	finally {
		await app.close();
		await rm(root, { recursive: true, force: true });
	}
});

function workerFixture(root: string, external: boolean, detailedFallback = false) {
	const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Camera', video: { accel: null } }),
		id: randomUUID(), createdAt: '', updatedAt: '' };
	const repository = { getChannel: async () => channel, getPlaybackSettings: async () => ({ maxActiveSessions: 4 }) } as unknown as Repository;
	const events = { publish: vi.fn() };
	const logger = {} as FastifyBaseLogger;
	const playout = new PlayoutSynchronizer(repository, root, 'UTC', 60, async () => {}, {} as FallbackFillerStore, events, logger);
	vi.spyOn(playout, 'withTuneConfiguration').mockImplementation(async (channel, configure, launch) => {
		const options = await configure(channel);
		return playout.withChannelConfiguration(channel.id, () => launch(options, channel));
	});
	vi.spyOn(playout, 'hasExternalMedia').mockReturnValue(external);
	const engine = new PlaybackEngine(
		repository,
		playout,
		events,
		logger,
		{} as HardwareAccelerationResolver,
		'/engine',
		root,
		'http://localhost',
		1000,
		1000,
		undefined,
		detailedFallback,
		{} as ExternalMediaService,
	);
	type Session = { clients: PlaybackClientTracker; resolveReady(): void };
	const internals = engine as unknown as {
		running: boolean;
		engineError: string | null;
		sessions: Map<string, Session>;
		externalRecovery: ExternalMediaRecovery;
		watchExternalRecovery(session: Session, failure: { segmentId: string }): void;
		effectiveChannel(): Promise<unknown>;
		spawnEngine(args: string[], detached: boolean, env: NodeJS.ProcessEnv): Promise<unknown>;
		logChildOutput(): void;
		observeExit(): void;
		waitUntilReady(session: Session): Promise<void>;
		stop(id: string): Promise<void>;
	};
	internals.running = true;
	internals.engineError = null;
	vi.spyOn(internals, 'effectiveChannel').mockResolvedValue(channel);
	vi.spyOn(internals, 'spawnEngine').mockResolvedValue({ stdin: { end: vi.fn() } });
	vi.spyOn(internals, 'logChildOutput').mockImplementation(() => {});
	vi.spyOn(internals, 'observeExit').mockImplementation(() => {});
	vi.spyOn(internals, 'waitUntilReady').mockImplementation(async session => session.resolveReady());
	const stop = vi.spyOn(internals, 'stop').mockImplementation(async id => {
		internals.sessions.delete(id);
	});
	return { engine, playout, channel, events, internals, stop };
}

it.each(['ready', 'exit'])('settles a buffered tune after a channel edit when the worker reports %s', async outcome => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-startup-edit-'));
	const { engine, channel, events, internals } = workerFixture(root, false);
	const child = Object.assign(new EventEmitter(), { stdin: { end: vi.fn() } });
	vi.spyOn(internals, 'spawnEngine').mockResolvedValue(child);
	vi.spyOn(internals, 'observeExit').mockRestore();
	vi.spyOn(internals, 'waitUntilReady').mockRestore();
	const event = (reason: string) => ({ type: 'playback.changed', data: { channelId: channel.id, reason } });
	const tune = engine.ensureSession(channel);
	void tune.catch(() => undefined);
	try {
		await vi.waitFor(() => expect(events.publish).toHaveBeenCalledWith(event('started')));
		channel.number = '2';
		await engine.handleChannelChange(channel.id);
		expect(events.publish).not.toHaveBeenCalledWith(event('stale'));

		if (outcome === 'ready') {
			await writeFile(path.join(root, channel.id, '.ready'), '');
			await expect(tune).resolves.toBeUndefined();
			expect(events.publish).toHaveBeenCalledWith(event('stale'));
		}
		else {
			child.emit('exit', 0, null);
			await expect(tune).rejects.toThrow('Playback worker exited (0)');
		}
	}
	finally {
		child.emit('exit', 0, null);
		await rm(root, { recursive: true, force: true });
	}
});

it('arms recovery for a restarted worker that fails again before another viewer request', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-recovery-demand-'));
	const { engine, channel, internals } = workerFixture(root, true);
	const watch = vi.spyOn(internals.externalRecovery, 'watch').mockImplementation(() => {});
	try {
		await engine.ensureSession(channel, { address: '127.0.0.1', userAgent: null });
		const original = internals.sessions.get(channel.id)!;
		const demand = original.clients.active();
		internals.watchExternalRecovery(original, { segmentId: 'airing' });
		await watch.mock.calls[0]![4](new AbortController().signal);
		const restarted = internals.sessions.get(channel.id)!;
		expect(restarted).not.toBe(original);
		expect(restarted.clients.active()).toEqual(demand);
		internals.watchExternalRecovery(restarted, { segmentId: 'airing' });
		expect(watch.mock.calls[1]![2].active()).toEqual(demand);
		expect(watch.mock.calls[1]![3]()).toBe(true);
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});

it.each([
	{ externalAtLaunch: false, cards: false, report: undefined, stops: 0 },
	{ externalAtLaunch: false, cards: true, report: undefined, stops: 1 },
	{ externalAtLaunch: false, cards: false, report: 'file=report.log', stops: 1 },
	{ externalAtLaunch: true, cards: true, report: 'file=report.log', stops: 0 },
])('keeps compatible workers playing as the external playout window changes ($externalAtLaunch, $cards, $report)', async scenario => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-external-playout-'));
	vi.stubEnv('FFREPORT', scenario.report);
	try {
		const { engine, channel, internals, playout, stop } = workerFixture(root, scenario.externalAtLaunch, scenario.cards);
		const end = vi.fn();
		vi.mocked(internals.spawnEngine).mockResolvedValue({ stdin: { end } });
		await engine.ensureSession(channel);
		const diagnosticsAvailable = supportsDiagnosticLaunchers || !scenario.externalAtLaunch;
		expect(JSON.parse(end.mock.calls[0]![0]).fallback.show_error).toBe(diagnosticsAvailable && scenario.cards);
		expect(vi.mocked(internals.spawnEngine).mock.calls[0]![2].FFREPORT).toBe(diagnosticsAvailable ? scenario.report : undefined);
		await playout.beforeSubtitleModeChange(channel.id, channel.subtitleMode, false);
		expect(stop).not.toHaveBeenCalled();
		await playout.beforeSubtitleModeChange(channel.id, channel.subtitleMode, true);
		expect(stop).toHaveBeenCalledTimes(supportsDiagnosticLaunchers ? 0 : scenario.stops);
	}
	finally {
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	}
});

it('redacts signed clock URLs split across worker writes', () => {
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const stdin = new PassThrough();
	const info = vi.fn();
	const engine = new PlaybackEngine(
		{} as Repository,
		{} as PlayoutSynchronizer,
		{ publish: vi.fn() },
		{ info } as unknown as FastifyBaseLogger,
		{} as HardwareAccelerationResolver,
		'/engine',
		'/playout',
		'http://localhost',
		1000,
		1000,
	);
	const internals = engine as unknown as { logChildOutput(session: unknown): void };
	internals.logChildOutput({ child: { stdout, stderr, stdin }, channel: { id: 'test', number: '1' } });
	stdout.write('ffmpeg http://127.0.0.1:5000/cl');
	stdout.write('ock/testSecret.');
	stdout.write('signature\nworker ready\n');
	stderr.write('x'.repeat(17 * 1024));
	stderr.write('untrusted-tail\n');
	expect(info.mock.calls.map(call => call[1])).toEqual([
		'ffmpeg http://127.0.0.1:5000/clock/[redacted]',
		'worker ready',
		`${'x'.repeat(PLAYBACK_LOG_LINE_LIMIT)} [truncated]`,
	]);
});

describe('playback engine fallback changes', () => {
	it('runs HTTP geometry collection during steady playback and interrupts it for a new tune', async () => {
		const probes = new IdleExternalProbes();
		const engine = new PlaybackEngine(
			{} as Repository,
			{} as PlayoutSynchronizer,
			{ publish: vi.fn() },
			{} as FastifyBaseLogger,
			{} as HardwareAccelerationResolver,
			'/engine',
			'/streams',
			'http://localhost',
			1_000,
			1_000,
			undefined,
			false,
			{ idleProbes: probes } as ExternalMediaService,
		);
		const runtime = engine as unknown as {
			running: boolean;
			sessions: Map<string, unknown>;
			startSession(channel: Channel): Promise<void>;
		};
		runtime.running = true;
		runtime.sessions.set(randomUUID(), { state: 'ready' });
		let finishTune!: () => void;
		const ready = new Promise<void>(resolve => {
			finishTune = resolve;
		});
		vi.spyOn(runtime, 'startSession').mockReturnValue(ready);
		const topology = vi.fn(async () => {});
		const geometry = vi.fn(async (signal: AbortSignal) => {
			if (geometry.mock.calls.length === 1) {
				await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
			}
		});
		try {
			probes.enqueue('rtsp:ordinary', topology);
			probes.enqueue('http:graphics', geometry, true);
			await vi.waitFor(() => expect(geometry).toHaveBeenCalledOnce());
			expect(topology).not.toHaveBeenCalled();

			const tune = engine.ensureSession({ id: randomUUID() } as Channel);
			expect(geometry.mock.calls[0]?.[0].aborted).toBe(true);
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(geometry).toHaveBeenCalledOnce();

			finishTune();
			await tune;
			await vi.waitFor(() => expect(geometry).toHaveBeenCalledTimes(2));
			expect(topology).not.toHaveBeenCalled();
		}
		finally {
			finishTune();
			await probes.close();
		}
	});

	it('launches only once for concurrent tunes to the same channel', async () => {
		const channel = { id: randomUUID() } as Channel;
		const engine = new PlaybackEngine(
			{ getPlaybackSettings: vi.fn(async () => ({ maxActiveSessions: 4 })) } as unknown as Repository,
			{} as PlayoutSynchronizer,
			{ publish: vi.fn() },
			{} as FastifyBaseLogger,
			{} as HardwareAccelerationResolver,
			'/engine',
			'/streams',
			'http://localhost',
			1_000,
			1_000,
		);
		const internals = engine as unknown as { running: boolean; engineError: string | null; launchSession(channel: Channel): Promise<void> };
		internals.running = true;
		internals.engineError = null;
		const launch = vi.spyOn(internals, 'launchSession').mockResolvedValue();
		await Promise.all([engine.ensureSession(channel), engine.ensureSession(channel)]);
		expect(launch).toHaveBeenCalledOnce();
	});

	it.each([true, false])('resets schedule with consumers stopped and resumes only prior active playback (%s)', async (active) => {
		const channel = { id: randomUUID() } as Channel;
		const order: string[] = [];
		const playout = { syncChannel: vi.fn(async () => {
			order.push('sync');
			return '/playout';
		}) } as unknown as PlayoutSynchronizer;
		const engine = new PlaybackEngine(
			{} as Repository,
			playout,
			{ publish: vi.fn() },
			{ warn: vi.fn() } as unknown as FastifyBaseLogger,
			{} as HardwareAccelerationResolver,
			'/engine',
			'/streams',
			'http://localhost',
			1_000,
			1_000,
		);
		const internals = engine as unknown as { sessions: Map<string, unknown>; stop(id: string): Promise<void> };
		if (active) {
			internals.sessions.set(channel.id, { channel });
		}
		vi.spyOn(internals, 'stop').mockImplementation(async () => {
			order.push('stop');
			internals.sessions.delete(channel.id);
		});
		vi.spyOn(engine, 'restart').mockImplementation(async () => {
			order.push('restart');
		});

		await engine.regenerateSchedule(channel.id, async () => {
			expect(internals.sessions.has(channel.id)).toBe(false);
			await expect(engine.ensureSession(channel)).rejects.toThrow('regenerating');
			await expect(engine.regenerateSchedule(channel.id, async () => {})).rejects.toThrow('regenerating');
			order.push('reset');
		});

		expect(order).toEqual(active ? ['stop', 'reset', 'sync', 'restart'] : ['stop', 'reset', 'sync']);
	});

	it('moves active and inactive channels before a global override is removed', async () => {
		const active = randomUUID();
		const inactive = randomUUID();
		const repository = {
			listChannels: vi.fn(async () => [{ id: active }, { id: inactive }]),
		} as unknown as Repository;
		const playout = {
			syncChannel: vi.fn(async () => '/playout/channel'),
		} as unknown as PlayoutSynchronizer;
		const engine = new PlaybackEngine(
			repository,
			playout,
			{ publish: vi.fn() } as LiveEventPublisher,
			{ warn: vi.fn() } as unknown as FastifyBaseLogger,
			{} as HardwareAccelerationResolver,
			'/engine',
			'/streams',
			'http://localhost',
			1_000,
			1_000,
		);
		const internals = engine as unknown as {
			sessions: Map<string, unknown>;
			stop(channelId: string): Promise<void>;
		};
		internals.sessions.set(active, {});
		vi.spyOn(internals, 'stop').mockImplementation(async (channelId) => {
			internals.sessions.delete(channelId);
		});
		const restart = vi.spyOn(engine, 'restart').mockResolvedValue(undefined);

		await engine.transitionFallbackRemoval(null);

		expect(restart).toHaveBeenCalledWith(active);
		expect(playout.syncChannel).toHaveBeenCalledWith(inactive);
		expect(playout.syncChannel).not.toHaveBeenCalledWith(active);
	});

	it('stops active workers before replacing a fallback and leaves inactive channels stopped', async () => {
		const active = randomUUID();
		const inactive = randomUUID();
		let activated = false;
		const repository = {
			listChannels: vi.fn(async () => [{ id: active }, { id: inactive }]),
		} as unknown as Repository;
		const playout = {
			syncChannel: vi.fn(async () => {
				expect(activated).toBe(true);
				return '/playout/channel';
			}),
		} as unknown as PlayoutSynchronizer;
		const engine = new PlaybackEngine(
			repository,
			playout,
			{ publish: vi.fn() } as LiveEventPublisher,
			{ warn: vi.fn() } as unknown as FastifyBaseLogger,
			{} as HardwareAccelerationResolver,
			'/engine',
			'/streams',
			'http://localhost',
			1_000,
			1_000,
		);
		const internals = engine as unknown as {
			sessions: Map<string, unknown>;
			stop(channelId: string): Promise<void>;
		};
		internals.sessions.set(active, {});
		const stop = vi.spyOn(internals, 'stop').mockImplementation(async (channelId) => {
			internals.sessions.delete(channelId);
		});
		const restart = vi.spyOn(engine, 'restart').mockImplementation(async () => {
			expect(activated).toBe(true);
		});
		const activate = vi.fn(async () => {
			expect(stop).toHaveBeenCalledWith(active);
			activated = true;
		});

		await engine.transitionFallbackReplacement(null, activate);

		expect(restart).toHaveBeenCalledWith(active);
		expect(playout.syncChannel).toHaveBeenCalledWith(inactive);
	});
});

it.each(['delayed exit', 'shutdown timeout', 'restart failure'] as const)(
	'keeps schedule regeneration safe and playback recoverable after %s',
	async (scenario) => {
		vi.useFakeTimers();
		try {
			const channel = { id: randomUUID(), subtitleMode: 'convert' as const, video: { accel: null } };
			const playout = {
				syncChannel: vi.fn(async () => '/playout'),
				channelFailure: () => null,
			} as unknown as PlayoutSynchronizer;
			const engine = new PlaybackEngine(
				{ getChannel: async () => channel } as unknown as Repository,
				playout,
				{ publish: vi.fn() },
				{ warn: vi.fn() } as unknown as FastifyBaseLogger,
				{} as HardwareAccelerationResolver,
				'/engine',
				'/streams',
				'http://localhost',
				1_000,
				1_000,
			);
			const child = new EventEmitter();
			const session = { channel, child, state: 'ready', rejectReady: vi.fn() };
			const internals = engine as unknown as {
				running: boolean;
				sessions: Map<string, unknown>;
				observeExit(session: unknown): void;
				signal(session: unknown, signal: string): void;
				startSession(channel: Channel): Promise<void>;
			};
			internals.running = true;
			internals.sessions.set(channel.id, session);
			internals.observeExit(session);
			const signal = vi.spyOn(internals, 'signal').mockImplementation(() => {});
			const start = vi.spyOn(internals, 'startSession').mockResolvedValue();
			if (scenario === 'restart failure') {
				start.mockRejectedValueOnce(new Error('Temporary startup failure'));
			}
			const regenerate = vi.fn(async () => {
				expect(internals.sessions.has(channel.id)).toBe(false);
			});

			const operation = engine.regenerateSchedule(channel.id, regenerate);
			const result = scenario === 'shutdown timeout'
				? expect(operation).rejects.toThrow('schedule was not regenerated')
				: scenario === 'restart failure'
					? expect(operation).rejects.toThrow('Temporary startup failure')
					: expect(operation).resolves.toBeUndefined();
			await vi.advanceTimersByTimeAsync(1_000);
			expect(signal).toHaveBeenCalledWith(session, 'SIGKILL');
			expect(regenerate).not.toHaveBeenCalled();
			expect(playout.syncChannel).not.toHaveBeenCalled();
			await engine.handlePlayoutChange(channel.id);
			expect(start).not.toHaveBeenCalled();

			if (scenario === 'shutdown timeout') {
				await vi.advanceTimersByTimeAsync(1_000);
				await result;
				expect(regenerate).not.toHaveBeenCalled();
				expect(playout.syncChannel).not.toHaveBeenCalled();
			}
			child.emit('exit', null, 'SIGKILL');
			await result;
			if (scenario !== 'shutdown timeout') {
				expect(regenerate).toHaveBeenCalledOnce();
				expect(playout.syncChannel).toHaveBeenCalledOnce();
			}

			await engine.handlePlayoutChange(channel.id);
			expect(start).toHaveBeenCalledWith(channel, undefined, undefined);
			expect(start).toHaveBeenCalledTimes(scenario === 'restart failure' ? 2 : 1);
			await engine.handlePlayoutChange(channel.id);
			expect(start).toHaveBeenCalledTimes(scenario === 'restart failure' ? 2 : 1);
		}
		finally {
			vi.useRealTimers();
		}
	},
);

it('stops incompatible subtitle workers before publication and resumes them after synchronization', async () => {
	const channel = { id: randomUUID(), subtitleMode: 'convert' as const };
	const playout = { subtitleMode: () => 'burn' } as unknown as PlayoutSynchronizer;
	const engine = new PlaybackEngine(
		{ getChannel: async () => channel } as unknown as Repository,
		playout,
		{ publish: vi.fn() } as LiveEventPublisher,
		{ warn: vi.fn() } as unknown as FastifyBaseLogger,
		{} as HardwareAccelerationResolver,
		'/engine',
		'/streams',
		'http://localhost',
		1_000,
		1_000,
	);
	const internals = engine as unknown as {
		sessions: Map<string, unknown>;
		running: boolean;
		stop(id: string): Promise<void>;
	};
	internals.running = true;
	internals.sessions.set(channel.id, { subtitleMode: 'convert' });
	const stop = vi.spyOn(internals, 'stop').mockImplementation(async (id) => {
		internals.sessions.delete(id);
	});
	const ensure = vi.spyOn(engine, 'ensureSession').mockResolvedValue();
	await playout.beforeSubtitleModeChange(channel.id, 'convert');
	expect(stop).not.toHaveBeenCalled();
	await playout.beforeSubtitleModeChange(channel.id, 'burn');
	expect(stop).toHaveBeenCalledOnce();
	expect(ensure).not.toHaveBeenCalled();
	await engine.handlePlayoutChange(channel.id);
	expect(ensure).toHaveBeenCalledWith(channel);
	await engine.handlePlayoutChange(channel.id);
	expect(ensure).toHaveBeenCalledOnce();
	await playout.beforeSubtitleModeChange('inactive', 'burn');
	await engine.handlePlayoutChange('inactive');
	expect(ensure).toHaveBeenCalledOnce();
});

it('retries a subtitle restart after a forcibly stopped worker exits late', async () => {
	vi.useFakeTimers();
	try {
		const channel = { id: randomUUID(), subtitleMode: 'convert' as const };
		const playout = { subtitleMode: () => 'burn' } as unknown as PlayoutSynchronizer;
		const engine = new PlaybackEngine(
			{ getChannel: async () => channel } as unknown as Repository,
			playout,
			{ publish: vi.fn() } as LiveEventPublisher,
			{ warn: vi.fn() } as unknown as FastifyBaseLogger,
			{} as HardwareAccelerationResolver,
			'/engine',
			'/streams',
			'http://localhost',
			1_000,
			1_000,
		);
		const child = new EventEmitter();
		const session = { channel, child, subtitleMode: 'convert', state: 'ready', rejectReady: vi.fn() };
		const internals = engine as unknown as {
			running: boolean;
			sessions: Map<string, unknown>;
			observeExit(session: unknown): void;
			signal(session: unknown, signal: string): void;
			startSession(channel: Channel): Promise<void>;
		};
		internals.running = true;
		internals.sessions.set(channel.id, session);
		internals.observeExit(session);
		const signal = vi.spyOn(internals, 'signal').mockImplementation(() => {});
		const start = vi.spyOn(internals, 'startSession').mockResolvedValue();

		const stop = playout.beforeSubtitleModeChange(channel.id, 'burn');
		await vi.advanceTimersByTimeAsync(1_000);
		await stop;
		expect(signal).toHaveBeenCalledWith(session, 'SIGKILL');
		await expect(engine.handlePlayoutChange(channel.id)).rejects.toThrow('Channel stream is restarting');
		expect(start).not.toHaveBeenCalled();

		child.emit('exit', null, 'SIGKILL');
		await engine.handlePlayoutChange(channel.id);
		expect(start).toHaveBeenCalledWith(channel, undefined, undefined);
		await engine.handlePlayoutChange(channel.id);
		expect(start).toHaveBeenCalledOnce();
	}
	finally {
		vi.useRealTimers();
	}
});

it.each(['configuration', 'spawn'] as const)('coordinates a subtitle mode change during worker %s', async (phase) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-startup-mode-'));
	const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Music', subtitleMode: 'convert', video: { accel: null } }), id: randomUUID(), createdAt: '', updatedAt: '' };
	let mode: Channel['subtitleMode'] = 'convert';
	const events = { publish: vi.fn() } as LiveEventPublisher;
	const logger = { error: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
	const playout = new PlayoutSynchronizer({} as Repository, root, 'UTC', 60, async () => {}, {} as FallbackFillerStore, events, logger);
	vi.spyOn(playout, 'withTuneConfiguration').mockImplementation(async (channel, configure, launch) => {
		const options = await configure(channel);
		return playout.withChannelConfiguration(channel.id, () => launch(options, channel));
	});
	vi.spyOn(playout, 'subtitleMode').mockImplementation(() => mode);
	const engine = new PlaybackEngine({} as Repository, playout, events, logger, {} as HardwareAccelerationResolver, '/engine', root, 'http://localhost', 1000, 1000);
	let release!: () => void;
	let reached!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const paused = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const end = vi.fn();
	const internals = engine as unknown as {
		running: boolean;
		sessions: Map<string, { subtitleMode: string; resolveReady(): void }>;
		effectiveChannel(): Promise<unknown>;
		spawnEngine(): Promise<unknown>;
		launchSession(channel: Channel): Promise<void>;
		logChildOutput(): void;
		observeExit(): void;
		waitUntilReady(session: { resolveReady(): void }): Promise<void>;
		stop(id: string): Promise<void>;
	};
	internals.running = true;
	vi.spyOn(internals, 'effectiveChannel').mockImplementation(async () => {
		if (phase === 'configuration') {
			reached();
			await gate;
		}
		return { ...channel };
	});
	vi.spyOn(internals, 'spawnEngine').mockImplementation(async () => {
		if (phase === 'spawn') {
			reached();
			await gate;
		}
		return { stdin: { end } };
	});
	vi.spyOn(internals, 'logChildOutput').mockImplementation(() => {});
	vi.spyOn(internals, 'observeExit').mockImplementation(() => {});
	vi.spyOn(internals, 'waitUntilReady').mockImplementation(async (session) => session.resolveReady());
	const stop = vi.spyOn(internals, 'stop').mockImplementation(async (id) => {
		internals.sessions.delete(id);
	});
	let published = false;
	try {
		const launch = internals.launchSession(channel);
		await paused;
		const publish = playout.withChannelConfiguration(channel.id, async () => {
			await playout.beforeSubtitleModeChange(channel.id, 'burn');
			mode = 'burn';
			published = true;
		});
		if (phase === 'configuration') {
			await publish;
		}
		else {
			await new Promise((resolve) => setImmediate(resolve));
			expect(published).toBe(false);
		}
		release();
		await Promise.all([launch, publish]);
		const config = JSON.parse(end.mock.calls[0]![0]);
		expect(config.normalization.subtitle.mode).toBe(phase === 'configuration' ? 'burn' : 'convert');
		if (phase === 'spawn') {
			expect(stop).toHaveBeenCalledWith(channel.id);
			expect(internals.sessions.has(channel.id)).toBe(false);
		}
	}
	finally {
		release();
		await rm(root, { recursive: true, force: true });
	}
});

it.each([false, true])('keeps startup and unchanged-session fallback diagnostics consistent for debug=%s', async (debug) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-debug-worker-'));
	const channel = { ...channelCreateSchema.parse({ number: '1', name: 'Debug', video: { accel: null } }), id: randomUUID(), createdAt: '', updatedAt: '' };
	const repository = { getChannel: async () => channel } as unknown as Repository;
	const events = { publish: vi.fn() } as LiveEventPublisher;
	const logger = { error: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
	const playout = new PlayoutSynchronizer(repository, root, 'UTC', 60, async () => {}, {} as FallbackFillerStore, events, logger);
	vi.spyOn(playout, 'withTuneConfiguration').mockImplementation(async (channel, configure, launch) => {
		const options = await configure(channel);
		return playout.withChannelConfiguration(channel.id, () => launch(options, channel));
	});
	const engine = new PlaybackEngine(repository, playout, events, logger, {} as HardwareAccelerationResolver, '/engine', root, 'http://localhost', 1000, 1000, undefined, debug);
	const end = vi.fn();
	const internals = engine as unknown as {
		running: boolean;
		effectiveChannel(): Promise<unknown>;
		spawnEngine(): Promise<unknown>;
		launchSession(channel: Channel): Promise<void>;
		logChildOutput(): void;
		observeExit(): void;
		waitUntilReady(session: { state: string; resolveReady(): void }): Promise<void>;
	};
	internals.running = true;
	vi.spyOn(internals, 'effectiveChannel').mockImplementation(async () => ({ ...channel }));
	vi.spyOn(internals, 'spawnEngine').mockResolvedValue({ stdin: { end } });
	vi.spyOn(internals, 'logChildOutput').mockImplementation(() => {});
	vi.spyOn(internals, 'observeExit').mockImplementation(() => {});
	vi.spyOn(internals, 'waitUntilReady').mockImplementation(async (session) => {
		session.state = 'ready';
		session.resolveReady();
	});
	try {
		await internals.launchSession(channel);
		const configuration = JSON.parse(end.mock.calls[0]![0]);
		expect(configuration).toMatchObject({ fallback: { show_error: debug } });
		expect(configuration).not.toHaveProperty('normalization.video.frame_rate');
		await engine.handleChannelChange(channel.id);
		expect(events.publish).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reason: 'stale' }) }));
		channel.video.frameRate = '8';
		await engine.handleChannelChange(channel.id);
		expect(events.publish).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reason: 'stale' }) }));
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});

it('qualifies viewing against the replacement airing after regeneration', async () => {
	let mediaItemId = 'old';
	const start = Date.parse('2026-01-01T00:00:00Z');
	const recordViewingPreference = vi.fn();
	const repository = {
		listMaterializedTimelineSegments: async () => [{ segment: {
			id: mediaItemId, mediaItemId, role: 'primary', finish: '2026-01-01T01:00:00Z',
		} }],
		recordViewingPreference,
	} as unknown as Repository;
	const logger = { warn: vi.fn() } as unknown as FastifyBaseLogger;
	const observer = new ViewingPreferenceObserver(repository, logger, true);
	const engine = new PlaybackEngine(
		repository,
		{ syncChannel: vi.fn() } as unknown as PlayoutSynchronizer,
		{ publish: vi.fn() },
		logger,
		{} as HardwareAccelerationResolver,
		'/engine',
		'/streams',
		'http://localhost',
		1000,
		1000,
	);
	Object.assign(engine, { viewingPreferences: observer });
	observer.observe('channel', { key: 'viewer', started: true }, start);
	await new Promise(resolve => setImmediate(resolve));

	await engine.regenerateSchedule('channel', async () => {
		mediaItemId = 'new';
	});
	for (const seconds of [30, 90, 150]) {
		observer.observe('channel', { key: 'viewer', started: false }, start + seconds * 1000);
	}
	await new Promise(resolve => setImmediate(resolve));
	expect(recordViewingPreference).toHaveBeenCalledExactlyOnceWith('new', 2, 'initial', new Date(start + 150_000).toISOString());
});
