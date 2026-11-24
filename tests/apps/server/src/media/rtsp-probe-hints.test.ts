import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDatabase } from '@server/db/index.js';
import { parseRtspProbeHint } from '@server/media/rtsp-probe-hint.js';
import { RtspProbeHints } from '@server/media/rtsp-probe-hints.js';
import { Repository } from '@server/repository/index.js';

const migrations = path.resolve('drizzle');
const url = 'rtsp://camera.example/stream?token=fixture';
const config = { type: 'external-media', sourceType: 'rtsp-live' } as const;
const peer = 'rtsp://192.168.4.2/stream?token=fixture';
const sample = {
	format: { format_name: 'rtsp', filename: url },
	streams: [
		{ index: 0, codec_type: 'audio', codec_name: 'aac', channels: 1 },
		{ index: 1, codec_type: 'audio', codec_name: 'opus', channels: 2 },
		{ index: 2, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1024, height: 576, r_frame_rate: '30/1' },
	],
};

it('rejects incomplete stream topology and strips source details from eligible metadata', () => {
	expect(parseRtspProbeHint(sample)).toEqual({
		format_name: 'rtsp',
		video: [{ stream_index: 2, codec: 'h264', pix_fmt: 'yuv420p', width: 1024, height: 576, frame_rate: '30/1' }],
		audio: [{ stream_index: 0, codec: 'aac', channels: 1 }, { stream_index: 1, codec: 'opus', channels: 2 }],
		subtitle: [],
	});
	expect(parseRtspProbeHint({ ...sample, streams: sample.streams.map(value => ({ ...value, pix_fmt: undefined })) })).toBeUndefined();
	expect(parseRtspProbeHint({ ...sample, streams: [...sample.streams, sample.streams[0]] })).toBeUndefined();
});

it('reuses persisted hints after reopening only for the same peer before expiry', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-probe-hints-'));
	const filename = path.join(root, 'database.sqlite');
	let database = createDatabase(filename, migrations);
	let repo = new Repository(database.db);
	let resolved = peer;
	const probe = vi.fn(async () => sample);
	const resolvePeer = vi.fn(async () => resolved);
	const makeCache = () => new RtspProbeHints(repo.rtspProbeHints, 'stable-test-key', resolvePeer, async (signal, collect) => collect(signal, probe));
	let cache = makeCache();
	try {
		const program = await repo.createProgram({ name: 'Camera', config }, url);
		cache.idleProbes.canCollect = () => true;
		cache.sourceChanged(program.id);
		await vi.waitFor(() => expect(repo.rtspProbeHints.source(program.id, Date.now())?.cached?.hint).toEqual(parseRtspProbeHint(sample)));
		await cache.idleProbes.close();
		database.close();

		database = createDatabase(filename, migrations);
		repo = new Repository(database.db);
		cache = makeCache();
		resolvePeer.mockClear();
		expect(cache.graphicsGeometry(program.id)).toEqual({ width: 1024, height: 576, aspect: 16 / 9 });
		expect(resolvePeer).not.toHaveBeenCalled();
		const signal = new AbortController().signal;
		expect(await cache.resolve(program.id, signal)).toEqual({ uri: peer, hint: parseRtspProbeHint(sample) });

		resolved = 'rtsp://192.168.4.3/stream?token=fixture';
		expect((await cache.resolve(program.id, signal))?.hint).toBeUndefined();
		resolved = peer;
		const stored = repo.rtspProbeHints.source(program.id, Date.now())!.cached!;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(stored.expiresAt);
		try {
			expect((await cache.resolve(program.id, signal))?.hint).toBeUndefined();
			expect(cache.graphicsGeometry(program.id)).toMatchObject({ width: 1024, height: 576 });
		}
		finally {
			clock.mockRestore();
		}

		await repo.updateProgram(program.id, { name: 'Renamed' });
		expect(repo.rtspProbeHints.source(program.id, Date.now())?.cached).toEqual(stored);
		await repo.updateProgram(program.id, {}, 'rtsp://camera.example/replacement');
		await repo.rtspProbeHints.store(program.id, url, stored.fingerprint, stored.expiresAt, stored.hint);
		expect(cache.graphicsGeometry(program.id)).toBeUndefined();
		expect((await cache.resolve(program.id, signal))?.hint).toBeUndefined();
		await repo.rtspProbeHints.store(program.id, 'rtsp://camera.example/replacement', stored.fingerprint, stored.expiresAt, stored.hint);
		await repo.deleteProgram(program.id);
		expect(database.sqlite.prepare('SELECT count(*) AS count FROM rtsp_probe_hints').get()).toEqual({ count: 0 });
		expect(probe).toHaveBeenCalledOnce();
	}
	finally {
		await cache.idleProbes.close();
		database.close();
		await rm(root, { recursive: true, force: true });
	}
});

it('serves concurrent misses during playback and interrupts collection for a tune', async () => {
	const database = createDatabase(':memory:', migrations);
	const repo = new Repository(database.db);
	const probe = vi.fn((_uri: string, signal: AbortSignal) => new Promise<unknown>(resolve => {
		signal.addEventListener('abort', () => resolve(sample), { once: true });
	}));
	probe.mockImplementationOnce((_uri, signal) => new Promise(resolve => {
		signal.addEventListener('abort', () => resolve(sample), { once: true });
	})).mockResolvedValueOnce(sample);
	const cache = new RtspProbeHints(repo.rtspProbeHints, 'test-key', async () => peer, async (signal, collect) =>
		collect(signal, uri => probe(uri, signal)));
	let idle = false;
	cache.idleProbes.canCollect = () => idle;
	try {
		const program = await repo.createProgram({ name: 'Camera', config }, url);
		const signal = new AbortController().signal;
		expect(await Promise.all([cache.resolve(program.id, signal), cache.resolve(program.id, signal)]))
			.toEqual([{ uri: peer }, { uri: peer }]);
		expect(probe).not.toHaveBeenCalled();

		idle = true;
		cache.idleProbes.kick();
		await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
		idle = false;
		cache.idleProbes.yieldToTune();
		expect(probe.mock.calls[0]![1].aborted).toBe(true);
		expect((await cache.resolve(program.id, signal))?.hint).toBeUndefined();

		idle = true;
		cache.idleProbes.kick();
		await vi.waitFor(() => expect(repo.rtspProbeHints.source(program.id, Date.now())?.cached).toBeTruthy());
		expect(probe).toHaveBeenCalledTimes(2);
		await cache.discard(program.id);
		expect((await cache.resolve(program.id, signal))?.hint).toBeUndefined();
	}
	finally {
		await cache.idleProbes.close();
		database.close();
	}
});
