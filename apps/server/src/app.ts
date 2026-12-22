import { IntroCreditMarkerService } from './media/intro-credit-markers/service.js';
import { openGraphicsWeather } from './graphics/weather.js';
import { openCustomGraphicsCanvas } from './graphics/custom-canvas.js';
import { CustomGraphicsRuntime } from './graphics/custom-runtime.js';
import { WeatherDemandCoordinator } from './weather/demand.js';
import { WeatherRegistry } from './weather/registry.js';
import { openGraphicsClock } from './graphics/clock.js';
import { graphicsFolder, reconcileGraphicsStorage } from './graphics/assets.js';
import { BackupService } from './backup/service.js';
import path from 'node:path';
import { GuideArtworkStore } from './artwork/guide-artwork-store.js';
import { reconcileGuideArtwork } from './routes/guide-artwork.js';
import { ResponsivenessMonitor } from './operations/responsiveness.js';
import { fileURLToPath } from 'node:url';
import { EmbeddingService } from './semantic/service.js';
import { DatabaseWriter, writerRepository } from './repository/writer.js';
import { existsSync } from 'node:fs';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import multipart from '@fastify/multipart';
import sensible from '@fastify/sensible';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest } from 'fastify';
import { validatorCompiler } from 'fastify-type-provider-zod';
import { CHANNEL_LOGO_MAX_BYTES, GUIDE_ARTWORK_CONTENT_TYPES, GUIDE_ARTWORK_MAX_BYTES, FALLBACK_FILLER_MAX_BYTES } from '@moirai/shared';
import { ArtworkCache } from './artwork/artwork-cache.js';
import { AiSettingsService } from './ai/settings.js';
import { registerAuthenticationGuard } from './auth/http.js';
import { LogtoAuthenticationProvider } from './auth/logto-provider.js';
import { AuthenticationService } from './auth/service.js';
import { ChannelLogoStore } from './artwork/channel-logo-store.js';
import type { AppConfig } from './config.js';
import type { MoiraiDatabase } from './db/index.js';
import { EpgService } from './guide/epg.js';
import { FirstDayGuideSnapshot } from './guide/first-day-snapshot.js';
import { invalidateCommittedGuideCache } from './guide/schedule-guide.js';
import { HealthService } from './operations/health-service.js';
import { BackgroundActivity } from './operations/background-activity.js';
import { LiveEventHub } from './operations/live-events.js';
import { LogService } from './operations/log-service.js';
import { MaintenanceService } from './operations/maintenance.js';
import { MediaProbe } from './media/media-probe.js';
import { ExternalMediaService } from './media/external-media-service.js';
import { PlaybackEngine } from './playback/playback-engine.js';
import { HardwareAccelerationResolver } from './playback/hardware-acceleration.js';
import { PlayoutSynchronizer } from './playback/playout-synchronizer.js';
import { FallbackFillerStore } from './playback/fallback-filler-store.js';
import { Repository } from './repository/index.js';
import { ResourcePressureCoordinator } from './operations/resource-pressure.js';
import { ScannerManager } from './scanner/manager.js';
import { loadMediaStreamSecret } from './media-servers/secret.js';
import { MediaStreamServer } from './media-servers/stream-server.js';
import { ProviderArtworkDownloads } from './media-servers/artwork-downloads.js';
import { ensurePrivateDirectory } from './operations/private-storage.js';
import { OnDiskSourceAdapter } from './scanner/on-disk-adapter.js';
import { MediaServerSourceAdapter } from './scanner/media-server-adapter.js';
import { LibrarySourceRegistry } from './scanner/source-registry.js';
import { SchedulingWorkerPool } from './scheduling/worker-pool.js';
import { TimelineMaterializer } from './scheduling/timeline-materializer.js';
import { publicError } from './routes/public-errors.js';
import { RoutineRequestLogController } from './routes/request-logging.js';
import { registerHttpRoutes } from './routes/index.js';
import { responseSerializerCompiler } from './routes/contracts.js';

/** Long-lived services owned by one Fastify application instance. */
export interface AppServices {
	backups: BackupService;
	aiSettings: AiSettingsService;
	authentication: AuthenticationService;
	repository: Repository;
	scanner: ScannerManager;
	playback: PlaybackEngine;
	playout: PlayoutSynchronizer;
	events: LiveEventHub;
	artworkCache: ArtworkCache;
	channelLogos: ChannelLogoStore;
	fallbackFillers: FallbackFillerStore;
	epg: EpgService;
	timelineMaterializer: TimelineMaterializer;
	schedulingWorkers: SchedulingWorkerPool;
	logs: LogService;
	maintenance: MaintenanceService;
	mediaProbe: MediaProbe;
	resourcePressure: ResourcePressureCoordinator;
	health: HealthService;
}

/** Build the HTTP application and the services closed with it. */
export async function buildApp(
	config: AppConfig,
	db: MoiraiDatabase,
	restartAfterRestore?: () => Promise<void>,
): Promise<{ app: FastifyInstance; services: AppServices }> {
	ensurePrivateDirectory(config.dataDir);
	const aiSettings = new AiSettingsService(config.dataDir);
	await aiSettings.load();
	// Establish logging and the HTTP shell before constructing dependent services.
	const logs = new LogService(
		config.logDir,
		config.logLevel,
		config.logFileMaxBytes,
		config.logRetentionDays,
		config.logMaxBytes,
	);
	const app = Fastify({
		loggerInstance: logs.logger as FastifyBaseLogger,
		trustProxy: config.trustedProxies.length > 0 ? config.trustedProxies : false,
		logController: new RoutineRequestLogController(),
	});

	const responsiveness = new ResponsivenessMonitor(logs.logger);
	const requestTimings = new WeakMap<FastifyRequest, () => void>();
	app.addHook('onRequest', async (request) => {
		requestTimings.set(request, responsiveness.begin(`${request.method} ${request.routeOptions.url ?? 'unmatched'}`));
	});
	app.addHook('onResponse', async (request) => requestTimings.get(request)?.());
	app.addHook('onRequestAbort', async (request) => requestTimings.get(request)?.());
	// Migrations have finished; runtime writes have exactly one off-thread owner.
	const databaseWriter = db.$client.name !== ':memory:' ? new DatabaseWriter(db.$client.name, responsiveness) : null;
	if (databaseWriter) {
		db.$client.pragma('query_only = ON');
	}
	const repository = databaseWriter ? writerRepository(new Repository(db, true), databaseWriter) : new Repository(db);
	const weatherRegistry = new WeatherRegistry(repository.weatherSources);
	const customGraphics = new CustomGraphicsRuntime(repository.customGraphics, config.timeZone);
	const weatherDemand = new WeatherDemandCoordinator(
		weatherRegistry,
		Date.now,
		diagnostic => logs.logger.warn(diagnostic, 'Weather unavailable during playout'),
	);
	const backups = new BackupService(config, repository);
	const authentication = new AuthenticationService(
		repository,
		config,
		logs.logger as FastifyBaseLogger,
		config.logto ? new LogtoAuthenticationProvider(config.logto) : null,
	);
	const events = new LiveEventHub((tokenHash) => authentication.sessionExpiry(tokenHash));
	const backgroundActivity = new BackgroundActivity(events);
	const unsubscribeSessionRevocations = authentication.subscribeSessionRevocations(
		(tokenHashes, reason) => reason === 'replaced'
			? events.replaceSessions(tokenHashes)
			: events.revokeSessions(tokenHashes),
	);
	const resourcePressure = new ResourcePressureCoordinator(logs.logger);

	// Construct catalog, scanning, and media-inspection services.
	const artworkCache = new ArtworkCache(
		config.artworkCacheDir,
		config.artworkCacheMaxBytes,
		config.artworkCacheMaxEntryBytes,
		config.artworkTransformConcurrency,
	);
	const channelLogos = new ChannelLogoStore(config.channelLogoDir);
	const guideArtwork = new GuideArtworkStore(path.join(config.dataDir, 'guide-artwork'));
	await guideArtwork.mutate(() => reconcileGuideArtwork(app, guideArtwork, repository));

	const mediaProbe = new MediaProbe(
		config.ffprobePath,
		config.mediaProbeConcurrency,
		config.mediaProbeTimeoutMs,
		logs.logger,
		resourcePressure,
	);
	await mediaProbe.start();
	const fallbackFillers = new FallbackFillerStore(
		config.fallbackFillerDir,
		config.bundledFallbackFillerDir,
		mediaProbe,
		logs.logger as FastifyBaseLogger,
	);
	await fallbackFillers.start((await repository.listChannels()).map((channel) => channel.id));
	const mediaStreamSecret = await loadMediaStreamSecret(config.dataDir);
	const externalMedia = new ExternalMediaService(repository, mediaStreamSecret, config.ffprobePath, app.log);
	const mediaStreams = new MediaStreamServer(repository, mediaStreamSecret, externalMedia);
	const remoteMedia = { origin: '', secret: mediaStreamSecret };
	const providerArtworkDownloads = new ProviderArtworkDownloads(config.artworkTransformConcurrency);
	const librarySources = new LibrarySourceRegistry([
		new OnDiskSourceAdapter(mediaProbe),
		new MediaServerSourceAdapter('plex', repository.mediaServers, mediaProbe),
		new MediaServerSourceAdapter('jellyfin', repository.mediaServers, mediaProbe),
		new MediaServerSourceAdapter('emby', repository.mediaServers, mediaProbe),
	]);

	const scanner = new ScannerManager(
		repository,
		events,
		librarySources,
		config.scanCancellationGraceMs,
		async (libraryId, itemIds) => {
			await Promise.all(itemIds.map((id) => artworkCache.purgeOwner(libraryId, 'items', id)));
		},
		logs.logger,
		resourcePressure,
		responsiveness,
		backgroundActivity,
	);

	// Construct scheduling, playout, and integrated playback services.
	const introCreditMarkers = new IntroCreditMarkerService(
		repository.introCreditMarkers,
		ids => repository.getLibrarySubtitleRoots(ids),
		'ffmpeg',
		undefined,
		backgroundActivity,
	);
	const schedulingWorkers = new SchedulingWorkerPool(
		config.schedulingWorkerCount,
		config.schedulingWorkerQueueLimit,
		{ db, repository, responsiveness },
	);
	const timelineMaterializer = new TimelineMaterializer(
		repository,
		events,
		config.timeZone,
		schedulingWorkers,
		undefined,
		config.guideDays,
		(demand, waitMs, signal) => introCreditMarkers.request(demand, schedulingWorkers.databaseBacked ? waitMs : 0, signal),
		update => backgroundActivity.observeSchedule(update),
	);
	const playout = new PlayoutSynchronizer(
		repository,
		config.playbackPlayoutDir,
		config.timeZone,
		config.playbackSyncIntervalSeconds,
		channelId => timelineMaterializer.waitForChannel(channelId),
		fallbackFillers,
		events,
		logs.logger as FastifyBaseLogger,
		schedulingWorkers,
		config.guideDays,
		graphicsFolder(config.dataDir),
		config.ffprobePath,
		config.publicUrl,
		remoteMedia,
	);
	weatherRegistry.onChange = (id, availabilityChanged) => {
		weatherDemand.invalidate(id);
		if (availabilityChanged) {
			void playout.reconcileWeatherAvailability(id);
		}
	};
	externalMedia.rtspGraphics = (itemId, startedAt, revision, finishedAt) => playout.externalRtspGraphics(itemId, startedAt, revision, finishedAt);
	playout.externalGraphicsGeometry = (programId, type) => externalMedia.graphicsGeometry(programId, type);
	playout.requestGraphicsMarkers = demand => introCreditMarkers.request(demand, 0);
	const hardwareAcceleration = new HardwareAccelerationResolver(
		logs.logger as FastifyBaseLogger,
		undefined,
		path.join(config.dataDir, 'hardware-cache', 'acceleration.json'),
	);
	const playback = new PlaybackEngine(
		repository,
		playout,
		events,
		logs.logger as FastifyBaseLogger,
		hardwareAcceleration,
		config.playbackEnginePath,
		config.playbackStreamDir,
		config.publicUrl,
		config.playbackReadyTimeoutMs,
		config.playbackStopGraceMs,
		resourcePressure,
		config.debug,
		externalMedia,
	);

	const embeddings = new EmbeddingService(repository.semantic, events, fileURLToPath(new URL('./embedding-model/', import.meta.url)));
	const unsubscribeEmbeddings = events.subscribe((event) => embeddings.handleEvent(event));

	// Register optional resource consumers in the order they should be shed.
	const unregisterPressureShedders = [
		resourcePressure.register({ name: 'semantic-embeddings', stage: 'background',
			suspend: () => embeddings.suspend(), recover: () => embeddings.resume() }),
		resourcePressure.register({
			name: 'library-watchers',
			stage: 'background',
			suspend: () => scanner.suspendWatchers(),
			recover: () => scanner.recoverWatchers(),
		}),
		resourcePressure.register({
			name: 'artwork-transforms',
			stage: 'background',
			suspend: () => artworkCache.pauseTransforms(),
			recover: () => artworkCache.resumeTransforms(),
		}),
		resourcePressure.register({
			name: 'idle-scheduling-workers',
			stage: 'background',
			suspend: () => schedulingWorkers.retireIdleWorkers(),
		}),
		resourcePressure.register({
			name: 'live-status-connections',
			stage: 'connections',
			suspend: () => events.releaseConnections(),
		}),
	];

	// Connect maintenance, guide generation, and live-event invalidation.
	const maintenance = new MaintenanceService(repository, artworkCache, logs, config, logs.logger, responsiveness);
	const epg = new EpgService(
		repository,
		config.timeZone,
		config.publicUrl,
		channelIds => timelineMaterializer.repairCoverage(channelIds),
		(message, extra) => logs.logger.warn(extra ?? {}, message),
		schedulingWorkers,
		config.guideDays,
	);
	const firstDayGuide = new FirstDayGuideSnapshot(config, db, {
		canWarmGuide: schedulingWorkers.canWarmGuide,
		warmGuide: request => resourcePressure.health().status === 'ready'
			? schedulingWorkers.warmGuide(request) : Promise.resolve(undefined),
	}, (error) => logs.logger.warn({ err: error }, 'First-day guide snapshot unavailable'));
	const unsubscribeMaterializer = events.subscribe((event) => {
		if (event.type === 'embeddings.changed' && event.data.status !== 'model-missing') {
			repository.invalidateSchedulingCatalog();
		}
		timelineMaterializer.handleEvent(event);
	});
	const unsubscribeEpg = events.subscribe((event) => {
		const append = event.type === 'timeline.changed' && event.data.status === 'ready'
			? timelineMaterializer.takeTailAppend(event.data.channelId) : undefined;
		const outsidePlayoutContext = event.type === 'timeline.changed' && append !== undefined
			&& playout.appendOutsideContext(event.data.channelId, append);
		if (event.type === 'timeline.changed' || event.type === 'channel.changed' || event.type === 'scheduling.changed'
			|| event.type === 'embeddings.changed' || event.type === 'scan.changed' || event.type === 'library.changed'
			|| (event.type === 'playback.changed' && event.data.reason === 'settings-changed')) {
			schedulingWorkers.invalidateReads(event, outsidePlayoutContext);
		}
		if (event.type === 'timeline.changed' || event.type === 'channel.changed' || event.type === 'scheduling.changed') {
			epg.invalidate();
			invalidateCommittedGuideCache();
		}
		firstDayGuide.handleEvent(event);
		if (!outsidePlayoutContext) {
			playout.handleEvent(event);
		}
	});
	const unsubscribePlayback = events.subscribe((event) => {
		if (event.type === 'playback.changed' && event.data.reason === 'playout-synced' && event.data.channelId) {
			void playback.handlePlayoutChange(event.data.channelId).catch((error) => {
				logs.logger.warn({ error }, 'Playback subtitle mode update failed');
			});
		}
		if (event.type === 'channel.changed') {
			void playback.handleChannelChange(
				event.data.channelId,
				event.data.change === 'deleted',
			).catch((error) => {
				logs.logger.warn({ error, channelId: event.data.channelId }, 'Playback channel update failed');
			});
		}
	});

	const health = new HealthService(
		repository,
		scanner,
		timelineMaterializer,
		maintenance,
		playback,
		playout,
		mediaProbe,
		resourcePressure,
		databaseWriter ?? undefined,
	);

	// Configure parsers and shared Fastify plugins before route registration.
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(responseSerializerCompiler);
	app.addContentTypeParser(
		[...GUIDE_ARTWORK_CONTENT_TYPES],
		{ parseAs: 'buffer', bodyLimit: Math.max(CHANNEL_LOGO_MAX_BYTES, GUIDE_ARTWORK_MAX_BYTES) },
		(_request, body, done) => done(null, body),
	);

	await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
	await app.register(sensible);
	await app.register(compress, { globalCompression: false, globalDecompression: false });
	await app.register(cookie);
	await app.register(formbody);
	await app.register(multipart, {
		limits: { files: 1, fields: 0, fileSize: FALLBACK_FILLER_MAX_BYTES },
		throwFileSizeLimit: true,
	});
	registerAuthenticationGuard(app, authentication, config);
	backups.fence.register(app);

	// Start and stop background services with the HTTP application lifecycle.
	app.addHook('onReady', async () => {
		externalMedia.origin = remoteMedia.origin = await mediaStreams.start();
		await authentication.start();
		if (!(await repository.authentication.initialized())) {
			logs.logger.warn(
				{ setupUrl: `${config.managementUrl}/setup` },
				'Authentication is uninitialized; the first visitor can claim administrator access',
			);
		}
		embeddings.start();
		timelineMaterializer.start();
		await reconcileGraphicsStorage(graphicsFolder(config.dataDir), repository.graphics.assets()).catch(error => {
			logs.logger.warn({ err: error }, 'Graphics storage reconciliation failed');
		});
		playout.graphicsClock = await openGraphicsClock(config.timeZone).catch(error => {
			logs.logger.warn({ err: error }, 'Graphics clock renderer unavailable');
			return undefined;
		});
		playout.graphicsWeather = await openGraphicsWeather(weatherDemand, config.timeZone).catch(() => {
			logs.logger.warn('Graphics weather renderer unavailable');
			return undefined;
		});
		playout.customGraphics = await openCustomGraphicsCanvas(
			customGraphics,
			channelId => playout.consumerActive(channelId),
			() => playback.canPrepareWeatherPosters(),
		).catch(() => {
			logs.logger.warn('Custom Layer renderer unavailable');
			return undefined;
		});
		if (playout.graphicsWeather) {
			const renderer = playout.graphicsWeather;
			weatherDemand.preparePosters = (targets, now, revisit) =>
				renderer.preparePosters(targets, playback.canPrepareWeatherPosters(), now, revisit);
			playout.weatherDemand = weatherDemand;
			weatherDemand.start();
		}
		playout.start();
		await playback.start();
		await firstDayGuide.start();
		maintenance.start();
		await backups.start();
	});
	app.addHook('onClose', async () => {
		await firstDayGuide.close();
		await backups.close();
		responsiveness.close();
		authentication.close();
		unsubscribeSessionRevocations();
		unsubscribeMaterializer();
		unsubscribeEmbeddings();
		await embeddings.close();
		unsubscribeEpg();
		unsubscribePlayback();
		externalMedia.closeResolvers();
		await playback.close();
		await hardwareAcceleration.close();
		await playout.close();
		await playout.graphicsClock?.close();
		weatherDemand.close();
		weatherRegistry.close();
		await playout.graphicsWeather?.close();
		await playout.customGraphics?.close();
		customGraphics.close();
		await mediaStreams.close();
		await introCreditMarkers.close();
		await timelineMaterializer.close();
		await schedulingWorkers.close();
		await maintenance.close();
		await scanner.close();
		backgroundActivity.close();
		await mediaProbe.close();
		unregisterPressureShedders.forEach((unregister) => unregister());
		await resourcePressure.close();
		events.close();
		await databaseWriter?.close();
		await logs.close();
	});

	// Convert all handler failures through the stable public error contract.
	app.setErrorHandler((error, request, reply) => {
		const mapped = publicError(error, request.id);
		request.log[mapped.expected ? 'warn' : 'error']({ err: error }, mapped.body.message);
		if (mapped.retryAfter) {
			reply.header('Retry-After', mapped.retryAfter);
		}
		reply.status(mapped.statusCode).send(mapped.body);
	});

	// Register API domains after their shared dependencies are ready.
	registerHttpRoutes(app, {
		backgroundActivity,
		introCreditMarkers,
		externalMedia,
		backups,
		...(restartAfterRestore ? { restartAfterRestore } : {}),
		aiSettings,
		weatherRegistry,
		customGraphics,
		requestEmbeddingWork: (includeMedia, concepts) => embeddings.requestPreferences(includeMedia, concepts),
		playout,
		config,
		authentication,
		repository,
		scanner,
		playback,
		events,
		artworkCache,
		channelLogos,
		guideArtwork,
		fallbackFillers,
		epg,
		firstDayGuide,
		timelineMaterializer,
		schedulingWorkers,
		logs,
		health,
		providerArtworkDownloads,
	});

	// Serve the built SPA last so it cannot shadow API routes.
	if (existsSync(config.webDistDir)) {
		await app.register(fastifyStatic, { root: config.webDistDir });
		app.setNotFoundHandler((request, reply) => {
			if (request.url.startsWith('/api/')) {
				return reply
					.status(404)
					.send({ code: 'not_found', message: 'Route not found', requestId: request.id });
			}
			if (request.url.startsWith('/help/')) {
				return reply.status(404).sendFile('help/404.html');
			}

			return reply.sendFile('index.html');
		});
	}

	return {
		app,
		services: {
			backups,
			aiSettings,
			authentication,
			repository,
			scanner,
			playback,
			playout,
			events,
			artworkCache,
			channelLogos,
			fallbackFillers,
			epg,
			timelineMaterializer,
			schedulingWorkers,
			logs,
			maintenance,
			mediaProbe,
			resourcePressure,
			health,
		},
	};
}
