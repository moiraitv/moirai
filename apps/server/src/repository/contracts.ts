import type {
	CatalogProgramItemQuery,
	ChannelTimelineMaterializationStatus,
	MediaExternalId,
	MediaPart,
	MediaSourcePickerTarget,
	MediaSubtitleTrack,
	MultipartStatus,
	ScanRun,
	SchedulableMedia,
	SchedulingProgram,
	SelectionStateRecord,
	TimelineSegment,
} from '@moirai/shared';
import type { MissingItemPresenceTarget } from '../scanner/contracts.js';
import type { RecordedTimelineIssue } from '../scheduling/timeline-issues.js';
import type { TimelineContinuation } from '../scheduling/continuation.js';

/** Filters, ordering, and paging accepted by catalog browsing. */
export interface MediaBrowseQuery extends CatalogProgramItemQuery {
	page: number;
	pageSize: number;
}

/** Bounded item identifiers and exact match count resolved from a recursive catalog query. */
export interface ProgramItemSelection {
	itemIds: string[];
	matchedItemCount: number;
}

/** Atomic outcome from appending canonical item identifiers to a selected-items program. */
export type ProgramItemAppendResult
	= | {
		status: 'updated';
		program: SchedulingProgram;
		changed: boolean;
		addedItemCount: number;
		alreadySelectedCount: number;
	}
	| { status: 'not-found' }
	| { status: 'incompatible' }
	| {
		status: 'confirmation-required';
		addedItemCount: number;
		addedItemIds: string[];
		alreadySelectedCount: number;
		confirmationToken: string;
	}
	| {
		status: 'capacity';
		addedItemCount: number;
		alreadySelectedCount: number;
		remainingItemCount: number;
	};

/** Required and disallowed genre rules used to predict Match all facet actions. */
export interface MediaGenreFacetSelection {
	genres: string[];
	primaryGenres: string[];
	excludedGenres: string[];
}

/** Source location needed to resolve a playable media file. */
export interface MediaFileOwner {
	libraryId: string;
	relativePath: string;
	sourceType: string;
	scanRoot: string;
}

/** Completed scan together with media records removed during reconciliation. */
export interface ReconciledScan extends ScanRun {
	removedItemIds: string[];
}

/** Age and per-library count limits for completed scan records. */
export interface ScanHistoryRetention {
	scanDays: number;
	scansPerLibrary: number;
}

/** Current removal revision and its provider-facing targeted presence work. */
export interface MissingItemPresenceBatch {
	revision: string;
	nextCheckAt: string;
	mode: 'confirmation' | 'heal-only';
	targets: MissingItemPresenceTarget[];
}

/** Atomic result of applying a targeted presence observation to current tombstones. */
export interface ReconciledPresenceCheck {
	applied: boolean;
	changed: boolean;
	removedItemIds: string[];
	presentItemIds: string[];
	restoredItemIds: string[];
	pendingRemovalCount: number;
}

/** Bounded catalog query used by program source pickers. */
export interface MediaSourcePickerQuery {
	target: MediaSourcePickerTarget;
	groupMatch?: 'direct' | undefined;
	parentId: string | null;
	page: number;
	pageSize: number;
	search: string;
}

/** Persisted timeline window and the state checkpoint used to continue it. */
export interface TimelineMaterializationRecord extends ChannelTimelineMaterializationStatus {
	revision?: number;
	guideOccurrences?: import('@moirai/shared').GuideOccurrence[];
	windowStart: string;
	windowEnd: string;
	committedAt: string;
	continuationAt: string;
	inputFingerprint: string;
	baseState: SelectionStateRecord[];
	issues: RecordedTimelineIssue[];
}

/** Cross-channel exact-media interval reserved during one materialization pass. */
export interface OccupiedMediaInterval {
	channelId: string;
	mediaItemId: string;
	start: string;
	finish: string;
}

/** Timeline segment with the media and cursor state captured at generation time. */
export interface MaterializedSegmentRecord {
	segment: TimelineSegment;
	mediaSnapshot: (SchedulableMedia & { seriesTitle?: string | null }) | null;
	stateDelta: SelectionStateRecord[];
	continuation?: TimelineContinuation | null;
}

/** Atomic replacement of a channel timeline window and its continuation state. */
export interface TimelineCommit {
	expectedRevision?: number;
	expectedCommittedAt?: string | null;
	expectedExternalSourceCutover?: string | null;
	guideOccurrences?: import('@moirai/shared').GuideOccurrence[];
	channelId: string;
	windowStart: string;
	windowEnd: string;
	replaceFrom: string;
	continuationAt: string;
	inputFingerprint: string;
	baseState: SelectionStateRecord[];
	finalState: SelectionStateRecord[];
	segments: MaterializedSegmentRecord[];
	issues: RecordedTimelineIssue[];
	committedAt: string;
}

/** Durable request to rebuild one channel from a saved source type change. */
export interface ExternalSourceCutover {
	channelId: string;
	revision: string;
	requestedAt: string;
}

/** Hierarchical media metadata normalized by a library source adapter. */
export interface DiscoveredGroup {
	id: string;
	stableKey: string;
	sourceKey?: string;
	parentId: string | null;
	kind: 'show' | 'season' | 'artist' | 'album';
	title: string;
	sortTitle: string;
	year: number | null;
	plot: string | null;
	metadata: Record<string, unknown>;
	artworkRelativePath: string | null;
	posterRelativePath: string | null;
	landscapeRelativePath: string | null;
	fanartRelativePath: string | null;
}

/** Source-level identity conflict observed during a healthy catalog scan. */
export interface CatalogConflictObservation {
	conflictKey: string;
	kind: 'show-external-id';
	provider: string;
	externalId: string;
	paths: string[];
	message: string;
}

/** Playable media and normalized metadata discovered by a library source adapter. */
export interface DiscoveredItem {
	id: string;
	aliasIds: string[];
	groupId: string | null;
	stableKey: string;
	kind: string;
	title: string;
	sortTitle: string;
	relativePath: string;
	playbackPath: string;
	nfoRelativePath: string | null;
	plot: string | null;
	year: number | null;
	durationMilliseconds: number | null;
	probeFingerprint: string;
	probeStatus: 'complete' | 'failed';
	probeUpdatedAt: string;
	probeErrorCode: string | null;
	technicalMetadata: Record<string, unknown>;
	seasonNumber: number | null;
	episodeNumber: number | null;
	episodeEndNumber: number | null;
	edition: string | null;
	externalIds: MediaExternalId[];
	trackNumber: number | null;
	discNumber: number | null;
	artists: string[];
	multipartStatus: MultipartStatus;
	parts: MediaPart[];
	subtitleTracks: MediaSubtitleTrack[];
	metadataStatus: 'complete' | 'incomplete' | 'invalid';
	metadata: Record<string, unknown>;
	artworkRelativePath: string | null;
	posterRelativePath: string | null;
	landscapeRelativePath: string | null;
	fanartRelativePath: string | null;
	fingerprint: string;
	fileModifiedAt: string;
	titleBucket: string;
	primaryGenreKey?: string | null;
	genres: Array<{ key: string; name: string }>;
	people: Array<{
		personType: 'actor' | 'director';
		name: string;
		normalizedName: string;
		role: string | null;
		sortOrder: number | null;
	}>;
}

/** Successful technical probe cached for an unchanged indexed media file. */
export interface MediaProbeCacheEntry {
	relativePath: string;
	probeFingerprint: string | null;
	durationMilliseconds: number | null;
	probeStatus: 'pending' | 'complete' | 'failed';
	probeUpdatedAt: string | null;
	probeErrorCode: string | null;
	technicalMetadata: Record<string, unknown>;
}
