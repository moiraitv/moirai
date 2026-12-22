import { createHash, randomUUID } from 'node:crypto';
import { pendingAcceleration, type ActiveSession, type FailedSession } from './playback-session.js';
import { ExternalPlaybackDemand } from './external-playback-demand.js';
import { ExternalMediaRecovery, externalFailedItem, type ExternalItemFailure } from './external-media-recovery.js';
import type { ExternalMediaService } from '../media/external-media-service.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstat, mkdir, open, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import {
	ETV_CONTRACT_REVISION,
	ETV_HLS_SEGMENT_MS,
	toEtvChannelConfig,
	type EtvCompatibleChannel,
} from '@moirai/ersatztv-contract';
import {
	CHANNEL_STARTUP_SEGMENTS,
	COPY_VIDEO_FALLBACK_FORMAT,
	PLAYBACK_RECLAIM_GRACE_SECONDS,
	type Channel,
	type ChannelSessionStatus,
	type PlaybackEngineStatus,
	type PlaybackSettings,
	type PlaybackSettingsUpdate,
} from '@moirai/shared';
import type {
	HardwareAccelerationPrediction,
	HardwareAccelerationPredictionRequest,
} from '@moirai/shared/api-contracts';
import type { LiveEventPublisher } from '../operations/live-events.js';
import type { PlayoutSynchronizer } from './playout-synchronizer.js';
import type { Repository } from '../repository/index.js';
import { nowPlayingStatus } from './now-playing-status.js';
import type { ResourcePressureCoordinator } from '../operations/resource-pressure.js';
import { currentTimestamp } from '../time.js';
import type { HardwareAccelerationResolver } from './hardware-acceleration.js';
import {
	accelerationFromWorkerLine,
	completedPlayoutFromWorkerLine,
	PlaybackClientTracker,
	type PlaybackClientObservation,
} from './session-observability.js';
import { createDiagnosticLaunchers, supportsDiagnosticLaunchers } from './diagnostic-launchers.js';
import { WorkerLogLines } from './worker-log-lines.js';
import { SESSION_SEGMENT, SessionPlaylistContinuity } from './session-playlist.js';
import { ViewingPreferenceObserver } from './viewing-preference-observer.js';
import { MediaServerPlaybackReporter } from './media-server-reporting.js';

/** Maximum additional time allowed for a live input probe and the initial HLS buffer. */
const MAX_EXTERNAL_LIVE_READY_GRACE_MS = 10_000;
/** Inactivity required to reuse a slot before the worker's normal idle shutdown. */
const RECLAIM_GRACE_MS = PLAYBACK_RECLAIM_GRACE_SECONDS * 1_000;

/** Signal that the configured playback engine cannot start channels. */
export class PlaybackUnavailableError extends Error {
	readonly statusCode = 503;

	constructor(message = 'Playback engine is unavailable') {
		super(message);
		this.name = 'PlaybackUnavailableError';
	}
}

/** Signal that every configured playback slot is currently occupied. */
export class PlaybackCapacityError extends Error {
	readonly statusCode = 503;

	constructor() {
		super('Playback capacity is currently full');
		this.name = 'PlaybackCapacityError';
	}
}

/**
 * Own on-demand ErsatzTV channel workers and their private HLS output. The engine enforces persisted
 * playback capacity, coalesces channel startup, bounds process shutdown, and exposes safe stream URLs
 * and failure state to clients. It owns optional media-server reporting outside tune requests.
 */
export class PlaybackEngine {
	private readonly playoutRestarts = new Set<string>();
	private readonly scheduleResets = new Set<string>();
	private readonly sessions = new Map<string, ActiveSession>();
	private readonly playlistContinuity = new Map<string, SessionPlaylistContinuity>();
	private readonly starts = new Map<string, Promise<void>>();
	private readonly reservations = new Map<string, ActiveSession | undefined>();
	private readonly failures = new Map<string, FailedSession>();
	private engineVersion: string | null = null;
	private engineError: string | null = 'Playback engine has not been checked';
	private running = false;
	private viewingPreferences: ViewingPreferenceObserver | null = null;
	private readonly mediaServerReporting: MediaServerPlaybackReporter;
	private readonly externalDemand: ExternalPlaybackDemand | undefined;
	private readonly externalRecovery: ExternalMediaRecovery | null;
	private readonly idleExternalProbes: ExternalMediaService['idleProbes'] | undefined;

	/** Yield optional weather raster work while a tune is preparing playable output. */
	canPrepareWeatherPosters(): boolean {
		return this.running && this.starts.size === 0;
	}

	constructor(
		private readonly repository: Repository,
		private readonly playout: PlayoutSynchronizer,
		private readonly events: LiveEventPublisher,
		private readonly logger: FastifyBaseLogger,
		private readonly hardwareAcceleration: HardwareAccelerationResolver,
		private readonly enginePath: string,
		private readonly streamRoot: string,
		private readonly publicUrl: string,
		private readonly readyTimeoutMs: number,
		private readonly stopGraceMs: number,
		private readonly resourcePressure?: ResourcePressureCoordinator,
		private readonly showFallbackError = false,
		externalMedia?: ExternalMediaService,
	) {
		this.externalRecovery = externalMedia ? new ExternalMediaRecovery(repository, externalMedia) : null;
		this.externalDemand = externalMedia?.health ? new ExternalPlaybackDemand(externalMedia, playout, this.sessions) : undefined;
		this.idleExternalProbes = externalMedia?.idleProbes;
		if (this.idleExternalProbes) {
			this.idleExternalProbes.canCollect = duringPlayback => this.running && this.starts.size === 0
				&& (duringPlayback || this.sessions.size === 0);
		}
		this.mediaServerReporting = new MediaServerPlaybackReporter(repository, () => [...this.sessions.values()]
			.filter(session => (session.state === 'ready' || session.state === 'stale') && session.clients.active().length > 0)
			.map(session => session.channel), logger);
		playout.consumerProgress = id => this.sessions.get(id)?.completedPlayout;
		playout.readerActive = id => this.sessions.has(id);
		playout.consumerActive = (id) => this.sessions.has(id) || this.starts.has(id);
		playout.beforeSubtitleModeChange = async (id, mode, external = false, sourceTypeCutover = false) => {
			const session = this.sessions.get(id);
			if (session && (sourceTypeCutover || session.subtitleMode !== mode || (external && !supportsDiagnosticLaunchers && session.sourceDiagnosticsEnabled))) {
				this.playoutRestarts.add(id);
				if (sourceTypeCutover) {
					await this.stopBeforePlayoutReplacement(id, 'Channel worker is still stopping. Playout replacement is pending.');
				}
				else {
					await this.stop(id);
				}
			}
			else if (sourceTypeCutover) {
				this.externalRecovery?.cancel(id);
			}
		};
	}

	/** Probe the configured binary without preventing the management UI from starting. */
	async start(): Promise<void> {
		this.running = true;
		this.idleExternalProbes?.kick();
		this.wakeGraphics();
		const settings = await this.repository.getPlaybackSettings();
		this.viewingPreferences = new ViewingPreferenceObserver(
			this.repository,
			this.logger,
			settings.viewingPreferencesEnabled,
		);
		this.mediaServerReporting.start();
		await mkdir(this.streamRoot, { recursive: true });
		try {
			this.engineVersion = await this.probeVersion();
			this.engineError = null;
		}
		catch (error) {
			this.engineError = 'Playback engine executable is unavailable';
			this.logger.warn({ error }, 'Playback engine probe failed');
		}
	}

	/** Stop active workers within their grace period and finish bounded media-server stop reports. */
	async close(): Promise<void> {
		this.running = false;
		this.externalRecovery?.close();
		await this.idleExternalProbes?.close();
		await Promise.allSettled([...this.sessions.keys()].map((channelId) => this.stop(channelId)));
		await Promise.allSettled(this.starts.values());
		await Promise.allSettled([...this.sessions.keys()].map((channelId) => this.stop(channelId)));
		await this.mediaServerReporting.close();
	}

	/** Return lightweight process-level playback readiness. */
	health(): { status: 'ready' | 'degraded'; detail?: string } {
		if (!this.running) {
			return { status: 'degraded', detail: 'Playback engine manager is not running' };
		}

		return this.engineError
			? { status: 'degraded', detail: this.engineError }
			: { status: 'ready' };
	}

	/** Return engine capability, URLs, capacity, and channel session state. */
	async status(): Promise<PlaybackEngineStatus> {
		// Load capacity, channel labels, and current committed programming in bounded queries.
		const statusAt = currentTimestamp();
		const currentProgramming = this.sessions.size > 0
			? this.repository.listCurrentPlaybackSegments(statusAt)
			: Promise.resolve([]);
		const [settings, channels, currentSegments] = await Promise.all([
			this.repository.getPlaybackSettings(),
			this.repository.listChannels(),
			currentProgramming,
		]);
		const channelsById = new Map(channels.map((channel) => [channel.id, channel]));
		const activeChannelIds = new Set(this.sessions.keys());
		const currentSegmentsByChannel = new Map(
			currentSegments
				.filter((record) => activeChannelIds.has(record.segment.channelId))
				.map((record) => [record.segment.channelId, record]),
		);
		const sessions: ChannelSessionStatus[] = [...this.sessions.values()].map((session) => {
			const channel = channelsById.get(session.channel.id) ?? session.channel;
			return {
				channelId: channel.id,
				channelNumber: channel.number,
				channelName: channel.name,
				state: session.state,
				startedAt: session.startedAt,
				pid: session.child.pid ?? null,
				lastError: null,
				acceleration: session.acceleration,
				nowPlaying: nowPlayingStatus(currentSegmentsByChannel.get(channel.id)),
				clients: session.clients.active(),
			};
		});

		// Include worker-launch failures that have no active child process.
		for (const failed of this.failures.values()) {
			if (this.sessions.has(failed.channel.id)) {
				continue;
			}

			const channel = channelsById.get(failed.channel.id) ?? failed.channel;
			sessions.push({
				channelId: channel.id,
				channelNumber: channel.number,
				channelName: channel.name,
				state: 'failed',
				startedAt: failed.startedAt,
				pid: null,
				lastError: failed.error,
				acceleration: failed.acceleration,
				nowPlaying: null,
				clients: [],
			});
		}

		// Include playout-generation failures that prevented a worker launch.
		for (const [channelId, failed] of this.playout.channelFailures()) {
			if (this.sessions.has(channelId) || this.failures.has(channelId)) {
				continue;
			}

			const channel = channelsById.get(channelId);
			if (!channel) {
				continue;
			}

			sessions.push({
				channelId,
				channelNumber: channel.number,
				channelName: channel.name,
				state: 'failed',
				startedAt: failed.failedAt,
				pid: null,
				lastError: failed.message,
				acceleration: pendingAcceleration(channel),
				nowPlaying: null,
				clients: [],
			});
		}

		// Return stable channel ordering and aggregate engine health.
		sessions.sort((left, right) => left.channelNumber.localeCompare(right.channelNumber, undefined, {
			numeric: true,
			sensitivity: 'base',
		}));
		const playoutHealth = this.playout.health();
		const detail = this.engineError ?? playoutHealth.detail ?? null;
		return {
			status: detail ? 'degraded' : 'ready',
			engineVersion: this.engineVersion,
			contractRevision: ETV_CONTRACT_REVISION,
			maxActiveSessions: settings.maxActiveSessions,
			activeSessionCount: this.sessions.size,
			sessions,
			detail,
			m3uUrl: `${this.publicUrl}/iptv/channels.m3u`,
			epgUrl: `${this.publicUrl}/epg.xml`,
		};
	}

	/** Persist playback defaults and diagnostics without rewriting committed schedules. */
	async updateSettings(settings: PlaybackSettingsUpdate): Promise<PlaybackSettings> {
		const saved = await this.repository.setPlaybackSettings(settings);
		this.viewingPreferences?.setEnabled(saved.viewingPreferencesEnabled);
		this.events.publish({
			type: 'playback.changed',
			data: { channelId: null, reason: 'settings-changed' },
		});
		return saved;
	}

	/** Predict the concrete backend that Automatic would use for an unsaved channel target. */
	async predictHardwareAcceleration(
		request: HardwareAccelerationPredictionRequest,
	): Promise<HardwareAccelerationPrediction> {
		const { outcome, accel, detail } = await this.hardwareAcceleration.resolve(request);
		return { outcome, accel, detail };
	}

	/** Start or reuse one channel worker, waiting until its HLS output is ready. */
	async ensureSession(channel: Channel, client?: PlaybackClientObservation, recentClients?: PlaybackClientTracker): Promise<void> {
		if (this.scheduleResets.has(channel.id)) {
			throw new PlaybackUnavailableError('Channel schedule is regenerating');
		}

		const current = this.sessions.get(channel.id);
		if (current) {
			if (current.state === 'stopping') {
				throw new PlaybackUnavailableError('Channel stream is restarting');
			}

			await this.reuseSession(current, client);
			if (client) {
				await this.externalDemand?.tune(channel.id);
			}
			return;
		}

		const pending = this.starts.get(channel.id);
		if (pending) {
			await pending;
			const started = this.sessions.get(channel.id);
			if (client && started) {
				await this.reuseSession(started, client);
			}
			return;
		}

		this.idleExternalProbes?.yieldToTune();
		const operation = this.startSession(channel, client, recentClients);
		this.starts.set(channel.id, operation);
		try {
			await operation;
		}
		catch (error) {
			if (!(error instanceof PlaybackCapacityError) && !this.failures.has(channel.id)) {
				const message = error instanceof PlaybackUnavailableError
					? error.message
					: this.playout.channelFailure(channel.id) ?? 'Channel playback could not start';
				this.failures.set(channel.id, {
					channel,
					startedAt: currentTimestamp(),
					error: message,
					acceleration: pendingAcceleration(channel),
				});
				this.events.publish({
					type: 'playback.changed',
					data: { channelId: channel.id, reason: 'failed' },
				});
			}
			throw error;
		}
		finally {
			if (this.starts.get(channel.id) === operation) {
				this.starts.delete(channel.id);
				this.idleExternalProbes?.kick();
				if (!this.starts.size) {
					this.wakeGraphics();
				}
			}
		}
	}

	/** Resume optional graphics work once live startup no longer owns priority. */
	private wakeGraphics(): void {
		if (this.running) {
			this.playout.customGraphics?.wake();
			this.playout.weatherDemand?.wake();
		}
	}

	/** Renew demand before yielding so a concurrent tune sees this worker as active. */
	private async reuseSession(session: ActiveSession, client?: PlaybackClientObservation): Promise<void> {
		if (client && session.state !== 'stopping') {
			session.lastActivityMs = performance.now();
			this.observeClient(session, client);
		}
		await session.ready;
		if (this.sessions.get(session.channel.id) !== session || session.state === 'stopping') {
			throw new PlaybackUnavailableError('Channel stream is restarting');
		}
		if (client) {
			await this.touchHeartbeat(session.channel.id);
		}
	}

	/** Reserve capacity atomically, sharing a slot with a retiring worker until it exits. */
	private reserveSlot(channelId: string, limit: number, liveTune: boolean): ActiveSession | undefined {
		let occupied = this.sessions.size;
		for (const retiring of this.reservations.values()) {
			if (!retiring || this.sessions.get(retiring.channel.id) !== retiring) {
				occupied += 1;
			}
		}

		let victim: ActiveSession | undefined;
		if (occupied >= limit) {
			if (liveTune && occupied === limit) {
				victim = this.longestIdleSession();
			}
			if (!victim) {
				throw new PlaybackCapacityError();
			}
		}
		this.reservations.set(channelId, victim);
		return victim;
	}

	/** Find the oldest request-free worker eligible to yield capacity to a live tune. */
	private longestIdleSession(): ActiveSession | undefined {
		const cutoff = performance.now() - RECLAIM_GRACE_MS;
		let victim: ActiveSession | undefined;
		for (const [id, session] of this.sessions) {
			if ((session.state === 'ready' || session.state === 'stale') && session.lastActivityMs <= cutoff
				&& (!victim || session.lastActivityMs < victim.lastActivityMs) && !this.starts.has(id)
				&& !this.scheduleResets.has(id) && !this.playoutRestarts.has(id)) {
				victim = session;
			}
		}
		return victim;
	}

	/** Reserve capacity and launch one worker after its playout is current. */
	private async startSession(channel: Channel, client?: PlaybackClientObservation, recentClients?: PlaybackClientTracker): Promise<void> {
		if (this.engineError) {
			throw new PlaybackUnavailableError();
		}

		const settings = await this.repository.getPlaybackSettings();
		if (!this.running) {
			throw new PlaybackUnavailableError('Playback engine is stopping');
		}

		const victim = this.reserveSlot(channel.id, settings.maxActiveSessions, client !== undefined);
		try {
			if (victim) {
				const idleMs = Math.round(performance.now() - victim.lastActivityMs);
				if (!await this.stopAndWaitForExit(victim)) {
					throw new PlaybackCapacityError();
				}
				this.logger.info({ channelId: victim.channel.id, tuningChannelId: channel.id, idleMs }, 'Reclaimed idle playback slot');
			}
			await this.launchSession(channel, settings.idleTimeoutSeconds, client, recentClients);
		}
		finally {
			this.reservations.delete(channel.id);
		}
	}

	/** Spawn one configured worker and wait for its readiness marker. */
	private async launchSession(channel: Channel, idleTimeoutSeconds: number, client?: PlaybackClientObservation, recentClients?: PlaybackClientTracker): Promise<void> {
		const playoutFolder = this.playout.playoutFolder(channel.id);
		let releaseOpening: (() => void) | undefined;
		try {
			const session = await this.playout.withTuneConfiguration(
				channel,
				current => this.effectiveChannel(current, true),
				async (effectiveChannel, currentChannel) => {
					if (!this.running) {
						throw new PlaybackUnavailableError('Playback engine is stopping');
					}
					releaseOpening = this.playout.customGraphics?.prepareOpening(channel.id);

					effectiveChannel.subtitleMode = this.playout.subtitleMode(currentChannel);
					const externalMedia = Boolean(this.externalRecovery && this.playout.hasExternalMedia(channel.id));
					const liveSource = externalMedia ? this.playout.liveExternalMediaTypeAt(channel.id, Date.now()) : undefined;
					const showFallbackError = this.showFallbackError && (supportsDiagnosticLaunchers || !externalMedia);
					let config = `${JSON.stringify(toEtvChannelConfig(effectiveChannel, playoutFolder, showFallbackError, idleTimeoutSeconds))}\n`;
					const configDigest = this.configDigest(currentChannel, config);
					const outputFolder = this.outputFolder(channel.id);
					await rm(outputFolder, { recursive: true, force: true });
					await mkdir(outputFolder, { recursive: true });
					const env = { ...process.env };
					const diagnosticsEnabled = showFallbackError || env.FFREPORT !== undefined;
					if (supportsDiagnosticLaunchers && (diagnosticsEnabled || liveSource === 'hls-live')) {
						const diagnostics = await createDiagnosticLaunchers(effectiveChannel, this.playout.channelFolder(channel.id), outputFolder, showFallbackError, diagnosticsEnabled);
						config = `${JSON.stringify(toEtvChannelConfig({ ...effectiveChannel, ...diagnostics }, playoutFolder, showFallbackError, idleTimeoutSeconds))}\n`;
					}
					else if (externalMedia) {
						delete env.FFREPORT;
					}
					if (!this.running) {
						throw new PlaybackUnavailableError('Playback engine is stopping');
					}

					let resolveReady = (): void => undefined;
					let rejectReady: (error: Error) => void = () => undefined;
					const ready = new Promise<void>((resolve, reject) => {
						resolveReady = resolve;
						rejectReady = reject;
					});
					const child = await this.spawnEngine(
						['run', '--output-folder', outputFolder, '--number', currentChannel.number, '-'],
						process.platform !== 'win32',
						env,
					);
					const session: ActiveSession = {
						channel: currentChannel,
						generation: randomUUID(),
						sourceDiagnosticsEnabled: showFallbackError || env.FFREPORT !== undefined,
						liveExternalMedia: liveSource !== undefined,
						subtitleMode: effectiveChannel.subtitleMode,
						child,
						clients: recentClients ?? new PlaybackClientTracker(),
						acceleration: 'pending',
						configDigest,
						idleTimeoutSeconds,
						lastActivityMs: performance.now(),
						startedAt: currentTimestamp(),
						state: 'starting',
						ready,
						resolveReady,
						rejectReady,
					};
					this.externalRecovery?.cancel(channel.id);
					if (client) {
						this.observeClient(session, client);
					}
					this.sessions.set(channel.id, session);
					const substituted = this.externalDemand && this.playout.externalFallbacks.get(channel.id);
					if (substituted && this.playout.externalAiring(channel.id)?.segmentId === substituted) {
						this.externalDemand?.failed(session, substituted);
						this.watchExternalRecovery(session, { segmentId: substituted });
					}
					this.reservations.delete(channel.id);
					this.failures.delete(channel.id);
					this.logChildOutput(session);
					this.observeExit(session);
					child.stdin.end(config);
					this.events.publish({ type: 'playback.changed', data: { channelId: channel.id, reason: 'started' } });
					return session;
				},
				client && this.externalDemand ? () => this.externalDemand!.preflight(channel.id) : undefined,
			);
			void this.waitUntilReady(session);
			await session.ready;
		}
		finally {
			releaseOpening?.();
		}
	}

	/** Resume after playout changes, retaining failed restarts for reconciliation to retry. */
	async handlePlayoutChange(channelId: string): Promise<void> {
		if (!this.playoutRestarts.has(channelId) || this.scheduleResets.has(channelId)) {
			return;
		}
		await this.starts.get(channelId)?.catch(() => undefined);
		const channel = await this.repository.getChannel(channelId);
		if (channel && this.running) {
			await this.ensureSession(channel);
			this.playoutRestarts.delete(channelId);
		}
		else if (!channel) {
			this.playoutRestarts.delete(channelId);
		}
	}

	/** Use the active worker's channel settings to advertise the rendition it actually produces. */
	playlistChannel(channel: Channel): Channel {
		const session = this.sessions.get(channel.id);
		return session ? { ...session.channel, subtitleMode: session.subtitleMode }
			: { ...channel, subtitleMode: this.playout.subtitleMode(channel) };
	}

	/** Mark an active session stale when its effective runtime configuration changes. */
	async handleChannelChange(channelId: string, deleted = false): Promise<void> {
		if (deleted) {
			this.playlistContinuity.delete(channelId);
		}
		const session = this.sessions.get(channelId);
		if (!session) {
			return;
		}

		if (deleted) {
			await this.stop(channelId);
			await rm(this.outputFolder(channelId), { recursive: true, force: true });
			return;
		}

		const channel = await this.repository.getChannel(channelId);
		if (!channel) {
			await this.stop(channelId);
			return;
		}

		const effectiveChannel = await this.effectiveChannel(channel);
		const document = toEtvChannelConfig(
			effectiveChannel,
			this.playout.playoutFolder(channel.id),
			this.showFallbackError && session.sourceDiagnosticsEnabled,
			session.idleTimeoutSeconds,
		);
		const config = `${JSON.stringify(document)}\n`;
		if (this.sessions.get(channelId) !== session || session.state === 'stopping') {
			return;
		}

		const configChanged = session.configDigest !== this.configDigest(channel, config);
		if (session.state === 'starting') {
			session.staleOnReady = configChanged;
		}
		else if (configChanged) {
			session.state = 'stale';
			this.events.publish({ type: 'playback.changed', data: { channelId, reason: 'stale' } });
		}
	}

	/** Stop consumers before a schedule reset and resume previously active playback from fresh playout. */
	async regenerateSchedule(channelId: string, regenerate: () => Promise<void>): Promise<void> {
		if (this.scheduleResets.has(channelId)) {
			throw new PlaybackUnavailableError('Channel schedule is regenerating');
		}

		this.scheduleResets.add(channelId);
		let resume: boolean;
		try {
			await this.starts.get(channelId)?.catch(() => undefined);
			resume = this.sessions.has(channelId);
			if (resume) {
				this.playoutRestarts.add(channelId);
			}
			await this.stopBeforePlayoutReplacement(channelId);
			await regenerate();
			await this.viewingPreferences?.resetChannel(channelId);
			await this.playout.syncChannel(channelId);
		}
		finally {
			this.scheduleResets.delete(channelId);
		}
		if (resume) {
			await this.restart(channelId);
			this.playoutRestarts.delete(channelId);
		}
	}

	/** Restart one channel immediately, preserving request timestamps during automatic recovery. */
	async restart(channelId: string, recentClients?: PlaybackClientTracker, recovery?: AbortSignal, stillNeeded?: () => boolean): Promise<void> {
		const channel = await this.repository.getChannel(channelId);
		if (!channel) {
			throw new Error('Channel not found');
		}

		recovery?.throwIfAborted();
		if (stillNeeded && !stillNeeded()) {
			return;
		}
		await this.stop(channelId, recovery ? 'recovery-restart' : 'stop');
		recovery?.throwIfAborted();
		this.failures.delete(channelId);
		await this.ensureSession(channel, undefined, recentClients);
	}

	/** Move affected channels to inherited playout before a fallback override is deleted. */
	async transitionFallbackRemoval(channelId: string | null): Promise<void> {
		const channelIds = channelId
			? [channelId]
			: (await this.repository.listChannels()).map((channel) => channel.id);
		const active = new Set(channelIds.filter((id) => this.sessions.has(id)));
		for (const activeChannelId of active) {
			await this.stop(activeChannelId);
		}
		for (const affectedChannelId of channelIds) {
			try {
				if (active.has(affectedChannelId)) {
					await this.restart(affectedChannelId);
				}
				else {
					await this.playout.syncChannel(affectedChannelId);
				}
			}
			catch (error) {
				this.logger.warn({ error, channelId: affectedChannelId }, 'Fallback playback update failed');
			}
		}
	}

	/** Swap a fallback while affected workers are stopped and recover failures through later syncs. */
	async transitionFallbackReplacement(
		channelId: string | null,
		activate: () => Promise<void>,
	): Promise<void> {
		const channelIds = channelId
			? [channelId]
			: (await this.repository.listChannels()).map((channel) => channel.id);
		const active = new Set(channelIds.filter((id) => this.sessions.has(id)));
		for (const activeChannelId of active) {
			await this.stop(activeChannelId);
		}
		await activate();
		for (const affectedChannelId of channelIds) {
			try {
				if (active.has(affectedChannelId)) {
					await this.restart(affectedChannelId);
				}
				else {
					await this.playout.syncChannel(affectedChannelId);
				}
			}
			catch (error) {
				this.logger.warn({ error, channelId: affectedChannelId }, 'Fallback playback update failed');
			}
		}
	}

	/** Replace Moirai's Automatic choice with worker-compatible runtime configuration. */
	private async effectiveChannel(
		channel: Channel,
		logDecision = false,
	): Promise<EtvCompatibleChannel> {
		channel = { ...channel, subtitleMode: this.playout.subtitleMode(channel) };
		if (channel.video.accel !== 'automatic') {
			return {
				...channel,
				video: { ...channel.video, accel: channel.video.accel },
			};
		}

		const resolution = await this.hardwareAcceleration.resolve({
			format: channel.video.format ?? COPY_VIDEO_FALLBACK_FORMAT,
			bitDepth: channel.video.bitDepth,
			width: channel.video.width,
			height: channel.video.height,
			vaapiDevice: channel.video.vaapiDevice,
			vaapiDriver: channel.video.vaapiDriver,
			ffmpegPath: channel.ffmpegPath,
		});
		if (logDecision) {
			this.logger.info({
				channelId: channel.id,
				channelNumber: channel.number,
				accel: resolution.accel,
				outcome: resolution.outcome,
				detail: resolution.detail,
			}, 'Resolved automatic channel hardware acceleration');
		}

		return {
			...channel,
			video: {
				...channel.video,
				accel: resolution.accel,
				vaapiDevice: resolution.vaapiDevice ?? channel.video.vaapiDevice,
				vaapiDriver: resolution.vaapiDriver ?? channel.video.vaapiDriver,
			},
		};
	}

	/** Return a validated generated file path and keep the worker alive. */
	async sessionFile(
		channelId: string,
		filename: string,
		client?: PlaybackClientObservation,
	): Promise<string> {
		if (filename !== 'live.m3u8' && filename !== 'live_sub.m3u8' && !SESSION_SEGMENT.test(filename)) {
			throw new Error('Session file not found');
		}

		const session = this.sessions.get(channelId);
		if (!session || session.state === 'stopping') {
			throw new Error('Session file not found');
		}
		session.lastActivityMs = performance.now();
		if (client) {
			this.observeClient(session, client);
		}

		await session.ready;
		const current = this.sessions.get(channelId);
		if (current?.state === 'stopping' || current !== session) {
			throw new Error('Session file not found');
		}
		await this.touchHeartbeat(channelId);
		const file = path.join(this.outputFolder(channelId), filename);
		const details = await lstat(file);
		if (!details.isFile()) {
			throw new Error('Session file not found');
		}

		return file;
	}

	/** Open one artifact and bind both its bytes and its cache identity to the same worker. */
	async openSessionFile(channelId: string, filename: string, client?: PlaybackClientObservation, generation?: string) {
		const session = this.sessions.get(channelId);
		if (!session && client && generation === undefined && (filename === 'live.m3u8' || filename === 'live_sub.m3u8')) {
			if (this.externalRecovery?.resume(channelId, client)) {
				this.externalDemand?.viewing(channelId);
			}
		}
		if (!session || (generation !== undefined && generation !== session.generation)) {
			throw new Error('Session file not found');
		}

		const handle = await open(await this.sessionFile(channelId, filename, client), 'r');
		if (this.sessions.get(channelId) !== session || session.state === 'stopping') {
			await handle.close();
			throw new Error('Session file not found');
		}
		return { handle, generation: session.generation };
	}

	/** Publish a completed read only while its worker still owns the channel's stable playlists. */
	sessionPlaylist(channelId: string, generation: string, contents: string): string | null {
		const session = this.sessions.get(channelId);
		if (session?.generation !== generation || session.state === 'stopping') {
			return null;
		}
		let continuity = this.playlistContinuity.get(channelId);
		if (!continuity) {
			continuity = new SessionPlaylistContinuity();
			this.playlistContinuity.set(channelId, continuity);
		}
		return continuity.publish(contents, generation);
	}

	/** Record client activity for status and anonymous viewing-preference qualification. */
	private observeClient(session: ActiveSession, client: PlaybackClientObservation): void {
		const activity = session.clients.observe(client);
		this.externalRecovery?.resume(session.channel.id);
		this.externalDemand?.delivered(session);
		this.viewingPreferences?.observe(session.channel.id, activity);
	}

	/** Stop one child and escalate after its graceful deadline. */
	private async stop(channelId: string, reason: 'stop' | 'recovery-restart' | 'startup-timeout' = 'stop'): Promise<void> {
		if (reason !== 'recovery-restart') {
			this.externalRecovery?.cancel(channelId);
			this.playout.externalFallbacks?.delete(channelId);
		}
		const session = this.sessions.get(channelId);
		if (!session) {
			return;
		}

		session.state = 'stopping';
		session.recoverAfterStartupTimeout = reason === 'startup-timeout';
		session.rejectReady(new PlaybackUnavailableError('Channel stream stopped before becoming ready'));
		const exited = this.waitForExit(session);
		this.signal(session, 'SIGTERM');
		if (!await exited && this.sessions.get(channelId) === session) {
			this.signal(session, 'SIGKILL');
		}
	}

	/** Require confirmed worker exit before replacing its schedule, with a bounded kill wait. */
	private async stopBeforePlayoutReplacement(channelId: string, timeoutMessage = 'Channel worker has not exited; schedule was not regenerated'): Promise<void> {
		const session = this.sessions.get(channelId);
		if (!session) {
			await this.stop(channelId);
			return;
		}
		if (!await this.stopAndWaitForExit(session)) {
			throw new PlaybackUnavailableError(timeoutMessage);
		}
	}

	/** Stop the selected worker and wait for that generation to release its slot. */
	private async stopAndWaitForExit(session: ActiveSession): Promise<boolean> {
		await this.stop(session.channel.id);
		return this.waitForExit(session);
	}

	/** Wait one shutdown interval for the exact child to exit. */
	private async waitForExit(session: ActiveSession): Promise<boolean> {
		if (this.sessions.get(session.channel.id) !== session) {
			return true;
		}
		return new Promise<boolean>((resolve) => {
			const exited = () => {
				clearTimeout(timeout);
				resolve(true);
			};
			const timeout = setTimeout(() => {
				session.child.removeListener('exit', exited);
				resolve(false);
			}, this.stopGraceMs);
			session.child.once('exit', exited);
		});
	}

	/** Send a signal to the whole Unix process group or the direct child elsewhere. */
	private signal(session: ActiveSession, signal: NodeJS.Signals): void {
		try {
			if (process.platform !== 'win32' && session.child.pid) {
				process.kill(-session.child.pid, signal);
			}
			else {
				session.child.kill(signal);
			}
		}
		catch {
			// The process may have exited between the state check and signal delivery.
		}
	}

	/** Wait for the worker readiness marker while also observing process exit. */
	private async waitUntilReady(session: ActiveSession): Promise<void> {
		// Live probes and the normal initial HLS buffer consume wall-clock time.
		const grace = session.liveExternalMedia ? Math.min(MAX_EXTERNAL_LIVE_READY_GRACE_MS, Math.floor(this.readyTimeoutMs / 3)) : 0;
		const started = Date.now();
		const startupSegments = session.channel.readySegmentCount ?? CHANNEL_STARTUP_SEGMENTS.default;
		const additionalBufferMs = Math.max(0, startupSegments - CHANNEL_STARTUP_SEGMENTS.default) * ETV_HLS_SEGMENT_MS;
		const baseTimeoutMs = this.readyTimeoutMs + additionalBufferMs;
		const deadline = started + baseTimeoutMs + grace;
		const marker = path.join(this.outputFolder(session.channel.id), '.ready');
		while (this.sessions.get(session.channel.id) === session && session.state === 'starting' && Date.now() < deadline) {
			try {
				if ((await stat(marker)).isFile()) {
					if (this.sessions.get(session.channel.id) !== session || session.state !== 'starting') {
						return;
					}
					await this.touchHeartbeat(session.channel.id);
					if (this.sessions.get(session.channel.id) !== session || session.state !== 'starting') {
						return;
					}
					const elapsedMs = Date.now() - started;
					if (grace > 0 && elapsedMs > baseTimeoutMs) {
						this.logger.info({ channelId: session.channel.id, elapsedMs, grace }, 'External live playback used startup grace');
					}
					session.state = session.staleOnReady ? 'stale' : 'ready';
					session.lastActivityMs = performance.now();
					session.resolveReady();
					this.mediaServerReporting.wake();
					this.events.publish({
						type: 'playback.changed',
						data: { channelId: session.channel.id, reason: session.state },
					});
					return;
				}
			}
			catch {
				// The worker creates the marker only after enough HLS segments exist.
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		if (this.sessions.get(session.channel.id) !== session || session.state !== 'starting') {
			return;
		}

		const error = new PlaybackUnavailableError('Channel stream did not become ready in time');
		session.rejectReady(error);
		this.failures.set(session.channel.id, {
			channel: session.channel,
			startedAt: session.startedAt,
			error: error.message,
			acceleration: session.acceleration,
		});
		await this.stop(session.channel.id, this.externalRecovery && this.playout.hasExternalMedia(session.channel.id) ? 'startup-timeout' : 'stop');
	}

	/** Observe child completion and clear its session ownership exactly once. */
	private observeExit(session: ActiveSession): void {
		session.child.once('error', (error) => {
			if (this.sessions.get(session.channel.id) !== session) {
				return;
			}

			this.sessions.delete(session.channel.id);
			this.idleExternalProbes?.kick();
			this.playout.customGraphics?.wake();
			this.mediaServerReporting.wake();
			this.logger.error({ error, channelId: session.channel.id }, 'Playback worker failed to start');
			const failure = new PlaybackUnavailableError('Playback worker could not be started');
			session.rejectReady(failure);
			this.failures.set(session.channel.id, {
				channel: session.channel,
				startedAt: session.startedAt,
				error: failure.message,
				acceleration: session.acceleration,
			});
			this.events.publish({
				type: 'playback.changed',
				data: { channelId: session.channel.id, reason: 'failed' },
			});
		});
		session.child.once('exit', (code, signal) => {
			if (this.sessions.get(session.channel.id) !== session) {
				return;
			}

			this.sessions.delete(session.channel.id);
			this.idleExternalProbes?.kick();
			this.playout.customGraphics?.wake();
			this.mediaServerReporting.wake();
			// Next reports idle expiry as a successful exit. Cancel retries before they can revive it.
			const expiredIdle = code === 0 && (session.state === 'ready' || session.state === 'stale');
			const expected = session.state === 'stopping' || expiredIdle;
			if (expiredIdle) {
				this.playout.externalFallbacks?.delete(session.channel.id);
				this.externalRecovery?.cancel(session.channel.id);
			}
			else if (!expected || session.recoverAfterStartupTimeout) {
				this.watchExternalRecovery(session);
			}
			if (!expected) {
				const message = `Playback worker exited (${signal ?? code ?? 'unknown'})`;
				session.rejectReady(new PlaybackUnavailableError(message));
				this.failures.set(session.channel.id, {
					channel: session.channel,
					startedAt: session.startedAt,
					error: message,
					acceleration: session.acceleration,
				});
				this.events.publish({
					type: 'playback.changed',
					data: { channelId: session.channel.id, reason: 'failed' },
				});
			}
			else {
				this.events.publish({
					type: 'playback.changed',
					data: { channelId: session.channel.id, reason: 'stopped' },
				});
			}
		});
	}

	/** Assemble bounded, credential-safe child lines before structured logging and diagnostics. */
	private logChildOutput(session: ActiveSession): void {
		for (const stream of ['stdout', 'stderr'] as const) {
			const lines = new WorkerLogLines((message) => {
				const failedItem = externalFailedItem(message);
				if (failedItem) {
					this.externalDemand?.failed(session, failedItem.segmentId);
					this.watchExternalRecovery(session, failedItem);
				}
				if (stream === 'stderr') {
					this.observeWorkerDiagnostics(session, `${message}\n`);
				}

				this.logger.info(
					{ channelId: session.channel.id, channelNumber: session.channel.number, stream },
					message,
				);
			});
			session.child[stream].on('data', (chunk: Buffer) => lines.write(chunk));
			session.child[stream].once('end', () => lines.finish());
		}
		session.child.stdin.on('error', (error) => {
			this.logger.debug({ error, channelId: session.channel.id }, 'Playback worker input closed');
		});
	}

	/** Retry only while the current worker or its recently disconnected viewers still need the feed. */
	private watchExternalRecovery(session: ActiveSession, failure?: ExternalItemFailure): void {
		const id = session.channel.id;
		if (!this.externalRecovery || (!failure && !this.playout.hasExternalMedia(id))
			|| (failure && (this.sessions.get(id) !== session || session.state === 'stopping'))) {
			return;
		}
		/** Check both wall time and completed output before tearing down a worker after a probe. */
		const currentChunk = (): boolean => !failure?.chunk
			|| Math.max(Date.now(), session.completedPlayout ?? -Infinity) < failure.chunk.finish;
		const substitute = failure && this.externalDemand && this.playout.externalFallbacks.get(id) !== failure.segmentId
			? async (signal: AbortSignal) => {
				await this.starts.get(id);
				if (signal.aborted || this.sessions.get(id) !== session || !currentChunk()
					|| this.playout.externalAiring(id)?.segmentId !== failure.segmentId) {
					return;
				}
				this.playout.externalFallbacks.set(id, failure.segmentId);
				await this.restart(id, session.clients, signal, currentChunk);
			} : undefined;
		this.externalRecovery.watch(id, failure, session.clients, () => {
			const current = this.sessions.get(id);
			return this.running && (!current || current === session && session.state !== 'stopping') && currentChunk();
		}, signal => {
			this.playout.externalFallbacks?.delete(id);
			return this.restart(id, session.clients, signal, currentChunk);
		}, substitute);
	}

	/** Derive actual item encoder acceleration from complete worker diagnostic lines. */
	private observeWorkerDiagnostics(session: ActiveSession, line: string): void {
		const completed = completedPlayoutFromWorkerLine(line);
		if (completed !== undefined) {
			session.completedPlayout = completed;
		}
		const acceleration = accelerationFromWorkerLine(line);
		if (acceleration && acceleration !== session.acceleration) {
			session.acceleration = acceleration;
			this.logger.info({
				channelId: session.channel.id,
				channelNumber: session.channel.number,
				acceleration,
			}, 'Observed playback pipeline acceleration');
		}
	}

	/** Touch the worker heartbeat without following a user-controlled path. */
	private async touchHeartbeat(channelId: string): Promise<void> {
		const heartbeat = path.join(this.outputFolder(channelId), '.heartbeat');
		const now = new Date();
		try {
			await utimes(heartbeat, now, now);
		}
		catch {
			await writeFile(heartbeat, '');
		}
	}

	/** Return one stable private output directory. */
	private outputFolder(channelId: string): string {
		return path.join(this.streamRoot, channelId);
	}

	/** Hash every value fixed for the lifetime of one worker. */
	private configDigest(channel: Channel, config: string): string {
		return createHash('sha256').update(channel.number).update('\0').update(config).digest('hex');
	}

	/** Execute the lightweight version command with bounded output and time. */
	private probeVersion(): Promise<string> {
		const operation = () => this.probeVersionOnce();
		return this.resourcePressure
			? this.resourcePressure.runEssential('playback engine version check', operation)
			: operation();
	}

	/** Execute one playback-engine version process without applying pressure retries. */
	private probeVersionOnce(): Promise<string> {
		return new Promise((resolve, reject) => {
			const child = spawn(this.enginePath, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
			let output = '';
			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				reject(new Error('Playback engine version check timed out'));
			}, 5_000);
			child.stdout.on('data', (chunk: Buffer) => {
				output += chunk.toString('utf8', 0, Math.max(0, 4_096 - output.length));
			});
			child.stderr.on('data', (chunk: Buffer) => {
				output += chunk.toString('utf8', 0, Math.max(0, 4_096 - output.length));
			});
			child.once('error', (error) => {
				clearTimeout(timer);
				reject(new Error('Unable to execute playback engine', { cause: error }));
			});
			child.once('exit', (code) => {
				clearTimeout(timer);
				if (code === 0) {
					resolve(output.trim() || 'unknown');
				}
				else {
					reject(new Error('Playback engine version check failed'));
				}
			});
		});
	}

	/** Spawn a channel worker and confirm that the OS accepted the process launch. */
	private spawnEngine(args: string[], detached: boolean, env: NodeJS.ProcessEnv): Promise<ChildProcessWithoutNullStreams> {
		const operation = () => new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
			const child = spawn(this.enginePath, args, {
				detached,
				stdio: ['pipe', 'pipe', 'pipe'],
				env: {
					...env,
					ETV_LOG_FORMAT: 'json',
					...(env.RUST_LOG ? { RUST_LOG: `${env.RUST_LOG},ersatztv_channel::channel_session=debug,ersatztv_channel::fallback=warn` } : {}),
				},
			});
			const failed = (error: Error): void => {
				child.removeListener('spawn', started);
				reject(error);
			};
			const started = (): void => {
				child.removeListener('error', failed);
				resolve(child);
			};
			child.once('error', failed);
			child.once('spawn', started);
		});
		return this.resourcePressure
			? this.resourcePressure.runEssential('channel playback process launch', operation)
			: operation();
	}
}
