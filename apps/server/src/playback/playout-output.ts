import type { PreparedAudio } from './audio-selection.js';
import type { PreparedSubtitles } from './subtitle-assets.js';
import type { PlayoutWindow } from './playout-window.js';
import { EMPTY_RTSP_GRAPHICS_REVISION, externalFileRevision, externalMediaWorkerUrl } from './external-media-reference.js';
import { Temporal } from '@js-temporal/polyfill';
import {
	toEtvPlayout,
	type EtvPlayoutItem,
} from '@moirai/ersatztv-contract';
import {
	FALLBACK_FILLER_MIN_DURATION_MILLISECONDS,
	parseRemotePlaybackReference,
	type Channel,
	type ScheduleGuide,
	type TimelineSegment,
} from '@moirai/shared';
import {
	MEDIA_STREAM_GRACE_MILLISECONDS,
	mediaStreamUrl,
	signMediaStream,
} from '../media-servers/stream-url.js';

/** Maximum source span exposed through one fallback playout item. */
export const FALLBACK_ITEM_MAX_MILLISECONDS = 5 * 60 * 1_000;

/** Publish today and tomorrow even when the public Guide is shorter. */
export const MIN_PLAYOUT_DAYS = 2;

/** Loopback publisher used when a segment has no local file. */
export interface RemoteMediaPublishOptions {
	origin: string;
	secret: string;
	fileRevisions?: ReadonlyMap<string, string>;
}

/** Effective fallback selected for one channel. */
export interface PlayoutFallback {
	externalSegmentId?: string | undefined;
	path: string;
	durationMilliseconds: number;
	hasAudio: boolean;
	videoStreamIndex?: number;
}

/** Concrete interval covered by scheduled media before fallback insertion. */
interface CoveredInterval {
	start: Temporal.Instant;
	finish: Temporal.Instant;
}

/** Pad a non-negative date or time component for a compact ISO timestamp. */
function padded(value: number, length = 2): string {
	return String(value).padStart(length, '0');
}

/** Format a zoned boundary using ErsatzTV's separator-free playout filename convention. */
export function compactPlayoutTimestamp(value: Temporal.ZonedDateTime): string {
	const fraction = `${padded(value.millisecond, 3)}${padded(value.microsecond, 3)}${padded(value.nanosecond, 3)}`;
	return `${padded(value.year, 4)}${padded(value.month)}${padded(value.day)}T${padded(value.hour)}${padded(value.minute)}${padded(value.second)}.${fraction}${value.offset.replace(':', '')}`;
}

/** Return elapsed milliseconds between two concrete instants. */
function elapsedMilliseconds(start: Temporal.Instant, finish: Temporal.Instant): number {
	return finish.since(start).total({ unit: 'milliseconds' });
}

/** Clip one committed segment to the daily document being published. */
function segmentWindow(segment: TimelineSegment, windowStart: Temporal.Instant, windowEnd: Temporal.Instant) {
	const segmentStart = Temporal.Instant.from(segment.start);
	const segmentFinish = Temporal.Instant.from(segment.finish);
	const start = Temporal.Instant.compare(segmentStart, windowStart) < 0 ? windowStart : segmentStart;
	const finish = Temporal.Instant.compare(segmentFinish, windowEnd) > 0 ? windowEnd : segmentFinish;
	return Temporal.Instant.compare(start, finish) < 0 ? { segmentStart, segmentFinish, start, finish } : null;
}

/** Physical playback timing shared by publication and graphics label preparation. */
interface PlayoutPart {
	index: number;
	playbackPath: string;
	start: Temporal.Instant;
	finish: Temporal.Instant;
	inPointMs: number;
	outPointMs: number | null;
	multipart: boolean;
}

/** Expand the clipped source offsets into the physical parts that will actually play. */
function playoutPartSpans(segment: TimelineSegment, { segmentStart, segmentFinish, start, finish }: NonNullable<ReturnType<typeof segmentWindow>>): PlayoutPart[] {
	if (segment.role === 'dead-air' || !segment.playbackPath) {
		return [];
	}

	const segmentDurationMs = Math.round(elapsedMilliseconds(segmentStart, segmentFinish));
	const sourceStartMs = Math.round(segment.sourceStartSeconds * 1_000);
	const parts = (segment.playbackParts?.length ?? 0) > 0
		? segment.playbackParts!.map((part) => ({
			playbackPath: part.playbackPath,
			durationMs: Math.round(part.durationSeconds * 1_000),
		}))
		: [{
			playbackPath: segment.playbackPath,
			durationMs: Math.max(
				Math.round((segment.sourceFinishSeconds ?? 0) * 1_000),
				sourceStartMs + segmentDurationMs,
			),
		}];
	const virtualStartMs = sourceStartMs + Math.round(elapsedMilliseconds(segmentStart, start));
	const virtualFinishMs = virtualStartMs + Math.round(elapsedMilliseconds(start, finish));
	const output: PlayoutPart[] = [];
	let partStartMs = 0;
	for (const [index, part] of parts.entries()) {
		const partFinishMs = partStartMs + part.durationMs;
		const overlapStartMs = Math.max(virtualStartMs, partStartMs);
		const overlapFinishMs = Math.min(virtualFinishMs, partFinishMs);
		if (overlapStartMs < overlapFinishMs) {
			const itemStartOffsetMs = overlapStartMs - virtualStartMs;
			const itemFinishOffsetMs = overlapFinishMs - virtualStartMs;
			const itemStart = start.add({ milliseconds: itemStartOffsetMs });
			const itemFinish = start.add({ milliseconds: itemFinishOffsetMs });
			const inPointMs = overlapStartMs - partStartMs;
			const outPointMs = overlapFinishMs < partFinishMs
				|| (parts.length === 1 && segment.sourceFinishSeconds !== null)
				? overlapFinishMs - partStartMs
				: null;
			output.push({ index, playbackPath: part.playbackPath, start: itemStart, finish: itemFinish,
				inPointMs, outPointMs, multipart: parts.length > 1 });
		}
		partStartMs = partFinishMs;
		if (partStartMs >= virtualFinishMs) {
			break;
		}
	}
	return output;
}

/** Return the exact label sampling instants without opening media or signing source URLs. */
export function playoutItemStarts(segment: TimelineSegment, windowStart: Temporal.Instant, windowEnd: Temporal.Instant): number[] {
	const bounds = segmentWindow(segment, windowStart, windowEnd);
	if (!bounds) {
		return [];
	}
	if (segment.externalSourceType && segment.programId) {
		return [bounds.start.epochMilliseconds];
	}
	return playoutPartSpans(segment, bounds).map(part => part.start.epochMilliseconds);
}

/** Clip one materialized segment to a daily window and expand its physical playback parts. */
export function playoutItems(
	segment: TimelineSegment,
	windowStart: Temporal.Instant,
	windowEnd: Temporal.Instant,
	date: string,
	subtitles?: PreparedSubtitles,
	audio?: PreparedAudio,
	video?: PreparedAudio,
	remoteMedia?: RemoteMediaPublishOptions,
): EtvPlayoutItem[] {
	const bounds = segmentWindow(segment, windowStart, windowEnd);
	if (!bounds) {
		return [];
	}
	const { segmentStart, start, finish } = bounds;

	if (segment.externalSourceType && segment.programId) {
		if (!remoteMedia) {
			throw new Error('External media needs a signed playback address');
		}
		const id = `external:${segment.id}:${date}`;
		const revision = segment.externalSourceType === 'http-file'
			? remoteMedia.fileRevisions?.get(segment.programId) ?? externalFileRevision(remoteMedia.secret, null)
			: segment.externalSourceType === 'rtsp-live' ? EMPTY_RTSP_GRAPHICS_REVISION : undefined;
		const uri = externalMediaWorkerUrl(
			remoteMedia.origin,
			remoteMedia.secret,
			segment.programId,
			segment.externalSourceType,
			id,
			finish.epochMilliseconds + MEDIA_STREAM_GRACE_MILLISECONDS,
			revision,
		);
		const live = segment.externalSourceType !== 'http-file';
		const offset = Math.round((segment.sourceStartSeconds * 1_000) + elapsedMilliseconds(segmentStart, start));
		const item = { id, uri, start: start.toString(), finish: finish.toString(),
			inPointMs: live || offset === 0 ? null : offset,
			outPointMs: live ? null : offset + Math.round(elapsedMilliseconds(start, finish)) };
		return segment.externalSourceType === 'rtsp-live'
			? [{ type: 'external-rtsp', ...item }]
			: [{ type: 'http', live, ...item }];
	}

	const output: EtvPlayoutItem[] = [];
	for (const { index, playbackPath, start: itemStart, finish: itemFinish, inPointMs, outPointMs, multipart } of playoutPartSpans(segment, bounds)) {
		const remote = parseRemotePlaybackReference(playbackPath);
		const shared = {
			id: `${segment.id}:${date}${multipart ? `:${index}` : ''}`,
			start: itemStart.toString(),
			finish: itemFinish.toString(),
			subtitle: subtitles?.get(segment.id)?.[index] ?? null,
			audioStreamIndex: audio?.get(segment.id)?.[index] ?? null,
			videoStreamIndex: video?.get(segment.id)?.[index] ?? null,
			inPointMs: inPointMs === 0 ? null : inPointMs,
			outPointMs,
		};
		if (remote) {
			if (!remoteMedia) {
				throw new Error('Remote media needs a signed playback address');
			}

			const expiresAt = itemFinish.epochMilliseconds + MEDIA_STREAM_GRACE_MILLISECONDS;
			const signature = signMediaStream(
				remoteMedia.secret,
				expiresAt,
				remote.mediaServerId,
				remote.partId,
			);
			output.push({
				type: 'http',
				uri: mediaStreamUrl(
					remoteMedia.origin,
					remote.mediaServerId,
					remote.partId,
					expiresAt,
					signature,
				),
				...shared,
			});
		}
		else {
			output.push({ type: 'local', path: playbackPath, ...shared });
		}
	}
	return output;
}

/** Merge scheduled intervals so their complement can be filled without overlaps. */
function coveredIntervals(
	segments: TimelineSegment[],
	windowStart: Temporal.Instant,
	windowEnd: Temporal.Instant,
	date: string,
	remoteMedia?: RemoteMediaPublishOptions,
): CoveredInterval[] {
	const intervals = segments
		.flatMap((segment) => playoutItems(segment, windowStart, windowEnd, date, undefined, undefined, undefined, remoteMedia))
		.map<CoveredInterval>((item) => ({
			start: Temporal.Instant.from(item.start),
			finish: Temporal.Instant.from(item.finish),
		}))
		.sort((left, right) => Temporal.Instant.compare(left.start, right.start));
	const merged: CoveredInterval[] = [];
	for (const interval of intervals) {
		const prior = merged.at(-1);
		if (prior && Temporal.Instant.compare(interval.start, prior.finish) <= 0) {
			if (Temporal.Instant.compare(interval.finish, prior.finish) > 0) {
				prior.finish = interval.finish;
			}
			continue;
		}
		merged.push({ ...interval });
	}
	return merged;
}

/** Start at the preceding occupied boundary and look only one fallback fragment beyond the target. */
function rollingCoverageStart(
	segments: TimelineSegment[],
	window: PlayoutWindow,
	start: Temporal.Instant,
	finish: Temporal.Instant,
	date: string,
	remoteMedia?: RemoteMediaPublishOptions,
): Temporal.Instant {
	for (const segment of segments.filter(segment => Date.parse(segment.finish) <= window.start)
		.sort((left, right) => Date.parse(right.finish) - Date.parse(left.finish))) {
		if (segment.role === 'dead-air' || (!segment.playbackPath && !segment.externalSourceType)) {
			continue;
		}
		const last = playoutItems(segment, start, finish, date, undefined, undefined, undefined, remoteMedia).at(-1);
		if (last) {
			return Temporal.Instant.from(last.finish);
		}
	}
	return start;
}

/** Return every continuous interval not occupied by scheduled playable media. */
function uncoveredIntervals(
	covered: CoveredInterval[],
	windowStart: Temporal.Instant,
	windowEnd: Temporal.Instant,
): CoveredInterval[] {
	const gaps: CoveredInterval[] = [];
	let cursor = windowStart;
	for (const interval of covered) {
		if (Temporal.Instant.compare(cursor, interval.start) < 0) {
			gaps.push({ start: cursor, finish: interval.start });
		}
		if (Temporal.Instant.compare(interval.finish, cursor) > 0) {
			cursor = interval.finish;
		}
	}
	if (Temporal.Instant.compare(cursor, windowEnd) < 0) {
		gaps.push({ start: cursor, finish: windowEnd });
	}
	return gaps;
}

/** Derive a stable loop anchor from materialized dead air or the fixed epoch for an empty guide. */
function fallbackOffset(
	gap: CoveredInterval,
	segments: TimelineSegment[],
	durationMilliseconds: number,
): number {
	const anchors = segments
		.filter((segment) => segment.role === 'dead-air' || !segment.playbackPath)
		.filter((segment) => {
			const start = Temporal.Instant.from(segment.start);
			const finish = Temporal.Instant.from(segment.finish);
			return Temporal.Instant.compare(start, gap.finish) < 0
				&& Temporal.Instant.compare(finish, gap.start) > 0;
		})
		.map((segment) => Temporal.Instant.from(segment.start))
		.sort(Temporal.Instant.compare);
	const anchor = anchors[0];
	if (!anchor && segments.length > 0) {
		return 0;
	}

	const sourceAnchor = anchor ?? Temporal.Instant.fromEpochMilliseconds(0);
	const elapsed = Math.max(0, Math.round(elapsedMilliseconds(sourceAnchor, gap.start)));
	return elapsed % durationMilliseconds;
}

/** Loop or truncate one fallback source to cover a continuous uncovered interval exactly. */
function fallbackItems(
	gap: CoveredInterval,
	fallback: PlayoutFallback,
	initialSourceOffsetMs = 0,
	window?: PlayoutWindow,
): EtvPlayoutItem[] {
	if (window && (gap.start.epochMilliseconds >= window.finish || gap.finish.epochMilliseconds <= window.start)) {
		return [];
	}
	if (
		!Number.isSafeInteger(fallback.durationMilliseconds)
		|| fallback.durationMilliseconds < FALLBACK_FILLER_MIN_DURATION_MILLISECONDS
	) {
		throw new Error('Fallback filler must have a measured duration of at least 30 seconds');
	}
	if (
		!Number.isSafeInteger(initialSourceOffsetMs)
		|| initialSourceOffsetMs < 0
		|| initialSourceOffsetMs >= fallback.durationMilliseconds
	) {
		throw new Error('Fallback filler source offset is outside its measured duration');
	}
	const output: EtvPlayoutItem[] = [];
	let cursor = gap.start;
	let sourceOffsetMs = initialSourceOffsetMs;
	// Skip whole loops and fragments while keeping the original source phase and item IDs.
	const elapsed = window ? Math.max(0, window.start - cursor.epochMilliseconds) : 0;
	const firstLoop = fallback.durationMilliseconds - initialSourceOffsetMs;
	const loopElapsed = elapsed < firstLoop ? elapsed : (elapsed - firstLoop) % fallback.durationMilliseconds;
	const fragmentOffset = Math.floor(loopElapsed / FALLBACK_ITEM_MAX_MILLISECONDS) * FALLBACK_ITEM_MAX_MILLISECONDS;
	cursor = cursor.add({ milliseconds: elapsed - loopElapsed + fragmentOffset });
	sourceOffsetMs = (elapsed < firstLoop ? sourceOffsetMs : 0) + fragmentOffset;
	while (Temporal.Instant.compare(cursor, gap.finish) < 0 && (!window || cursor.epochMilliseconds < window.finish)) {
		const gapRemainingMs = Math.round(elapsedMilliseconds(cursor, gap.finish));
		const sourceRemainingMs = fallback.durationMilliseconds - sourceOffsetMs;
		const durationMs = Math.min(
			gapRemainingMs,
			sourceRemainingMs,
			FALLBACK_ITEM_MAX_MILLISECONDS,
		);
		if (durationMs <= 0) {
			throw new Error('Fallback filler could not advance through an uncovered interval');
		}
		const finish = cursor.add({ milliseconds: durationMs });
		const sourceFinishMs = sourceOffsetMs + durationMs;
		output.push({
			type: 'local',
			id: `fallback:${cursor.epochMilliseconds}`,
			start: cursor.toString(),
			finish: finish.toString(),
			path: fallback.path,
			inPointMs: sourceOffsetMs === 0 ? null : sourceOffsetMs,
			outPointMs: sourceFinishMs,
			silentAudio: !fallback.hasAudio,
			videoStreamIndex: fallback.videoStreamIndex ?? null,
		});
		cursor = finish;
		sourceOffsetMs = sourceFinishMs === fallback.durationMilliseconds ? 0 : sourceFinishMs;
	}
	return output;
}
/** Clip one generated fallback item to a local-day document while retaining source phase. */
function clipFallbackItem(
	item: EtvPlayoutItem,
	windowStart: Temporal.Instant,
	windowEnd: Temporal.Instant,
): EtvPlayoutItem[] {
	if (item.type !== 'local'
		|| Date.parse(item.finish) <= windowStart.epochMilliseconds
		|| Date.parse(item.start) >= windowEnd.epochMilliseconds) {
		return [];
	}
	const itemStart = Temporal.Instant.from(item.start);
	const itemFinish = Temporal.Instant.from(item.finish);
	const start = Temporal.Instant.compare(itemStart, windowStart) < 0 ? windowStart : itemStart;
	const finish = Temporal.Instant.compare(itemFinish, windowEnd) > 0 ? windowEnd : itemFinish;
	if (Temporal.Instant.compare(start, finish) >= 0) {
		return [];
	}
	const sourceStart = (item.inPointMs ?? 0) + Math.round(elapsedMilliseconds(itemStart, start));
	const sourceFinish = sourceStart + Math.round(elapsedMilliseconds(start, finish));
	return [{
		...item,
		id: `fallback:${start.epochMilliseconds}`,
		start: start.toString(),
		finish: finish.toString(),
		inPointMs: sourceStart === 0 ? null : sourceStart,
		outPointMs: sourceFinish,
	}];
}

/** Reject incomplete or overlapping daily output before it can replace the last valid playout. */
function assertCompleteWindow(
	items: EtvPlayoutItem[],
	windowStart: Temporal.Instant,
	windowEnd: Temporal.Instant,
): void {
	let cursor = windowStart;
	for (const item of items) {
		const start = Temporal.Instant.from(item.start);
		const finish = Temporal.Instant.from(item.finish);
		if (Temporal.Instant.compare(start, cursor) !== 0 || Temporal.Instant.compare(finish, start) <= 0) {
			throw new Error('Generated fallback playout is incomplete or overlapping');
		}
		cursor = finish;
	}
	if (Temporal.Instant.compare(cursor, windowEnd) !== 0) {
		throw new Error('Generated fallback playout does not cover the complete local day');
	}
}

/** Generate non-overlapping daily ErsatzTV playout files from the committed guide. */
export function buildEtvPlayoutFiles(
	channels: Channel[],
	guide: ScheduleGuide,
	fallbacks: ReadonlyMap<string, PlayoutFallback> = new Map(),
	subtitles?: PreparedSubtitles,
	audio?: PreparedAudio,
	video?: PreparedAudio,
	remoteMedia?: RemoteMediaPublishOptions,
	window?: PlayoutWindow,
): Map<string, string> {
	const files = new Map<string, string>();
	const segmentsByChannel = new Map(
		guide.channels.map((entry) => [entry.channelId, entry.preview.segments]),
	);
	const firstDate = Temporal.PlainDate.from(guide.startDate);
	for (const channel of channels) {
		const fallback = fallbacks.get(channel.id);
		const scheduled = segmentsByChannel.get(channel.id) ?? [];
		// Leave the committed guide intact while filling just the failed airing as a gap.
		const segments = fallback?.externalSegmentId
			? scheduled.filter(segment => !segment.externalSourceType || segment.id !== fallback.externalSegmentId)
			: scheduled;
		const rangeStart = firstDate.toZonedDateTime(guide.timeZone).toInstant();
		const lastDate = window
			? Temporal.Instant.fromEpochMilliseconds(window.finish - 1).toZonedDateTimeISO(guide.timeZone).toPlainDate()
			: firstDate.add({ days: guide.days - 1 });
		const rangeFinish = lastDate
			.add({ days: 1 })
			.toZonedDateTime(guide.timeZone)
			.toInstant();
		const coverageStart = fallback && window ? rollingCoverageStart(segments, window, rangeStart, rangeFinish, guide.startDate, remoteMedia) : rangeStart;
		const coverageFinish = window ? Temporal.Instant.fromEpochMilliseconds(Math.min(rangeFinish.epochMilliseconds, window.finish + FALLBACK_ITEM_MAX_MILLISECONDS)) : rangeFinish;
		const coverageSegments = window ? segments.filter(segment => Date.parse(segment.finish) > coverageStart.epochMilliseconds
			&& Date.parse(segment.start) < coverageFinish.epochMilliseconds) : segments;
		const generatedFallback = fallback
			? uncoveredIntervals(
				coveredIntervals(coverageSegments, coverageStart, coverageFinish, guide.startDate, remoteMedia),
				coverageStart,
				coverageFinish,
			).flatMap((gap) => fallbackItems(
				gap,
				fallback,
				fallbackOffset(
					gap,
					segments,
					fallback.durationMilliseconds,
				),
				window,
			))
			: [];
		for (let date = firstDate; Temporal.PlainDate.compare(date, lastDate) <= 0; date = date.add({ days: 1 })) {
			const nextDate = date.add({ days: 1 });
			const zonedStart = date.toZonedDateTime(guide.timeZone);
			const zonedFinish = nextDate.toZonedDateTime(guide.timeZone);
			const start = zonedStart.toInstant();
			const finish = zonedFinish.toInstant();
			if (window && finish.epochMilliseconds <= window.start) {
				continue;
			}
			const items = [
				...segments.flatMap((segment) => {
					if (window && (Date.parse(segment.start) >= window.finish || Date.parse(segment.finish) <= window.start)) {
						return [];
					}
					return playoutItems(segment, start, finish, date.toString(), subtitles, audio, video, remoteMedia);
				}),
				...generatedFallback.flatMap((item) => {
					return clipFallbackItem(item, start, finish);
				}),
			].filter(item => !window || (Date.parse(item.start) < window.finish && Date.parse(item.finish) > window.start))
				.sort((left, right) => Date.parse(left.start) - Date.parse(right.start));
			if (fallback) {
				const first = window && items.length ? Temporal.Instant.from(items[0]!.start) : start;
				const last = window && items.length ? Temporal.Instant.from(items.at(-1)!.finish) : finish;
				if (window && (first.epochMilliseconds > Math.max(start.epochMilliseconds, window.start)
					|| last.epochMilliseconds < Math.min(finish.epochMilliseconds, window.finish))) {
					throw new Error('Generated playout does not cover the requested runway');
				}
				assertCompleteWindow(items, first, last);
			}
			const document = toEtvPlayout(items);
			const filename = `${compactPlayoutTimestamp(zonedStart)}_${compactPlayoutTimestamp(zonedFinish)}.json`;
			files.set(
				`channels/${channel.number}/playout/${filename}`,
				`${JSON.stringify(document, null, 2)}\n`,
			);
		}
	}
	return files;
}
