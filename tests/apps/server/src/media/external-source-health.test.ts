import path from 'node:path';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createDatabase } from '@server/db/index.js';
import { Repository } from '@server/repository/index.js';
import { DatabaseWriteQueueFullError } from '@server/repository/writer.js';
import { SOURCE_HEALTH_RETENTION_MS } from '@server/media/external-source-health.js';
import { ACTIVE_CLIENT_WINDOW_MS } from '@server/playback/session-observability.js';
import { ExternalMediaService } from '@server/media/external-media-service.js';
import { AVAILABILITY_TIMEOUT_MS, ExternalResolverRuntime } from '@server/media/external-resolver-runtime.js';
import * as http from '@server/media/external-media-http.js';

const origin = 'https://camera.example.com';
const signal = new AbortController().signal;
const feed = { scope: 'sample', expires: Date.now() + 600_000, segmentId: 'first' };

async function fixture() {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	const repo = new Repository(database.db);
	const resolver = await repo.externalResolvers.save({
		name: 'Camera', enabled: true, lanOrigins: [], publicOrigins: [origin],
		script: 'function checkAvailability() { return false; } function resolve(url) { return { url }; }',
	});
	const program = await repo.createProgram({
		name: 'View', config: { type: 'external-media', sourceType: 'hls-live', resolverId: resolver.id },
	}, origin + '/master.m3u8');
	const media = new ExternalMediaService(repo, 'fixture', '');
	media.watched = () => true;
	return { database, repo, id: program.id, media };
}

it('decides tunes while the writer is blocked and persists only the latest pending outage', async () => {
	const { database, repo, id, media } = await fixture();
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
	const hook = vi.spyOn(ExternalResolverRuntime.prototype, 'availability').mockResolvedValue(false);
	const save = repo.externalResolvers.setOutage.bind(repo.externalResolvers);
	let release!: () => void;
	const blocked = new Promise<void>(resolve => {
		release = resolve;
	});
	const writes = vi.spyOn(repo.externalResolvers, 'setOutage').mockImplementationOnce(async (...args) => {
		await blocked;
		await save(...args);
	});
	try {
		await expect(media.tune(id, true)).resolves.toBe(false);
		expect(repo.externalResolvers.hlsSource(id)?.outageSince).toBeNull();
		now.mockReturnValue(Date.now() + 3_000);
		hook.mockResolvedValueOnce(true);
		await expect(media.tune(id)).resolves.toBe(true);
		now.mockReturnValue(Date.now() + 3_000);
		await expect(media.tune(id)).resolves.toBe(false);
		expect(writes).toHaveBeenCalledOnce();

		release();
		await vi.waitFor(() => expect(repo.externalResolvers.hlsSource(id)?.outageSince).toBe(Date.now()));
		expect(writes).toHaveBeenCalledTimes(2);
	}
	finally {
		release();
		media.closeResolvers();
		database.close();
		vi.restoreAllMocks();
	}
});

it('retries rejected outage and recovery writes without new provider checks', async () => {
	const { database, repo, id, media } = await fixture();
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
	const hook = vi.spyOn(ExternalResolverRuntime.prototype, 'availability').mockResolvedValueOnce(false).mockResolvedValue(true);
	const writes = vi.spyOn(repo.externalResolvers, 'setOutage').mockRejectedValueOnce(new DatabaseWriteQueueFullError());
	try {
		const since = Date.now();
		await expect(media.tune(id, true)).resolves.toBe(false);
		await vi.waitFor(() => expect(repo.externalResolvers.hlsSource(id)?.outageSince).toBe(since), { timeout: 3_000 });
		now.mockReturnValue(since + 3_000);
		writes.mockRejectedValueOnce(new DatabaseWriteQueueFullError());
		await expect(media.tune(id)).resolves.toBe(true);
		await vi.waitFor(() => expect(repo.externalResolvers.hlsSource(id)?.outageSince).toBeNull(), { timeout: 3_000 });
		expect(writes.mock.calls.map(([, , outage]) => outage)).toEqual([since, since, null, null]);
		expect(hook).toHaveBeenCalledTimes(2);
	}
	finally {
		media.closeResolvers();
		database.close();
		vi.restoreAllMocks();
	}
});

it('holds provider outages through restarts and inconclusive checks without opening media', async () => {
	const { database, repo, id, media } = await fixture();
	const resolver = vi.spyOn(ExternalResolverRuntime.prototype, 'run');
	const restarted = new ExternalMediaService(repo, 'fixture', '');
	restarted.watched = () => true;
	try {
		const hook = vi.spyOn(ExternalResolverRuntime.prototype, 'availability');
		expect(media.health.list()[0]).toMatchObject({ state: 'unknown', checkedAt: null });
		expect(hook).not.toHaveBeenCalled();
		media.health.viewed(id, Date.now() + ACTIVE_CLIENT_WINDOW_MS);
		const reads = [1, 2].map(() => media.hlsPlaylist(id, feed, signal));
		await Promise.all(reads.map(read => expect(read).rejects.toThrow()));
		expect(hook).toHaveBeenCalledTimes(1);
		const since = media.health.list()[0]!.outageSince;
		expect(since).toEqual(expect.any(Number));
		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ACTIVE_CLIENT_WINDOW_MS + SOURCE_HEALTH_RETENTION_MS);
		const hidden = { state: 'unknown', checkedAt: null, lastAvailableAt: null, outageSince: null, reason: null };
		expect(media.health.list()[0]).toMatchObject(hidden);
		expect(repo.externalResolvers.hlsSource(id)?.outageSince).toBe(since);
		expect(hook).toHaveBeenCalledTimes(1);

		media.health.viewed(id, Date.now() + ACTIVE_CLIENT_WINDOW_MS);
		expect(media.health.list()[0]).toMatchObject(hidden);
		hook.mockResolvedValueOnce(null);
		await expect(media.tune(id)).resolves.toBe(false);
		expect(media.health.list()[0]).toMatchObject({ state: 'unavailable', outageSince: since });
		media.closeResolvers();

		expect(restarted.health.list()[0]).toMatchObject(hidden);
		restarted.health.viewed(id, Date.now() + ACTIVE_CLIENT_WINDOW_MS);
		expect(restarted.health.list()[0]).toMatchObject(hidden);
		hook.mockRejectedValueOnce(new Error('timeout'));
		await expect(restarted.hlsPlaylist(id, feed, signal)).rejects.toThrow();
		restarted.health.playback(id, true);
		expect(restarted.health.list()[0]).toMatchObject({ state: 'unavailable', outageSince: since });
		expect(resolver).not.toHaveBeenCalled();

		now.mockReturnValue(Date.now() + 3_000);
		hook.mockResolvedValueOnce(true);
		await restarted.tune(id);
		expect(repo.externalResolvers.hlsSource(id)?.outageSince).toBeNull();
		expect(restarted.health.list()[0]?.state).toBe('unavailable');
		restarted.health.playback(id, true);
		expect(restarted.health.list()[0]).toMatchObject({ state: 'available', outageSince: null });
	}
	finally {
		media.closeResolvers();
		restarted.closeResolvers();
		database.close();
		vi.restoreAllMocks();
	}
});

it('checks once on entry and shared active refresh, then blocks cached child playlists and segments', async () => {
	const { database, id, media } = await fixture();
	const hook = vi.spyOn(ExternalResolverRuntime.prototype, 'availability').mockResolvedValue(null);
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
	const run = vi.spyOn(ExternalResolverRuntime.prototype, 'run').mockResolvedValue({ url: new URL(origin + '/master.m3u8'), expiresAt: null });
	const read = vi.spyOn(http, 'openExternalMedia').mockImplementation(async url => {
		const text = url.pathname === '/master.m3u8'
			? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nvideo.m3u8\n'
			: '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\npart.ts\n';
		const response = Object.assign(Readable.from([Buffer.from(text)]), { statusCode: 200 }) as IncomingMessage;
		return { url, response, privateOrigin: null };
	});
	const resource = (text: string) => media.resource(text.trim().split('/').pop()!.split('.')[0]!)!;
	try {
		media.watched = () => false;
		await media.hlsPlaylist(id, { ...feed, segmentId: undefined }, signal);
		expect(hook).not.toHaveBeenCalled();
		media.watched = () => true;
		media.health.viewed(id, Date.now() + ACTIVE_CLIENT_WINDOW_MS);
		const child = resource((await media.hlsPlaylist(id, feed, signal))!);
		const segment = resource(await media.resourcePlaylist(child, signal));
		expect(hook).toHaveBeenCalledTimes(1);
		expect(media.health.list()[0]?.state).toBe('degraded');

		now.mockReturnValue(Date.now() + 2_000);
		await media.hlsPlaylist(id, { ...feed, segmentId: 'next' }, signal);
		expect(hook).toHaveBeenCalledTimes(2);
		now.mockReturnValue(Date.now() + 65_000);
		hook.mockResolvedValue(false);
		await Promise.allSettled([media.resourcePlaylist(child, signal), media.resourcePlaylist(child, signal)]);
		expect(hook).toHaveBeenCalledTimes(3);
		expect(run).toHaveBeenCalledTimes(1);
		expect(media.health.list()[0]?.state).toBe('unavailable');
		read.mockClear();
		await expect(media.resourcePlaylist(child, signal)).rejects.toThrow();
		await expect(media.media(segment.url, segment.allowedOrigin, signal, undefined, segment)).rejects.toThrow();
		expect(read).not.toHaveBeenCalled();
	}
	finally {
		media.closeResolvers();
		database.close();
		vi.restoreAllMocks();
	}
});

it('discards an in-flight provider result after the source changes', async () => {
	const { database, id, media, repo } = await fixture();
	let finish!: (available: boolean) => void;
	const pending = new Promise<boolean>(resolve => {
		finish = resolve;
	});
	vi.spyOn(ExternalResolverRuntime.prototype, 'availability').mockReturnValue(pending);
	try {
		const read = media.hlsPlaylist(id, feed, signal);
		await repo.updateProgram(id, {}, origin + '/new.m3u8');
		media.reconcileResolverProgram(id);
		finish(false);
		await expect(read).rejects.toThrow();
		expect(media.health.list()[0]).toMatchObject({ state: 'unknown', outageSince: null });
	}
	finally {
		media.closeResolvers();
		database.close();
		vi.restoreAllMocks();
	}
});

it('accepts a status response in the finishing grace but rejects a second request after the target', async () => {
	const runtime = new ExternalResolverRuntime();
	const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
	const request = vi.spyOn(http, 'openExternalMedia').mockImplementation(async url => {
		clock.mockReturnValue(AVAILABILITY_TIMEOUT_MS + 1);
		const response = Object.assign(Readable.from([Buffer.from('false')]), { statusCode: 200 }) as IncomingMessage;
		return { url, response, privateOrigin: null };
	});
	const check = (body: string) => runtime.availability({
		name: 'Camera', enabled: true, publicOrigins: [origin], lanOrigins: [],
		script: 'async function checkAvailability(url) { const reply = await http.get(url); ' + body + ' }',
	}, new URL(origin), signal);
	try {
		await expect(check('return JSON.parse(reply.text);')).resolves.toBe(false);
		clock.mockReturnValue(0);
		await expect(check('await http.get(url); return true;')).rejects.toThrow();
		expect(request).toHaveBeenCalledTimes(2);
	}
	finally {
		runtime.close();
		vi.restoreAllMocks();
	}
});

it('runs the published IPCamLive hook against offline, online and inconclusive responses', async () => {
	const guide = await readFile('apps/docs/src/playback/external-resolvers.md', 'utf8');
	const script = guide.split('```js')[1]!.split('```')[0]!;
	const runtime = new ExternalResolverRuntime();
	const resolver = { name: 'Camera', enabled: true, script, publicOrigins: ['https://*.ipcamlive.com'], lanOrigins: [] };
	const input = new URL('https://g1.ipcamlive.com/player/player.php?alias=topoffive&skin=white&autoplay=1&mute=1&disableautofullscreen=1&disablefullscreen=1&disablezoombutton=1&disablevideofit=1&disableframecapture=1&disableuserpause=1');
	let details: { alias: string; streamavailable: unknown } = { alias: 'topoffive', streamavailable: '0' };
	const status = vi.spyOn(http, 'openExternalMedia').mockImplementation(async url => {
		const response = Object.assign(Readable.from([Buffer.from(JSON.stringify({ details }))]), { statusCode: 200 }) as IncomingMessage;
		return { url, response, privateOrigin: null };
	});
	try {
		await expect(runtime.availability(resolver, input, signal)).resolves.toBe(false);
		details.streamavailable = 1;
		await expect(runtime.availability(resolver, input, signal)).resolves.toBe(true);
		details.streamavailable = null;
		await expect(runtime.availability(resolver, input, signal)).resolves.toBeNull();
		details = { alias: 'another', streamavailable: '0' };
		await expect(runtime.availability(resolver, input, signal)).resolves.toBeNull();
		expect(status.mock.calls.map(([url]) => url.href)).toEqual(Array(4).fill(
			'https://www.ipcamlive.com/ajax/getcamerastreamstate.php?cameraalias=topoffive',
		));
	}
	finally {
		runtime.close();
		vi.restoreAllMocks();
	}
}, 12_000);
