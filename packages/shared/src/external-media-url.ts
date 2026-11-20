import ipaddr from 'ipaddr.js';
import type { ExternalMediaSourceType } from './scheduling.js';

/** Source address ranges excluded both at authoring time and after DNS resolution. */
const reservedRanges = [
	'0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '224.0.0.0/3', '100.100.100.200/32',
	'::/128', '::1/128', 'fe80::/10', 'ff00::/8', 'fd00:ec2::254/128',
].map(range => ipaddr.parseCIDR(range));

/** Check an IP literal against the source policy, including its IPv4-mapped IPv6 form. */
export function isReservedExternalAddress(host: string): boolean {
	if (!ipaddr.isValid(host)) {
		return false;
	}
	const address = ipaddr.process(host);
	return reservedRanges.some(([network, prefix]) => network.kind() === address.kind() && address.match(network, prefix));
}

/** Validate and normalize an authored URL without contacting the source. */
export function parseExternalMediaUrl(value: string, sourceType: ExternalMediaSourceType): { url: URL; error?: never } | { url?: never; error: string } {
	const rtsp = sourceType === 'rtsp-live';
	const protocols = rtsp ? ['rtsp:', 'rtsps:'] : ['http:', 'https:'];
	const invalid = rtsp ? 'Enter a valid RTSP or RTSPS source URL' : 'Enter an HTTP or HTTPS source URL without a username or password';
	try {
		const url = new URL(value);
		if (!url.hostname || !protocols.includes(url.protocol)
			|| url.hash || /[\p{Cc}\s{}\\]/u.test(value) || (!rtsp && (url.username || url.password))) {
			return { error: invalid };
		}

		// RTSP and RTSPS use non-special URL parsing. Normalize hosts before checking literals.
		const host = new URL(`http://${url.hostname}`).hostname;
		if (/(?:^|\.)localhost\.?$/u.test(host) || isReservedExternalAddress(host.replace(/^\[|\]$/gu, ''))) {
			return { error: 'The source address is reserved' };
		}
		url.hostname = host;
		return { url };
	}
	catch {
		return { error: invalid };
	}
}
