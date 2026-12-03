import { durationMilliseconds, type MediaChapter } from '@moirai/shared';
import type { MarkerMedia } from '../../repository/intro-credit-markers.js';
import { normalizeMediaChapters } from '../chapters.js';

/** Chapters stored for each media-server part are relative to that part's source. */
interface MarkerChapterMetadata {
	chapters?: unknown;
	parts?: Array<{ durationMilliseconds?: unknown; chapters?: unknown } | null>;
}

/** Read chapters on the full playback clock, including when an earlier part has no chapters. */
export function markerChapters(media: MarkerMedia): MediaChapter[] {
	const technical = JSON.parse(media.technical) as MarkerChapterMetadata | null;
	const duration = media.durationSeconds ?? 0;
	const parts = technical?.parts;
	if (media.multipartStatus !== 'complete' || !Array.isArray(parts) || parts.length < 2) {
		return normalizeMediaChapters(technical?.chapters, duration);
	}

	const chapters: MediaChapter[] = [];
	let offsetMs = 0;
	for (const part of parts) {
		const length = part?.durationMilliseconds;
		if (typeof length !== 'number' || !Number.isSafeInteger(length) || length <= 0) {
			// On-disk multipart rows already store aggregate chapters and can omit part durations.
			return normalizeMediaChapters(technical?.chapters, duration);
		}
		for (const chapter of normalizeMediaChapters(part?.chapters, length / 1_000)) {
			chapters.push({
				...chapter,
				startSeconds: (offsetMs + durationMilliseconds(chapter.startSeconds)) / 1_000,
				finishSeconds: (offsetMs + durationMilliseconds(chapter.finishSeconds)) / 1_000,
			});
		}
		offsetMs += length;
	}
	return offsetMs === durationMilliseconds(duration) ? chapters : normalizeMediaChapters(technical?.chapters, duration);
}
