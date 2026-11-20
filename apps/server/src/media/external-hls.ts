import { parse, setOptions, stringify, type types } from 'hls-parser';
import { externalMediaUrl } from './external-media-url.js';

setOptions({ strictMode: true, silent: true });

/** Tags for encrypted, redirected, or low-latency playlists outside the proxy's contract. */
const UNSUPPORTED_HLS_TAG = /^#EXT-X-(?:DEFINE|CONTENT-STEERING|KEY|SESSION-KEY|PART(?:-INF)?|PRELOAD-HINT|RENDITION-REPORT|SKIP|PREFETCH)\s*(?=:|$)/u;
/** An explicit end of encryption has no key URI or other attributes. */
const CLEAR_HLS_KEY = /^#EXT-X-KEY\s*:\s*METHOD=NONE$/u;
/** Bound the reference count for a single media or multivariant playlist. */
export const MAX_HLS_PLAYLIST_REFERENCES = 256;
/** Bound the parser's full-manifest scans when associating renditions with each variant. */
export const MAX_HLS_VARIANTS = 64;
/** URI-bearing declarations besides standalone media and variant URI lines. */
const REFERENCE_TAG = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|MAP)\s*(?=:|$)/u;
/** Multivariant entries that each trigger a full-manifest association pass. */
const VARIANT_TAG = /^#EXT-X-(?:STREAM-INF|I-FRAME-STREAM-INF)\s*(?=:|$)/u;

/** Reject unsupported or overly complex input before invoking the HLS parser. */
function validatePlaylist(text: string): void {
	if (!text.startsWith('#EXTM3U')) {
		throw new Error('Source requires unsupported HLS extensions');
	}
	let references = 0;
	let variants = 0;
	for (const raw of text.split('\n')) {
		const line = raw.trim();
		if (UNSUPPORTED_HLS_TAG.test(line) && !CLEAR_HLS_KEY.test(line)) {
			throw new Error('Source requires unsupported HLS extensions');
		}
		references += Number(Boolean(line && (!line.startsWith('#') || REFERENCE_TAG.test(line))));
		variants += Number(VARIANT_TAG.test(line));
		if (references > MAX_HLS_PLAYLIST_REFERENCES || variants > MAX_HLS_VARIANTS) {
			throw new Error('Source playlist has too many HLS references');
		}
	}
}

/**
 * Identify a rendition by manifest attributes that survive changes to signed URLs.
 * Duplicate identities are checked against their targets by the resolved feed.
 */
function renditionIdentity(entry: types.Rendition): string {
	return JSON.stringify(['rendition', entry.type, entry.groupId, entry.name, entry.language]);
}

/** Preserve quality and group selection across changes to upstream host or token. */
function variantIdentity(entry: types.Variant): string {
	return JSON.stringify(['variant', entry.stableVariantId ?? [
		entry.isIFrameOnly, entry.bandwidth, entry.averageBandwidth, entry.codecs, entry.resolution,
		entry.frameRate, entry.videoRange,
		...[entry.audio, entry.video, entry.subtitles, entry.closedCaptions].map(group => [...new Set(group.map(item => item.groupId))].sort()),
	]]);
}

/** Logical identity used to rebind one resource on a refreshed source manifest. */
export type ExternalHlsIdentity = string;

/** Publish only rewritten standard HLS and remove optional provider-controlled metadata. */
export function rewriteExternalHls(text: string, base: URL, address: (target: URL, kind: 'playlist' | 'segment', fallbackSuffix: string, identity: ExternalHlsIdentity) => string): string {
	validatePlaylist(text);
	const playlist = parse(text);
	const unsupportedExtension = playlist.isMasterPlaylist ? playlist.contentSteering || playlist.sessionKeyList.length
		: playlist.prefetchSegments.length || playlist.renditionReports.length || playlist.skip
			|| playlist.segments.some(segment => (segment.key && segment.key.method !== 'NONE') || segment.parts.length || segment.map?.hint);
	if (playlist.defines?.length || unsupportedExtension) {
		throw new Error('Source requires unsupported HLS extensions');
	}

	const rewritten = new WeakMap<object, string>();
	const replace = (entry: { uri?: string }, kind: 'playlist' | 'segment', identity: ExternalHlsIdentity, fallbackSuffix = '.ts'): void => {
		if (!entry.uri) {
			return;
		}
		const uri = rewritten.get(entry) ?? address(externalMediaUrl(new URL(entry.uri, base).href, 'hls-live'), kind, fallbackSuffix, identity);
		rewritten.set(entry, uri);
		entry.uri = uri;
	};
	if (playlist.isMasterPlaylist) {
		playlist.sessionDataList = [];
		for (const variant of playlist.variants) {
			replace(variant, 'playlist', variantIdentity(variant));
			for (const rendition of [...variant.audio, ...variant.video, ...variant.subtitles, ...variant.closedCaptions]) {
				replace(rendition, 'playlist', renditionIdentity(rendition));
			}
		}
	}
	else {
		if (playlist.endlist || playlist.playlistType === 'VOD') {
			throw new Error('Source playlist has ended');
		}
		playlist.dateRanges = [];
		for (const segment of playlist.segments) {
			delete segment.key;
			delete segment.title;
			delete segment.dateRange;
			segment.markers = [];
			const mediaName = new URL(segment.uri, base).pathname.split('/').pop();
			const segmentIdentity = JSON.stringify(['segment', segment.mediaSequenceNumber, segment.discontinuitySequence,
				segment.duration, segment.byterange, segment.programDateTime, mediaName]);
			replace(segment, 'segment', segmentIdentity, segment.map ? '.m4s' : '.ts');
			if (segment.map) {
				const mapName = new URL(segment.map.uri, base).pathname.split('/').pop();
				replace(segment.map, 'segment', JSON.stringify(['map', segment.discontinuitySequence, segment.map.byterange, mapName]), '.mp4');
			}
		}
	}
	return stringify(playlist);
}
