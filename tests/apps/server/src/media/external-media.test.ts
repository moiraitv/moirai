import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import * as net from 'node:net';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import sensible from '@fastify/sensible';
import Fastify from 'fastify';
import { validatorCompiler } from 'fastify-type-provider-zod';
import { Temporal } from '@js-temporal/polyfill';
import type { ScheduleGuide, TimelineSegment } from '@moirai/shared';
import { describe, expect, it, vi } from 'vitest';
import * as externalUrls from '@server/media/external-media-url.js';
import { externalMediaAddresses, externalMediaUrl } from '@server/media/external-media-url.js';
import { MAX_HLS_PLAYLIST_REFERENCES, MAX_HLS_VARIANTS, rewriteExternalHls } from '@server/media/external-hls.js';
import { HLS_RESOURCE_TTL_MS, MAX_HLS_FEED_RESOURCES, MAX_HLS_RESOURCES } from '@server/media/external-hls-resources.js';
import * as externalHttp from '@server/media/external-media-http.js';
import { ExternalMediaService } from '@server/media/external-media-service.js';
import { externalFileRevision, externalMediaWorkerUrl } from '@server/playback/external-media-reference.js';
import { ExternalPlaybackDemand } from '@server/playback/external-playback-demand.js';
import type { ActiveSession } from '@server/playback/playback-session.js';
import type { PlayoutSynchronizer } from '@server/playback/playout-synchronizer.js';
import { PlaybackClientTracker } from '@server/playback/session-observability.js';
import { playoutItems } from '@server/playback/playout-output.js';
import { prepareExternalFileRevisions } from '@server/playback/playout-preparation.js';
import type { Repository } from '@server/repository/index.js';
import { responseSerializerCompiler } from '@server/routes/contracts.js';
import { registerExternalMediaWorkerRoutes } from '@server/routes/external-media.js';
import { publicError } from '@server/routes/public-errors.js';

vi.mock('node:net', { spy: true });

function livePlaylist(count: number, part: (index: number) => string): string {
	const segments = Array.from({ length: count }, (_, index) => `#EXTINF:4,\n${part(index)}\n`);
	return '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + segments.join('');
}

describe('external media network boundaries', () => {
	it.each(['http://127.0.0.1', 'http://[::ffff:7f00:1]', 'http://169.254.169.254', 'file:///root/video',
		'http://user:password@example.test/file'])('rejects disallowed video URLs (%s)', address => {
		expect(() => externalMediaUrl(address, 'http-file')).toThrow();
	});

	it('accepts an RTSPS LAN URL only in RTSP mode and preserves its query', () => {
		const source = 'rtsps://10.1.1.1:7441/fixture?enableSrtp';
		expect(externalMediaUrl(source, 'rtsp-live').href).toBe(source);
		expect(() => externalMediaUrl(source, 'http-file')).toThrow();
		expect(() => externalMediaUrl(source, 'hls-live')).toThrow();
		expect(() => externalMediaUrl('https://camera.example/feed', 'rtsp-live')).toThrow();
	});

	it.each(['camera.localhost', '[::ffff:127.0.0.1]', '169.254.169.254'])('rejects reserved RTSPS hosts (%s)', host => {
		expect(() => externalMediaUrl(`rtsps://${host}/feed`, 'rtsp-live')).toThrow(/reserved/u);
	});

	it('accepts an administrator-selected LAN input but blocks a private cross-origin HTTP destination', async () => {
		const url = externalMediaUrl('http://192.168.40.2/video', 'http-file');
		const signal = new AbortController().signal;
		expect(await externalMediaAddresses(url, true, signal)).toEqual([{ address: '192.168.40.2', family: 4 }]);
		await expect(externalMediaAddresses(url, false, signal)).rejects.toThrow();
		await expect(externalMediaAddresses(new URL('http://[::ffff:c0a8:2802]/video'), false, signal)).rejects.toThrow();
	});

	it('rewrites rendition and segment URLs and rejects non-HTTP or encrypted references', () => {
		const base = new URL('https://broadcast.example/lineup.m3u8?token=private');
		const resolved: string[] = [];
		const rewrite = (target: URL, kind: string) => {
			resolved.push(`${kind} ${target.href}`);
			return `http://127.0.0.1/local/${resolved.length}`;
		};
		expect(rewriteExternalHls('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nstream.m3u8?secret=hidden\n', base, rewrite)).toContain('http://127.0.0.1/local/1');
		expect(resolved).toEqual(['playlist https://broadcast.example/stream.m3u8?secret=hidden']);
		const media = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\npart.m4s\n';
		expect(rewriteExternalHls(media, base, rewrite)).not.toMatch(/init\.mp4|part\.m4s/u);
		expect(resolved.slice(1)).toEqual(['segment https://broadcast.example/part.m4s', 'segment https://broadcast.example/init.mp4']);
		const clear = media.replace('#EXTINF', '#EXT-X-KEY:METHOD=NONE\n#EXTINF');
		expect(rewriteExternalHls(clear, base, rewrite)).not.toContain('#EXT-X-KEY');
		expect(resolved.slice(3)).toEqual(['segment https://broadcast.example/part.m4s', 'segment https://broadcast.example/init.mp4']);
		expect(() => rewriteExternalHls(media.replace('part.m4s', 'file:///private/video.ts'), base, rewrite)).toThrow();
		expect(() => rewriteExternalHls(media.replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF'), base, rewrite)).toThrow();
	});

	it.each([
		['media key', '\t#EXT-X-KEY :METHOD=AES-128,URI="https://media.example/key"', '#EXT-X-TARGETDURATION:4\n#EXTINF:4,\npart.ts\n'],
		['clear key with extra attributes', '#EXT-X-KEY:METHOD=NONE,UNKNOWN=YES', '#EXT-X-TARGETDURATION:4\n#EXTINF:4,\npart.ts\n'],
		['clear key with a URI', '#EXT-X-KEY:METHOD=NONE,URI="unused"', '#EXT-X-TARGETDURATION:4\n#EXTINF:4,\npart.ts\n'],
		['session key', '#EXT-X-SESSION-KEY:METHOD=NONE', '#EXT-X-STREAM-INF:BANDWIDTH=12000\nstream.m3u8\n'],
		['steering manifest', '  #EXT-X-CONTENT-STEERING:SERVER-URI="https://media.example/steering"', '#EXT-X-STREAM-INF:BANDWIDTH=12000\nstream.m3u8\n'],
	] as const)('rejects unsupported %s tags after normalizing whitespace', (_kind, tag, playlist) => {
		const rewrite = vi.fn(() => 'http://127.0.0.1/local/resource');
		expect(() => rewriteExternalHls(`#EXTM3U\n${tag}\n${playlist}`, new URL('https://media.example/live.m3u8'), rewrite)).toThrow();
		expect(rewrite).not.toHaveBeenCalled();
	});

	it('rejects oversized media playlists before issuing any references', () => {
		const text = livePlaylist(MAX_HLS_PLAYLIST_REFERENCES + 1, index => `part-${index}.ts`);
		const rewrite = vi.fn(() => 'http://127.0.0.1/local/resource');
		expect(() => rewriteExternalHls(text, new URL('https://media.example/live.m3u8'), rewrite)).toThrow();
		expect(rewrite).not.toHaveBeenCalled();
	});

	it('rejects multivariant playlists above the variant limit before issuing any references', () => {
		const variants = Array.from({ length: MAX_HLS_VARIANTS + 1 }, (_, index) => `#EXT-X-STREAM-INF:BANDWIDTH=100000\nvariant-${index}.m3u8\n`);
		const text = '#EXTM3U\n' + variants.join('');
		const rewrite = vi.fn(() => 'http://127.0.0.1/local/resource');
		expect(() => rewriteExternalHls(text, new URL('https://media.example/live.m3u8'), rewrite)).toThrow();
		expect(rewrite).not.toHaveBeenCalled();
	});
});

it.each([
	['rtsp://fixture:password@camera.example/feed?enableSrtp', 554],
	['rtsps://fixture:password@camera.example/feed?enableSrtp', 322],
	['rtsps://fixture:password@camera.example:7441/feed?enableSrtp', 7441],
] as const)('checks the reachable peer on the correct port for %s', async (source, expectedPort) => {
	const service = new ExternalMediaService({} as Repository, 'rtsp-fixture', '');
	const signal = new AbortController().signal;
	const addresses = vi.spyOn(externalUrls, 'externalMediaAddresses').mockResolvedValue([
		{ address: '2001:db8::1', family: 6 }, { address: '192.168.40.2', family: 4 },
	]);
	const socket = Object.assign(new EventEmitter(), { remoteAddress: '192.168.40.2', destroy: vi.fn() });
	const connect = vi.mocked(net.createConnection).mockImplementation(() => {
		queueMicrotask(() => socket.emit('connect'));
		return socket as unknown as net.Socket;
	});
	try {
		const url = externalMediaUrl(source, 'rtsp-live');
		await expect(service.rtspSource(url, signal)).resolves.toBe(source.replace('camera.example', '192.168.40.2'));
		expect(addresses).toHaveBeenCalledWith(url, true, signal);
		expect(connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'camera.example', port: expectedPort, signal }));
		expect(socket.destroy).toHaveBeenCalledOnce();
	}
	finally {
		connect.mockRestore();
		addresses.mockRestore();
	}
});

it('reserves shared probe capacity before looking up RTSP and HTTP file sources and releases it after failure', async () => {
	let failLookup!: (reason: Error) => void;
	const lookup = new Promise<string | null>((_resolve, reject) => {
		failLookup = reject;
	});
	const externalMediaSource = vi.fn(() => lookup);
	const service = new ExternalMediaService({ externalMediaSource } as unknown as Repository, 'probe-test', '');
	const signal = new AbortController().signal;
	const pending = [service.healthy('camera', 'rtsp-live', signal), service.healthy('file', 'http-file', signal)];
	await expect(service.healthy('waiting', 'rtsp-live', signal)).resolves.toBe(false);
	await expect(service.duration(new URL('https://media.example/video'), signal)).rejects.toThrow('busy');
	expect(externalMediaSource.mock.calls).toHaveLength(2);

	failLookup(new Error('Source unavailable'));
	expect(await Promise.all(pending)).toEqual([false, false]);
	await service.healthy('waiting', 'rtsp-live', signal);
	expect(externalMediaSource).toHaveBeenLastCalledWith('waiting', 'rtsp-live');
});

it('publishes native subtitle and packed-audio suffixes and retains their upstream addresses', async () => {
	const service = new ExternalMediaService({} as Repository, 'subtitle-fixture', '');
	service.origin = 'http://127.0.0.1';
	const url = new URL('https://media.example/subtitles.m3u8');
	const names = ['part.vtt', 'part.WEBVTT?version=1', 'part.mp3', 'part.ac3', 'part.eac3', 'part.ec3'];
	const suffixes = ['.vtt', '.vtt', '.mp3', '.ac3', '.eac3', '.ec3'];
	const manifest = livePlaylist(names.length, index => names[index]!);
	const upstream = vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async () => ({
		url, privateOrigin: null, response: Object.assign(Readable.from([Buffer.from(manifest)]), { statusCode: 200 }) as IncomingMessage,
	}));
	try {
		const output = await service.playlist(url, null, { scope: 'captions', expires: Date.now() + HLS_RESOURCE_TTL_MS }, new AbortController().signal);
		const entries = output.split('\n').filter(line => line.startsWith(service.origin));
		expect(entries).toHaveLength(names.length);
		for (const [index, entry] of entries.entries()) {
			const name = new URL(entry).pathname.split('/').at(-1)!;
			const suffix = suffixes[index]!;
			expect(name.endsWith(suffix)).toBe(true);
			expect(service.resource(name.slice(0, -suffix.length))?.url.href).toBe(new URL(names[index]!, url).href);
		}
	}
	finally {
		upstream.mockRestore();
	}
});

it('rejects saturated HLS batches without evicting live resources from any feed', async () => {
	const service = new ExternalMediaService({} as Repository, 'scope-fixture', '');
	service.origin = 'http://127.0.0.1';
	const url = new URL('https://media.example/live.m3u8');
	const signal = new AbortController().signal;
	let now = Date.now();
	let nextSegment = 0;
	const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
	const upstream = vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async () => {
		const text = livePlaylist(MAX_HLS_PLAYLIST_REFERENCES, () => `part-${nextSegment++}.ts`);
		const response = Object.assign(Readable.from([Buffer.from(text)]), { statusCode: 200 }) as IncomingMessage;
		return { url, response, privateOrigin: null };
	});
	const expires = now + HLS_RESOURCE_TTL_MS * 2;
	const load = (scope: string) => service.playlist(url, url.origin, { scope, expires }, signal);
	const references = (playlist: string) => playlist.split('\n').filter(line => /^http:\/\//u.test(line))
		.map(line => new URL(line).pathname.split('/').at(-1)!.split('.')[0]!);
	try {
		const live: string[] = [];
		for (let feed = 0; feed < MAX_HLS_RESOURCES / MAX_HLS_FEED_RESOURCES; feed += 1) {
			for (let batch = 0; batch < MAX_HLS_FEED_RESOURCES / MAX_HLS_PLAYLIST_REFERENCES; batch += 1) {
				live.push(...references(await load(String(feed))));
			}
			await expect(load(String(feed))).rejects.toThrow('Source feed has too many outstanding HLS references');
		}
		await expect(load('new feed')).rejects.toThrow('External HLS reference capacity has been reached');
		expect(live).toHaveLength(MAX_HLS_RESOURCES);
		expect(live.every(id => service.resource(id)?.kind === 'segment')).toBe(true);

		now += HLS_RESOURCE_TTL_MS;
		const fresh = references(await load('new feed'));
		expect(fresh).toHaveLength(MAX_HLS_PLAYLIST_REFERENCES);
		expect(fresh.every(id => service.resource(id)?.kind === 'segment')).toBe(true);
		expect(service.resource(live[0]!)).toBeNull();
	}
	finally {
		clock.mockRestore();
		upstream.mockRestore();
	}
});

it.each(['missing', 'failed lookup', 'available RTSP', 'available RTSPS'])('keeps the signed RTSP item bounds when the source is %s', async availability => {
	const program = '11111111-1111-4111-8111-111111111111';
	const id = 'external:22222222-2222-4222-8222-222222222222:2026-01-15';
	const available = availability.startsWith('available');
	const sourceUrl = availability === 'available RTSPS' ? 'rtsps://192.168.40.2:7441/feed?enableSrtp' : 'rtsp://192.168.40.2/feed';
	const source = vi.fn(() => availability === 'missing' ? undefined : { url: sourceUrl, cached: null });
	const repo = { rtspProbeHints: { source } };
	const service = new ExternalMediaService(repo as unknown as Repository, 'rtsp-fixture', '');
	service.origin = 'http://127.0.0.1';
	const resolve = vi.spyOn(service, 'rtspSource');
	if (availability === 'failed lookup') {
		resolve.mockRejectedValueOnce(new Error('Source could not be resolved'));
	}
	const app = Fastify();
	await app.register(sensible);
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(responseSerializerCompiler);
	app.setErrorHandler((error, request, reply) => {
		const mapped = publicError(error, request.id);
		reply.status(mapped.statusCode).send(mapped.body);
	});
	registerExternalMediaWorkerRoutes(app, service);

	const now = Date.now();
	const start = new Date(now).toISOString();
	const finish = new Date(now + 6_000).toISOString();
	const url = externalMediaWorkerUrl(service.origin, service.secret, program, 'rtsp-live', id, now + 60_000);
	try {
		const headers = { 'x-etv-dynamic-id': id, 'x-etv-now': start, 'x-etv-until': finish };
		const callback = await app.inject({ url, headers });
		expect(callback.statusCode, callback.body).toBe(200);
		expect(callback.json()).toMatchObject({ id, start, finish, source: {
			source_type: available ? 'rtsp' : 'http',
			uri: available ? sourceUrl : url,
		} });
		expect((await app.inject(url)).statusCode).toBe(403);
		expect(source).toHaveBeenCalledOnce();
		expect(resolve).toHaveBeenCalledTimes(availability === 'missing' ? 0 : 1);
	}
	finally {
		await app.close();
	}
});

it('credits a validated HTTP file header during watched read-ahead but ignores idle and probe reads', async () => {
	const programId = '11111111-1111-4111-8111-111111111111';
	const segmentId = '22222222-2222-4222-8222-222222222222';
	const source = 'https://media.example/next.mp4';
	const repository = {
		externalMediaSource: async () => source,
		externalResolvers: { healthSources: () => [{ programId, name: 'Next', enabled: null, hook: null }] },
	} as unknown as Repository;
	const service = new ExternalMediaService(repository, 'read-ahead', '');
	const start = Date.now() + 30_000;
	const finish = start + 60_000;
	const clients = new PlaybackClientTracker();
	const sessions = new Map([['channel', { clients, state: 'ready' } as ActiveSession]]);
	const playout = {
		externalAiring: (_channel: string, id?: string) => id === segmentId ? { programId, start, finish } : undefined,
	} as unknown as PlayoutSynchronizer;
	new ExternalPlaybackDemand(service, playout, sessions);
	vi.spyOn(service, 'media').mockImplementation(async () => {
		const bytes = Buffer.alloc(196);
		bytes.write('ftyp', 4);
		return Object.assign(Readable.from([bytes]), { headers: {}, statusCode: 200 }) as IncomingMessage;
	});
	const app = Fastify();
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(responseSerializerCompiler);
	registerExternalMediaWorkerRoutes(app, service);
	const read = async (item: string) => {
		const revision = externalFileRevision(service.secret, source);
		const url = externalMediaWorkerUrl('http://127.0.0.1', service.secret, programId, 'http-file', item, finish, revision);
		expect((await app.inject(url)).statusCode).toBe(200);
	};
	try {
		const item = `external:${segmentId}:2026-01-15`;
		await read(item);
		expect(service.health.list()[0]?.state).toBe('unknown');
		clients.observe({ address: '127.0.0.1', userAgent: null });
		await read('health');
		expect(service.health.list()[0]?.state).toBe('unknown');
		await read(item);
		expect(service.health.list()[0]?.state).toBe('available');
	}
	finally {
		await app.close();
	}
});

it('rejects a range from an older published file after its URL changes', async () => {
	const programId = '11111111-1111-4111-8111-111111111111';
	const original = 'https://media.example/original.mp4';
	const replacement = 'https://media.example/replacement.mp4';
	let source = original;
	const repo = {
		externalMediaSource: async () => source,
		externalFileSources: async () => new Map([[programId, source]]),
	};
	const service = new ExternalMediaService(repo as unknown as Repository, 'file-fixture', '');
	service.origin = 'http://127.0.0.1';
	const upstream = vi.spyOn(service, 'media').mockImplementation(async (url, _origin, _signal, range) => {
		const bytes = Buffer.alloc(196);
		bytes.write('ftyp', 4);
		bytes.write(url.pathname, 16);
		return Object.assign(Readable.from([range ? bytes.subarray(16) : bytes]), {
			headers: {}, statusCode: range ? 206 : 200,
		}) as IncomingMessage;
	});
	const app = Fastify();
	await app.register(sensible);
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(responseSerializerCompiler);
	app.setErrorHandler((error, request, reply) => {
		const mapped = publicError(error, request.id);
		reply.status(mapped.statusCode).send(mapped.body);
	});
	registerExternalMediaWorkerRoutes(app, service);

	const start = Temporal.Now.instant();
	const finish = start.add({ minutes: 1 });
	const segment = { id: programId, programId, externalSourceType: 'http-file', sourceStartSeconds: 0,
		start: start.toString(), finish: finish.toString() } as TimelineSegment;
	const guide = { channels: [{ preview: { segments: [segment] } }] } as ScheduleGuide;
	const published = async () => {
		const options = await prepareExternalFileRevisions(repo, guide, service);
		const [item] = playoutItems(segment, start, finish, '2026-01-15', undefined, undefined, undefined, options);
		if (item?.type !== 'http') {
			throw new Error('Expected a signed HTTP item');
		}
		return item.uri;
	};
	try {
		const first = await published();
		expect((await app.inject(first)).statusCode).toBe(200);
		const headers = { range: 'bytes=16-' };
		expect((await app.inject({ url: first, headers })).body).toContain('/original.mp4');

		source = replacement;
		expect((await app.inject({ url: first, headers })).statusCode).toBe(409);
		expect(upstream).toHaveBeenCalledTimes(2);
		const second = await published();
		expect(second).not.toBe(first);
		expect(second).not.toContain('media.example');
		expect((await app.inject({ url: second, headers })).body).toContain('/replacement.mp4');
	}
	finally {
		await app.close();
	}
});

it('refreshes a live rendition without rereading its master and expires it with the signed airing', async () => {
	const source = 'https://broadcast.example/master.m3u8';
	const repository = { externalResolvers: {
		hlsSource: () => ({ url: source, resolverId: null, resolver: null }),
	} } as unknown as Repository;
	const service = new ExternalMediaService(repository, 'fixture-signing-key', '');
	service.origin = 'http://127.0.0.1';
	const app = Fastify();
	await app.register(sensible);
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(responseSerializerCompiler);
	app.setErrorHandler((error, request, reply) => {
		const mapped = publicError(error, request.id);
		reply.status(mapped.statusCode).send(mapped.body);
	});
	registerExternalMediaWorkerRoutes(app, service);

	const upstream = vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => {
		const body = url.pathname === '/master.m3u8'
			? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nvideo.m3u8\n'
			: '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\npart.ts\n';
		const response = Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 200 }) as IncomingMessage;
		return { url, response, privateOrigin: null };
	});
	let now = Date.now();
	const minutes = (count: number) => count * 60_000;
	const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
	const end = now + minutes(5);
	const programId = '11111111-1111-4111-8111-111111111111';
	const masterUrl = externalMediaWorkerUrl(service.origin, service.secret, programId, 'hls-live', 'airing', end);
	const mediaLine = (body: string) => body.split('\n').find(line => /^http:\/\//u.test(line))!;
	try {
		const master = await app.inject(masterUrl);
		expect(master.statusCode, master.body).toBe(200);
		const rendition = mediaLine(master.body);
		let segment = '';
		for (let minute = 1; minute < 5; minute += 1) {
			now += minutes(1);
			const response = await app.inject(rendition);
			expect(response.statusCode, response.body).toBe(200);
			segment = mediaLine(response.body);
		}
		expect(upstream.mock.calls.filter(([url]) => url.href === source)).toHaveLength(1);
		now = end + 1;
		expect((await app.inject(rendition)).statusCode).toBe(404);
		expect((await app.inject(segment)).statusCode).toBe(404);
	}
	finally {
		clock.mockRestore();
		upstream.mockRestore();
		await app.close();
	}
});

it.each(['WEBVTT\n', '\uFEFFWEBVTT\r\n\r\n', 'WEBVTT captions\n\n00:00.000 --> 00:02.000\nCaption\n'])('streams WebVTT bytes for %j', async text => {
	const bytes = Buffer.from(text);
	const read = (segment: boolean) => {
		const response = Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]) as IncomingMessage;
		return buffer(externalHttp.externalMediaBytes(response, true, segment));
	};
	await expect(read(true)).resolves.toEqual(bytes);
	await expect(read(false)).rejects.toThrow();
});

it('rejects a caption segment without a WebVTT signature delimiter', async () => {
	const response = Readable.from([Buffer.from('WEBVTTinvalid')]) as IncomingMessage;
	await expect(buffer(externalHttp.externalMediaBytes(response, true, true))).rejects.toThrow();
});

it.each([
	['AAC', [0xff, 0xf1, 0x4c, 0x80, 0x01, 0x7f, 0xfc]],
	['MP3', [0xff, 0xfb, 0x90, 0x00]],
	['AC-3', [0x0b, 0x77, 0x00, 0x00, 0x00, 0x40]],
	['E-AC-3', [0x0b, 0x77, 0x00, 0xbf, 0x34, 0x80]],
] as const)('streams packed HLS %s after a split ID3 timestamp tag', async (_format, frame) => {
	// An ID3v2.4 tag with a 256-byte synchsafe size followed by the first audio frame.
	const tag = Buffer.alloc(266);
	tag.write('ID3');
	tag[3] = 4;
	tag[8] = 2;
	const audio = Buffer.from(frame);
	const packed = Buffer.concat([tag, audio]);
	const read = async (chunks: Buffer[], segment = true) => {
		const result: Buffer[] = [];
		for await (const chunk of externalHttp.externalMediaBytes(Readable.from(chunks) as IncomingMessage, true, segment)) {
			result.push(chunk);
		}
		return Buffer.concat(result);
	};
	await expect(read([packed.subarray(0, 190), packed.subarray(190, 267), packed.subarray(267)])).resolves.toEqual(packed);
	await expect(read([packed], false)).rejects.toThrow();
	await expect(read([tag])).rejects.toThrow();
	await expect(read([tag, Buffer.from('not a media frame')])).rejects.toThrow();
	await expect(read([tag, Buffer.from([0x0b, 0x77, 0, 0, 0, 0xf8])])).rejects.toThrow();
	await expect(read([tag, Buffer.from([0xff, 0xfb, 0xff])])).rejects.toThrow();
	const oversized = Buffer.from(tag);
	oversized[6] = 1;
	await expect(read([oversized, audio])).rejects.toThrow();
});

it('rebinds issued HLS resources across authorization refreshes and preserves them across presentation edits', async () => {
	const origin = 'https://signed.example.com';
	const programId = '11111111-1111-4111-8111-111111111111';
	const resolverId = '22222222-2222-4222-8222-222222222222';
	let resolver = {
		name: 'Signed HLS fixture', enabled: true, publicOrigins: [origin], lanOrigins: [],
		script: 'async function resolve(inputUrl) { return JSON.parse((await http.get(inputUrl)).text); }',
	};
	let inputUrl = `${origin}/resolve`;
	const repo = { externalResolvers: {
		hlsSource: () => ({ url: inputUrl, resolver, resolverId }),
		get: () => resolver,
	} } as unknown as Repository;
	const service = new ExternalMediaService(repo, 'fixture-key', '');
	service.origin = 'http://127.0.0.1';
	const feed = { scope: 'fixture', expires: Date.now() + 60_000 };
	const signal = new AbortController().signal;
	let token = 1;
	let resolutions = 0;
	const upstream = vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => {
		let body: string;
		if (url.pathname === '/resolve') {
			resolutions += 1;
			body = JSON.stringify({ url: `${origin}/${token}/master.m3u8`, expiresAt: Date.now() + 60_000 });
		}
		else {
			if (!url.pathname.startsWith(`/${token}/`)) {
				throw new externalHttp.ExternalMediaAuthorizationError('expired');
			}
			if (url.pathname.endsWith('/master.m3u8')) {
				body = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nvideo.m3u8\n';
			}
			else if (url.pathname.endsWith('/video.m3u8')) {
				body = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:41\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\npart.ts\n';
			}
			else {
				body = 'same segment bytes';
			}
		}
		const response = Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 200 }) as IncomingMessage;
		return { url, response, privateOrigin: null };
	});
	const line = (text: string) => text.split('\n').find(value => value.startsWith('http://'))!;
	const resourceId = (uri: string) => new URL(uri).pathname.split('/').pop()!.split('.')[0]!;
	try {
		const master = (await service.hlsPlaylist(programId, feed, signal))!;
		const renditionUri = line(master);
		const rendition = service.resource(resourceId(renditionUri))!;
		const media = await service.resourcePlaylist(rendition, signal);
		const segment = service.resource(resourceId(line(media)))!;

		token += 1;
		const [nextMedia, retried] = await Promise.all([
			service.resourcePlaylist(rendition, signal),
			service.media(segment.url, segment.allowedOrigin, signal, undefined, segment),
		]);
		expect((await buffer(retried)).toString()).toBe('same segment bytes');
		expect(line(nextMedia)).not.toBe(line(media));
		expect(line((await service.hlsPlaylist(programId, feed, signal))!)).toBe(renditionUri);
		expect(resolutions).toBe(2);

		service.reconcileResolverProgram(programId);
		resolver = { ...resolver, name: 'Renamed fixture' };
		service.reconcileResolver(resolverId);
		expect(line(await service.resourcePlaylist(rendition, signal))).toBe(line(nextMedia));
		expect(resolutions).toBe(2);

		inputUrl = `${origin}/resolve?updated=true`;
		service.reconcileResolverProgram(programId);
		await expect(service.resourcePlaylist(rendition, signal)).rejects.toMatchObject({ name: 'AbortError' });
		expect(line((await service.hlsPlaylist(programId, feed, signal))!)).toBe(renditionUri);
		resolver = { ...resolver, enabled: false };
		service.reconcileResolver(resolverId);
		await expect(service.hlsPlaylist(programId, feed, signal)).rejects.toThrow(/disabled/u);
	}
	finally {
		service.closeResolvers();
		upstream.mockRestore();
	}
}, 15_000);
