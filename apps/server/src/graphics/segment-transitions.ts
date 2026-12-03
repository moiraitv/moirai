import { SEGMENT_TRANSITION_MS, type SegmentTransitions, type TimelineSegment } from '@moirai/shared';

/** Index realized cuts so the same choice can decorate both adjacent segments. */
export function indexSegmentTransitions(segments: readonly TimelineSegment[]): (segment: TimelineSegment) => SegmentTransitions | undefined {
	const cuts = new Map<number, { skip: SegmentTransitions; filler: SegmentTransitions }>();
	for (const segment of segments) {
		for (const edge of ['start', 'finish'] as const) {
			const claim = segment.transitionEdges?.[edge];
			if (!claim) {
				continue;
			}
			const at = Date.parse(segment[edge]);
			const cut = cuts.get(at) ?? { skip: {}, filler: {} };
			const own = edge === 'start' ? 'enter' : 'leave';
			const adjacent = own === 'enter' ? 'leave' : 'enter';
			for (const kind of ['skip', 'filler'] as const) {
				// None owns this side just like a preset. An omitted choice leaves it open to its neighbor.
				const ownChoice = claim[kind]?.[own];
				if (ownChoice !== undefined) {
					cut[kind][own] = ownChoice;
				}
				if (cut[kind][adjacent] === undefined) {
					cut[kind][adjacent] = claim[kind]?.[adjacent];
				}
			}
			cuts.set(at, cut);
		}
	}
	if (!cuts.size) {
		return () => undefined;
	}
	return segment => {
		const start = cuts.get(Date.parse(segment.start));
		const finish = cuts.get(Date.parse(segment.finish));
		const enter = start?.skip.enter ?? start?.filler.enter;
		const leave = finish?.skip.leave ?? finish?.filler.leave;
		return enter || leave ? { enter, leave } : undefined;
	};
}

/** Use one side of Next's native opacity pulse, with the other side outside the segment. */
export function segmentTransitionTiming(segment: Pick<TimelineSegment, 'start' | 'finish'>, edge: 'enter' | 'leave', both: boolean, start: number, finish: number) {
	const from = Date.parse(segment.start);
	const to = Date.parse(segment.finish);
	const fade = Math.min(SEGMENT_TRANSITION_MS, Math.floor((to - from) / (both ? 2 : 1)));
	const before = edge === 'enter' ? from : to - fade;
	const after = before + fade;
	if (fade < 1 || before >= finish || after <= start) {
		return undefined;
	}
	return {
		boundary: edge === 'enter' ? from : to - 1,
		origin: edge === 'enter' ? from - 2 * fade : before,
		timing: { mode: 'once', phase: 0, fade, hold: fade, anchor: undefined } as const,
	};
}
