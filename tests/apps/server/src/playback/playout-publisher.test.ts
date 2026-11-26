import { ETV_PLAYOUT_VERSION, toEtvChannelConfig, toEtvPlayout } from '@ersatztv-source/index.js';
import { Temporal } from '@js-temporal/polyfill';
import { channelCreateSchema } from '@moirai/shared';
import { compactPlayoutTimestamp } from '@server/playback/playout-output.js';
import { PlayoutPublisher } from '@server/playback/playout-publisher.js';
import { PLAYOUT_READER_GRACE_MS, PLAYOUT_REFILL_MS } from '@server/playback/playout-window.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdtemp, mkdir, readFile, readlink, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';

const run = promisify(execFile);
const engine = process.env.MOIRAI_TEST_PLAYBACK_ENGINE;
const ffmpeg = process.env.MOIRAI_TEST_FFMPEG;

function filename(date: string): string {
	const day = Temporal.PlainDate.from(date);
	return `${compactPlayoutTimestamp(day.toZonedDateTime('UTC'))}_${compactPlayoutTimestamp(day.add({ days: 1 }).toZonedDateTime('UTC'))}.json`;
}

function document(id: string, start: string, finish: string, file = '/fixture.mp4'): string {
	return JSON.stringify(toEtvPlayout([{ type: 'local', id, path: file, start, finish, inPointMs: null, outPointMs: null, silentAudio: true }]));
}

it.skipIf(process.platform === 'win32')('reuses an owner-only playout file with execute permission and repairs one with group access', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-permissions-'));
	const current = path.join(root, 'current');
	const name = filename('2026-11-25');
	const file = path.join(current, name);
	const now = Date.parse('2026-11-25T12:00:00Z');
	const content = document('airing', '2026-11-25T12:00:00Z', '2026-11-25T14:00:00Z');
	const publisher = new PlayoutPublisher();
	const publish = () => publisher.publish(root, new Map([[name, content]]), now, now, () => true, activate => activate());
	try {
		await mkdir(current);
		await writeFile(file, content);
		await chmod(file, 0o700);
		const original = await lstat(file, { bigint: true });
		const receipt = (await publish())!;
		expect(await publisher.matches(root, receipt)).toBe(true);
		expect((await lstat(file, { bigint: true })).ino).toBe(original.ino);

		await chmod(file, 0o640);
		expect(await publisher.matches(root, receipt)).toBe(false);
		const repaired = (await publish())!;
		expect(await publisher.matches(root, repaired)).toBe(true);
		expect((await lstat(file)).mode & 0o077).toBe(0);
	}
	finally {
		await rm(root, { force: true, recursive: true });
	}
});

it.skipIf(process.platform === 'win32')('keeps unchanged and distant files in place and discards failed or invalidated near-term staging', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-generations-'));
	const publisher = new PlayoutPublisher();
	const today = filename('2026-11-25');
	const tomorrow = filename('2026-11-26');
	const near = document('near', '2026-11-25T23:00:00Z', '2026-11-26T00:00:00Z');
	const far = document('far', '2026-11-26T00:00:00Z', '2026-11-26T01:00:00Z');
	const now = Date.parse('2026-11-26T00:00:00Z') - PLAYOUT_REFILL_MS - 1_000;
	const current = path.join(root, 'current');
	const publish = (first = near, second = far, valid = () => true, before = async () => {}) =>
		publisher.publish(root, new Map([[today, first], [tomorrow, second]]), now - PLAYOUT_READER_GRACE_MS, now, valid, async activate => {
			await before();
			return activate();
		});
	try {
		const first = (await publish())!;
		const target = await readlink(current);
		const repeated = await publish();
		expect(repeated?.files).toEqual(first.files);

		const changedFar = far.replace('"far"', '"later"');
		await publish(near, changedFar);
		expect(await readlink(current)).toBe(target);
		expect(await readFile(path.join(current, tomorrow), 'utf8')).toBe(changedFar);
		const changedNear = near.replace('"near"', '"changed"');
		await expect(publish(changedNear, changedFar, () => true, async () => {
			const staged = (await readdir(root, { withFileTypes: true })).find(entry => entry.isDirectory() && entry.name !== target);
			expect(staged).toBeDefined();
			expect(await readFile(path.join(root, staged!.name, today), 'utf8')).toBe(changedNear);
			expect(await readFile(path.join(root, staged!.name, tomorrow), 'utf8')).toBe(changedFar);
			expect(await readFile(path.join(current, today), 'utf8')).toBe(near);
			throw new Error('staged cutover failed');
		})).rejects.toThrow('staged cutover failed');
		let valid = true;
		await expect(publish(changedNear, changedFar, () => valid, async () => {
			valid = false;
		})).resolves.toBeUndefined();
		expect(await readdir(root)).toHaveLength(2);
		expect(await readFile(path.join(current, today), 'utf8')).toBe(near);

		const updated = (await publish(changedNear, changedFar))!;
		expect(updated.directory).not.toBe(first.directory);
		expect(await readFile(path.join(current, today), 'utf8')).toBe(changedNear);
		expect(await readFile(path.join(first.directory, today), 'utf8')).toBe(near);
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});

it.skipIf(process.platform === 'win32')('republishes over a damaged current link without opening its foreign target', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-playout-bad-link-'));
	const owner = path.join(root, 'playout');
	const foreign = path.join(root, 'foreign');
	const current = path.join(owner, 'current');
	const activeFile = filename('2026-11-25');
	const now = Date.parse('2026-11-25T12:00:00Z');
	const content = document('valid', '2026-11-25T12:00:00Z', '2026-11-25T14:00:00Z');
	try {
		await mkdir(owner);
		await mkdir(foreign);
		await writeFile(path.join(foreign, activeFile), 'external contents');
		await symlink(foreign, current, 'dir');

		const publisher = new PlayoutPublisher();
		const files = new Map([[activeFile, content]]);
		const receipt = await publisher.publish(owner, files, now - PLAYOUT_READER_GRACE_MS, now, () => true, activate => activate());
		expect(receipt).toBeDefined();
		expect(await readFile(path.join(current, activeFile), 'utf8')).toBe(content);
		expect(await readFile(path.join(foreign, activeFile), 'utf8')).toBe('external contents');
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});

it.skipIf(!ffmpeg || !engine || process.platform === 'win32')('plays through midnight from a new Next generation without restarting the worker', { timeout: 55_000 }, async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-live-generation-'));
	const publisher = new PlayoutPublisher();
	let worker: ChildProcess | undefined;
	const output = path.join(root, 'hls');
	const owner = path.join(root, 'playout');
	const midnight = '2026-01-16T00:00:00Z';
	const start = Temporal.Instant.from(midnight).subtract({ seconds: 16 });
	const tomorrow = filename('2026-01-16');
	const today = filename('2026-01-15');
	let diagnostics = '';
	let publishedAt = 0;
	try {
		await mkdir(owner);
		await mkdir(output);
		const blue = path.join(root, 'blue.mp4');
		const red = path.join(root, 'red.mp4');
		for (const [media, color, seconds] of [[blue, 'blue', '16'], [red, 'red', '40']]) {
			await run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=160x90:r=12`, '-t', seconds!,
				'-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', media!]);
		}
		const initial = new Map([
			[today, document('before-midnight', start.toString(), midnight, blue)],
			[tomorrow, document('previous-tomorrow', midnight, '2026-01-16T00:00:06Z', blue)],
		]);
		const first = (await publisher.publish(owner, initial, start.epochMilliseconds, start.epochMilliseconds, () => true, activate => activate()))!;
		const channel = { ...channelCreateSchema.parse({ name: 'Generation test', number: '1', ffmpegPath: ffmpeg,
			ffprobePath: path.join(path.dirname(ffmpeg!), 'ffprobe'), video: { width: 160, height: 90, accel: null },
			audio: { normalizeLoudness: false } }), id: randomUUID(), updatedAt: '', createdAt: '' };
		const folder = path.join(owner, 'current');
		const config = { ...toEtvChannelConfig({ ...channel, video: { ...channel.video, accel: null } }, folder), playout: { folder, virtual_start: start.toString() } };
		const child = spawn(
			engine!,
			['run', '--output-folder', output, '--number', '1', '-'],
			{ stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, RUST_LOG: 'debug' } },
		);
		worker = child;
		child.stderr.setEncoding('utf8').on('data', chunk => {
			diagnostics += chunk;
		});
		child.stdin.on('error', () => {});
		child.stdin.end(JSON.stringify(config));
		await vi.waitFor(() => expect(diagnostics).toContain(path.join(first.directory, today)), { timeout: 15_000 });

		const second = JSON.parse(document('after-midnight', midnight, '2026-01-16T00:00:40Z', red));
		const tail = JSON.parse(document('following', '2026-01-16T00:00:40Z', '2026-01-16T00:01:20Z', red));
		second.items.push(...tail.items);
		initial.set(tomorrow, JSON.stringify(second));
		const next = (await publisher.publish(owner, initial, start.epochMilliseconds, start.epochMilliseconds, () => true, activate => activate()))!;
		publishedAt = performance.now();
		expect(next.directory).not.toBe(first.directory);
		await vi.waitFor(() => expect(diagnostics).toContain(path.join(next.directory, tomorrow)), { timeout: 25_000 });
		await vi.waitFor(async () => {
			const playlist = await readFile(path.join(output, 'live.m3u8'), 'utf8');
			const last = playlist.trim().split('\n').filter(line => line && !line.startsWith('#')).at(-1)!;
			const { stdout } = await run(ffmpeg!, ['-v', 'error', '-i', path.join(output, path.basename(last)),
				'-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 3_000 });
			expect(stdout[0]).toBeGreaterThan(160);
		}, { timeout: 27_000, interval: 400 });
		expect(worker.exitCode).toBeNull();
		expect(diagnostics).not.toContain('replacing with fallback');
		expect(JSON.parse(await readFile(path.join(folder, tomorrow), 'utf8')).version).toBe(ETV_PLAYOUT_VERSION);
	}
	catch (error) {
		throw new Error(`Next generation handoff\n${Math.round(performance.now() - publishedAt)}ms since publication\n${diagnostics.slice(-4000)}`, { cause: error });
	}
	finally {
		if (worker && worker.exitCode === null && worker.signalCode === null) {
			const exited = once(worker, 'exit');
			const force = setTimeout(() => worker?.kill('SIGKILL'), 5_000);
			worker.kill('SIGTERM');
			await exited;
			clearTimeout(force);
		}
		await rm(root, { recursive: true, force: true });
	}
});
