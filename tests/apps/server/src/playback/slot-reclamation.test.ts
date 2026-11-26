import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Temporal } from '@js-temporal/polyfill';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import { validatorCompiler } from 'fastify-type-provider-zod';
import { expect, it, vi } from 'vitest';
import { PLAYBACK_IDLE_TIMEOUT, PLAYBACK_RECLAIM_GRACE_SECONDS, channelCreateSchema, playbackSettingsSchema, type Channel } from '@moirai/shared';
import { PlaybackEngine } from '@server/playback/playback-engine.js';
import type { HardwareAccelerationResolver } from '@server/playback/hardware-acceleration.js';
import { FALLBACK_ITEM_MAX_MILLISECONDS } from '@server/playback/playout-output.js';
import type { PlayoutSynchronizer } from '@server/playback/playout-synchronizer.js';
import { PLAYOUT_REFILL_MS } from '@server/playback/playout-window.js';
import type { Repository } from '@server/repository/index.js';
import { responseSerializerCompiler } from '@server/routes/contracts.js';
import { registerPlaybackRoutes } from '@server/routes/playback.js';
import { publicError } from '@server/routes/public-errors.js';
import { buildApp } from '@server/app.js';
import { loadConfig } from '@server/config.js';
import { createDatabase } from '@server/db/index.js';

const graceMs = PLAYBACK_RECLAIM_GRACE_SECONDS * 1_000;

class FixtureWorker extends EventEmitter {
	stdin = Object.assign(new EventEmitter(), { end: vi.fn<(config: string) => void>() });
	stdout = new PassThrough();
	stderr = new PassThrough();

	constructor(readonly number: string) {
		super();
	}
}

async function fixture(maxActiveSessions: number, action: (context: Awaited<ReturnType<typeof createFixture>>) => Promise<void>, stopGraceMs = 5_000) {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-slot-reclamation-'));
	try {
		const context = await createFixture(root, maxActiveSessions, stopGraceMs);
		try {
			await action(context);
		}
		finally {
			await context.close();
		}
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
}

async function createFixture(root: string, maxActiveSessions: number, stopGraceMs: number) {
	const app = Fastify();
	const channels = ['1', '2', '3', '4', '5'].map(number => ({
		...channelCreateSchema.parse({ number, name: `Channel ${number}`, video: { accel: null } }),
		id: randomUUID(), createdAt: '', updatedAt: '',
	}));
	const settings = playbackSettingsSchema.parse({ maxActiveSessions });
	const repository = {
		getChannelByNumber: async (number: string) => channels.find(channel => channel.number === number),
		getPlaybackSettings: async () => ({ ...settings }),
	} as unknown as Repository;
	const syncChannel = vi.fn<PlayoutSynchronizer['syncChannel']>(async () => root);
	const playout = {
		syncChannel,
		channelFolder: () => root,
		playoutFolder: () => root,
		channelFailure: () => null,
		subtitleMode: () => 'burn',
		withTuneConfiguration: async (channel: Channel, configure: (channel: Channel) => Promise<unknown>, launch: (options: unknown, channel: Channel) => unknown) => {
			await syncChannel(channel.id, true);
			return launch(await configure(channel), channel);
		},
	} as unknown as PlayoutSynchronizer;
	const engine = new PlaybackEngine(
		repository,
		playout,
		{ publish: vi.fn() },
		app.log,
		{} as HardwareAccelerationResolver,
		'/engine',
		root,
		'http://localhost',
		2_000,
		stopGraceMs,
	);
	const runtime = engine as unknown as {
		running: boolean;
		engineError: string | null;
		spawnEngine(args: string[]): Promise<FixtureWorker>;
		signal(session: { child: FixtureWorker }, signal: NodeJS.Signals): void;
	};
	runtime.running = true;
	runtime.engineError = null;
	const workers = new Map<string, FixtureWorker>();
	let holdExit = false;
	const signals: Array<[string, NodeJS.Signals]> = [];
	const exit = (number: string, signal: NodeJS.Signals = 'SIGTERM') => {
		const worker = workers.get(number)!;
		workers.delete(number);
		worker.emit('exit', null, signal);
	};
	vi.spyOn(runtime, 'signal').mockImplementation(({ child }, signal) => {
		signals.push([child.number, signal]);
		if (!holdExit) {
			exit(child.number, signal);
		}
	});
	vi.spyOn(runtime, 'spawnEngine').mockImplementation(async ([, , folder, , number]) => {
		const worker = new FixtureWorker(number!);
		workers.set(worker.number, worker);
		await Promise.all([
			writeFile(path.join(folder!, '.ready'), ''),
			writeFile(path.join(folder!, 'live.m3u8'), '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\nlive000000.ts\n'),
			writeFile(path.join(folder!, 'live000000.ts'), `segment for ${number}`),
		]);
		return worker;
	});
	await app.register(sensible);
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(responseSerializerCompiler);
	app.setErrorHandler((error, request, reply) => {
		const mapped = publicError(error, request.id);
		if (mapped.retryAfter) {
			reply.header('Retry-After', mapped.retryAfter);
		}
		reply.status(mapped.statusCode).send(mapped.body);
	});
	registerPlaybackRoutes(app, { repository, playback: engine, publicUrl: 'http://localhost' });
	await app.ready();

	let time = 0;
	const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
	return {
		settings, signals, workers, exit, syncChannel, root,
		advance: (ms: number) => {
			time += ms;
		},
		hold: () => {
			holdExit = true;
		},
		tune: (number: string) => app.inject(`/iptv/channel/${number}.m3u8`).then(response => response),
		file: (number: string, file: string) => app.inject(`/iptv/session/${channels.find(channel => channel.number === number)!.id}/${file}`),
		close: async () => {
			holdExit = false;
			await engine.close();
			await app.close();
			clock.mockRestore();
		},
	};
}

it('reclaims the longest-idle slot at the grace boundary and serves its replacement', async () => {
	await fixture(3, async ({ advance, tune, file, workers, settings, signals }) => {
		expect((await tune('1')).statusCode).toBe(200);
		const originalWorker = workers.get('1')!;
		advance(1);
		expect((await tune('2')).statusCode).toBe(200);
		advance(1);
		expect((await tune('3')).statusCode).toBe(200);
		advance(graceMs - 3);
		const tooEarly = await tune('4');
		expect(tooEarly.statusCode).toBe(503);
		expect(tooEarly.json().code).toBe('playback_capacity');
		expect(tooEarly.headers['retry-after']).toBeDefined();
		expect(signals).toEqual([]);

		advance(1);
		settings.idleTimeoutSeconds = PLAYBACK_IDLE_TIMEOUT.max;
		expect((await tune('4')).statusCode).toBe(200);
		expect(signals).toEqual([['1', 'SIGTERM']]);
		expect(JSON.parse(originalWorker.stdin.end.mock.calls[0]![0]).session.idle_timeout_seconds).toBe(PLAYBACK_IDLE_TIMEOUT.default);
		expect(JSON.parse(workers.get('4')!.stdin.end.mock.calls[0]![0]).session.idle_timeout_seconds).toBe(PLAYBACK_IDLE_TIMEOUT.max);
		expect((await file('1', 'live.m3u8')).statusCode).toBe(404);
		const playlist = await file('4', 'live.m3u8');
		expect(playlist.statusCode).toBe(200);
		const member = playlist.body.trim().split('\n').at(-1)!;
		expect((await file('4', member)).body).toBe('segment for 4');
	});
});

it.each(['master', 'live.m3u8', 'live000000.ts'])('refreshes demand on %s and reuses the existing worker', async artifact => {
	await fixture(2, async ({ advance, tune, file, workers, signals }) => {
		expect((await tune('1')).statusCode).toBe(200);
		const originalWorker = workers.get('1');
		advance(1);
		expect((await tune('2')).statusCode).toBe(200);
		advance(graceMs);
		const resumed = await (artifact === 'master' ? tune('1') : file('1', artifact));
		expect(resumed.statusCode).toBe(200);
		expect((await tune('3')).statusCode).toBe(200);
		expect(signals).toEqual([['2', 'SIGTERM']]);
		expect(workers.get('1')).toBe(originalWorker);
	});
});

it('gives concurrent tunes distinct slots and keeps reservations unavailable until exit', async () => {
	await fixture(2, async ({ advance, tune, workers, signals, hold, exit, syncChannel, root }) => {
		expect((await tune('1')).statusCode).toBe(200);
		expect((await tune('2')).statusCode).toBe(200);
		advance(graceMs);
		hold();
		const replacements = [tune('3'), tune('4')];
		await vi.waitFor(() => expect(signals).toEqual([['1', 'SIGTERM'], ['2', 'SIGTERM']]), { interval: 5 });
		expect([...workers.keys()]).toEqual(['1', '2']);
		const rejected = await tune('5');
		expect(rejected.statusCode).toBe(503);

		let release = () => {};
		const prepare = new Promise<void>(resolve => {
			release = resolve;
		});
		syncChannel.mockClear();
		const pausePreparation = async () => {
			await prepare;
			return root;
		};
		syncChannel.mockImplementationOnce(pausePreparation).mockImplementationOnce(pausePreparation);
		try {
			exit('1');
			exit('2');
			await vi.waitFor(() => expect(syncChannel).toHaveBeenCalledTimes(2));
			expect(workers.size).toBe(0);
			expect((await tune('5')).statusCode).toBe(503);
		}
		finally {
			release();
		}
		const responses = await Promise.all(replacements);
		expect(responses.map(response => response.statusCode)).toEqual([200, 200]);
		expect([...workers.keys()].sort()).toEqual(['3', '4']);
	});
});

it('keeps idle workers warm with a spare slot and rejects tunes when above a lowered limit', async () => {
	await fixture(2, async ({ advance, tune, workers, settings, signals }) => {
		expect((await tune('1')).statusCode).toBe(200);
		advance(graceMs);
		expect((await tune('2')).statusCode).toBe(200);
		settings.maxActiveSessions = 1;
		advance(graceMs);
		expect((await tune('3')).statusCode).toBe(503);
		expect([...workers.keys()]).toEqual(['1', '2']);
		expect(signals).toEqual([]);
	});
});

it('rejects a replacement while the victim is stuck and releases its reservation after failure', async () => {
	await fixture(1, async ({ advance, tune, workers, signals, hold, exit }) => {
		expect((await tune('1')).statusCode).toBe(200);
		advance(graceMs);
		hold();
		const rejected = await tune('2');
		expect(rejected.statusCode).toBe(503);
		expect(rejected.json().code).toBe('playback_capacity');
		expect(signals).toEqual([['1', 'SIGTERM'], ['1', 'SIGKILL']]);
		expect([...workers.keys()]).toEqual(['1']);
		expect((await tune('3')).statusCode).toBe(503);
		exit('1', 'SIGKILL');
		expect((await tune('3')).statusCode).toBe(200);
	}, 25);
});

it.skipIf(!process.env.MOIRAI_TEST_PLAYBACK_ENGINE || !process.env.MOIRAI_TEST_FFMPEG)(
	'decodes a segment from the existing generation while a due refill is still running',
	async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-tune-during-refill-'));
		const ffmpeg = process.env.MOIRAI_TEST_FFMPEG!;
		const ffprobe = path.join(path.dirname(ffmpeg), 'ffprobe');
		// Put the real worker at local midday so advancing only the server cannot move the guide to tomorrow.
		const offset = 12 - Temporal.Now.zonedDateTimeISO('UTC').hour;
		const timeZone = offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
		const config = loadConfig({ dataDir: root, logLevel: 'silent', timeZone, guideDays: 1,
			schedulingWorkerCount: 1, playbackEnginePath: process.env.MOIRAI_TEST_PLAYBACK_ENGINE!, ffprobePath: ffprobe,
			playbackReadyTimeoutMs: 30_000, migrationsDir: path.resolve('drizzle') });
		const database = createDatabase(config.databasePath, config.migrationsDir);
		const now = Date.now.bind(Date);
		try {
			const { app, services } = await buildApp(config, database.db);
			let release!: () => void;
			const gateReleased = new Promise<void>(resolve => {
				release = resolve;
			});
			let refill: Promise<string> | undefined;
			try {
				await app.ready();
				const channel = await services.repository.createChannel(channelCreateSchema.parse({
					number: '1', name: 'Warm channel', ffmpegPath: ffmpeg, ffprobePath: ffprobe,
					video: { width: 320, height: 180, accel: null },
				}));
				const folder = await services.playout.syncChannel(channel.id);
				const generation = await realpath(folder);
				const workers = services.schedulingWorkers;
				const read = workers.playoutRead.bind(workers);
				const reached = vi.fn();
				const gate = vi.spyOn(workers, 'playoutRead').mockImplementation(async (request, live) => {
					if (request.kind === 'playout-documents' && request.channelId === channel.id) {
						reached();
						await gateReleased;
					}
					return read(request, live);
				});

				// Advance Moirai past the refill deadline without changing Next's playback clock.
				const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + PLAYOUT_REFILL_MS + FALLBACK_ITEM_MAX_MILLISECONDS);
				try {
					let settled = false;
					refill = services.playout.syncChannel(channel.id, false, true);
					void refill.catch(() => undefined).then(() => {
						settled = true;
					});
					await Promise.race([vi.waitFor(() => expect(reached).toHaveBeenCalledOnce(), { timeout: 5_000 }), refill]);
					expect(reached).toHaveBeenCalledOnce();

					const tune = await app.inject({ url: '/iptv/channel/1.m3u8', signal: AbortSignal.timeout(40_000) });
					expect(tune.statusCode, tune.body).toBe(200);
					const playlist = await app.inject(`/iptv/session/${channel.id}/live.m3u8`);
					expect(playlist.statusCode).toBe(200);
					const member = playlist.body.split('\n').find(line => line.trim() && !line.startsWith('#'));
					expect(member).toBeDefined();
					const segment = await app.inject(`/iptv/session/${channel.id}/${member}`);
					expect(segment.statusCode).toBe(200);
					const file = path.join(root, 'delivered.ts');
					await writeFile(file, segment.rawPayload);
					await promisify(execFile)(ffmpeg, ['-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-frames:v', '1',
						'-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 5_000 })
						.then(({ stdout }) => expect(stdout).toHaveLength(3));
					expect(settled).toBe(false);
					expect(await realpath(folder)).toBe(generation);
				}
				finally {
					release();
					await refill?.catch(() => undefined);
					clock.mockRestore();
					gate.mockRestore();
				}
				await refill;
			}
			finally {
				await app.close();
			}
		}
		finally {
			database.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	60_000,
);

it.skipIf(!process.env.MOIRAI_TEST_PLAYBACK_ENGINE || !process.env.MOIRAI_TEST_FFMPEG)(
	'decodes a cold tune while its initial publication cleanup is still blocked',
	async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-tune-before-cleanup-'));
		const ffmpeg = process.env.MOIRAI_TEST_FFMPEG!;
		const ffprobe = path.join(path.dirname(ffmpeg), 'ffprobe');
		const config = loadConfig({ dataDir: root, logLevel: 'silent', timeZone: 'UTC', guideDays: 1,
			schedulingWorkerCount: 1, playbackEnginePath: process.env.MOIRAI_TEST_PLAYBACK_ENGINE!, ffprobePath: ffprobe,
			playbackReadyTimeoutMs: 30_000, migrationsDir: path.resolve('drizzle') });
		const database = createDatabase(config.databasePath, config.migrationsDir);
		try {
			const { app, services } = await buildApp(config, database.db);
			let release!: () => void;
			const paused = new Promise<void>(resolve => {
				release = resolve;
			});
			try {
				await app.ready();
				const playout = services.playout as unknown as {
					background: Promise<void> | null;
					cleanPublication(id: string, folder: string, state: unknown): Promise<void>;
				};
				await playout.background;
				const channel = await services.repository.createChannel(channelCreateSchema.parse({
					number: '1', name: 'Cold channel', ffmpegPath: ffmpeg, ffprobePath: ffprobe,
					video: { width: 320, height: 180, accel: null },
				}));
				const clean = playout.cleanPublication.bind(playout);
				let completed = false;
				const cleanup = vi.spyOn(playout, 'cleanPublication').mockImplementation(async (...args) => {
					await paused;
					await clean(...args);
					completed = true;
				});
				const tune = app.inject({ url: '/iptv/channel/1.m3u8', signal: AbortSignal.timeout(40_000) }).then(response => response);
				void tune.catch(() => undefined);
				await vi.waitFor(() => expect(cleanup).toHaveBeenCalledWith(channel.id, expect.any(String), expect.any(Object)), { timeout: 10_000 });
				expect((await tune).statusCode).toBe(200);
				const playlist = await app.inject(`/iptv/session/${channel.id}/live.m3u8`);
				expect(playlist.statusCode).toBe(200);
				const member = playlist.body.split('\n').find(line => line.trim() && !line.startsWith('#'));
				expect(member).toBeTruthy();
				const segment = await app.inject(`/iptv/session/${channel.id}/${member}`);
				expect(segment.statusCode).toBe(200);
				const file = path.join(root, 'delivered.ts');
				await writeFile(file, segment.rawPayload);
				const { stdout } = await promisify(execFile)(ffmpeg, ['-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-frames:v', '1',
					'-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 5_000 });
				expect(stdout).toHaveLength(3);
				expect(completed).toBe(false);
			}
			finally {
				release();
				await app.close();
			}
		}
		finally {
			database.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	60_000,
);

it.skipIf(!process.env.MOIRAI_TEST_PLAYBACK_ENGINE || !process.env.MOIRAI_TEST_FFMPEG)(
	'delivers a decodable segment from a real worker after reclaiming the only slot',
	async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-reclaimed-worker-'));
		const ffmpegPath = process.env.MOIRAI_TEST_FFMPEG!;
		const ffprobePath = path.join(path.dirname(ffmpegPath), 'ffprobe');
		const config = loadConfig({ dataDir: root, logLevel: 'silent', timeZone: 'UTC', guideDays: 1,
			playbackEnginePath: process.env.MOIRAI_TEST_PLAYBACK_ENGINE!, ffprobePath,
			playbackReadyTimeoutMs: 30_000, migrationsDir: path.resolve('drizzle') });
		const database = createDatabase(config.databasePath, config.migrationsDir);
		const now = performance.now.bind(performance);
		let offset = 0;
		const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + offset);
		try {
			const { app, services } = await buildApp(config, database.db);
			try {
				await app.ready();
				await services.repository.setPlaybackSettings(playbackSettingsSchema.parse({ maxActiveSessions: 1 }));
				const video = { width: 320, height: 180, accel: null };
				const first = await services.repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'First', video, ffmpegPath, ffprobePath }));
				const second = await services.repository.createChannel(channelCreateSchema.parse({ number: '2', name: 'Second', video, ffmpegPath, ffprobePath }));
				const firstTune = await app.inject('/iptv/channel/1.m3u8');
				expect(firstTune.statusCode, firstTune.body).toBe(200);
				offset = graceMs;
				const replacementTune = await app.inject('/iptv/channel/2.m3u8');
				expect(replacementTune.statusCode, replacementTune.body).toBe(200);

				const playlist = await app.inject(`/iptv/session/${second.id}/live.m3u8`);
				expect(playlist.statusCode).toBe(200);
				const member = playlist.body.split('\n').find(line => line.trim() && !line.startsWith('#'))!;
				const segment = await app.inject(`/iptv/session/${second.id}/${member}`);
				expect(segment.statusCode).toBe(200);
				expect((await app.inject(`/iptv/session/${first.id}/live.m3u8`)).statusCode).toBe(404);
				const filename = path.join(root, 'delivered.ts');
				await writeFile(filename, segment.rawPayload);
				await promisify(execFile)(ffmpegPath, ['-v', 'error', '-xerror', '-i', filename, '-map', '0:v:0', '-frames:v', '1', '-f', 'null', '-']);
			}
			finally {
				await app.close();
			}
		}
		finally {
			clock.mockRestore();
			database.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	90_000,
);
