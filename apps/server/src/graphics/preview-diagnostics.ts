import type { GraphicsLayer } from '@moirai/shared';
import { storageFailureMessage } from '../operations/storage-errors.js';
import { GraphicsError } from '../repository/graphics.js';
import { GraphicsClockSizeError } from './clock.js';
import { CustomGraphicsError } from '../repository/custom-graphics.js';

/** Stage of isolated frame generation used to identify the failing operation. */
export type PreviewStage = 'assets' | 'source' | 'layers' | 'configuration' | 'next' | 'output' | 'frame' | 'cleanup';

/** Identify the failed layer by its number in the editor and its type. */
export interface PreviewLayerDiagnostic {
	number: number;
	kind: GraphicsLayer['kind'];
}

/** Retain actionable failure details without child output, command arguments, or input values. */
interface PreviewDiagnostic {
	detail: string;
	layer?: PreviewLayerDiagnostic;
	errorType?: string;
	code?: string;
	exitCode?: number;
	signal?: string;
	progressPercent?: number;
}

/** A safe editor message and the classified details for the request log. */
export class GraphicsPreviewFailure extends Error {
	constructor(
		readonly stage: PreviewStage,
		readonly reason: string,
		message: string,
		readonly statusCode: 422 | 503 = 422,
		readonly diagnostic?: PreviewDiagnostic,
	) {
		super(message);
	}
}

/** Identify the failed operation when the underlying cause has no recognized signature. */
const stageDetails: Record<PreviewStage, string> = {
	assets: 'Could not validate the graphics assets.',
	source: 'Could not prepare or inspect the selected preview video.',
	layers: 'Could not prepare a graphics layer. Check its rendering settings and any assigned asset.',
	configuration: 'Could not write or validate the temporary preview configuration.',
	next: 'Next failed while encoding the preview. Check the playback engine, FFmpeg, and input media.',
	output: 'Could not read the preview segments produced by Next.',
	frame: 'FFmpeg could not extract a still image from the preview video.',
	cleanup: 'Could not clean up the temporary preview files or stop its renderer.',
};

/** Recognize native failures without copying any portions of their diagnostic text. */
function nativeFailureDetail(text: string): string | undefined {
	if (/\b(?:no such filter|filter not found)\b/iu.test(text)) {
		return 'FFmpeg could not find a required filter. Check the installed FFmpeg build.';
	}
	if (/\b(?:unknown (?:decoder|encoder)|(?:decoder|encoder) [^\n]{0,120} not found)\b/iu.test(text)) {
		return 'FFmpeg could not find a required codec. Check the installed FFmpeg build.';
	}
	if (/\b(?:invalid data found when processing input|error (?:while )?decoding)\b/iu.test(text)) {
		return 'The renderer could not decode its input. Check whether the media or graphics asset is readable.';
	}
	if (/\bimage to composite must have same dimensions or smaller\b/iu.test(text)) {
		return 'An image exceeded its graphics canvas. Check the layer size and placement.';
	}
	if (/\b(?:permission denied|operation not permitted)\b/iu.test(text)) {
		return 'The renderer was denied access. Check permissions on the executable and its input and output files.';
	}
	return undefined;
}

/** Classify a preview exception while keeping logs and the client response free of raw diagnostics. */
export function previewFailure(stage: PreviewStage, error: unknown, layer?: PreviewLayerDiagnostic): GraphicsPreviewFailure {
	if (error instanceof GraphicsPreviewFailure) {
		return error;
	}
	if (error instanceof CustomGraphicsError) {
		const message = layer ? 'Layer ' + layer.number + '. ' + error.message : error.message;
		return new GraphicsPreviewFailure(
			stage,
			'custom_layer',
			message,
			error.statusCode === 503 ? 503 : 422,
			{ detail: error.message, ...(layer && { layer }) },
		);
	}
	const failure = (error ?? {}) as { code?: unknown; syscall?: unknown; killed?: boolean; signal?: unknown; stderr?: unknown; message?: unknown };
	const message = typeof failure.message === 'string' ? failure.message.slice(0, 2_048) : '';
	const stderr = typeof failure.stderr === 'string' ? failure.stderr.slice(-4_096)
		: Buffer.isBuffer(failure.stderr) ? failure.stderr.subarray(-4_096).toString('utf8') : '';
	const code = typeof failure.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(failure.code) ? failure.code : undefined;
	const signal = typeof failure.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/u.test(failure.signal) ? failure.signal : undefined;
	const facts = {
		...(layer ? { layer } : {}),
		...(error instanceof TypeError ? { errorType: 'TypeError' }
			: error instanceof RangeError ? { errorType: 'RangeError' }
				: error instanceof SyntaxError ? { errorType: 'SyntaxError' } : {}),
		...(code ? { code } : {}),
		...(Number.isSafeInteger(failure.code) ? { exitCode: failure.code as number } : {}),
		...(signal ? { signal } : {}),
	};

	/** Pair the safe editor message with separate details when the log can say more. */
	function report(reason: string, description: string, statusCode: 422 | 503 = 422, detail = description, progressPercent?: number): GraphicsPreviewFailure {
		return new GraphicsPreviewFailure(stage, reason, description, statusCode, {
			...facts, detail, ...(progressPercent === undefined ? {} : { progressPercent }),
		});
	}

	if (error instanceof GraphicsClockSizeError) {
		return report('clock_size', error.message);
	}
	if (stage === 'next' && (typeof failure.stderr === 'string' ? failure.stderr : stderr).includes('unsupported schema version')) {
		return report('incompatible_engine', 'The installed Next engine is incompatible. Install the Next version pinned by Moirai and retry.', 503);
	}
	if (code === 'ENOENT' && stage === 'next') {
		return report('missing_engine', 'The Next executable could not be found. Check the server’s Next executable setting and retry.', 503);
	}
	if (code === 'ENOENT' && (stage === 'configuration' || typeof failure.syscall === 'string' && failure.syscall.startsWith('spawn '))) {
		return report('missing_tool', 'A preview tool could not be found. Check the server’s FFmpeg and FFprobe settings and retry.', 503);
	}
	const rasterTimeout = stage === 'layers' ? /^timeout: (\d{1,3})% complete\b/um.exec(message) : null;
	if (rasterTimeout || code === 'ETIMEDOUT' || (failure.killed && signal === 'SIGTERM')) {
		const detail = rasterTimeout ? 'Sharp reached its time limit while rasterizing the graphics layer.'
			: stage === 'layers' ? 'Preparing the graphics layer reached the preview time limit.'
				: stage === 'next' ? 'Next reached the time limit while encoding the preview.'
					: stage === 'frame' ? 'FFmpeg reached the time limit while extracting the preview image.' : stageDetails[stage];
		return report(
			'timeout',
			'Preview generation timed out. Try again or choose a different preview position.',
			503,
			detail,
			rasterTimeout ? Math.min(100, Number(rasterTimeout[1])) : undefined,
		);
	}
	if ((stage === 'assets' && error instanceof GraphicsError) || (stage === 'layers' && code === 'ENOENT')) {
		return report('asset_unavailable', 'A graphics asset is missing or incompatible. Replace the affected media or font and retry.');
	}
	const storage = storageFailureMessage(error);
	if (storage) {
		return report('storage_unavailable', storage, 503);
	}
	return report(
		'unexpected',
		'The preview could not be generated. Try again or check the server logs.',
		422,
		nativeFailureDetail(stderr + '\n' + message) ?? stageDetails[stage],
	);
}
