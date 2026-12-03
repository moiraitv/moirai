import { Temporal } from '@js-temporal/polyfill';
import { emptyGraphicsContext, MAX_GRAPHICS_PREVIEW_ELAPSED_MS, XMLTV_EPG_DAYS, type Channel, type GraphicsPreviewContext, type GraphicsTimingBounds, type TimelineSegment } from '@moirai/shared';
import { MIN_PLAYOUT_DAYS } from '../playback/playout-output.js';
import type { Repository } from '../repository/index.js';
import { graphicsContextKey, prepareGraphicsContexts } from './context.js';
import type { GraphicsListingWindow } from './guide-listings.js';
import { graphicsPreparationBudget } from './segments.js';
import { indexGraphicsTiming, recoverGraphicsSlotOccurrences } from './timing-bounds.js';
import { graphicsMarkerMediaId, indexGraphicsMarkerTiming } from './marker-timing.js';

/** Internal preview selection. Only the path-free preview context is returned to the browser. */
export interface GraphicsPreviewPosition {
	channel: Channel;
	at: number;
	segment: TimelineSegment | null;
	preview: GraphicsPreviewContext;
}

/** Express committed endpoints on the same path-free clock as the elapsed slider. */
function elapsedGraphicsTiming(bounds: GraphicsTimingBounds, origin: number): GraphicsTimingBounds {
	const { item, slot, markers } = bounds;
	return {
		...(item && { item: {
			...(item.start === undefined ? {} : { start: item.start - origin }),
			...(item.observedStart === undefined ? {} : { observedStart: item.observedStart - origin }),
			finish: item.finish - origin,
		} }),
		...(slot && { slot: {
			...(slot.start === undefined ? {} : { start: slot.start - origin }),
			...(slot.finish === undefined ? {} : { finish: slot.finish - origin }),
			...(slot.observedStart === undefined ? {} : { observedStart: slot.observedStart - origin }),
		} }),
		...(markers && { markers: { ...markers, spans: markers.spans.map(span => ({ ...span, start: span.start - origin, finish: span.finish - origin })) } }),
	};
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
	includeTiming = false,
	includeMarkers = false,
): Promise<GraphicsPreviewPosition> {
	const now = Temporal.Now.instant();
	const today = now.toZonedDateTimeISO(timeZone).toPlainDate();
	const startDay = today.subtract({ days: 1 });
	const start = startDay.toZonedDateTime(timeZone).toInstant();
	const guideEnd = today.add({ days: Math.max(MIN_PLAYOUT_DAYS, guideDays) });
	const finish = guideEnd.toZonedDateTime(timeZone).toInstant();
	const [rows, commit] = await Promise.all([
		repository.listMaterializedTimelineSegments(start.toString(), finish.toString(), channel.id),
		includeTiming || includeMarkers ? repository.getTimelineMaterialization(channel.id).catch(() => null) : undefined,
	]);
	const segments = rows.map(row => row.segment);
	const reference = segments.find(item => item.role === 'primary'
		&& Date.parse(item.airing?.finish ?? item.finish) > now.epochMilliseconds)
	?? segments.find(item => item.role === 'filler' && Date.parse(item.finish) > now.epochMilliseconds);
	const referenceAt = reference ? Date.parse(reference.airing?.start ?? reference.start) : now.epochMilliseconds - elapsedMs;
	const at = referenceAt + elapsedMs;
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
	const window: GraphicsListingWindow = { startDate: startDay.toString(), days: startDay.until(guideEnd).days, rows, commit };
	if (includeTiming || includeMarkers) {
		const occurrences = commit && !commit.guideOccurrences?.length
			? await recoverGraphicsSlotOccurrences(repository, channel.id, commit, timeZone, window).catch(() => []) : undefined;
		const timingFor = indexGraphicsTiming(segments, commit, occurrences);
		window.recoveredOccurrences = occurrences;
		const referenceTiming = reference ? timingFor(reference) : {};
		const end = Math.max(referenceTiming.item?.finish ?? referenceAt, referenceTiming.slot?.finish ?? referenceAt);
		const bounds = segment ? timingFor(segment) : {};
		if (includeMarkers && segment) {
			const id = graphicsMarkerMediaId(segment);
			if (id) {
				try {
					const snapshot = repository.introCreditMarkers.eligibleSnapshot([id]);
					const markerTimingFor = indexGraphicsMarkerTiming(repository, channel.id, segments, [segment], snapshot);
					const markers = markerTimingFor(segment);
					if (markers) {
						bounds.markers = markers;
					}
				}
				catch {
					// Channel previews can still show video when optional marker timing is unavailable.
				}
			}
		}
		position.preview.timing = {
			...elapsedGraphicsTiming(bounds, referenceAt),
			seekThroughMs: Math.min(MAX_GRAPHICS_PREVIEW_ELAPSED_MS, end - referenceAt),
		};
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
			{ at, window: { ...window, startDate: guideStart.toString(), days: guideStart.until(guideEnd).days } },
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
