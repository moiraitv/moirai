import type { GraphicsTimingBounds, GuideOccurrence, TimelineSegment } from '@moirai/shared';
import { Temporal } from '@js-temporal/polyfill';
import { indexActualOccurrences, recoverGuideOccurrences } from '../guide/occurrences.js';
import type { TimelineMaterializationRecord } from '../repository/contracts.js';
import type { Repository } from '../repository/index.js';
import { resolveProgramSchedule } from '../scheduling/direct-program-templates.js';
import type { GraphicsListingWindow } from './guide-listings.js';

/** The occurrence and generated coverage used by timeline readers. */
export type GraphicsTimingCommit = Pick<TimelineMaterializationRecord, 'guideOccurrences' | 'continuationAt' | 'pendingSince'>;

/** Resolve legacy commits with no occurrence records using the channel's existing guide recovery. */
export async function recoverGraphicsSlotOccurrences(repository: Repository, channelId: string, commit: GraphicsTimingCommit, timeZone: string, window: GraphicsListingWindow): Promise<GuideOccurrence[]> {
	if (commit.pendingSince) {
		return [];
	}
	const schedule = await repository.getChannelSchedule(channelId);
	if (!schedule) {
		return [];
	}
	const layers = schedule.layers ?? [];
	const templateIds = [schedule.defaultTemplateId, ...layers.map(layer => layer.templateId)].filter(id => typeof id === 'string');
	const programIds = [schedule.defaultProgramId, ...layers.map(layer => layer.programId)].filter(id => typeof id === 'string');
	const day = Temporal.PlainDate.from(window.startDate);
	const start = day.toZonedDateTime(timeZone).toInstant().toString();
	const finish = day.add({ days: window.days }).toZonedDateTime(timeZone).toInstant().toString();
	const [templates, programs, rows] = await Promise.all([
		templateIds.length ? repository.listScheduleTemplates([...new Set(templateIds)]) : [],
		programIds.length ? repository.guideProgramsForIds([...new Set(programIds)]) : [],
		// The normal playout read omits checkpoints. Legacy recovery needs them for early starts.
		window.rows ?? repository.listMaterializedTimelineSegments(start, finish, channelId),
	]);
	const resolved = resolveProgramSchedule(channelId, schedule, templates, programs);
	return recoverGuideOccurrences({ ...schedule, ...resolved.schedule }, resolved.templates, rows, window.startDate, window.days, timeZone);
}

/** Accumulate observed primary spans without assuming either edge was read. */
type ObservedBounds = { start: number; finish: number };

/** Extend an observed range over another primary span. */
function observe(index: Map<string, ObservedBounds>, id: string, start: number, finish: number): void {
	const previous = index.get(id);
	index.set(id, previous ? { start: Math.min(start, previous.start), finish: Math.max(finish, previous.finish) } : { start, finish });
}

/** Index the original committed intervals before trimming the rolling playout window. */
export function indexGraphicsTiming(segments: TimelineSegment[], commit?: GraphicsTimingCommit | null, occurrences = commit?.guideOccurrences ?? []): (segment: TimelineSegment) => GraphicsTimingBounds {
	const occurrenceFor = indexActualOccurrences(occurrences);
	const occurrenceBySegment = new Map<string, GuideOccurrence>();
	const airingBounds = new Map<string, ObservedBounds>();
	const airingAnchors = new Set<string>();
	const occurrenceBounds = new Map<string, ObservedBounds>();
	const storedOccurrences = Boolean(commit?.guideOccurrences?.length);
	let coverageStart = Infinity;
	let coverageFinish = -Infinity;

	for (const segment of segments) {
		const start = Date.parse(segment.start);
		const finish = Date.parse(segment.finish);
		coverageStart = Math.min(coverageStart, start);
		coverageFinish = Math.max(coverageFinish, finish);
		if (segment.role !== 'primary') {
			continue;
		}
		if (segment.airing && (!segment.airing.primaryStart || !segment.airing.primaryFinish)) {
			observe(airingBounds, segment.airing.id, start, finish);
			if (segment.id === segment.airing.primarySegmentId) {
				airingAnchors.add(segment.airing.id);
			}
		}
		const occurrence = occurrenceFor(segment);
		if (occurrence) {
			occurrenceBySegment.set(segment.id, occurrence);
			observe(occurrenceBounds, occurrence.id, start, finish);
		}
	}

	return segment => {
		if (segment.role === 'dead-air') {
			return {};
		}
		const { airing } = segment;
		let item: GraphicsTimingBounds['item'];
		if (segment.role !== 'primary' || !airing) {
			item = { start: Date.parse(segment.start), finish: Date.parse(segment.finish) };
		}
		else if (airing.primaryStart && airing.primaryFinish) {
			item = { start: Date.parse(airing.primaryStart), finish: Date.parse(airing.primaryFinish) };
		}
		else {
			const observed = airingBounds.get(airing.id);
			if (observed && coverageFinish >= Date.parse(airing.finish)) {
				const hasStart = coverageStart <= Date.parse(airing.start) || airingAnchors.has(airing.id);
				item = { ...(hasStart ? { start: observed.start } : { observedStart: observed.start }), finish: observed.finish };
			}
		}

		const occurrence = occurrenceBySegment.get(segment.id);
		if (!occurrence) {
			return { ...(item && { item }) };
		}
		const observed = occurrenceBounds.get(occurrence.id)!;
		const coversStart = coverageStart <= Date.parse(occurrence.actualStart!)
			&& (storedOccurrences || coverageStart <= Date.parse(occurrence.start));
		const coversFinish = coverageFinish >= Date.parse(occurrence.actualFinish!)
			&& (storedOccurrences || coverageFinish >= Date.parse(occurrence.finish));
		const start = occurrence.primaryStart ? Date.parse(occurrence.primaryStart)
			: coversStart ? observed.start : undefined;
		const complete = occurrence.playbackComplete
			?? (commit !== undefined && commit !== null && Date.parse(commit.continuationAt) >= Date.parse(occurrence.finish));
		const finish = complete && occurrence.primaryFinish ? Date.parse(occurrence.primaryFinish)
			: complete && coversFinish ? observed.finish : undefined;
		return {
			...(item && { item }),
			slot: { ...(start === undefined ? { observedStart: observed.start } : { start }), ...(finish === undefined ? {} : { finish }) },
		};
	};
}
