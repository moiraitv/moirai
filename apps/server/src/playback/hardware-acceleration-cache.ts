import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, release } from 'node:os';
import path from 'node:path';
import { concreteHardwareAccelerationSchema, videoNormalizationSchema } from '@moirai/shared';
import { hardwareAccelerationPredictionSchema } from '@moirai/shared/api-contracts';
import { z } from 'zod';
import { ensurePrivateDirectory } from '../operations/private-storage.js';
import type { HardwareAccelerationResolution } from './hardware-acceleration.js';

/** Maximum number of distinct hardware targets retained in either cache. */
export const HARDWARE_CACHE_ENTRIES = 32;

/** Keep the completion time with the result so a cache hit never renews its lifetime. */
export interface CachedHardwareResolution {
	checkedAt: number;
	resolution: HardwareAccelerationResolution;
}

/** Older cache files have no probe time and must be repopulated by a fresh check. */
const CACHE_VERSION = 2;

/** Validate persisted successful results before passing settings to the worker. */
const cacheSchema = z.object({
	version: z.literal(CACHE_VERSION),
	entries: z.array(z.tuple([
		z.string().regex(/^[0-9a-f]{64}$/u),
		z.object({
			checkedAt: z.number().int().nonnegative(),
			resolution: hardwareAccelerationPredictionSchema.extend({
				outcome: z.literal('hardware'),
				accel: concreteHardwareAccelerationSchema,
				detail: z.string().max(512),
				vaapiDevice: videoNormalizationSchema.shape.vaapiDevice,
				vaapiDriver: videoNormalizationSchema.shape.vaapiDriver,
			}),
		}),
	])).max(HARDWARE_CACHE_ENTRIES),
});

/** Resolve the executable as a shell-free spawn would and identify the underlying file. */
async function executableIdentity(executable: string) {
	const candidates = executable.includes('/') || executable.includes('\\') || path.isAbsolute(executable)
		? [path.resolve(executable)] : (process.env.PATH ?? '').split(path.delimiter).map(folder => path.resolve(folder, executable));
	for (const candidate of candidates) {
		try {
			await access(candidate, constants.X_OK);
			const file = await realpath(candidate);
			const info = await lstat(file, { bigint: true });
			if (info.isFile()) {
				return [file, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String);
			}
		}
		catch {
			// Continue looking through PATH.
		}
	}
	return undefined;
}

/** Identify the acceleration devices exposed to the server, including access changes. */
async function deviceIdentity(requestedDevice: string | null) {
	const drm = await readdir('/dev/dri').catch(() => []);
	const nvidia = await readdir('/dev').catch(() => []);
	const files = new Set([...drm.filter(name => /^renderD\d+$/u.test(name)).map(name => '/dev/dri/' + name),
		...nvidia.filter(name => /^(?:nvidia(?:\d+|ctl|-uvm(?:-tools)?)|kfd|mpp_service)$/u.test(name)).map(name => '/dev/' + name)]);
	if (requestedDevice) {
		files.add(requestedDevice);
	}
	return Promise.all([...files].sort().map(async file => {
		try {
			const actual = await realpath(file);
			const node = await lstat(actual);
			const accessible = await access(actual, constants.R_OK | constants.W_OK).then(() => true, () => false);
			const driver = await realpath(`/sys/class/drm/${path.basename(actual)}/device/driver`).catch(() => null);
			const device = await realpath(`/sys/class/drm/${path.basename(actual)}/device`).catch(() => null);
			const pci = device ? await Promise.all(['vendor', 'device', 'revision'].map(name =>
				readFile(path.join(device, name), 'utf8').catch(() => null))) : null;
			return [file, actual, node.rdev, node.mode, node.uid, node.gid, accessible, driver, device, pci];
		}
		catch {
			return [file, null];
		}
	}));
}

/** Scope a persisted decision to the executable, platform, and hardware visible to this runtime. */
export async function hardwareRuntimeIdentity(executable: string, requestedDevice: string | null): Promise<string | undefined> {
	if (process.platform !== 'linux' && process.platform !== 'darwin') {
		return undefined;
	}
	const binary = await executableIdentity(executable);
	if (!binary) {
		return undefined;
	}
	const devices = process.platform === 'linux' ? await deviceIdentity(requestedDevice) : [];
	const driver = process.platform === 'linux' ? await readFile('/proc/driver/nvidia/version', 'utf8').catch(() => '') : '';
	const runtime = await lstat('/', { bigint: true }).catch(() => undefined);
	if (!runtime) {
		return undefined;
	}
	return createHash('sha256').update(JSON.stringify([
		process.platform, process.arch, hostname(), release(), String(runtime.dev), String(runtime.ino), binary, devices, driver,
		process.geteuid?.(), process.getegid?.(), process.getgroups?.().sort((left, right) => left - right),
		process.env.LIBVA_DRIVER_NAME, process.env.LIBVA_DRIVERS_PATH, process.env.LD_LIBRARY_PATH, process.env.DYLD_LIBRARY_PATH,
		process.env.NVIDIA_VISIBLE_DEVICES, process.env.CUDA_VISIBLE_DEVICES,
	])).digest('hex');
}

/**
 * Keep a recoverable, private cache of confirmed encode probes. Writes serialize atomic file
 * replacement and can finish after a viewer receives the resolved configuration.
 */
export class HardwareAccelerationCache {
	private entries: Promise<Map<string, CachedHardwareResolution>> | undefined;
	private writes = Promise.resolve();

	constructor(private readonly filename: string) {}

	/** Look up a result for the same target and runtime. */
	async get(key: string): Promise<CachedHardwareResolution | undefined> {
		return (await this.load()).get(key);
	}

	/** Remember a confirmed selection and schedule a bounded private snapshot. */
	async remember(key: string, entry: CachedHardwareResolution): Promise<void> {
		const entries = await this.load();
		entries.delete(key);
		entries.set(key, entry);
		if (entries.size > HARDWARE_CACHE_ENTRIES) {
			entries.delete(entries.keys().next().value!);
		}
		this.writes = this.writes.then(() => this.save(entries)).catch(() => undefined);
	}

	/** Finish accepted writes before the application stops. */
	async close(): Promise<void> {
		await this.writes;
	}

	/** Open and validate the cache once, falling back to empty state on any storage error. */
	private load(): Promise<Map<string, CachedHardwareResolution>> {
		return this.entries ??= this.read().catch(() => new Map());
	}

	/** Read only a small, private regular file and reject partial snapshots. */
	private async read(): Promise<Map<string, CachedHardwareResolution>> {
		const file = await open(this.filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		try {
			const info = await file.stat();
			if (!info.isFile() || info.size > 32_768 || (info.mode & 0o077) !== 0) {
				return new Map();
			}
			const parsed = cacheSchema.parse(JSON.parse(await file.readFile('utf8')));
			return new Map(parsed.entries);
		}
		finally {
			await file.close();
		}
	}

	/** Install the latest complete cache without exposing a partial write. */
	private async save(entries: Map<string, CachedHardwareResolution>): Promise<void> {
		ensurePrivateDirectory(path.dirname(this.filename));
		const temporary = this.filename + '.' + randomUUID();
		try {
			await writeFile(temporary, JSON.stringify({ version: CACHE_VERSION, entries: [...entries] }), { flag: 'wx', mode: 0o600 });
			await rename(temporary, this.filename);
		}
		finally {
			await rm(temporary, { force: true });
		}
	}
}
