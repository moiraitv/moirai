import { instantMilliseconds } from './instant.js';
import type { AnyFillerPresetCreate, FillerAssignment, FillerKind } from '@moirai/shared';
import type { MidRollConfig } from '@moirai/shared';
import { sql } from 'drizzle-orm';
import { blob, check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type {
	GuideOccurrence,
	ChannelCreate,
	EncodingProfileCreate,
	GuideTemplateSources,
	ChannelScheduleLayer,
	ChannelScheduleConfig,
	FillerConfig,
	Library,
	LibraryCreate,
	MediaServerPathReplacement,
	MediaServerProvider,
	MediaItem,
	PlaybackSettings,
	ProgramConfig,
	ScheduleBoundary,
	ScheduleSlot,
	ScanIssue,
	SchedulableMedia,
	SelectionStateRecord,
	SelectionStateValue,
	SourceCandidateSummary,
	SourceIdentity,
} from '@moirai/shared';
import { DEFAULT_FALLBACK_SCAN_INTERVAL_MINUTES } from '@moirai/shared';
import type { RecordedTimelineIssue } from '../scheduling/timeline-issues.js';
import type { TimelineContinuation } from '../scheduling/continuation.js';

/** Shared creation and update columns used by mutable application records. */
const timestamps = {
	createdAt: text('created_at')
		.notNull()
		.default(sql`CURRENT_TIMESTAMP`),
	updatedAt: text('updated_at')
		.notNull()
		.default(sql`CURRENT_TIMESTAMP`),
};

/**
 * Schema for `libraries`.
 *
 * Stores configured media sources together with their scan, watcher, availability, and
 * reconciliation state.
 */
export const libraries = sqliteTable('libraries', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	nameKey: text('name_key'),
	typeKey: text('type_key').notNull(),
	sourceType: text('source_type').notNull(),
	sourceConfig: text('source_config', { mode: 'json' })
		.$type<LibraryCreate['sourceConfig']>()
		.notNull(),
	scanIntervalMinutes: integer('scan_interval_minutes')
		.notNull()
		.default(DEFAULT_FALLBACK_SCAN_INTERVAL_MINUTES),
	watcherEnabled: integer('watcher_enabled', { mode: 'boolean' }).notNull().default(true),
	enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
	watcherStatus: text('watcher_status').notNull().default('stopped'),
	sourceAvailability: text('source_availability')
		.$type<Library['sourceAvailability']>()
		.notNull()
		.default('available'),
	sourceAvailabilityUpdatedAt: text('source_availability_updated_at'),
	acceptedSourceIdentity: text('accepted_source_identity', {
		mode: 'json',
	}).$type<SourceIdentity>(),
	pendingSourceDefinition: text('pending_source_definition', { mode: 'json' }).$type<{
		typeKey: string;
		sourceType: string;
		sourceConfig: LibraryCreate['sourceConfig'];
	}>(),
	candidateSourceIdentity: text('candidate_source_identity', {
		mode: 'json',
	}).$type<SourceIdentity>(),
	candidateManifest: text('candidate_manifest'),
	candidateSummary: text('candidate_summary', { mode: 'json' }).$type<SourceCandidateSummary>(),
	reconciliationStatus: text('reconciliation_status')
		.$type<Library['reconciliationStatus']>()
		.notNull()
		.default('idle'),
	reconciliationRevision: text('reconciliation_revision'),
	pendingRemovalCount: integer('pending_removal_count').notNull().default(0),
	itemCount: integer('item_count').notNull().default(0),
	lastScanStartedAt: text('last_scan_started_at'),
	lastScanCompletedAt: text('last_scan_completed_at'),
	lastChangeDetectedAt: text('last_change_detected_at'),
	lastIndexedChangeAt: text('last_indexed_change_at'),
	warningCount: integer('warning_count').notNull().default(0),
	...timestamps,
}, (table) => [uniqueIndex('libraries_name_key_unique').on(table.nameKey)]);

/**
 * Schema for `mediaServers`.
 *
 * Stores a Plex, Jellyfin, or Emby connection shared by one or more libraries. The access token
 * stays in this table and is never selected for API responses.
 */
export const mediaServers = sqliteTable('media_servers', {
	id: text('id').primaryKey(),
	provider: text('provider').$type<MediaServerProvider>().notNull(),
	name: text('name').notNull(),
	nameKey: text('name_key').notNull(),
	baseUrl: text('base_url').notNull(),
	serverKey: text('server_key').notNull(),
	serverName: text('server_name').notNull(),
	clientIdentifier: text('client_identifier').notNull(),
	accessToken: text('access_token').notNull(),
	allowInsecureTls: integer('allow_insecure_tls', { mode: 'boolean' }).notNull().default(false),
	playbackReportingEnabled: integer('playback_reporting_enabled', { mode: 'boolean' }).notNull().default(false),
	pathReplacements: text('path_replacements', { mode: 'json' })
		.$type<MediaServerPathReplacement[]>()
		.notNull()
		.default([]),
	...timestamps,
}, (table) => [
	uniqueIndex('media_servers_name_key_unique').on(table.nameKey),
	uniqueIndex('media_servers_provider_server_key_unique').on(table.provider, table.serverKey),
	check('media_servers_provider_check', sql`${table.provider} IN ('plex', 'jellyfin', 'emby')`),
]);

/**
 * Schema for `mediaGroups`.
 *
 * Stores the browsable hierarchy above playable files, such as shows and seasons.
 */
export const mediaGroups = sqliteTable(
	'media_groups',
	{
		id: text('id').primaryKey(),
		libraryId: text('library_id')
			.notNull()
			.references(() => libraries.id, { onDelete: 'cascade' }),
		parentId: text('parent_id'),
		stableKey: text('stable_key').notNull(),
		sourceKey: text('source_key'),
		kind: text('kind').notNull(),
		title: text('title').notNull(),
		sortTitle: text('sort_title').notNull(),
		year: integer('year'),
		plot: text('plot'),
		metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
		artworkRelativePath: text('artwork_relative_path'),
		posterRelativePath: text('poster_relative_path'),
		landscapeRelativePath: text('landscape_relative_path'),
		fanartRelativePath: text('fanart_relative_path'),
		...timestamps,
	},
	(table) => [
		uniqueIndex('media_groups_library_stable_key').on(table.libraryId, table.stableKey),
		uniqueIndex('media_groups_library_source_key').on(table.libraryId, table.sourceKey),
		index('media_groups_parent_idx').on(table.libraryId, table.parentId),
	],
);

/**
 * Schema for `catalogConflicts`.
 *
 * These are catalog identity conflicts observed during the latest healthy source scan.
 */
export const catalogConflicts = sqliteTable(
	'catalog_conflicts',
	{
		libraryId: text('library_id')
			.notNull()
			.references(() => libraries.id, { onDelete: 'cascade' }),
		conflictKey: text('conflict_key').notNull(),
		kind: text('kind').notNull(),
		provider: text('provider'),
		externalId: text('external_id'),
		paths: text('paths', { mode: 'json' }).$type<string[]>().notNull(),
		message: text('message').notNull(),
		observedAt: text('observed_at').notNull(),
	},
	(table) => [
		uniqueIndex('catalog_conflicts_library_key').on(table.libraryId, table.conflictKey),
		index('catalog_conflicts_library_idx').on(table.libraryId),
	],
);

/**
 * Schema for `mediaItems`.
 *
 * Stores indexed playable files, presentation metadata, measured playback properties, and
 * current source availability.
 */
export const mediaItems = sqliteTable(
	'media_items',
	{
		id: text('id').primaryKey(),
		libraryId: text('library_id')
			.notNull()
			.references(() => libraries.id, { onDelete: 'cascade' }),
		groupId: text('group_id').references(() => mediaGroups.id, { onDelete: 'set null' }),
		stableKey: text('stable_key').notNull(),
		kind: text('kind').notNull(),
		title: text('title').notNull(),
		sortTitle: text('sort_title').notNull(),
		relativePath: text('relative_path').notNull(),
		playbackPath: text('playback_path').notNull(),
		nfoRelativePath: text('nfo_relative_path'),
		plot: text('plot'),
		year: integer('year'),
		durationSeconds: integer('duration_seconds'),
		durationMilliseconds: integer('duration_milliseconds'),
		probeFingerprint: text('probe_fingerprint'),
		probeStatus: text('probe_status').$type<'pending' | 'complete' | 'failed'>().notNull().default('pending'),
		probeUpdatedAt: text('probe_updated_at'),
		probeErrorCode: text('probe_error_code'),
		technicalMetadata: text('technical_metadata', { mode: 'json' })
			.$type<Record<string, unknown>>()
			.notNull()
			.default({}),
		seasonNumber: integer('season_number'),
		episodeNumber: integer('episode_number'),
		episodeEndNumber: integer('episode_end_number'),
		edition: text('edition'),
		externalIds: text('external_ids', { mode: 'json' })
			.$type<MediaItem['externalIds']>()
			.notNull()
			.default([]),
		trackNumber: integer('track_number'),
		discNumber: integer('disc_number'),
		artists: text('artists', { mode: 'json' }).$type<string[]>().notNull().default([]),
		multipartStatus: text('multipart_status')
			.$type<MediaItem['multipartStatus']>()
			.notNull()
			.default('none'),
		parts: text('parts', { mode: 'json' }).$type<MediaItem['parts']>().notNull().default([]),
		subtitleTracks: text('subtitle_tracks', { mode: 'json' })
			.$type<MediaItem['subtitleTracks']>()
			.notNull()
			.default([]),
		metadataStatus: text('metadata_status').notNull(),
		availability: text('availability')
			.$type<MediaItem['availability']>()
			.notNull()
			.default('available'),
		lastObservedAt: text('last_observed_at'),
		primaryGenreKey: text('primary_genre_key'),
		metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
		artworkRelativePath: text('artwork_relative_path'),
		posterRelativePath: text('poster_relative_path'),
		landscapeRelativePath: text('landscape_relative_path'),
		fanartRelativePath: text('fanart_relative_path'),
		fingerprint: text('fingerprint').notNull(),
		fileModifiedAt: text('file_modified_at'),
		dateAddedAt: text('date_added_at').notNull(),
		titleBucket: text('title_bucket').notNull().default('#'),
		...timestamps,
	},
	(table) => [
		uniqueIndex('media_items_library_relative_path').on(table.libraryId, table.relativePath),
		index('media_items_library_primary_genre_idx').on(table.libraryId, table.primaryGenreKey),
		index('media_items_library_group_idx').on(table.libraryId, table.groupId),
		index('media_items_library_title_idx').on(table.libraryId, table.sortTitle),
		index('media_items_library_added_idx').on(table.libraryId, table.dateAddedAt),
		index('media_items_library_bucket_idx').on(table.libraryId, table.titleBucket),
	],
);

/** Qualified anonymous media encounters used to derive decaying scheduling preferences. */
export const viewingPreferenceEvents = sqliteTable(
	'viewing_preference_events',
	{
		id: text('id').primaryKey(),
		mediaItemId: text('media_item_id').references(() => mediaItems.id, { onDelete: 'set null' }),
		showGroupId: text('show_group_id').references(() => mediaGroups.id, { onDelete: 'set null' }),
		points: integer('points').notNull(),
		encounterType: text('encounter_type').$type<'initial' | 'continued'>().notNull(),
		occurredAt: text('occurred_at').notNull(),
	},
	(table) => [
		check('viewing_preference_events_points', sql`${table.points} IN (1, 2)`),
		index('viewing_preference_events_time_idx').on(table.occurredAt),
		index('viewing_preference_events_item_idx').on(table.mediaItemId),
		index('viewing_preference_events_show_idx').on(table.showGroupId),
	],
);

/** Compatibility aliases from absorbed multipart component IDs to their logical item. */
export const mediaItemAliases = sqliteTable(
	'media_item_aliases',
	{
		aliasId: text('alias_id').primaryKey(),
		libraryId: text('library_id')
			.notNull()
			.references(() => libraries.id, { onDelete: 'cascade' }),
		itemId: text('item_id')
			.notNull()
			.references(() => mediaItems.id, { onDelete: 'cascade' }),
		createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [index('media_item_aliases_item_idx').on(table.itemId)],
);

/**
 * Schema for `mediaItemGenres`.
 *
 * Stores normalized genre associations used to browse, search, filter, and schedule media.
 */
export const mediaItemGenres = sqliteTable(
	'media_item_genres',
	{
		itemId: text('item_id')
			.notNull()
			.references(() => mediaItems.id, { onDelete: 'cascade' }),
		libraryId: text('library_id')
			.notNull()
			.references(() => libraries.id, { onDelete: 'cascade' }),
		genreKey: text('genre_key').notNull(),
		genreName: text('genre_name').notNull(),
	},
	(table) => [
		uniqueIndex('media_item_genres_item_key').on(table.itemId, table.genreKey),
		index('media_item_genres_library_key_idx').on(table.libraryId, table.genreKey, table.itemId),
	],
);

/**
 * Schema for `mediaItemPeople`.
 *
 * Stores searchable actor and director associations extracted from media metadata.
 */
export const mediaItemPeople = sqliteTable(
	'media_item_people',
	{
		itemId: text('item_id')
			.notNull()
			.references(() => mediaItems.id, { onDelete: 'cascade' }),
		libraryId: text('library_id')
			.notNull()
			.references(() => libraries.id, { onDelete: 'cascade' }),
		personType: text('person_type').$type<'actor' | 'director'>().notNull(),
		name: text('name').notNull(),
		normalizedName: text('normalized_name').notNull(),
		role: text('role'),
		sortOrder: integer('sort_order'),
	},
	(table) => [
		uniqueIndex('media_item_people_item_type_name').on(
			table.itemId,
			table.personType,
			table.normalizedName,
		),
		index('media_item_people_library_type_name_idx').on(
			table.libraryId,
			table.personType,
			table.normalizedName,
			table.itemId,
		),
	],
);

/**
 * Schema for `scanRuns`.
 *
 * Stores scan history, including each run's trigger, outcome, item counts, and issues.
 */
export const scanRuns = sqliteTable(
	'scan_runs',
	{
		id: text('id').primaryKey(),
		libraryId: text('library_id')
			.notNull()
			.references(() => libraries.id, { onDelete: 'cascade' }),
		scanTrigger: text('scan_trigger').notNull(),
		status: text('status').notNull(),
		startedAt: text('started_at').notNull(),
		completedAt: text('completed_at'),
		discoveredCount: integer('discovered_count').notNull().default(0),
		changedCount: integer('changed_count').notNull().default(0),
		removedCount: integer('removed_count').notNull().default(0),
		issues: text('issues', { mode: 'json' }).$type<ScanIssue[]>().notNull(),
	},
	(table) => [index('scan_runs_library_started_idx').on(table.libraryId, table.startedAt)],
);

/**
 * Schema for `mediaRemovalTombstones`.
 *
 * These are effectively "trashed" records of media items, which reside here before full deletion
 * once removal is confirmed.
 */
export const mediaRemovalTombstones = sqliteTable(
	'media_removal_tombstones',
	{
		itemId: text('item_id')
			.primaryKey()
			.references(() => mediaItems.id, { onDelete: 'cascade' }),
		libraryId: text('library_id')
			.notNull()
			.references(() => libraries.id, { onDelete: 'cascade' }),
		sourceIdentityHash: text('source_identity_hash').notNull(),
		firstMissingAt: text('first_missing_at').notNull(),
		lastMissingAt: text('last_missing_at').notNull(),
		lastCountedAt: text('last_counted_at'),
		consecutiveObservations: integer('consecutive_observations').notNull().default(0),
		lastScanId: text('last_scan_id').references(() => scanRuns.id, { onDelete: 'set null' }),
	},
	(table) => [index('media_removal_tombstones_library_idx').on(table.libraryId, table.itemId)],
);

/**
 * Schema for `channels`.
 *
 * Stores IPTV channel identity, presentation, normalization, logo, and output configuration.
 */
export const channels = sqliteTable(
	'channels',
	{
		id: text('id').primaryKey(),
		number: text('number').notNull().unique(),
		numberKey: text('number_key'),
		name: text('name').notNull(),
		effectiveTvgId: text('effective_tvg_id'),
		config: text('config', { mode: 'json' }).$type<ChannelCreate>().notNull(),
		...timestamps,
	},
	(table) => [
		index('channels_effective_tvg_id_idx').on(table.effectiveTvgId),
		uniqueIndex('channels_number_key_unique').on(table.numberKey),
	],
);

/**
 * Schema for `schedulingPrograms`.
 *
 * Stores reusable content rules and the strategies used to select from them.
 */
export const schedulingPrograms = sqliteTable('scheduling_programs', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	nameKey: text('name_key'),
	config: text('config', { mode: 'json' }).$type<ProgramConfig>().notNull(),
	externalMediaUrl: text('external_media_url'),
	...timestamps,
}, (table) => [uniqueIndex('scheduling_programs_name_key_unique').on(table.nameKey)]);

/** A confirmed provider outage survives restarts until recovery or a change of source. */
export const externalProviderOutages = sqliteTable('external_provider_outages', {
	programId: text('program_id').primaryKey().notNull().references(() => schedulingPrograms.id, { onDelete: 'cascade' }),
	since: integer('since').notNull(),
});

/** Derived RTSP metadata, scoped to a saved Program and excluded from backups. */
export const rtspProbeHints = sqliteTable('rtsp_probe_hints', {
	programId: text('program_id').primaryKey().notNull().references(() => schedulingPrograms.id, { onDelete: 'cascade' }),
	fingerprint: text('fingerprint').notNull(),
	expiresAt: integer('expires_at').notNull(),
	hint: text('hint', { mode: 'json' }).notNull(),
});

/**
 * Schema for `scheduleTemplates`.
 *
 * Stores reusable schedule periods and their default filler configuration.
 */
export const scheduleTemplates = sqliteTable('schedule_templates', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	nameKey: text('name_key'),
	period: text('period').$type<'day'>().notNull().default('day'),
	schedulingUpdatedAt: text('scheduling_updated_at'),
	defaultFiller: text('default_filler', { mode: 'json' }).$type<FillerConfig | null>(),
	defaultMidRoll: text('default_mid_roll', { mode: 'json' }).$type<MidRollConfig | null>(),
	defaultPreRoll: text('default_pre_roll', { mode: 'json' }).$type<FillerAssignment | null>(),
	defaultPostRoll: text('default_post_roll', { mode: 'json' }).$type<FillerAssignment | null>(),
	fillerTransitions: text('filler_transitions', { mode: 'json' }).$type<import('@moirai/shared').SegmentTransitions>(),
	graphicsAssignment: text('graphics_assignment', { mode: 'json' }).$type<import('@moirai/shared').GraphicsAssignment>(),
	introCreditSkipping: text('intro_credit_skipping', { mode: 'json' }).$type<import('@moirai/shared').IntroCreditSkipping>(),
	...timestamps,
}, (table) => [uniqueIndex('schedule_templates_name_key_unique').on(table.nameKey)]);

/**
 * Schema for `scheduleSlots`.
 *
 * Stores the ordered time allocations, program assignments, and fill behavior authored within
 * each template.
 */
export const scheduleSlots = sqliteTable(
	'schedule_slots',
	{
		id: text('id').primaryKey(),
		templateId: text('template_id')
			.notNull()
			.references(() => scheduleTemplates.id, { onDelete: 'cascade' }),
		position: integer('position').notNull(),
		startSeconds: integer('start_seconds').notNull(),
		programId: text('program_id').references(() => schedulingPrograms.id, { onDelete: 'restrict' }),
		stateScope: text('state_scope').$type<ScheduleSlot['stateScope']>().notNull(),
		introCreditSkipping: text('intro_credit_skipping', { mode: 'json' }).$type<import('@moirai/shared').IntroCreditSkipping>(),
		skipIntro: integer('skip_intro', { mode: 'boolean' }).notNull().default(false),
		skipCredits: integer('skip_credits', { mode: 'boolean' }).notNull().default(false),
		startEligibility: text('start_eligibility', { mode: 'json' })
			.$type<ScheduleSlot['startEligibility']>()
			.notNull(),
		guide: text('guide', { mode: 'json' }).$type<ScheduleSlot['guide']>().notNull().default({ mode: 'items' }),
		filler: text('filler', { mode: 'json' }).$type<ScheduleSlot['filler']>().notNull(),
		fillerTransitions: text('filler_transitions', { mode: 'json' }).$type<import('@moirai/shared').SegmentTransitions>(),
		midRoll: text('mid_roll', { mode: 'json' }).$type<ScheduleSlot['midRoll']>().notNull().default({ mode: 'inherit' }),
		preRoll: text('pre_roll', { mode: 'json' }).$type<ScheduleSlot['preRoll']>().notNull().default({ mode: 'inherit' }),
		postRoll: text('post_roll', { mode: 'json' }).$type<ScheduleSlot['postRoll']>().notNull().default({ mode: 'inherit' }),
		graphicsAssignment: text('graphics_assignment', { mode: 'json' }).$type<import('@moirai/shared').GraphicsAssignment>(),
	},
	(table) => [
		uniqueIndex('schedule_slots_template_position').on(table.templateId, table.position),
		uniqueIndex('schedule_slots_template_start').on(table.templateId, table.startSeconds),
	],
);

/**
 * Schema for `scheduleBoundaries`.
 *
 * Stores transitions between adjacent slots and the policies used to resolve them against
 * actual media durations.
 */
export const scheduleBoundaries = sqliteTable(
	'schedule_boundaries',
	{
		id: text('id').primaryKey(),
		templateId: text('template_id')
			.notNull()
			.references(() => scheduleTemplates.id, { onDelete: 'cascade' }),
		position: integer('position').notNull(),
		leftSlotId: text('left_slot_id')
			.notNull()
			.references(() => scheduleSlots.id, { onDelete: 'cascade' }),
		rightSlotId: text('right_slot_id')
			.notNull()
			.references(() => scheduleSlots.id, { onDelete: 'cascade' }),
		targetSeconds: integer('target_seconds').notNull(),
		policy: text('policy').$type<ScheduleBoundary['policy']>().notNull(),
		maxDriftSeconds: integer('max_drift_seconds'),
		fallback: text('fallback').$type<ScheduleBoundary['fallback']>().notNull(),
		earlyStartMaxDriftSeconds: integer('early_start_max_drift_seconds').notNull().default(0),
	},
	(table) => [
		uniqueIndex('schedule_boundaries_template_position').on(table.templateId, table.position),
		uniqueIndex('schedule_boundaries_template_target').on(table.templateId, table.targetSeconds),
	],
);

/**
 * Schema for `channelSchedules`.
 *
 * Stores each channel's base template or program and channel-level scheduling configuration.
 */
export const channelSchedules = sqliteTable('channel_schedules', {
	channelId: text('channel_id')
		.primaryKey()
		.references(() => channels.id, { onDelete: 'cascade' }),
	defaultTemplateId: text('default_template_id')
		.references(() => scheduleTemplates.id, { onDelete: 'restrict' }),
	defaultProgramId: text('default_program_id')
		.references(() => schedulingPrograms.id, { onDelete: 'restrict' }),
	config: text('config', { mode: 'json' }).$type<ChannelScheduleConfig>().notNull(),
	...timestamps,
});

/** Retain one outstanding source format change per channel until its new timeline commits. */
export const externalSourceCutovers = sqliteTable('external_source_cutovers', {
	channelId: text('channel_id').primaryKey().notNull().references(() => channelSchedules.channelId, { onDelete: 'cascade' }),
	revision: text('revision').notNull(),
	requestedAt: text('requested_at').notNull(),
});

/**
 * Schema for `channelScheduleLayers`.
 *
 * These are optional template or program layers above a channel's base assignment that may apply depending
 * on how the predicate matches (e.g., always show during the 5:00-7:00 pm hours).
 */
export const channelScheduleLayers = sqliteTable(
	'channel_schedule_layers',
	{
		id: text('id').primaryKey(),
		channelId: text('channel_id')
			.notNull()
			.references(() => channelSchedules.channelId, { onDelete: 'cascade' }),
		position: integer('position').notNull(),
		templateId: text('template_id')
			.references(() => scheduleTemplates.id, { onDelete: 'restrict' }),
		programId: text('program_id')
			.references(() => schedulingPrograms.id, { onDelete: 'restrict' }),
		predicate: text('predicate', { mode: 'json' })
			.$type<ChannelScheduleLayer['predicate']>()
			.notNull(),
		entryBoundary: text('entry_boundary', { mode: 'json' })
			.$type<ChannelScheduleLayer['entryBoundary']>()
			.notNull(),
		exitBoundary: text('exit_boundary', { mode: 'json' })
			.$type<ChannelScheduleLayer['exitBoundary']>()
			.notNull(),
	},
	(table) => [
		uniqueIndex('channel_schedule_layers_channel_position').on(table.channelId, table.position),
	],
);

/**
 * Schema for `selectionStates`.
 *
 * This stores the persistent playback cursors used by the scheduling engine.
 */
export const selectionStates = sqliteTable(
	'selection_states',
	{
		consumerKey: text('consumer_key').primaryKey(),
		channelId: text('channel_id')
			.notNull()
			.references(() => channels.id, { onDelete: 'cascade' }),
		configFingerprint: text('config_fingerprint').notNull(),
		value: text('value', { mode: 'json' }).$type<SelectionStateValue>().notNull(),
		updatedAt: text('updated_at')
			.notNull()
			.default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [index('selection_states_channel_idx').on(table.channelId)],
);

/**
 * Schema for `timelineMaterializations`.
 *
 * Stores each channel's currently generated timeline, generation checkpoint, health, and the input
 * fingerprint used to decide when regeneration is needed.
 */
export const timelineMaterializations = sqliteTable('timeline_materializations', {
	revision: integer('revision').notNull().default(0),
	channelId: text('channel_id')
		.primaryKey()
		.references(() => channels.id, { onDelete: 'cascade' }),
	status: text('status').$type<'ready' | 'pending' | 'generating' | 'failed'>().notNull(),
	windowStart: text('window_start').notNull(),
	windowEnd: text('window_end').notNull(),
	continuationAt: text('continuation_at').notNull(),
	inputFingerprint: text('input_fingerprint').notNull(),
	guideOccurrences: text('guide_occurrences', { mode: 'json' }).$type<GuideOccurrence[]>().notNull().default([]),
	baseState: text('base_state', { mode: 'json' }).$type<SelectionStateRecord[]>().notNull(),
	issues: text('issues', { mode: 'json' }).$type<RecordedTimelineIssue[]>().notNull(),
	committedAt: text('committed_at').notNull(),
	pendingSince: text('pending_since'),
	applyAfter: text('apply_after'),
	lastError: text('last_error'),
	...timestamps,
});

/**
 * Schema for `materializedTimelineSegments`.
 *
 * Stores concrete, timestamped primary, filler, and dead-air entries used by the guide and playout
 * output, along with the media and cursor snapshots needed for stable regeneration.
 */
export const materializedTimelineSegments = sqliteTable(
	'materialized_timeline_segments',
	{
		id: text('id').primaryKey(),
		channelId: text('channel_id')
			.notNull()
			.references(() => channels.id, { onDelete: 'cascade' }),
		scheduleLayerId: text('schedule_layer_id'),
		templateId: text('template_id').notNull(),
		slotId: text('slot_id').notNull(),
		programId: text('program_id'),
		programAncestry: text('program_ancestry', { mode: 'json' }).$type<string[]>().notNull().default([]),
		externalSourceType: text('external_source_type').$type<import('@moirai/shared').ExternalMediaSourceType>(),
		fillerPresetId: text('filler_preset_id'),
		transitionEdges: text('transition_edges', { mode: 'json' }).$type<import('@moirai/shared').SegmentTransitionEdges>(),
		mediaItemId: text('media_item_id'),
		role: text('role').$type<'primary' | 'filler' | 'dead-air'>().notNull(),
		title: text('title').notNull(),
		playbackPath: text('playback_path'),
		playbackParts: text('playback_parts', { mode: 'json' })
			.$type<Array<{ playbackPath: string; durationSeconds: number }>>()
			.notNull()
			.default([]),
		startsAt: text('starts_at').notNull(),
		finishesAt: text('finishes_at').notNull(),
		sourceStartSeconds: integer('source_start_seconds').notNull(),
		sourceFinishSeconds: integer('source_finish_seconds'),
		truncated: integer('truncated', { mode: 'boolean' }).notNull(),
		airing: text('airing', { mode: 'json' }).$type<import('@moirai/shared').TimelineAiring | null>(),
		mediaSnapshot: text('media_snapshot', { mode: 'json' }).$type<
      (SchedulableMedia & { seriesTitle?: string | null }) | null
		>(),
		stateDelta: text('state_delta', { mode: 'json' }).$type<SelectionStateRecord[]>().notNull(),
		continuation: text('continuation', { mode: 'json' }).$type<TimelineContinuation | null>(),
	},
	(table) => [
		index('materialized_segments_channel_start_idx').on(table.channelId, instantMilliseconds(table.startsAt)),
		index('materialized_segments_channel_finish_idx').on(table.channelId, instantMilliseconds(table.finishesAt)),
		index('materialized_segments_start_idx').on(instantMilliseconds(table.startsAt), table.channelId),
		index('materialized_segments_airing_id_idx').on(sql`json_extract(${table.airing}, '$.id')`),
		index('materialized_segments_channel_airing_id_idx').on(table.channelId, sql`json_extract(${table.airing}, '$.id')`),
		index('materialized_segments_channel_airing_finish_idx').on(table.channelId, instantMilliseconds(sql`coalesce(json_extract(${table.airing}, '$.finish'), ${table.finishesAt})`)),
	],
);

/**
 * Schema for `settings`.
 *
 * Stores application-wide playback and automatic backup policies by key.
 */
export const settings = sqliteTable('settings', {
	key: text('key').primaryKey(),
	value: text('value', { mode: 'json' }).$type<PlaybackSettings | import('@moirai/shared').BackupSettings>().notNull(),
	updatedAt: text('updated_at')
		.notNull()
		.default(sql`CURRENT_TIMESTAMP`),
});

/**
 * Stores the durable marker that closes unauthenticated first-run registration after either a local
 * or provider identity successfully initializes the installation.
 */
export const authenticationInitialization = sqliteTable(
	'authentication_initialization',
	{
		id: integer('id').primaryKey(),
		method: text('method').$type<'local' | 'logto'>().notNull(),
		initializedAt: text('initialized_at').notNull(),
	},
	(table) => [
		check('authentication_initialization_singleton', sql`${table.id} = 1`),
		check(
			'authentication_initialization_method',
			sql`${table.method} IN ('local', 'logto')`,
		),
	],
);

/** Full-access administrator identities established locally or by an external provider. */
export const authenticationIdentities = sqliteTable(
	'authentication_identities',
	{
		id: text('id').primaryKey(),
		provider: text('provider').$type<'local' | 'logto'>().notNull(),
		providerIssuer: text('provider_issuer'),
		providerSubject: text('provider_subject'),
		displayName: text('display_name').notNull(),
		username: text('username'),
		usernameKey: text('username_key'),
		passwordHash: text('password_hash'),
		...timestamps,
	},
	(table) => [
		uniqueIndex('authentication_identity_provider_subject').on(
			table.provider,
			table.providerIssuer,
			table.providerSubject,
		),
		uniqueIndex('authentication_identity_username_key').on(table.usernameKey),
		uniqueIndex('authentication_single_local_identity')
			.on(table.provider)
			.where(sql`${table.provider} = 'local'`),
		check(
			'authentication_identity_provider',
			sql`${table.provider} IN ('local', 'logto')`,
		),
	],
);

/** Revocable browser sessions stored by token hash rather than by bearer token. */
export const authenticationSessions = sqliteTable(
	'authentication_sessions',
	{
		tokenHash: text('token_hash').primaryKey(),
		identityId: text('identity_id')
			.notNull()
			.references(() => authenticationIdentities.id, { onDelete: 'cascade' }),
		csrfToken: text('csrf_token').notNull(),
		providerSessionId: text('provider_session_id'),
		providerLogoutHint: text('provider_logout_hint'),
		providerConfigurationHash: text('provider_configuration_hash'),
		createdAt: text('created_at').notNull(),
		lastSeenAt: text('last_seen_at').notNull(),
		expiresAt: text('expires_at').notNull(),
	},
	(table) => [
		index('authentication_sessions_identity_idx').on(table.identityId),
		index('authentication_sessions_provider_sid_idx').on(table.providerSessionId),
		index('authentication_sessions_expiry_idx').on(table.expiresAt),
	],
);

/** Short-lived, single-use state retained while a browser completes an OIDC redirect. */
export const authenticationOidcTransactions = sqliteTable(
	'authentication_oidc_transactions',
	{
		stateHash: text('state_hash').primaryKey(),
		bindingHash: text('binding_hash').notNull(),
		codeVerifier: text('code_verifier').notNull(),
		nonce: text('nonce').notNull(),
		returnTo: text('return_to').notNull(),
		logoutGeneration: integer('logout_generation').notNull().default(0),
		expiresAt: text('expires_at').notNull(),
	},
	(table) => [index('authentication_oidc_expiry_idx').on(table.expiresAt)],
);

/** Monotonic boundary used to reject OIDC callbacks crossed by a provider logout event. */
export const authenticationOidcLogoutGeneration = sqliteTable(
	'authentication_oidc_logout_generation',
	{
		id: integer('id').primaryKey(),
		generation: integer('generation').notNull(),
	},
);

/** Hashed, expiring provider logout identifiers retained to make delivery idempotent. */
export const authenticationOidcLogoutTokens = sqliteTable(
	'authentication_oidc_logout_tokens',
	{
		tokenHash: text('token_hash').primaryKey(),
		expiresAt: text('expires_at').notNull(),
	},
	(table) => [index('authentication_oidc_logout_expiry_idx').on(table.expiresAt)],
);

/** Hashed operator-issued codes that can create or recover the singleton local account. */
export const authenticationRecoveryTokens = sqliteTable(
	'authentication_recovery_tokens',
	{
		tokenHash: text('token_hash').primaryKey(),
		createdAt: text('created_at').notNull(),
		expiresAt: text('expires_at').notNull(),
	},
	(table) => [index('authentication_recovery_expiry_idx').on(table.expiresAt)],
);

/** Reusable administrator-authored Liquid templates for music-video credits. */
export const creditTemplates = sqliteTable('credit_templates', {
	description: text('description').notNull().default(''),
	isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	nameKey: text('name_key').notNull(),
	source: text('source').notNull(),
	...timestamps,
}, (table) => [uniqueIndex('credit_templates_name_key_unique').on(table.nameKey)]);

/** Administrator-authored source resolvers and their allowed destinations. */
export const externalResolvers = sqliteTable('external_resolvers', {
	id: text('id').primaryKey(),
	nameKey: text('name_key').notNull().unique(),
	config: text('config', { mode: 'json' }).$type<import('@moirai/shared').ExternalResolverCreate>().notNull(),
}, (table) => [check('external_resolvers_valid_config', sql`json_valid(${table.config})`)]);

/** Named weather definitions with separately redacted private credentials. */
export const weatherSources = sqliteTable('weather_sources', {
	id: text('id').primaryKey(), nameKey: text('name_key').notNull().unique(),
	config: text('config', { mode: 'json' }).$type<import('@moirai/shared').WeatherSourceConfig>().notNull(),
	credentials: text('credentials', { mode: 'json' }).$type<import('@moirai/shared').WeatherSourceCredentials>(),
});

/** Reusable audio and video settings assigned to Channels. */
export const encodingProfiles = sqliteTable('encoding_profiles', {
	id: text('id').primaryKey(),
	isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
	isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
	name: text('name').notNull(),
	nameKey: text('name_key').notNull(),
	config: text('config', { mode: 'json' }).$type<EncodingProfileCreate>().notNull(),
	...timestamps,
}, (table) => [uniqueIndex('encoding_profiles_name_key_unique').on(table.nameKey), uniqueIndex('encoding_profiles_one_default').on(table.isDefault).where(sql`${table.isDefault} = 1`)]);

/** Reusable Liquid templates for XMLTV channel and programme fragments. */
export const guideTemplates = sqliteTable('guide_templates', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	nameKey: text('name_key').notNull(),
	description: text('description').notNull().default(''),
	sources: text('sources', { mode: 'json' }).$type<GuideTemplateSources>().notNull(),
	isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
	isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
	...timestamps,
}, (table) => [
	uniqueIndex('guide_templates_name_key_unique').on(table.nameKey),
	uniqueIndex('guide_templates_one_default').on(table.isDefault).where(sql`${table.isDefault} = 1`),
]);

/** Physical-file tail assessments and explicit acceptance survive scan-history pruning. */
export const mediaTailAssessments = sqliteTable('media_tail_assessments', {
	libraryId: text('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
	relativePath: text('relative_path').notNull(),
	fingerprint: text('fingerprint').notNull(),
	result: text('result', { enum: ['black', 'mostly-black', 'not-black', 'uncertain', 'within-duration-tolerance'] }).notNull(),
	accepted: integer('accepted', { mode: 'boolean' }).notNull().default(false),
}, table => [uniqueIndex('media_tail_assessments_file').on(table.libraryId, table.relativePath)]);

/** Explicit media-issue decisions survive rescans and history pruning until their inputs change. */
export const ignoredMediaIssues = sqliteTable('ignored_media_issues', {
	libraryId: text('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
	relativePath: text('relative_path').notNull(),
	code: text('code').notNull(),
	fingerprint: text('fingerprint').notNull(),
}, table => [uniqueIndex('ignored_media_issues_key').on(table.libraryId, table.relativePath, table.code)]);

/** Reusable guided break behavior with protected built-in examples. */
export const fillerPresets = sqliteTable('filler_presets', {
	id: text('id').primaryKey(), name: text('name').notNull(), nameKey: text('name_key').notNull(),
	kind: text('kind').$type<FillerKind>().notNull(),
	config: text('config', { mode: 'json' }).$type<AnyFillerPresetCreate>().notNull(),
	isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
	...timestamps,
}, table => [uniqueIndex('filler_presets_kind_name_key_unique').on(table.kind, table.nameKey)]);

/** Compatibility schema name for existing Mid-Roll integrations. */
export const midRollPresets = fillerPresets;

/** User-authored graphics presets with stable case-insensitive names. */
export const graphicsPresets = sqliteTable('graphics_presets', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	nameKey: text('name_key').notNull().unique(),
	yaml: text('yaml').notNull(),
});

/** Named script definitions and their origin-bound write-only request headers. */
export const customGraphicsLayers = sqliteTable('custom_graphics_layers', {
	id: text('id').primaryKey(),
	nameKey: text('name_key').notNull().unique(),
	config: text('config', { mode: 'json' }).$type<import('@moirai/shared').CustomGraphicsConfig>().notNull(),
	credentials: text('credentials', { mode: 'json' }).$type<Record<string, string>>(),
});

/** Local preview cache, separate from durable definitions and portable backups. */
export const customGraphicsThumbnails = sqliteTable('custom_graphics_thumbnails', {
	layerId: text('layer_id').primaryKey().notNull().references(() => customGraphicsLayers.id, { onDelete: 'cascade' }),
	revision: text('revision').notNull(),
	png: blob('png', { mode: 'buffer' }),
});

/** Managed graphics files addressable by stable IDs. */
export const graphicsAssets = sqliteTable('graphics_assets', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	kind: text('kind').$type<import('@moirai/shared').GraphicsAsset['kind']>().notNull(),
	format: text('format').$type<import('@moirai/shared').GraphicsAsset['format']>().notNull(),
});
