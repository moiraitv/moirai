import { IntroCreditMarkerRepository } from './intro-credit-markers.js';
import { GraphicsRepository } from './graphics.js';
import { FillerPresetRepository } from './filler-presets.js';
import { MediaServerRepository } from './media-servers.js';
import { MidRollPresetRepository } from './mid-roll-presets.js';
import { readAiCatalog } from './ai-catalog.js';
import { setMediaIssueIgnored } from './ignored-media-issues.js';
import { listTailAssessments, setSilentEndingAcceptance } from './media-tail-assessments.js';
import { SemanticRepository } from './semantic.js';
import { appendProgramGroups } from './program-groups.js';
import { mediaAirings } from './media-airings.js';
import { mediaResourceUsage } from './media-resource-usage.js';
import { resourceUsage } from './resource-usage.js';
import { listProgramDependencies, readProgramCatalogIndex } from './program-catalog.js';
import type { ResourceUsageKind } from '@moirai/shared';
import { audioMetadata } from './audio-metadata.js';
import { WeatherSourceRepository } from './weather-sources.js';
import { CustomGraphicsRepository } from './custom-graphics.js';
import { ExternalResolverRepository } from './external-resolvers.js';
import { EncodingProfileRepository } from './encoding-profiles.js';
import { RtspProbeHintRepository } from './rtsp-probe-hints.js';
import { sql } from 'drizzle-orm';
import { CreditTemplateRepository } from './credit-templates.js';
import { GuideTemplateRepository } from './guide-templates.js';
import { guideBlockSlotsForIds, guideProgramsForIds } from './guide-listings.js';
import { readMaterializationDeadlines, readMaterializationInputRevision, type MaterializationCheckpoint } from './materialization-wake-state.js';
import type {
	Channel,
	ChannelCreate,
	ChannelSchedule,
	ChannelScheduleConfig,
	ChannelUpdate,
	ContentExclusions,
	LibraryContentPreview,
	MediaGroup,
	MediaBrowseResult,
	MediaCardPreview,
	MediaGenreFacet,
	MediaItemDetail,
	MediaSelectionItem,
	MediaSourcePickerResult,
	PlaybackSettings,
	PlaybackSettingsUpdate,
	ProgramCreate,
	ProgramUpdate,
	QuickChannelSetupCreate,
	CatalogProgramItemQuery,
	ScheduleTemplate,
	ScheduleTemplateCreate,
	ScheduleTemplateUpdate,
	SchedulingCatalog,
	SchedulingProgram,
	SelectionStateRecord,
	ChannelTimelineMaterializationStatus,
	DataConflictReport,
	ViewingPreferenceScores,
	ViewingPreferenceSummary,
} from '@moirai/shared';
import type { QuickChannelSetupResult } from '@moirai/shared/api-contracts';
import type { CursorCompatibleProgram } from '../scheduling/ai-cursor.js';
import type { MoiraiDatabase } from '../db/index.js';
import { MediaCatalogRepository } from './catalog.js';
import { AuthenticationRepository } from './authentication.js';
import { ChannelRepository } from './channels.js';
import { SchedulingRepository } from './scheduling.js';
import { SettingsRepository } from './settings.js';
import { ViewingPreferenceRepository } from './viewing-preferences.js';
import { LibraryRepository } from './libraries.js';
import { QuickChannelSetupRepository } from './quick-channel-setups.js';
import { listDataConflicts } from './conflicts.js';
import type {
	MediaBrowseQuery,
	MediaFileOwner,
	MediaGenreFacetSelection,
	MediaProbeCacheEntry,
	MediaSourcePickerQuery,
	ProgramItemAppendResult,
	ProgramItemSelection,
	TimelineCommit,
	TimelineMaterializationRecord,
	MaterializedSegmentRecord,
	OccupiedMediaInterval,
} from './contracts.js';

export type {
	CatalogConflictObservation,
	DiscoveredGroup,
	DiscoveredItem,
	MaterializedSegmentRecord,
	MediaBrowseQuery,
	MediaFileOwner,
	MediaProbeCacheEntry,
	MissingItemPresenceBatch,
	ReconciledPresenceCheck,
	MediaSourcePickerQuery,
	ScanHistoryRetention,
	ReconciledScan,
	TimelineCommit,
	TimelineMaterializationRecord,
	OccupiedMediaInterval,
} from './contracts.js';

/**
 * Serve as the application's single persistence facade for libraries, scans, catalog data, channels,
 * scheduling, and playback settings. It composes focused repository domains over one database while
 * centralizing catalog invalidation and cross-domain queries for service callers.
 */
export class Repository extends LibraryRepository {
	/** Invalidate cached eligibility only after scan reconciliation has committed successfully. */
	override async reconcileScan(...args: Parameters<LibraryRepository['reconcileScan']>) {
		const result = await super.reconcileScan(...args);
		this.invalidateSchedulingCatalog();
		return result;
	}

	/** Ignore or restore an unchanged media finding in the current accepted source. */
	setMediaIssueIgnored(libraryId: string, path: string, code: string, fingerprint: string, ignored: boolean) {
		return setMediaIssueIgnored(this.database, libraryId, path, code, fingerprint, ignored);
	}

	/** Load cached physical-file tail decisions once for an upcoming scan. */
	listTailAssessments(libraryId: string) {
		return listTailAssessments(this.database, libraryId);
	}

	/** Remember or restore a silent ending only when the latest finding still matches. */
	setSilentEndingAcceptance(libraryId: string, path: string, fingerprint: string, accepted: boolean) {
		return setSilentEndingAcceptance(this.database, libraryId, path, fingerprint, accepted);
	}

	/** Inspect committed showings without generating new schedule data. */
	mediaAirings(id: string, page: number, pageSize: number) {
		return mediaAirings(this.database, id, page, pageSize);
	}

	/** Inspect authored references or current media membership without loading the scheduling overview. */
	resourceUsage(kind: ResourceUsageKind, id: string, page: number, pageSize: number) {
		return kind === 'media'
			? mediaResourceUsage(this.database, this.scheduling, id, page, pageSize)
			: resourceUsage(this.database, kind, id, page, pageSize);
	}

	/** Read indexed audio streams for referenced physical files in bounded batches. */
	audioMetadata(ids: string[]): Promise<Map<string, unknown>> {
		return audioMetadata(this.database, ids);
	}

	/** Plex, Jellyfin, and Emby connections shared by remote libraries. */
	readonly mediaServers: MediaServerRepository;
	/** Reusable guided break behavior for channel, template, and slot assignments. */
	readonly graphics: GraphicsRepository;
	readonly fillerPresets: FillerPresetRepository;
	readonly midRollPresets: MidRollPresetRepository;
	/** Reusable source scripts and playback assignments. */
	readonly weatherSources: WeatherSourceRepository;
	readonly customGraphics: CustomGraphicsRepository;
	readonly externalResolvers: ExternalResolverRepository;
	/** Reusable audio/video profiles and linked channel settings. */
	readonly encodingProfiles: EncodingProfileRepository;
	/** Derived RTSP metadata read alongside the private source URL for playback. */
	readonly rtspProbeHints: RtspProbeHintRepository;
	/** Reusable credit templates and subtitle playback metadata. */
	readonly creditTemplates: CreditTemplateRepository;
	/** Reusable XMLTV templates and the default assignment. */
	readonly guideTemplates: GuideTemplateRepository;
	/** Embedding caches and immutable semantic seed decisions. */
	readonly semantic: SemanticRepository;
	/** Authentication persistence exposed to the cross-cutting authentication service. */
	readonly authentication: AuthenticationRepository;
	private readonly catalog: MediaCatalogRepository;
	readonly introCreditMarkers: IntroCreditMarkerRepository;
	private readonly channels: ChannelRepository;
	private readonly scheduling: SchedulingRepository;
	private readonly settings: SettingsRepository;
	private readonly quickChannelSetups: QuickChannelSetupRepository;
	private readonly viewingPreferences: ViewingPreferenceRepository;

	constructor(private readonly database: MoiraiDatabase, readOnlyPreferences = false) {
		super(database);
		this.mediaServers = new MediaServerRepository(database);
		this.semantic = new SemanticRepository(database);
		this.authentication = new AuthenticationRepository(database);
		this.graphics = new GraphicsRepository(database);
		this.fillerPresets = new FillerPresetRepository(database);
		this.midRollPresets = new MidRollPresetRepository(database);
		this.weatherSources = new WeatherSourceRepository(database);
		this.customGraphics = new CustomGraphicsRepository(database);
		this.externalResolvers = new ExternalResolverRepository(database);
		this.encodingProfiles = new EncodingProfileRepository(database);
		this.rtspProbeHints = new RtspProbeHintRepository(database);
		this.creditTemplates = new CreditTemplateRepository(database);
		this.guideTemplates = new GuideTemplateRepository(database);
		this.catalog = new MediaCatalogRepository(database);
		this.introCreditMarkers = new IntroCreditMarkerRepository(database);
		this.channels = new ChannelRepository(database);
		this.scheduling = new SchedulingRepository(database, readOnlyPreferences);
		this.settings = new SettingsRepository(database);
		this.quickChannelSetups = new QuickChannelSetupRepository(database);
		this.viewingPreferences = new ViewingPreferenceRepository(database);
	}

	/** Revision used to invalidate independent preview-worker catalog caches. */
	get schedulingCatalogRevision(): number {
		return this.scheduling.catalogRevision;
	}

	/** Run the smallest SQLite query used to verify database readiness. */
	checkDatabase(): void {
		this.database.run(sql`SELECT 1`);
	}

	/** Return source and resource-identity conflicts that require user review. */
	async listDataConflicts(): Promise<DataConflictReport> {
		return listDataConflicts(this.database);
	}

	/** Return artwork owners that still exist in the indexed library. */
	async existingArtworkOwnerIds(
		libraryId: string,
		kind: 'items' | 'groups',
		ownerIds: string[],
	): Promise<Set<string>> {
		return this.catalog.existingArtworkOwnerIds(libraryId, kind, ownerIds);
	}

	/** Delegate a catalog browse query to the focused catalog repository. */
	async browseMedia(libraryId: string, query: MediaBrowseQuery): Promise<MediaBrowseResult> {
		return this.catalog.browseMedia(libraryId, query);
	}

	/** Load titles, years, media kinds, and genres, capped for an AI selection prompt. */
	async listLibraryTitleYears(libraryId: string, limit: number) {
		return this.catalog.listLibraryTitleYears(libraryId, limit);
	}

	/** Load full-library identities for local discovery and retrieval, without paid-context truncation. */
	async aiCatalog(libraryId: string, excludedItemIds: string[] = [], exclusions?: ContentExclusions) {
		return readAiCatalog(this.database, libraryId, excludedItemIds, exclusions);
	}


	/** Resolve recursive filtered media identifiers for a selected-items program operation. */
	resolveProgramItemSelection(
		libraryId: string,
		query: CatalogProgramItemQuery,
		maxItemCount?: number,
	): ProgramItemSelection {
		return this.catalog.resolveProgramItemSelection(libraryId, query, maxItemCount);
	}

	/** Return bounded media choices for the program source picker. */
	async browseMediaSourceOptions(
		libraryId: string,
		query: MediaSourcePickerQuery,
	): Promise<MediaSourcePickerResult> {
		return this.catalog.browseMediaSourceOptions(libraryId, query);
	}

	/** List genre facets with optional counts for required and disallowed Match all actions. */
	async listMediaGenres(
		libraryId: string,
		selection: MediaGenreFacetSelection | null = null,
	): Promise<MediaGenreFacet[]> {
		return this.catalog.listMediaGenres(libraryId, selection);
	}

	/** Resolve historical item IDs without loading item details. */
	async listMediaItemAliases(libraryId: string, itemIds: string[]): Promise<Record<string, string>> {
		return this.catalog.listMediaItemAliases(libraryId, itemIds);
	}

	/** Resolve selected media in request order with canonical or authored response identifiers. */
	async listMediaItemsByIds(
		libraryId: string,
		itemIds: string[],
		identity: 'canonical' | 'requested' = 'canonical',
		exclusions?: ContentExclusions,
	): Promise<MediaSelectionItem[]> {
		return this.catalog.listMediaItemsByIds(libraryId, itemIds, identity, exclusions);
	}

	/** Return successful probe data used to avoid reopening unchanged media files. */
	async listMediaProbeCache(libraryId: string): Promise<MediaProbeCacheEntry[]> {
		return this.catalog.listMediaProbeCache(libraryId);
	}

	/** Return whether an enabled library still contains unprobed media. */
	async libraryNeedsMediaProbe(libraryId: string): Promise<boolean> {
		return this.catalog.libraryNeedsMediaProbe(libraryId);
	}

	/** Collect the stable identifiers for list media groups by. */
	async listMediaGroupsByIds(libraryId: string, groupIds: string[]): Promise<MediaGroup[]> {
		return this.catalog.listMediaGroupsByIds(libraryId, groupIds);
	}

	/** Return a media item's full catalog detail, if it still exists. */
	async getMediaItem(id: string): Promise<MediaItemDetail | null> {
		return this.catalog.getMediaItem(id);
	}

	/** Return bounded indexed metadata for a compact media-card preview. */
	async getMediaCardPreview(id: string): Promise<MediaCardPreview | null> {
		return this.catalog.getMediaCardPreview(id);
	}

	/** Return bounded recently indexed media grouped for every library overview row. */
	listLibraryContentPreviews(): LibraryContentPreview[] {
		return this.catalog.listLibraryContentPreviews();
	}

	/** Return the library source location that owns a media item. */
	async getMediaFileOwner(id: string): Promise<MediaFileOwner | null> {
		return this.catalog.getMediaFileOwner(id);
	}

	/** Return the source artwork location for a catalog item or group. */
	async getArtworkOwner(kind: 'items' | 'groups', id: string, role?: 'poster' | 'landscape' | 'fanart') {
		return this.catalog.getArtworkOwner(kind, id, role);
	}

	/** List channels in channel-number order. */
	async listChannels(): Promise<Channel[]> {
		return this.channels.listChannels();
	}

	/** Read authored marker policies for the scheduled channels together. */
	listChannelIntroCreditSkipping() {
		return this.channels.listChannelIntroCreditSkipping();
	}

	/** Return a channel by identifier. */
	async getChannel(id: string): Promise<Channel | null> {
		return this.channels.getChannel(id);
	}

	/** Return a channel by its canonicalized public number. */
	async getChannelByNumber(number: string): Promise<Channel | null> {
		return this.channels.getChannelByNumber(number);
	}

	/** Create a channel with its stable Moirai XMLTV identifier. */
	async createChannel(input: ChannelCreate, useDefaultProfile = false): Promise<Channel> {
		return this.channels.createChannel(input, useDefaultProfile);
	}

	/** Merge channel changes and refresh the derived Moirai XMLTV identifier. */
	async updateChannel(id: string, input: ChannelUpdate): Promise<Channel | null> {
		return this.channels.updateChannel(id, input);
	}

	/** Replace only the logo reference using a channel already fetched by the request. */
	async updateChannelLogo(channel: Channel, logo: string | null): Promise<Channel> {
		return this.channels.updateChannelLogo(channel, logo);
	}

	/** Remove a channel and report whether it existed. */
	async deleteChannel(id: string): Promise<boolean> {
		return this.channels.deleteChannel(id);
	}

	/** Build validated sample resources without persistence or scheduling invalidation. */
	previewQuickChannelSetup(
		input: QuickChannelSetupCreate,
		maxExplicitMediaItems: number,
	): QuickChannelSetupResult {
		return this.quickChannelSetups.preview(input, maxExplicitMediaItems);
	}

	/** Atomically create the core resources for one simple playable channel. */
	createQuickChannelSetup(
		input: QuickChannelSetupCreate,
		maxExplicitMediaItems: number,
	): QuickChannelSetupResult {
		const result = this.quickChannelSetups.create(input, maxExplicitMediaItems);
		this.scheduling.invalidateSchedulingCatalog();
		return result;
	}

	/** List reusable scheduling programs. */
	async listPrograms(): Promise<CursorCompatibleProgram[]> {
		return this.scheduling.listPrograms();
	}

	/** Read the global index without loading full Program definitions. */
	programCatalogIndex() {
		return readProgramCatalogIndex(this.database);
	}

	/** Fetch only the Program definitions reachable from the supplied status roots. */
	listProgramDependencies(ids: readonly string[]) {
		return listProgramDependencies(this.database, ids);
	}

	/** Read the Program identities needed by Guide projection. */
	guideProgramsForIds(ids: readonly string[]) {
		return guideProgramsForIds(this.database, ids);
	}

	/** Read custom text fields for the Programs used by a graphics preparation batch. */
	programMetadataForIds(ids: readonly string[]) {
		return this.scheduling.programMetadataForIds(ids);
	}

	/** Return one reusable scheduling program. */
	async getProgram(id: string, includeSourceUrl = false): Promise<CursorCompatibleProgram | null> {
		return this.scheduling.getProgram(id, includeSourceUrl);
	}

	/** Persist a reusable scheduling program. */
	async createProgram(input: ProgramCreate, sourceUrl?: string): Promise<SchedulingProgram> {
		return this.scheduling.createProgram(input, sourceUrl);
	}

	/** Read an external source address, optionally scoped to the worker's published format. */
	async externalMediaSource(id: string, type?: import('@moirai/shared').ExternalMediaSourceType): Promise<string | null> {
		return this.scheduling.externalMediaSource(id, type);
	}

	/** Read configured file addresses only for Programs in a playout publication. */
	async externalFileSources(ids: string[]): Promise<Map<string, string>> {
		return this.scheduling.externalFileSources(ids);
	}

	/** Replace a program configuration while preserving its identity. */
	async updateProgram(id: string, input: ProgramUpdate, sourceUrl?: string): Promise<SchedulingProgram | null> {
		return this.scheduling.updateProgram(id, input, sourceUrl);
	}

	/** Append canonical item identifiers to one compatible selected-items program atomically. */
	appendProgramItems(
		id: string,
		libraryId: string,
		itemIds: string[],
		confirmedAdditionToken?: string,
		maxItemCount?: number,
	): ProgramItemAppendResult {
		const result = this.scheduling.appendProgramItems(
			id,
			libraryId,
			itemIds,
			confirmedAdditionToken,
			maxItemCount,
		);
		if (result.status === 'updated' && result.changed) {
			this.scheduling.invalidateSchedulingCatalog();
		}

		return result;
	}

	/** Delete a program when no scheduling configuration references it. */
	async deleteProgram(id: string): Promise<boolean> {
		return this.scheduling.deleteProgram(id);
	}

	/** List authored daily schedule templates, optionally scoped to specific IDs. */
	async listScheduleTemplates(ids?: readonly string[]): Promise<ScheduleTemplate[]> {
		if (ids && !ids.length) {
			return [];
		}
		return this.scheduling.listScheduleTemplates(ids);
	}

	/** Read block presentation settings for the committed slots in a Guide window. */
	guideBlockSlotsForIds(ids: readonly string[]) {
		return guideBlockSlotsForIds(this.database, ids);
	}

	/** Return one authored daily schedule template. */
	async getScheduleTemplate(id: string): Promise<ScheduleTemplate | null> {
		return this.scheduling.getScheduleTemplate(id);
	}

	/** Persist a new daily schedule template. */
	async createScheduleTemplate(input: ScheduleTemplateCreate): Promise<ScheduleTemplate> {
		return this.scheduling.createScheduleTemplate(input);
	}

	/** Replace an existing daily schedule template. */
	async updateScheduleTemplate(
		id: string,
		input: ScheduleTemplateUpdate,
	): Promise<ScheduleTemplate | null> {
		return this.scheduling.updateScheduleTemplate(id, input);
	}

	/** Delete a template when no channel schedule references it. */
	async deleteScheduleTemplate(id: string): Promise<boolean> {
		return this.scheduling.deleteScheduleTemplate(id);
	}

	/** Return the layered schedule assigned to a channel. */
	async getChannelSchedule(channelId: string): Promise<ChannelSchedule | null> {
		return this.scheduling.getChannelSchedule(channelId);
	}

	/** List every configured channel schedule. */
	async listChannelSchedules(): Promise<ChannelSchedule[]> {
		return this.scheduling.listChannelSchedules();
	}

	/** Persist a channel's base and conditional template stack. */
	async setChannelSchedule(
		channelId: string,
		config: ChannelScheduleConfig,
	): Promise<ChannelSchedule | null> {
		return this.scheduling.setChannelSchedule(channelId, config);
	}

	/** Reset generated history and unseeded randomness while retaining the authored channel schedule. */
	resetChannelScheduleState(channelId: string): void {
		this.scheduling.resetChannelScheduleState(channelId);
	}

	/** Delete a channel's authored schedule and generated playback state. */
	async deleteChannelSchedule(channelId: string): Promise<boolean> {
		return this.scheduling.deleteChannelSchedule(channelId);
	}

	/** Make a template the base schedule for exactly the supplied channels. */
	async setTemplateAssignments(
		templateId: string,
		channelIds: string[],
	): Promise<ChannelSchedule[]> {
		return this.scheduling.setTemplateAssignments(templateId, channelIds);
	}

	/** Discard cached scheduling catalog scopes after index changes. */
	protected catalogChanged(): void {
		this.invalidateSchedulingCatalog();
	}

	/** Discard cached scheduling catalog scopes after index changes. */
	invalidateSchedulingCatalog(): void {
		this.scheduling.invalidateSchedulingCatalog();
	}

	/** Load the smallest catalog scope needed by the requested programs. */
	async getSchedulingCatalog(
		programs?: SchedulingProgram[],
		rootProgramIds?: Iterable<string>,
		presetIds: string[] = [],
	): Promise<SchedulingCatalog> {
		return this.scheduling.getSchedulingCatalog(programs, rootProgramIds, presetIds);
	}

	/** Resolve saved cursor IDs against media already loaded for generation. */
	async withSchedulingCursorAliases(catalog: SchedulingCatalog, state: Iterable<SelectionStateRecord>): Promise<SchedulingCatalog> {
		return this.scheduling.withSchedulingCursorAliases(catalog, state);
	}

	/** Load current artwork URLs for explicit media identifiers. */
	async getSchedulingCatalogForItems(itemIds: string[]): Promise<SchedulingCatalog> {
		return this.scheduling.getSchedulingCatalogForItems(itemIds);
	}

	/** Load persistent program cursors for one channel. */
	async getSelectionState(channelId: string): Promise<SelectionStateRecord[]> {
		return this.scheduling.getSelectionState(channelId);
	}

	/** Load persistent program cursors grouped by channel. */
	async getSelectionStatesByChannel(): Promise<Map<string, SelectionStateRecord[]>> {
		return this.scheduling.getSelectionStatesByChannel();
	}

	/** Return the committed timeline window for one channel. */
	async getTimelineMaterialization(
		channelId: string,
	): Promise<TimelineMaterializationRecord | null> {
		return this.scheduling.getTimelineMaterialization(channelId);
	}

	/** Return timeline health even when no successful timeline has been committed. */
	async getTimelineMaterializationStatus(
		channelId: string,
	): Promise<ChannelTimelineMaterializationStatus | null> {
		return this.scheduling.getTimelineMaterializationStatus(channelId);
	}

	/** List materialization health and pending state for all channels. */
	async listTimelineMaterializationStatuses(): Promise<ChannelTimelineMaterializationStatus[]> {
		return this.scheduling.listTimelineMaterializationStatuses();
	}

	/** Load complete materialization checkpoints once for a background generation pass. */
	async listMaterializationCheckpoints(): Promise<TimelineMaterializationRecord[]> {
		return this.scheduling.listMaterializationCheckpoints();
	}

	/** Retrieve only the persisted fields needed for the next materialization wakeup. */
	materializationDeadlines(): MaterializationCheckpoint[] {
		return readMaterializationDeadlines(this.database);
	}

	/** Read the durable version of scheduling inputs for missed-event recovery. */
	materializationInputRevision(): string {
		return readMaterializationInputRevision(this.database);
	}

	/** List committed timeline windows for all channels. */
	async listTimelineMaterializations(): Promise<TimelineMaterializationRecord[]> {
		return this.scheduling.listTimelineMaterializations();
	}

	/** Atomically extend a compatible program with library-owned group references. */
	appendProgramGroups(id: string, libraryId: string, groupIds: string[]) {
		const result = appendProgramGroups(this.database, id, libraryId, groupIds);
		if (result.status === 'updated' && result.addedGroupCount > 0) {
			this.invalidateSchedulingCatalog();
		}
		return result;
	}

	/** Read current playback metadata, optionally scoped to active channels, with legacy artist credits. */
	async listCurrentPlaybackSegments(at: string, channelIds?: string[]): Promise<MaterializedSegmentRecord[]> {
		return this.scheduling.listCurrentPlaybackSegments(at, channelIds);
	}

	/** Read exact-media occupancy without loading snapshot or cursor JSON. */
	async listOccupiedMediaIntervals(
		rangeStart: string,
		rangeEnd: string,
	): Promise<OccupiedMediaInterval[]> {
		return this.scheduling.listOccupiedMediaIntervals(rangeStart, rangeEnd);
	}

	/** Read committed timeline segments overlapping a time range. */
	async listMaterializedTimelineSegments(
		rangeStart: string,
		rangeEnd: string,
		channelId?: string,
		includeCursorState = true,
	): Promise<MaterializedSegmentRecord[]> {
		return this.scheduling.listMaterializedTimelineSegments(rangeStart, rangeEnd, channelId, includeCursorState);
	}

	/** Recover primary airing anchors by ID, scoped to their own channel. */
	listTimelinePrimaryAnchors(channelId: string, segmentIds: string[]) {
		return this.scheduling.listTimelinePrimaryAnchors(channelId, segmentIds);
	}

	/** Read committed media snapshots by segment ID without loading cursor or playback data. */
	timelineMediaSnapshots(segmentIds: string[]) {
		return this.scheduling.timelineMediaSnapshots(segmentIds);
	}

	/** Read a chronologically bounded committed range for combined guide responses. */
	async listMaterializedTimelineSegmentsForGuide(
		rangeStart: string,
		rangeEnd: string,
		limit: number,
		channelIds?: string[],
		includeSnapshots = false,
	): Promise<MaterializedSegmentRecord[]> {
		return this.scheduling.listMaterializedTimelineSegmentsForGuide(
			rangeStart,
			rangeEnd,
			limit,
			channelIds,
			includeSnapshots,
		);
	}

	/** Return one committed timeline segment scoped to its owning channel. */
	async getMaterializedTimelineSegment(
		channelId: string,
		segmentId: string,
	): Promise<MaterializedSegmentRecord | null> {
		return this.scheduling.getMaterializedTimelineSegment(channelId, segmentId);
	}

	/** Mark channels for regeneration after a coalescing deadline. */
	markTimelinePending(channelIds: string[], applyAfter: string, pendingSince: string): void {
		this.scheduling.markTimelinePending(channelIds, applyAfter, pendingSince);
	}

	/** Record a failed materialization without discarding its prior timeline. */
	markTimelineFailed(channelId: string, message: string, failedAt: string): void {
		this.scheduling.markTimelineFailed(channelId, message, failedAt);
	}

	/** Atomically commit a generated timeline tail and its final selection checkpoint. */
	commitMaterializedTimeline(input: TimelineCommit): void {
		this.scheduling.commitMaterializedTimeline(input);
	}

	/** Read pending channel rebuilds requested by external source type changes. */
	listExternalSourceCutovers() {
		return this.scheduling.listExternalSourceCutovers();
	}

	/** Return persisted playback settings or safe defaults. */
	async getPlaybackSettings(): Promise<PlaybackSettings> {
		return this.settings.getPlaybackSettings();
	}

	/** Return automatic backup settings without extra queries on ordinary requests. */
	async getBackupSettings(): Promise<import('@moirai/shared').BackupSettings> {
		return this.settings.getBackupSettings();
	}

	/** Save automatic backup settings through the repository writer. */
	async setBackupSettings(value: import('@moirai/shared').BackupSettings): Promise<import('@moirai/shared').BackupSettings> {
		return this.settings.setBackupSettings(value);
	}

	/** Persist validated playback settings. */
	async setPlaybackSettings(value: PlaybackSettingsUpdate): Promise<PlaybackSettings> {
		return this.settings.setPlaybackSettings(value);
	}

	/** Persist one qualified anonymous media encounter. */
	recordViewingPreference(
		mediaItemId: string,
		points: 1 | 2,
		encounterType: 'initial' | 'continued',
		occurredAt: string,
	): void {
		this.viewingPreferences.recordViewingPreference(
			mediaItemId,
			points,
			encounterType,
			occurredAt,
		);
	}

	/** Return the current decayed viewing-preference score snapshot. */
	viewingPreferenceScores(asOf: string): ViewingPreferenceScores {
		return this.viewingPreferences.viewingPreferenceScores(asOf);
	}

	/** List the strongest current learned preferences, optionally restricted to matching titles. */
	listViewingPreferences(asOf: string, limit: number, title = ''): ViewingPreferenceSummary[] {
		return this.viewingPreferences.listViewingPreferences(asOf, limit, title);
	}

	/** Remove all learned viewing preferences. */
	clearViewingPreferences(): void {
		this.viewingPreferences.clearViewingPreferences();
	}

	/** Prune expired or orphaned viewing-preference events. */
	pruneViewingPreferences(cutoff: string): void {
		this.viewingPreferences.pruneViewingPreferences(cutoff);
	}
}
