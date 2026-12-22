import type {
	Library,
	ScanIssue,
	ScanProgress,
	SourceIdentity,
} from '@moirai/shared';
import type {
	CatalogConflictObservation,
	DiscoveredGroup,
	DiscoveredItem,
	MediaProbeCacheEntry,
} from '../repository/contracts.js';

/** Media, hierarchy, and recoverable issues produced by one source scan. */
export interface ScanDiscovery {
	groups: DiscoveredGroup[];
	items: DiscoveredItem[];
	issues: ScanIssue[];
	traversalComplete: boolean;
	sourceIdentity: SourceIdentity;
	conflicts: CatalogConflictObservation[];
}

/** Local file probes keyed by their library-relative path. */
type ProbeCache = Map<string, MediaProbeCacheEntry>;

/** Shared lifecycle inputs supplied to one source adapter discovery pass. */
export interface ScanContext {
	signal: AbortSignal;
	probeCache: ProbeCache;
	/** Available to deferred adapters once they know whether local files can be probed. */
	loadProbeCache?: () => Promise<ProbeCache>;
	tailAssessments?: Map<string, NonNullable<ScanIssue['tailAssessment']>>;
	onProgress: (progress: ScanProgress) => void;
}

/** One missing logical item and the physical source paths that previously composed it. */
export interface MissingItemPresenceTarget {
	itemId: string;
	stableKey: string;
	relativePaths: string[];
}

/** Provider result for one targeted missing-item presence check. */
export interface MissingItemPresenceObservation {
	itemId: string;
	status: 'present' | 'absent' | 'inconclusive';
}

/** Source identity and bounded observations returned without performing full discovery. */
export interface MissingItemPresenceCheck {
	sourceIdentity: SourceIdentity;
	observations: MissingItemPresenceObservation[];
}

/** Cancellation state supplied to a targeted provider presence check. */
export interface PresenceCheckContext {
	signal: AbortSignal;
}

/** Callbacks used by an optional provider-specific live change monitor. */
export interface SourceWatcherCallbacks {
	onChange: () => void;
	onError: (error: unknown) => void;
}

/** Closeable provider monitor retained by the scanner manager. */
export interface SourceWatcher {
	close(): Promise<void>;
}

/** Reconciliation work required after a source adapter configuration change. */
export type SourceConfigurationImpact = 'none' | 'index' | 'identity';

/** Scanner boundary implemented once for each registered library source type. */
export interface LibrarySourceAdapter {
	readonly sourceType: string;
	/** Both modes retry failed probes at startup. Deferred adapters request the cache during discovery. */
	readonly usesMediaProbeCache?: boolean | 'deferred';
	validateConfig(config: unknown): Promise<void>;
	configurationImpact(previous: unknown, next: unknown): SourceConfigurationImpact;
	discover(library: Library, context: ScanContext): Promise<ScanDiscovery>;
	checkPresence?(
		library: Library,
		targets: MissingItemPresenceTarget[],
		context: PresenceCheckContext,
	): Promise<MissingItemPresenceCheck>;
	createWatcher?(
		library: Library,
		callbacks: SourceWatcherCallbacks,
	): Promise<SourceWatcher>;
}

/** Safe provider-authored validation failure returned by library configuration routes. */
export class InvalidLibrarySourceConfigurationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidLibrarySourceConfigurationError';
	}
}

/** Failure raised when a persisted or requested source type has no registered adapter. */
export class UnsupportedLibrarySourceError extends Error {
	constructor(public readonly sourceType: string) {
		super(`Unsupported source: ${sourceType}`);
		this.name = 'UnsupportedLibrarySourceError';
	}
}
