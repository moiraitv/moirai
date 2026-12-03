import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { IntroCreditMarkerSource } from '@moirai/shared';
import type { MarkerMedia } from '../../repository/intro-credit-markers.js';
import { retainedMarkerSpans, type MarkerKind, type MarkerRange } from '../../scheduling/marker-spans.js';
import { mediaProbeFingerprint } from '../media-probe.js';
import { isPathWithinRoot, mostSpecificRoot } from '../path-boundary.js';
import { openSourceFile, type OpenedSourceFile } from '../source-file.js';
import { markerChapters } from './chapters.js';

/** Analysis reads only short source windows and never uses the full file duration as a decode budget. */
const WINDOW_SECONDS = 120;
/** Normalize detector input to the sample rate used by Chromaprint. */
const FINGERPRINT_SAMPLE_RATE = 11_025;
/** Chromaprint default algorithm's approximate cadence and window center. */
const FINGERPRINT_STEP_SECONDS = 1365 / FINGERPRINT_SAMPLE_RATE;
/** Require at least twelve seconds of usable audio in a comparison. */
const MIN_MATCH_WORDS = Math.ceil(12 / FINGERPRINT_STEP_SECONDS);
/** Approximate center of the audio contributing to a default fingerprint word. */
const FINGERPRINT_CENTER_SECONDS = 1.5;
/** Credit frame dimensions and cadence chosen to bound process output and pixel work. */
const FRAME_WIDTH = 96;
/** Height used for the grayscale credit sample. */
const FRAME_HEIGHT = 54;
/** Frames per second used for detecting a sustained credit style. */
const FRAME_RATE = 2;
/** Ignore isolated bright pixels when judging how text is distributed across the frame. */
const MIN_BRIGHT_PIXELS_PER_TEXT_ROW = Math.ceil(FRAME_WIDTH * 0.04);
/** Require multiple bright bands spanning at least a quarter of the frame height. */
const MIN_CREDIT_TEXT_HEIGHT = Math.ceil(FRAME_HEIGHT / 4);
/** Require substantial evidence above the lower subtitle region. */
const SUBTITLE_REGION_START = Math.floor(FRAME_HEIGHT * 0.72);
/** Sparse highlights above subtitle-like text do not corroborate a credit card. */
const MIN_CREDIT_ROWS_ABOVE_SUBTITLES = Math.ceil(FRAME_HEIGHT / 12);

/** One bounded audio fingerprint in absolute source time. */
export interface AudioWindow { offset: number; words: number[] }

/** Local analysis result with the evidence used to locate its ranges. */
interface LocalMarkerResult {
	ranges: MarkerRange[];
	source: Extract<IntroCreditMarkerSource, `local-${string}`>;
}

/** Use unambiguous chapter names, preserving other chapters between the matched ranges. */
export function chapterMarkers(media: MarkerMedia, kind: MarkerKind): MarkerRange[] {
	const chapters = markerChapters(media);
	const label = kind === 'intro' ? /^(?:intro(?:duction)?|opening(?: (?:credits|titles|theme))?)$/iu
		: /^(?:(?:end|closing|final) credits|credits|outro)$/iu;
	const markers = chapters.filter(chapter => label.test(chapter.title))
		.map(chapter => ({ start: chapter.startSeconds, end: chapter.finishSeconds }));
	const kept = retainedMarkerSpans(media.durationSeconds!, markers);
	return kept.length === 1 && kept[0]!.start === 0 && kept[0]!.end === Math.round(media.durationSeconds! * 1_000) / 1_000
		? [] : markers;
}

/** Count differing bits in one unsigned Chromaprint word. */
function bitDistance(a: number, b: number): number {
	let bits = (a ^ b) >>> 0;
	bits -= (bits >>> 1) & 0x55555555;
	bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
	return (((bits + (bits >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Locate the strongest sustained match at any offset, accepting occasional differing words. */
export function matchAudioWindow(target: AudioWindow, peer: AudioWindow): MarkerRange | undefined {
	let bestStart = 0;
	let bestLength = MIN_MATCH_WORDS - 1;
	for (let shift = MIN_MATCH_WORDS - target.words.length; shift <= peer.words.length - MIN_MATCH_WORDS; shift++) {
		let start = Math.max(0, -shift);
		let lastMatch = start - 1;
		let matches = 0;
		const end = Math.min(target.words.length, peer.words.length - shift);
		for (let index = start; index < end; index++) {
			if (bitDistance(target.words[index]!, peer.words[index + shift]!) <= 10) {
				lastMatch = index;
				matches++;
			}
			if (index - lastMatch > 4 || index === end - 1) {
				const length = lastMatch - start + 1;
				if (length > bestLength && matches >= length * 0.8
					&& new Set(target.words.slice(start, lastMatch + 1)).size >= 16) {
					bestStart = start;
					bestLength = length;
				}
				start = index + 1;
				matches = 0;
			}
		}
	}
	if (bestLength < MIN_MATCH_WORDS) {
		return undefined;
	}
	const start = target.offset + bestStart * FINGERPRINT_STEP_SECONDS + FINGERPRINT_CENTER_SECONDS;
	return { start, end: start + bestLength * FINGERPRINT_STEP_SECONDS };
}

/** Require two distinct episodes to independently support the same part of the target audio. */
export function recurringAudioRange(matches: MarkerRange[]): MarkerRange | undefined {
	let best: MarkerRange | undefined;
	for (const [index, match] of matches.entries()) {
		for (const peer of matches.slice(index + 1)) {
			const start = Math.max(match.start, peer.start);
			const end = Math.min(match.end, peer.end);
			if (end - start >= 10 && (!best || end - start > best.end - best.start)) {
				best = { start, end };
			}
		}
	}
	return best;
}

/** Detect sustained credit text across a dark frame and preserve adjacent subtitle-only imagery. */
export function visualCreditRanges(frames: Buffer, offset: number, duration: number): MarkerRange[] {
	const ranges: MarkerRange[] = [];
	const pixels = FRAME_WIDTH * FRAME_HEIGHT;
	let start: number | undefined;
	let lastText = 0;
	const appearances = new Set<number>();

	/** Keep sustained ranges whose beginning is visible inside the sample. */
	function finishRange(): void {
		if (start !== undefined && start > 0 && lastText - start >= 12 * FRAME_RATE && appearances.size >= 4) {
			const from = offset + start / FRAME_RATE;
			const end = Math.min(duration, offset + lastText / FRAME_RATE);
			if (end > from) {
				ranges.push({ start: from, end });
			}
		}
		start = undefined;
		appearances.clear();
	}

	for (let index = 0; index * pixels < frames.length; index++) {
		const frame = frames.subarray(index * pixels, (index + 1) * pixels);
		if (frame.length !== pixels) {
			break;
		}
		let dark = 0;
		let light = 0;
		let firstTextRow = FRAME_HEIGHT;
		let lastTextRow = -1;
		let rowsAboveSubtitles = 0;
		for (let row = 0; row < FRAME_HEIGHT; row++) {
			let rowLight = 0;
			const rowEnd = (row + 1) * FRAME_WIDTH;
			for (let pixel = row * FRAME_WIDTH; pixel < rowEnd; pixel++) {
				const value = frame[pixel]!;
				dark += Number(value <= 40);
				rowLight += Number(value >= 145);
			}
			light += rowLight;
			if (rowLight >= MIN_BRIGHT_PIXELS_PER_TEXT_ROW) {
				firstTextRow = Math.min(firstTextRow, row);
				lastTextRow = row;
				rowsAboveSubtitles += Number(row < SUBTITLE_REGION_START);
			}
		}
		const darkWithText = dark > pixels * 0.8 && light > pixels * 0.002 && light < pixels * 0.16;
		const spreadText = rowsAboveSubtitles >= MIN_CREDIT_ROWS_ABOVE_SUBTITLES
			&& lastTextRow - firstTextRow + 1 >= MIN_CREDIT_TEXT_HEIGHT;
		if (darkWithText && spreadText) {
			start ??= index;
			lastText = index + 1;
			appearances.add(Math.round(light / 4));
		}
		else if (start !== undefined && (darkWithText || dark < pixels * 0.7 || index - lastText >= FRAME_RATE)) {
			finishRange();
		}
	}
	finishRange();
	return ranges;
}

/** Run a descriptor-safe decode or fingerprint command with bounded output, time and cancellation. */
async function sampleProcess(executable: string, args: string[], signal: AbortSignal, limit: number, fd?: number, input?: Buffer, timeoutMs = 15_000): Promise<Buffer | undefined> {
	signal.throwIfAborted();
	return new Promise(resolve => {
		const child = spawn(executable, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore', 'ignore', fd ?? 'ignore'] });
		const chunks: Buffer[] = [];
		let bytes = 0;
		let stopped = false;
		const stop = (): void => {
			stopped = true;
			child.kill('SIGKILL');
		};
		const timer = setTimeout(stop, timeoutMs);
		timer.unref();
		signal.addEventListener('abort', stop, { once: true });
		child.stdout!.on('data', (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > limit) {
				stop();
			}
			else {
				chunks.push(chunk);
			}
		});
		child.once('error', () => {
			stopped = true;
		});
		child.once('close', code => {
			clearTimeout(timer);
			signal.removeEventListener('abort', stop);
			resolve(!stopped && code === 0 ? Buffer.concat(chunks, bytes) : undefined);
		});
		if (input) {
			const stdin = child.stdin as Writable;
			stdin.on('error', () => undefined);
			stdin.end(input);
		}
	});
}

/** Indexed file identity and its trusted root for descriptor-based analysis. */
interface LocalMarkerSource { root: string; file: string; fingerprint: string }

/** Locate the indexed scan file or a media-server file under a saved local mapping. */
export function localMarkerSource(media: MarkerMedia, roots: readonly string[]): LocalMarkerSource | undefined {
	if (media.multipartStatus !== 'none') {
		return undefined;
	}
	if (media.scanRoot) {
		if (!media.probeFingerprint || !media.relativePath || path.isAbsolute(media.relativePath)) {
			return undefined;
		}
		const root = path.resolve(media.scanRoot);
		const file = path.resolve(root, media.relativePath);
		return isPathWithinRoot(root, file) ? { root, file, fingerprint: media.probeFingerprint } : undefined;
	}

	const fingerprint = media.mappedFileFingerprint ?? media.probeFingerprint;
	const root = fingerprint && path.isAbsolute(media.playbackPath) && mostSpecificRoot(media.playbackPath, roots);
	return root && fingerprint ? { root, file: media.playbackPath, fingerprint } : undefined;
}

/** Open only the indexed file under its trusted root. The caller owns a matching descriptor. */
async function openMarkerSource(input: LocalMarkerSource): Promise<OpenedSourceFile | undefined> {
	const source = await openSourceFile(input.root, input.file);
	if (mediaProbeFingerprint(source.stat) === input.fingerprint) {
		return source;
	}
	await source.handle.close();
	return undefined;
}

/** Decode the intended indexed source and discard results if its identity changes during the operation. */
async function decode(ffmpeg: string, media: MarkerMedia, input: LocalMarkerSource, offset: number, limit: number, output: string[], signal: AbortSignal, timeoutMs?: number): Promise<Buffer | undefined> {
	if (!media.durationSeconds) {
		return undefined;
	}
	try {
		const source = await openMarkerSource(input);
		if (!source) {
			return undefined;
		}

		try {
			const sample = await sampleProcess(ffmpeg, [
				'-v', 'error', '-nostdin', '-xerror', '-protocol_whitelist', 'fd,pipe', '-threads', '1',
				'-ss', String(offset), '-fd', '4', '-i', 'fd:', '-t', String(Math.min(WINDOW_SECONDS, media.durationSeconds - offset)),
				'-filter_threads', '1', ...output, 'pipe:1',
			], signal, limit, source.handle.fd, undefined, timeoutMs);
			return mediaProbeFingerprint(await source.handle.stat({ bigint: false })) === input.fingerprint ? sample : undefined;
		}
		finally {
			await source.handle.close();
		}
	}
	catch {
		signal.throwIfAborted();
		return undefined;
	}
}

/** Reuse verified audio samples across nearby episodes while keeping decoding optional and bounded. */
export class LocalMarkerDetector {
	private readonly fingerprints = new Map<string, AudioWindow>();

	constructor(private readonly ffmpeg: string, private readonly fpcalc = 'fpcalc') {}

	/** Derive marker ranges from local evidence, preserving uncovered or ambiguous footage. */
	async detect(media: MarkerMedia, peers: MarkerMedia[], roots: readonly string[], kind: MarkerKind, signal: AbortSignal): Promise<LocalMarkerResult | undefined> {
		const chapters = chapterMarkers(media, kind);
		const input = localMarkerSource(media, roots);
		if (chapters.length || !input) {
			return { ranges: chapters, source: 'local-chapter' };
		}
		const audio = peers.length >= 2 ? await this.fingerprint(media, input, kind, signal) : undefined;
		const matches: MarkerRange[] = [];
		let usablePeers = 0;
		if (audio) {
			for (const peer of peers) {
				signal.throwIfAborted();
				const peerSource = localMarkerSource(peer, roots);
				const peerAudio = peerSource && await this.fingerprint(peer, peerSource, kind, signal);
				if (!peerAudio) {
					continue;
				}

				usablePeers++;
				const match = matchAudioWindow(audio, peerAudio);
				if (match) {
					matches.push(match);
				}
			}
		}

		const repeated = recurringAudioRange(matches);
		if (kind === 'intro') {
			if (peers.length >= 2 && usablePeers < 2) {
				return undefined;
			}
			return { ranges: repeated && repeated.end < media.durationSeconds! ? [repeated] : [], source: 'local-audio' };
		}

		const offset = Math.max(0, media.durationSeconds! - WINDOW_SECONDS);
		const frames = await decode(
			this.ffmpeg,
			media,
			input,
			offset,
			WINDOW_SECONDS * FRAME_RATE * FRAME_WIDTH * FRAME_HEIGHT,
			['-map', '0:V:0', '-an', '-sn', '-dn', '-threads:v', '1', '-vf', `fps=${FRAME_RATE},scale=${FRAME_WIDTH}:${FRAME_HEIGHT},format=gray`, '-f', 'rawvideo'],
			signal,
			30_000,
		);
		if (!frames) {
			return undefined;
		}
		const visual = visualCreditRanges(frames, offset, media.durationSeconds!);
		const ranges = repeated ? visual.map(range => range.start - repeated.start > 0 && range.start - repeated.start <= 3
			? { start: repeated.start, end: range.end } : range) : visual;
		const source = ranges.some((range, index) => range.start < visual[index]!.start) ? 'local-visual-audio' : 'local-visual';
		return { ranges, source };
	}

	/** Decode a bounded PCM window to fpcalc without passing it a catalog path. */
	private async fingerprint(media: MarkerMedia, input: LocalMarkerSource, kind: MarkerKind, signal: AbortSignal): Promise<AudioWindow | undefined> {
		const key = JSON.stringify([media.id, media.version, input.file, input.fingerprint, kind]);
		const cached = this.fingerprints.get(key);
		if (cached) {
			try {
				const source = await openMarkerSource(input);
				if (source) {
					await source.handle.close();
					return cached;
				}
			}
			catch {
				signal.throwIfAborted();
			}
			this.fingerprints.delete(key);
			return undefined;
		}
		const offset = kind === 'intro' ? 0 : Math.max(0, media.durationSeconds! - WINDOW_SECONDS);
		const maxSamples = WINDOW_SECONDS * FINGERPRINT_SAMPLE_RATE;
		// Trim after resampling so packet rounding cannot push PCM over the byte limit.
		const pcm = await decode(
			this.ffmpeg,
			media,
			input,
			offset,
			maxSamples * 2,
			['-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1',
				'-af', `aresample=${FINGERPRINT_SAMPLE_RATE},atrim=end_sample=${maxSamples}`, '-f', 's16le'],
			signal,
		);
		if (!pcm?.length) {
			return undefined;
		}
		const json = await sampleProcess(this.fpcalc, ['-raw', '-json', '-format', 's16le', '-rate', String(FINGERPRINT_SAMPLE_RATE),
			'-channels', '1', '-'], signal, 32_768, undefined, pcm);
		if (!json) {
			return undefined;
		}
		let words: unknown;
		try {
			words = JSON.parse(json.toString())?.fingerprint;
		}
		catch {
			return undefined;
		}
		if (!Array.isArray(words) || words.length < MIN_MATCH_WORDS || words.length > 1_000
			|| !words.every(word => Number.isInteger(word) && word >= 0 && word <= 0xffffffff)) {
			return undefined;
		}
		const result = { offset, words };
		if (this.fingerprints.size >= 64) {
			this.fingerprints.delete(this.fingerprints.keys().next().value!);
		}
		this.fingerprints.set(key, result);
		return result;
	}
}
