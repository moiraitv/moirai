import { durationMilliseconds, type GraphicsMarkerTiming, type TimelineSegment } from '@moirai/shared';
import type { Repository } from '../repository/index.js';
import type { MarkerRange, ScheduleMarkers } from '../scheduling/marker-spans.js';

/** Only indexed items can own detected markers. */
export function graphicsMarkerMediaId(segment: Pick<TimelineSegment, 'role' | 'externalSourceType' | 'mediaItemId'>): string | undefined {
	return segment.role === 'dead-air' || segment.externalSourceType ? undefined : segment.mediaItemId ?? undefined;
}

/** Group the retained pieces of each primary airing and keep filler timing local to its own item. */
function markerAiringKey(segment: TimelineSegment): string {
	return segment.role === 'primary' && segment.airing ? `${segment.airing.id}:${segment.mediaItemId}` : segment.id;
}

/** Use the outer detected boundaries when one section has several ranges. */
function markerEdges(ranges?: MarkerRange[]): GraphicsMarkerTiming['intro'] {
	let start = Infinity;
	let end = -Infinity;
	for (const range of ranges ?? []) {
		const from = durationMilliseconds(range.start);
		const to = durationMilliseconds(range.end);
		if (from < to) {
			start = Math.min(start, from);
			end = Math.max(end, to);
		}
	}
	return start < end ? { start, end } : undefined;
}

/** Read retained source coordinates for the marked items that can appear in this publication or preview. */
export function indexGraphicsMarkerTiming(
	repository: Pick<Repository, 'introCreditMarkers'>,
	channelId: string,
	committed: TimelineSegment[],
	targets: TimelineSegment[],
	snapshot: ScheduleMarkers,
): (segment: TimelineSegment) => GraphicsMarkerTiming | undefined {
	const byAiring = new Map<string, { target: TimelineSegment; edges: Pick<GraphicsMarkerTiming, 'intro' | 'credits'>;
		pieces: Map<string, Pick<TimelineSegment, 'sourceStartSeconds' | 'start' | 'finish'>> }>();
	for (const target of targets) {
		const key = markerAiringKey(target);
		const id = graphicsMarkerMediaId(target);
		if (!id || byAiring.has(key)) {
			continue;
		}
		const intro = markerEdges(snapshot[id]?.intro);
		const credits = markerEdges(snapshot[id]?.credits);
		if (intro || credits) {
			byAiring.set(key, { target, edges: { ...(intro && { intro }), ...(credits && { credits }) }, pieces: new Map([[target.id, target]]) });
		}
	}
	if (!byAiring.size) {
		return () => undefined;
	}

	// Use the full committed read before recovering airings that straddle its date boundaries.
	for (const segment of committed) {
		byAiring.get(markerAiringKey(segment))?.pieces.set(segment.id, segment);
	}
	const incomplete = new Set<string>();
	for (const { target, pieces } of byAiring.values()) {
		const airing = target.role === 'primary' ? target.airing : undefined;
		if (!airing) {
			continue;
		}
		const start = Date.parse(airing.primaryStart ?? airing.start);
		const finish = Date.parse(airing.primaryFinish ?? airing.finish);
		const observed = [...pieces.values()];
		const hasStart = !airing.primaryStart && pieces.has(airing.primarySegmentId)
			|| observed.some(segment => Date.parse(segment.start) <= start);
		const hasFinish = observed.some(segment => Date.parse(segment.finish) >= finish);
		if (!hasStart || !hasFinish) {
			incomplete.add(airing.id);
		}
	}
	if (incomplete.size) {
		const recovered = repository.introCreditMarkers.timelineSpans(channelId, [...incomplete]);
		for (const segment of recovered) {
			byAiring.get(`${segment.airingId}:${segment.mediaItemId}`)?.pieces.set(segment.id, segment);
		}
	}

	const indexed = new Map<string, GraphicsMarkerTiming>();
	for (const [key, { edges, pieces }] of byAiring) {
		const spans = [...pieces.values()].map(segment => ({ sourceStart: durationMilliseconds(segment.sourceStartSeconds),
			start: Date.parse(segment.start), finish: Date.parse(segment.finish) })).sort((left, right) => left.start - right.start);
		indexed.set(key, { ...edges, spans });
	}
	return segment => indexed.get(markerAiringKey(segment));
}
