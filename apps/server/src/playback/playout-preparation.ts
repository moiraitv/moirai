import { graphicsPreparationBudget, preparePlayoutGraphicsLabels, type PlayoutGraphics } from '../graphics/segments.js';
import { timeAsyncPhase, timePhase } from '../scheduling/job-timing.js';
import type { AudioPreferences, Channel, ScheduleGuide, SchedulingProgram } from '@moirai/shared';
import type { Repository } from '../repository/index.js';
import { readCommittedChannelScheduleSnapshot } from '../guide/schedule-guide.js';
import type { GraphicsTimingCommit } from '../graphics/timing-bounds.js';
import { resolveSubtitlePreferences } from './subtitle-selection.js';
import { prepareMediaStreams, type RemoteVideoGeometry } from './audio-selection.js';
import { buildEtvPlayoutFiles, type PlayoutFallback, type RemoteMediaPublishOptions } from './playout-output.js';
import type { PreparedSubtitles, SubtitleProgram } from './subtitle-assets.js';
import { externalFileRevision } from './external-media-reference.js';
import { guideForPlayout, intersectsPlayout, type PlayoutWindow } from './playout-window.js';

/** Resolve preferences from the committed inheritance path, including future airings. */
export function playoutSubtitleMode(channel: Channel, guide: ScheduleGuide, programs: SubtitleProgram[]): Channel['subtitleMode'] {
	if (channel.subtitlePreferences?.creditsTemplateId) {
		return 'burn';
	}
	const preferences = new Map(programs.map(program => [program.id, program.config.subtitlePreferences]));
	const credits = guide.channels.some(entry => entry.preview.segments.some(segment => {
		const ancestry = segment.programAncestry?.length ? segment.programAncestry : segment.programId ? [segment.programId] : [];
		return segment.mediaItemId && resolveSubtitlePreferences(channel.subtitlePreferences, ancestry.map(id => preferences.get(id))).creditsTemplateId;
	}));
	return credits ? 'burn' : channel.subtitleMode;
}

/** Bind all finite sources in a publication to the same address revision for every file request. */
export async function prepareExternalFileRevisions(
	repository: Pick<Repository, 'externalFileSources'>,
	guide: ScheduleGuide,
	remoteMedia?: RemoteMediaPublishOptions,
): Promise<RemoteMediaPublishOptions | undefined> {
	if (!remoteMedia) {
		return undefined;
	}
	const ids = new Set(guide.channels.flatMap(entry => entry.preview.segments.flatMap(segment =>
		segment.externalSourceType === 'http-file' && segment.programId ? [segment.programId] : [])));
	if (ids.size === 0) {
		return remoteMedia;
	}
	const sources = await repository.externalFileSources([...ids]);
	const fileRevisions = new Map([...sources].map(([id, url]) => [id, externalFileRevision(remoteMedia.secret, url)]));
	return { ...remoteMedia, fileRevisions };
}

/** Read-only worker requests retain full committed guides and transfer only optional asset work. */
export type PlayoutReadRequest = {
	kind: 'playout-preparation' | 'playout-documents';
	channelId: string;
	timeZone: string;
	startDate: string;
	days: number;
	publicUrl?: string;
	live?: boolean;
	priority?: Int32Array<SharedArrayBuffer>;
	fallback?: PlayoutFallback;
	subtitles?: PreparedSubtitles;
	remoteMedia?: RemoteMediaPublishOptions;
	window?: PlayoutWindow;
};

/** Compact main-thread work for optional subtitle assets; no primary guide transfer is required. */
export interface PlayoutPreparation {
	channel: Channel;
	guide: ScheduleGuide;
	programs: SubtitleProgram[];
	graphics?: PlayoutGraphics;
	subtitleMode?: Channel['subtitleMode'];
}

/** Keep indexed source geometry out of the published ErsatzTV documents. */
export interface PreparedPlayoutDocuments {
	files: Map<string, string>;
	remoteVideoGeometry: RemoteVideoGeometry;
	retryStreams?: boolean;
}

/** Keep one coherent playout snapshot per executing worker, discarded on authoritative invalidation. */
export class PlayoutPreparationReader {
	private snapshot: { key: string; channel: Channel; guide: ScheduleGuide; status: GraphicsTimingCommit | null; programs: SchedulingProgram[]; audioPreferences: AudioPreferences } | null = null;

	constructor(private readonly repository: Repository) {}

	/** Release stale full guides after timeline, presentation, or selection configuration changes. */
	invalidate(): void {
		this.snapshot = null;
	}

	/** Prepare optional assets or complete documents without transferring and reparsing the full guide. */
	async read(request: PlayoutReadRequest): Promise<PlayoutPreparation | PreparedPlayoutDocuments> {
		const key = JSON.stringify([request.channelId, request.timeZone, request.startDate, request.days, request.window]);
		if (!this.snapshot || this.snapshot.key !== key) {
			const [channel, { guide, status }, programs, settings] = await timeAsyncPhase('read', () => Promise.all([
				this.repository.getChannel(request.channelId),
				readCommittedChannelScheduleSnapshot(
					this.repository, 
					request.timeZone, 
					request.channelId,
					request.startDate, 
					request.days, 
					request.days,
					request.window,
				),
				this.repository.listPrograms(),
				this.repository.getPlaybackSettings(),
			]));
			if (!channel) {
				throw new Error('Channel not found');
			}
			this.snapshot = { key, channel, guide, status, programs, audioPreferences: settings.audioPreferences };
		}
		const { channel, guide, status, programs, audioPreferences } = this.snapshot;
		if (request.kind === 'playout-documents') {
			const activeGuide = guideForPlayout(guide, request.window);
			const [streams, remoteMedia] = await timeAsyncPhase('read', () => Promise.all([
				prepareMediaStreams(this.repository, channel, activeGuide, programs, audioPreferences, request.window),
				prepareExternalFileRevisions(this.repository, activeGuide, request.remoteMedia),
			]));
			const files = timePhase('compute', () => buildEtvPlayoutFiles(
				[channel], 
				guide, 
				new Map([[channel.id, request.fallback!]]),
				request.subtitles, 
				streams.audio, 
				streams.video,
				remoteMedia,
				request.window,
			));
			return { files, remoteVideoGeometry: streams.remoteVideoGeometry, ...(streams.retry && { retryStreams: true }) };
		}

		// Retain only spans requiring physical subtitle or credit assets on the main thread.
		const preferences = new Map(programs.map(program => [program.id, program.config.subtitlePreferences ?? {}]));
		const compact = { ...guide, channels: guide.channels.map(entry => ({ ...entry,
			preview: { ...entry.preview, segments: entry.preview.segments.filter(segment => {
				if (segment.externalSourceType) {
					return true;
				}
				if (request.window && !intersectsPlayout(segment, request.window)) {
					return false;
				}
				const ancestry = segment.programAncestry?.length ? segment.programAncestry : segment.programId ? [segment.programId] : [];
				const resolved = resolveSubtitlePreferences(channel.subtitlePreferences, ancestry.map(id => preferences.get(id)));
				return segment.mediaItemId && (resolved.creditsTemplateId || (resolved.policy && resolved.policy !== 'off'));
			}) }, entries: [],
		})) };
		const referenced = new Set(compact.channels.flatMap(entry => entry.preview.segments.flatMap(segment =>
			segment.programAncestry?.length ? segment.programAncestry : segment.programId ? [segment.programId] : [])));
		const assetPrograms = programs.filter(program => referenced.has(program.id)).map(program => ({
			id: program.id, config: program.config.subtitlePreferences ? { subtitlePreferences: program.config.subtitlePreferences } : {},
		}));
		const segments = guide.channels[0]?.preview.segments ?? [];
		const graphics = await timeAsyncPhase('read', () => preparePlayoutGraphicsLabels(
			this.repository,
			channel,
			segments,
			request.timeZone,
			request.publicUrl ?? 'http://localhost',
			() => graphicsPreparationBudget[request.live || (request.priority && Atomics.load(request.priority, 0)) ? 'live' : 'background'],
			{ startDate: guide.startDate, days: guide.days },
			request.window,
			status,
		));
		return { channel, guide: compact, programs: assetPrograms, subtitleMode: playoutSubtitleMode(channel, guide, programs), ...(graphics ? { graphics } : {}) };
	}
}
