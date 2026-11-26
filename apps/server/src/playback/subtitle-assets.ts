import path from 'node:path';
import { isPathWithinRoot } from '../media/path-boundary.js';
import type { RemoteMediaPublishOptions } from './playout-output.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat, writeFile } from 'node:fs/promises';
import { parseRemotePlaybackReference, type Channel, type MediaSubtitleTrack, type ScheduleGuide, type SubtitlePreferences, type TimelineSegment } from '@moirai/shared';
import type { EtvSubtitleSelection } from '@moirai/ersatztv-contract';
import type { Repository } from '../repository/index.js';
import { probeSidecarStreams } from './sidecar-streams.js';
import { creditContext } from './credit-context.js';
import { renderCreditTemplate } from './credit-renderer.js';
import { OPENING_SUBTITLE_BUDGET_MS, SubtitleAssetDeferredError, SubtitleAssetExpiredError, SubtitleAssetQueue, type SubtitleAssetPreparation } from './subtitle-asset-queue.js';
import { isImageSubtitle, resolveSubtitlePreferences, subtitleCandidates, MAX_SUBTITLE_PREPARATION_ATTEMPTS } from './subtitle-selection.js';

import { RemoteSubtitleAssets, RemoteSubtitleDeferredError, REMOTE_SUBTITLE_EXTRACTION_TIMEOUT_MS } from './remote-subtitles.js';
import { isSubtitleSnapshot, subtitleSnapshotFiles, SubtitleSnapshotStore } from './subtitle-snapshots.js';
import { playoutPartIndexes, type PlayoutWindow } from './playout-window.js';

/** Only inherited subtitle fields are needed for main-thread asset preparation. */
export interface SubtitleProgram {
	id: string;
	config: { subtitlePreferences?: SubtitlePreferences | undefined };
}

/** Invoke FFmpeg without a shell and with bounded execution/output. */
const execute = promisify(execFile);
/** Bound local embedded subtitle extraction. */
const SUBTITLE_EXTRACTION_TIMEOUT_MS = 120_000;

/** Choose the most specific configured root containing this sidecar; opening validates real paths. */
function subtitleRoot(file: string, roots: string[] | undefined): string | undefined {
	return roots?.map((root) => path.resolve(root))
		.filter((root) => isPathWithinRoot(root, path.resolve(file)))
		.sort((left, right) => right.length - left.length)[0];
}
/** Prefer the current airing, then upcoming items, while retaining cached historical selections. */
function subtitlePreparationRank(segment: TimelineSegment, now: number): number {
	return Date.parse(segment.finish) <= now ? 2 : Date.parse(segment.start) <= now ? 0 : 1;
}
/** Concrete selections indexed by segment and physical part. */
export type PreparedSubtitles = Map<string, Array<EtvSubtitleSelection | null>> & {
	subtitleMode?: Channel['subtitleMode'];
	retry?: boolean;
	changeBefore?: number;
};

/** Keep selections stable through the part a playback worker may already have opened. */
export interface SubtitlePlaybackState {
	previous: PreparedSubtitles;
	cursor: () => number;
}

/**
 * Prepare immutable subtitle assets before publishing playout. Assets live in per-channel folders;
 * obsolete files are collected only when no worker can retain an earlier playout document.
 */
export class SubtitleAssets {
	readonly issues = new Map<string, string[]>();
	private readonly snapshots: SubtitleSnapshotStore;
	private readonly remoteSubtitles: RemoteSubtitleAssets;
	private readonly queue: SubtitleAssetQueue | undefined;
	private readonly verifiedSidecars = new Map<string, MediaSubtitleTrack[]>();

	constructor(root: string, private readonly repository: Repository, remoteMedia?: RemoteMediaPublishOptions, assetReady?: (channelId: string) => void) {
		this.snapshots = new SubtitleSnapshotStore(root);
		this.remoteSubtitles = new RemoteSubtitleAssets(this.snapshots, remoteMedia);
		this.queue = assetReady ? new SubtitleAssetQueue(assetReady) : undefined;
	}

	/** Interrupt optional remote work when a viewer promotes an existing background pass. */
	promote(channelId: string): void {
		this.remoteSubtitles.promote(channelId);
	}

	/** Stop remote extraction before the synchronizer waits for active preparation to finish. */
	async close(): Promise<void> {
		this.remoteSubtitles.close();
		await this.queue?.close();
	}

	/** Give newly prepared snapshots time to reach a publication before collecting them. */
	protects(channelId: string): boolean {
		return this.queue?.protects(channelId) ?? false;
	}

	/** Stop preparing files owned by a deleted channel. */
	async remove(channelId: string): Promise<void> {
		this.remoteSubtitles.promote(channelId);
		await this.queue?.remove(channelId);
	}

	/** Resolve inherited preferences against the program path captured by materialization. */
	preferences(channel: Channel, segment: TimelineSegment, programs: Map<string, SubtitlePreferences>): SubtitlePreferences {
		const ancestry = segment.programAncestry?.length ? segment.programAncestry : segment.programId ? [segment.programId] : [];
		return resolveSubtitlePreferences(channel.subtitlePreferences, ancestry.map(id => programs.get(id)));
	}

	/** Resolve selections while limiting uncached remote work to one background file per pass. */
	async prepare(
		channel: Channel,
		guide: ScheduleGuide,
		programs?: Promise<SubtitleProgram[]>,
		isLive: () => boolean = () => false,
		mode?: Channel['subtitleMode'],
		window?: PlayoutWindow,
		playback?: SubtitlePlaybackState,
	): Promise<PreparedSubtitles> {
		try {
			return await this.prepareSelections(channel, guide, programs, isLive, mode, window, playback);
		}
		catch {
			this.issues.set(channel.id, ['Unable to prepare optional subtitles; playback will continue without them']);
			return Object.assign(new Map(), { retry: true, ...(mode && { subtitleMode: mode }) });
		}
	}

	/** Resolve metadata and prepare selections, omitting individual failed subtitles. */
	private async prepareSelections(
		channel: Channel,
		guide: ScheduleGuide,
		suppliedPrograms: Promise<SubtitleProgram[]> | undefined,
		isLive: () => boolean,
		mode?: Channel['subtitleMode'],
		window?: PlayoutWindow,
		playback?: SubtitlePlaybackState,
	): Promise<PreparedSubtitles> {
		const openingDeadline = performance.now() + OPENING_SUBTITLE_BUDGET_MS;
		const result: PreparedSubtitles = new Map();
		const programs = new Map((await (suppliedPrograms ?? this.repository.listPrograms())).map((program) => [program.id, program.config.subtitlePreferences ?? {}]));
		const segments = guide.channels.flatMap((entry) => entry.preview.segments)
			.filter((segment) => segment.channelId === channel.id && segment.mediaItemId);
		const selected = segments.filter((segment) => {
			const preferences = this.preferences(channel, segment, programs);
			return preferences.creditsTemplateId || (preferences.policy && preferences.policy !== 'off');
		});
		const subtitleMode = mode ?? (channel.subtitlePreferences?.creditsTemplateId || selected.some((segment) => this.preferences(channel, segment, programs).creditsTemplateId)
			? 'burn' : channel.subtitleMode);
		result.subtitleMode = subtitleMode;
		channel = { ...channel, subtitleMode };
		const issues = new Set<string>();
		const sidecarStreams = new Map<string, Promise<MediaSubtitleTrack[]>>();
		const prepared = new Map<string, Promise<EtvSubtitleSelection | null>>();
		const retainedSnapshots = new Map<string, Promise<boolean>>();
		if (selected.length === 0) {
			this.issues.set(channel.id, []);
			return result;
		}

		const media = await this.repository.creditTemplates.media(selected.map((segment) => segment.mediaItemId!));
		const sidecarLibraries = selected.flatMap((segment) => {
			const item = media.get(segment.mediaItemId!);
			const preferences = this.preferences(channel, segment, programs);
			if (!item || !preferences.policy || preferences.policy === 'off' || (item.kind === 'music-video' && preferences.creditsTemplateId)) {
				return [];
			}
			return [...item.subtitleTracks, ...item.parts.flatMap((part) => part.subtitleTracks)]
				.some((track) => track.sourceType === 'sidecar') ? [item.libraryId] : [];
		});
		const roots = sidecarLibraries.length ? await this.repository.getLibrarySubtitleRoots(sidecarLibraries) : new Map<string, string[]>();

		const templates = new Map((await this.repository.creditTemplates.list()).map((template) => [template.id, template]));
		const now = Date.now();
		selected.sort((left, right) => subtitlePreparationRank(left, now) - subtitlePreparationRank(right, now)
			|| Date.parse(left.start) - Date.parse(right.start));
		let remoteExtraction: { path: string; deadline: number } | undefined;
		for (const segment of selected) {
			const item = media.get(segment.mediaItemId!);
			if (!item) {
				issues.add(`${segment.title}: subtitle metadata is unavailable`);
				continue;
			}
			const preferences = this.preferences(channel, segment, programs);
			const parts = segment.playbackParts?.length ? segment.playbackParts : [{ playbackPath: item.playbackPath, durationSeconds: item.durationSeconds ?? 0 }];
			const included = playoutPartIndexes(segment, window);
			const choices: Array<EtvSubtitleSelection | null> = [];
			const previous = playback?.previous.get(segment.id);
			let partStartMs = 0;
			for (const [index, part] of parts.entries()) {
				const duration = Math.round(part.durationSeconds * 1_000);
				if (included && !included.has(index)) {
					choices.push(null);
					partStartMs += duration;
					continue;
				}
				const sourceStart = Date.parse(segment.start) + partStartMs - Math.round(segment.sourceStartSeconds * 1_000);
				const partStart = Math.max(Date.parse(segment.start), sourceStart);
				const partFinish = Math.min(Date.parse(segment.finish), sourceStart + duration);
				const prepare = this.queue?.at(channel.id, partStart, partFinish, () =>
					isLive() && partStart <= Date.now() && partFinish > Date.now() ? openingDeadline - performance.now() : 0);
				try {
					if (preferences.creditsTemplateId && item.kind === 'music-video') {
						const template = templates.get(preferences.creditsTemplateId);
						if (!template) {
							throw new Error('Selected credit template is missing');
						}
						const context = creditContext(item, channel);
						const key = JSON.stringify({ source: template.source, context });
						const file = await this.snapshots.asset(channel.id, key, '.ass', async (destination) => {
							await writeFile(destination, await renderCreditTemplate(template.source, context));
						}, prepare);
						choices.push({ path: file, offsetMs: partStartMs });
					}
					else {
						const physicalPart = item.parts[index];
						const tracks: MediaSubtitleTrack[] = [];
						for (const candidate of preferences.policy && preferences.policy !== 'off' ? [...item.subtitleTracks, ...item.parts.flatMap((value) => value.subtitleTracks)] : []) {
							if (candidate.partNumber !== null && candidate.partNumber !== (physicalPart?.number ?? 1)) {
								continue;
							}
							if (candidate.sourceType === 'sidecar' && candidate.format === 'vobsub') {
								const file = candidate.playbackPaths.find((file) => file.toLowerCase().endsWith('.idx'));
								if (!file) {
									continue;
								}
								let streams = sidecarStreams.get(candidate.id);
								if (!streams) {
									streams = this.snapshots.sidecar(channel.id, candidate, file, subtitleRoot(file, roots.get(item.libraryId)), channel.ffprobePath ?? 'ffprobe', prepare)
										.then(snapshot => this.sidecarStreams(snapshot, { ...candidate, playbackPaths: [snapshot] }, channel.ffprobePath ?? 'ffprobe', prepare)).catch(error => {
											if (error instanceof SubtitleAssetDeferredError || error instanceof SubtitleAssetExpiredError) {
												sidecarStreams.delete(candidate.id);
												throw error;
											}
											issues.add(`${item.title}: unable to read a VobSub sidecar; other subtitle tracks remain available`);
											result.retry = true;
											return [];
										});
									sidecarStreams.set(candidate.id, streams);
								}
								tracks.push(...await streams);
							}
							else {
								tracks.push(candidate);
							}
						}
						const candidates = subtitleCandidates(tracks, preferences, physicalPart?.number ?? 1);
						if (preferences.title && preferences.policy && preferences.policy !== 'off' && !candidates.length) {
							issues.add(`${item.title} (part ${physicalPart?.number ?? 1}): no eligible subtitle matches the requested title; check the title, language, and selection settings`);
						}

						let choice: EtvSubtitleSelection | null = null;
						let deferred = false;
						for (const track of candidates.slice(0, MAX_SUBTITLE_PREPARATION_ATTEMPTS)) {
							const key = JSON.stringify([track.sourceType, track.streamIndex, track.playbackPaths, part.playbackPath, channel.subtitleMode, roots.get(item.libraryId)]);
							try {
								let preparation = prepared.get(key);
								if (!preparation) {
									preparation = this.prepareTrack(channel, track, part.playbackPath, subtitleRoot(track.playbackPaths[0] ?? '', roots.get(item.libraryId)), item.fileModifiedAt ?? item.updatedAt, () => {
										const now = Date.now();
										if (prepare) {
											return partFinish > now ? REMOTE_SUBTITLE_EXTRACTION_TIMEOUT_MS : 0;
										}
										if (isLive() || partFinish <= now || (remoteExtraction && remoteExtraction.path !== part.playbackPath)) {
											return 0;
										}
										remoteExtraction ??= { path: part.playbackPath, deadline: now + REMOTE_SUBTITLE_EXTRACTION_TIMEOUT_MS };
										return Math.max(0, remoteExtraction.deadline - now);
									}, prepare);
									prepared.set(key, preparation);
								}
								choice = await preparation;
								if (choice) {
									if (track.sourceType === 'sidecar') {
										choice = { ...choice, offsetMs: track.partNumber === null ? partStartMs : 0 };
									}
									break;
								}
							}
							catch (cause) {
								if (cause instanceof SubtitleAssetExpiredError) {
									// The same source may still be needed by a later airing in this pass.
									prepared.delete(key);
									break;
								}
								if (cause instanceof SubtitleAssetDeferredError && (prepare || !(cause instanceof RemoteSubtitleDeferredError))) {
									prepared.delete(key);
									issues.add(cause.message);
									result.retry = true;
									break;
								}
								if (cause instanceof RemoteSubtitleDeferredError) {
									deferred = true;
									continue;
								}
								const message = cause instanceof Error && !('cmd' in cause) ? cause.message : 'Unable to prepare the selected subtitle';
								issues.add(`${item.title}: ${message}`);
								result.retry = true;
							}
						}
						if (!choice && deferred) {
							issues.add(new RemoteSubtitleDeferredError().message);
							result.retry = true;
						}
						choices.push(choice);
					}
				}
				catch (cause) {
					choices.push(null);
					if (!(cause instanceof SubtitleAssetExpiredError)) {
						const message = cause instanceof Error && !('cmd' in cause) ? cause.message : 'Unable to prepare the selected subtitle';
						issues.add(`${item.title}: ${message}`);
						result.retry = true;
					}
				}
				if (playback && previous && index < previous.length && JSON.stringify(previous[index]) !== JSON.stringify(choices[index])) {
					const prior = previous[index];
					let available = true;
					if (prior?.path) {
						let complete = retainedSnapshots.get(prior.path);
						if (!complete) {
							complete = Promise.all(subtitleSnapshotFiles(prior.path).map(isSubtitleSnapshot)).then(files => files.every(Boolean));
							retainedSnapshots.set(prior.path, complete);
						}
						available = await complete;
					}
					if (available) {
						if (partStart <= playback.cursor()) {
							choices[index] = prior ?? null;
						}
						else {
							result.changeBefore = Math.min(result.changeBefore ?? Infinity, partStart);
						}
					}
				}
				partStartMs += duration;
			}
			result.set(segment.id, choices);
		}
		this.issues.set(channel.id, [...issues].slice(0, 100));
		return result;
	}

	/** Reuse inspection of immutable sidecars and share uncached probes with other optional assets. */
	private async sidecarStreams(file: string, track: MediaSubtitleTrack, ffprobe: string, prepare?: SubtitleAssetPreparation): Promise<MediaSubtitleTrack[]> {
		if (!prepare) {
			return probeSidecarStreams(file, track, ffprobe);
		}
		const key = JSON.stringify([file, track, ffprobe]);
		const cached = this.verifiedSidecars.get(key);
		if (cached) {
			return cached;
		}
		return prepare(key, async signal => {
			const streams = await probeSidecarStreams(file, track, ffprobe, signal);
			if (this.verifiedSidecars.size >= 128) {
				this.verifiedSidecars.delete(this.verifiedSidecars.keys().next().value!);
			}
			this.verifiedSidecars.set(key, streams);
			return streams;
		});
	}

	/** Prepare one candidate without timing offsets; part modification versions invalidate remote assets. */
	private async prepareTrack(
		channel: Channel,
		track: MediaSubtitleTrack,
		playbackPath: string,
		root: string | undefined,
		sourceVersion = '',
		remoteTimeBudget: () => number = () => 0,
		prepare?: SubtitleAssetPreparation,
	): Promise<EtvSubtitleSelection | null> {
		const remote = parseRemotePlaybackReference(playbackPath);
		if (remote) {
			if (track.sourceType === 'sidecar') {
				throw new Error('Selected subtitle requires a local file');
			}

			if (channel.subtitleMode === 'burn' && !isImageSubtitle(track) && track.streamIndex !== null) {
				return this.remoteSubtitles.prepare(channel, track, remote, playbackPath, sourceVersion, remoteTimeBudget, prepare);
			}

			return track.streamIndex === null ? null : { streamIndex: track.streamIndex };
		}

		if (track.sourceType === 'sidecar') {
			let file = track.format === 'vobsub' ? track.playbackPaths.find(file => file.toLowerCase().endsWith('.idx')) : track.playbackPaths[0];
			if (!file) {
				throw new Error('Selected subtitle has no playback path');
			}
			await stat(file);
			if (track.format !== 'vobsub') {
				file = await this.snapshots.sidecar(channel.id, track, file, root, channel.ffprobePath ?? 'ffprobe', prepare);
				const streams = await this.sidecarStreams(file, track, channel.ffprobePath ?? 'ffprobe', prepare);
				if (track.streamIndex === null ? streams.length !== 1 : !streams.some(stream => stream.streamIndex === track.streamIndex)) {
					throw new Error('Selected sidecar has no unambiguous subtitle stream');
				}
			}
			return { path: file, ...(track.streamIndex === null ? {} : { streamIndex: track.streamIndex }) };
		}
		if (channel.subtitleMode === 'burn' && !isImageSubtitle(track)) {
			const source = await stat(playbackPath);
			const key = JSON.stringify({ path: playbackPath, size: source.size, modified: source.mtimeMs, stream: track.streamIndex });
			const file = await this.snapshots.asset(channel.id, key, '.ass', async (destination, signal) => {
				const operation = execute(
					channel.ffmpegPath ?? 'ffmpeg',
					['-nostdin', '-v', 'error', '-y', '-i', playbackPath, '-map', `0:${track.streamIndex}`, '-c:s', 'ass', '-f', 'ass', destination],
					{ timeout: SUBTITLE_EXTRACTION_TIMEOUT_MS, maxBuffer: 1_048_576, signal, killSignal: 'SIGKILL' },
				);
				const reaped = new Promise<void>(resolve => operation.child.once('close', () => resolve()));
				try {
					await operation;
				}
				finally {
					await reaped;
				}
			}, prepare);
			return { path: file };
		}
		return track.streamIndex === null ? null : { streamIndex: track.streamIndex };
	}
}
