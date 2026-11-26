import type { ScheduleGuide, TimelineSegment } from '@moirai/shared';

/** Keep this much future playout ready, rounded outward to complete items. */
export const PLAYOUT_RUNWAY_MS = 2 * 60 * 60_000;
/** Refill with an hour still available to absorb delayed background work. */
export const PLAYOUT_REFILL_MS = PLAYOUT_RUNWAY_MS / 2;
/** Allow a warm tune with enough coverage for startup and a background refill retry. */
export const PLAYOUT_TUNE_RUNWAY_MS = 5 * 60_000;
/** Next may still select a recent item, even after its wall-clock finish. */
export const PLAYOUT_READER_GRACE_MS = 5 * 60_000;

/** The wall-clock range to cover with complete, selectable Next items. */
export interface PlayoutWindow {
	start: number;
	finish: number;
}

/** Keep the original segment boundaries for source offsets and graphics timing. */
export function intersectsPlayout(segment: TimelineSegment, window: PlayoutWindow): boolean {
	return Date.parse(segment.start) < window.finish && Date.parse(segment.finish) > window.start;
}

/** Restrict asset preparation to segments that can appear in the rolling documents. */
export function guideForPlayout(guide: ScheduleGuide, window?: PlayoutWindow): ScheduleGuide {
	if (!window) {
		return guide;
	}
	return { ...guide, channels: guide.channels.map(entry => ({ ...entry, preview: {
		...entry.preview, segments: entry.preview.segments.filter(segment => intersectsPlayout(segment, window)),
	} })) };
}

/** Identify physical parts without renumbering tracks or changing their source offsets. */
export function playoutPartIndexes(segment: TimelineSegment, window?: PlayoutWindow): Set<number> | undefined {
	if (!window || !segment.playbackParts?.length) {
		return undefined;
	}
	const start = Date.parse(segment.start);
	const sourceOffset = Math.round(segment.sourceStartSeconds * 1_000);
	const lower = Math.max(start, window.start);
	const upper = Math.min(Date.parse(segment.finish), window.finish);
	const selected = new Set<number>();
	let at = start - sourceOffset;
	for (const [index, part] of segment.playbackParts.entries()) {
		const end = at + Math.round(part.durationSeconds * 1_000);
		if (at < upper && end > lower && end > at) {
			selected.add(index);
		}
		at = end;
	}
	return selected;
}
