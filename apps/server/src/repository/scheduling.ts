import { instantMilliseconds } from '../db/instant.js';
import { FillerPresetRepository } from './filler-presets.js';
import { chapterInputExceedsLimit, normalizeMediaChapters } from '../media/chapters.js';
import { createHash } from 'node:crypto';
import { alias } from 'drizzle-orm/sqlite-core';
import { refinementTexts } from '../semantic/refinement.js';
import { SemanticPreferenceRepository } from './semantic-preferences.js';
import { SemanticRepository, StaleSemanticDecisionError } from './semantic.js';
import { and, asc, eq, gt, inArray, isNotNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type {
	ChannelTimelineMaterializationStatus,
	TimelineSegment,
	SchedulableMedia,
	SchedulingCatalog,
	SchedulingProgram,
	SelectionStateRecord,
} from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import {
	channelSchedules,
	externalSourceCutovers,
	libraries,
	mediaGroups,
	mediaItemGenres,
	mediaItems,
	materializedTimelineSegments,
	selectionStates,
	timelineMaterializations,
} from '../db/schema.js';
import { indexSchedulingCatalog, schedulingCatalogScope, reachableSchedulingPrograms } from '../scheduling/catalog.js';
import type {
	ExternalSourceCutover,
	MaterializedSegmentRecord,
	OccupiedMediaInterval,
	TimelineCommit,
	TimelineMaterializationRecord,
} from './contracts.js';
import { yieldToEventLoop } from '../time.js';
import {
	artworkUrl,
	cacheVersion,
	inheritedGroupArtworkUrl,
	decodedMetadata,
	metadataNumber,
	metadataPersonNames,
	metadataReleaseDate,
	metadataStrings,
} from './catalog.js';
import { SchedulingConfigurationRepository } from './scheduling-config.js';
import { resolveSchedulingMediaAliases, withSchedulingCursorAliases } from './scheduling-cursor-aliases.js';
import { catalogDisplayMetadata } from './catalog-records.js';
import { consumeExternalSourceCutover } from './external-program-source.js';

/** Bound multi-row timeline writes below SQLite statement parameter limits. */
const TIMELINE_COMMIT_BATCH_SIZE = 500;

/** Group row used to inherit poster, landscape, and fanart onto catalog items. */
type SchedulingGroupArtworkRow = {
	id: string;
	parentId: string | null;
	title: string;
	kind: string;
	artworkRelativePath: string | null;
	posterRelativePath: string | null;
	landscapeRelativePath: string | null;
	fanartRelativePath: string | null;
	metadata: Record<string, unknown> | string | null;
};

/** Internal marker for a failed channel that has never committed a timeline. */
const UNCOMMITTED_FAILURE_FINGERPRINT = 'uncommitted-failure';

/** Convert a timeline row into its public health representation. */
function publicMaterializationStatus(
	row: Pick<
		typeof timelineMaterializations.$inferSelect,
		| 'channelId'
		| 'status'
		| 'windowStart'
		| 'windowEnd'
		| 'committedAt'
		| 'pendingSince'
		| 'applyAfter'
		| 'lastError'
		| 'inputFingerprint'
	>,
): ChannelTimelineMaterializationStatus {
	const hasCommit = row.inputFingerprint !== UNCOMMITTED_FAILURE_FINGERPRINT;
	return {
		channelId: row.channelId,
		health: row.status,
		windowStart: hasCommit ? row.windowStart : null,
		windowEnd: hasCommit ? row.windowEnd : null,
		committedAt: hasCommit ? row.committedAt : null,
		pendingSince: row.pendingSince,
		applyAfter: row.applyAfter,
		lastError: row.lastError,
	};
}

/** Columns required to reconstruct a public timeline segment without snapshot JSON. */
const timelineSegmentColumns = {
	externalSourceType: materializedTimelineSegments.externalSourceType,
	id: materializedTimelineSegments.id,
	airing: materializedTimelineSegments.airing,
	role: materializedTimelineSegments.role,
	channelId: materializedTimelineSegments.channelId,
	scheduleLayerId: materializedTimelineSegments.scheduleLayerId,
	templateId: materializedTimelineSegments.templateId,
	slotId: materializedTimelineSegments.slotId,
	programId: materializedTimelineSegments.programId,
	programAncestry: materializedTimelineSegments.programAncestry,
	fillerPresetId: materializedTimelineSegments.fillerPresetId,
	mediaItemId: materializedTimelineSegments.mediaItemId,
	title: materializedTimelineSegments.title,
	playbackPath: materializedTimelineSegments.playbackPath,
	playbackParts: materializedTimelineSegments.playbackParts,
	startsAt: materializedTimelineSegments.startsAt,
	finishesAt: materializedTimelineSegments.finishesAt,
	sourceStartSeconds: materializedTimelineSegments.sourceStartSeconds,
	sourceFinishSeconds: materializedTimelineSegments.sourceFinishSeconds,
	truncated: materializedTimelineSegments.truncated,
};

/** Guide list rows omit playback payloads that the timeline does not render. */
const guideListSegmentColumns = {
	externalSourceType: materializedTimelineSegments.externalSourceType,
	id: materializedTimelineSegments.id,
	airing: materializedTimelineSegments.airing,
	role: materializedTimelineSegments.role,
	channelId: materializedTimelineSegments.channelId,
	scheduleLayerId: materializedTimelineSegments.scheduleLayerId,
	templateId: materializedTimelineSegments.templateId,
	slotId: materializedTimelineSegments.slotId,
	programId: materializedTimelineSegments.programId,
	mediaItemId: materializedTimelineSegments.mediaItemId,
	title: materializedTimelineSegments.title,
	startsAt: materializedTimelineSegments.startsAt,
	finishesAt: materializedTimelineSegments.finishesAt,
	truncated: materializedTimelineSegments.truncated,
};

/** Reconstruct a committed segment with optional media and cursor snapshots. */
function materializedSegmentRecord(
	row: Pick<
		typeof materializedTimelineSegments.$inferSelect,
		keyof typeof guideListSegmentColumns
	> & {
		programAncestry?: typeof materializedTimelineSegments.$inferSelect['programAncestry'];
		fillerPresetId?: string | null;
		playbackPath?: typeof materializedTimelineSegments.$inferSelect['playbackPath'];
		playbackParts?: typeof materializedTimelineSegments.$inferSelect['playbackParts'];
		sourceStartSeconds?: typeof materializedTimelineSegments.$inferSelect['sourceStartSeconds'];
		sourceFinishSeconds?: typeof materializedTimelineSegments.$inferSelect['sourceFinishSeconds'];
		mediaSnapshot?: typeof materializedTimelineSegments.$inferSelect['mediaSnapshot'];
		stateDelta?: typeof materializedTimelineSegments.$inferSelect['stateDelta'];
		continuation?: typeof materializedTimelineSegments.$inferSelect['continuation'];
	},
): MaterializedSegmentRecord {
	return {
		segment: {
			id: row.id,
			airing: row.airing,
			role: row.role,
			channelId: row.channelId,
			scheduleLayerId: row.scheduleLayerId,
			templateId: row.templateId,
			slotId: row.slotId,
			programId: row.programId,
			programAncestry: row.programAncestry,
			fillerPresetId: row.fillerPresetId ?? undefined,
			mediaItemId: row.mediaItemId,
			title: row.title,
			playbackPath: row.playbackPath ?? null,
			...(row.externalSourceType ? { externalSourceType: row.externalSourceType } : {}),
			playbackParts: row.playbackParts && row.playbackParts.length > 0
				? row.playbackParts
				: row.playbackPath
					? [{
						playbackPath: row.playbackPath,
						durationSeconds: row.sourceFinishSeconds ?? 0,
					}]
					: [],
			start: row.startsAt,
			finish: row.finishesAt,
			sourceStartSeconds: row.sourceStartSeconds ?? 0,
			sourceFinishSeconds: row.sourceFinishSeconds ?? null,
			truncated: row.truncated,
		},
		mediaSnapshot: (row.mediaSnapshot ?? null) as SchedulableMedia | null,
		stateDelta: row.stateDelta ?? [],
		continuation: row.continuation ?? null,
	};
}

/**
 * Own durable scheduling execution state alongside authored scheduling configuration. This repository
 * adds scoped catalog caching, playback cursors, materialization health, and atomic timeline commits
 * to the configuration operations inherited from its base.
 */
export class SchedulingRepository extends SchedulingConfigurationRepository {
	private schedulingCatalogRevision = 0;
	private readonly schedulingCatalogCache = new Map<
		string,
		{ revision: number; value: Promise<SchedulingCatalog> }
	>();

	private readonly semanticCatalogs = new Map<string, NonNullable<SchedulingCatalog['semantic']>>();
	private readonly semanticPreferences = new Map<string, NonNullable<NonNullable<SchedulingCatalog['semantic']>['preferences']>>();

	constructor(db: MoiraiDatabase, private readonly readOnlyPreferences = false) {
		super(db);
	}

	/** Revision shared with worker-owned preview catalogs after invalidation. */
	get catalogRevision(): number {
		return this.schedulingCatalogRevision;
	}

	/** Invalidate scoped scheduling catalogs after index or source-health changes. */
	invalidateSchedulingCatalog(): void {
		this.schedulingCatalogRevision += 1;
		this.schedulingCatalogCache.clear();
		this.semanticCatalogs.clear();
		this.semanticPreferences.clear();
	}

	/** Discard cached semantic decisions after resetting one channel's generated history. */
	override resetChannelScheduleState(channelId: string): void {
		super.resetChannelScheduleState(channelId);
		this.invalidateSchedulingCatalog();
	}

	/** Drop cached seed history after deleting a channel's schedule and generated state. */
	override async deleteChannelSchedule(channelId: string): Promise<boolean> {
		const deleted = await super.deleteChannelSchedule(channelId);
		this.invalidateSchedulingCatalog();
		return deleted;
	}

	/** Load group ancestors and, for group sources, their descendant trees. */
	private loadRelatedMediaGroups(groupIds: string[], includeDescendants = true): SchedulingGroupArtworkRow[] {
		if (groupIds.length === 0) {
			return [];
		}

		return this.db.$client.prepare(
			`WITH RECURSIVE
                selected(id) AS (SELECT value FROM json_each(?)),
                descendants(id) AS (
                  SELECT id FROM selected
                  UNION
                  SELECT media_groups.id FROM media_groups
                  JOIN descendants ON media_groups.parent_id = descendants.id
                  WHERE ?
                ),
                related(id) AS (
                  SELECT id FROM descendants
                  UNION
                  SELECT media_groups.parent_id FROM media_groups
                  JOIN related ON related.id = media_groups.id
                  WHERE media_groups.parent_id IS NOT NULL
                )
              SELECT DISTINCT media_groups.id, media_groups.parent_id AS parentId,
                media_groups.title, media_groups.kind,
                media_groups.artwork_relative_path AS artworkRelativePath,
                media_groups.poster_relative_path AS posterRelativePath,
                media_groups.landscape_relative_path AS landscapeRelativePath,
                media_groups.fanart_relative_path AS fanartRelativePath,
                media_groups.metadata AS metadata
              FROM media_groups JOIN related ON related.id = media_groups.id`,
		).all(JSON.stringify(groupIds), includeDescendants ? 1 : 0) as SchedulingGroupArtworkRow[];
	}

	/** Load catalog rows for explicit media identifiers, including current artwork URLs. */
	async getSchedulingCatalogForItems(itemIds: string[]): Promise<SchedulingCatalog> {
		const unique = [...new Set(itemIds)];
		if (unique.length === 0) {
			return {
				media: [],
				groupParents: {},
				libraryAvailability: {},
				groupTitles: {},
				libraryNames: {},
			};
		}

		return this.loadSchedulingCatalog({
			itemIds: unique,
			groupIds: [],
			sourceLibraryIds: [],
			libraryIds: [],
		});
	}

	/** Load and cache the catalog subset referenced by the supplied programs. */
	async getSchedulingCatalog(programs?: SchedulingProgram[], rootProgramIds?: Iterable<string>, presetIds: string[] = []): Promise<SchedulingCatalog> {
		const catalog = await this.getBaseSchedulingCatalog(programs, rootProgramIds);
		if (presetIds.length === 0) {
			return catalog;
		}
		const saved = new FillerPresetRepository(this.db).settings(presetIds);
		const midRollPresets = Object.fromEntries(Object.entries(saved).map(([id, preset]) => [id, preset.kind === 'mid-roll'
			? { kind: preset.kind, budget: preset.budget, predicate: preset.predicate, fallbackIntervalSeconds: preset.fallbackIntervalSeconds }
			: { kind: preset.kind, budget: preset.budget }]));
		return { ...catalog, fillerPresets: midRollPresets, midRollPresets: Object.fromEntries(Object.entries(midRollPresets).filter(([, preset]) => preset.kind === 'mid-roll')) as NonNullable<SchedulingCatalog['midRollPresets']>, ...(catalog.cacheKey ? { cacheKey: `${catalog.cacheKey}:mid-roll:${createHash('sha256').update(JSON.stringify(midRollPresets)).digest('hex')}` } : {}) };
	}

	/** Resolve missing sequential cursor IDs without expanding the cached media scope. */
	async withSchedulingCursorAliases(catalog: SchedulingCatalog, state: Iterable<SelectionStateRecord>): Promise<SchedulingCatalog> {
		return withSchedulingCursorAliases(this.db, catalog, state);
	}

	/** Reuse the catalog cache independently of preset behavior and editor metadata. */
	private async getBaseSchedulingCatalog(
		programs?: SchedulingProgram[],
		rootProgramIds?: Iterable<string>,
	): Promise<SchedulingCatalog> {
		const scopedPrograms = reachableSchedulingPrograms(programs ?? (await this.listPrograms()), rootProgramIds);
		const scope = schedulingCatalogScope(scopedPrograms);
		const similarities = scopedPrograms.filter((program) => program.config.type === 'similarity' || program.config.type === 'theme');
		let semantic: SchedulingCatalog['semantic'];
		let semanticKey = '';
		if (similarities.length) {
			const programIds = similarities.map((program) => program.id).sort();
			const sources = new Set(similarities.flatMap((program) => program.config.type === 'similarity' ? [program.config.sourceProgramId] : []));
			const libraryIds = [...new Set(scopedPrograms.flatMap((program) => sources.has(program.id)
				&& program.config.type === 'content' && (program.config.source.type === 'collection' || program.config.source.type === 'ai') ? [program.config.source.libraryId] : program.config.type === 'theme' ? [program.config.libraryId] : []))].sort();
			const texts = [...new Set(similarities.flatMap((program) => (program.config.type === 'similarity' || program.config.type === 'theme') ? refinementTexts(program.config) : []))].sort();
			semanticKey = JSON.stringify([programIds, libraryIds]);
			semantic = this.semanticCatalogs.get(semanticKey);
			if (!semantic) {
				semantic = new SemanticRepository(this.db).catalog({ programIds, libraryIds });
				this.semanticCatalogs.set(semanticKey, semantic);
				if (this.semanticCatalogs.size > 32) {
					this.semanticCatalogs.delete(this.semanticCatalogs.keys().next().value!);
				}
			}
			// Draft wording changes share decoded corpus vectors instead of retaining another copy.
			const preferenceKey = JSON.stringify(texts);
			let preferences = this.semanticPreferences.get(preferenceKey);
			if (!preferences) {
				preferences = new SemanticPreferenceRepository(this.db).catalog(texts, !this.readOnlyPreferences);
				this.semanticPreferences.set(preferenceKey, preferences);
				if (this.semanticPreferences.size > 32) {
					this.semanticPreferences.delete(this.semanticPreferences.keys().next().value!);
				}
			}
			semantic = { ...semantic, preferences };
			scope.itemIds = [...new Set([...scope.itemIds, ...semantic.seeds.flatMap((seed) => seed.itemIds)])].sort();
		}
		const key = JSON.stringify(scope);
		const cached = this.schedulingCatalogCache.get(key);
		if (cached?.revision === this.schedulingCatalogRevision) {
			const catalog = await cached.value;
			return semantic ? this.withSemanticCatalog(catalog, semantic, semanticKey) : catalog;
		}

		const revision = this.schedulingCatalogRevision;
		const value = this.loadSchedulingCatalog(scope).then((catalog) => ({
			...catalog,
			cacheKey: `${revision}:${key}`,
		}));
		this.schedulingCatalogCache.set(key, { revision: this.schedulingCatalogRevision, value });
		void value.catch(() => {
			if (this.schedulingCatalogCache.get(key)?.value === value) {
				this.schedulingCatalogCache.delete(key);
			}
		});
		while (this.schedulingCatalogCache.size > 32) {
			this.schedulingCatalogCache.delete(this.schedulingCatalogCache.keys().next().value!);
		}
		const catalog = await value;
		return semantic ? this.withSemanticCatalog(catalog, semantic, semanticKey) : catalog;
	}

	/** Preserve live eligibility and scope worker reuse to the same immutable seed catalog. */
	private withSemanticCatalog(catalog: SchedulingCatalog, semantic: NonNullable<SchedulingCatalog['semantic']>, semanticKey: string): SchedulingCatalog {
		const unavailableItems = Object.fromEntries(catalog.media.filter((media) =>
			media.availability !== 'available' || !['available', 'degraded'].includes(catalog.libraryAvailability[media.libraryId] ?? 'unknown'))
			.map((media) => [media.id, true as const]));
		const snapshot = { ...semantic, unavailableItems };
		const preferencesKey = createHash('sha256').update(JSON.stringify(semantic.preferences ?? {})).digest('hex');
		return { ...catalog, semantic: snapshot, cacheKey: `${catalog.cacheKey}:semantic:${this.schedulingCatalogRevision}:${semanticKey}:${preferencesKey}` };
	}

	/** Query only the libraries, groups, and media needed by the requested scheduling scope. */
	private async loadSchedulingCatalog(
		scope: ReturnType<typeof schedulingCatalogScope>,
	): Promise<SchedulingCatalog> {
		// Resolve referenced groups to the libraries that own their media.
		const referencedGroups
			= scope.groupIds.length > 0
				? await this.db
					.select({ id: mediaGroups.id, libraryId: mediaGroups.libraryId })
					.from(mediaGroups)
					.where(
						sql`${mediaGroups.id} IN (SELECT value FROM json_each(${JSON.stringify(scope.groupIds)}))`,
					)
				: [];
		const groupLibraryIds = new Set(referencedGroups.map((group) => group.libraryId));
		const fullMediaLibraryIds = new Set(scope.libraryIds);
		const scopedLibraryIds = new Set([
			...scope.sourceLibraryIds,
			...fullMediaLibraryIds,
			...groupLibraryIds,
		]);

		// Load selected group descendants and their ancestors for source matching and labels.
		const relatedGroupRows = this.loadRelatedMediaGroups(scope.groupIds);
		const relatedGroupIds = relatedGroupRows.map((group) => group.id);

		// Build one bounded media query across full libraries, explicit items, and group trees.
		const mediaConditions: SQL[] = [];
		if (fullMediaLibraryIds.size > 0) {
			mediaConditions.push(
				sql`${mediaItems.libraryId} IN (SELECT value FROM json_each(${JSON.stringify([...fullMediaLibraryIds])}))`,
			);
		}
		if (relatedGroupIds.length > 0) {
			mediaConditions.push(
				sql`${mediaItems.libraryId} IN (SELECT value FROM json_each(${JSON.stringify([...groupLibraryIds])}))
					AND ${mediaItems.groupId} IN (SELECT value FROM json_each(${JSON.stringify(relatedGroupIds)}))`,
			);
		}

		// Resolve authored references before fetching their canonical media.
		const aliasItemIds = [...new Set([...scope.itemIds, ...scope.aliasItemIds ?? []])];
		const aliases = aliasItemIds.length > 0 ? await resolveSchedulingMediaAliases(this.db, aliasItemIds) : [];
		const mediaAliases = Object.fromEntries(aliases.map(({ aliasId, itemId }) => [aliasId, itemId]));
		if (scope.itemIds.length > 0) {
			const scopedItemIds = scope.itemIds.map((id) => mediaAliases[id] ?? id);
			mediaConditions.push(sql`${mediaItems.id} IN (SELECT value FROM json_each(${JSON.stringify(scopedItemIds)}))`);
		}

		const episodeGroup = alias(mediaGroups, 'episode_group');
		const episodeParent = alias(mediaGroups, 'episode_parent');
		const items
			= mediaConditions.length > 0
				? await this.db
					.select({
						showId: sql<string | null>`CASE WHEN ${episodeGroup.kind} = 'show' THEN ${episodeGroup.id} WHEN ${episodeParent.kind} = 'show' THEN ${episodeParent.id} ELSE NULL END`,
						showSortTitle: sql<string | null>`CASE WHEN ${episodeGroup.kind} = 'show' THEN ${episodeGroup.sortTitle} WHEN ${episodeParent.kind} = 'show' THEN ${episodeParent.sortTitle} ELSE NULL END`,
						id: mediaItems.id,
						libraryId: mediaItems.libraryId,
						groupId: mediaItems.groupId,
						kind: mediaItems.kind,
						title: mediaItems.title,
						sortTitle: mediaItems.sortTitle,
						playbackPath: mediaItems.playbackPath,
						parts: mediaItems.parts,
						technicalMetadata: mediaItems.technicalMetadata,
						durationMilliseconds: mediaItems.durationMilliseconds,
						seasonNumber: mediaItems.seasonNumber,
						episodeNumber: mediaItems.episodeNumber,
						episodeEndNumber: mediaItems.episodeEndNumber,
						edition: mediaItems.edition,
						artists: mediaItems.artists,
						trackNumber: mediaItems.trackNumber,
						discNumber: mediaItems.discNumber,
						multipartStatus: mediaItems.multipartStatus,
						plot: mediaItems.plot,
						year: mediaItems.year,
						metadata: mediaItems.metadata,
						artworkRelativePath: mediaItems.artworkRelativePath,
						posterRelativePath: mediaItems.posterRelativePath,
						landscapeRelativePath: mediaItems.landscapeRelativePath,
						fanartRelativePath: mediaItems.fanartRelativePath,
						fingerprint: mediaItems.fingerprint,
						availability: mediaItems.availability,
						primaryGenreKey: mediaItems.primaryGenreKey,
						dateAddedAt: mediaItems.dateAddedAt,
					})
					.from(mediaItems)
					.leftJoin(episodeGroup, and(eq(episodeGroup.id, mediaItems.groupId), eq(episodeGroup.libraryId, mediaItems.libraryId)))
					.leftJoin(episodeParent, and(eq(episodeParent.id, episodeGroup.parentId), eq(episodeParent.libraryId, mediaItems.libraryId)))
					.where(or(...mediaConditions))
				: [];
		const itemIds = items.map((item) => item.id);
		for (const item of items) {
			scopedLibraryIds.add(item.libraryId);
		}

		// Explicit items may belong to a different tree from the selected group sources.
		const ancestorLibraries = new Set(scope.ancestorLibraryIds);
		const loadedGroupIds = new Set(relatedGroupIds);
		const inheritedGroupIds = new Set<string>();
		for (const item of items) {
			if (item.groupId && (relatedGroupRows.length === 0 || (ancestorLibraries.has(item.libraryId)
				&& !fullMediaLibraryIds.has(item.libraryId) && !loadedGroupIds.has(item.groupId)))) {
				inheritedGroupIds.add(item.groupId);
			}
		}
		const inheritedGroupRows = this.loadRelatedMediaGroups([...inheritedGroupIds], relatedGroupRows.length === 0);

		// Load hierarchy for full-library sources and merge it with explicitly related groups.
		const libraryGroups
			= fullMediaLibraryIds.size > 0
				? await this.db
					.select({
						id: mediaGroups.id,
						parentId: mediaGroups.parentId,
						title: mediaGroups.title,
						kind: mediaGroups.kind,
						artworkRelativePath: mediaGroups.artworkRelativePath,
						posterRelativePath: mediaGroups.posterRelativePath,
						landscapeRelativePath: mediaGroups.landscapeRelativePath,
						fanartRelativePath: mediaGroups.fanartRelativePath,
						metadata: mediaGroups.metadata,
					})
					.from(mediaGroups)
					.where(
						sql`${mediaGroups.libraryId} IN (SELECT value FROM json_each(${JSON.stringify([...fullMediaLibraryIds])}))`,
					)
				: [];
		const groups = [
			...new Map(
				[...libraryGroups, ...relatedGroupRows, ...inheritedGroupRows].map((group) => [group.id, group]),
			).values(),
		];
		const groupsById = new Map(groups.map((group) => [group.id, {
			...group,
			artworkVersion: cacheVersion(
				decodedMetadata(group.metadata ?? {}),
				group.artworkRelativePath ?? group.id,
			),
		}]));
		/** Collect music labels from the existing catalog hierarchy without extra reads. */
		const musicLabels = (groupId: string | null, kind: 'artist' | 'album'): string[] => {
			const labels: string[] = [];
			const group = groupId ? groupsById.get(groupId) : undefined;
			const parent = group?.parentId ? groupsById.get(group.parentId) : undefined;
			for (const entry of [group, parent]) {
				if (entry?.kind === kind) {
					labels.push(entry.title);
				}
			}
			return labels;
		};
		/** Build a stable hierarchy key for sequential catalog ordering. */
		const groupSortKey = (groupId: string | null): string => {
			const names: string[] = [];
			const visited = new Set<string>();
			let current = groupId;
			while (current && !visited.has(current)) {
				visited.add(current);
				const group = groupsById.get(current);
				if (!group) {
					break;
				}
				names.unshift(group.title);
				current = group.parentId;
			}
			return names.join('\u0000');
		};

		// Load normalized genres and source health only for media in this catalog scope.
		const genres
			= itemIds.length > 0
				? await this.db
					.select({
						itemId: mediaItemGenres.itemId,
						key: mediaItemGenres.genreKey,
						name: mediaItemGenres.genreName,
					})
					.from(mediaItemGenres)
					.where(
						sql`${mediaItemGenres.itemId} IN (SELECT value FROM json_each(${JSON.stringify(itemIds)}))`,
					)
					.orderBy(asc(mediaItemGenres.itemId), asc(mediaItemGenres.genreName))
				: [];
		const sourceLibraries
			= scopedLibraryIds.size > 0
				? await this.db
					.select({
						id: libraries.id,
						name: libraries.name,
						enabled: libraries.enabled,
						sourceAvailability: libraries.sourceAvailability,
					})
					.from(libraries)
					.where(
						sql`${libraries.id} IN (SELECT value FROM json_each(${JSON.stringify([...scopedLibraryIds])}))`,
					)
				: [];
		const genreMap = new Map<string, string[]>();
		const genreNameMap = new Map<string, string[]>();
		for (const genre of genres) {
			genreMap.set(genre.itemId, [...(genreMap.get(genre.itemId) ?? []), genre.key]);
			genreNameMap.set(genre.itemId, [...(genreNameMap.get(genre.itemId) ?? []), genre.name]);
		}

		// Convert database rows into the indexed catalog consumed by the scheduling engine.
		return indexSchedulingCatalog({
			media: items.map((item) => {
				const metadata = decodedMetadata(item.metadata);
				const technical = item.technicalMetadata ?? {};
				return {
					showId: item.showId,
					showSortTitle: item.showSortTitle,
					id: item.id,
					chapters: normalizeMediaChapters(technical.chapters, (item.durationMilliseconds ?? 0) / 1_000),
					chapterLimitExceeded: technical.chapterLimitExceeded === true || chapterInputExceedsLimit(technical.chapters),
					libraryId: item.libraryId,
					groupId: item.groupId,
					groupSortKey: groupSortKey(item.groupId),
					kind: item.kind,
					title: item.title,
					sortTitle: item.sortTitle,
					playbackPath: item.playbackPath,
					playbackParts: item.parts.length > 0
						? item.parts.flatMap((part) => part.durationSeconds === null
							? []
							: [{ playbackPath: part.playbackPath, durationSeconds: part.durationSeconds }])
						: item.durationMilliseconds === null
							? []
							: [{
								playbackPath: item.playbackPath,
								durationSeconds: item.durationMilliseconds / 1_000,
							}],
					// Older remote scans could store a partial total for an incomplete stack.
					durationSeconds: item.durationMilliseconds === null || item.multipartStatus === 'incomplete'
						? null
						: item.durationMilliseconds / 1_000,
					seasonNumber: item.seasonNumber,
					episodeNumber: item.episodeNumber,
					episodeEndNumber: item.episodeEndNumber,
					artists: item.artists,
					artistNames: [...item.artists, ...musicLabels(item.groupId, 'artist')],
					albumNames: [...(typeof metadata.album === 'string' ? [metadata.album] : []), ...musicLabels(item.groupId, 'album')],
					trackNumber: item.trackNumber,
					discNumber: item.discNumber,
					multipartStatus: item.multipartStatus,
					primaryGenreKey: item.primaryGenreKey,
					genres: genreMap.get(item.id) ?? [],
					genreNames: genreNameMap.get(item.id) ?? [],
					tags: metadataStrings(metadata, 'tags'),
					plot: item.plot,
					year: item.year,
					releaseDate: metadataReleaseDate(metadata),
					dateAddedAt: item.dateAddedAt,
					rating: metadataNumber(metadata, 'rating'),
					userRating: metadataNumber(metadata, 'userRating'),
					actors: metadataPersonNames(metadata, 'actors'),
					directors: metadataStrings(metadata, 'directors'),
					displayMetadata: catalogDisplayMetadata(metadata, item.kind, item.edition),
					artworkUrl: artworkUrl(
						'items',
						item.id,
						item.artworkRelativePath,
						cacheVersion(metadata, item.fingerprint),
					),
					posterUrl: artworkUrl('items', item.id, item.posterRelativePath ?? item.artworkRelativePath, cacheVersion(metadata, item.fingerprint), 'poster')
						?? inheritedGroupArtworkUrl(item.groupId, groupsById, 'poster'),
					landscapeUrl: artworkUrl('items', item.id, item.landscapeRelativePath, cacheVersion(metadata, item.fingerprint), 'landscape')
						?? inheritedGroupArtworkUrl(item.groupId, groupsById, 'landscape'),
					fanartUrl: artworkUrl('items', item.id, item.fanartRelativePath, cacheVersion(metadata, item.fingerprint), 'fanart')
						?? inheritedGroupArtworkUrl(item.groupId, groupsById, 'fanart'),
					availability: item.availability,
				};
			}),
			groupParents: Object.fromEntries(groups.map((group) => [group.id, group.parentId])),
			groupKinds: Object.fromEntries(groups.map((group) => [group.id, group.kind])),
			groupTitles: Object.fromEntries(groups.map((group) => [group.id, group.title])),
			libraryNames: Object.fromEntries(
				sourceLibraries.map((library) => [library.id, library.name]),
			),
			libraryAvailability: Object.fromEntries(
				sourceLibraries.map((library) => [
					library.id,
					library.enabled ? library.sourceAvailability : 'unavailable',
				]),
			),
			libraryEnabled: Object.fromEntries(
				sourceLibraries.map((library) => [library.id, library.enabled]),
			),
			mediaAliases,
		});
	}

	/** Load persistent program cursors for one channel. */
	async getSelectionState(channelId: string): Promise<SelectionStateRecord[]> {
		return this.db.$client
			.prepare(
				'SELECT consumer_key AS consumerKey, config_fingerprint AS configFingerprint, value, updated_at AS updatedAt FROM selection_states WHERE channel_id = ? ORDER BY consumer_key',
			)
			.all(channelId)
			.map((row) => {
				const typed = row as Omit<SelectionStateRecord, 'value'> & { value: string };
				return { ...typed, value: JSON.parse(typed.value) } as SelectionStateRecord;
			});
	}

	/** Load persistent program cursors grouped by channel. */
	async getSelectionStatesByChannel(): Promise<Map<string, SelectionStateRecord[]>> {
		const rows = this.db.$client
			.prepare(
				'SELECT channel_id AS channelId, consumer_key AS consumerKey, config_fingerprint AS configFingerprint, value, updated_at AS updatedAt FROM selection_states ORDER BY channel_id, consumer_key',
			)
			.all() as Array<Omit<SelectionStateRecord, 'value'> & { channelId: string; value: string }>;
		const grouped = new Map<string, SelectionStateRecord[]>();
		for (const row of rows) {
			const records = grouped.get(row.channelId) ?? [];
			records.push({
				consumerKey: row.consumerKey,
				configFingerprint: row.configFingerprint,
				value: JSON.parse(row.value) as SelectionStateRecord['value'],
				updatedAt: row.updatedAt,
			});
			grouped.set(row.channelId, records);
		}
		return grouped;
	}

	/** Return the committed timeline window for one channel. */
	async getTimelineMaterialization(
		channelId: string,
	): Promise<TimelineMaterializationRecord | null> {
		const [row] = await this.db
			.select()
			.from(timelineMaterializations)
			.where(and(
				eq(timelineMaterializations.channelId, channelId),
				ne(timelineMaterializations.inputFingerprint, UNCOMMITTED_FAILURE_FINGERPRINT),
			));
		if (!row) {
			return null;
		}

		return {
			channelId: row.channelId,
			revision: row.revision,
			health: row.status,
			windowStart: row.windowStart,
			windowEnd: row.windowEnd,
			continuationAt: row.continuationAt,
			inputFingerprint: row.inputFingerprint,
			baseState: row.baseState,
			issues: row.issues,
			guideOccurrences: row.guideOccurrences,
			committedAt: row.committedAt,
			pendingSince: row.pendingSince,
			applyAfter: row.applyAfter,
			lastError: row.lastError,
		};
	}

	/** Return timeline health even when the channel has no successful commit yet. */
	async getTimelineMaterializationStatus(
		channelId: string,
	): Promise<ChannelTimelineMaterializationStatus | null> {
		const [row] = await this.db
			.select()
			.from(timelineMaterializations)
			.where(eq(timelineMaterializations.channelId, channelId));
		return row ? publicMaterializationStatus(row) : null;
	}

	/** List materialization health and pending state for all channels. */
	async listTimelineMaterializationStatuses(): Promise<ChannelTimelineMaterializationStatus[]> {
		const rows = await this.db
			.select({
				channelId: channelSchedules.channelId,
				status: timelineMaterializations.status,
				windowStart: timelineMaterializations.windowStart,
				windowEnd: timelineMaterializations.windowEnd,
				committedAt: timelineMaterializations.committedAt,
				pendingSince: timelineMaterializations.pendingSince,
				applyAfter: timelineMaterializations.applyAfter,
				lastError: timelineMaterializations.lastError,
				inputFingerprint: timelineMaterializations.inputFingerprint,
			})
			.from(channelSchedules)
			.leftJoin(timelineMaterializations, eq(channelSchedules.channelId, timelineMaterializations.channelId));
		return rows.map(row => row.status === null
			? { channelId: row.channelId, health: 'generating' as const, windowStart: null, windowEnd: null, committedAt: null, pendingSince: null, applyAfter: null, lastError: null }
			: publicMaterializationStatus({ ...row, status: row.status, windowStart: row.windowStart!, windowEnd: row.windowEnd!, committedAt: row.committedAt!, inputFingerprint: row.inputFingerprint ?? '' }));
	}

	/** Load complete committed checkpoints together, including state needed by extending channels. */
	async listMaterializationCheckpoints(): Promise<TimelineMaterializationRecord[]> {
		const rows = await this.db.select().from(timelineMaterializations)
			.where(ne(timelineMaterializations.inputFingerprint, UNCOMMITTED_FAILURE_FINGERPRINT));
		return rows.map(row => ({ channelId: row.channelId, revision: row.revision, health: row.status,
			windowStart: row.windowStart, windowEnd: row.windowEnd, continuationAt: row.continuationAt,
			inputFingerprint: row.inputFingerprint, baseState: row.baseState, issues: row.issues,
			guideOccurrences: row.guideOccurrences, committedAt: row.committedAt,
			pendingSince: row.pendingSince, applyAfter: row.applyAfter, lastError: row.lastError }));
	}

	/** List committed timeline windows for all channels. */
	async listTimelineMaterializations(): Promise<TimelineMaterializationRecord[]> {
		return (await this.db
			.select({
				channelId: timelineMaterializations.channelId,
				status: timelineMaterializations.status,
				windowStart: timelineMaterializations.windowStart,
				windowEnd: timelineMaterializations.windowEnd,
				continuationAt: timelineMaterializations.continuationAt,
				inputFingerprint: timelineMaterializations.inputFingerprint,
				issues: timelineMaterializations.issues,
				guideOccurrences: timelineMaterializations.guideOccurrences,
				committedAt: timelineMaterializations.committedAt,
				pendingSince: timelineMaterializations.pendingSince,
				applyAfter: timelineMaterializations.applyAfter,
				lastError: timelineMaterializations.lastError,
			})
			.from(timelineMaterializations)
			.where(ne(timelineMaterializations.inputFingerprint, UNCOMMITTED_FAILURE_FINGERPRINT)))
			.map((row) => ({
				channelId: row.channelId,
				health: row.status,
				windowStart: row.windowStart,
				windowEnd: row.windowEnd,
				continuationAt: row.continuationAt,
				inputFingerprint: row.inputFingerprint,
				baseState: [],
				issues: row.issues,
				guideOccurrences: row.guideOccurrences,
				committedAt: row.committedAt,
				pendingSince: row.pendingSince,
				applyAfter: row.applyAfter,
				lastError: row.lastError,
			}));
	}

	/** Read current programming in one optionally channel-scoped query, filling legacy artist credits. */
	async listCurrentPlaybackSegments(at: string, channelIds?: string[]): Promise<MaterializedSegmentRecord[]> {
		if (channelIds?.length === 0) {
			return [];
		}

		const rows = await this.db
			.select({ segment: materializedTimelineSegments, artists: mediaItems.artists })
			.from(materializedTimelineSegments)
			.leftJoin(mediaItems, and(
				eq(materializedTimelineSegments.mediaItemId, mediaItems.id),
				eq(mediaItems.kind, 'music-video'),
			))
			.where(and(
				channelIds ? inArray(materializedTimelineSegments.channelId, channelIds) : undefined,
				lte(instantMilliseconds(materializedTimelineSegments.startsAt), Date.parse(at)),
				gt(instantMilliseconds(materializedTimelineSegments.finishesAt), Date.parse(at)),
			));
		return rows.map((row) => {
			const record = materializedSegmentRecord(row.segment);
			if (record.mediaSnapshot?.kind === 'music-video' && record.mediaSnapshot.artists === undefined) {
				record.mediaSnapshot = { ...record.mediaSnapshot, artists: row.artists ?? [] };
			}
			return record;
		});
	}

	/** Read exact-media occupancy without loading snapshot or cursor JSON. */
	async listOccupiedMediaIntervals(
		rangeStart: string,
		rangeEnd: string,
	): Promise<OccupiedMediaInterval[]> {
		const rows = await this.db
			.select({
				channelId: materializedTimelineSegments.channelId,
				mediaItemId: materializedTimelineSegments.mediaItemId,
				start: materializedTimelineSegments.startsAt,
				finish: materializedTimelineSegments.finishesAt,
			})
			.from(materializedTimelineSegments)
			.where(and(
				gt(instantMilliseconds(materializedTimelineSegments.finishesAt), Date.parse(rangeStart)),
				lt(instantMilliseconds(materializedTimelineSegments.startsAt), Date.parse(rangeEnd)),
				isNotNull(materializedTimelineSegments.mediaItemId),
			));
		return rows
			.filter((row): row is typeof row & { mediaItemId: string } => Boolean(row.mediaItemId))
			.map((row) => ({
				channelId: row.channelId,
				mediaItemId: row.mediaItemId,
				start: row.start,
				finish: row.finish,
			}));
	}

	/** Read a committed range in one query; rows retain cursor state after catalog deletion. */
	async listMaterializedTimelineSegments(
		rangeStart: string,
		rangeEnd: string,
		channelId?: string,
		includeCursorState = true,
	): Promise<MaterializedSegmentRecord[]> {
		const range = and(
			gt(instantMilliseconds(materializedTimelineSegments.finishesAt), Date.parse(rangeStart)),
			lt(instantMilliseconds(materializedTimelineSegments.startsAt), Date.parse(rangeEnd)),
			channelId ? eq(materializedTimelineSegments.channelId, channelId) : undefined,
		);
		const rows = await this.db
			.select({
				...timelineSegmentColumns,
				...(includeCursorState && {
					stateDelta: materializedTimelineSegments.stateDelta, continuation: materializedTimelineSegments.continuation,
				}),
			})
			.from(materializedTimelineSegments)
			.where(range)
			.orderBy(
				asc(materializedTimelineSegments.channelId),
				asc(instantMilliseconds(materializedTimelineSegments.startsAt)),
			);
		return rows.map(materializedSegmentRecord);
	}

	/** Recover primary airing anchors outside the current playout window. */
	async listTimelinePrimaryAnchors(channelId: string, segmentIds: string[]): Promise<TimelineSegment[]> {
		const rows = await this.db.select(guideListSegmentColumns).from(materializedTimelineSegments).where(and(
			eq(materializedTimelineSegments.channelId, channelId),
			eq(materializedTimelineSegments.role, 'primary'),
			sql`${materializedTimelineSegments.id} in (select value from json_each(${JSON.stringify(segmentIds)}))`,
		));
		return rows.map(row => materializedSegmentRecord(row).segment);
	}

	/** Read the committed metadata for only the segments that need guide labels or raw fields. */
	async timelineMediaSnapshots(segmentIds: string[]): Promise<Map<string, SchedulableMedia>> {
		const rows = await this.db.select({
			id: materializedTimelineSegments.id,
			media: materializedTimelineSegments.mediaSnapshot,
		}).from(materializedTimelineSegments).where(sql`${materializedTimelineSegments.id} in (
			select value from json_each(${JSON.stringify(segmentIds)})
		)`);
		return new Map(rows.flatMap(row => row.media ? [[row.id, row.media as SchedulableMedia]] : []));
	}

	/** Bound intersecting spans in one indexed query, retaining complete companion airings for guides. */
	async listMaterializedTimelineSegmentsForGuide(
		rangeStart: string,
		rangeEnd: string,
		limit: number,
		channelIds?: string[],
		includeSnapshots = false,
	): Promise<MaterializedSegmentRecord[]> {
		const columns = includeSnapshots
			? { ...guideListSegmentColumns, programAncestry: materializedTimelineSegments.programAncestry,
				mediaSnapshot: materializedTimelineSegments.mediaSnapshot }
			: guideListSegmentColumns;
		// Budget only intersecting spans, then recover their complete airings in the same query.
		const airingId = sql<string>`json_extract(${materializedTimelineSegments.airing}, '$.id')`;
		const window = this.db.$with('guide_window').as(this.db.select({
			id: materializedTimelineSegments.id,
			airingId: airingId.as('airing_id'),
		}).from(materializedTimelineSegments).where(and(
			gt(instantMilliseconds(materializedTimelineSegments.finishesAt), Date.parse(rangeStart)),
			lt(instantMilliseconds(materializedTimelineSegments.startsAt), Date.parse(rangeEnd)),
			channelIds?.length ? inArray(materializedTimelineSegments.channelId, channelIds) : undefined,
		)).orderBy(asc(instantMilliseconds(materializedTimelineSegments.startsAt)), asc(materializedTimelineSegments.channelId)).limit(limit));
		const matchedIds = this.db.select({ id: window.id }).from(window).union(this.db.select({
			id: materializedTimelineSegments.id,
		}).from(materializedTimelineSegments).where(and(
			inArray(airingId, this.db.select({ airingId: window.airingId }).from(window).where(isNotNull(window.airingId))),
			channelIds?.length ? inArray(materializedTimelineSegments.channelId, channelIds) : undefined,
		)));
		const rows = await this.db
			.with(window)
			.select(columns)
			.from(materializedTimelineSegments)
			.where(inArray(materializedTimelineSegments.id, matchedIds))
			.orderBy(
				asc(instantMilliseconds(materializedTimelineSegments.startsAt)),
				asc(materializedTimelineSegments.channelId),
			);
		await yieldToEventLoop();
		return rows.map(materializedSegmentRecord);
	}

	/** Return one committed segment scoped to its owning channel. */
	async getMaterializedTimelineSegment(
		channelId: string,
		segmentId: string,
	): Promise<MaterializedSegmentRecord | null> {
		const [row] = await this.db
			.select()
			.from(materializedTimelineSegments)
			.where(
				and(
					eq(materializedTimelineSegments.channelId, channelId),
					eq(materializedTimelineSegments.id, segmentId),
				),
			)
			.limit(1);
		return row ? materializedSegmentRecord(row) : null;
	}

	/** Mark already-materialized channels dirty without changing their committed rows. */
	markTimelinePending(channelIds: string[], applyAfter: string, pendingSince: string): void {
		if (channelIds.length === 0) {
			return;
		}

		this.db
			.update(timelineMaterializations)
			.set({
				status: 'pending',
				pendingSince,
				applyAfter,
				lastError: null,
				updatedAt: pendingSince,
			})
			.where(inArray(timelineMaterializations.channelId, channelIds))
			.run();
	}

	/** Record a failed generation while preserving the prior committed timeline. */
	markTimelineFailed(channelId: string, message: string, failedAt: string): void {
		this.db
			.insert(timelineMaterializations)
			.values({
				channelId,
				status: 'failed',
				windowStart: failedAt,
				windowEnd: failedAt,
				continuationAt: failedAt,
				inputFingerprint: UNCOMMITTED_FAILURE_FINGERPRINT,
				baseState: [],
				issues: [],
				committedAt: failedAt,
				pendingSince: null,
				applyAfter: null,
				lastError: message,
				createdAt: failedAt,
				updatedAt: failedAt,
			})
			.onConflictDoUpdate({
				target: timelineMaterializations.channelId,
				set: { status: 'failed', lastError: message, updatedAt: failedAt },
			})
			.run();
	}

	/** Read outstanding source type changes before taking a snapshot of authored schedules. */
	listExternalSourceCutovers(): ExternalSourceCutover[] {
		return this.db.select().from(externalSourceCutovers).all();
	}

	/** Commit generated rows and their exact tail cursor state as one SQLite transaction. */
	commitMaterializedTimeline(input: TimelineCommit): void {
		this.db.transaction((tx) => {
			if (input.expectedExternalSourceCutover !== undefined) {
				consumeExternalSourceCutover(tx, input.channelId, input.expectedExternalSourceCutover);
			}
			if (input.expectedCommittedAt !== undefined || input.expectedRevision !== undefined) {
				const current = tx.select({ committedAt: timelineMaterializations.committedAt, revision: timelineMaterializations.revision, fingerprint: timelineMaterializations.inputFingerprint })
					.from(timelineMaterializations).where(eq(timelineMaterializations.channelId, input.channelId)).get();
				if ((input.expectedRevision !== undefined && (current?.revision ?? 0) !== input.expectedRevision)
					|| (input.expectedCommittedAt !== undefined && (current?.fingerprint === UNCOMMITTED_FAILURE_FINGERPRINT ? null : current?.committedAt ?? null) !== input.expectedCommittedAt)) {
					throw new StaleSemanticDecisionError('Stale timeline proposal; retry scheduling');
				}
			}
			const states = [...input.baseState, ...input.finalState, ...input.segments.flatMap((segment) => segment.stateDelta)];
			if (states.some((state) => state.value.type === 'similarity')) {
				new SemanticRepository(this.db).commitSeeds(input.channelId, states);
			}

			// Remove the replaceable future and any history before the retained window.
			tx.delete(materializedTimelineSegments)
				.where(
					and(
						eq(materializedTimelineSegments.channelId, input.channelId),
						gt(instantMilliseconds(materializedTimelineSegments.finishesAt), Date.parse(input.replaceFrom)),
					),
				)
				.run();
			tx.delete(materializedTimelineSegments)
				.where(
					and(
						eq(materializedTimelineSegments.channelId, input.channelId),
						lte(instantMilliseconds(sql`coalesce(json_extract(${materializedTimelineSegments.airing}, '$.finish'), ${materializedTimelineSegments.finishesAt})`), Date.parse(input.windowStart)),
					),
				)
				.run();

			// Insert the newly generated concrete segments and their state deltas.
			for (let offset = 0; offset < input.segments.length; offset += TIMELINE_COMMIT_BATCH_SIZE) {
				tx.insert(materializedTimelineSegments)
					.values(
						input.segments.slice(offset, offset + TIMELINE_COMMIT_BATCH_SIZE).map(({ segment, mediaSnapshot, stateDelta, continuation }) => ({
							id: segment.id,
							channelId: segment.channelId,
							scheduleLayerId: segment.scheduleLayerId,
							templateId: segment.templateId,
							slotId: segment.slotId,
							programId: segment.programId,
							mediaItemId: segment.mediaItemId,
							role: segment.role,
							title: segment.title,
							playbackPath: segment.playbackPath,
							externalSourceType: segment.externalSourceType,
							playbackParts: segment.playbackParts,
							airing: segment.airing ?? null,
							programAncestry: segment.programAncestry ?? [],
							fillerPresetId: segment.fillerPresetId ?? null,
							startsAt: segment.start,
							finishesAt: segment.finish,
							sourceStartSeconds: segment.sourceStartSeconds,
							sourceFinishSeconds: segment.sourceFinishSeconds,
							truncated: segment.truncated,
							mediaSnapshot,
							stateDelta,
							continuation: continuation ?? null,
						})),
					)
					.onConflictDoNothing()
					.run();
			}

			// Replace the channel's persistent content cursors with the generated tail state.
			tx.delete(selectionStates).where(eq(selectionStates.channelId, input.channelId)).run();
			for (let offset = 0; offset < input.finalState.length; offset += TIMELINE_COMMIT_BATCH_SIZE) {
				tx.insert(selectionStates)
					.values(input.finalState.slice(offset, offset + TIMELINE_COMMIT_BATCH_SIZE).map((record) => ({ ...record, channelId: input.channelId })))
					.run();
			}

			// Publish the new window, continuation point, health, and configuration fingerprint.
			tx.insert(timelineMaterializations)
				.values({
					channelId: input.channelId,
					revision: 1,
					status: 'ready',
					windowStart: input.windowStart,
					windowEnd: input.windowEnd,
					continuationAt: input.continuationAt,
					inputFingerprint: input.inputFingerprint,
					baseState: input.baseState,
					issues: input.issues,
					guideOccurrences: input.guideOccurrences ?? [],
					committedAt: input.committedAt,
					pendingSince: null,
					applyAfter: null,
					lastError: null,
					createdAt: input.committedAt,
					updatedAt: input.committedAt,
				})
				.onConflictDoUpdate({
					target: timelineMaterializations.channelId,
					set: {
						revision: sql`${timelineMaterializations.revision} + 1`,
						status: 'ready',
						windowStart: input.windowStart,
						windowEnd: input.windowEnd,
						continuationAt: input.continuationAt,
						inputFingerprint: input.inputFingerprint,
						baseState: input.baseState,
						issues: input.issues,
						guideOccurrences: input.guideOccurrences ?? [],
						committedAt: input.committedAt,
						pendingSince: null,
						applyAfter: null,
						lastError: null,
						updatedAt: input.committedAt,
					},
				})
				.run();
		}, { behavior: 'immediate' });
		if (input.finalState.some((state) => state.value.type === 'similarity')) {
			this.invalidateSchedulingCatalog();
		}
	}
}
