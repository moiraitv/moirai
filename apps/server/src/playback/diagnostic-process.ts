import { accessSync, constants, closeSync, ftruncateSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';

/** Remove credentials and local playback capabilities without hiding ordinary source addresses. */
export function redactPlaybackDiagnostic(message: string, truncated = false): string {
	// Match the whole URL so nested addresses are handled as part of the source URL.
	return message.replace(/(?:(?<=\\n)|\b)(?:https?|rtsps?):\/\/[^\s"\\<>]+|(?:(?<=\\n)|(?<![^\s"'(]))\/api\/v1\/internal\/[^\s"\\<>]+/giu, (address, offset: number) => {
		if (/^rtsps?:\/\//iu.test(address)) {
			if (truncated && offset + address.length === message.length) {
				address = address.replace(/^(rtsps?:\/\/)[^/?#@]*$/iu, '$1[redacted]');
			}
			return address
				.replace(/^(rtsps?:\/\/)[^/?#]*@/iu, '$1[redacted]@')
				.replace(/\?.*$/u, '?[redacted]');
		}

		const route = address.replace(/^http:\/\/127\.0\.0\.1:\d+(?=\/)/u, '');
		if (/^\/api\/v1\/internal\/(?:media|external-media\/(?:resolve|index\.m3u8|file))\?/u.test(route)) {
			return address.replace(/([?&]sig=)[\w-]*/gu, '$1[Redacted]');
		}

		return address
			.replace(/^(http:\/\/127\.0\.0\.1:\d+\/(?:clock|weather)\/)[\w.-]+/u, '$1[redacted]')
			.replace(/^((?:http:\/\/127\.0\.0\.1:\d+)?\/api\/v1\/internal\/external-media\/resource\/)[\w.-]+/u, '$1[redacted]');
	});
}

/**
 * Limit FFmpeg's audio/video synchronization queue for Moirai's live HLS input. The default
 * ten-second lead can exhaust the source playlist before the first output segment is ready.
 * Preserve Next's explicit hardware-specific limits and leave other inputs alone.
 */
function limitLiveHlsBuffer(args: string[]): void {
	const shortest = args.indexOf('-shortest');
	const input = args.indexOf('-i');
	if (shortest < 0 || input < 0 || args.includes('-shortest_buf_duration')) {
		return;
	}

	if (/^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/internal\/external-media\/index\.m3u8\?/u.test(args[input + 1] ?? '')) {
		args.splice(shortest + 1, 0, '-shortest_buf_duration', '1');
	}
}

/** Resolve a configured executable as a shell-free PATH lookup before replacing the launcher. */
function executablePath(executable: string): string {
	if (executable.includes(path.sep)) {
		return path.resolve(executable);
	}
	for (const folder of (process.env.PATH ?? '').split(path.delimiter)) {
		const candidate = path.resolve(folder, executable);
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) {
				return candidate;
			}
		}
		catch {
			// Continue with the next PATH entry.
		}
	}
	throw new Error('Configured playback binary could not be found');
}

/** Sanitize Next's generated subtitle immediately before FFmpeg renders the diagnostic card. */
function sanitizeFallbackCard(filename: string): void {
	let file: number;
	try {
		file = openSync(filename, constants.O_RDWR | constants.O_NOFOLLOW);
	}
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return;
		}
		throw error;
	}
	try {
		const text = readFileSync(file, 'utf8');
		const sanitized = redactPlaybackDiagnostic(text);
		if (sanitized !== text) {
			const replacement = Buffer.from(sanitized);
			if (writeSync(file, replacement, 0, replacement.length, 0) !== replacement.length) {
				throw new Error('Could not sanitize the playback error card');
			}
			ftruncateSync(file, replacement.length);
		}
	}
	finally {
		closeSync(file);
	}
}

/** Preserve FFmpeg's native process lifecycle and omit reports only for argv containing credentials. */
export function runDiagnosticProcess(executable: string, fallbackCard?: string): void {
	const args = process.argv.slice(2);
	limitLiveHlsBuffer(args);
	const env = { ...process.env };
	if (fallbackCard && args.some(argument => argument.includes('subtitles=') && argument.includes(path.basename(fallbackCard)))) {
		sanitizeFallbackCard(fallbackCard);
	}
	if (env.FFREPORT !== undefined && args.some(argument => redactPlaybackDiagnostic(argument) !== argument)) {
		delete env.FFREPORT;
	}

	const target = executablePath(executable);
	process.execve!(target, [target, ...args], env);
}
