import { Temporal } from '@js-temporal/polyfill';
import { SECONDS_PER_SCHEDULING_DAY, type ChannelScheduleLayer, type ScheduleBoundary,
	type ScheduleSlot, type ScheduleTemplate } from '@moirai/shared';
import type { GenerateTimelineInput } from './engine.js';
import { predicateTimeBoundaries, schedulePredicateMatches } from './predicate.js';

/** Convert a local template date and offset into an absolute instant. */
export function instantFor(date: Temporal.PlainDate, seconds: number, timeZone: string): Temporal.Instant {
	const targetDate = seconds === SECONDS_PER_SCHEDULING_DAY ? date.add({ days: 1 }) : date;
	const secondsInDate = seconds === SECONDS_PER_SCHEDULING_DAY ? 0 : seconds;
	const dateTime = targetDate.toPlainDateTime('00:00').add({ seconds: secondsInDate });
	return dateTime.toZonedDateTime(timeZone, { disambiguation: 'compatible' }).toInstant();
}

/** A local clock boundary with its unambiguous position on the playback timeline. */
interface DayPoint {
	seconds: number;
	instant: Temporal.Instant;
}

/** Walk constant-offset spans so repeated times occur twice and skipped times never occur. */
function dayPoints(date: Temporal.PlainDate, timeZone: string, boundaries: Set<number>): DayPoint[] {
	const offsets = [...boundaries].sort((left, right) => left - right);
	const end = date.add({ days: 1 }).toZonedDateTime(timeZone);
	const points: DayPoint[] = [];
	let span = date.toZonedDateTime(timeZone);
	while (span.epochMilliseconds < end.epochMilliseconds) {
		const transition = span.offsetNanoseconds === end.offsetNanoseconds ? null : span.getTimeZoneTransition('next');
		const limit = Math.min(transition?.epochMilliseconds ?? Infinity, end.epochMilliseconds);
		const seconds = span.hour * 3600 + span.minute * 60 + span.second;
		points.push({ seconds, instant: span.toInstant() });
		for (const offset of offsets) {
			const at = span.epochMilliseconds + (offset - seconds) * 1000;
			if (offset > seconds && at < limit) {
				points.push({ seconds: offset, instant: Temporal.Instant.fromEpochMilliseconds(at) });
			}
		}
		span = transition ?? end;
	}
	points.push({ seconds: SECONDS_PER_SCHEDULING_DAY, instant: end.toInstant() });
	return points;
}

/** Effective slot after calendar predicates and template layering are resolved. */
export interface ResolvedScheduleSlot {
	template: ScheduleTemplate;
	layerId: string | null;
	layerIndex: number;
	slot: ScheduleSlot;
	start: DayPoint;
	end: DayPoint;
	boundary: ScheduleBoundary;
	boundaryOrigin: 'template' | 'layer-entry' | 'layer-exit';
	boundaryLayerId: string | null;
}

/** Return the nominal template slot active at a wall-clock offset. */
function slotAt(template: ScheduleTemplate, seconds: number): ScheduleSlot {
	const slots = [...template.slots].sort((left, right) => left.startSeconds - right.startSeconds);
	return [...slots].reverse().find((slot) => slot.startSeconds <= seconds) ?? slots[0]!;
}

/** Resolve the authored boundary after a template slot. */
function templateBoundary(template: ScheduleTemplate, slot: ScheduleSlot): ScheduleBoundary {
	return boundaryFor(template, slot);
}

/** Translate a conditional layer entry or exit rule into a slot boundary. */
function layerBoundary(
	layer: ChannelScheduleLayer,
	side: 'entry' | 'exit',
	leftSlotId: string,
	rightSlotId: string,
	targetSeconds: number,
): ScheduleBoundary {
	const config = side === 'entry' ? layer.entryBoundary : layer.exitBoundary;
	return {
		id: `${layer.id}-${side}-${targetSeconds}`,
		leftSlotId,
		rightSlotId,
		targetSeconds,
		...config,
	};
}

/** Resolve the applicable layered slots for one local scheduling day. */
export function resolveScheduleDay(
	input: Pick<GenerateTimelineInput, 'template' | 'templates' | 'schedule' | 'timeZone'>,
	date: Temporal.PlainDate,
): ResolvedScheduleSlot[] {
	// Collect every template and predicate transition that can divide the local day.
	const templateMap = new Map(
		[input.template, ...(input.templates ?? [])].map((template) => [template.id, template]),
	);
	const boundaries = new Set<number>([0, SECONDS_PER_SCHEDULING_DAY]);
	for (const template of templateMap.values()) {
		for (const slot of template.slots) {
			boundaries.add(slot.startSeconds);
		}
	}
	for (const layer of input.schedule.layers) {
		for (const seconds of predicateTimeBoundaries(layer.predicate)) {
			boundaries.add(seconds);
		}
	}
	const points = dayPoints(date, input.timeZone, boundaries);

	// Select the highest matching layer with programming, falling through no-program slots.
	const selectionAt = ({ seconds: startSeconds, instant }: DayPoint): Pick<
		ResolvedScheduleSlot, 'template' | 'layerId' | 'layerIndex' | 'slot'
	> => {
		for (const [layerIndex, layer] of input.schedule.layers.entries()) {
			const template = layer.templateId ? templateMap.get(layer.templateId) : undefined;
			if (!template || !schedulePredicateMatches(layer.predicate, instant, input.timeZone)) {
				continue;
			}

			const slot = slotAt(template, startSeconds);
			if (slot.programId !== null) {
				return { template, layerId: layer.id, layerIndex, slot };
			}
		}
		return {
			template: input.template,
			layerId: null,
			layerIndex: Number.MAX_SAFE_INTEGER,
			slot: slotAt(input.template, startSeconds),
		};
	};

	// Resolve each interval and merge adjacent intervals with the same effective slot.
	const preliminary: Omit<
		ResolvedScheduleSlot,
		'boundary' | 'boundaryOrigin' | 'boundaryLayerId'
	>[] = [];
	for (let index = 0; index < points.length - 1; index += 1) {
		const start = points[index]!;
		const end = points[index + 1]!;
		const selected = selectionAt(start);
		const previous = preliminary.at(-1);
		if (
			previous
			&& previous.template.id === selected.template.id
			&& previous.layerId === selected.layerId
			&& previous.slot.id === selected.slot.id
		) {
			previous.end = end;
		}
		else {
			preliminary.push({ ...selected, start, end });
		}
	}

	// Replace template boundaries with entry or exit policies at layer transitions.
	return preliminary.map((current, index) => {
		const next = preliminary[index + 1] ?? selectionAt({ instant: current.end.instant, seconds: 0 });
		let boundary = templateBoundary(current.template, current.slot);
		let boundaryOrigin: ResolvedScheduleSlot['boundaryOrigin'] = 'template';
		let boundaryLayerId = current.layerId;
		if (current.layerId !== next.layerId) {
			if (next.layerId && next.layerIndex < current.layerIndex) {
				const entering = input.schedule.layers.find((layer) => layer.id === next.layerId)!;
				boundary = layerBoundary(
					entering,
					'entry',
					current.slot.id,
					next.slot.id,
					current.end.seconds,
				);
				boundaryOrigin = 'layer-entry';
				boundaryLayerId = next.layerId;
			}
			else if (current.layerId) {
				const exiting = input.schedule.layers.find((layer) => layer.id === current.layerId)!;
				boundary = layerBoundary(
					exiting,
					'exit',
					current.slot.id,
					next.slot.id,
					current.end.seconds,
				);
				boundaryOrigin = 'layer-exit';
			}
		}
		return {
			...current,
			boundary: { ...boundary, targetSeconds: current.end.seconds },
			boundaryOrigin,
			boundaryLayerId,
		};
	});
}

/** Return the explicit outgoing boundary for a resolved slot. */
function boundaryFor(template: ScheduleTemplate, slot: ScheduleSlot): ScheduleBoundary {
	const boundary = template.boundaries.find((candidate) => candidate.leftSlotId === slot.id);
	if (!boundary) {
		throw new Error(`Template ${template.id} has no boundary for slot ${slot.id}`);
	}

	return boundary;
}
