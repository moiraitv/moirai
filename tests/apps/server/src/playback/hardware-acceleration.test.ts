import type { FastifyBaseLogger } from 'fastify';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HardwareAccelerationPredictionRequest } from '@moirai/shared/api-contracts';
import {
	buildHardwareCandidates,
	HARDWARE_PROBE_CACHE_TTL_MS,
	HardwareAccelerationResolver,
	type HardwareAccelerationEnvironment,
	type HardwareProbeCommand,
} from '@server/playback/hardware-acceleration.js';

const request = (
	overrides: Partial<HardwareAccelerationPredictionRequest> = {},
): HardwareAccelerationPredictionRequest => ({
	format: 'h264',
	bitDepth: 8,
	width: 1920,
	height: 1080,
	vaapiDevice: null,
	vaapiDriver: null,
	ffmpegPath: null,
	...overrides,
});

const logger = {
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
} as unknown as FastifyBaseLogger;

it('shares a fresh successful target across concurrent callers and matching resolver restarts', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-hardware-cache-'));
	const cache = path.join(root, 'acceleration.json');
	const run = vi.fn<HardwareAccelerationEnvironment['runCommand']>().mockResolvedValue('supported');
	const environment: HardwareAccelerationEnvironment = {
		platform: 'darwin', arch: 'arm64', listVaapiDevices: async () => [], runCommand: run,
	};
	let runtime = 'first-runtime';
	const identify = async () => runtime;
	try {
		const first = new HardwareAccelerationResolver(logger, environment, cache, identify);
		const [left, right] = await Promise.all([first.resolve(request()), first.resolve(request())]);
		expect(left).toEqual(right);
		expect(left.accel).toBe('videotoolbox');
		expect(run).toHaveBeenCalledOnce();
		await first.close();

		const second = new HardwareAccelerationResolver(logger, environment, cache, identify);
		expect(await second.resolve(request())).toEqual(left);
		expect(run).toHaveBeenCalledOnce();
		await second.resolve(request({ width: 1280 }));
		expect(run).toHaveBeenCalledTimes(2);
		runtime = 'second-runtime';
		expect(await second.resolve(request())).toEqual(left);
		expect(run).toHaveBeenCalledTimes(3);
		await second.close();
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});

it('rechecks detected hardware at the original expiry in memory and across restarts', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-hardware-expiry-'));
	const cache = path.join(root, 'acceleration.json');
	const runCommand = vi.fn<HardwareAccelerationEnvironment['runCommand']>()
		.mockResolvedValue('unsupported').mockResolvedValueOnce('supported');
	const environment: HardwareAccelerationEnvironment = {
		platform: 'darwin', arch: 'arm64', listVaapiDevices: async () => [], runCommand,
	};
	const identify = async () => 'unchanged-runtime';
	const first = new HardwareAccelerationResolver(logger, environment, cache, identify);
	const restarted = new HardwareAccelerationResolver(logger, environment, cache, identify);
	const expiredOnLoad = new HardwareAccelerationResolver(logger, environment, cache, identify);
	vi.useFakeTimers({ toFake: ['Date'] });
	const expiresAt = Date.now() + HARDWARE_PROBE_CACHE_TTL_MS;
	try {
		await expect(first.resolve(request())).resolves.toMatchObject({ outcome: 'hardware' });
		await first.close();

		vi.setSystemTime(expiresAt - 1);
		await expect(first.resolve(request())).resolves.toMatchObject({ outcome: 'hardware' });
		await expect(restarted.resolve(request())).resolves.toMatchObject({ outcome: 'hardware' });
		expect(runCommand).toHaveBeenCalledOnce();

		vi.setSystemTime(expiresAt);
		await expect(first.resolve(request())).resolves.toMatchObject({ outcome: 'none' });
		await expect(restarted.resolve(request())).resolves.toMatchObject({ outcome: 'none' });
		await expect(expiredOnLoad.resolve(request())).resolves.toMatchObject({ outcome: 'none' });
		expect(runCommand).toHaveBeenCalledTimes(4);
	}
	finally {
		await Promise.all([first.close(), restarted.close(), expiredOnLoad.close()]);
		vi.useRealTimers();
		await rm(root, { recursive: true, force: true });
	}
});

it('rechecks a legacy persisted success without a probe time', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-hardware-legacy-cache-'));
	const cache = path.join(root, 'acceleration.json');
	const runCommand = vi.fn<HardwareAccelerationEnvironment['runCommand']>()
		.mockResolvedValue('unsupported').mockResolvedValueOnce('supported');
	const environment: HardwareAccelerationEnvironment = {
		platform: 'darwin', arch: 'arm64', listVaapiDevices: async () => [], runCommand,
	};
	const identify = async () => 'unchanged-runtime';
	const first = new HardwareAccelerationResolver(logger, environment, cache, identify);
	const restarted = new HardwareAccelerationResolver(logger, environment, cache, identify);
	try {
		const resolution = await first.resolve(request());
		expect(resolution.outcome).toBe('hardware');
		await first.close();

		const { entries } = JSON.parse(await readFile(cache, 'utf8')) as { entries: Array<[string, unknown]> };
		const [key] = entries[0]!;
		await writeFile(cache, JSON.stringify({ version: 1, entries: [[key, resolution]] }));
		await expect(restarted.resolve(request())).resolves.toMatchObject({ outcome: 'none' });
		expect(runCommand).toHaveBeenCalledTimes(2);
	}
	finally {
		await Promise.all([first.close(), restarted.close()]);
		await rm(root, { recursive: true, force: true });
	}
});

it('recovers from a corrupt cache and retries an inconclusive probe', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-hardware-corrupt-'));
	const cache = path.join(root, 'acceleration.json');
	const run = vi.fn<HardwareAccelerationEnvironment['runCommand']>()
		.mockResolvedValueOnce('unavailable').mockResolvedValue('supported');
	const resolver = new HardwareAccelerationResolver(logger, {
		platform: 'darwin', arch: 'arm64', listVaapiDevices: async () => [], runCommand: run,
	}, cache, async () => 'runtime');
	try {
		await writeFile(cache, '{partial', { mode: 0o600 });
		expect((await resolver.resolve(request())).outcome).toBe('indeterminate');
		expect((await resolver.resolve(request())).outcome).toBe('hardware');
		expect(run).toHaveBeenCalledTimes(2);
	}
	finally {
		await resolver.close();
		await rm(root, { recursive: true, force: true });
	}
});

it('rechecks a successful probe when it cannot identify the hardware runtime', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-hardware-unidentified-'));
	vi.useFakeTimers({ toFake: ['Date'] });
	const runCommand = vi.fn<HardwareAccelerationEnvironment['runCommand']>().mockResolvedValue('unsupported').mockResolvedValueOnce('supported');
	const resolver = new HardwareAccelerationResolver(logger, {
		platform: 'win32', arch: 'x64', listVaapiDevices: async () => [], runCommand,
	}, path.join(root, 'acceleration.json'), async () => undefined);
	try {
		await expect(resolver.resolve(request())).resolves.toMatchObject({ outcome: 'hardware' });
		await expect(resolver.resolve(request())).resolves.toMatchObject({ outcome: 'hardware' });
		expect(runCommand).toHaveBeenCalledOnce();
		vi.setSystemTime(Date.now() + HARDWARE_PROBE_CACHE_TTL_MS);
		await expect(resolver.resolve(request())).resolves.toMatchObject({ outcome: 'none' });
	}
	finally {
		await resolver.close();
		vi.useRealTimers();
		await rm(root, { recursive: true, force: true });
	}
});

it('returns a cached target while the queue is full of other targets', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-hardware-queue-'));
	const cache = path.join(root, 'acceleration.json');
	let release!: (result: 'supported') => void;
	const gated = new Promise<'supported'>(resolve => {
		release = resolve;
	});
	const runCommand = vi.fn<HardwareAccelerationEnvironment['runCommand']>().mockResolvedValueOnce('supported')
		.mockImplementation(() => gated);
	const environment: HardwareAccelerationEnvironment = {
		platform: 'darwin', arch: 'arm64', listVaapiDevices: async () => [], runCommand,
	};
	const identify = async () => 'runtime';
	const first = new HardwareAccelerationResolver(logger, environment, cache, identify);
	const second = new HardwareAccelerationResolver(logger, environment, cache, identify);
	try {
		const warm = await first.resolve(request());
		expect(warm.outcome).toBe('hardware');
		await first.close();

		const pending = Array.from({ length: 8 }, (_, index) => second.resolve(request({ width: 640 + index * 2 })));
		await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(2));
		await expect(second.resolve(request({ width: 1500 }))).resolves.toMatchObject({ outcome: 'indeterminate', detail: expect.stringContaining('queue') });
		await expect(second.resolve(request())).resolves.toEqual(warm);
		await expect(second.resolve(request())).resolves.toEqual(warm);
		expect(runCommand).toHaveBeenCalledTimes(2);
		release('supported');
		await Promise.all(pending);
	}
	finally {
		release('supported');
		await first.close();
		await second.close();
		await rm(root, { recursive: true, force: true });
	}
});

describe('HardwareAccelerationResolver', () => {
	it('prefers discrete Linux devices before integrated backends', () => {
		const candidates = buildHardwareCandidates(request(), 'linux', 'x64', [
			{ path: '/dev/dri/renderD128', drivers: ['ihd'], discrete: false },
			{ path: '/dev/dri/renderD129', drivers: ['radeonsi'], discrete: true },
		]);
		expect(candidates.map((candidate) => candidate.accel)).toEqual([
			'cuda',
			'vaapi',
			'qsv',
			'vaapi',
			'vulkan',
		]);
		expect(candidates[1]).toMatchObject({
			vaapiDevice: '/dev/dri/renderD129',
			vaapiDriver: 'radeonsi',
		});
	});

	it('uses the first backend that encodes the configured target', async () => {
		const commands: HardwareProbeCommand[] = [];
		const environment: HardwareAccelerationEnvironment = {
			platform: 'linux',
			arch: 'x64',
			listVaapiDevices: async () => [],
			runCommand: async (command) => {
				commands.push(command);
				return command.args.includes('hevc_qsv') ? 'supported' : 'unsupported';
			},
		};
		const resolver = new HardwareAccelerationResolver(logger, environment);
		const result = await resolver.resolve(request({ format: 'hevc', bitDepth: 10 }));
		expect(result).toMatchObject({ outcome: 'hardware', accel: 'qsv' });
		expect(commands).toHaveLength(2);
		expect(commands[1]?.args).toContain('format=p010le,hwupload');
		expect(commands[1]?.args).toContain('color=c=black:s=1920x1080:r=1');
	});

	it('coalesces identical requests and caches their result', async () => {
		const runCommand = vi.fn(async () => 'supported' as const);
		const resolver = new HardwareAccelerationResolver(logger, {
			platform: 'darwin',
			arch: 'arm64',
			listVaapiDevices: async () => [],
			runCommand,
		});
		const [first, second] = await Promise.all([
			resolver.resolve(request()),
			resolver.resolve(request()),
		]);
		const third = await resolver.resolve(request());
		expect(first.accel).toBe('videotoolbox');
		expect(second).toEqual(first);
		expect(third).toEqual(first);
		expect(runCommand).toHaveBeenCalledTimes(1);
	});

	it('reports an unavailable FFmpeg executable as indeterminate', async () => {
		let attempt = 0;
		const resolver = new HardwareAccelerationResolver(logger, {
			platform: 'darwin',
			arch: 'arm64',
			listVaapiDevices: async () => [],
			runCommand: async () => ++attempt === 1 ? 'unavailable' : 'supported',
		});
		await expect(resolver.resolve(request())).resolves.toMatchObject({
			outcome: 'indeterminate',
			accel: null,
		});
		await expect(resolver.resolve(request())).resolves.toMatchObject({
			outcome: 'hardware',
			accel: 'videotoolbox',
		});
		expect(attempt).toBe(2);
	});

	it('does not probe source-sized output with invented dimensions', async () => {
		const runCommand = vi.fn(async () => 'supported' as const);
		const resolver = new HardwareAccelerationResolver(logger, {
			platform: 'darwin',
			arch: 'arm64',
			listVaapiDevices: async () => [],
			runCommand,
		});
		await expect(resolver.resolve(request({ width: null }))).resolves.toMatchObject({
			outcome: 'indeterminate',
			accel: null,
		});
		await expect(resolver.resolve(request({ height: null }))).resolves.toMatchObject({
			outcome: 'indeterminate',
			accel: null,
		});
		expect(runCommand).not.toHaveBeenCalled();
	});

	it('bounds time spent waiting behind a distinct probe target', async () => {
		vi.useFakeTimers();
		let releaseFirst: (result: 'supported') => void = () => undefined;
		let attempt = 0;
		const resolver = new HardwareAccelerationResolver(logger, {
			platform: 'darwin',
			arch: 'arm64',
			listVaapiDevices: async () => [],
			runCommand: async () => {
				attempt += 1;
				if (attempt === 1) {
					return new Promise<'supported'>((resolve) => {
						releaseFirst = resolve;
					});
				}
				return 'supported';
			},
		});
		try {
			const first = resolver.resolve(request({ width: 1920 }));
			await vi.advanceTimersByTimeAsync(0);
			const waiting = resolver.resolve(request({ width: 1280 }));
			await vi.advanceTimersByTimeAsync(8_001);
			await expect(waiting).resolves.toMatchObject({
				outcome: 'indeterminate',
				accel: null,
			});
			releaseFirst('supported');
			await expect(first).resolves.toMatchObject({ outcome: 'indeterminate' });
			expect(attempt).toBe(1);
		}
		finally {
			vi.useRealTimers();
		}
	});

	it('falls back to None for unsupported bit depths and oversized targets', async () => {
		const runCommand = vi.fn(async () => 'supported' as const);
		const resolver = new HardwareAccelerationResolver(logger, {
			platform: 'darwin',
			arch: 'arm64',
			listVaapiDevices: async () => [],
			runCommand,
		});
		await expect(resolver.resolve(request({ bitDepth: 12 }))).resolves.toMatchObject({
			outcome: 'none',
			accel: null,
		});
		await expect(resolver.resolve(request({ width: 7681, height: 4320 }))).resolves.toMatchObject({
			outcome: 'none',
			accel: null,
		});
		expect(runCommand).not.toHaveBeenCalled();
	});
});

it('reports setup failures per backend without suppressing later successful backends', async () => {
	const resolver = new HardwareAccelerationResolver(logger, {
		platform: 'linux', arch: 'x64', listVaapiDevices: async () => [],
		runCommand: async command => command.args.includes('h264_nvenc') ? 'device-missing' : 'encoder-unavailable',
	});
	const result = await resolver.resolve(request());
	expect(result.outcome).toBe('none');
	expect(result.detail).toContain('CUDA: Device missing');
	expect(result.detail).toContain('QSV: Encoder unavailable');
	const working = new HardwareAccelerationResolver(logger, {
		platform: 'linux', arch: 'x64', listVaapiDevices: async () => [],
		runCommand: async command => command.args.includes('h264_nvenc') ? 'permission-denied' : 'supported',
	});
	await expect(working.resolve(request())).resolves.toMatchObject({ outcome: 'hardware', accel: 'qsv' });
});

it('does not misreport denied device discovery as missing hardware', async () => {
	const resolver = new HardwareAccelerationResolver(logger, {
		platform: 'linux', arch: 'x64',
		listVaapiDevices: async () => {
			throw Object.assign(new Error('private path'), { code: 'EACCES' });
		},
		runCommand: async () => 'unsupported',
	});
	const result = await resolver.resolve(request());
	expect(result.detail).toContain('Permission denied');
	expect(result.detail).not.toContain('Device missing');
	expect(result.detail).not.toContain('private path');
});
