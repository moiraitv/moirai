import { Temporal } from '@js-temporal/polyfill';
import type { ScheduleTemplate, ScheduleSlot, SegmentTransitions, SelectionStateRecord, TimelineAiring, TimelineSegment } from '@moirai/shared';
import type { AiringPlan, AiringSpan } from './mid-roll.js';
import { changedStateRecords, type SelectionResult } from './selection.js';
import { segment, stableSegmentId } from './timeline-segment.js';
import { durationMilliseconds, spanDurationMilliseconds } from '@moirai/shared';

/** Owned cursor state and output sink receiving only accepted airing spans. */
export interface AiringCommitContext {
	channelId: string;
	state: Map<string, SelectionStateRecord>;
	appendSegment: (segment: TimelineSegment, delta: SelectionStateRecord[]) => void;
}

/** Track primary frames within a grouped airing, omitting any inserted bookends. */
function groupedAiring(spans: AiringSpan[], id: string, start: Temporal.Instant, finish: Temporal.Instant): TimelineAiring {
	const available = finish.epochMilliseconds - start.epochMilliseconds;
	let elapsed = 0;
	let first: number | undefined;
	let scheduledEnd = 0;
	let naturalEnd = 0;
	for (const span of spans) {
		const end = elapsed + spanDurationMilliseconds(span.sourceStartSeconds, span.sourceFinishSeconds);
		if (span.role === 'primary') {
			if (elapsed < available && end > elapsed) {
				first ??= elapsed;
				scheduledEnd = Math.min(end, available);
			}
			naturalEnd = end;
		}
		elapsed = end;
	}

	return {
		id, primarySegmentId: id, start: start.toString(), finish: finish.toString(), truncated: available < naturalEnd,
		...(first === undefined ? {} : {
			primaryStart: start.add({ milliseconds: first }).toString(),
			primaryFinish: start.add({ milliseconds: scheduledEnd }).toString(),
		}),
	};
}

/** Commit an accepted airing, charging primary state once and filler state only when emitted. */
export function commitAiring(
	context: AiringCommitContext,
	selected: SelectionResult,
	plan: AiringPlan | null,
	start: Temporal.Instant,
	finish: Temporal.Instant,
	template: ScheduleTemplate,
	slot: ScheduleSlot,
	layerId: string | null,
	fillerTransitions: SegmentTransitions | undefined,
): void {
	const spans: AiringSpan[] = plan?.spans ?? [{ media: selected.media, role: 'primary' as const, programId: slot.programId!,
		sourceStartSeconds: 0, sourceFinishSeconds: selected.media.durationSeconds!, truncated: false, stateDelta: [] }];
	const anchorId = stableSegmentId([context.channelId, slot.id, 'primary', selected.media.id, start.toString()]);
	const airing = (spans.length > 1 || spans.some(span => span.role === 'filler')) ? groupedAiring(spans, anchorId, start, finish) : null;
	let spanStart = start;
	let committedPrimary = false;
	const primaryDelta = changedStateRecords(context.state, selected.state);
	for (const span of spans) {
		if (Temporal.Instant.compare(spanStart, finish) >= 0) {
			break;
		}
		const naturalEnd = spanStart.add({ milliseconds: spanDurationMilliseconds(span.sourceStartSeconds, span.sourceFinishSeconds) });
		const spanEnd = Temporal.Instant.compare(naturalEnd, finish) > 0 ? finish : naturalEnd;
		const startEdge = span.markerStart && plan?.skipTransitions ? { skip: plan.skipTransitions }
			: span.fillerStart && fillerTransitions ? { filler: fillerTransitions } : undefined;
		const fillerEndsHere = span.role === 'filler' && (span.fillerFinish || spanEnd.epochMilliseconds === finish.epochMilliseconds);
		const finishEdge = spanEnd === naturalEnd && span.markerFinish && plan?.skipTransitions ? { skip: plan.skipTransitions }
			: fillerEndsHere && fillerTransitions ? { filler: fillerTransitions } : undefined;
		const entry = segment({ channelId: context.channelId, templateId: template.id, slotId: slot.id,
			scheduleLayerId: layerId, role: span.role, fillerStage: span.fillerStage, fillerPresetId: span.fillerPresetId, programId: span.programId, mediaItemId: span.media.id,
			title: span.media.title, playbackPath: span.media.playbackPath,
			playbackParts: span.media.playbackParts ?? [{ playbackPath: span.media.playbackPath, durationSeconds: span.media.durationSeconds! }],
			start: spanStart, finish: spanEnd, sourceStartSeconds: span.sourceStartSeconds,
			sourceFinishSeconds: (durationMilliseconds(span.sourceStartSeconds) + (spanEnd.epochMilliseconds - spanStart.epochMilliseconds)) / 1_000,
			truncated: span.truncated || Temporal.Instant.compare(spanEnd, naturalEnd) < 0, airing,
			programAncestry: span.role === 'primary' ? selected.programAncestry : span.programAncestry,
			sequenceEntryPath: span.role === 'primary' ? selected.sequenceEntryPath : span.sequenceEntryPath,
			...(startEdge || finishEdge ? { transitionEdges: { start: startEdge, finish: finishEdge } } : {}),
		});
		const firstPrimary = span.role === 'primary' && !committedPrimary;
		const delta = firstPrimary ? primaryDelta : span.stateDelta;
		if (firstPrimary) {
			entry.id = anchorId;
			committedPrimary = true;
		}
		context.appendSegment(entry, delta);
		for (const record of delta) {
			context.state.set(record.consumerKey, record);
		}
		spanStart = spanEnd;
	}
}
