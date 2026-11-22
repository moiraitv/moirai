import { Temporal } from '@js-temporal/polyfill';
import { emptyGraphicsContext, XMLTV_EPG_DAYS, type Channel, type GraphicsPreviewContext, type TimelineSegment } from '@moirai/shared';
import { MIN_PLAYOUT_DAYS } from '../playback/playout-output.js';
import type { Repository } from '../repository/index.js';
import { graphicsContextKey, prepareGraphicsContexts } from './context.js';
import { graphicsPreparationBudget } from './segments.js';

/** Internal preview selection. Only the path-free preview context is returned to the browser. */
export interface GraphicsPreviewPosition {
	channel: Channel;
	at: number;
	segment: TimelineSegment | null;
	preview: GraphicsPreviewContext;
}

/** Resolve both preview modes against the same committed reference and elapsed position. */
export async function resolveGraphicsPreviewPosition(
	repository: Repository,
	channel: Channel,
	elapsedMs: number,
	timeZone: string,
	publicUrl: string,
	includeContext = true,
	guideDays = XMLTV_EPG_DAYS,
): Promise<GraphicsPreviewPosition> {
	const now = Temporal.Now.instant();
	const today = now.toZonedDateTimeISO(timeZone).toPlainDate();
	const start = today.subtract({ days: 1 }).toZonedDateTime(timeZone).toInstant();
	const guideEnd = today.add({ days: Math.max(MIN_PLAYOUT_DAYS, guideDays) });
	const finish = guideEnd.toZonedDateTime(timeZone).toInstant();
	const rows = await repository.listMaterializedTimelineSegments(start.toString(), finish.toString(), channel.id);
	const segments = rows.map(row => row.segment);
	const reference = segments.find(item => item.role === 'primary'
		&& Date.parse(item.airing?.finish ?? item.finish) > now.epochMilliseconds)
	?? segments.find(item => item.role === 'filler' && Date.parse(item.finish) > now.epochMilliseconds);
	const at = reference ? Date.parse(reference.airing?.start ?? reference.start) + elapsedMs : now.epochMilliseconds;
	const segment = segments.find(item => Date.parse(item.start) <= at && at < Date.parse(item.finish)) ?? null;
	const position: GraphicsPreviewPosition = {
		channel, at, segment,
		preview: { availability: 'unavailable', context: emptyGraphicsContext(channel) },
	};
	if (!reference && !segment) {
		return position;
	}
	position.preview.position = { at: new Date(at).toISOString(), timeZone };
	if (!segment || segment.role === 'dead-air') {
		position.preview.availability = 'gap';
	}

	if (!includeContext || !segment) {
		return position;
	}
	try {
		const deadline = performance.now() + graphicsPreparationBudget.background;
		// An overnight reference can still be scrubbed before today's published range.
		const sampleDate = Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(timeZone).toPlainDate();
		const guideStart = Temporal.PlainDate.compare(sampleDate, today) < 0 ? sampleDate : today;
		const contexts = await prepareGraphicsContexts(
			repository,
			channel,
			segments,
			[segment],
			timeZone,
			publicUrl,
			() => deadline - performance.now(),
			{ at, window: { startDate: guideStart.toString(), days: guideStart.until(guideEnd).days, rows } },
		);
		const context = contexts.get(graphicsContextKey(segment, at));
		if (context) {
			position.preview.availability = segment.role === 'dead-air' ? 'gap' : 'available';
			position.preview.context = context;
		}
	}
	catch {
		// The selected video can still be rendered if optional metadata is unavailable.
	}
	return position;
}
