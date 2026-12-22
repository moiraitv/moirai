import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { externalMediaAddresses, externalMediaUrl, isPrivateExternalAddress, pinnedExternalLookup } from './external-media-url.js';

/** Budget for DNS through response headers, and a separate idle limit for media reads. */
export const EXTERNAL_MEDIA_NETWORK_TIMEOUT_MS = 8_000;
/** Limit how far a packed-audio timestamp and first frame header can extend. */
const MAX_PACKED_AUDIO_PREFIX_BYTES = 64 * 1_024;

/** Report upstream authorization failures without exposing provider content. */
export class ExternalMediaAuthorizationError extends Error {}

/** Scope operator-supplied weather headers to an admitted connection and exact origin. */
interface ExternalRequestOptions {
	forwardStatus: boolean;
	onRedirect?(): void;
	headers?: Record<string, string>;
	requirePrivate?: boolean;
}

/** Spend one connection budget on DNS, connection attempts, and response headers. */
async function requestExternalMedia(url: URL, allowPrivate: boolean, signal: AbortSignal, range?: string, options?: ExternalRequestOptions): Promise<{
	response: IncomingMessage; peer: string | undefined;
}> {
	const timeout = new AbortController();
	const deadline = setTimeout(() => timeout.abort(new Error('Source connection timed out')), EXTERNAL_MEDIA_NETWORK_TIMEOUT_MS);
	const connection = AbortSignal.any([signal, timeout.signal]);
	try {
		const addresses = await externalMediaAddresses(url, allowPrivate, connection);
		connection.throwIfAborted();
		if (options?.requirePrivate && addresses.some(({ address }) => !isPrivateExternalAddress(address))) {
			throw new Error('Plain HTTP requires a LAN destination');
		}
		const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
		return await new Promise<{ response: IncomingMessage; peer: string | undefined }>((resolve, reject) => {
			// Node forwards the address-family selection option to the underlying TCP or TLS socket.
			const requestOptions: RequestOptions & { autoSelectFamily: boolean } = {
				signal: connection, agent: false, autoSelectFamily: true,
				lookup: pinnedExternalLookup(addresses),
				headers: { ...options?.headers, 'accept-encoding': 'identity', ...(range ? { range } : {}) },
			};
			const request = send(url, requestOptions, response => resolve({ response, peer: response.socket.remoteAddress }));
			request.setTimeout(EXTERNAL_MEDIA_NETWORK_TIMEOUT_MS, () => request.destroy(new Error('Source timed out')));
			request.once('error', reject);
			request.end();
		});
	}
	finally {
		clearTimeout(deadline);
	}
}

/** Open a validated HTTP media request without delegating redirects or DNS to FFmpeg. */
export async function openExternalMedia(
	initial: URL,
	allowedOrigin: string | null,
	signal: AbortSignal,
	range?: string,
	options?: ExternalRequestOptions,
): Promise<{ url: URL; response: IncomingMessage; privateOrigin: string | null }> {
	let url = initial;
	let privateOrigin = allowedOrigin;
	for (let redirects = 0; ; redirects += 1) {
		const { response, peer } = await requestExternalMedia(url, url.origin === privateOrigin, signal, range, options);
		privateOrigin = peer && isPrivateExternalAddress(peer) ? url.origin : null;
		if ([200, 206, 416].includes(response.statusCode ?? 0)) {
			return { url, response, privateOrigin };
		}

		const status = response.statusCode ?? 0;
		const redirected = [301, 302, 303, 307, 308].includes(status);
		if (options?.forwardStatus && !redirected) {
			return { url, response, privateOrigin };
		}

		const location = response.headers.location;
		response.destroy();
		if (status === 401 || status === 403) {
			throw new ExternalMediaAuthorizationError('External media authorization expired');
		}
		if (!location || !redirected || redirects >= 4) {
			throw new Error('Source returned an unsuccessful response');
		}
		const next = externalMediaUrl(new URL(location, url).href, 'http-file');
		if (next.origin !== url.origin) {
			throw new Error('Source redirected to a different origin');
		}
		options?.onRedirect?.();
		url = next;
	}
}

/** Read a playlist within a strict byte budget before passing it to the parser. */
export async function externalPlaylistText(response: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of response as AsyncIterable<Buffer>) {
		bytes += chunk.length;
		if (bytes > 512 * 1_024) {
			throw new Error('Source playlist exceeds its size limit');
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString('utf8');
}

/** Locate the first audio frame after a complete, bounded ID3v2 header. */
function packedAudioOffset(data: Buffer): number | null {
	if (data.length < 10 || (data[3] !== 3 && data[3] !== 4)) {
		return null;
	}
	let size = 0;
	for (const byte of data.subarray(6, 10)) {
		if (byte >= 0x80) {
			return null;
		}
		size = size * 128 + byte;
	}
	const footerSize = data[3] === 4 && (data[5]! & 0x10) ? 10 : 0;
	const offset = 10 + size + footerSize;
	return offset + 2 <= MAX_PACKED_AUDIO_PREFIX_BYTES ? offset : null;
}

/** Check the first packed-audio frame without buffering more than the header budget. */
function packedAudioHeader(data: Buffer, offset: number): boolean | number {
	if (data.length < offset + 2) {
		return offset + 2;
	}
	const first = data[offset];
	const second = data[offset + 1]!;
	if (first === 0xff && (second & 0xf6) === 0xf0) {
		return true; // ADTS AAC
	}
	if (first === 0xff && (second & 0xe6) === 0xe2 && (second & 0x18) !== 0x08) {
		// MPEG Layer III must specify a valid bitrate index and sample rate.
		if (offset + 3 > MAX_PACKED_AUDIO_PREFIX_BYTES) {
			return false;
		}
		return data.length < offset + 3 ? offset + 3
			: (data[offset + 2]! >> 4) !== 15 && (data[offset + 2]! & 0x0c) !== 0x0c;
	}
	if (first === 0x0b && second === 0x77 && offset + 6 <= MAX_PACKED_AUDIO_PREFIX_BYTES) {
		// AC-3 and E-AC-3 share the sync word and use bitstream IDs up to 16.
		return data.length < offset + 6 ? offset + 6 : (data[offset + 5]! >> 3) <= 16;
	}
	return false;
}

/** Identify supported containers or return the byte count needed to inspect tagged audio. */
function inspectMediaHeader(data: Buffer, segment: boolean): boolean | number {
	if (segment && /^\uFEFF?WEBVTT[\t \r\n]/u.test(data.toString('utf8', 0, 10))) {
		return true;
	}
	if (data.length < 8) {
		return false;
	}
	if (segment && data.toString('latin1', 0, 3) === 'ID3') {
		const offset = packedAudioOffset(data);
		return offset !== null && packedAudioHeader(data, offset);
	}

	const box = data.toString('ascii', 4, 8);
	const transportStream = data[0] === 0x47 && data[188] === 0x47;
	const audio = segment && data[0] === 0xff && (data[1]! & 0xf6) === 0xf0;
	return transportStream || audio || ['ftyp', 'styp', 'moof', 'moov', 'sidx', 'mdat'].includes(box)
		|| (!segment && data.readUInt32BE(0) === 0x1a45dfa3);
}

/** Reject playlists or documents disguised as video before any bytes reach the worker. */
export async function* externalMediaBytes(response: IncomingMessage, offsetZero: boolean, segment: boolean, onValidated?: () => void): AsyncGenerator<Buffer> {
	let chunks: Buffer[] = [];
	let bytes = 0;
	let required = 189;
	let checked = !offsetZero;
	for await (const chunk of response as AsyncIterable<Buffer>) {
		if (checked) {
			yield chunk;
			continue;
		}
		chunks.push(chunk);
		bytes += chunk.length;
		if (bytes < required) {
			continue;
		}

		const prefix = Buffer.concat(chunks, bytes);
		const result = inspectMediaHeader(prefix, segment);
		if (typeof result === 'number') {
			chunks = [prefix];
			required = result;
			continue;
		}
		if (!result) {
			throw new Error('Unsupported source media container');
		}
		checked = true;
		onValidated?.();
		chunks = [];
		yield prefix;
	}
	if (!checked) {
		const prefix = Buffer.concat(chunks, bytes);
		if (inspectMediaHeader(prefix, segment) !== true) {
			throw new Error('Unsupported source media container');
		}
		onValidated?.();
		yield prefix;
	}
}
