import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { isReservedExternalAddress, parseExternalMediaUrl, type ExternalMediaSourceType } from '@moirai/shared';
import { SchedulingValidationError } from '../scheduling/validation.js';

/** Local-network address ranges permitted only within the explicitly configured HTTP origin. */
const privateAddresses = new BlockList();
for (const [address, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]] as const) {
	privateAddresses.addSubnet(address, prefix, 'ipv4');
}
privateAddresses.addSubnet('fc00::', 7, 'ipv6');

/** Validate URL syntax at authoring time without requiring the upstream host to be running. */
export function externalMediaUrl(value: string, sourceType: ExternalMediaSourceType): URL {
	const result = parseExternalMediaUrl(value, sourceType);
	if (!result.url) {
		throw new SchedulingValidationError(result.error);
	}
	return result.url;
}

/** Identify a LAN peer so only same-origin child requests can use its private network. */
export function isPrivateExternalAddress(address: string): boolean {
	return privateAddresses.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');
}

/** Stop awaiting the system resolver when the request budget expires. */
async function lookupExternalHost(host: string, signal: AbortSignal): Promise<LookupAddress[]> {
	const pending = lookup(host, { all: true });
	let abort!: ReturnType<typeof addAbortListener>;
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = addAbortListener(signal, () => reject(signal.reason));
	});
	try {
		return await Promise.race([pending, cancelled]);
	}
	finally {
		abort[Symbol.dispose]();
	}
}

/** Resolve once within the request budget and admit the entire answer set before connecting. */
export async function externalMediaAddresses(url: URL, allowPrivate: boolean, signal: AbortSignal): Promise<LookupAddress[]> {
	signal.throwIfAborted();
	const host = url.hostname.replace(/^\[|\]$/gu, '');
	const family = isIP(host);
	const addresses = family ? [{ address: host, family }] : await lookupExternalHost(host, signal);
	signal.throwIfAborted();
	if (!addresses.length || addresses.some(({ address }) =>
		isReservedExternalAddress(address) || (!allowPrivate && isPrivateExternalAddress(address)))) {
		throw new Error('The source destination is reserved');
	}
	return addresses;
}

/** Let Node try alternate peers using only the addresses admitted by the original lookup. */
export function pinnedExternalLookup(addresses: LookupAddress[]): LookupFunction {
	return (_hostname, options, callback) => {
		if (options.all) {
			callback(null, addresses);
		}
		else {
			const first = addresses[0]!;
			callback(null, first.address, first.family);
		}
	};
}

/** Restrict probing and preview captures to formats supported by the signed HTTP transport. */
export function externalHttpMediaInput(type: 'hls-live' | 'http-file'): string[] {
	const formats = type === 'hls-live' ? 'hls,mov,mpegts,aac,mp3,ac3,eac3,webvtt'
		: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts';
	return ['-protocol_whitelist', 'http,tcp', '-format_whitelist', formats];
}
