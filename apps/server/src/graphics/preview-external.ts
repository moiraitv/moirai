import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type { ExternalMediaSourceType } from '@moirai/shared';
import type { ExternalMediaService } from '../media/external-media-service.js';
import { externalHttpMediaInput } from '../media/external-media-url.js';
import { externalFileRevision, externalMediaWorkerUrl } from '../playback/external-media-reference.js';
import { runGraphicsProcess } from './assets.js';
import { GraphicsPreviewFailure } from './preview-diagnostics.js';

/** Bound DNS, stream startup, and decoding of the one frame. */
const frameTimeoutMs = 10_000;

/** The private transport used to open saved external Programs. */
export type GraphicsExternalPreview = Pick<ExternalMediaService, 'origin' | 'secret' | 'source' | 'rtspSource'>;

/** Capture one bounded frame via the same signed HTTP transport or pinned RTSP peer as playout. */
export async function captureExternalGraphicsFrame(
	service: GraphicsExternalPreview,
	programId: string,
	type: ExternalMediaSourceType,
	offsetMs: number,
	ffmpeg: string,
	destination: string,
	cancel?: AbortSignal,
): Promise<void> {
	const deadline = AbortSignal.timeout(frameTimeoutMs);
	const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline;
	try {
		signal.throwIfAborted();
		const source = type === 'hls-live' ? null : await service.source(programId, type);
		if (type !== 'hls-live' && !source) {
			throw new GraphicsPreviewFailure('source', 'external_source_missing', 'This external feed Program has no source URL.');
		}
		const itemId = `preview:${randomUUID()}`;
		const revision = type === 'http-file' ? externalFileRevision(service.secret, source!.href) : undefined;
		const expires = Date.now() + frameTimeoutMs;
		const uri = type === 'rtsp-live' ? await service.rtspSource(source!, signal)
			: externalMediaWorkerUrl(service.origin, service.secret, programId, type, itemId, expires, revision);
		const input = type === 'rtsp-live' ? ['-protocol_whitelist', 'rtp,rtsp,udp,tcp,tls,crypto']
			: externalHttpMediaInput(type);
		const seek = type === 'http-file' && offsetMs > 0 ? ['-ss', `${offsetMs}ms`] : [];
		const liveEdge = type === 'hls-live' ? ['-live_start_index', '-1'] : [];

		// Keep upstream addresses and temporary capabilities out of FFmpeg reports.
		const env = { ...process.env };
		delete env.FFREPORT;
		await runGraphicsProcess(ffmpeg, [
			'-v', 'error', '-nostdin', '-max_pixels', '33554432', ...input, ...seek, ...liveEdge, '-i', uri,
			'-map', '0:V:0', '-frames:v', '1', '-an', '-sn', '-dn', '-c:v', 'png', '-compression_level', '1', '-update', '1', destination,
		], { env, signal, timeout: frameTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 });
		if (!(await stat(destination)).size) {
			throw new Error('The capture is empty');
		}
	}
	catch (error) {
		if (error instanceof GraphicsPreviewFailure) {
			throw error;
		}
		if (deadline.aborted) {
			throw new GraphicsPreviewFailure('source', 'external_frame_timeout', 'The external feed did not deliver a preview frame in time. Check the feed and retry.', 503);
		}
		const failure = error as { code?: string; syscall?: string } | null;
		if (failure?.code === 'ENOENT' && failure.syscall?.startsWith('spawn ')) {
			throw new GraphicsPreviewFailure('source', 'missing_tool', 'FFmpeg could not be found. Check the channel’s FFmpeg setting and retry.', 503);
		}
		throw new GraphicsPreviewFailure('source', 'external_frame_unavailable', 'Could not capture a frame from the external feed. Check that it is reachable and delivering video.');
	}
}
