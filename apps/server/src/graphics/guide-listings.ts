import { Temporal } from '@js-temporal/polyfill';
import { MAX_GRAPHICS_UPCOMING, type GuideEntry, type GuideOccurrence, type TimelineSegment } from '@moirai/shared';
import { recoverGuideOccurrences } from '../guide/occurrences.js';
import { projectGuideEntriesForSlots, type GuideSlot } from '../guide/projection.js';
import { playoutItemStarts } from '../playback/playout-output.js';
import type { MaterializedSegmentRecord } from '../repository/contracts.js';
import type { Repository } from '../repository/index.js';
import type { GraphicsTimingCommit } from './timing-bounds.js';
import { resolveProgramSchedule } from '../scheduling/direct-program-templates.js';

/** Broadcast days admitted to one graphics preparation pass. */
export interface GraphicsListingWindow {
	startDate: string;
	days: number;
	rows?: MaterializedSegmentRecord[];
	commit?: GraphicsTimingCommit | null | undefined;
	recoveredOccurrences?: GuideOccurrence[] | undefined;
}

/** Index a projected entry without repeatedly parsing its interval. */
export interface TimedGraphicsListing {
	entry: GuideEntry;
	start: number;
	finish: number;
}

/** Recover older commits using only the templates and direct assignments owned by this channel. */
async function recoverGraphicsGuide(
	repository: Repository,
	channelId: string,
	timeZone: string,
	window: GraphicsListingWindow,
	start: string,
	finish: string,
	hasTime: () => boolean,
): Promise<{ occurrences: GuideOccurrence[]; slots: GuideSlot[] }> {
	const schedule = await repository.getChannelSchedule(channelId);
	if (!schedule || !hasTime()) {
		return { occurrences: [], slots: [] };
	}
	const layers = schedule.layers ?? [];
	const templateIds = new Set([schedule.defaultTemplateId, ...layers.map(layer => layer.templateId)].filter(id => typeof id === 'string'));
	const templates = await repository.listScheduleTemplates([...templateIds]);
	const slots = templates.flatMap(template => template.slots.flatMap(slot => slot.guide?.mode === 'block'
		? [{ templateId: template.id, id: slot.id, guide: slot.guide }] : []));
	if (!slots.length || !hasTime()) {
		return { occurrences: [], slots: [] };
	}

	const directIds = new Set([schedule.defaultProgramId, ...layers.map(layer => layer.programId)].filter(id => typeof id === 'string'));
	const [rows, programs] = await Promise.all([
		window.rows ?? repository.listMaterializedTimelineSegments(start, finish, channelId),
		repository.guideProgramsForIds([...directIds]),
	]);
	if (!hasTime()) {
		return { occurrences: [], slots: [] };
	}
	const resolved = resolveProgramSchedule(channelId, schedule, templates, programs);
	return {
		occurrences: recoverGuideOccurrences({ ...schedule, ...resolved.schedule }, resolved.templates, rows, window.startDate, window.days, timeZone),
		slots,
	};
}

/** Check whether an occurrence could contribute a listing to the projected window. */
function intersects(start: string | null, finish: string | null, rangeStart: number, rangeFinish: number): boolean {
	return start !== null && finish !== null && Date.parse(start) < Date.parse(finish)
		&& Date.parse(start) < rangeFinish && Date.parse(finish) > rangeStart;
}

/** Reuse the Guide's committed occurrence data and legacy recovery for this channel only. */
export async function graphicsGuideListings(
	repository: Repository,
	channelId: string,
	segments: TimelineSegment[],
	timeZone: string,
	window: GraphicsListingWindow,
	hasTime: () => boolean,
): Promise<TimedGraphicsListing[]> {
	const day = Temporal.PlainDate.from(window.startDate);
	const start = day.toZonedDateTime(timeZone).toInstant().toString();
	const finish = day.add({ days: window.days }).toZonedDateTime(timeZone).toInstant().toString();
	const status = window.commit === undefined ? await repository.getTimelineMaterialization(channelId) : window.commit;
	if (!hasTime()) {
		return [];
	}

	// Modern commits already identify the slots to look up. Only older commits need schedule recovery.
	const committed = window.recoveredOccurrences ?? status?.guideOccurrences ?? [];
	const legacy = window.recoveredOccurrences === undefined && status && !committed.length && !status.pendingSince
		? await recoverGraphicsGuide(repository, channelId, timeZone, window, start, finish, hasTime) : undefined;
	if (!hasTime()) {
		return [];
	}
	const rangeStart = Date.parse(start);
	const rangeFinish = Date.parse(finish);
	const occurrences = (legacy?.occurrences ?? committed).filter(occurrence =>
		intersects(occurrence.start, occurrence.finish, rangeStart, rangeFinish)
		|| intersects(occurrence.actualStart, occurrence.actualFinish, rangeStart, rangeFinish));
	const slots = legacy?.slots ?? (occurrences.length
		? await repository.guideBlockSlotsForIds([...new Set(occurrences.map(occurrence => occurrence.slotId))]) : []);
	if (!hasTime()) {
		return [];
	}

	// Blank titles need names only for blocks that actually appear in this channel's window.
	const bySlot = new Map(slots.map(slot => [slot.id, slot]));
	const nameIds = new Set<string>();
	for (const occurrence of occurrences) {
		const slot = bySlot.get(occurrence.slotId);
		if (!occurrence.programId || slot?.templateId !== occurrence.templateId || slot.guide?.mode !== 'block' || slot.guide.title.trim()) {
			continue;
		}
		const scheduled = slot.guide.boundary === 'scheduled';
		if (intersects(scheduled ? occurrence.start : occurrence.actualStart, scheduled ? occurrence.finish : occurrence.actualFinish, rangeStart, rangeFinish)) {
			nameIds.add(occurrence.programId);
		}
	}
	const programs = nameIds.size ? await repository.guideProgramsForIds([...nameIds]) : [];
	if (!hasTime()) {
		return [];
	}
	return projectGuideEntriesForSlots(channelId, segments, occurrences, slots, start, finish, new Map(programs.map(program => [program.id, program.name])))
		.map(entry => ({ entry, start: Date.parse(entry.start), finish: Date.parse(entry.finish) }))
		.filter(listing => listing.start < rangeFinish);
}

/** Pick the visible listing and bounded chronological lookahead at the requested instant. */
export function graphicsListingsAt(listings: TimedGraphicsListing[], at: number): { now: GuideEntry | null; upcoming: GuideEntry[] } {
	let first = 0;
	let last = listings.length;
	while (first < last) {
		const middle = Math.floor((first + last) / 2);
		if (listings[middle]!.start <= at) {
			first = middle + 1;
		}
		else {
			last = middle;
		}
	}
	const current = listings[first - 1];
	return {
		now: current && at < current.finish ? current.entry : null,
		upcoming: listings.slice(first, first + MAX_GRAPHICS_UPCOMING).map(({ entry }) => entry),
	};
}

/** Sample physical parts and daily clips at the exact times used by the playout documents. */
export function graphicsPlayoutStarts(segment: TimelineSegment, timeZone: string, window: GraphicsListingWindow): number[] {
	const startDay = Temporal.PlainDate.from(window.startDate);
	const endDay = startDay.add({ days: window.days });
	const start = Temporal.Instant.from(segment.start).toZonedDateTimeISO(timeZone).toPlainDate();
	const finish = Temporal.Instant.from(segment.finish).toZonedDateTimeISO(timeZone).toPlainDate();
	let day = Temporal.PlainDate.compare(start, startDay) < 0 ? startDay : start;
	const starts: number[] = [];
	while (Temporal.PlainDate.compare(day, endDay) < 0 && Temporal.PlainDate.compare(day, finish) <= 0) {
		const next = day.add({ days: 1 });
		starts.push(...playoutItemStarts(segment, day.toZonedDateTime(timeZone).toInstant(), next.toZonedDateTime(timeZone).toInstant()));
		day = next;
	}
	return starts;
}
