import { registerIntroCreditMarkerRoutes } from './intro-credit-markers.js';
import type { IntroCreditMarkerService } from '../media/intro-credit-markers/service.js';
import { registerDataSourceRoutes } from './data-sources.js';
import type { WeatherRegistry } from '../weather/registry.js';
import { registerGraphicsRoutes } from './graphics.js';
import { registerCustomGraphicsRoutes } from './custom-graphics.js';
import type { CustomGraphicsRuntime } from '../graphics/custom-runtime.js';
import { registerBackupRoutes } from './backups.js';
import type { BackupService } from '../backup/service.js';
import { registerGuideArtworkRoutes } from './guide-artwork.js';
import type { GuideArtworkStore } from '../artwork/guide-artwork-store.js';
import { registerFillerPresetRoutes } from './filler-presets.js';
import { registerMidRollPresetRoutes } from './mid-roll-presets.js';
import { registerResourceUsageRoutes } from './resource-usage.js';
import { registerEncodingProfileRoutes } from './encoding-profiles.js';
import { registerSubtitlePreviewRoutes } from './subtitle-preview.js';
import { registerCreditTemplateRoutes } from './credit-templates.js';
import { registerGuideTemplateRoutes } from './guide-templates.js';
import type { PlayoutSynchronizer } from '../playback/playout-synchronizer.js';
import type { FastifyInstance } from 'fastify';
import type { ArtworkCache } from '../artwork/artwork-cache.js';
import type { AuthenticationService } from '../auth/service.js';
import type { ChannelLogoStore } from '../artwork/channel-logo-store.js';
import type { AppConfig } from '../config.js';
import type { AiSettingsService } from '../ai/settings.js';
import type { EpgService } from '../guide/epg.js';
import type { FirstDayGuideSnapshot } from '../guide/first-day-snapshot.js';
import type { HealthService } from '../operations/health-service.js';
import type { LiveEventHub } from '../operations/live-events.js';
import type { LogService } from '../operations/log-service.js';
import type { PlaybackEngine } from '../playback/playback-engine.js';
import type { FallbackFillerStore } from '../playback/fallback-filler-store.js';
import type { Repository } from '../repository/index.js';
import type { ScannerManager } from '../scanner/manager.js';
import type { SchedulingWorkerPool } from '../scheduling/worker-pool.js';
import type { TimelineMaterializer } from '../scheduling/timeline-materializer.js';
import type { EmbeddingWakeStatus } from '../semantic/service.js';
import { registerAiRoutes } from './ai.js';
import { registerCatalogRoutes } from './catalog.js';
import { registerAuthenticationRoutes } from './authentication.js';
import { registerChannelRoutes } from './channels.js';
import { registerGuideRoutes } from './guide.js';
import { registerFallbackFillerRoutes } from './fallback-fillers.js';
import { registerLibraryRoutes } from './libraries.js';
import { registerMediaServerRoutes } from './media-servers.js';
import type { ProviderArtworkDownloads } from '../media-servers/artwork-downloads.js';
import { registerPlaybackRoutes } from './playback.js';
import { registerQuickChannelSetupRoutes } from './quick-channel-setups.js';
import { registerSchedulingRoutes } from './scheduling.js';
import { registerExternalResolverRoutes } from './external-resolvers.js';
import { registerExternalMediaManagementRoutes } from './external-media.js';
import type { ExternalMediaService } from '../media/external-media-service.js';
import { registerSystemRoutes } from './system.js';
import type { BackgroundActivity } from '../operations/background-activity.js';

/** Services captured by HTTP handlers after route registration. */
export interface HttpRouteDependencies {
	backgroundActivity: BackgroundActivity;
	introCreditMarkers: IntroCreditMarkerService;
	externalMedia: ExternalMediaService;
	backups: BackupService;
	restartAfterRestore?: () => Promise<void>;
	config: AppConfig;
	aiSettings: AiSettingsService;
	weatherRegistry: WeatherRegistry;
	customGraphics: CustomGraphicsRuntime;
	playout: PlayoutSynchronizer;
	authentication: AuthenticationService;
	repository: Repository;
	scanner: ScannerManager;
	playback: PlaybackEngine;
	events: LiveEventHub;
	artworkCache: ArtworkCache;
	channelLogos: ChannelLogoStore;
	guideArtwork: GuideArtworkStore;
	fallbackFillers: FallbackFillerStore;
	epg: EpgService;
	firstDayGuide: FirstDayGuideSnapshot;
	timelineMaterializer: TimelineMaterializer;
	schedulingWorkers: SchedulingWorkerPool;
	requestEmbeddingWork?: (includeMedia?: boolean, concepts?: string[]) => EmbeddingWakeStatus | void;
	logs: LogService;
	health: HealthService;
	providerArtworkDownloads?: ProviderArtworkDownloads;
}

/** Register the complete documented HTTP and WebSocket route surface. */
export function registerHttpRoutes(
	app: FastifyInstance,
	dependencies: HttpRouteDependencies,
): void {
	registerAuthenticationRoutes(app, dependencies.config, dependencies.authentication);
	registerSystemRoutes(app, dependencies);
	registerBackupRoutes(app, dependencies);
	registerResourceUsageRoutes(app, dependencies);
	registerCreditTemplateRoutes(app, dependencies);
	registerSubtitlePreviewRoutes(app, dependencies);
	registerGuideTemplateRoutes(app, dependencies);
	registerGuideArtworkRoutes(app, dependencies);
	registerEncodingProfileRoutes(app, dependencies);
	registerFillerPresetRoutes(app, dependencies);
	registerGraphicsRoutes(app, dependencies);
	registerCustomGraphicsRoutes(app, dependencies.customGraphics);
	registerDataSourceRoutes(app, dependencies.weatherRegistry);
	registerIntroCreditMarkerRoutes(app, dependencies);
	registerMidRollPresetRoutes(app, dependencies);
	registerLibraryRoutes(app, dependencies);
	registerMediaServerRoutes(app, dependencies);

	registerCatalogRoutes(app, dependencies);
	registerAiRoutes(app, dependencies);
	registerChannelRoutes(app, dependencies);
	registerQuickChannelSetupRoutes(app, dependencies);
	registerFallbackFillerRoutes(app, dependencies);
	registerSchedulingRoutes(app, dependencies);
	registerExternalResolverRoutes(app, dependencies.repository.externalResolvers, dependencies.externalMedia);
	registerExternalMediaManagementRoutes(app, dependencies.externalMedia, dependencies.repository);
	registerGuideRoutes(app, dependencies);
	registerPlaybackRoutes(app, {
		repository: dependencies.repository,
		playback: dependencies.playback,
		publicUrl: dependencies.config.publicUrl,
	});
}
