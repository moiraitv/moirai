import { durationMilliseconds, type SchedulableMedia } from '@moirai/shared';
import type { EffectiveIntroCreditSkipping } from './skipping-policy.js';

/** The independently selectable marker types, in playback order. */
export const MARKER_KINDS = ['intro', 'credits'] as const;

/** One portion of the primary source that can be skipped. */
export type MarkerKind = typeof MARKER_KINDS[number];

/** A half-open source interval measured in seconds. */
export interface MarkerRange { start: number; end: number }

/** Resolved marker types per item. An empty list is a cached no-marker result. */
export type ScheduleMarkers = Record<string, Partial<Record<MarkerKind, MarkerRange[]>>>;

/** Report only content the slot can trim, using stable episode and film identities. */
export function markerEligible(media: Pick<SchedulableMedia, 'kind' | 'durationSeconds' | 'episodeNumber' | 'episodeEndNumber'>): boolean {
	return Boolean(media.durationSeconds && (media.kind === 'movie' || (media.kind === 'episode'
		&& (media.episodeEndNumber == null || media.episodeEndNumber === media.episodeNumber))));
}

/** Read enabled ranges for a candidate and record the unresolved types for background work. */
export function selectedMarkerRanges(
	media: SchedulableMedia,
	policy: EffectiveIntroCreditSkipping,
	markers?: ScheduleMarkers,
	request?: (id: string, kind: MarkerKind) => void,
): MarkerRange[] {
	if (!markerEligible(media)) {
		return [];
	}
	const ranges: MarkerRange[] = [];
	for (const kind of MARKER_KINDS) {
		if (!policy[kind]) {
			continue;
		}
		const resolved = markers?.[media.id]?.[kind];
		if (resolved) {
			ranges.push(...resolved);
		}
		else {
			request?.(media.id, kind);
		}
	}
	return ranges;
}

/** Subtract valid skip ranges at the scheduler's millisecond precision, preserving playable content. */
export function retainedMarkerSpans(duration: number, markers: MarkerRange[]): MarkerRange[] {
	const end = durationMilliseconds(duration) / 1_000;
	const cuts = markers.map(range => ({
		start: durationMilliseconds(range.start) / 1_000, end: durationMilliseconds(range.end) / 1_000,
	})).filter(range => range.start >= 0 && range.start < range.end && range.end <= end)
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const retained: MarkerRange[] = [];
	let cursor = 0;
	for (const cut of cuts) {
		if (cut.start > cursor) {
			retained.push({ start: cursor, end: cut.start });
		}
		cursor = Math.max(cursor, cut.end);
	}
	if (cursor < end) {
		retained.push({ start: cursor, end });
	}
	return retained.length ? retained : [{ start: 0, end }];
}

/** Cap speculative lookups per generation so large libraries cannot monopolize marker work. */
export const MAX_MARKER_DEMAND = 128;

/** An unresolved marker needed by a selected or fit-tested primary candidate. */
export interface MarkerDemand { id: string; kind: MarkerKind }

/** Queue marker work through the application owner and report new usable results. */
export type MarkerRequests = (demand: MarkerDemand[], waitMs: number, stopWaiting?: AbortSignal) => Promise<boolean>;
