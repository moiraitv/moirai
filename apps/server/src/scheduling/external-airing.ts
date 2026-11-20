import { Temporal } from '@js-temporal/polyfill';
import type { SchedulingProgram, TimelineSegment } from '@moirai/shared';
import type { ResolvedScheduleSlot } from './schedule-day.js';
import type { BoundaryRejection } from './continuation.js';
import { canStartIncomingEarly, primaryBoundaryFit, primaryFitSeconds } from './primary-airing.js';
import { durationBetween, segment } from './timeline-segment.js';

/** A configured external source has its own timing but never owns a library cursor. */
type ExternalProgram = SchedulingProgram & { config: Extract<SchedulingProgram['config'], { type: 'external-media' }> };

/** Plan directly scheduled external airings and return the start and end of any remaining gap. */
export function scheduleExternalAirings(
	program: ExternalProgram,
	channelId: string,
	resolved: ResolvedScheduleSlot,
	start: Temporal.Instant,
	end: Temporal.Instant,
	horizon: Temporal.Instant,
	append: (entry: TimelineSegment) => void,
): { cursor: Temporal.Instant; handoff: Temporal.Instant; count: number; rejection: BoundaryRejection | null } {
	const { slot, template, layerId, boundary, boundaryOrigin, boundaryLayerId } = resolved;
	const sourceType = program.config.sourceType;
	const durationMs = program.config.durationMs;
	const layerTransition = boundaryOrigin !== 'template';
	let cursor = start;
	let handoff = end;
	let count = 0;
	let rejection: BoundaryRejection | null = null;

	while (Temporal.Instant.compare(cursor, end) < 0 && Temporal.Instant.compare(cursor, horizon) < 0) {
		const naturalFinish = durationMs === undefined ? end : cursor.add({ milliseconds: durationMs });
		let finish = naturalFinish;
		if (durationMs !== undefined && Temporal.Instant.compare(naturalFinish, end) > 0) {
			const fit = primaryFitSeconds(slot, boundary, layerTransition, durationBetween(cursor, end));
			const exceedsFit = fit !== null && durationMs > Math.round(fit * 1_000);
			const { finishLeft, truncate } = primaryBoundaryFit(slot, boundary, layerTransition, naturalFinish, end);
			if ((!finishLeft && !truncate) || (exceedsFit && !(layerTransition && truncate))) {
				if (canStartIncomingEarly(boundary, cursor, end)) {
					handoff = cursor;
				}
				else {
					rejection = {
						code: 'boundary-start-rejected',
						message: 'The external file cannot fit before the boundary. Review the file duration, slot length, or start eligibility.',
						programId: program.id, mediaItemId: null, scheduleLayerId: boundaryLayerId,
					};
				}
				break;
			}
			finish = finishLeft ? naturalFinish : end;
			handoff = finish;
		}

		append(segment({
			channelId, templateId: template.id, slotId: slot.id, scheduleLayerId: layerId,
			role: 'primary', programId: program.id, programAncestry: [program.id], mediaItemId: null,
			title: program.name, playbackPath: null, playbackParts: [], externalSourceType: sourceType,
			start: cursor, finish, sourceStartSeconds: 0,
			sourceFinishSeconds: durationMs === undefined ? null : durationBetween(cursor, finish),
			truncated: Temporal.Instant.compare(finish, naturalFinish) < 0,
		}));
		cursor = finish;
		count += 1;
	}

	return { cursor, handoff, count, rejection };
}
