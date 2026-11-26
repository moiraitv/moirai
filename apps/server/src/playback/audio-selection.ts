import { z } from 'zod';
import { parseRemotePlaybackReference, type AudioPreferences, type Channel, type ScheduleGuide, type SchedulingProgram, type TimelineSegment } from '@moirai/shared';
import type { Repository } from '../repository/index.js';
import { displayedVideoGeometry, type DisplayedVideoGeometry } from '../media/video-geometry.js';
import { playoutPartIndexes, type PlayoutWindow } from './playout-window.js';
import { primaryVideoStream } from '../media/video-stream.js';
import { subtitleLanguageKey } from './subtitle-selection.js';

/** Validated indexed audio facts; old scans can omit channel counts. */
const audioStreamSchema = z.object({
	type: z.literal('audio'),
	index: z.number().int().nonnegative(),
	language: z.string().nullable().optional(),
	title: z.string().nullable().optional(),
	titleAliases: z.array(z.string()).optional(),
	isCommentary: z.boolean().optional(),
	isAudioDescription: z.boolean().optional(),
	isDefault: z.boolean().optional(),
	channels: z.number().int().positive().nullable().optional(),
});

/** Audio selections and explicit video indexes share one batched metadata read. */
export type PreparedAudio = Map<string, Array<number | null>>;

/** Explicit maps survive structured cloning into the playout worker. */
export interface PreparedMediaStreams {
	audio: PreparedAudio;
	video: PreparedAudio;
	remoteVideoGeometry: RemoteVideoGeometry;
	retry?: boolean;
}

/** Selected video geometry for remote library files, in physical part order for each segment. */
export type RemoteVideoGeometry = Map<string, Array<DisplayedVideoGeometry | null>>;

/** Validate the cached facts needed to override the worker's video selection. */
const videoStreamSchema = z.object({
	type: z.literal('video'),
	index: z.number().int().nonnegative(),
	isAttachedPicture: z.boolean().optional(),
	width: z.number().nullish().catch(undefined),
	height: z.number().nullish().catch(undefined),
});

/** Select the same indexed real video for stream mapping and overlay placement. */
function selectVideoTrack(metadata: unknown): z.infer<typeof videoStreamSchema> | null {
	const parsed = z.object({ streams: z.array(z.unknown()) }).safeParse(metadata);
	if (!parsed.success) {
		return null;
	}
	const streams = parsed.data.streams.flatMap(stream => {
		const video = videoStreamSchema.safeParse(stream);
		return video.success ? [video.data] : [];
	});
	return primaryVideoStream(streams);
}

/** Return the worker's selected stream index without requiring complete dimensions. */
export function selectVideo(metadata: unknown): number | null {
	return selectVideoTrack(metadata)?.index ?? null;
}

/** Resolve global defaults through channel and captured outer-to-inner program overrides. */
export function audioPreferences(channel: Channel, segment: TimelineSegment, programs: ReadonlyMap<string, AudioPreferences>, defaults: AudioPreferences = {}): AudioPreferences {
	let result = { ...defaults, ...channel.audioPreferences };
	for (const id of segment.programAncestry?.length ? segment.programAncestry : segment.programId ? [segment.programId] : []) {
		result = { ...result, ...programs.get(id) };
	}
	return result;
}

/** Honor language and alternate names, preferring main audio when a requested title is unavailable. */
export function selectAudio(metadata: unknown, preferences: AudioPreferences): number | null {
	if ((!preferences.language && !preferences.title) || !metadata || typeof metadata !== 'object') {
		return null;
	}
	const streams = (metadata as { streams?: unknown }).streams;
	if (!Array.isArray(streams)) {
		return null;
	}
	let candidates = streams.flatMap((stream) => {
		const parsed = audioStreamSchema.safeParse(stream);
		return parsed.success ? [parsed.data] : [];
	});
	if (preferences.language) {
		const language = subtitleLanguageKey(preferences.language);
		const matching = candidates.filter((stream) => stream.language && subtitleLanguageKey(stream.language) === language);
		if (matching.length) {
			candidates = matching;
		}
	}
	let matchedTitle = false;
	if (preferences.title) {
		const title = preferences.title.trim().toLowerCase();
		const matching = candidates.filter((stream) => [stream.title, ...(stream.titleAliases ?? [])]
			.some(value => value?.toLowerCase().includes(title)));
		if (matching.length) {
			candidates = matching;
			matchedTitle = true;
		}
	}
	if (!matchedTitle) {
		const main = candidates.filter(stream => !stream.isCommentary && !stream.isAudioDescription);
		if (main.length) {
			candidates = main;
		}
	}
	candidates.sort((left, right) => Number(Boolean(right.isDefault)) - Number(Boolean(left.isDefault))
		|| (right.channels ?? 0) - (left.channels ?? 0) || left.index - right.index);
	return candidates[0]?.index ?? null;
}

/** Select indexed streams in bounded batches, preserving worker defaults if preparation fails. */
export async function prepareMediaStreams(repository: Repository, channel: Channel, guide: ScheduleGuide, programs: SchedulingProgram[], defaults: AudioPreferences = {}, window?: PlayoutWindow): Promise<PreparedMediaStreams> {
	const result: PreparedMediaStreams = { audio: new Map(), video: new Map(), remoteVideoGeometry: new Map() };
	const preferences = new Map(programs.map((program) => [program.id, program.config.audioPreferences ?? {}]));
	const selected = guide.channels.flatMap((entry) => entry.preview.segments)
		.filter((segment) => segment.channelId === channel.id && segment.mediaItemId)
		.map((segment) => ({ segment, preference: audioPreferences(channel, segment, preferences, defaults) }));
	if (!selected.length) {
		return result;
	}
	try {
		const metadata = await repository.audioMetadata(selected.map(({ segment }) => segment.mediaItemId!));
		const videoByPath = new Map<string, { index: number | null; geometry: DisplayedVideoGeometry | undefined }>();
		const audioByPath = new Map<string, number | null>();
		for (const { segment, preference } of selected) {
			const paths = segment.playbackParts?.length ? segment.playbackParts.map((part) => part.playbackPath) : [segment.playbackPath];
			const parts = playoutPartIndexes(segment, window);
			result.audio.set(segment.id, paths.map((file, index) => {
				if (!file || (parts && !parts.has(index))) {
					return null;
				}
				const key = JSON.stringify([file, preference.language ?? null, preference.title ?? null]);
				if (!audioByPath.has(key)) {
					audioByPath.set(key, selectAudio(metadata.get(file), preference));
				}
				return audioByPath.get(key)!;
			}));
			let remoteGeometry: Array<DisplayedVideoGeometry | null> | undefined;
			result.video.set(segment.id, paths.map((file, index) => {
				if (!file || (parts && !parts.has(index))) {
					return null;
				}
				if (!videoByPath.has(file)) {
					const track = selectVideoTrack(metadata.get(file));
					const geometry = track?.width && track.height && parseRemotePlaybackReference(file)
						? displayedVideoGeometry({ width: track.width, height: track.height }) : undefined;
					videoByPath.set(file, { index: track?.index ?? null, geometry });
				}
				const { index: streamIndex, geometry } = videoByPath.get(file)!;
				if (geometry) {
					remoteGeometry ??= new Array<DisplayedVideoGeometry | null>(paths.length).fill(null);
					remoteGeometry[index] = geometry;
				}
				return streamIndex;
			}));
			if (remoteGeometry) {
				result.remoteVideoGeometry.set(segment.id, remoteGeometry);
			}
		}
	}
	catch {
		// Optional preferences must not prevent publication of playable media.
		result.retry = true;
		return result;
	}
	return result;
}

/** Preserve audio-only callers while sharing the same stream preparation implementation. */
export async function prepareAudio(repository: Repository, channel: Channel, guide: ScheduleGuide, programs: SchedulingProgram[], defaults: AudioPreferences = {}): Promise<PreparedAudio> {
	return (await prepareMediaStreams(repository, channel, guide, programs, defaults)).audio;
}
