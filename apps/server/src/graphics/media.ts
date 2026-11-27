import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { runGraphicsProcess } from './assets.js';

/** Maximum on-disk size of one generated lossless graphics snapshot. */
export const MAX_PREPARED_GRAPHICS_BYTES = 128 * 1024 * 1024;

/** Render a still or a single alpha-preserving animation cycle before publishing the snapshot. */
export async function writeGraphicsMedia(
	destination: string,
	source: string,
	animated: boolean,
	ffmpeg: string,
	filter?: string,
	alphaDecoder?: 'libvpx' | 'libvpx-vp9',
): Promise<void> {
	await mkdir(path.dirname(destination), { recursive: true });
	const temporary = `${destination}.${randomUUID()}`;
	try {
		await runGraphicsProcess(ffmpeg, [
			'-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-filter_threads', '1', '-threads', '2', '-noautorotate',
			...(/\.(gif|apng)$/i.test(source) ? ['-ignore_loop', '1'] : []),
			...(alphaDecoder ? ['-c:v:0', alphaDecoder] : []), '-i', source,
			'-map', '0:v:0', '-an', '-sn', '-dn', ...(filter ? ['-vf', filter] : []),
			...(animated ? ['-t', '60', '-fs', String(MAX_PREPARED_GRAPHICS_BYTES), '-fps_mode', 'passthrough', '-c:v', 'ffv1', '-pix_fmt', 'bgra', '-f', 'matroska']
				: ['-frames:v', '1', '-c:v', 'png', '-f', 'image2']), '-threads', '2', temporary,
		], { timeout: 15_000, maxBuffer: 64 * 1024 });
		const { size } = await stat(temporary);
		if (!size || size >= MAX_PREPARED_GRAPHICS_BYTES) {
			throw new Error('The prepared graphics asset is empty or exceeds the 128 MiB limit');
		}
		await rename(temporary, destination);
	}
	finally {
		await rm(temporary, { force: true });
	}
}
