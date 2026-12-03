import { chapterInputExceedsLimit, normalizeMediaChapters } from './chapters.js';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Logger } from 'pino';
import { MAX_MEDIA_DURATION_MILLISECONDS, MAX_MID_ROLL_POINTS, type MediaChapter } from '@moirai/shared';
import { resourceErrorCode, type ResourcePressureCoordinator } from '../operations/resource-pressure.js';
import { inspectBlackTail, type BlackTailTarget } from './black-tail.js';
import { primaryVideoStream } from './video-stream.js';
import { openSourceFile, type OpenedSourceFile } from './source-file.js';

/** Probe contract version included in cache identities. */
export const MEDIA_PROBE_VERSION = 11;
/** Maximum ffprobe JSON accepted from one media file. */
const MAX_PROBE_OUTPUT_BYTES = 256 * 1024;
/** Maximum stream records retained from an untrusted container. */
const MAX_PROBE_STREAMS = 64;
/** Child descriptor reserved for validated media input without colliding with development IPC. */
const MEDIA_INPUT_DESCRIPTOR = 4;

/** Request measured playback properties on every probe, including fallback attempts. */
const PLAYBACK_PROBE_FIELDS = [
	'format=duration,format_name',
	'stream=index,codec_type,codec_name,width,height,channels,duration,start_time',
	'stream_disposition=default,forced,hearing_impaired,comment,visual_impaired,attached_pic',
];

/** Preserve track metadata on the ordinary chapter fallback before dropping arbitrary tags. */
const METADATA_PROBE_FIELDS = [...PLAYBACK_PROBE_FIELDS,
	'format_tags=title,artist,album_artist,album,track,disc,date,year,genre', 'stream_tags'].join(':');

/** Retry only output overflow, first dropping chapters and then requesting bounded playback fields. */
const PROBE_FIELD_ATTEMPTS = [
	`${METADATA_PROBE_FIELDS}:chapter=start_time,end_time:chapter_tags=title`,
	METADATA_PROBE_FIELDS,
	[...PLAYBACK_PROBE_FIELDS, 'stream_tags=language,LANGUAGE,duration,DURATION'].join(':'),
];

/** Return whether ffprobe reports the seekable descriptor input protocol required by Moirai. */
function supportsDescriptorInput(output: string): boolean {
	const input = output.match(/(?:^|\n)Input:\s*\n([\s\S]*?)(?:\nOutput:|$)/)?.[1];
	return Boolean(input?.split(/\s+/).includes('fd'));
}

/** Convert process-launch failures into safe media-probe diagnostics. */
function processLaunchError(error: unknown): MediaProbeError {
	const resourceCode = resourceErrorCode(error);
	const code: MediaProbeFailureCode = resourceCode
		? 'resource-exhausted'
		: (error as NodeJS.ErrnoException).code === 'ENOENT'
			? 'executable-unavailable'
			: 'probe-failed';
	return new MediaProbeError(
		code,
		resourceCode
			? 'System resource capacity prevented media inspection'
			: 'ffprobe could not be started',
		{ cause: error },
	);
}

/** Stable failure categories stored without exposing process or filesystem details. */
export type MediaProbeFailureCode
	= | 'cancelled'
		| 'executable-unavailable'
		| 'invalid-output'
		| 'missing-duration'
		| 'missing-video'
		| 'probe-failed'
		| 'resource-exhausted'
		| 'timed-out';

/** One video or audio stream observed directly in a media container. */
export interface ProbedMediaStream {
	index: number;
	type: 'video' | 'audio' | 'subtitle';
	codec: string | null;
	durationMilliseconds: number | null;
	startMilliseconds?: number | null;
	isAttachedPicture?: boolean;
	width: number | null;
	height: number | null;
	channels?: number | null;
	language: string | null;
	title: string | null;
	titleAliases?: string[];
	isAudioDescription?: boolean;
	isDefault: boolean;
	isForced: boolean;
	isHearingImpaired: boolean;
	isCommentary: boolean;
}

/** Playback-critical facts measured directly from a media file. */
export interface MediaProbeResult {
	chapters?: MediaChapter[];
	chapterLimitExceeded?: boolean;
	durationMilliseconds: number;
	fileSizeBytes: number;
	container: string | null;
	streams: ProbedMediaStream[];
	resolution: { width: number; height: number } | null;
	tags: Record<string, string>;
}

/** Safe media-probe error suitable for scan diagnostics and persistence. */
export class MediaProbeError extends Error {
	constructor(public readonly code: MediaProbeFailureCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'MediaProbeError';
	}
}

/** Distinguish bounded-output overflow from malformed JSON so only overflow permits one retry. */
class ProbeOutputLimitError extends MediaProbeError {
	constructor() {
		super('invalid-output', 'ffprobe output exceeded its limit');
	}
}

/** Health state exposed through the readiness service. */
export interface MediaProbeHealth {
	status: 'starting' | 'ready' | 'degraded' | 'stopping';
	detail?: string;
}

/** Minimal ffprobe JSON shape consumed by the bounded parser. */
interface ProbeDocument {
	chapters?: Array<{ start_time?: string | number; end_time?: string | number; tags?: Record<string, unknown> }>;
	format?: {
		duration?: string | number;
		format_name?: string;
		tags?: Record<string, unknown>;
	};
	streams?: Array<{
		index?: number;
		codec_type?: string;
		codec_name?: string;
		width?: number;
		height?: number;
		channels?: number;
		duration?: string | number;
		start_time?: string | number;
		tags?: Record<string, unknown>;
		disposition?: Record<string, unknown>;
	}>;
}

/** Convert one bounded ffprobe tag into safe catalog text. */
function probeTag(value: unknown): string | null {
	return typeof value === 'string' && value.trim()
		? value.trim().slice(0, 512)
		: null;
}

/** Read a case-insensitive ffprobe tag name. */
function tagged(tags: Record<string, unknown> | undefined, name: string): string | null {
	const entry = Object.entries(tags ?? {}).find(([key]) => key.toLowerCase() === name);
	return probeTag(entry?.[1]);
}

/** Interpret an ffprobe disposition value as a boolean flag. */
function disposition(value: unknown): boolean {
	return value === 1 || value === '1' || value === true;
}

/**
 * Version cached probe facts by size and modification time within their library/path scope.
 * Exclude device and inode numbers because harmless network-share remounts can change them.
 */
export function mediaProbeFingerprint(info: {
	size: number | bigint;
	mtimeMs: number | bigint;
}): string {
	return createHash('sha256')
		.update(
			[
				MEDIA_PROBE_VERSION,
				String(info.size),
				String(info.mtimeMs),
			].join(':'),
		)
		.digest('hex');
}

/** Parse one positive duration value expressed in seconds. */
function durationMilliseconds(value: unknown): number | null {
	if (typeof value !== 'number' && typeof value !== 'string') {
		return null;
	}
	const seconds = Number(value);
	if (!Number.isFinite(seconds) || seconds <= 0) {
		return null;
	}

	const milliseconds = Math.round(seconds * 1_000);
	return Number.isSafeInteger(milliseconds)
		&& milliseconds > 0
		&& milliseconds <= MAX_MEDIA_DURATION_MILLISECONDS
		? milliseconds
		: null;
}

/** Prefer valid plain duration tags, then language-suffixed tags in stable key order. */
function taggedDurationMilliseconds(tags: Record<string, unknown> | undefined): number | null {
	const candidates = Object.entries(tags ?? {})
		.filter(([key]) => /^duration(?:-[a-z]{3})?$/iu.test(key))
		.sort(([left], [right]) => left.length - right.length || left.localeCompare(right, 'en'));
	for (const [, value] of candidates) {
		const match = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)$/u.exec(probeTag(value) ?? '');
		if (!match) {
			continue;
		}

		const seconds = Number(match[1]) * 3_600 + Number(match[2]) * 60 + Number(match[3]);
		const duration = durationMilliseconds(seconds);
		if (duration !== null) {
			return duration;
		}
	}
	return null;
}

/** Retain alternate track names in display precedence, preserving spelling and bounding each value. */
function streamTitles(tags: Record<string, unknown> | undefined): string[] {
	const entries = Object.entries(tags ?? {})
		.filter(([key]) => /^title-[a-z]{3}$/iu.test(key))
		.sort(([left], [right]) => left.localeCompare(right, 'en'));
	const values = [tagged(tags, 'title'), ...entries.map(([, value]) => probeTag(value)), tagged(tags, 'handler_name')];
	const seen = new Set<string>();
	return values.filter((value): value is string => {
		if (!value || seen.has(value.toLowerCase())) {
			return false;
		}
		seen.add(value.toLowerCase());
		return true;
	});
}

/** Prefer a native stream duration while accepting Matroska's equivalent duration tag. */
function streamDurationMilliseconds(
	stream: NonNullable<ProbeDocument['streams']>[number],
): number | null {
	return durationMilliseconds(stream.duration) ?? taggedDurationMilliseconds(stream.tags);
}

/** Normalize a positive integer stream dimension. */
function dimension(value: unknown): number | null {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** Prefer measured video duration, allowing container timing for a single unmeasured video. */
export function parseMediaProbeOutput(output: string, fileSizeBytes: number): MediaProbeResult {
	let document: ProbeDocument;
	try {
		document = JSON.parse(output) as ProbeDocument;
	}
	catch {
		throw new MediaProbeError('invalid-output', 'ffprobe returned invalid media information');
	}
	const rawStreams = Array.isArray(document.streams)
		? document.streams.slice(0, MAX_PROBE_STREAMS)
		: [];
	const streams = rawStreams.flatMap<ProbedMediaStream>((stream, fallbackIndex) => {
		if (!['video', 'audio', 'subtitle'].includes(stream.codec_type ?? '')) {
			return [];
		}

		const titles = streamTitles(stream.tags);
		return [{
			index: Number.isInteger(stream.index) && stream.index! >= 0 ? stream.index! : fallbackIndex,
			type: stream.codec_type as ProbedMediaStream['type'],
			codec: typeof stream.codec_name === 'string' ? stream.codec_name.slice(0, 64) : null,
			durationMilliseconds: streamDurationMilliseconds(stream),
			startMilliseconds: stream.start_time != null && Number.isFinite(Number(stream.start_time))
				? Math.round(Number(stream.start_time) * 1_000) : null,
			isAttachedPicture: disposition(stream.disposition?.attached_pic),
			width: stream.codec_type === 'video' ? dimension(stream.width) : null,
			height: stream.codec_type === 'video' ? dimension(stream.height) : null,
			channels: stream.codec_type === 'audio' ? dimension(stream.channels) : null,
			language: tagged(stream.tags, 'language')?.toLocaleLowerCase('en-US') ?? null,
			title: titles[0] ?? null,
			titleAliases: titles,
			isAudioDescription: disposition(stream.disposition?.visual_impaired),
			isDefault: disposition(stream.disposition?.default),
			isForced: disposition(stream.disposition?.forced),
			isHearingImpaired: disposition(stream.disposition?.hearing_impaired),
			isCommentary: disposition(stream.disposition?.comment),
		}];
	});
	const videoStreams = streams.filter((stream) => stream.type === 'video' && !stream.isAttachedPicture);
	if (videoStreams.length === 0) {
		throw new MediaProbeError('missing-video', 'Media file has no usable video stream');
	}

	const primaryVideo = primaryVideoStream(videoStreams)!;
	const videoDuration = primaryVideo.durationMilliseconds;

	// Container timing is only a fallback; never attribute it to an unmeasured stream.
	const measuredDuration = videoDuration ?? (videoStreams.length === 1
		&& document.streams!.length <= MAX_PROBE_STREAMS
		? durationMilliseconds(document.format?.duration) : null);
	if (measuredDuration === null) {
		throw new MediaProbeError('missing-duration', 'Media file has no usable video or eligible container duration');
	}

	const rawChapters = Array.isArray(document.chapters) ? document.chapters : [];
	return {
		durationMilliseconds: measuredDuration,
		chapters: normalizeMediaChapters(rawChapters.slice(0, MAX_MID_ROLL_POINTS).filter(chapter => chapter && typeof chapter === 'object').map(chapter => ({
			startSeconds: chapter.start_time, finishSeconds: chapter.end_time, title: tagged(chapter.tags, 'title'),
		})), measuredDuration / 1_000),
		chapterLimitExceeded: chapterInputExceedsLimit(rawChapters),
		fileSizeBytes,
		container: typeof document.format?.format_name === 'string'
			? document.format.format_name.slice(0, 128)
			: null,
		streams,
		resolution: primaryVideo?.width && primaryVideo.height
			? { width: primaryVideo.width, height: primaryVideo.height }
			: null,
		tags: Object.fromEntries(
			['title', 'artist', 'album_artist', 'album', 'track', 'disc', 'date', 'year', 'genre']
				.flatMap((name) => {
					const value = tagged(document.format?.tags, name);
					return value ? [[name, value]] : [];
				}),
		),
	};
}

/**
 * Inspect media through a bounded set of ffprobe child processes. The service verifies descriptor-safe
 * executable support, enforces concurrency and timeouts, normalizes playback facts, and exposes probe
 * availability through readiness state. Optional FFmpeg tail inspection shares the same queue and
 * is cancelled with the service.
 */
export class MediaProbe {
	private readonly tailAbort = new AbortController();
	private active = 0;
	private readonly waiters: Array<() => void> = [];
	private readonly children = new Set<ChildProcess>();
	private state: MediaProbeHealth = { status: 'starting' };
	private closing = false;

	constructor(
		private readonly executable: string,
		private readonly concurrency: number,
		private readonly timeoutMs: number,
		private readonly logger?: Pick<Logger, 'warn'>,
		private readonly resourcePressure?: ResourcePressureCoordinator,
	) {}

	/** Maximum number of media files the scanner should inspect in parallel. */
	get concurrencyLimit(): number {
		return this.concurrency;
	}

	/** Check whether the configured ffprobe executable can start. */
	async start(): Promise<void> {
		try {
			await this.run(['-version']);
			const protocols = await this.run(['-hide_banner', '-protocols']);
			if (!supportsDescriptorInput(protocols)) {
				throw new MediaProbeError(
					'executable-unavailable',
					'ffprobe does not support seekable descriptor input',
				);
			}

			this.state = { status: 'ready' };
		}
		catch (error) {
			this.state = {
				status: 'degraded',
				detail: error instanceof MediaProbeError
					? `${error.message}; new or changed media cannot be scheduled`
					: 'ffprobe is unavailable; new or changed media cannot be scheduled',
			};
			this.logger?.warn({ error }, 'ffprobe availability check failed');
		}
	}

	/** Return current probe-service readiness without starting a subprocess. */
	health(): MediaProbeHealth {
		return this.closing ? { status: 'stopping' } : this.state;
	}

	/** Inspect one validated regular media file through an inherited descriptor. */
	async probe(scanRoot: string, file: string, signal?: AbortSignal): Promise<MediaProbeResult> {
		if (this.state.status !== 'ready') {
			throw new MediaProbeError('executable-unavailable', 'ffprobe is unavailable');
		}

		await this.acquire(signal);
		try {
			signal?.throwIfAborted();
			const source = await openSourceFile(scanRoot, file);
			try {
				const { output, omittedChapters } = await this.readMediaFacts(scanRoot, file, source, signal);
				const result = parseMediaProbeOutput(output, source.stat.size);
				if (omittedChapters) {
					result.chapters = [];
					result.chapterLimitExceeded = true;
				}
				this.state = { status: 'ready' };
				return result;
			}
			catch (error) {
				if (
					error instanceof MediaProbeError
					&& ['resource-exhausted', 'executable-unavailable'].includes(error.code)
				) {
					this.state = {
						status: 'degraded',
						detail: `${error.message}; new or changed media cannot be scheduled`,
					};
				}
				throw error;
			}
			finally {
				await source.handle.close();
			}
		}
		finally {
			this.release();
		}
	}

	/** Keep the output cap on every attempt and reopen the same file before reducing requested fields. */
	private async readMediaFacts(root: string, file: string, source: OpenedSourceFile, signal?: AbortSignal): Promise<{ output: string; omittedChapters: boolean }> {
		for (const [attempt, fields] of PROBE_FIELD_ATTEMPTS.entries()) {
			if (signal?.aborted) {
				throw new MediaProbeError('cancelled', 'Media probe was cancelled');
			}

			// Child reads share the descriptor offset, so each retry needs a fresh descriptor.
			const input = attempt === 0 ? source : await openSourceFile(root, file);
			try {
				if (input !== source && (input.stat.dev !== source.stat.dev || input.stat.ino !== source.stat.ino
					|| input.stat.size !== source.stat.size || input.stat.mtimeMs !== source.stat.mtimeMs)) {
					throw new MediaProbeError('probe-failed', 'Media file changed between probe attempts');
				}

				const output = await this.run(['-v', 'error', '-show_entries', fields, '-of', 'json',
					'-fd', String(MEDIA_INPUT_DESCRIPTOR), 'fd:'], signal, input.handle.fd);
				return { output, omittedChapters: attempt > 0 };
			}
			catch (error) {
				if (!(error instanceof ProbeOutputLimitError)) {
					throw error;
				}
			}
			finally {
				if (input !== source) {
					await input.handle.close();
				}
			}
		}
		throw new ProbeOutputLimitError();
	}

	/** Share the bounded probe queue with full-frame tail inspection during background scans. */
	async inspectTail(root: string, file: string, target: BlackTailTarget, signal?: AbortSignal) {
		await this.acquire(signal);
		try {
			return await inspectBlackTail(root, file, target, AbortSignal.any([
				this.tailAbort.signal, ...(signal ? [signal] : []),
			]));
		}
		finally {
			this.release();
		}
	}

	/** Stop accepting work, cancel tail inspection, and terminate every active ffprobe process. */
	async close(): Promise<void> {
		this.tailAbort.abort();
		this.closing = true;
		this.state = { status: 'stopping' };
		for (const child of this.children) {
			child.kill('SIGKILL');
		}
		this.waiters.splice(0).forEach((resume) => resume());
	}

	/** Acquire one bounded probe slot with cancellation while queued. */
	private async acquire(signal?: AbortSignal): Promise<void> {
		if (this.closing) {
			throw new MediaProbeError('cancelled', 'Media probing has stopped');
		}

		if (this.active < this.concurrency) {
			this.active += 1;
			return;
		}

		await new Promise<void>((resolve, reject) => {
			const resume = (): void => {
				signal?.removeEventListener('abort', cancel);
				if (this.closing || signal?.aborted) {
					reject(new MediaProbeError('cancelled', 'Media probe was cancelled'));
					return;
				}

				this.active += 1;
				resolve();
			};
			const cancel = (): void => {
				const index = this.waiters.indexOf(resume);
				if (index >= 0) {
					this.waiters.splice(index, 1);
				}
				reject(new MediaProbeError('cancelled', 'Media probe was cancelled'));
			};
			this.waiters.push(resume);
			signal?.addEventListener('abort', cancel, { once: true });
		});
	}

	/** Release one probe slot and resume the oldest queued operation. */
	private release(): void {
		this.active = Math.max(0, this.active - 1);
		this.waiters.shift()?.();
	}

	/** Run one bounded ffprobe command and return its standard output. */
	private run(args: string[], signal?: AbortSignal, inheritedFd?: number): Promise<string> {
		const operation = () => this.runOnce(args, signal, inheritedFd);
		return this.resourcePressure
			? this.resourcePressure.runEssential('ffprobe process launch', operation)
			: operation();
	}

	/** Start one bounded ffprobe child without applying resource-pressure retries. */
	private runOnce(args: string[], signal?: AbortSignal, inheritedFd?: number): Promise<string> {
		return new Promise((resolve, reject) => {
			// Refuse new child processes after shutdown or caller cancellation.
			if (this.closing || signal?.aborted) {
				reject(new MediaProbeError('cancelled', 'Media probe was cancelled'));
				return;
			}

			const stdio: ['ignore', 'pipe', 'pipe', 'ignore', number | 'ignore'] = [
				'ignore',
				'pipe',
				'pipe',
				'ignore',
				inheritedFd ?? 'ignore',
			];
			let child: ChildProcess;
			try {
				child = spawn(this.executable, args, { stdio });
			}
			catch (error) {
				reject(processLaunchError(error));
				return;
			}
			this.children.add(child);

			// Centralize completion so every path releases timers, listeners, and ownership.
			let stdout = Buffer.alloc(0);
			let stderr = Buffer.alloc(0);
			let settled = false;
			let stopped: MediaProbeError | undefined;
			let force: NodeJS.Timeout | undefined;
			const finish = (error?: MediaProbeError): void => {
				if (settled) {
					return;
				}

				settled = true;
				clearTimeout(timeout);
				clearTimeout(force);
				signal?.removeEventListener('abort', cancel);
				this.children.delete(child);
				if (error) {
					reject(error);
				}
				else {
					resolve(stdout.toString('utf8'));
				}
			};
			const stop = (error: MediaProbeError): void => {
				if (settled || stopped) {
					return;
				}
				stopped = error;
				child.kill('SIGTERM');
				force = setTimeout(() => child.kill('SIGKILL'), 1_000);
				force.unref();
			};
			const cancel = (): void => stop(new MediaProbeError('cancelled', 'Media probe was cancelled'));
			const timeout = setTimeout(
				() => stop(new MediaProbeError('timed-out', 'Media probe exceeded its time limit')),
				this.timeoutMs,
			);
			timeout.unref();

			// Bound both output streams and translate child lifecycle events into probe errors.
			child.stdout!.on('data', (chunk: Buffer) => {
				if (settled || stopped) {
					return;
				}
				stdout = Buffer.concat([stdout, chunk]);
				if (stdout.length > MAX_PROBE_OUTPUT_BYTES) {
					stop(new ProbeOutputLimitError());
				}
			});
			child.stderr!.on('data', (chunk: Buffer) => {
				if (stderr.length < MAX_PROBE_OUTPUT_BYTES) {
					stderr = Buffer.concat([stderr, chunk]).subarray(0, MAX_PROBE_OUTPUT_BYTES);
				}
			});
			child.once('error', (error) => {
				finish(processLaunchError(error));
			});
			child.once('close', (code) => {
				finish(
					stopped ?? (code === 0
						? undefined
						: new MediaProbeError('probe-failed', 'ffprobe could not read the media file')),
				);
			});
			signal?.addEventListener('abort', cancel, { once: true });
		});
	}
}
