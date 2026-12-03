import { INTRO_CREDIT_MARKER_SETTINGS_KEY, type IntroCreditMarkerSettings, type IntroCreditMarkerSettingsUpdate, type IntroCreditMarkerSource, type MediaIntroCreditMarkers } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import type { MarkerKind, MarkerRange, ScheduleMarkers } from '../scheduling/marker-spans.js';
import { markerEligible } from '../scheduling/marker-spans.js';
import { currentTimestamp } from '../time.js';

/** Include source and identity changes in cache validity without reading media files during generation. */
const MEDIA_VERSION = `json_array(i.fingerprint, i.probe_fingerprint, i.playback_path, i.duration_milliseconds,
	i.external_ids, i.season_number, i.episode_number, i.episode_end_number,
	CASE WHEN g.kind = 'show' THEN json_extract(g.metadata, '$.externalIds')
		WHEN p.kind = 'show' THEN json_extract(p.metadata, '$.externalIds') END)`;

/** Resolve show identifiers from a media item's direct group or season parent. */
const MEDIA_GROUPS = `LEFT JOIN media_groups g ON g.id = i.group_id
	LEFT JOIN media_groups p ON p.id = g.parent_id`;

/** Older local audio cuts could use multiple copies of the same episode as evidence. */
const AUDIO_INTRO_SOURCES: readonly MarkerSource[] = ['local', 'local-audio'];

/** Version the evidence used to produce cached intro and credit cuts. */
const MARKER_REVISIONS = { intro: ':distinct-episode-peers-1', credits: ':credit-scene-chapters-1' };

/** Recheck results that may have missed later chapters or usable mapped audio peers. */
const INDEXED_EVIDENCE_REVISION = ':indexed-marker-evidence-1';

/** Use the same current-file, expiry, and enabled-provider checks in every cache read. */
const CURRENT_MARKER = `c.media_version = (${MEDIA_VERSION} || CASE
		WHEN c.kind = 'credits' AND c.source <> 'missing' THEN '${MARKER_REVISIONS.credits}'
		WHEN c.kind = 'intro' AND c.source IN (${AUDIO_INTRO_SOURCES.map(source => `'${source}'`).join(', ')}) THEN '${MARKER_REVISIONS.intro}'
		ELSE '' END || CASE
		WHEN (i.multipart_status = 'complete' AND (c.kind = 'credits' OR c.source IN ('local-chapter', 'missing')))
			OR (c.kind = 'intro' AND c.source = 'missing' AND json_extract(i.technical_metadata, '$.mappedFileFingerprint') IS NOT NULL)
		THEN '${INDEXED_EVIDENCE_REVISION}' ELSE '' END)
	AND (c.retry_at IS NULL OR c.retry_at > ?)
	AND (c.source <> 'theintrodb.org' OR coalesce((SELECT value FROM settings WHERE key = ?), 'true') <> 'false')`;

/** The inputs required for one local file or provider lookup. */
export interface MarkerMedia {
	id: string;
	libraryId: string;
	title: string;
	groupId: string | null;
	kind: string;
	durationSeconds: number | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	episodeEndNumber: number | null;
	edition: string | null;
	itemIds: string;
	showIds: string | null;
	relativePath: string;
	scanRoot: string | null;
	playbackPath: string;
	probeFingerprint: string | null;
	mappedFileFingerprint: string | null;
	technical: string;
	multipartStatus: string;
	version: string;
}

/** Source tier of a resolved marker or a definitive miss. */
export type MarkerSource = IntroCreditMarkerSource | 'missing';

/** One resolved cache update collected before publishing a manual refresh. */
export interface MarkerUpdate {
	kind: MarkerKind;
	source: MarkerSource;
	ranges: MarkerRange[];
	retryAt: number | null;
}

/** Duration, eligibility, and valid cache rows for one indexed item. */
interface MarkerInspectionRow extends Pick<MarkerMedia, 'kind' | 'durationSeconds' | 'episodeNumber' | 'episodeEndNumber'> {
	availability: string;
	markerKind: MarkerKind | null;
	ranges: string | null;
	source: MarkerSource | null;
}

/** Retained primary source coordinates for a committed airing. */
interface MarkerAiringSpan {
	id: string;
	airingId: string;
	mediaItemId: string;
	sourceStartSeconds: number;
	start: string;
	finish: string;
}

/** Indexed lookup metadata and the source identity used for compare-before-store. */
const MEDIA_COLUMNS = `i.id, i.library_id AS libraryId, i.title, i.group_id AS groupId, i.kind,
	coalesce(i.duration_milliseconds / 1000.0, i.duration_seconds) AS durationSeconds, i.season_number AS seasonNumber,
	i.episode_number AS episodeNumber, i.episode_end_number AS episodeEndNumber, i.edition, i.external_ids AS itemIds,
	CASE WHEN g.kind = 'show' THEN json_extract(g.metadata, '$.externalIds')
		WHEN p.kind = 'show' THEN json_extract(p.metadata, '$.externalIds') END AS showIds,
	i.relative_path AS relativePath,
	CASE WHEN l.source_type = 'on-disk' THEN json_extract(l.source_config, '$.scanRoot') END AS scanRoot,
	i.playback_path AS playbackPath, i.probe_fingerprint AS probeFingerprint, i.technical_metadata AS technical,
	json_extract(i.technical_metadata, '$.mappedFileFingerprint') AS mappedFileFingerprint,
	i.multipart_status AS multipartStatus, ${MEDIA_VERSION} AS version`;

/** Keep marker cache and credentials private to this installation, with guarded writes for file replacements. */
export class IntroCreditMarkerRepository {
	constructor(private readonly db: MoiraiDatabase) {}

	/** Load public settings without exposing the key. */
	settings(): IntroCreditMarkerSettings {
		return { theIntroDbEnabled: this.enabled(), hasApiKey: Boolean(this.apiKey()) };
	}

	/** Read whether the administrator allows the optional provider. */
	enabled(): boolean {
		const row = this.db.$client.prepare('SELECT value FROM settings WHERE key = ?').get(INTRO_CREDIT_MARKER_SETTINGS_KEY) as { value: string } | undefined;
		return !row || JSON.parse(row.value) !== false;
	}

	/** Read the write-only credential for upstream requests. */
	apiKey(): string | undefined {
		const row = this.db.$client.prepare('SELECT api_key AS key FROM intro_credit_marker_credentials WHERE id = 1').get() as { key: string } | undefined;
		return row?.key;
	}

	/** Persist preferences atomically and discard results from any superseded credential scope. */
	save(input: IntroCreditMarkerSettingsUpdate): IntroCreditMarkerSettings {
		const sqlite = this.db.$client;
		sqlite.transaction(() => {
			if (this.enabled() !== input.theIntroDbEnabled) {
				sqlite.prepare("DELETE FROM intro_credit_marker_cache WHERE source = 'missing'").run();
			}
			sqlite.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
				.run(INTRO_CREDIT_MARKER_SETTINGS_KEY, JSON.stringify(input.theIntroDbEnabled), currentTimestamp());
			if (input.apiKey !== undefined && input.apiKey !== this.apiKey()) {
				sqlite.prepare("DELETE FROM intro_credit_marker_cache WHERE source IN ('theintrodb.org', 'missing')").run();
				if (input.apiKey) {
					sqlite.prepare('INSERT INTO intro_credit_marker_credentials (id, api_key) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET api_key=excluded.api_key').run(input.apiKey);
				}
				else {
					sqlite.prepare('DELETE FROM intro_credit_marker_credentials').run();
				}
			}
		}).immediate();
		return this.settings();
	}

	/** Read valid cached snapshots for a scheduling catalog in one statement. */
	snapshot(ids: string[], now = Date.now()): ScheduleMarkers {
		const result: ScheduleMarkers = Object.create(null);
		if (!ids.length) {
			return result;
		}
		const rows = this.db.$client.prepare(`SELECT c.media_item_id AS id, c.kind, c.ranges
			FROM json_each(?) scope JOIN intro_credit_marker_cache c ON c.media_item_id = scope.value
			JOIN media_items i ON i.id = c.media_item_id ${MEDIA_GROUPS}
			WHERE ${CURRENT_MARKER}`)
			.iterate(JSON.stringify(ids), now, INTRO_CREDIT_MARKER_SETTINGS_KEY) as Iterable<{ id: string; kind: MarkerKind; ranges: string }>;
		for (const row of rows) {
			(result[row.id] ??= {})[row.kind] = JSON.parse(row.ranges) as MarkerRange[];
		}
		return result;
	}

	/** Read eligible media and current marker results together, including eligible cache misses. */
	eligibleSnapshot(ids: string[], now = Date.now()): ScheduleMarkers {
		const result: ScheduleMarkers = Object.create(null);
		if (!ids.length) {
			return result;
		}

		const rows = this.db.$client.prepare(`SELECT i.id, i.kind, i.episode_number AS episodeNumber,
			i.episode_end_number AS episodeEndNumber, coalesce(i.duration_milliseconds / 1000.0, i.duration_seconds) AS durationSeconds,
			c.kind AS markerKind, c.ranges
			FROM json_each(?) scope JOIN media_items i ON i.id = scope.value ${MEDIA_GROUPS}
			LEFT JOIN intro_credit_marker_cache c ON c.media_item_id = i.id AND ${CURRENT_MARKER}
			WHERE i.availability = 'available'`)
			.iterate(JSON.stringify(ids), now, INTRO_CREDIT_MARKER_SETTINGS_KEY) as Iterable<Omit<MarkerInspectionRow, 'availability' | 'source'> & { id: string }>;
		for (const row of rows) {
			if (markerEligible(row)) {
				const markers = result[row.id] ??= {};
				if (row.markerKind && row.ranges) {
					markers[row.markerKind] = JSON.parse(row.ranges) as MarkerRange[];
				}
			}
		}
		return result;
	}

	/** Recover retained primary source spans for airings that cross a graphics read boundary. */
	timelineSpans(channelId: string, airingIds: string[]): MarkerAiringSpan[] {
		return this.db.$client.prepare(`SELECT id, json_extract(airing, '$.id') AS airingId, media_item_id AS mediaItemId,
			source_start_seconds AS sourceStartSeconds, starts_at AS start, finishes_at AS finish
			FROM materialized_timeline_segments WHERE channel_id = ? AND role = 'primary' AND media_item_id IS NOT NULL
			AND json_extract(airing, '$.id') IN (SELECT value FROM json_each(?))`).all(channelId, JSON.stringify(airingIds)) as MarkerAiringSpan[];
	}

	/** Read media details and its current markers in one cache-only snapshot. */
	inspect(id: string): Omit<MediaIntroCreditMarkers, 'refresh'> | null {
		const rows = this.db.$client.prepare(`SELECT i.kind, i.availability,
			coalesce(i.duration_milliseconds / 1000.0, i.duration_seconds) AS durationSeconds,
			i.episode_number AS episodeNumber, i.episode_end_number AS episodeEndNumber, c.kind AS markerKind, c.ranges, c.source
			FROM media_items i ${MEDIA_GROUPS}
			LEFT JOIN intro_credit_marker_cache c ON c.media_item_id = i.id AND ${CURRENT_MARKER}
			WHERE i.id = ?`).all(Date.now(), INTRO_CREDIT_MARKER_SETTINGS_KEY, id) as MarkerInspectionRow[];
		const [media] = rows;
		if (!media) {
			return null;
		}

		const result: Omit<MediaIntroCreditMarkers, 'refresh'> = {
			durationSeconds: media.durationSeconds && media.durationSeconds > 0 ? media.durationSeconds : null,
			canRefresh: media.availability === 'available' && markerEligible(media),
			intro: null, credits: null, introSource: null, creditsSource: null,
		};
		for (const { markerKind, ranges, source } of rows) {
			if (markerKind && ranges) {
				result[markerKind] = JSON.parse(ranges) as MarkerRange[];
				result[`${markerKind}Source`] = source === 'missing' ? null : source;
			}
		}
		return result;
	}

	/** Resolve requested media and their provider IDs as one catalog read. */
	media(ids: string[]): MarkerMedia[] {
		return this.db.$client.prepare(`SELECT ${MEDIA_COLUMNS} FROM json_each(?) scope
			JOIN media_items i ON i.id = scope.value JOIN libraries l ON l.id = i.library_id
			${MEDIA_GROUPS} WHERE i.availability = 'available'`)
			.all(JSON.stringify(ids)) as MarkerMedia[];
	}

	/** Select one locally indexed copy per other episode, excluding remote-only etags before ranking. */
	peers(media: MarkerMedia): MarkerMedia[] {
		if (!media.groupId || media.seasonNumber === null || media.episodeNumber === null) {
			return [];
		}
		return this.db.$client.prepare(`WITH cohort AS (
				SELECT min(candidate.id) AS id, episode_number, abs(episode_number - ?) AS distance
				FROM media_items candidate JOIN libraries library ON library.id = candidate.library_id
				WHERE library_id = ? AND group_id = ? AND season_number = ? AND episode_number <> ?
					AND kind = 'episode' AND availability = 'available' AND multipart_status = 'none'
					AND (episode_end_number IS NULL OR episode_end_number = episode_number)
					AND (CASE WHEN library.source_type = 'on-disk' THEN probe_fingerprint
						ELSE json_extract(technical_metadata, '$.mappedFileFingerprint') END) IS NOT NULL
				GROUP BY episode_number ORDER BY distance, episode_number LIMIT 4
			)
			SELECT ${MEDIA_COLUMNS} FROM cohort
			JOIN media_items i ON i.id = cohort.id JOIN libraries l ON l.id = i.library_id ${MEDIA_GROUPS}
			ORDER BY cohort.distance, cohort.episode_number`)
			.all(media.episodeNumber, media.libraryId, media.groupId, media.seasonNumber, media.episodeNumber) as MarkerMedia[];
	}

	/** Publish results only while their indexed source identity is still current. */
	store(media: MarkerMedia, kind: MarkerKind, source: MarkerSource, ranges: MarkerRange[], retryAt: number | null = null): void {
		const revisedEvidence = kind === 'credits' ? source !== 'missing' : AUDIO_INTRO_SOURCES.includes(source);
		const revisedIndex = (media.multipartStatus === 'complete' && (kind === 'credits' || source === 'local-chapter' || source === 'missing'))
			|| (kind === 'intro' && source === 'missing' && media.mappedFileFingerprint !== null);
		const cacheVersion = media.version + (revisedEvidence ? MARKER_REVISIONS[kind] : '') + (revisedIndex ? INDEXED_EVIDENCE_REVISION : '');
		this.db.$client.prepare(`INSERT INTO intro_credit_marker_cache (media_item_id, kind, media_version, source, ranges, retry_at)
			SELECT i.id, ?, ?, ?, ?, ? FROM media_items i ${MEDIA_GROUPS}
			WHERE i.id = ? AND ${MEDIA_VERSION} = ? AND i.availability = 'available'
			ON CONFLICT(media_item_id, kind) DO UPDATE SET media_version=excluded.media_version,
				source=excluded.source, ranges=excluded.ranges, retry_at=excluded.retry_at`)
			.run(kind, cacheVersion, source, JSON.stringify(ranges), retryAt, media.id, media.version);
	}

	/** Commit all resolved types together if the same version of the media is still indexed. */
	storeRefresh(media: MarkerMedia, updates: MarkerUpdate[]): boolean {
		return this.db.$client.transaction(() => {
			if (this.media([media.id])[0]?.version !== media.version) {
				return false;
			}
			for (const { kind, source, ranges, retryAt } of updates) {
				this.store(media, kind, source, ranges, retryAt);
			}
			return true;
		}).immediate();
	}

	/** Delete all marker results for one indexed item without changing the schedule. */
	clear(id: string): boolean {
		const sqlite = this.db.$client;
		if (!sqlite.prepare('SELECT 1 FROM media_items WHERE id = ?').get(id)) {
			return false;
		}
		sqlite.prepare('DELETE FROM intro_credit_marker_cache WHERE media_item_id = ?').run(id);
		return true;
	}

	/** Clear all current and stale results in one write and count the affected media items. */
	clearItems(ids: string[]): number {
		if (!ids.length) {
			return 0;
		}

		const rows = this.db.$client.prepare(`DELETE FROM intro_credit_marker_cache
			WHERE media_item_id IN (SELECT value FROM json_each(?)) RETURNING media_item_id AS id`)
			.all(JSON.stringify(ids)) as { id: string }[];
		return new Set(rows.map(row => row.id)).size;
	}
}
