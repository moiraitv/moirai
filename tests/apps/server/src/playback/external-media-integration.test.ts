import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import type { LookupAllOptions } from 'node:dns';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parsePlaylist } from 'hls-parser';
import sharp from 'sharp';
import { Temporal } from '@js-temporal/polyfill';
import { toEtvChannelConfig, toEtvPlayout } from '@moirai/ersatztv-contract';
import { expect, it, vi } from 'vitest';
import {
	CHANNEL_STARTUP_SEGMENTS, channelCreateSchema, channelScheduleConfigSchema, libraryCreateSchema,
	scheduleTemplateCreateSchema, SECONDS_PER_SCHEDULING_DAY, type ExternalMediaSourceType,
} from '@moirai/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp, type AppServices } from '@server/app.js';
import { loadConfig } from '@server/config.js';
import { createDatabase } from '@server/db/index.js';
import { graphicsExamples } from '@server/graphics/examples.js';
import { ExternalMediaService } from '@server/media/external-media-service.js';
import * as externalUrls from '@server/media/external-media-url.js';
import { MediaStreamServer } from '@server/media-servers/stream-server.js';
import { createDiagnosticLaunchers, supportsDiagnosticLaunchers } from '@server/playback/diagnostic-launchers.js';
import { externalMediaWorkerUrl } from '@server/playback/external-media-reference.js';
import { compactPlayoutTimestamp } from '@server/playback/playout-output.js';
import { Repository } from '@server/repository/index.js';

vi.mock('node:dns/promises', async importOriginal => {
	const dns = await importOriginal<typeof import('node:dns/promises')>();
	return { ...dns, lookup: (hostname: string, options: LookupAllOptions) => {
		if (hostname === 'dual-stack.example.test' && options.all) {
			// The fixture has an unreachable documentation IPv6 address and an IPv4-only HTTP server.
			return Promise.resolve([{ address: '2001:db8::1', family: 6 }, { address: host!, family: 4 }]);
		}
		return dns.lookup(hostname, options);
	} };
});

const ffmpeg = process.env.MOIRAI_TEST_FFMPEG;
const engine = process.env.MOIRAI_TEST_PLAYBACK_ENGINE;
const mediamtx = process.env.MOIRAI_TEST_MEDIAMTX;
const ipcamlive = process.env.MOIRAI_TEST_IPCAMLIVE;
const run = promisify(execFile);
const host = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4'
	&& !entry.internal && !entry.address.startsWith('169.254.'))?.address;

async function stop(child: ChildProcess | undefined): Promise<void> {
	if (child && child.exitCode === null && child.signalCode === null) {
		const exited = once(child, 'exit');
		child.kill('SIGKILL');
		await exited;
	}
}

async function addressOf(server: ReturnType<typeof createServer>, address = host): Promise<number> {
	server.listen(0, address);
	await once(server, 'listening');
	const info = server.address();
	if (!info || typeof info === 'string') {
		throw new Error('Fixture server is unavailable');
	}
	return info.port;
}

it.skipIf(!ffmpeg || !host)('collects geometry for a media-only HLS playlist through the signed transport when idle', { timeout: 25_000 }, async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	const repository = new Repository(database.db);
	const media = new ExternalMediaService(repository, 'graphics-fixture', path.join(path.dirname(ffmpeg!), 'ffprobe'));
	const streams = new MediaStreamServer(repository, media.secret, media);
	let upstream: ReturnType<typeof createServer> | undefined;
	try {
		const { stdout: segment } = await run(ffmpeg!, [
			'-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=10', '-t', '6', '-c:v', 'mpeg2video', '-f', 'mpegts', '-',
		], { encoding: 'buffer', timeout: 5_000 });
		const manifest = vi.fn();
		upstream = createServer((request, response) => {
			if (request.url === '/index.m3u8') {
				manifest();
				response.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\npart.ts\n');
			}
			else if (request.url === '/part.ts') {
				response.end(segment);
			}
			else {
				response.writeHead(404).end();
			}
		});
		const port = await addressOf(upstream);
		const source = `http://${host}:${port}/index.m3u8`;
		const program = await repository.createProgram({ name: 'Graphics feed', config: { type: 'external-media', sourceType: 'hls-live' } }, source);
		media.origin = await streams.start();
		const geometry = () => media.graphicsGeometry(program.id, 'hls-live');
		expect(geometry()).toBeUndefined();
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(manifest).not.toHaveBeenCalled();

		media.idleProbes.canCollect = () => true;
		media.idleProbes.kick();
		await vi.waitFor(() => expect(geometry()).toEqual({ width: 320, height: 180, aspect: 16 / 9 }), { timeout: 12_000 });
		const requests = manifest.mock.calls.length;
		expect(requests).toBeGreaterThan(0);
		expect(geometry()).toBeDefined();
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(manifest).toHaveBeenCalledTimes(requests);

		media.idleProbes.canCollect = () => false;
		media.invalidateGraphicsGeometry(program.id);
		expect(geometry()).toBeUndefined();
	}
	finally {
		await media.idleProbes.close();
		await streams.close();
		if (upstream) {
			upstream.closeAllConnections();
			await new Promise<void>(resolve => upstream!.close(() => resolve()));
		}
		database.close();
	}
});

it.skipIf(!ffmpeg || !engine)('changes the output rate before compositing an animated canvas over a 4 fps HLS feed', { timeout: 65_000 }, async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-output-frame-rate-'));
	const files = new Map<string, Buffer>();
	const upstream = createServer((request, response) => {
		const pathname = new URL(request.url!, 'http://127.0.0.1').pathname;
		const file = files.get(pathname);
		if (!file) {
			response.writeHead(404).end();
			return;
		}
		response.end(file);
	});
	try {
		const ffprobe = path.join(path.dirname(ffmpeg!), 'ffprobe');
		const manifest = 'camera.m3u8';
		const canvas = 'overlay.apng';
		const playout = path.join(root, 'playout');
		await Promise.all([
			run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=160x90:r=4', '-t', '12',
				'-c:v', 'libx264', '-g', '16', '-sc_threshold', '0', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', path.join(root, manifest)]),
			run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i',
				"nullsrc=s=32x32:r=8,geq=lum='32+192*mod(N,2)':cb=128:cr=128,format=rgba",
				'-t', '8', '-plays', '1', '-f', 'apng', path.join(root, canvas)]),
			mkdir(playout),
		]);
		for (const name of await readdir(root)) {
			if (name !== 'playout') {
				files.set('/' + name, await readFile(path.join(root, name)));
			}
		}
		const origin = 'http://127.0.0.1:' + await addressOf(upstream, '127.0.0.1');
		const start = Temporal.Instant.from('2026-01-15T12:00:00Z');
		const finish = start.add({ seconds: 8 });
		await writeFile(path.join(playout, `${start.epochMilliseconds}_${finish.epochMilliseconds}.json`), JSON.stringify(toEtvPlayout([{
			type: 'http', live: true, id: 'camera', uri: `${origin}/${manifest}`, start: start.toString(), finish: finish.toString(),
			inPointMs: null, outPointMs: null, silentAudio: true,
			graphics: [{
				kind: 'canvas', location: 'top_left', layout: { mode: 'region', origin: { x: 0, y: 0 } },
				source: { source_type: 'http', uri: `${origin}/${canvas}`, reconnect: false, timeout_us: 5_000_000,
					probe_hint: { format_name: 'apng', video: [{ codec: 'apng', width: 32, height: 32, pix_fmt: 'rgba', stream_index: 0, frame_rate: '8/1' }] } },
			}],
		}])));

		for (const [frameRate, expected] of [[undefined, 4], ['8', 8]] as const) {
			const channel = channelCreateSchema.parse({ number: '1', name: 'Camera', ffmpegPath: ffmpeg, ffprobePath: ffprobe,
				video: { format: null, width: 160, height: 90, accel: null, frameRate }, audio: { normalizeLoudness: false } });
			const config = toEtvChannelConfig({ ...channel, video: { ...channel.video, accel: null },
				id: crypto.randomUUID(), createdAt: start.toString(), updatedAt: start.toString() }, playout);
			(config.playout as { virtual_start: string }).virtual_start = start.toString();
			const configFile = path.join(root, 'channel.json');
			const output = path.join(root, String(expected));
			await writeFile(configFile, JSON.stringify(config));
			await run(engine!, ['run', configFile, '--output-folder', output, '--number', '1', '--troubleshoot'], { timeout: 25_000 });

			const segment = (await readdir(output)).filter(name => /^live\d+\.ts$/u.test(name)).sort()[0]!;
			const probe = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
				'-show_entries', 'stream=avg_frame_rate', '-of', 'json', path.join(output, segment)]);
			expect(JSON.parse(probe.stdout).streams[0]?.avg_frame_rate).toBe(`${expected}/1`);

			const { stdout } = await run(ffmpeg!, ['-v', 'error', '-i', path.join(output, segment),
				'-vf', 'crop=2:2:8:8,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
			expect(stdout.length).toBeGreaterThanOrEqual(expected * 3 * 4);
			const poses = Array.from({ length: expected * 2 }, (_, index) => stdout[(index + expected) * 4]! > 128);
			const transitions = poses.filter((pose, index) => index > 0 && pose !== poses[index - 1]);
			expect(transitions).toHaveLength(frameRate ? poses.length - 1 : 0);
		}
	}
	finally {
		upstream.closeAllConnections();
		await new Promise<void>(resolve => upstream.close(() => resolve()));
		await rm(root, { recursive: true, force: true });
	}
});

async function reserveRtpPort(address: string): Promise<number> {
	const bind = async (socket: Socket, port: number) => {
		const ready = once(socket, 'listening');
		socket.bind(port, address);
		await ready;
		return socket.address().port;
	};
	return vi.waitFor(async () => {
		const sockets = [createSocket('udp4'), createSocket('udp4')];
		try {
			const first = await bind(sockets[0]!, 0);
			const even = first - (first % 2);
			await bind(sockets[1]!, first === even ? even + 1 : even);
			return even;
		}
		finally {
			await Promise.all(sockets.map(socket => new Promise<void>(resolve => socket.close(resolve))));
		}
	}, { timeout: 3_000, interval: 100 });
}

async function trustRtspFixture(wrapper: string, binary: string, certificate: string): Promise<void> {
	await writeFile(wrapper, `#!${process.execPath}
const args = process.argv.slice(2);
const input = args.findIndex((arg, index) => arg === '-i' && args[index + 1]?.startsWith('rtsps://'));
if (input >= 0) {
	args.splice(input, 0, '-tls_verify', '1', '-ca_file', ${JSON.stringify(certificate)});
}
const binary = ${JSON.stringify(binary)};
process.execve(binary, [binary, ...args], process.env);
`, { mode: 0o700 });
}

async function tuneWithContention(
	app: FastifyInstance,
	services: AppServices,
	libraryId: string,
	channelId: string,
	readFirstFrame: () => Promise<void>,
) {
	// Hold each real background operation at its next read so even fast hosts exercise overlap.
	let release!: () => void;
	const admitted = new Promise<void>(resolve => {
		release = resolve;
	});
	const cache = services.repository.listMediaProbeCache.bind(services.repository);
	const read = services.schedulingWorkers.read.bind(services.schedulingWorkers);
	const prepare = services.schedulingWorkers.playoutRead.bind(services.schedulingWorkers);
	const scanRead = vi.spyOn(services.repository, 'listMediaProbeCache').mockImplementation(async id => {
		if (id === libraryId) {
			await admitted;
		}
		return cache(id);
	});
	const guideRead = vi.spyOn(services.schedulingWorkers, 'read').mockImplementation(async (request, signal, prewarm) => {
		if (request.kind === 'xmltv') {
			await admitted;
		}
		return read(request, signal, prewarm);
	});
	const playoutRead = vi.spyOn(services.schedulingWorkers, 'playoutRead').mockImplementation(async (request, live) => {
		if (request.channelId === channelId && !live) {
			await admitted;
		}
		return prepare(request, live);
	});
	const sync = vi.spyOn(services.playout, 'syncChannel');
	services.epg.invalidate();
	const background = Promise.allSettled([
		services.scanner.scan(libraryId, 'manual'), services.playout.syncAll(), app.inject('/epg.xml'),
	] as const);
	let master: Promise<LightMyRequestResponse> | undefined;
	try {
		await vi.waitFor(() => {
			expect(scanRead).toHaveBeenCalledWith(libraryId);
			expect(guideRead.mock.calls.some(([request]) => request.kind === 'xmltv')).toBe(true);
			expect(playoutRead.mock.calls.some(([request, live]) => request.channelId === channelId && !live)).toBe(true);
		}, { timeout: 10_000 });

		const started = performance.now();
		master = app.inject('/iptv/channel/1.m3u8').then(result => result);
		await vi.waitFor(() => expect(sync).toHaveBeenCalledWith(channelId, true), { timeout: 10_000 });
		release();
		const playlist = await master;
		const masterReady = performance.now();
		expect(playlist.statusCode, playlist.body).toBe(200);
		expect(playlist.body).not.toContain('fixture-key');
		await readFirstFrame();
		const firstFrame = performance.now();

		const [scan, playout, guide] = await background;
		expect(scan).toMatchObject({ status: 'fulfilled', value: { status: 'complete' } });
		expect(playout.status).toBe('fulfilled');
		expect(services.playout.channelFailure(channelId)).toBeNull();
		expect(guide).toMatchObject({ status: 'fulfilled', value: { statusCode: 200 } });
		return { playlistMs: Math.round(masterReady - started), frameMs: Math.round(firstFrame - started) };
	}
	finally {
		release();
		await Promise.allSettled([background, master]);
		sync.mockRestore();
		playoutRead.mockRestore();
		guideRead.mockRestore();
		scanRead.mockRestore();
	}
}

it.skipIf(!ffmpeg || !engine)('hands off a short unavailable RTSP slot to the following Program', { timeout: 60_000 }, async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-rtsp-handoff-'));
	const programId = '11111111-1111-4111-8111-111111111111';
	const itemId = 'external:22222222-2222-4222-8222-222222222222:2026-01-15';
	const ffprobe = path.join(path.dirname(ffmpeg!), 'ffprobe');
	const repository = { rtspProbeHints: { source: () => undefined } } as unknown as Repository;
	const media = new ExternalMediaService(repository, 'handoff-fixture', ffprobe);
	const server = new MediaStreamServer(repository, media.secret, media);
	let worker: ChildProcess | undefined;
	let diagnostics = '';
	try {
		media.origin = await server.start();
		const following = path.join(root, 'following.mp4');
		await run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=25',
			'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '12', '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', following]);

		const start = Temporal.Instant.from('2026-01-15T12:00:00Z');
		const next = start.add({ seconds: 6 });
		const finish = next.add({ seconds: 12 });
		const stamp = (instant: Temporal.Instant) => compactPlayoutTimestamp(instant.toZonedDateTimeISO('UTC'));
		const filename = `${stamp(start)}_${stamp(finish)}.json`;
		const signedUrl = externalMediaWorkerUrl(media.origin, media.secret, programId, 'rtsp-live', itemId, Date.now() + 60_000);
		const playout = toEtvPlayout([
			{ id: itemId, type: 'external-rtsp', start: start.toString(), finish: next.toString(), inPointMs: null,
				outPointMs: null, uri: signedUrl },
			{ id: 'following', type: 'local', path: following, start: next.toString(), finish: finish.toString(),
				inPointMs: null, outPointMs: null },
		]);
		await writeFile(path.join(root, filename), JSON.stringify(playout));

		const input = channelCreateSchema.parse({ name: 'Handoff test', number: '1', ffmpegPath: ffmpeg, ffprobePath: ffprobe,
			video: { width: 160, height: 90, accel: null } });
		const channel = { ...input, video: { ...input.video, accel: null }, id: programId, createdAt: '', updatedAt: '' };
		const output = path.join(root, 'hls');
		await mkdir(output);
		const diagnosticBinaries = supportsDiagnosticLaunchers ? await createDiagnosticLaunchers(channel, root, output, true) : {};
		const config = { ...toEtvChannelConfig({ ...channel, ...diagnosticBinaries }, root, supportsDiagnosticLaunchers),
			playout: { folder: root, virtual_start: start.toString() } };
		const env: NodeJS.ProcessEnv = { ...process.env, RUST_LOG: 'warn' };
		delete env.FFREPORT;
		const child = spawn(engine!, ['run', '--output-folder', output, '--number', '1', '-'], { env, stdio: 'pipe' });
		worker = child;
		child.stderr.setEncoding('utf8').on('data', chunk => {
			diagnostics = (diagnostics + chunk).slice(-20_000);
		});
		child.stdin.on('error', () => {});
		child.stdin.end(JSON.stringify(config));

		const decoded = new Map<string, boolean>();
		await vi.waitFor(async () => {
			const playlist = await readFile(path.join(output, 'live.m3u8'), 'utf8');
			const segments = playlist.trim().split('\n').filter(line => line && !line.startsWith('#'));
			for (const segment of segments) {
				if (!decoded.has(segment)) {
					const { stdout } = await run(ffmpeg!, ['-v', 'error', '-i', path.join(output, path.basename(segment)),
						'-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 3_000 });
					decoded.set(segment, stdout[0]! > 150);
				}
			}
			expect([...decoded.values()], diagnostics).toContain(true);
		}, { timeout: 30_000, interval: 400 });
		expect([...decoded.values()]).toContain(false);
		expect(diagnostics).toContain(`item ${itemId}`);
		expect(diagnostics).toContain('replacing with fallback');
		if (supportsDiagnosticLaunchers) {
			const card = await readFile(path.join(output, 'fallback.ass'), 'utf8');
			expect(card).toContain('Dialogue:');
			expect(card).not.toContain(new URL(signedUrl).searchParams.get('sig'));
		}
	}
	finally {
		await stop(worker);
		await server.close();
		await rm(root, { recursive: true, force: true });
	}
});

// Keep the recovery inside one airing so a normal repeat cannot supply the expected frame.
async function fileOutageSchedule(repository: Repository, programId: string, timeZone: string, duration: number) {
	const now = Temporal.Now.zonedDateTimeISO(timeZone);
	const start = now.hour * 3600 + now.minute * 60 + now.second;
	const slots = [0, start, start + duration].map(startSeconds => ({
		id: randomUUID(), startSeconds, programId: startSeconds === start ? programId : null, filler: { mode: 'disabled' },
	}));
	const template = await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
		name: 'Single file airing', slots,
		boundaries: slots.map((slot, index) => {
			const next = slots[index + 1];
			return {
				id: randomUUID(), leftSlotId: slot.id, rightSlotId: (next ?? slots[0]!).id,
				targetSeconds: next?.startSeconds ?? SECONDS_PER_SCHEDULING_DAY, policy: 'hard',
			};
		}),
	}));
	return { defaultTemplateId: template.id };
}

it.skipIf(!ffmpeg || !engine || !host).for([
	{ sourceType: 'http-file', mode: 'direct' }, { sourceType: 'hls-live', mode: 'direct' },
	{ sourceType: 'hls-live', mode: 'cutover' },
	{ sourceType: 'hls-live', mode: 'signed-outage' }, { sourceType: 'http-file', mode: 'file-outage' },
	{ sourceType: 'hls-live', mode: 'signed-media' }, { sourceType: 'hls-live', mode: 'signed-master' },
	{ sourceType: 'hls-live', mode: 'ipcamlive' },
	{ sourceType: 'rtsp-live', transport: 'tcp', mode: 'tcp' }, { sourceType: 'rtsp-live', transport: 'udp', mode: 'udp' },
	{ sourceType: 'rtsp-live', transport: 'tcp', mode: 'rtsps' },
] satisfies Array<{ sourceType: ExternalMediaSourceType; transport?: 'tcp' | 'udp'; mode: string }>)(
	'delivers the scheduled $sourceType ($mode) through the native channel worker and handles source transitions',
	{ timeout: 185_000 },
	async ({ sourceType, transport, mode }, context) => {
		if ((sourceType === 'rtsp-live' && !mediamtx) || (mode === 'ipcamlive' && !ipcamlive)) {
			context.skip();
		}
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-external-playback-'));
		const secure = mode === 'rtsps';
		const probeBinary = path.join(path.dirname(ffmpeg!), 'ffprobe');
		const ffprobe = secure ? path.join(root, 'trusted-ffprobe.mjs') : probeBinary;
		const workerFfmpeg = secure ? path.join(root, 'trusted-ffmpeg.mjs') : ffmpeg!;
		// Keep the single file slot away from the scheduling day's midnight boundary.
		const timeZone = mode === 'file-outage' && [0, 23].includes(new Date().getUTCHours()) ? 'Etc/GMT+6' : 'UTC';
		const config = loadConfig({ dataDir: root, logLevel: 'silent', timeZone, schedulingWorkerCount: 1,
			playbackEnginePath: engine!, ffprobePath: ffprobe, playbackReadyTimeoutMs: 30_000,
			migrationsDir: path.resolve('drizzle'), guideDays: 1 });
		const database = createDatabase(config.databasePath, config.migrationsDir);
		const { app, services } = await buildApp(config, database.db);
		let publisher: ChildProcess | undefined;
		let rtspServer: ChildProcess | undefined;
		let upstream: ReturnType<typeof createServer> | undefined;
		let probeServer: MediaStreamServer | undefined;
		let restoreRtsp: (() => void) | undefined;
		try {
			// Recovery must still observe the worker's fallback warning under a quiet operator log filter.
			vi.stubEnv('RUST_LOG', 'error');
			const fixture = path.join(root, 'source.mp4');
			await run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=25',
				'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '24', '-c:v', 'libx264', '-g', '25', '-sc_threshold', '0',
				'-threads', '1', '-c:a', 'aac', '-movflags', '+faststart', fixture]);
			const fileOutage = mode === 'file-outage';
			const providerOutage = mode === 'signed-outage';
			const finite = mode === 'cutover' || fileOutage ? path.join(root, 'blue.mp4') : fixture;
			const finiteDuration = 120;
			if (mode === 'cutover' || fileOutage) {
				await run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=25',
					'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(finiteDuration),
					...(fileOutage ? ['-vf', "drawbox=color=red:t=fill:enable='lt(t,3)'"] : []), '-c:v', 'libx264', '-g', '25',
					'-threads', '1', '-c:a', 'aac', '-movflags', '+faststart', finite]);
			}
			const file = await readFile(finite);
			const mediaFolder = path.join(root, 'hls');
			await mkdir(mediaFolder);
			let online = !fileOutage;
			let cameraOnline = !providerOutage;
			let checks = 0;
			const signed = mode.startsWith('signed-');
			let token = 1;
			let denied = 0;
			let servedAfterRollover = 0;
			let resolutions = 0;
			let sourceUrl: string;
			let resolverId: string | undefined;
			let restartSource = async () => {
				online = true;
			};
			let stopSource = async () => {
				online = false;
			};
			if (sourceType === 'rtsp-live' && transport) {
				const rtspHost = '127.0.0.1';
				const reservation = createServer();
				const secureReservation = secure ? createServer() : null;
				const port = await addressOf(reservation, rtspHost);
				const securePort = secureReservation ? await addressOf(secureReservation, rtspHost) : null;
				if (secureReservation) {
					secureReservation.close();
					await once(secureReservation, 'close');
				}
				reservation.close();
				await once(reservation, 'close');
				const output = `rtsp://${rtspHost}:${port}/fixture`;
				const input = securePort ? `rtsps://${rtspHost}:${securePort}/fixture?enableSrtp` : output;
				const rtspConfig = path.join(root, 'mediamtx.yml');
				const rtpPort = transport === 'udp' ? await reserveRtpPort(rtspHost) : null;
				const certificate = path.join(root, 'rtsp.crt');
				const key = path.join(root, 'rtsp.key');
				if (securePort) {
					await run('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
						'-subj', `/CN=${rtspHost}`, '-addext', `subjectAltName=IP:${rtspHost}`, '-keyout', key, '-out', certificate]);
					await Promise.all([trustRtspFixture(ffprobe, probeBinary, certificate), trustRtspFixture(workerFfmpeg, ffmpeg!, certificate)]);
				}
				await writeFile(rtspConfig, `logLevel: error
rtspAddress: ${rtspHost}:${port}
rtspTransports: [${transport}]
${rtpPort ? `rtpAddress: ${rtspHost}:${rtpPort}\nrtcpAddress: ${rtspHost}:${rtpPort + 1}` : ''}
${securePort ? `rtspEncryption: optional\nrtspsAddress: ${rtspHost}:${securePort}\nrtspServerKey: ${JSON.stringify(key)}\nrtspServerCert: ${JSON.stringify(certificate)}` : ''}
rtmp: false
hls: false
webrtc: false
srt: false
moq: false
authInternalUsers:
- user: any
  ips: [${rtspHost}]
  permissions: [{action: publish, path: fixture}, {action: read, path: fixture}]
paths:
  fixture:
`);
				rtspServer = spawn(mediamtx!, [rtspConfig], { stdio: 'ignore' });
				await vi.waitFor(async () => {
					const socket = createConnection({ host: rtspHost, port });
					try {
						await once(socket, 'connect', { signal: AbortSignal.timeout(400) });
					}
					finally {
						socket.destroy();
					}
				}, { timeout: 5_000, interval: 250 });
				// Supply fixture-only peers at the admission boundary so real RTSP selection, probing,
				// and native playback use local sockets even on hosts that restrict LAN access.
				sourceUrl = input.replace(rtspHost, 'rtsp-fixture.example.test');
				const admit = externalUrls.externalMediaAddresses;
				const admission = vi.spyOn(externalUrls, 'externalMediaAddresses').mockImplementation((url, allowPrivate, signal) => {
					if (url.href === sourceUrl) {
						return Promise.resolve([{ address: '::1', family: 6 }, { address: rtspHost, family: 4 }]);
					}
					return admit(url, allowPrivate, signal);
				});
				restoreRtsp = () => admission.mockRestore();
				restartSource = async () => {
					publisher = spawn(ffmpeg!, ['-v', 'error', '-re', '-stream_loop', '-1', '-i', fixture,
						'-c', 'copy', '-f', 'rtsp', '-rtsp_transport', transport, output], { stdio: 'ignore' });
					await vi.waitFor(async () => {
						await run(
							ffprobe,
							['-v', 'error', '-rtsp_transport', transport, '-analyzeduration', '1000000',
								'-probesize', '65536', '-show_entries', 'stream=codec_type', '-i', input],
							{ timeout: 4_000 },
						);
					}, { timeout: 8_000, interval: 300 });
				};
				stopSource = async () => {
					await stop(publisher);
				};
				await restartSource();
			}
			else if (mode === 'ipcamlive') {
				sourceUrl = ipcamlive!;
				resolverId = (await services.repository.externalResolvers.save({
					name: 'IPCamLive example', enabled: true, publicOrigins: ['https://*.ipcamlive.com'], lanOrigins: [],
					script: String.raw`async function resolve(inputUrl) {
						const { text, status } = await http.get(inputUrl);
						if (status !== 200) throw new Error('Player unavailable');
						const host = /var\s+address\s*=\s*['"]https?:\/\/([a-z0-9-]+\.ipcamlive\.com)\/?['"]/i.exec(text)?.[1];
						const stream = /var\s+streamid\s*=\s*['"]([a-z0-9_-]+)['"]/i.exec(text)?.[1];
						if (!host || !stream) throw new Error('Missing stream configuration');
						return { url: 'https://' + host + '/streams/' + stream + '/stream.m3u8' };
					}`,
				})).id;
			}
			else {
				upstream = createServer(async (request, response) => {
					let name = new URL(request.url!, 'http://fixture').pathname;
					if (request.socket.remoteAddress !== host || !online) {
						response.writeHead(404).end();
						return;
					}
					if (signed) {
						if (name === '/status') {
							checks += 1;
							response.end(JSON.stringify(cameraOnline));
							return;
						}
						if (name === '/resolve') {
							resolutions += 1;
							response.setHeader('Content-Type', 'application/json');
							response.end(JSON.stringify({ ...(providerOutage ? { expiresAt: Date.now() + 20_000 } : {}), url: `${origin}/signed/${token}/${mode === 'signed-master' ? 'master' : 'index'}.m3u8` }));
							return;
						}
						const portion = /^\/signed\/(\d+)(\/[^/]+)$/u.exec(name);
						if (Number(portion?.[1]) !== token) {
							denied += 1;
							response.writeHead(403).end();
							return;
						}
						name = portion![2]!;
						if (name === '/master.m3u8') {
							response.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=160x90\nindex.m3u8\n');
							return;
						}
						if (token > 1 && name.startsWith('/part')) {
							servedAfterRollover += 1;
						}
					}
					if (name === '/file.mp4') {
						const start = Number(/^bytes=(\d+)-/u.exec(request.headers.range ?? '')?.[1] ?? 0);
						response.writeHead(request.headers.range ? 206 : 200, {
							'content-length': file.length - start, 'accept-ranges': 'bytes',
							...(request.headers.range ? { 'content-range': `bytes ${start}-${file.length - 1}/${file.length}` } : {}),
						}).end(file.subarray(start));
						return;
					}
					if (/^\/(index\.m3u8|init|part\d+)$/u.test(name)) {
						const body = await readFile(path.join(mediaFolder, name.slice(1))).catch(() => null);
						if (body) {
							response.writeHead(200).end(name === '/index.m3u8'
								? body.toString().replace('#EXTINF', '#EXT-X-KEY:METHOD=NONE\n#EXTINF') : body);
							return;
						}
					}
					response.writeHead(404).end();
				});
				const port = await addressOf(upstream);
				const origin = `http://${host}:${port}`;
				sourceUrl = `http://dual-stack.example.test:${port}/${sourceType === 'http-file' ? 'file.mp4' : 'index.m3u8'}?key=fixture-key`;
				if (signed) {
					sourceUrl = `${origin}/resolve`;
					resolverId = (await services.repository.externalResolvers.save({
						name: 'Signed HLS fixture', enabled: true, publicOrigins: [], lanOrigins: [origin],
						script: 'async function resolve(inputUrl) { return JSON.parse((await http.get(inputUrl)).text); }'
							+ (providerOutage ? ' async function checkAvailability(url) { return JSON.parse((await http.get(url.replace("/resolve", "/status"))).text); }' : ''),
					})).id;
				}
				if (sourceType === 'hls-live') {
					publisher = spawn(
						ffmpeg!,
						['-v', 'error', '-re', '-stream_loop', '-1', '-i', fixture, '-c', 'copy',
							'-f', 'hls', '-hls_time', '1', '-hls_list_size', '6', '-hls_flags', 'omit_endlist+temp_file',
							'-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init',
							'-hls_segment_filename', path.join(mediaFolder, 'part%05d'), path.join(mediaFolder, 'index.m3u8')],
						{ stdio: 'ignore' },
					);
					await vi.waitFor(async () => {
						expect((await readFile(path.join(mediaFolder, 'index.m3u8'), 'utf8')).match(/#EXTINF/g)?.length).toBeGreaterThanOrEqual(4);
					}, { timeout: 10_000, interval: 250 });
				}
			}

			await app.ready();
			const program = await services.repository.createProgram({ name: 'External test', config: { type: 'external-media', sourceType,
				...(resolverId ? { resolverId } : {}), ...(sourceType === 'http-file' ? { durationMs: fileOutage ? finiteDuration * 1_000 : 24_000 } : {}) } }, sourceUrl);
			if (sourceType === 'http-file' && !fileOutage) {
				const probe = new ExternalMediaService(services.repository, 'duration-fixture', ffprobe);
				probeServer = new MediaStreamServer(services.repository, probe.secret, probe);
				probe.origin = await probeServer.start();
				const duration = await probe.duration(new URL(sourceUrl), AbortSignal.timeout(12_000));
				expect(duration).toBe(24_000);

				// A seek between keyframes should succeed, but seeking past EOF can also
				// return the last keyframe and must not trigger another worker restart.
				const check = (offset: number) => probe.healthy(program.id, sourceType, AbortSignal.timeout(12_000), offset);
				expect(await check(duration / 1_000 - 0.25)).toBe(true);
				expect(await check(duration / 1_000 + 1)).toBe(false);
			}
			// Count only standalone source probes launched by Next, independently of Moirai's collector.
			const workerProbeLog = path.join(root, 'worker-rtsp-probes');
			let workerProbe = ffprobe;
			if (transport === 'tcp') {
				workerProbe = path.join(root, 'worker-ffprobe.mjs');
				await writeFile(workerProbe, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.some(arg => arg.startsWith('rtsp:') || arg.startsWith('rtsps:'))) {
	appendFileSync(${JSON.stringify(workerProbeLog)}, 'probe\\n');
}
const binary = ${JSON.stringify(ffprobe)};
process.execve(binary, [binary, ...args], process.env);
`, { mode: 0o700 });
			}
			const channel = await services.repository.createChannel(channelCreateSchema.parse({
				name: 'External test', number: '1', ffmpegPath: workerFfmpeg, ffprobePath: workerProbe,
				video: { width: 160, height: 90, accel: null, ...(signed ? { format: null } : {}) },
				...(signed ? { readySegmentCount: CHANNEL_STARTUP_SEGMENTS.min, audio: { format: null, normalizeLoudness: false } } : {}),
			}));
			if (providerOutage || fileOutage || mode === 'direct' || sourceType === 'rtsp-live') {
				const fallback = path.join(root, 'fallback.mp4');
				await run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=lime:s=160x90:r=25',
					'-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '40', '-c:v', 'libx264',
					'-g', '25', '-threads', '1', '-c:a', 'aac', fallback]);
				await services.fallbackFillers.store({ type: 'channel', channelId: channel.id }, 'fallback.mp4', createReadStream(fallback));
			}
			const schedule = fileOutage ? await fileOutageSchedule(services.repository, program.id, timeZone, finiteDuration)
				: { defaultProgramId: program.id };
			await services.repository.setChannelSchedule(channel.id, channelScheduleConfigSchema.parse(schedule));
			const session = `/iptv/session/${channel.id}`;
			let lastSequence = -1;
			let lastDiscontinuity = 0;
			let lastGeneration: string | null = null;
			let rolledGeneration: string | null = null;
			let sawOpening = false;
			let firstGreen: number | undefined;
			const frames = async (expected: 'red' | 'blue' | 'lime' | 'camera') => {
				const playlist = await app.inject(`${session}/live.m3u8`);
				expect(playlist.statusCode, playlist.body).toBe(200);
				const manifest = parsePlaylist(playlist.body);
				if (manifest.isMasterPlaylist) {
					throw new Error('Expected a video rendition');
				}
				const member = lastSequence < 0 ? manifest.segments.at(-1)
					: manifest.segments.find(segment => segment.mediaSequenceNumber > lastSequence);
				if (!member) {
					throw new Error('Waiting for the next media sequence');
				}
				const generation = new URL(member.uri, 'http://fixture').searchParams.get('generation');
				if (lastGeneration && generation !== lastGeneration) {
					expect(member.discontinuitySequence).toBeGreaterThan(lastDiscontinuity);
				}
				const response = await app.inject(`${session}/${member.uri}`);
				expect(response.statusCode).toBe(200);
				const delivered = path.join(root, 'delivered.ts');
				await writeFile(delivered, response.rawPayload);
				const { stdout } = await run(ffmpeg!, ['-v', 'error', '-i', delivered, '-vf', expected === 'camera' ? 'scale=16:8' : 'scale=1:1',
					'-pix_fmt', 'rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 3_000 });
				if (rolledGeneration) {
					expect(generation).toBe(rolledGeneration);
				}
				// A viewer consumes queued segments even if they precede the source transition.
				lastSequence = member.mediaSequenceNumber;
				lastDiscontinuity = member.discontinuitySequence;
				lastGeneration = generation;
				if (expected === 'camera') {
					expect(stdout.length).toBe(16 * 8 * 3);
					expect(Math.max(...stdout)).toBeGreaterThan(Math.min(...stdout) + 5);
				}
				else {
					expect(stdout.length).toBe(3);
					firstGreen ??= stdout[1];
					if (fileOutage && stdout[0]! > 150) {
						sawOpening = true;
					}
					expect(stdout[0]! > 150).toBe(expected === 'red');
					expect(stdout[1]! > 150).toBe(expected === 'lime');
					expect(stdout[2]! > 150).toBe(expected === 'blue');
				}
			};
			const readFirstFrame = () => vi.waitFor(() => frames(mode === 'ipcamlive' ? 'camera' : 'red'), { timeout: 20_000, interval: 650 });
			if (providerOutage || fileOutage) {
				const origin = new URL(config.publicUrl).origin;
				const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers: { origin, host: new URL(origin).host },
					payload: { username: 'Administrator', password: 'external health fixture password' } });
				expect(setup.statusCode).toBe(201);
				const cookie = String(setup.headers['set-cookie']).split(';', 1)[0]!;
				const health = async () => {
					const result = await app.inject({ url: '/api/v1/programs/external-media/health', headers: { cookie } });
					expect(result.statusCode).toBe(200);
					return result.json()[0].state;
				};
				expect(await health()).toBe('unknown');
				expect(checks).toBe(0);
				const master = await app.inject('/iptv/channel/1.m3u8');
				expect(master.statusCode, master.body).toBe(200);
				await vi.waitFor(() => frames('lime'), { timeout: 20_000, interval: 650 });
				expect(await health()).toBe('unavailable');
				const fallbackGeneration = lastGeneration;
				if (providerOutage) {
					expect(firstGreen).toBeGreaterThan(150);
					expect(checks).toBeGreaterThan(0);
					expect(resolutions).toBe(0);
				}
				// A recovered file must skip its red opening and join the blue section.
				cameraOnline = online = true;
				await vi.waitFor(() => frames(fileOutage ? 'blue' : 'red'), { timeout: 45_000, interval: 750 });
				expect(lastGeneration).not.toBe(fallbackGeneration);
				expect(sawOpening).toBe(false);
				expect(await health()).toBe('available');
				if (providerOutage) {
					// Leave the playlist and all video segments working, as with an offline slate.
					const priorChecks = checks;
					cameraOnline = false;
					await vi.waitFor(() => frames('lime'), { timeout: 55_000, interval: 750 });
					expect(await health()).toBe('unavailable');
					expect(checks).toBeGreaterThan(priorChecks);
					expect(services.repository.externalResolvers.hlsSource(program.id)?.outageSince).toEqual(expect.any(Number));
				}
				return;
			}
			if (secure || mode === 'cutover') {
				const master = await app.inject('/iptv/channel/1.m3u8');
				expect(master.statusCode, master.body).toBe(200);
				await readFirstFrame();
			}
			else {
				const library = await services.repository.createLibrary(libraryCreateSchema.parse({
					name: 'Contention fixture', typeKey: 'movies', sourceType: 'on-disk',
					sourceConfig: { scanRoot: path.resolve('apps/server/assets') }, watcherEnabled: false,
				}));
				const { playlistMs, frameMs } = await tuneWithContention(app, services, library.id, channel.id, readFirstFrame);
				console.info(`${sourceType}: playlist in ${playlistMs} ms, decodable source video in ${frameMs} ms`);
			}

			if (mode === 'cutover') {
				const origin = new URL(config.publicUrl).origin;
				const headers = { origin, host: new URL(origin).host };
				const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers,
					payload: { username: 'Administrator', password: 'external source cutover fixture' } });
				expect(setup.statusCode, setup.body).toBe(201);
				const previousGeneration = lastGeneration;
				const phases: string[] = [];
				const unsubscribe = services.events.subscribe(event => {
					if (event.type === 'timeline.changed' && event.data.channelId === channel.id) {
						phases.push(event.data.sourceTypeCutover ? 'cutover committed' : event.data.status);
					}
					if (event.type === 'playback.changed' && event.data.channelId === channel.id) {
						phases.push(event.data.reason);
					}
				});
				try {
					const saved = await app.inject({ method: 'PATCH', url: `/api/v1/programs/${program.id}`,
						headers: { ...headers, cookie: String(setup.headers['set-cookie']).split(';', 1)[0]!, 'x-moirai-csrf': setup.json().csrfToken },
						payload: { config: { type: 'external-media', sourceType: 'http-file', durationMs: finiteDuration * 1_000 },
							sourceUrl: new URL('/file.mp4', sourceUrl).href } });
					expect(saved.statusCode, saved.body).toBe(200);
					expect(saved.json()).toMatchObject({ id: program.id, config: { sourceType: 'http-file' } });
					await vi.waitFor(async () => {
						const status = await services.repository.getTimelineMaterializationStatus(channel.id);
						expect(phases, status?.lastError ?? '').toContain('cutover committed');
						expect(phases).toContain('started');
					}, { timeout: 40_000 });
					await vi.waitFor(() => frames('blue'), { timeout: 30_000, interval: 750 });
					expect(lastGeneration).not.toBe(previousGeneration);
				}
				finally {
					unsubscribe();
				}
				return;
			}

			if (signed) {
				expect(lastGeneration).toBeTruthy();
				rolledGeneration = lastGeneration;
				token += 1;
				await vi.waitFor(() => {
					expect(denied).toBeGreaterThan(0);
					expect(servedAfterRollover).toBeGreaterThanOrEqual(5);
					expect(resolutions).toBe(2);
				}, { timeout: 20_000, interval: 250 });
				// Drain the already-buffered output and verify advancing decoded source frames on the same worker.
				for (let frame = 0; frame < 5; frame += 1) {
					await readFirstFrame();
				}
				return;
			}
			if (mode === 'ipcamlive') {
				await readFirstFrame();
				return;
			}

			if (transport === 'tcp') {
				const originalProbes = await readFile(workerProbeLog, 'utf8');
				expect(originalProbes).toBe('probe\n');
				const playback = services.playback as unknown as { stop(channelId: string): Promise<void> };
				await playback.stop(channel.id);
				await vi.waitFor(() => {
					expect(services.repository.rtspProbeHints.source(program.id, Date.now())?.cached?.hint).toMatchObject({
						video: [{ codec: 'h264', width: 160, height: 90 }], audio: [{ codec: 'aac', channels: 2 }],
					});
				}, { timeout: 15_000 });
				const master = await app.inject('/iptv/channel/1.m3u8');
				expect(master.statusCode).toBe(200);
				await readFirstFrame();
				expect(await readFile(workerProbeLog, 'utf8')).toBe(originalProbes);
			}
			if (sourceType === 'rtsp-live') {
				const origin = new URL(config.publicUrl).origin;
				const headers = { origin, host: new URL(origin).host };
				const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers,
					payload: { username: 'Administrator', password: 'external graphics preview fixture' } });
				expect(setup.statusCode, setup.body).toBe(201);
				const preview = await app.inject({ method: 'POST', url: '/api/v1/graphics/preview',
					headers: { ...headers, cookie: String(setup.headers['set-cookie']).split(';', 1)[0]!, 'x-moirai-csrf': setup.json().csrfToken },
					payload: { channelId: channel.id, elapsedMs: 1000, yaml: graphicsExamples[6]!.yaml } });
				expect(preview.statusCode).toBe(200);
				const pixel = await sharp(preview.rawPayload).extract({ left: 50, top: 50, width: 1, height: 1 }).raw().toBuffer();
				expect(pixel[0]).toBeGreaterThan(200);
				expect(pixel[1]).toBeLessThan(30);
			}
			if (sourceType !== 'http-file') {
				await stopSource();
				await vi.waitFor(() => frames('lime'), { timeout: 30_000, interval: 750 });
				const fallbackGeneration = lastGeneration;
				if (transport === 'tcp') {
					await vi.waitFor(() => expect(services.repository.rtspProbeHints.source(program.id, Date.now())?.cached).toBeNull());
				}
				await restartSource();
				await vi.waitFor(() => frames('red'), { timeout: 45_000, interval: 750 });
				expect(lastGeneration).toBeTruthy();
				expect(lastGeneration).not.toBe(fallbackGeneration);
			}
		}
		finally {
			vi.unstubAllEnvs();
			await app.close();
			await probeServer?.close();
			await stop(publisher);
			await stop(rtspServer);
			restoreRtsp?.();
			if (upstream) {
				upstream.closeAllConnections();
				await new Promise<void>(resolve => upstream!.close(() => resolve()));
			}
			database.close();
			await rm(root, { recursive: true, force: true });
		}
	},
);
