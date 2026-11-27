import { createHash } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import type { ChannelSchedule, GuideOccurrence, ScheduleTemplate, TimelineSegment } from '@moirai/shared';
import { instantFor, resolveScheduleDay, type ResolvedScheduleSlot } from '../scheduling/schedule-day.js';
import type { MaterializedSegmentRecord } from '../repository/contracts.js';

/** Capture nominal identity independently of the content chosen for this occurrence. */
export function guideOccurrence(channelId: string, resolved: ResolvedScheduleSlot, date: Temporal.PlainDate, timeZone: string): GuideOccurrence {
	const start = instantFor(date, resolved.startSeconds, timeZone).toString();
	const finish = instantFor(date, resolved.endSeconds, timeZone).toString();
	const { template, slot, layerId } = resolved;
	return {
		id: createHash('sha256').update(JSON.stringify([channelId, template.id, slot.id, layerId, start, finish])).digest('hex'),
		templateId: template.id, slotId: slot.id, scheduleLayerId: layerId, programId: slot.programId,
		start, finish, actualStart: null, actualFinish: null,
	};
}

/** Retain committed history and combine resumed occurrences without changing segment ownership. */
export function mergeGuideOccurrences(previous: GuideOccurrence[], generated: GuideOccurrence[], start: string, finish: string, replaceFrom: string, retained: TimelineSegment[] = []): GuideOccurrence[] {
	const replaceAt = Date.parse(replaceFrom);
	const incoming = new Map(generated.filter((entry) => Date.parse(entry.finish) > replaceAt
		|| (entry.actualFinish !== null && Date.parse(entry.actualFinish) > replaceAt)).map((entry) => [entry.id, { ...entry }]));
	const lookup = indexActualOccurrences(previous);
	const retainedPrimary = new Map<string, { start: string; finish: string }>();
	let coverageStart = Infinity;
	for (const segment of retained) {
		coverageStart = Math.min(coverageStart, Date.parse(segment.start));
		if (segment.role !== 'primary' || Date.parse(segment.start) >= replaceAt) {
			continue;
		}
		const finish = Date.parse(segment.finish) > replaceAt ? replaceFrom : segment.finish;
		const occurrence = lookup(segment);
		if (occurrence) {
			const bounds = retainedPrimary.get(occurrence.id);
			retainedPrimary.set(occurrence.id, {
				start: !bounds || Date.parse(segment.start) < Date.parse(bounds.start) ? segment.start : bounds.start,
				finish: !bounds || Date.parse(finish) > Date.parse(bounds.finish) ? finish : bounds.finish,
			});
		}
	}

	const history: GuideOccurrence[] = [];
	for (const entry of previous) {
		const next = incoming.get(entry.id);
		const observed = retainedPrimary.get(entry.id);
		const first = entry.primaryStart ?? (entry.actualStart && coverageStart <= Date.parse(entry.actualStart) ? observed?.start : undefined);
		const last = entry.primaryFinish && Date.parse(entry.primaryFinish) <= replaceAt ? entry.primaryFinish : observed?.finish;
		if (next) {
			// Preserve a nominal start already clipped by an earlier configuration handoff.
			if (Date.parse(entry.start) > Date.parse(next.start)) {
				next.start = entry.start;
			}
			if (entry.actualStart && Date.parse(entry.actualStart) < replaceAt) {
				next.actualStart = entry.actualStart;
				next.actualFinish ??= entry.actualFinish && Date.parse(entry.actualFinish) < replaceAt ? entry.actualFinish : replaceFrom;
				if (!first && coverageStart > Date.parse(entry.actualStart)) {
					delete next.primaryStart;
				}
			}
			if (first && Date.parse(first) < replaceAt) {
				next.primaryStart = first;
			}
			if (last && (!next.primaryFinish || Date.parse(last) > Date.parse(next.primaryFinish))) {
				next.primaryFinish = last;
			}
		}
		else if (Date.parse(entry.start) < replaceAt) {
			const record = {
				...entry,
				finish: Date.parse(entry.finish) < replaceAt ? entry.finish : replaceFrom,
				actualFinish: entry.actualFinish && Date.parse(entry.actualFinish) > replaceAt ? replaceFrom : entry.actualFinish,
			};
			if (entry.actualFinish && (Date.parse(entry.actualFinish) > replaceAt || entry.playbackComplete === false)) {
				record.playbackComplete = true;
				delete record.primaryStart;
				delete record.primaryFinish;
			}
			if (first && Date.parse(first) < replaceAt) {
				record.primaryStart = first;
			}
			if (last) {
				record.primaryFinish = last;
			}
			history.push(record);
		}
	}
	// Replacement blocks must not reclaim nominal time owned by retained history.
	const retainedThrough = history.reduce((latest, entry) => Math.max(latest, Date.parse(entry.finish)), -Infinity);
	for (const entry of incoming.values()) {
		if (Date.parse(entry.start) < retainedThrough) {
			entry.start = Date.parse(entry.finish) <= retainedThrough ? entry.finish : new Date(retainedThrough).toISOString();
		}
	}
	return [...history, ...incoming.values()].filter((entry) => (Date.parse(entry.start) < Date.parse(finish) || (entry.actualStart !== null && Date.parse(entry.actualStart) < Date.parse(finish)))
		&& (Date.parse(entry.finish) > Date.parse(start) || (entry.actualFinish !== null && Date.parse(entry.actualFinish) > Date.parse(start))))
		.sort((left, right) => Date.parse(left.start) - Date.parse(right.start));
}

/** Identity shared by resolved occurrences and the committed spans they own. */
function occurrenceOwner(value: Pick<GuideOccurrence, 'templateId' | 'slotId' | 'scheduleLayerId'>): string {
	return JSON.stringify([value.templateId, value.slotId, value.scheduleLayerId]);
}

/** Associate spans with actual handoffs, including drift across repeated slot identities. */
export function indexActualOccurrences(occurrences: GuideOccurrence[]): (segment: TimelineSegment) => GuideOccurrence | undefined {
	const owners = new Map<string, Array<{ occurrence: GuideOccurrence; start: number; finish: number }>>();
	for (const occurrence of occurrences) {
		if (!occurrence.actualStart || !occurrence.actualFinish) {
			continue;
		}
		const key = occurrenceOwner(occurrence);
		const entries = owners.get(key) ?? [];
		entries.push({ occurrence, start: Date.parse(occurrence.actualStart), finish: Date.parse(occurrence.actualFinish) });
		owners.set(key, entries);
	}
	for (const entries of owners.values()) {
		entries.sort((left, right) => left.start - right.start);
	}
	return segment => {
		const entries = owners.get(occurrenceOwner(segment));
		const start = Date.parse(segment.start);
		let low = 0;
		let high = entries?.length ?? 0;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (entries![middle]!.start <= start) {
				low = middle + 1;
			}
			else {
				high = middle;
			}
		}
		const entry = entries?.[low - 1];
		return entry && start < entry.finish && Date.parse(segment.finish) <= entry.finish ? entry.occurrence : undefined;
	};
}

/**
 * Recover legacy occurrence associations without replaying selection. Ambiguous runs remain raw
 * items; pending structural edits must not be used to reconstruct committed nominal boundaries.
 */
export function recoverGuideOccurrences(
	schedule: ChannelSchedule,
	templates: ScheduleTemplate[],
	rows: MaterializedSegmentRecord[],
	startDate: string,
	days: number,
	timeZone: string,
): GuideOccurrence[] {
	const template = templates.find((entry) => entry.id === schedule.defaultTemplateId);
	if (!template) {
		return [];
	}

	const candidates: GuideOccurrence[] = [];
	const date = Temporal.PlainDate.from(startDate);
	for (let offset = -1; offset <= days; offset += 1) {
		const day = date.add({ days: offset });
		for (const resolved of resolveScheduleDay({ schedule, template, templates, timeZone }, day)) {
			candidates.push(guideOccurrence(schedule.channelId, resolved, day, timeZone));
		}
	}

	const byOwner = new Map<string, GuideOccurrence[]>();
	for (const candidate of candidates) {
		const key = occurrenceOwner(candidate);
		const entries = byOwner.get(key) ?? [];
		entries.push(candidate);
		byOwner.set(key, entries);
	}
	const uncertain = new Set<string>();
	for (const { segment, continuation } of rows) {
		const owner = byOwner.get(occurrenceOwner(segment)) ?? [];
		const matching = owner.filter((entry) => continuation
			? entry.start === continuation.intervalStart && entry.finish === continuation.intervalEnd
			: Date.parse(entry.start) < Date.parse(segment.finish) && Date.parse(entry.finish) > Date.parse(segment.start));
		if (matching.length !== 1) {
			for (const entry of matching) {
				uncertain.add(entry.id);
			}
			continue;
		}

		const entry = matching[0]!;
		entry.actualStart = entry.actualStart === null || Date.parse(segment.start) < Date.parse(entry.actualStart) ? segment.start : entry.actualStart;
		entry.actualFinish = entry.actualFinish === null || Date.parse(segment.finish) > Date.parse(entry.actualFinish) ? segment.finish : entry.actualFinish;
	}
	return candidates.filter((entry) => !uncertain.has(entry.id));
}
