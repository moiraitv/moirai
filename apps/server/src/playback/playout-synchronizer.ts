import type { GraphicsWeather } from '../graphics/weather.js';
import type { CustomGraphicsCanvas } from '../graphics/custom-canvas.js';
import type { WeatherDemand, WeatherDemandCoordinator } from '../weather/demand.js';
import type { GraphicsClock } from '../graphics/clock.js';
import { ETV_EXTERNAL_RTSP_CALLBACK_TIMEOUT_MS, type EtvCanvasGraphicsLayer } from '@moirai/ersatztv-contract';
import { resumeRtspGraphics, type PublishedRtspGraphics, type RtspGraphicsLayer } from '../graphics/rtsp-playout.js';
import { GraphicsSnapshots, type GraphicsSnapshotRetries } from '../graphics/snapshots.js';
import { graphicsPreparationBudget, preparePlayoutGraphicsLabels } from '../graphics/segments.js';
import { graphicsFolder } from '../graphics/assets.js';
import { decorateGraphics } from '../graphics/playout.js';
import { EMPTY_RTSP_GRAPHICS_REVISION, rtspGraphicsPublicationKey } from './external-media-reference.js';
import type { ExternalMediaService } from '../media/external-media-service.js';
import { ensurePrivateDirectory } from '../operations/private-storage.js';
import { playoutSubtitleMode, prepareExternalFileRevisions, type PlayoutPreparation, type PreparedPlayoutDocuments } from './playout-preparation.js';
import { PlayoutPublisher, PLAYOUT_FILENAME, type PlayoutPublication } from './playout-publisher.js';
import { guideForPlayout, PLAYOUT_READER_GRACE_MS, PLAYOUT_REFILL_MS, PLAYOUT_RUNWAY_MS, PLAYOUT_TUNE_RUNWAY_MS, type PlayoutWindow } from './playout-window.js';
import type { SchedulingWorkerPool } from '../scheduling/worker-pool.js';
import type { MarkerDemand } from '../scheduling/marker-spans.js';
import { prepareMediaStreams, type PreparedMediaStreams } from './audio-selection.js';
import { SubtitleAssets, type PreparedSubtitles } from './subtitle-assets.js';
import { subtitleSnapshotFiles } from './subtitle-snapshots.js';
import { lstat, readdir, realpath, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Temporal } from '@js-temporal/polyfill';
import type { FastifyBaseLogger } from 'fastify';
import { MOCK_WEATHER_SOURCE, XMLTV_EPG_DAYS, type Channel, type ExternalMediaSourceType, type LiveEvent } from '@moirai/shared';
import { buildEtvPlayoutFiles, MIN_PLAYOUT_DAYS, type PlayoutFallback, type RemoteMediaPublishOptions } from './playout-output.js';
import type { FallbackFillerStore } from './fallback-filler-store.js';
import type { LiveEventPublisher } from '../operations/live-events.js';
import type { Repository } from '../repository/index.js';
import {
	readCommittedChannelScheduleGuide,
	readCommittedChannelScheduleSnapshot,
	readCommittedGuideAfterMaterializing,
} from '../guide/schedule-guide.js';
import { currentTimestamp } from '../time.js';

/** Stable channel identifiers accepted as private directory names. */
const CHANNEL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** The requested generation became unavailable during a live tune. */
class TunePlayoutUnavailableError extends Error {
	readonly statusCode = 503;

	constructor() {
		super('Committed playout is not ready for this tune');
	}
}

/** Public synchronization health used by playback readiness. */
export interface PlayoutSynchronizationHealth {
	status: 'ready' | 'degraded';
	detail?: string;
}

/** Safe per-channel playout failure exposed through playback status. */
export interface PlayoutSynchronizationFailure {
	message: string;
	failedAt: string;
}

/** Identify the source format a worker can reach in the currently published playout. */
interface PublishedExternalAiring {
	segmentId: string;
	start: number;
	finish: number;
	programId: string;
	sourceType: ExternalMediaSourceType;
}

/** A source whose measured geometry can change the native overlays in a published document. */
interface GeometryInput {
	programId: string;
	type: ExternalMediaSourceType;
	geometry: ReturnType<NonNullable<ExternalMediaService['graphicsGeometry']>>;
}

/** All inputs needed to reuse one publication and collect its unreferenced assets later. */
interface PublishedChannel {
	publication: PlayoutPublication;
	revision: string;
	channelUpdatedAt: string;
	labelRevision: string | undefined;
	weatherRevision: number | undefined;
	day: string;
	retryAt: number;
	geometry: GeometryInput[];
	graphics: Map<string, number>;
	subtitleFiles: readonly string[];
	subtitles: PreparedSubtitles;
}

/** Retired versions can stop accepting callbacks while an earlier callback still needs their files. */
type RetainedRtspGraphics = PublishedRtspGraphics & { retireAt?: number; usedUntil?: number };

/** Preserve an active callback lease when identical graphics are republished. */
function currentRtspGraphics(published: PublishedRtspGraphics, previous?: RetainedRtspGraphics): RetainedRtspGraphics {
	const usedUntil = previous?.usedUntil;
	return { ...published, ...(usedUntil !== undefined && { usedUntil }) };
}

/** Identify inputs that must be current before starting a playback worker. */
function requiredRevision(playoutRevision: string | undefined, channel: Channel, fallback: PlayoutFallback): string {
	return JSON.stringify([playoutRevision, channel.updatedAt, fallback]);
}

/** Preserve both files of paired VobSub selections alongside standalone subtitle snapshots. */
function subtitleFiles(selections: PreparedSubtitles): string[] {
	return [...new Set([...selections.values()].flat().flatMap(selection =>
		selection?.path ? subtitleSnapshotFiles(selection.path) : []))];
}

/** A lost referenced snapshot needs a new preparation even when the documents remain intact. */
async function assetsPresent(state: PublishedChannel, keepFrom = -Infinity): Promise<boolean> {
	try {
		const graphics = [...state.graphics].filter(([, finish]) => finish > keepFrom).map(([file]) => file);
		return (await Promise.all([...graphics, ...state.subtitleFiles].map(async file => (await lstat(file)).isFile()))).every(Boolean);
	}
	catch {
		return false;
	}
}

/**
 * Materialize committed rolling timelines as validated daily ErsatzTV playout documents. The
 * synchronizer coalesces per-channel writes, atomically replaces output, removes deleted-channel
 * state, and exposes failures to playback readiness.
 */
export class PlayoutSynchronizer {
	private readonly active = new Map<string, Promise<string>>();
	private readonly pending = new Set<string>();
	private readonly externalCutovers = new Map<string, string>();
	private readonly liveChannels = new Set<string>();
	private readonly configurationWrites = new Map<string, Promise<unknown>>();
	private readonly subtitleModes = new Map<string, Channel['subtitleMode']>();
	private readonly failures = new Map<string, PlayoutSynchronizationFailure>();
	private readonly publisher = new PlayoutPublisher();
	private readonly published = new Map<string, PublishedChannel>();
	private readonly activationWaiters = new Map<string, Set<() => void>>();
	private readonly subtitleRefreshes = new Map<string, NodeJS.Timeout>();
	private timer: NodeJS.Timeout | null = null;
	private timerDue = Infinity;
	private background: Promise<void> | null = null;
	private running = false;
	/** Subtitle rendering and persistent per-channel preparation issues. */
	readonly subtitles: SubtitleAssets;
	/** Optional loopback renderer used when publishing live clock layers. */
	graphicsClock: GraphicsClock | undefined;

	/** Weather sources are opened once for the committed playout lifecycle. */
	graphicsWeather: GraphicsWeather | undefined;
	customGraphics: CustomGraphicsCanvas | undefined;
	/** Look up already measured external dimensions without waiting for upstream. */
	externalGraphicsGeometry: ExternalMediaService['graphicsGeometry'] | undefined;
	/** Submit optional graphics lookups after playable output is committed. */
	requestGraphicsMarkers?: (demand: MarkerDemand[]) => Promise<unknown>;
	/** Schedule-driven cache shared by all channels. */
	weatherDemand?: WeatherDemandCoordinator;
	/** Graphics preparation warnings by channel. */
	readonly graphicsIssues = new Map<string, string>();
	/** Query worker ownership before collecting obsolete assets. */
	consumerActive: (channelId: string) => boolean = () => false;
	/** Only a launched worker could have selected subtitles from an earlier publication. */
	readerActive: (channelId: string) => boolean = () => false;
	/** Latest completed timeline cursor from the current worker, when observable. */
	consumerProgress: (channelId: string) => number | undefined = () => undefined;
	private readonly graphicsLeases = new Map<string, Map<string, number>>();
	private readonly graphicsRetries = new Map<string, GraphicsSnapshotRetries>();
	/** Current worker substitutions only. The guide and recovery lookup retain the original airing. */
	readonly externalFallbacks = new Map<string, string>();
	private readonly externalChannels = new Map<string, PublishedExternalAiring[]>();
	private readonly rtspGraphics = new Map<string, Map<string, RetainedRtspGraphics>>();
	/** Stop an incompatible worker before publishing replacement playout. */
	beforeSubtitleModeChange: (id: string, mode: Channel['subtitleMode'], external?: boolean, sourceTypeCutover?: boolean) => Promise<void> = async () => {};

	constructor(
		private readonly repository: Repository,
		private readonly root: string,
		private readonly timeZone: string,
		private readonly intervalSeconds: number,
		private readonly ensureMaterialized: (channelId: string) => Promise<boolean | void>,
		private readonly fallbackFillers: FallbackFillerStore,
		private readonly events: LiveEventPublisher,
		private readonly logger: FastifyBaseLogger,
		private readonly workers?: SchedulingWorkerPool,
		private readonly guideDays = XMLTV_EPG_DAYS,
		private readonly graphicsRoot = graphicsFolder(root),
		private readonly graphicsFfprobe = 'ffprobe',
		private readonly publicUrl = 'http://localhost',
		private readonly remoteMedia?: RemoteMediaPublishOptions,
	) {
		this.subtitles = new SubtitleAssets(root, repository, remoteMedia, channelId => this.refreshSubtitles(channelId));
	}

	/** Serialize worker configuration delivery with playout publication for the same channel. */
	async withChannelConfiguration<T>(channelId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.configurationWrites.get(channelId);
		const pending = (previous ?? Promise.resolve()).catch(() => undefined).then(operation);
		this.configurationWrites.set(channelId, pending);
		try {
			return await pending;
		}
		finally {
			if (this.configurationWrites.get(channelId) === pending) {
				this.configurationWrites.delete(channelId);
			}
		}
	}

	/** Resolve launch options outside the lock and start against the publication and its worker configuration. */
	async withTuneConfiguration<Options, Session>(
		channel: Channel,
		configure: (channel: Channel) => Promise<Options>,
		launch: (options: Options, channel: Channel) => Promise<Session>,
		preflight?: () => Promise<void>,
	): Promise<Session> {
		const channelId = channel.id;
		/** Resolve options in parallel with preparation and observe errors from superseded versions. */
		const resolveOptions = (input: Channel): Promise<Options> => {
			const options = Promise.resolve().then(() => configure(input));
			void options.catch(() => undefined);
			return options;
		};
		let options: Promise<Options> | undefined;
		for (;;) {
			const state = this.published.get(channelId);
			if (state && state.channelUpdatedAt !== channel.updatedAt) {
				const latest = await this.repository.getChannel(channelId);
				if (!latest) {
					throw new TunePlayoutUnavailableError();
				}
				if (latest.updatedAt !== channel.updatedAt) {
					channel = latest;
					options = undefined;
				}
			}
			options ??= resolveOptions(channel);
			const reusable = state && await this.verifyTunePublication(channel, state);
			if (state !== this.published.get(channelId)) {
				continue;
			}
			if (!reusable) {
				await this.waitForActivation(channelId);
				if (state === this.published.get(channelId)) {
					throw new TunePlayoutUnavailableError();
				}
				continue;
			}

			if (preflight) {
				await preflight();
				preflight = undefined;
				if (!reusable()) {
					continue;
				}
			}
			const configured = await options.then(value => ({ value }), error => {
				if (reusable()) {
					throw error;
				}
				return undefined;
			});
			if (!configured) {
				continue;
			}
			const started = await this.withChannelConfiguration(channelId, async () =>
				reusable() ? { session: await launch(configured.value, channel) } : undefined);
			if (started) {
				return started.session;
			}
		}
	}

	/** Promote shared preparation and wake as soon as it installs a new worker configuration. */
	private async waitForActivation(channelId: string): Promise<void> {
		const waiters = this.activationWaiters.get(channelId) ?? new Set();
		this.activationWaiters.set(channelId, waiters);
		let wake!: () => void;
		const activated = new Promise<void>(resolve => {
			wake = resolve;
			waiters.add(wake);
		});
		try {
			await Promise.race([activated, this.syncChannel(channelId, true)]);
		}
		finally {
			waiters.delete(wake);
			if (!waiters.size) {
				this.activationWaiters.delete(channelId);
			}
		}
	}

	/** Batch late assets into one follow-up publication without delaying an existing tune. */
	private refreshSubtitles(channelId: string): void {
		if (!this.running || this.subtitleRefreshes.has(channelId)) {
			return;
		}
		this.subtitleRefreshes.set(channelId, setTimeout(() => {
			this.subtitleRefreshes.delete(channelId);
			void this.syncChannel(channelId).catch(() => undefined);
		}, 1_000).unref());
	}

	/** Verify files before locking, then recheck publication ownership, inputs, and runway at launch. */
	private async verifyTunePublication(channel: Channel, state: PublishedChannel): Promise<(() => boolean) | undefined> {
		const fallback = await this.fallbackFillers.resolve(channel.id);
		/** Recheck eligibility after asynchronous disk reads and again with the configuration lock held. */
		const current = (): boolean => {
			const now = Date.now();
			return this.published.get(channel.id) === state && !this.externalCutovers.has(channel.id)
				&& state.publication.start <= now && state.publication.finish >= now + PLAYOUT_TUNE_RUNWAY_MS
				&& state.revision === requiredRevision(this.workers?.playoutRevision(channel.id), channel, {
					...fallback, externalSegmentId: this.externalFallbacks.get(channel.id),
				});
		};
		const owner = await realpath(this.channelFolder(channel.id)).catch(() => undefined);
		if (current() && owner === path.dirname(state.publication.directory)
			&& await this.publisher.matches(owner, state.publication) && await assetsPresent(state, Date.now() - PLAYOUT_READER_GRACE_MS)) {
			return current;
		}
		return undefined;
	}

	/** Return the rendering mode used by the latest prepared channel playout. */
	subtitleMode(channel: Channel): Channel['subtitleMode'] {
		return this.subtitleModes.get(channel.id) ?? (channel.subtitlePreferences?.creditsTemplateId ? 'burn' : channel.subtitleMode);
	}

	/** Report whether the published schedule includes any external media inputs. */
	hasExternalMedia(channelId: string): boolean {
		return this.externalChannels.has(channelId);
	}

	/** Match a signed worker request to its published airing, including worker read-ahead. */
	externalAiring(channelId: string, segmentId?: string): PublishedExternalAiring | undefined {
		const now = Date.now();
		return this.externalChannels.get(channelId)?.find(airing => segmentId
			? airing.segmentId === segmentId && airing.finish > now : airing.start <= now && now < airing.finish);
	}

	/** Identify the live input at launch without probing the source or rereading the schedule. */
	liveExternalMediaTypeAt(channelId: string, now: number): ExternalMediaSourceType | undefined {
		return this.externalChannels.get(channelId)?.find(({ sourceType, start, finish }) =>
			sourceType !== 'http-file' && start <= now && now < finish)?.sourceType;
	}

	/** Check the old source near the worker's cursor immediately before replacing its documents. */
	private async reachedSupersededSource(channelId: string): Promise<boolean> {
		const now = Date.now();
		const cursor = Math.max(now, this.consumerProgress(channelId) ?? now);
		const candidates = this.externalChannels.get(channelId)?.filter(({ start, finish }) =>
			start <= cursor && now < finish) ?? [];
		const programs = new Map<string, ExternalMediaSourceType | undefined>();
		for (const { programId, sourceType } of candidates) {
			if (!programs.has(programId)) {
				const config = (await this.repository.getProgram(programId))?.config;
				programs.set(programId, config?.type === 'external-media' ? config.sourceType : undefined);
			}
			const nextType = programs.get(programId);
			if (nextType && nextType !== sourceType) {
				return true;
			}
		}
		return false;
	}

	/** Recover native overlays when a dynamic RTSP item is resolved at airtime. */
	externalRtspGraphics(itemId: string, startedAt: number, revision?: string, finishedAt?: number): RtspGraphicsLayer[] | undefined {
		if (revision === EMPTY_RTSP_GRAPHICS_REVISION) {
			return [];
		}
		const key = rtspGraphicsPublicationKey(itemId, revision);
		const now = Date.now();
		for (const items of this.rtspGraphics.values()) {
			const published = items.get(key);
			if (published && (published.retireAt === undefined || published.retireAt > now)) {
				const finish = Math.min(finishedAt ?? Infinity, published.finish ?? Infinity);
				const deadline = Number.isFinite(finish) ? finish + ETV_EXTERNAL_RTSP_CALLBACK_TIMEOUT_MS : 0;
				// Let the worker open the files after the callback response, even on a late tune.
				published.usedUntil = Math.max(published.usedUntil ?? 0, deadline, now + 2 * ETV_EXTERNAL_RTSP_CALLBACK_TIMEOUT_MS);
				return resumeRtspGraphics(published, startedAt, this.graphicsClock, this.graphicsWeather, finish, this.customGraphics);
			}
		}
		return undefined;
	}

	/** Keep selectable callback revisions active and lease retired revisions through reader grace. */
	private finishRtspPublication(channelId: string, selectable: ReadonlySet<string>): void {
		const now = Date.now();
		const previous = this.rtspGraphics.get(channelId);
		const retained = new Map<string, RetainedRtspGraphics>();
		for (const [key, published] of previous ?? []) {
			if (selectable.has(key)) {
				retained.set(key, currentRtspGraphics(published, published));
				continue;
			}
			const retireAt = published.retireAt ?? now + PLAYOUT_READER_GRACE_MS;
			if (Math.max(retireAt, published.usedUntil ?? 0) > now) {
				retained.set(key, { ...published, retireAt });
			}
		}
		if (retained.size) {
			this.rtspGraphics.set(channelId, retained);
		}
		else {
			this.rtspGraphics.delete(channelId);
		}
	}

	/** Keep files reachable from published URLs and callbacks that have already selected a version. */
	private rtspSnapshotPaths(channelId: string): Set<string> {
		const now = Date.now();
		const paths = new Set<string>();
		for (const published of this.rtspGraphics.get(channelId)?.values() ?? []) {
			if (Math.max(published.retireAt ?? Infinity, published.usedUntil ?? 0) > now) {
				for (const layer of published.layers) {
					if (layer.kind === 'media') {
						paths.add(layer.source.path);
					}
				}
			}
		}
		return paths;
	}

	/** Start periodic synchronization and an immediate initial pass. */
	start(): void {
		if (this.running) {
			return;
		}

		this.running = true;
		this.reconcileInBackground();
	}

	/** Stop future passes and wait for active channel writes. */
	async close(): Promise<void> {
		this.running = false;
		for (const timer of this.subtitleRefreshes.values()) {
			clearTimeout(timer);
		}
		this.subtitleRefreshes.clear();
		const subtitlesClosed = this.subtitles.close();
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		await Promise.allSettled([...this.active.values(), this.background, subtitlesClosed]);
	}

	/** Report whether every configured channel has current private playout output. */
	health(): PlayoutSynchronizationHealth {
		if (!this.running) {
			return { status: 'degraded', detail: 'Playout synchronization is not running' };
		}

		if (this.failures.size > 0) {
			return {
				status: 'degraded',
				detail: `${this.failures.size} channel playout${this.failures.size === 1 ? '' : 's'} could not be synchronized`,
			};
		}

		return { status: 'ready' };
	}

	/** Skip a proven append beyond both the private generation and its wider committed context. */
	appendOutsideContext(channelId: string, from: number): boolean {
		const contextEnd = Temporal.Now.plainDateISO(this.timeZone).add({ days: Math.max(MIN_PLAYOUT_DAYS, this.guideDays) })
			.toZonedDateTime(this.timeZone).epochMilliseconds;
		return from >= Math.max(contextEnd, this.published.get(channelId)?.publication.finish ?? -Infinity);
	}

	/** Synchronize affected channels after authoritative schedule or presentation changes. */
	handleEvent(event: LiveEvent): void {
		if ((event.type === 'scheduling.changed' && (event.data.entity === 'credit-template'
			|| (event.data.entity === 'guide-template' && event.data.change === 'updated')))
		|| (event.type === 'playback.changed' && event.data.reason === 'settings-changed')) {
			void this.syncAll().catch(() => undefined);
		}
		else if (event.type === 'scheduling.changed' && event.data.entity === 'assignment' && event.data.id) {
			void this.syncChannel(event.data.id).catch(() => undefined);
		}
		else if (event.type === 'scheduling.changed' && event.data.change === 'updated' && event.data.id
			&& (event.data.entity === 'program' || event.data.entity === 'template'
				|| event.data.entity === 'filler-preset' || event.data.entity === 'mid-roll-preset')) {
			const { entity, id } = event.data;
			const scope = entity === 'program' || entity === 'template' ? entity : 'filler';
			for (const channelId of this.repository.graphics.channelsUsingScope(scope, id)) {
				void this.syncChannel(channelId).catch(() => undefined);
			}
		}
		else if (event.type === 'timeline.changed' && event.data.status === 'ready') {
			if (event.data.sourceTypeCutover) {
				this.externalCutovers.set(event.data.channelId, event.eventId);
			}
			void this.syncChannel(event.data.channelId).catch(() => undefined);
		}
		else if (event.type === 'channel.changed' && event.data.change !== 'deleted') {
			void this.syncChannel(event.data.channelId).catch(() => undefined);
		}
		else if (event.type === 'channel.changed') {
			void this.removeChannel(event.data.channelId).catch(() => undefined);
		}
	}

	/** Return the private absolute playout folder for one stable channel identity. */
	channelFolder(channelId: string): string {
		if (!CHANNEL_ID.test(channelId)) {
			throw new Error('Invalid channel identity');
		}

		return path.join(this.root, channelId);
	}

	/** Stable path Next can resolve again each time it selects an item. */
	playoutFolder(channelId: string): string {
		return path.join(this.channelFolder(channelId), 'current');
	}

	/** Remove private playout files after their channel is deleted. */
	async removeChannel(channelId: string): Promise<void> {
		await this.active.get(channelId)?.catch(() => undefined);
		this.weatherDemand?.replace(channelId, []);
		this.customGraphics?.replace(channelId, []);
		if (this.consumerActive(channelId)) {
			return;
		}
		clearTimeout(this.subtitleRefreshes.get(channelId));
		this.subtitleRefreshes.delete(channelId);
		await this.subtitles.remove(channelId);
		if (this.consumerActive(channelId)) {
			return;
		}
		this.failures.delete(channelId);
		this.subtitles.issues.delete(channelId);
		this.graphicsIssues.delete(channelId);
		this.graphicsLeases.delete(channelId);
		this.graphicsRetries.delete(channelId);
		this.subtitleModes.delete(channelId);
		this.externalChannels.delete(channelId);
		this.externalFallbacks.delete(channelId);
		this.externalCutovers.delete(channelId);
		this.rtspGraphics.delete(channelId);
		this.published.delete(channelId);
		await rm(this.channelFolder(channelId), { recursive: true, force: true });
	}

	/** Return a safe failure message for one channel, if its latest sync failed. */
	channelFailure(channelId: string): string | null {
		return this.failures.get(channelId)?.message ?? null;
	}

	/** Return a copy of current channel failures for operator status. */
	channelFailures(): Map<string, PlayoutSynchronizationFailure> {
		return new Map(this.failures);
	}

	/** Ensure current playout, promoting an existing periodic pass for a live viewer without repeating it. */
	syncChannel(channelId: string, live = false, reconcile = false): Promise<string> {
		if (live) {
			this.liveChannels.add(channelId);
			this.subtitles.promote(channelId);
			this.workers?.promotePlayout(channelId);
		}
		const existing = this.active.get(channelId);
		if (existing) {
			if (!live && !reconcile) {
				this.pending.add(channelId);
			}
			return existing;
		}

		const operation = Promise.resolve().then(() => this.performQueuedChannelSync(channelId, reconcile || live));
		this.active.set(channelId, operation);
		return operation;
	}

	/** Synchronize every channel while isolating channel-specific failures. */
	async syncAll(reconcile = false): Promise<void> {
		const channels = await this.repository.listChannels();
		const channelIds = new Set(channels.map((channel) => channel.id));
		for (const entry of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
			if (entry.isDirectory() && CHANNEL_ID.test(entry.name) && !channelIds.has(entry.name)) {
				await this.removeChannel(entry.name).catch((error) => {
					this.logger.warn(
						{ error, channelId: entry.name },
						'Orphaned private channel playout cleanup failed',
					);
				});
			}
		}
		await this.fallbackFillers.reconcileChannels(channelIds).catch((error) => {
			this.logger.warn({ error }, 'Orphaned fallback filler cleanup failed');
		});
		// Refill the channels closest to running out before revisiting optional work.
		channels.sort((left, right) => (this.published.get(left.id)?.publication.finish ?? 0)
			- (this.published.get(right.id)?.publication.finish ?? 0));
		for (const channel of channels) {
			if (this.background && !this.running) {
				return;
			}
			const operation = reconcile ? this.syncChannel(channel.id, false, true) : this.syncChannel(channel.id);
			await operation.catch(() => undefined);
		}
	}

	/** Republish only channels whose hidden weather layers are affected by a source whose availability changed. */
	async reconcileWeatherAvailability(id: string): Promise<void> {
		for (const channelId of this.weatherDemand?.channelsUsingSource(id) ?? []) {
			if (!this.running) {
				return;
			}
			await this.syncChannel(channelId).catch(() => undefined);
		}
	}

	/** Repeat one channel pass when an invalidation arrives during its active write. */
	private async performQueuedChannelSync(channelId: string, reuse: boolean): Promise<string> {
		let folder: string | null = null;
		let failed: boolean;
		let failure: unknown;
		try {
			do {
				this.pending.delete(channelId);
				try {
					folder = await this.performChannelSync(channelId, reuse);
					failed = false;
					failure = undefined;
				}
				catch (error) {
					failed = true;
					failure = error;
				}
				reuse = false;
			}
			while (this.pending.has(channelId));
			if (failed) {
				throw failure;
			}
			if (!folder) {
				throw new Error('Playout synchronization completed without an output folder');
			}

			this.failures.delete(channelId);
			this.active.delete(channelId);
			this.events.publish({
				type: 'playback.changed',
				data: { channelId, reason: 'playout-synced' },
			});
			return folder;
		}
		catch (error) {
			const firstFailure = !this.failures.has(channelId);
			this.failures.set(channelId, {
				message: 'Committed playout is not ready',
				failedAt: currentTimestamp(),
			});
			this.active.delete(channelId);
			if (firstFailure) {
				this.logger.error({ error, channelId }, 'Private channel playout synchronization failed');
				this.events.publish({
					type: 'playback.changed',
					data: { channelId, reason: 'failed' },
				});
			}
			throw error;
		}
		finally {
			this.liveChannels.delete(channelId);
		}
	}

	/** Schedule the next rolling-window reconciliation. */
	private schedule(): void {
		if (!this.running) {
			return;
		}

		const now = Date.now();
		const timeout = this.intervalSeconds * 1_000;
		const retry = Math.min(timeout, 60_000);
		const due = [...this.published.values()].map(({ publication, retryAt }) =>
			Math.min(publication.finish - PLAYOUT_REFILL_MS, retryAt) - now);
		const revisit = this.failures.size || [...this.published.values()].some(state => state.geometry.length) ? retry : timeout;
		const delay = Math.min(revisit, ...due.map(ms => ms <= 0 ? retry : ms));
		if (this.timer && this.timerDue <= now + delay) {
			return;
		}
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timerDue = now + delay;
		this.timer = setTimeout(() => {
			this.timer = null;
			this.reconcileInBackground();
		}, delay);
		this.timer.unref();
	}

	/** Keep the scheduled pass observable through shutdown and retry a failed inventory read. */
	private reconcileInBackground(): void {
		const operation = this.syncAll(true).catch(error => {
			this.logger.warn({ error }, 'Private playout reconciliation failed');
		});
		this.background = operation;
		void operation.finally(() => {
			this.background = null;
			this.schedule();
		});
	}

	/** Build a rolling publication when its inputs or playable coverage require it. */
	private async performChannelSync(channelId: string, reuse: boolean): Promise<string> {
		let channel = await this.repository.getChannel(channelId);
		if (!channel) {
			throw new Error('Channel not found');
		}

		const now = Date.now();
		const day = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(this.timeZone).toPlainDate();
		const startDate = day.toString();
		const keepFrom = Math.min(now - PLAYOUT_READER_GRACE_MS, this.consumerProgress(channelId) ?? Infinity);
		const window = { start: Math.max(keepFrom, day.toZonedDateTime(this.timeZone).epochMilliseconds), finish: now + PLAYOUT_RUNWAY_MS };
		// Read guide labels and whole-worker requirements over the established context horizon.
		const playoutDays = Math.max(MIN_PLAYOUT_DAYS, this.guideDays);
		const publicationRevision = this.workers?.playoutRevision(channelId);
		const labelRevision = this.workers?.playoutRevision(channelId, true);
		const weatherRevision = this.weatherDemand?.revision;
		const fallback = { ...await this.fallbackFillers.resolve(channel.id), externalSegmentId: this.externalFallbacks.get(channelId) };
		let revision = requiredRevision(publicationRevision, channel, fallback);
		const owner = this.channelFolder(channelId);
		const stable = this.playoutFolder(channelId);
		ensurePrivateDirectory(this.root);
		const resolvedRoot = await realpath(this.root);
		const ownerInfo = await lstat(owner).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') {
				return undefined;
			}
			throw error;
		});
		if (ownerInfo && !ownerInfo.isDirectory()) {
			throw new Error('Expected a private channel playout directory');
		}
		ensurePrivateDirectory(owner);
		const resolvedFolder = await realpath(owner);
		if (resolvedFolder !== path.join(resolvedRoot, channelId)) {
			throw new Error('Playback output directory is outside its configured root');
		}
		const previous = this.published.get(channelId);
		if (reuse && previous && !this.failures.has(channelId) && !this.externalCutovers.has(channelId)
			&& previous.day === startDate && previous.publication.start <= window.start
			&& previous.publication.finish > now + PLAYOUT_REFILL_MS && previous.retryAt > now
			&& previous.revision === revision
			&& previous.geometry.every(input => JSON.stringify(this.externalGraphicsGeometry?.(input.programId, input.type)) === JSON.stringify(input.geometry))
			&& await this.publisher.matches(resolvedFolder, previous.publication)
			&& await assetsPresent(previous)
			&& publicationRevision === this.workers?.playoutRevision(channelId)
			&& (previous.labelRevision === undefined || (previous.labelRevision === labelRevision && labelRevision === this.workers?.playoutRevision(channelId, true)))
			&& (previous.weatherRevision === undefined || (previous.weatherRevision === weatherRevision && weatherRevision === this.weatherDemand?.revision))) {
			await this.cleanPublication(channelId, resolvedFolder, previous);
			return stable;
		}

		/** Re-read an already acknowledged commit before waiting for another materialization pass. */
		const ensureCoverage = () => publicationRevision === this.workers?.playoutRevision(channelId)
			? this.ensureMaterialized(channelId) : Promise.resolve();
		const preparation = this.workers?.databaseBacked
			? await readCommittedGuideAfterMaterializing(
				async () => this.workers!.playoutRead({ kind: 'playout-preparation', channelId,
					timeZone: this.timeZone, startDate, days: playoutDays, publicUrl: this.publicUrl, window }, this.liveChannels.has(channelId)) as Promise<PlayoutPreparation>,
				ensureCoverage,
			)
			: null;
		channel = preparation?.channel ?? channel;
		revision = requiredRevision(publicationRevision, channel, fallback);
		const snapshot = preparation ? undefined : await readCommittedGuideAfterMaterializing(
			() => readCommittedChannelScheduleSnapshot(this.repository, this.timeZone, channel.id, startDate, playoutDays, playoutDays, window),
			ensureCoverage,
		);
		const guide = preparation?.guide ?? snapshot!.guide;
		if (publicationRevision !== this.workers?.playoutRevision(channelId)) {
			this.pending.add(channelId);
			return stable;
		}
		const sourcePrograms = preparation ? null : this.repository.listPrograms();
		const programs = preparation ? Promise.resolve(preparation.programs) : sourcePrograms!;
		const activeGuide = guideForPlayout(guide, window);
		const mode = preparation ? preparation.subtitleMode : playoutSubtitleMode(channel, guide, await programs);
		/** Leave a part alone once an existing reader could have selected it. */
		const subtitleCursor = () => this.readerActive(channelId)
			? Math.max(Date.now(), this.consumerProgress(channelId) ?? -Infinity) : -Infinity;
		const subtitlePlayback = previous?.revision === revision && this.subtitleModes.get(channelId) === mode
			? { previous: previous.subtitles, cursor: subtitleCursor } : undefined;
		const selections = await this.subtitles.prepare(channel, activeGuide, programs, () => this.liveChannels.has(channelId), mode, window, subtitlePlayback);
		const streams = preparation ? undefined : await Promise.all([sourcePrograms!, this.repository.getPlaybackSettings()])
			.then(([items, settings]) => prepareMediaStreams(this.repository, channel, activeGuide, items, settings.audioPreferences, window)).catch(() => undefined);
		const graphics = preparation ? preparation.graphics : await this.localGraphics(channel, snapshot!, window);
		const markerDemand = this.requestGraphicsMarkers ? graphics?.markerDemand : undefined;
		const subtitleMode = selections.subtitleMode ?? mode ?? this.subtitleMode(channel);
		/** Resolve source availability from the cached registry. */
		const weatherAvailable: (source: string) => boolean = source => this.weatherDemand?.available(source) ?? source === MOCK_WEATHER_SOURCE;
		/** Detect source availability changes during this publication. */
		const weatherChanged = (): boolean => Boolean(graphics) && weatherRevision !== this.weatherDemand?.revision;
		/** Detect channel, guide or source edits before publishing a prepared snapshot. */
		const inputsChanged = (): boolean => publicationRevision !== this.workers?.playoutRevision(channelId)
			|| fallback.externalSegmentId !== this.externalFallbacks.get(channelId)
			|| Boolean(graphics?.contexts && labelRevision !== this.workers?.playoutRevision(channelId, true)) || weatherChanged()
			|| (selections.changeBefore !== undefined && selections.changeBefore <= subtitleCursor());
		// Build documents and stage files while the current publication can still serve tunes.
		const documents = preparation
			? await this.workers!.playoutRead({ kind: 'playout-documents', channelId,
				timeZone: this.timeZone, startDate, days: playoutDays, fallback, subtitles: selections, window,
				...(this.remoteMedia ? { remoteMedia: this.remoteMedia } : {}) }, this.liveChannels.has(channelId)) as PreparedPlayoutDocuments
			: null;
		if (inputsChanged()) {
			this.pending.add(channelId);
			return stable;
		}
		const externalSegments = guide.channels?.flatMap(entry => entry.preview.segments.filter(segment => segment.externalSourceType)) ?? [];
		const external = externalSegments.length > 0;
		if (!graphics) {
			this.graphicsRetries.delete(channelId);
		}
		if (graphics || this.graphicsLeases.has(channelId) || this.rtspGraphics.has(channelId)) {
			await this.reclaimCompletedGraphics(channelId, resolvedFolder).catch(error => {
				this.logger.warn({ error, channelId }, 'Expired graphics cleanup failed; will retry during reconciliation');
			});
		}
		const publication = await this.channelFiles(channel, guide, fallback, window, selections, streams, documents ?? undefined, graphics, weatherAvailable);
		const { files: generated, usedGraphics, rtspGraphics, weatherDemands, customCanvases, retryGraphics, geometry } = publication;
		if (inputsChanged()) {
			this.pending.add(channelId);
			return stable;
		}
		const publicationStarted = performance.now();
		const canvases = [...customCanvases.values()].flat();
		let state: PublishedChannel | undefined;

		// Commit the documents and the worker configuration together.
		await this.publisher.publish(resolvedFolder, generated, keepFrom, now, () => !inputsChanged(), activate => this.withChannelConfiguration(channelId, async () => {
			if (inputsChanged()) {
				return undefined;
			}
			const externalCutover = this.externalCutovers.get(channelId);
			const cutover = Boolean(externalCutover && await this.reachedSupersededSource(channelId));
			if (inputsChanged()) {
				return undefined;
			}
			await this.beforeSubtitleModeChange(channelId, subtitleMode, external, cutover);
			if (inputsChanged()) {
				return undefined;
			}

			// Register leases and callbacks before either generation can be selected.
			if (rtspGraphics.size) {
				const staged = new Map(this.rtspGraphics.get(channelId));
				for (const [key, published] of rtspGraphics) {
					staged.set(key, currentRtspGraphics(published, staged.get(key)));
				}
				this.rtspGraphics.set(channelId, staged);
			}
			// Register leases before the first atomic rename, even if later publication fails.
			if (usedGraphics.size) {
				const leases = this.graphicsLeases.get(channelId) ?? new Map<string, number>();
				for (const [file, finish] of usedGraphics) {
					leases.set(file, Math.max(leases.get(file) ?? 0, finish));
				}
				this.graphicsLeases.set(channelId, leases);
			}
			this.customGraphics?.retain(canvases);
			const published = await activate();
			if (!published) {
				return undefined;
			}
			this.finishRtspPublication(channelId, published.rtspGraphics);
			this.weatherDemand?.replace(channelId, channel.enabled ? weatherDemands : []);
			this.customGraphics?.replace(channelId, channel.enabled ? canvases : []);
			if (weatherChanged()) {
				this.pending.add(channelId);
			}
			this.subtitleModes.set(channelId, subtitleMode);
			if (external) {
				this.externalChannels.set(channelId, externalSegments.flatMap(segment => segment.programId && segment.externalSourceType
					? [{ segmentId: segment.id, start: Date.parse(segment.start), finish: Date.parse(segment.finish),
						programId: segment.programId, sourceType: segment.externalSourceType }] : []));
			}
			else {
				this.externalChannels.delete(channelId);
			}
			if (externalCutover && this.externalCutovers.get(channelId) === externalCutover) {
				this.externalCutovers.delete(channelId);
			}
			const retry = selections.retry || retryGraphics || markerDemand?.length || documents?.retryStreams || streams?.retry || (!preparation && !streams);
			const next: PublishedChannel = { publication: published, revision, channelUpdatedAt: channel.updatedAt, day: startDate,
				labelRevision: graphics?.contexts ? labelRevision : undefined, weatherRevision: graphics ? weatherRevision : undefined,
				geometry, graphics: usedGraphics, subtitleFiles: subtitleFiles(selections),
				subtitles: selections,
				retryAt: retry ? Date.now() + Math.min(this.intervalSeconds * 1_000, 60_000) : Infinity };
			this.published.set(channelId, next);
			state = next;
			for (const wake of this.activationWaiters.get(channelId) ?? []) {
				wake();
			}
			return published;
		}));
		if (!state) {
			this.pending.add(channelId);
			return stable;
		}
		if (markerDemand?.length) {
			setImmediate(() => void this.requestGraphicsMarkers?.(markerDemand).catch(() => undefined));
		}

		// Cleanup can wait while a worker opens the newly committed generation.
		for (const entry of await readdir(resolvedFolder, { withFileTypes: true })) {
			if (entry.isFile() && PLAYOUT_FILENAME.test(entry.name)) {
				await unlink(path.join(resolvedFolder, entry.name)).catch(error => {
					this.logger.warn({ error, channelId }, 'Legacy playout cleanup failed');
				});
			}
		}
		if (this.timer) {
			this.schedule();
		}
		await this.cleanPublication(channelId, resolvedFolder, state);
		this.logger.debug({ operation: 'playout.publish', durationMs: Math.round(performance.now() - publicationStarted) }, 'Operation completed');
		return stable;
	}

	/** Collect private assets once no worker or recently retired publication can select them. */
	private async cleanPublication(channelId: string, folder: string, state: PublishedChannel): Promise<void> {
		try {
			const grace = await this.publisher.prune(folder, state.publication.directory, Date.now());
			if (grace || state.publication.retainsPast || this.consumerActive(channelId)) {
				return;
			}

			const used = new Set(await Promise.all(state.subtitleFiles.map(file => realpath(file))));
			const assets = path.join(folder, 'subtitles');
			for (const entry of await readdir(assets, { withFileTypes: true }).catch(() => [])) {
				const file = path.join(assets, entry.name);
				if (entry.isFile() && !used.has(file) && !this.consumerActive(channelId) && !this.subtitles.protects(channelId)) {
					await unlink(file);
				}
			}

			const snapshots = await GraphicsSnapshots.open(path.join(folder, 'graphics'));
			if (!this.consumerActive(channelId)) {
				const retries = this.graphicsRetries.get(channelId);
				await snapshots.prune(new Set([...state.graphics.keys(), ...this.rtspSnapshotPaths(channelId),
					...retries?.pending.keys() ?? [], ...retries?.warmed ?? []]));
				if (state.graphics.size) {
					this.graphicsLeases.set(channelId, new Map(state.graphics));
				}
				else {
					this.graphicsLeases.delete(channelId);
				}
			}
		}
		catch (error) {
			this.logger.warn({ error, channelId }, 'Playout asset cleanup failed; will retry during reconciliation');
		}
	}

	/** Prune unleased files and leases the current worker has finished consuming. */
	private async reclaimCompletedGraphics(channelId: string, folder: string): Promise<void> {
		const progress = this.consumerProgress(channelId);
		const cursor = progress === undefined ? undefined : Math.min(progress, Date.now() - PLAYOUT_READER_GRACE_MS);
		const leases = this.graphicsLeases.get(channelId);
		// Keep assets leased by the current publication unless the active worker has passed them.
		const retained = new Set<string>();
		for (const [file, finish] of leases ?? []) {
			if (cursor === undefined || finish > cursor) {
				retained.add(file);
			}
		}
		const snapshots = await GraphicsSnapshots.open(path.join(folder, 'graphics'));
		const retries = this.graphicsRetries.get(channelId);
		const keep = new Set([...retained, ...this.rtspSnapshotPaths(channelId), ...retries?.pending.keys() ?? [], ...retries?.warmed ?? []]);

		await snapshots.prune(keep);
		for (const file of leases?.keys() ?? []) {
			if (!retained.has(file)) {
				leases!.delete(file);
			}
		}
	}

	/** Resolve graphics from the local committed guide when no preparation worker is configured. */
	private localGraphics(channel: Channel, { guide, status }: Awaited<ReturnType<typeof readCommittedChannelScheduleSnapshot>>, window: PlayoutWindow): Promise<PlayoutPreparation['graphics']> {
		const committed = guide.channels?.[0]?.preview.segments ?? [];
		return preparePlayoutGraphicsLabels(
			this.repository,
			channel,
			committed,
			this.timeZone,
			this.publicUrl,
			() => graphicsPreparationBudget[this.liveChannels.has(channel.id) ? 'live' : 'background'],
			{ startDate: guide.startDate, days: guide.days },
			window,
			status,
		);
	}

	/** Build validated daily files from the generated channel playout paths. */
	private async channelFiles(
		channel: Channel,
		guide: Awaited<ReturnType<typeof readCommittedChannelScheduleGuide>>,
		fallback: PlayoutFallback,
		window: PlayoutWindow,
		subtitles?: PreparedSubtitles,
		streams?: PreparedMediaStreams,
		prepared?: PreparedPlayoutDocuments,
		graphics?: PlayoutPreparation['graphics'],
		weatherAvailable: (source: string) => boolean = source => source === MOCK_WEATHER_SOURCE,
	): Promise<{ files: Map<string, string>; usedGraphics: Map<string, number>; rtspGraphics: Map<string, PublishedRtspGraphics>; weatherDemands: WeatherDemand[]; customCanvases: Map<string, EtvCanvasGraphicsLayer[]>; retryGraphics: boolean; geometry: GeometryInput[] }> {
		let usedGraphics = new Map<string, number>();
		let rtspGraphics = new Map<string, PublishedRtspGraphics>();
		let weatherDemands: WeatherDemand[] = [];
		let customCanvases = new Map<string, EtvCanvasGraphicsLayer[]>();
		const files = new Map<string, string>();
		const geometry: GeometryInput[] = [];
		let retryGraphics = false;
		const input: Parameters<typeof buildEtvPlayoutFiles> = [[channel], guide,
			new Map([[channel.id, fallback]]), subtitles, streams?.audio, streams?.video,
			prepared ? undefined : await prepareExternalFileRevisions(this.repository, guideForPlayout(guide, window), this.remoteMedia), window];
		let generated = prepared?.files ?? (this.workers ? await this.workers.playout(input, this.liveChannels.has(channel.id)) : buildEtvPlayoutFiles(...input));
		if (graphics) {
			try {
				const retries = this.graphicsRetries.get(channel.id) ?? { pending: new Map(), warmed: new Set() };
				this.graphicsRetries.set(channel.id, retries);
				const snapshots = await GraphicsSnapshots.open(path.join(this.channelFolder(channel.id), 'graphics'), retries);
				const result = await decorateGraphics(
					this.graphicsRoot,
					graphics.presets,
					{ ...channel, subtitleMode: subtitles?.subtitleMode ?? this.subtitleMode(channel) },
					graphics.segments,
					generated,
					() => this.liveChannels.has(channel.id),
					snapshots,
					this.graphicsFfprobe,
					this.timeZone,
					this.graphicsClock,
					graphics.contexts,
					this.graphicsWeather,
					weatherAvailable,
					(programId, type) => {
						const measured = this.externalGraphicsGeometry?.(programId, type);
						geometry.push({ programId, type, geometry: measured });
						return measured;
					},
					this.remoteMedia,
					prepared?.remoteVideoGeometry ?? streams?.remoteVideoGeometry,
					this.customGraphics,
					window.start,
				);
				generated = result.files;
				usedGraphics = result.used;
				rtspGraphics = result.rtspGraphics;
				weatherDemands = result.weatherDemands;
				customCanvases = result.customCanvases;
				retryGraphics = result.retry;
				for (const file of usedGraphics.keys()) {
					retries.warmed.delete(path.basename(file));
				}
				if (result.issue) {
					this.graphicsIssues.set(channel.id, result.issue);
				}
				else {
					this.graphicsIssues.delete(channel.id);
				}
			}
			catch {
				this.graphicsIssues.set(channel.id, 'Graphics could not be prepared. Check the assigned preset.');
			}
		}
		else {
			this.graphicsIssues.delete(channel.id);
		}
		for (const [relativePath, content] of generated) {
			const filename = path.posix.basename(relativePath);
			if (!PLAYOUT_FILENAME.test(filename)) {
				throw new Error('Generated an invalid playout filename');
			}

			files.set(filename, content);
		}
		return { files, usedGraphics, rtspGraphics, weatherDemands, retryGraphics, geometry,
			customCanvases: new Map([...customCanvases].map(([file, canvases]) => [path.posix.basename(file), canvases])) };
	}
}
