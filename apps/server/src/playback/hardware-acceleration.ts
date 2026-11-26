import { runHardwareProbeCommand, hardwareProbeFailureDetail } from './hardware-probe-command.js';
export { runHardwareProbeCommand } from './hardware-probe-command.js';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { HARDWARE_CACHE_ENTRIES, HardwareAccelerationCache, hardwareRuntimeIdentity, type CachedHardwareResolution } from './hardware-acceleration-cache.js';
import type { FastifyBaseLogger } from 'fastify';
import type {
	ConcreteHardwareAcceleration,
} from '@moirai/shared';
import type {
	HardwareAccelerationPrediction,
	HardwareAccelerationPredictionRequest,
} from '@moirai/shared/api-contracts';

/** Longest time spent attempting one hardware backend. */
const CANDIDATE_TIMEOUT_MS = 2_000;
/** Overall deadline for one uncached automatic-acceleration decision. */
const RESOLUTION_TIMEOUT_MS = 8_000;
/** Recheck hardware support even if the executable and detected runtime remain unchanged. */
export const HARDWARE_PROBE_CACHE_TTL_MS = 5 * 60_000;
/** Maximum distinct active or queued targets retained by the resolver. */
const MAX_PENDING_RESOLUTIONS = 8;
/** Largest frame allocation permitted for an automatic hardware smoke test. */
const MAX_PROBE_PIXELS = 7_680 * 4_320;

/** VAAPI driver names accepted by Moirai's channel contract. */
type VaapiDriver = NonNullable<HardwareAccelerationPredictionRequest['vaapiDriver']>;

/** Runtime values required to pass one verified backend to the playback worker. */
export interface HardwareAccelerationResolution extends HardwareAccelerationPrediction {
	vaapiDevice: string | null;
	vaapiDriver: VaapiDriver | null;
}

/** One executable FFmpeg probe with any backend-specific environment. */
export interface HardwareProbeCommand {
	executable: string;
	args: string[];
	env: Record<string, string>;
}

/** Outcome of attempting to launch and complete one hardware probe command. */
export type HardwareProbeCommandResult = 'supported' | 'unsupported' | 'unavailable' | 'device-missing' | 'permission-denied' | 'encoder-unavailable' | 'driver-unavailable';

/** Execute one bounded FFmpeg command without invoking a shell. */
export type HardwareProbeCommandRunner = (
	command: HardwareProbeCommand,
	timeoutMs: number,
) => Promise<HardwareProbeCommandResult>;

/** Linux VAAPI render node and the driver families worth trying with it. */
export interface VaapiRenderDevice {
	path: string;
	drivers: VaapiDriver[];
	discrete: boolean;
}

/** Platform facts and process seam used to make hardware probing deterministic in tests. */
export interface HardwareAccelerationEnvironment {
	platform: NodeJS.Platform;
	arch: string;
	listVaapiDevices: () => Promise<VaapiRenderDevice[]>;
	runCommand: HardwareProbeCommandRunner;
}

/** Internal backend candidate including worker configuration recovered after a successful probe. */
interface HardwareCandidate {
	accel: ConcreteHardwareAcceleration;
	label: string;
	initArgs: string[];
	filterArgs: string[];
	env: Record<string, string>;
	vaapiDevice: string | null;
	vaapiDriver: VaapiDriver | null;
}

/** Apply the original probe lifetime to in-memory and persisted results. */
function freshProbe(entry: CachedHardwareResolution | undefined): entry is CachedHardwareResolution {
	const age = entry ? Date.now() - entry.checkedAt : Infinity;
	return age >= 0 && age < HARDWARE_PROBE_CACHE_TTL_MS;
}

/** Return the FFmpeg encoder name used by one concrete backend and target codec. */
function encoderName(
	accel: ConcreteHardwareAcceleration,
	format: HardwareAccelerationPredictionRequest['format'],
): string {
	const prefix = format === 'hevc' ? 'hevc' : 'h264';
	const suffix: Record<ConcreteHardwareAcceleration, string> = {
		amf: 'amf',
		cuda: 'nvenc',
		qsv: 'qsv',
		rkmpp: 'rkmpp',
		vaapi: 'vaapi',
		videotoolbox: 'videotoolbox',
		vulkan: 'vulkan',
	};
	return `${prefix}_${suffix[accel]}`;
}

/** Return the user-facing name for one concrete acceleration backend. */
export function hardwareAccelerationLabel(accel: ConcreteHardwareAcceleration): string {
	const labels: Record<ConcreteHardwareAcceleration, string> = {
		amf: 'AMF',
		cuda: 'CUDA',
		qsv: 'QSV',
		rkmpp: 'RKMPP',
		vaapi: 'VAAPI',
		videotoolbox: 'VideoToolbox',
		vulkan: 'Vulkan',
	};
	return labels[accel];
}

/** Build a backend candidate whose software input is uploaded to a named hardware device. */
function uploadedCandidate(
	accel: ConcreteHardwareAcceleration,
	initArgs: string[],
): HardwareCandidate {
	return {
		accel,
		label: hardwareAccelerationLabel(accel),
		initArgs,
		filterArgs: ['-vf', 'format=nv12,hwupload'],
		env: {},
		vaapiDevice: null,
		vaapiDriver: null,
	};
}

/** Build one VAAPI device/driver candidate with the environment expected by FFmpeg and Next. */
function vaapiCandidate(device: string, driver: VaapiDriver): HardwareCandidate {
	const driverEnvironment = driver === 'ihd' ? 'iHD' : driver;
	return {
		accel: 'vaapi',
		label: `VAAPI (${path.basename(device)}, ${driverEnvironment})`,
		initArgs: ['-vaapi_device', device],
		filterArgs: ['-vf', 'format=nv12,hwupload'],
		env: { LIBVA_DRIVER_NAME: driverEnvironment },
		vaapiDevice: device,
		vaapiDriver: driver,
	};
}

/** Append VAAPI candidates without retrying an identical device and driver pair. */
function appendVaapiCandidates(
	target: HardwareCandidate[],
	devices: VaapiRenderDevice[],
	seen: Set<string>,
): void {
	for (const device of devices) {
		for (const driver of device.drivers) {
			const key = `${device.path}\0${driver}`;
			if (!seen.has(key)) {
				seen.add(key);
				target.push(vaapiCandidate(device.path, driver));
			}
		}
	}
}

/** Order concrete backend probes for the current operating system and visible Linux devices. */
export function buildHardwareCandidates(
	request: HardwareAccelerationPredictionRequest,
	platform: NodeJS.Platform,
	arch: string,
	vaapiDevices: VaapiRenderDevice[],
): HardwareCandidate[] {
	if (platform === 'darwin') {
		return [{
			accel: 'videotoolbox',
			label: 'VideoToolbox',
			initArgs: ['-init_hw_device', 'videotoolbox'],
			filterArgs: ['-pix_fmt', 'TARGET_PIXEL_FORMAT'],
			env: {},
			vaapiDevice: null,
			vaapiDriver: null,
		}];
	}

	const candidates: HardwareCandidate[] = [];
	if (platform === 'win32') {
		candidates.push(uploadedCandidate('cuda', ['-init_hw_device', 'cuda=hw', '-filter_hw_device', 'hw']));
		candidates.push({
			...uploadedCandidate('amf', []),
			filterArgs: ['-pix_fmt', 'TARGET_PIXEL_FORMAT'],
		});
		candidates.push(uploadedCandidate('qsv', ['-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw']));
		candidates.push(uploadedCandidate('vulkan', [
			'-init_hw_device', 'vulkan=hw', '-filter_hw_device', 'hw',
		]));
		return candidates;
	}

	if (platform !== 'linux') {
		return candidates;
	}

	const seenVaapi = new Set<string>();
	if (request.vaapiDevice && request.vaapiDriver) {
		appendVaapiCandidates(candidates, [{
			path: request.vaapiDevice,
			drivers: [request.vaapiDriver],
			discrete: false,
		}], seenVaapi);
	}

	candidates.push(uploadedCandidate('cuda', ['-init_hw_device', 'cuda=hw', '-filter_hw_device', 'hw']));
	appendVaapiCandidates(
		candidates,
		vaapiDevices.filter((device) => device.discrete),
		seenVaapi,
	);
	candidates.push(uploadedCandidate('qsv', ['-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw']));
	if (arch === 'arm64' || arch === 'arm') {
		candidates.push(uploadedCandidate('rkmpp', [
			'-init_hw_device', 'rkmpp=hw', '-filter_hw_device', 'hw',
		]));
	}
	appendVaapiCandidates(
		candidates,
		vaapiDevices.filter((device) => !device.discrete),
		seenVaapi,
	);
	candidates.push(uploadedCandidate('vulkan', [
		'-init_hw_device', 'vulkan=hw', '-filter_hw_device', 'hw',
	]));
	return candidates;
}

/** Normalize a Linux PCI vendor identifier read from sysfs. */
function normalizedVendor(value: string): string {
	return value.trim().toLowerCase().replace(/^0x/u, '');
}

/** Discover render nodes and likely VAAPI drivers without opening a media device. */
export async function listLinuxVaapiDevices(): Promise<VaapiRenderDevice[]> {
	let entries: string[];
	try {
		entries = await readdir('/dev/dri');
	}
	catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
			return [];
		}
		throw cause;
	}

	const devices = await Promise.all(entries
		.filter((entry) => /^renderD\d+$/u.test(entry))
		.sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
		.map(async (entry): Promise<VaapiRenderDevice> => {
			let vendor = '';
			try {
				vendor = normalizedVendor(await readFile(`/sys/class/drm/${entry}/device/vendor`, 'utf8'));
			}
			catch {
				// Non-PCI render nodes can still expose a working VAAPI implementation.
			}

			if (vendor === '1002') {
				return { path: `/dev/dri/${entry}`, drivers: ['radeonsi'], discrete: true };
			}
			if (vendor === '8086') {
				return { path: `/dev/dri/${entry}`, drivers: ['ihd', 'i965'], discrete: false };
			}
			return {
				path: `/dev/dri/${entry}`,
				drivers: ['ihd', 'i965', 'radeonsi'],
				discrete: false,
			};
		}));
	return devices.sort((left, right) => Number(right.discrete) - Number(left.discrete));
}

/** Resolve Moirai's automatic setting using the hardware visible to the server process. */
export class HardwareAccelerationResolver {
	private readonly cache = new Map<string, CachedHardwareResolution>();
	private readonly pending = new Map<string, Promise<HardwareAccelerationResolution>>();
	private probeQueue: Promise<void> = Promise.resolve();
	private readonly durable: HardwareAccelerationCache | undefined;

	constructor(
		private readonly logger: FastifyBaseLogger,
		private readonly environment: HardwareAccelerationEnvironment = {
			platform: process.platform,
			arch: process.arch,
			listVaapiDevices: listLinuxVaapiDevices,
			runCommand: runHardwareProbeCommand,
		},
		cacheFile?: string,
		private readonly identifyRuntime = hardwareRuntimeIdentity,
	) {
		this.durable = cacheFile ? new HardwareAccelerationCache(cacheFile) : undefined;
	}

	/** Return a cached decision or serialize one bounded hardware probe operation. */
	async resolve(
		request: HardwareAccelerationPredictionRequest,
	): Promise<HardwareAccelerationResolution> {
		const deadline = Date.now() + RESOLUTION_TIMEOUT_MS;
		const target = JSON.stringify([request.format, request.bitDepth, request.width, request.height,
			request.vaapiDevice, request.vaapiDriver, request.ffmpegPath || 'ffmpeg']);
		const runtime = this.durable ? await this.identifyRuntime(request.ffmpegPath || 'ffmpeg', request.vaapiDevice).catch(() => undefined) : undefined;
		const key = createHash('sha256').update(JSON.stringify([runtime, target])).digest('hex');
		const persisted = runtime ? await this.durable?.get(key) : undefined;
		const cached = this.cache.get(key);
		if (freshProbe(cached)) {
			return cached.resolution;
		}
		if (freshProbe(persisted)) {
			this.remember(key, persisted);
			return persisted.resolution;
		}

		const active = this.pending.get(key);
		if (active) {
			return active;
		}
		if (this.pending.size >= MAX_PENDING_RESOLUTIONS) {
			return this.indeterminate('The automatic hardware probe queue is currently full.');
		}

		const operation = this.resolveSerialized(request, deadline)
			.then(async resolution => {
				if (resolution.outcome !== 'indeterminate') {
					const entry = { resolution, checkedAt: Date.now() };
					this.remember(key, entry);
					if (runtime && resolution.outcome === 'hardware') {
						await this.durable?.remember(key, entry);
					}
				}
				return resolution;
			})
			.finally(() => this.pending.delete(key));
		this.pending.set(key, operation);
		return operation;
	}

	/** Drain accepted cache writes after playback has stopped. */
	async close(): Promise<void> {
		await Promise.allSettled(this.pending.values());
		await this.durable?.close();
	}

	/** Retain the most recently stored decisions under a bounded cache size. */
	private remember(key: string, entry: CachedHardwareResolution): void {
		this.cache.delete(key);
		this.cache.set(key, entry);
		if (this.cache.size > HARDWARE_CACHE_ENTRIES) {
			this.cache.delete(this.cache.keys().next().value!);
		}
	}

	/** Wait only until the request deadline for the preceding serialized probe target. */
	private async waitForProbeTurn(previous: Promise<void>, deadline: number): Promise<boolean> {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return false;
		}

		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), remaining);
		});
		const acquired = await Promise.race([
			previous.then(() => true),
			timedOut,
		]);
		clearTimeout(timer);
		return acquired;
	}

	/** Serialize one target while including queue time in its bounded resolution deadline. */
	private async resolveSerialized(
		request: HardwareAccelerationPredictionRequest,
		deadline: number,
	): Promise<HardwareAccelerationResolution> {
		let release = (): void => undefined;
		const previous = this.probeQueue;
		this.probeQueue = new Promise<void>((resolve) => {
			release = resolve;
		});
		const acquired = await this.waitForProbeTurn(previous, deadline);
		if (!acquired) {
			void previous.then(release);
			return this.indeterminate(
				'Hardware support could not be determined before the probe queue deadline.',
			);
		}

		try {
			return await this.probe(request, deadline);
		}
		finally {
			release();
		}
	}

	/** Try platform candidates until one completes a target-specific hardware encode. */
	private async probe(
		request: HardwareAccelerationPredictionRequest,
		deadline: number,
	): Promise<HardwareAccelerationResolution> {
		if (!request.format || !request.bitDepth) {
			return this.indeterminate('The video format and bit depth are required for prediction.');
		}
		if (request.bitDepth !== 8 && request.bitDepth !== 10) {
			return this.none('Automatic acceleration supports 8-bit and 10-bit video targets.');
		}

		if (request.width === null || request.height === null) {
			return this.indeterminate(
				'Hardware support cannot be predicted when output dimensions follow the source.',
			);
		}

		const width = request.width;
		const height = request.height;
		if (width * height > MAX_PROBE_PIXELS) {
			return this.none('The video target exceeds the 8K automatic-probe limit.');
		}

		let devices: VaapiRenderDevice[] = [];
		let discoveryFailure = '';
		if (this.environment.platform === 'linux') {
			try {
				devices = await this.environment.listVaapiDevices();
			}
			catch (cause) {
				const code = (cause as NodeJS.ErrnoException).code;
				discoveryFailure = code === 'EACCES' || code === 'EPERM'
					? `DRM device discovery: ${hardwareProbeFailureDetail('permission-denied')}`
					: 'DRM devices could not be inspected. Check host and container device access.';
			}
		}
		if (Date.now() >= deadline) {
			return this.indeterminate('Hardware support could not be determined before the probe deadline.');
		}
		const candidates = buildHardwareCandidates(
			request,
			this.environment.platform,
			this.environment.arch,
			devices,
		);
		if (candidates.length === 0) {
			return this.none('No automatic hardware backend is available on this platform.');
		}

		const failures: string[] = discoveryFailure ? [discoveryFailure] : [];
		for (const candidate of candidates) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				return this.indeterminate(['Hardware support could not be determined before the probe deadline.', ...failures].join('\n'));
			}

			const command = this.command(request, candidate, width, height);
			const result = await this.environment.runCommand(
				command,
				Math.min(CANDIDATE_TIMEOUT_MS, remaining),
			);
			if (Date.now() >= deadline) {
				return this.indeterminate(['Hardware support could not be determined before the probe deadline.', ...failures].join('\n'));
			}
			if (result === 'unavailable') {
				return this.indeterminate('The configured FFmpeg executable could not be started.');
			}
			if (result !== 'supported') {
				failures.push(`${candidate.label}: ${hardwareProbeFailureDetail(result)}`);
			}
			if (result === 'supported') {
				const resolution: HardwareAccelerationResolution = {
					outcome: 'hardware',
					accel: candidate.accel,
					detail: `${candidate.label} is available for this video target.`,
					vaapiDevice: candidate.vaapiDevice,
					vaapiDriver: candidate.vaapiDriver,
				};
				this.logger.debug(
					{ accel: candidate.accel, vaapiDevice: candidate.vaapiDevice },
					'Automatic hardware acceleration resolved',
				);
				return resolution;
			}
		}

		if (this.environment.platform === 'linux' && devices.length === 0 && !request.vaapiDevice && !discoveryFailure) {
			failures.unshift('Device missing: no DRM render nodes are visible to Moirai. For Intel or AMD on Linux, pass the render device into the container. NVIDIA uses the NVIDIA Container Toolkit instead.');
		}
		return this.none(['No compatible hardware encoder was detected for this video target.', ...failures].join('\n'));
	}

	/** Build the target-specific one-frame FFmpeg smoke-test command. */
	private command(
		request: HardwareAccelerationPredictionRequest,
		candidate: HardwareCandidate,
		width: number,
		height: number,
	): HardwareProbeCommand {
		const pixelFormat = request.bitDepth === 10 ? 'p010le' : 'nv12';
		const filterArgs = candidate.filterArgs.map((value) => {
			if (value === 'format=nv12,hwupload') {
				return `format=${pixelFormat},hwupload`;
			}
			return value === 'TARGET_PIXEL_FORMAT' ? pixelFormat : value;
		});
		return {
			executable: request.ffmpegPath || 'ffmpeg',
			args: [
				'-hide_banner',
				'-loglevel', 'error',
				...candidate.initArgs,
				'-f', 'lavfi',
				'-i', `color=c=black:s=${width}x${height}:r=1`,
				...filterArgs,
				'-frames:v', '1',
				'-c:v', encoderName(candidate.accel, request.format),
				'-f', 'null',
				'-',
			],
			env: candidate.env,
		};
	}

	/** Construct a conclusive software fallback without backend-specific runtime values. */
	private none(detail: string): HardwareAccelerationResolution {
		return { outcome: 'none', accel: null, detail, vaapiDevice: null, vaapiDriver: null };
	}

	/** Construct an inconclusive prediction that still safely falls back at playback. */
	private indeterminate(detail: string): HardwareAccelerationResolution {
		return { outcome: 'indeterminate', accel: null, detail, vaapiDevice: null, vaapiDriver: null };
	}
}
