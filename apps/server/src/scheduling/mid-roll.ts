import { retainedMarkerSpans, type MarkerRange } from './marker-spans.js';
import { TimelineMaterializationLimitError } from './limits.js';
import { fillerBudgetShortfall, planFiller } from './filler-plan.js';
import type { FillerSettings, SegmentTransitions } from '@moirai/shared';
import { MAX_TIMELINE_SEGMENTS, MAX_MID_ROLL_POINTS, matchesMidRollPredicate, type ResolvedMidRollConfig, type SchedulableMedia,
	type SelectionStateRecord } from '@moirai/shared';
import { addIssue, type SelectionContext } from './selection.js';
import type { RecordedTimelineIssue } from './timeline-issues.js';
import { durationMilliseconds, spanDurationMilliseconds } from '@moirai/shared';

/** One source span and only the cursor changes caused by this span's selection. */
export interface AiringSpan {
	media: SchedulableMedia;
	role: 'primary' | 'filler';
	fillerPresetId?: string | undefined;
	fillerStage?: 'pre-roll' | 'mid-roll' | 'post-roll' | undefined;
	programId: string;
	programAncestry?: string[] | undefined;
	sequenceEntryPath?: string[] | undefined;
	sourceStartSeconds: number;
	sourceFinishSeconds: number;
	truncated: boolean;
	stateDelta: SelectionStateRecord[];
	markerStart?: boolean;
	markerFinish?: boolean;
	fillerStart?: boolean;
	fillerFinish?: boolean;
}

/** Speculative expansion discarded on fit rejection and committed only after acceptance. */
export interface AiringPlan {
	spans: AiringSpan[];
	durationSeconds: number;
	issues: RecordedTimelineIssue[];
	skipTransitions?: SegmentTransitions;
}

/** Choose natural interior boundaries, or timed points when no usable chapters exist. */
function breakPoints(media: SchedulableMedia, interval: number): Array<{ point: number; title: string }> {
	const duration = durationMilliseconds(media.durationSeconds!) / 1_000;
	const chapters = new Map<number, string>();
	for (const chapter of media.chapters ?? []) {
		const point = durationMilliseconds(chapter.finishSeconds) / 1_000;
		if (Number.isFinite(point) && point > 0 && point < duration) {
			chapters.set(point, chapter.title);
		}
	}
	if (chapters.size > 0) {
		return [...chapters].sort(([left], [right]) => left - right).slice(0, MAX_MID_ROLL_POINTS)
			.map(([point, title]) => ({ point, title }));
	}

	const result: Array<{ point: number; title: string }> = [];
	for (let point = interval; point < duration && result.length < MAX_MID_ROLL_POINTS; point += interval) {
		result.push({ point, title: '' });
	}
	return result;
}

/** Map sorted source cut points to elapsed playable time and discard cuts at or inside skips. */
function retainedBreakPoints(
	candidates: ReturnType<typeof breakPoints>,
	retained: MarkerRange[],
): Array<{ point: number; title: string; elapsedMs: number }> {
	const points: Array<{ point: number; title: string; elapsedMs: number }> = [];
	let completedMs = 0;
	let spanIndex = 0;
	for (const candidate of candidates) {
		let span = retained[spanIndex];
		while (span && candidate.point >= span.end) {
			completedMs += spanDurationMilliseconds(span.start, span.end);
			span = retained[++spanIndex];
		}
		if (!span) {
			break;
		}
		if (candidate.point > span.start) {
			points.push({ ...candidate, elapsedMs: completedMs + spanDurationMilliseconds(span.start, candidate.point) });
		}
	}
	return points;
}

/** Expand one primary candidate with pre/mid/post stages using isolated filler state and diagnostics. */
export function planAiring(
	media: SchedulableMedia,
	primaryProgramId: string,
	config: ResolvedMidRollConfig | null,
	sourceState: Map<string, SelectionStateRecord>,
	sourceContext: SelectionContext,
	fillerConsumerKey: string,
	timeZone = 'UTC',
	rolls: { pre?: FillerSettings & { programId: string; consumerKey: string; presetId?: string }; post?: FillerSettings & { programId: string; consumerKey: string; presetId?: string }; seed?: string } = {},
	markers: MarkerRange[] = [],
): AiringPlan {
	const context: SelectionContext = { ...sourceContext, mediaDuration: undefined,
		issues: [], issueKeys: new Set(), issueIndex: new Map(), blockedPrograms: new Set(sourceContext.blockedPrograms) };
	let state = sourceState;
	const spans: AiringSpan[] = [];
	let elapsedMilliseconds = 0;
	const appendPrimary = (start: number, finish: number): void => {
		if (finish > start) {
			const previous = spans.at(-1);
			if (previous?.role === 'primary' && previous.sourceFinishSeconds === start) {
				previous.sourceFinishSeconds = finish;
				elapsedMilliseconds += spanDurationMilliseconds(start, finish);
				return;
			}
			if (spans.length >= MAX_TIMELINE_SEGMENTS) {
				throw new TimelineMaterializationLimitError(MAX_TIMELINE_SEGMENTS);
			}
			spans.push({ media, role: 'primary', programId: primaryProgramId, sourceStartSeconds: start,
				sourceFinishSeconds: finish, truncated: false, stateDelta: [] });
			elapsedMilliseconds += spanDurationMilliseconds(start, finish);
		}
	};
	const retained = retainedMarkerSpans(media.durationSeconds!, markers);
	const points = config ? retainedBreakPoints(breakPoints(media, config.fallbackIntervalSeconds), retained) : [];
	if (config && (media.chapterLimitExceeded || (media.chapters?.length ?? 0) > MAX_MID_ROLL_POINTS
		|| (!media.chapters?.length && media.durationSeconds! / config.fallbackIntervalSeconds > MAX_MID_ROLL_POINTS + 1))) {
		addIssue(context, { code: 'mid-roll-points-limited', message: 'Mid-roll break points were limited to 256 for this item.',
			programId: primaryProgramId, mediaItemId: media.id });
	}

	// Evaluate conditions on retained footage before placing filler at the original source offsets.
	const totalMs = retained.reduce((sum, span) => sum + spanDurationMilliseconds(span.start, span.end), 0);
	let matchedPoints = 0;
	let lastPointMs = 0;
	const accepted: number[] = [];
	for (const [index, { point, title, elapsedMs }] of points.entries()) {
		const match = matchesMidRollPredicate(config!.predicate, { total_points: points.length, matched_points: matchedPoints,
			total_duration: totalMs / 1_000, total_progress: elapsedMs / totalMs,
			remaining_duration: (totalMs - elapsedMs) / 1_000, point: elapsedMs / 1_000, num: index + 1,
			last_mid_filler: (elapsedMs - lastPointMs) / 1_000, title });
		if (match) {
			accepted.push(point);
			matchedPoints += 1;
			lastPointMs = elapsedMs;
		}
	}

	// Expand each stage at its actual clock position using isolated selection state.
	const insert = (settings: FillerSettings & { programId: string; presetId?: string }, key: string, point: string, stage: NonNullable<AiringSpan['fillerStage']>): void => {
		const start = new Date(Date.parse(sourceContext.selectionStart) + elapsedMilliseconds).toISOString();
		const result = planFiller(
			settings.programId,
			settings.budget,
			state,
			{ ...context, selectionStart: start },
			key,
			timeZone,
			`${rolls.seed ?? ''}:${key}:${sourceContext.selectionStart}:${media.id}:${point}`,
			Infinity,
			undefined,
			MAX_TIMELINE_SEGMENTS - spans.length,
		);
		for (const span of result.spans) {
			span.fillerStage = stage;
			span.fillerPresetId = settings.presetId;
			spans.push(span);
		}
		const head = result.spans[0];
		const tail = result.spans.at(-1);
		if (head && tail) {
			head.fillerStart = true;
			tail.fillerFinish = true;
		}
		state = result.state;
		elapsedMilliseconds += durationMilliseconds(result.durationSeconds);
		if (fillerBudgetShortfall(result.initialProgress, result.progress, context.fillerShortfallWarningThresholdPercent)) {
			addIssue(context, { code: 'mid-roll-shortfall', message: 'Filler could not supply the requested break budget. Content resumes immediately.',
				programId: settings.programId, mediaItemId: media.id,
				occurrence: { start, finish: null, boundaryOrigin: context.boundaryOrigin } });
		}
	};
	if (rolls.pre) {
		insert(rolls.pre, rolls.pre.consumerKey, 'pre', 'pre-roll');
	}
	let pointIndex = 0;
	for (const span of retained) {
		let sourceStart = span.start;
		while (pointIndex < accepted.length && accepted[pointIndex]! < span.end) {
			const point = accepted[pointIndex++]!;
			appendPrimary(sourceStart, point);
			sourceStart = point;
			insert(config!, fillerConsumerKey, String(point), 'mid-roll');
		}
		appendPrimary(sourceStart, span.end);
	}
	if (rolls.post) {
		insert(rolls.post, rolls.post.consumerKey, 'post', 'post-roll');
	}
	if (markers.length) {
		const duration = durationMilliseconds(media.durationSeconds!) / 1_000;
		const starts = new Set(retained.filter(span => span.start > 0).map(span => span.start));
		const finishes = new Set(retained.filter(span => span.end < duration).map(span => span.end));
		for (const span of spans) {
			if (span.role === 'primary') {
				span.markerStart = starts.has(span.sourceStartSeconds);
				span.markerFinish = finishes.has(span.sourceFinishSeconds);
			}
		}
	}
	return { spans, durationSeconds: elapsedMilliseconds / 1_000, issues: context.issues };
}
