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
import { ensurePrivateDirectory, protectPrivateFile } from '../operations/private-storage.js';
import { prepareExternalFileRevisions, type PlayoutPreparation, type PreparedPlayoutDocuments } from './playout-preparation.js';
import type { SchedulingWorkerPool } from '../scheduling/worker-pool.js';
import { prepareMediaStreams, type PreparedMediaStreams } from './audio-selection.js';
import { SubtitleAssets, type PreparedSubtitles } from './subtitle-assets.js';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Temporal } from '@js-temporal/polyfill';
import type { FastifyBaseLogger } from 'fastify';
import { MOCK_WEATHER_SOURCE, XMLTV_EPG_DAYS, type Channel, type ExternalMediaSourceType, type LiveEvent } from '@moirai/shared';
import { buildEtvPlayoutFiles, MIN_PLAYOUT_DAYS, type RemoteMediaPublishOptions } from './playout-output.js';
import type { FallbackFillerStore } from './fallback-filler-store.js';
import type { LiveEventPublisher } from '../operations/live-events.js';
import type { Repository } from '../repository/index.js';
import {
	readCommittedChannelScheduleGuide,
	readCommittedGuideAfterMaterializing,
} from '../guide/schedule-guide.js';
import { currentTimestamp } from '../time.js';

/** File names accepted inside Moirai's private playout directories. */
const PLAYOUT_FILENAME
	= /^\d{8}T\d{6}\.\d{9}[+-]\d{4}_\d{8}T\d{6}\.\d{9}[+-]\d{4}\.json$/;
/** Stable channel identifiers accepted as private directory names. */
const CHANNEL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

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
	start: number;
	finish: number;
	programId: string;
	sourceType: ExternalMediaSourceType;
}

/** Retired versions can stop accepting callbacks while an earlier callback still needs their files. */
type RetainedRtspGraphics = PublishedRtspGraphics & { retireAt?: number; usedUntil?: number };

/** Preserve an active callback lease when identical graphics are republished. */
function currentRtspGraphics(published: PublishedRtspGraphics, previous?: RetainedRtspGraphics): RetainedRtspGraphics {
	const usedUntil = previous?.usedUntil;
	return { ...published, ...(usedUntil !== undefined && { usedUntil }) };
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
	private timer: NodeJS.Timeout | null = null;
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
	/** Schedule-driven cache shared by all channels. */
	weatherDemand?: WeatherDemandCoordinator;
	/** Graphics preparation warnings by channel. */
	readonly graphicsIssues = new Map<string, string>();
	/** Query worker ownership before collecting obsolete assets. */
	consumerActive: (channelId: string) => boolean = () => false;
	/** Latest completed timeline cursor from the current worker, when observable. */
	consumerProgress: (channelId: string) => number | undefined = () => undefined;
	private readonly graphicsLeases = new Map<string, Map<string, number>>();
	private readonly graphicsRetries = new Map<string, GraphicsSnapshotRetries>();
	private readonly externalChannels = new Map<string, PublishedExternalAiring[]>();
	private readonly rtspGraphics = new Map<string, Map<string, RetainedRtspGraphics>>();
	/** Stop an incompatible worker before publishing replacement playout. */
	beforeSubtitleModeChange: (id: string, mode: Channel['subtitleMode'], external?: boolean, sourceTypeCutover?: boolean) => Promise<void> = async () => {};

	constructor(
		private readonly repository: Repository,
		private readonly root: string,
		private readonly timeZone: string,
		private readonly intervalSeconds: number,
		private readonly ensureMaterialized: () => Promise<void>,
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
		this.subtitles = new SubtitleAssets(root, repository, remoteMedia);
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

	/** Return the rendering mode used by the latest prepared channel playout. */
	subtitleMode(channel: Channel): Channel['subtitleMode'] {
		return this.subtitleModes.get(channel.id) ?? (channel.subtitlePreferences?.creditsTemplateId ? 'burn' : channel.subtitleMode);
	}

	/** Report whether the published schedule includes any external media inputs. */
	hasExternalMedia(channelId: string): boolean {
		return this.externalChannels.has(channelId);
	}

	/** Report whether a channel launch starts inside a live source's published window. */
	hasLiveExternalMediaAt(channelId: string, now: number): boolean {
		return this.externalChannels.get(channelId)?.some(({ sourceType, start, finish }) =>
			sourceType !== 'http-file' && start <= now && now < finish) ?? false;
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

	/** Let callbacks selected from an older document resolve through one worker request window. */
	private finishRtspPublication(channelId: string, graphics: Map<string, PublishedRtspGraphics>): void {
		const now = Date.now();
		const previous = this.rtspGraphics.get(channelId);
		const retained = new Map([...graphics].map(([key, published]) => [key, currentRtspGraphics(published, previous?.get(key))]));
		for (const [key, published] of previous ?? []) {
			const retireAt = published.retireAt ?? now + ETV_EXTERNAL_RTSP_CALLBACK_TIMEOUT_MS;
			if (!retained.has(key) && Math.max(retireAt, published.usedUntil ?? 0) > now) {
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
		void this.syncAll().finally(() => this.schedule());
	}

	/** Stop future passes and wait for active channel writes. */
	async close(): Promise<void> {
		this.running = false;
		this.subtitles.close();
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		await Promise.allSettled(this.active.values());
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

	/** Remove private playout files after their channel is deleted. */
	async removeChannel(channelId: string): Promise<void> {
		await this.active.get(channelId)?.catch(() => undefined);
		this.weatherDemand?.replace(channelId, []);
		this.customGraphics?.replace(channelId, []);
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
		this.externalCutovers.delete(channelId);
		this.rtspGraphics.delete(channelId);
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
	syncChannel(channelId: string, live = false): Promise<string> {
		if (live) {
			this.liveChannels.add(channelId);
			this.subtitles.promote(channelId);
			this.workers?.promotePlayout(channelId);
		}
		const existing = this.active.get(channelId);
		if (existing) {
			if (!live) {
				this.pending.add(channelId);
			}
			return existing;
		}

		const operation = Promise.resolve().then(() => this.performQueuedChannelSync(channelId));
		this.active.set(channelId, operation);
		return operation;
	}

	/** Synchronize every channel while isolating channel-specific failures. */
	async syncAll(): Promise<void> {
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
		for (const channel of channels) {
			await this.syncChannel(channel.id).catch(() => undefined);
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
	private async performQueuedChannelSync(channelId: string): Promise<string> {
		let folder: string | null = null;
		let failed: boolean;
		let failure: unknown;
		try {
			do {
				this.pending.delete(channelId);
				try {
					folder = await this.performChannelSync(channelId);
					failed = false;
					failure = undefined;
				}
				catch (error) {
					failed = true;
					failure = error;
				}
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
		if (!this.running || this.timer) {
			return;
		}

		this.timer = setTimeout(() => {
			this.timer = null;
			void this.syncAll().finally(() => this.schedule());
		}, this.intervalSeconds * 1_000);
		this.timer.unref();
	}

	/** Build and atomically replace one channel's complete daily document set. */
	private async performChannelSync(channelId: string): Promise<string> {
		let channel = await this.repository.getChannel(channelId);
		if (!channel) {
			throw new Error('Channel not found');
		}

		const startDate = Temporal.Now.plainDateISO(this.timeZone).toString();
		// Publish tomorrow before midnight even when the public guide contains only today.
		const playoutDays = Math.max(MIN_PLAYOUT_DAYS, this.guideDays);
		const publicationRevision = this.workers?.playoutRevision(channelId);
		const labelRevision = this.workers?.playoutRevision(channelId, true);
		const preparation = this.workers?.databaseBacked
			? await readCommittedGuideAfterMaterializing(
				async () => this.workers!.playoutRead({ kind: 'playout-preparation', channelId,
					timeZone: this.timeZone, startDate, days: playoutDays, publicUrl: this.publicUrl }, this.liveChannels.has(channelId)) as Promise<PlayoutPreparation>,
				this.ensureMaterialized,
			)
			: null;
		channel = preparation?.channel ?? channel;
		const guide = preparation?.guide ?? await readCommittedGuideAfterMaterializing(
			() => readCommittedChannelScheduleGuide(this.repository, this.timeZone, channel.id, startDate, playoutDays, playoutDays),
			this.ensureMaterialized,
		);
		const fallback = await this.fallbackFillers.resolve(channel.id);
		ensurePrivateDirectory(this.root);
		const resolvedRoot = await realpath(this.root);
		const folder = this.channelFolder(channel.id);
		ensurePrivateDirectory(folder);
		const resolvedFolder = await realpath(folder);
		if (!resolvedFolder.startsWith(`${resolvedRoot}${path.sep}`)) {
			throw new Error('Playback output directory is outside its configured root');
		}
		const sourcePrograms = preparation ? null : this.repository.listPrograms();
		const programs = preparation ? Promise.resolve(preparation.programs) : sourcePrograms!;
		const selections = await this.subtitles.prepare(channel, guide, programs, () => this.liveChannels.has(channelId));
		const streams = preparation ? undefined : await Promise.all([sourcePrograms!, this.repository.getPlaybackSettings()])
			.then(([items, settings]) => prepareMediaStreams(this.repository, channel, guide, items, settings.audioPreferences)).catch(() => undefined);
		const graphics = preparation ? preparation.graphics : await this.localGraphics(channel, guide);
		const subtitleMode = selections.subtitleMode ?? this.subtitleMode(channel);
		const weatherRevision = this.weatherDemand?.revision;
		/** Resolve source availability from the cached registry. */
		const weatherAvailable: (source: string) => boolean = source => this.weatherDemand?.available(source) ?? source === MOCK_WEATHER_SOURCE;
		/** Detect source availability changes during this publication. */
		const weatherChanged = (): boolean => Boolean(graphics) && weatherRevision !== this.weatherDemand?.revision;
		/** Detect channel, guide or source edits before publishing a prepared snapshot. */
		const inputsChanged = (): boolean => publicationRevision !== this.workers?.playoutRevision(channelId)
			|| Boolean(graphics?.contexts && labelRevision !== this.workers?.playoutRevision(channelId, true)) || weatherChanged();
		return this.withChannelConfiguration(channelId, async () => {
			const documents = preparation
				? await this.workers!.playoutRead({ kind: 'playout-documents', channelId,
					timeZone: this.timeZone, startDate, days: playoutDays, fallback, subtitles: selections,
					...(this.remoteMedia ? { remoteMedia: this.remoteMedia } : {}) }, this.liveChannels.has(channelId)) as PreparedPlayoutDocuments
				: null;
			if (inputsChanged()) {
				this.pending.add(channelId);
				return resolvedFolder;
			}
			const externalSegments = guide.channels?.flatMap(entry => entry.preview.segments.filter(segment => segment.externalSourceType)) ?? [];
			const external = externalSegments.length > 0;
			await this.beforeSubtitleModeChange(channelId, subtitleMode, external);
			if (!graphics) {
				this.graphicsRetries.delete(channelId);
			}
			if (graphics || this.graphicsLeases.has(channelId) || this.rtspGraphics.has(channelId)) {
				await this.reclaimCompletedGraphics(channelId, resolvedFolder).catch(error => {
					this.logger.warn({ error, channelId }, 'Expired graphics cleanup failed; will retry during reconciliation');
				});
			}
			const publication = await this.channelFiles(channel, guide, fallback, selections, streams, documents ?? undefined, graphics, weatherAvailable);
			const { files: generated, usedGraphics, rtspGraphics, weatherDemands, customCanvases } = publication;
			if (inputsChanged()) {
				this.pending.add(channelId);
				return resolvedFolder;
			}
			const externalCutover = this.externalCutovers.get(channelId);
			if (externalCutover && await this.reachedSupersededSource(channelId)) {
				await this.beforeSubtitleModeChange(channelId, subtitleMode, external, true);
			}
			// During daily file replacement, an RTSP callback can reach either item set.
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
			const publicationStarted = performance.now();

			for (const [filename, content] of generated) {
				const destination = path.join(resolvedFolder, filename);
				const canvases = customCanvases.get(filename);
				try {
					const existing = await lstat(destination);
					if (existing.isFile() && !existing.isSymbolicLink()) {
						protectPrivateFile(destination);
					}
					const unchanged
						= existing.isFile()
							&& !existing.isSymbolicLink()
							&& await readFile(destination, 'utf8') === content;
					if (unchanged) {
						if (canvases) {
							this.customGraphics?.retain(canvases);
						}
						continue;
					}
				}
				catch {
					// A missing or unreadable destination is replaced atomically below.
				}
				const temporary = `${destination}.tmp-${randomUUID()}`;
				try {
					await writeFile(temporary, content, { mode: 0o600 });
					if (inputsChanged()) {
						await unlink(temporary);
						this.pending.add(channelId);
						return resolvedFolder;
					}
					if (canvases) {
						this.customGraphics?.retain(canvases);
					}
					await rename(temporary, destination);
				}
				catch (error) {
					await unlink(temporary).catch(() => undefined);
					throw error;
				}
			}
			const current = new Set(generated.keys());
			for (const entry of await readdir(resolvedFolder, { withFileTypes: true })) {
				if (entry.isFile() && PLAYOUT_FILENAME.test(entry.name) && !current.has(entry.name)) {
					await unlink(path.join(resolvedFolder, entry.name));
				}
			}
			this.finishRtspPublication(channelId, rtspGraphics);
			this.weatherDemand?.replace(channelId, channel.enabled ? weatherDemands : []);
			this.customGraphics?.replace(channelId, channel.enabled ? [...customCanvases.values()].flat() : []);
			if (weatherChanged()) {
				this.pending.add(channelId);
			}
			if (!this.consumerActive(channelId)) {
				try {
					const paths = [...selections.values()].flat().flatMap((selection) => selection?.path ? [selection.path] : []);
					const pairedPaths = paths.flatMap((file) => file.endsWith('.idx') ? [file, file.slice(0, -4) + '.sub'] : [file]);
					const used = new Set(await Promise.all([...new Set(pairedPaths)].map((file) => realpath(file))));
					const assets = path.join(resolvedFolder, 'subtitles');
					for (const entry of await readdir(assets, { withFileTypes: true }).catch(() => [])) {
						const file = path.join(assets, entry.name);
						if (entry.isFile() && !used.has(file)) {
							await unlink(file);
						}
					}
				}
				catch (error) {
					this.logger.warn({ error, channelId }, 'Optional subtitle cleanup failed; will retry during reconciliation');
				}
			}
			if (!this.consumerActive(channelId)) {
				try {
					const snapshots = await GraphicsSnapshots.open(path.join(resolvedFolder, 'graphics'));
					if (!this.consumerActive(channelId)) {
						const retries = this.graphicsRetries.get(channelId);
						await snapshots.prune(new Set([...usedGraphics.keys(), ...this.rtspSnapshotPaths(channelId),
							...retries?.pending.keys() ?? [], ...retries?.warmed ?? []]));
						if (usedGraphics.size) {
							this.graphicsLeases.set(channelId, usedGraphics);
						}
						else {
							this.graphicsLeases.delete(channelId);
						}
					}
				}
				catch (error) {
					this.logger.warn({ error, channelId }, 'Optional graphics cleanup failed; will retry during reconciliation');
				}
			}
			this.subtitleModes.set(channelId, subtitleMode);
			if (external) {
				this.externalChannels.set(channelId, externalSegments.flatMap(segment => segment.programId && segment.externalSourceType
					? [{ start: Date.parse(segment.start), finish: Date.parse(segment.finish),
						programId: segment.programId, sourceType: segment.externalSourceType }] : []));
			}
			else {
				this.externalChannels.delete(channelId);
			}
			if (externalCutover && this.externalCutovers.get(channelId) === externalCutover) {
				this.externalCutovers.delete(channelId);
			}
			this.logger.debug({ operation: 'playout.publish', durationMs: Math.round(performance.now() - publicationStarted) }, 'Operation completed');
			return resolvedFolder;
		});
	}

	/** Prune unleased files and leases the current worker has finished consuming. */
	private async reclaimCompletedGraphics(channelId: string, folder: string): Promise<void> {
		const cursor = this.consumerProgress(channelId);
		const leases = this.graphicsLeases.get(channelId);
		// Publication registers paths before its first rename. A starting worker waits for this
		// pass before loading playout, so files carried across a restart have no consumer yet.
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
	private localGraphics(channel: Channel, guide: Awaited<ReturnType<typeof readCommittedChannelScheduleGuide>>): Promise<PlayoutPreparation['graphics']> {
		const committed = guide.channels?.[0]?.preview.segments ?? [];
		return preparePlayoutGraphicsLabels(
			this.repository,
			channel,
			committed,
			this.timeZone,
			this.publicUrl,
			() => graphicsPreparationBudget[this.liveChannels.has(channel.id) ? 'live' : 'background'],
			{ startDate: guide.startDate, days: guide.days },
		);
	}

	/** Build validated daily files from the generated channel playout paths. */
	private async channelFiles(
		channel: Channel,
		guide: Awaited<ReturnType<typeof readCommittedChannelScheduleGuide>>,
		fallback: Awaited<ReturnType<FallbackFillerStore['resolve']>>,
		subtitles?: PreparedSubtitles,
		streams?: PreparedMediaStreams,
		prepared?: PreparedPlayoutDocuments,
		graphics?: PlayoutPreparation['graphics'],
		weatherAvailable: (source: string) => boolean = source => source === MOCK_WEATHER_SOURCE,
	): Promise<{ files: Map<string, string>; usedGraphics: Map<string, number>; rtspGraphics: Map<string, PublishedRtspGraphics>; weatherDemands: WeatherDemand[]; customCanvases: Map<string, EtvCanvasGraphicsLayer[]> }> {
		let usedGraphics = new Map<string, number>();
		let rtspGraphics = new Map<string, PublishedRtspGraphics>();
		let weatherDemands: WeatherDemand[] = [];
		let customCanvases = new Map<string, EtvCanvasGraphicsLayer[]>();
		const files = new Map<string, string>();
		const input: Parameters<typeof buildEtvPlayoutFiles> = [[channel], guide,
			new Map([[channel.id, fallback]]), subtitles, streams?.audio, streams?.video,
			prepared ? undefined : await prepareExternalFileRevisions(this.repository, guide, this.remoteMedia)];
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
					this.externalGraphicsGeometry,
					this.remoteMedia,
					prepared?.remoteVideoGeometry ?? streams?.remoteVideoGeometry,
					this.customGraphics,
				);
				generated = result.files;
				usedGraphics = result.used;
				rtspGraphics = result.rtspGraphics;
				weatherDemands = result.weatherDemands;
				customCanvases = result.customCanvases;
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
		return { files, usedGraphics, rtspGraphics, weatherDemands,
			customCanvases: new Map([...customCanvases].map(([file, canvases]) => [path.posix.basename(file), canvases])) };
	}
}
