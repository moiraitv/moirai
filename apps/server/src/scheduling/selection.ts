import { candidateIndex } from './candidate-index.js';
import { durationMilliseconds } from '@moirai/shared';
import { selectFillerCandidate } from './filler-cycle.js';
import { selectOrderedCandidate, sequentialCandidateOffset } from './candidate-selection.js';
import { selectSequence, type SequenceProbeBudget } from './sequence-selection.js';
import { chooseSimilarity } from '../semantic/selection.js';
import { createHash } from 'node:crypto';
import {
	countLabel,
	MAX_MEDIA_DURATION_MILLISECONDS,
	type ProgramConfig,
	type SchedulableMedia,
	type SchedulingCatalog,
	type SchedulingProgram,
	type SelectionStateRecord,
	type SelectionStateValue,
	type TimelineIssue,
	type TimelineIssueOccurrence,
	type ViewingPreferenceScores,
} from '@moirai/shared';
import { stableJson, stableJsonFingerprint } from '../stable-json.js';
import { libraryQueryStateSource, orderedLibraryQueryMatches } from './content-query.js';
import { contentExclusionMatcher, indexedContentMatches, omittedContentSuccessor, orderContentMatches, sourceExclusions } from './content-source.js';
import { recordTimelineIssue, type RecordedTimelineIssue } from './timeline-issues.js';
import { aiCursorFingerprints, type CursorCompatibleProgram } from './ai-cursor.js';

/** Selected media item and the cursor state to persist after playback. */
export interface SelectionResult {
	sequenceEntryPath?: string[];
	programAncestry?: string[];
	media: SchedulableMedia;
	state: Map<string, SelectionStateRecord>;
}

/** Constraint used when deciding whether primary content may cross a boundary. */
export type SelectionFitMode = 'best-fit' | 'first-fit-arbitrary';

/** Distinguish a deferred filler turn from one whose source cannot supply a clip. */
export interface FillerFit {
	playable: boolean;
	wholeStage: boolean;
}

/** Immutable catalog indexes and mutable proposed state used during selection. */
export interface SelectionContext {
	/** Diagnostic tolerance only; never changes filler selection or its state. */
	fillerShortfallWarningThresholdPercent?: number;
	/** Filler-only membership and whole-stage budget, independent of the remainder. */
	fillerSelection?: { fullBudgetSeconds: number; allowTruncation: boolean; fit?: FillerFit; probes?: { remaining: number } | undefined } | undefined;
	/** Cache semantic source membership for carried filler items within one generation. */
	fillerSemanticSources?: Map<string, Set<string>>;
	/** Immutable candidate lookups shared by speculative selections in one generation. */
	candidateIndexes?: WeakMap<SchedulableMedia[], ReturnType<typeof candidateIndex>>;
	/** Optional primary airing duration, evaluated against isolated filler state. */
	mediaDuration?: ((media: SchedulableMedia, ancestry: readonly string[]) => number) | undefined;
	/** Actual Program path of the leaf being considered for a primary airing. */
	primaryProgramAncestry?: readonly string[] | undefined;
	/** Configuration fingerprints shared by all branches in this generation. */
	stateFingerprints?: Map<SchedulingProgram, { fingerprint: string; compatible: string[] }>;
	programs: Map<string, SchedulingProgram>;
	catalog: SchedulingCatalog;
	candidateCache: Map<
		string,
		{
			playable: SchedulableMedia[];
			missingDuration: SchedulableMedia[];
			unavailableCount: number;
			missingReferenceMessage: string | null;
			missingMemberMessage: string | null;
			afterOmission?: (id: string) => number | undefined;
		}
	>;
	blockedPrograms: Set<string>;
	/** Count selections rejected by duration so callers can distinguish source failures. */
	fitRejectionCount: number;
	issues: RecordedTimelineIssue[];
	issueKeys: Set<string>;
	issueIndex: Map<string, RecordedTimelineIssue>;
	boundaryOrigin: TimelineIssueOccurrence['boundaryOrigin'];
	templateId: string;
	scheduleLayerId: string | null;
	slotId: string;
	now: string;
	viewingPreferences: ViewingPreferenceScores;
	selectionStart: string;
	/** Whether this selection may prefer items not scheduled on another channel. */
	avoidCrossChannelDuplicates?: boolean;
	occupiedMedia: Array<{ mediaItemId: string; start: string; finish: string }>;
	/** Shared per-generation lookup, including speculative filler selection contexts. */
	occupiedMediaIndex?: ReadonlyMap<string, Array<{ start: number; finish: number }>>;
}

/** Index other-channel occupancy once so candidate checks visit only the same media item. */
export function indexOccupiedMedia(occupiedMedia: SelectionContext['occupiedMedia']): NonNullable<SelectionContext['occupiedMediaIndex']> {
	const index = new Map<string, Array<{ start: number; finish: number }>>();
	for (const occupied of occupiedMedia) {
		const mediaItemId = occupied.mediaItemId;
		const intervals = index.get(mediaItemId) ?? [];
		intervals.push({ start: Date.parse(occupied.start), finish: Date.parse(occupied.finish) });
		index.set(mediaItemId, intervals);
	}
	return index;
}

/** Include inserted filler only while selecting primary media. */
export function selectionDuration(media: SchedulableMedia, context: SelectionContext): number {
	return context.mediaDuration?.(media, context.primaryProgramAncestry ?? []) ?? media.durationSeconds!;
}

/** Respect selection policy before checking other-channel overlap with expanded duration. */
export function hasSelectionCollision(media: SchedulableMedia, context: SelectionContext): boolean {
	if (context.avoidCrossChannelDuplicates === false) {
		return false;
	}

	if (context.occupiedMediaIndex) {
		const intervals = context.occupiedMediaIndex.get(media.id);
		if (!intervals?.length) {
			return false;
		}
		const start = Date.parse(context.selectionStart);
		return intervals.some(occupied =>
			start < occupied.finish && start + durationMilliseconds(selectionDuration(media, context)) > occupied.start);
	}
	const start = Date.parse(context.selectionStart);
	return context.occupiedMedia.some(occupied => occupied.mediaItemId === media.id
		&& start < Date.parse(occupied.finish)
		&& start + durationMilliseconds(selectionDuration(media, context)) > Date.parse(occupied.start));
}

/** Return the show ancestor that shares preference across episodes. */
function showIdFor(media: SchedulableMedia, context: SelectionContext): string | null {
	let current = media.groupId;
	const visited = new Set<string>();
	while (current && !visited.has(current)) {
		if (context.catalog.groupKinds?.[current] === 'show') {
			return current;
		}

		visited.add(current);
		current = context.catalog.groupParents[current] ?? null;
	}
	return null;
}

/** Convert a decayed preference signal into a bounded odds multiplier. */
function viewingPreferenceWeight(media: SchedulableMedia, context: SelectionContext): number {
	const itemScore = context.viewingPreferences.itemScores[media.id] ?? 0;
	const showId = showIdFor(media, context);
	const score = showId
		? (itemScore + (context.viewingPreferences.showScores[showId] ?? 0)) / 2
		: itemScore;
	return 1 + (4 * score) / (score + 8);
}

/** Order candidates by a deterministic weighted exponential race. */
function weightedOrder(
	candidates: SchedulableMedia[],
	seed: string,
	consumerKey: string,
	counter: number,
	context: SelectionContext,
): SchedulableMedia[] {
	return candidates.map(candidate => {
		const hash = deterministicNumber(`${seed}:${consumerKey}:${counter}:${candidate.id}`);
		const uniform = (hash + 1) / (0xffffffffffff + 2);
		return { candidate, key: -Math.log(uniform) / viewingPreferenceWeight(candidate, context) };
	}).sort((left, right) => left.key - right.key || left.candidate.id.localeCompare(right.candidate.id))
		.map(entry => entry.candidate);
}

/** Compute one seeded key per candidate while retaining stable order for equal keys. */
function seededOrder(candidates: SchedulableMedia[], seed: string, consumerKey: string, cycle: number): SchedulableMedia[] {
	return candidates.map(candidate => ({ candidate, key: deterministicNumber(`${seed}:${consumerKey}:${cycle}:${candidate.id}`) }))
		.sort((left, right) => left.key - right.key).map(entry => entry.candidate);
}

/** Derive a repeatable numeric value from a string seed. */
function deterministicNumber(value: string): number {
	return Number.parseInt(createHash('sha256').update(value).digest('hex').slice(0, 12), 16);
}

/** Return whether a measured duration remains exact and within the playback scheduling limit. */
function usableDurationSeconds(value: number | null): value is number {
	if (value === null || !Number.isFinite(value) || value <= 0) {
		return false;
	}

	const milliseconds = durationMilliseconds(value);
	return Number.isSafeInteger(milliseconds) && milliseconds <= MAX_MEDIA_DURATION_MILLISECONDS;
}

/** Deep-copy selection state before evaluating a scheduling branch. */
export function cloneState(state: Map<string, SelectionStateRecord>): Map<string, SelectionStateRecord> {
	return new Map(
		[...state].map(([key, record]) => [key, { ...record, value: structuredClone(record.value) }]),
	);
}

/** Return only selection-state records changed by a scheduling decision. */
export function changedStateRecords(
	before: Map<string, SelectionStateRecord>,
	after: Map<string, SelectionStateRecord>,
): SelectionStateRecord[] {
	const changed: SelectionStateRecord[] = [];
	for (const [key, record] of after) {
		const prior = before.get(key);
		if (prior !== record && (!prior || stableJson(prior) !== stableJson(record))) {
			changed.push(structuredClone(record));
		}
	}
	return changed.sort((left, right) => left.consumerKey.localeCompare(right.consumerKey));
}

/** Add one deduplicated scheduling issue to the current preview. */
export function addIssue(
	context: SelectionContext,
	issue: Omit<
		TimelineIssue,
		'scheduleLayerId' | 'templateId' | 'slotId' | 'occurrences' | 'occurrenceCount'
	> & {
		scheduleLayerId?: string | null;
		occurrence?: TimelineIssueOccurrence;
	},
): void {
	const scheduleLayerId = Object.hasOwn(issue, 'scheduleLayerId')
		? issue.scheduleLayerId ?? null
		: context.scheduleLayerId;
	recordTimelineIssue(context.issues, context.issueKeys, {
		code: issue.code,
		message: issue.message,
		programId: issue.programId,
		mediaItemId: issue.mediaItemId,
		scheduleLayerId,
		templateId: context.templateId,
		slotId: context.slotId,
	}, issue.occurrence ?? {
		start: context.selectionStart,
		finish: null,
		boundaryOrigin: context.boundaryOrigin,
	}, context.issueIndex);
}

/** Resolve and cache the playable media eligible for a content program. */
function candidatesFor(
	config: Extract<ProgramConfig, { type: 'content' }>,
	context: SelectionContext,
	programId: string,
): SchedulableMedia[] {
	// Replay diagnostics from a prior candidate lookup without rescanning the catalog.
	const cached = context.candidateCache.get(programId);
	if (cached) {
		for (const media of cached.missingDuration) {
			addIssue(context, {
				code: (media.multipartStatus ?? 'none') === 'none'
					? 'media-duration-missing'
					: 'media-multipart-invalid',
				message: (media.multipartStatus ?? 'none') === 'none'
					? `Skipped ${media.title} because it has no usable duration.`
					: `Skipped ${media.title} because its multipart sequence is ${media.multipartStatus}.`,
				programId,
				mediaItemId: media.id,
			});
		}
		if (cached.unavailableCount > 0) {
			addIssue(context, {
				code: 'source-unavailable',
				message: `${countLabel(cached.unavailableCount, 'indexed item')} ${
					cached.unavailableCount === 1 ? 'is' : 'are'
				} temporarily unavailable.`,
				programId,
				mediaItemId: null,
			});
		}
		if (cached.missingMemberMessage) {
			addIssue(context, {
				code: 'source-reference-missing',
				message: cached.missingMemberMessage,
				programId,
				mediaItemId: null,
			});
		}
		if (cached.missingReferenceMessage) {
			addIssue(context, {
				code: 'source-reference-missing',
				message: cached.missingReferenceMessage,
				programId,
				mediaItemId: null,
			});
		}
		if (
			(cached.unavailableCount > 0 && cached.playable.length === 0)
			|| cached.missingReferenceMessage
		) {
			context.blockedPrograms.add(programId);
		}
		return cached.playable;
	}

	// Resolve indexed inclusions separately from intentional exclusions.
	const source = config.source;
	const matching = indexedContentMatches(source, context.catalog);
	let missingReferenceMessage: string | null = null;
	if (source.type === 'item') {
		if (matching.length === 0) {
			missingReferenceMessage = 'The exact item referenced by this program no longer exists.';
		}
	}
	else if (source.type === 'group') {
		if (!Object.prototype.hasOwnProperty.call(context.catalog.groupParents, source.groupId)) {
			missingReferenceMessage = 'The group referenced by this program no longer exists.';
		}
	}
	else {
		if (
			!Object.prototype.hasOwnProperty.call(context.catalog.libraryAvailability, source.libraryId)
		) {
			missingReferenceMessage = 'The library referenced by this program no longer exists.';
		}
	}

	// Report deleted explicit members separately from a missing source container.
	let missingMemberMessage: string | null = null;
	if ((source.type === 'collection' || source.type === 'ai') && !missingReferenceMessage) {
		const count = source.itemIds.length - matching.length;
		if (count > 0) {
			missingMemberMessage = `${countLabel(count, 'selected item')} ${
				count === 1 ? 'is' : 'are'
			} no longer indexed.`;
		}
	}
	if (source.type === 'group-collection' && !missingReferenceMessage) {
		const count = source.groupIds.filter(
			(groupId) => !Object.prototype.hasOwnProperty.call(context.catalog.groupParents, groupId),
		).length;
		if (count > 0) {
			missingMemberMessage = `${countLabel(count, 'selected media-group reference')} ${
				count === 1 ? 'is' : 'are'
			} no longer indexed.`;
		}
		if (count === source.groupIds.length) {
			missingReferenceMessage = 'All selected media groups are no longer indexed.';
		}
	}
	if ((source.type === 'collection' || source.type === 'ai') && matching.length === 0 && !missingReferenceMessage) {
		missingReferenceMessage = 'All selected items are no longer indexed.';
	}

	// Apply exclusions before filling the query limit and checking playback availability.
	const excluded = contentExclusionMatcher(sourceExclusions(source), context.catalog);
	const eligible = excluded ? matching.filter(media => !excluded(media)) : matching;
	const selected = source.type === 'library-query' ? orderedLibraryQueryMatches(eligible, source) : eligible;

	// Exclude unavailable or unmeasured media and cache the resulting diagnostics.
	const unavailable = selected.filter((media) => {
		const sourceAvailability = context.catalog.libraryAvailability[media.libraryId] ?? 'unknown';
		return (
			media.availability !== 'available'
			|| (sourceAvailability !== 'available' && sourceAvailability !== 'degraded')
		);
	});
	const unavailableIds = new Set(unavailable.map((media) => media.id));
	const candidates = selected.filter((media) => !unavailableIds.has(media.id));
	const missingDuration = candidates.filter(
		(media) => !usableDurationSeconds(media.durationSeconds),
	);
	const measured = candidates.filter((media) => usableDurationSeconds(media.durationSeconds));
	const playable = source.type === 'library-query' ? measured : orderContentMatches(measured, source, context.catalog);
	const cappedMatches = selected.length < eligible.length ? selected : undefined;
	const afterOmission = config.strategy.type === 'sequential' && (eligible.length < matching.length || cappedMatches)
		? omittedContentSuccessor(matching, playable, source, context.catalog, excluded, cappedMatches) : undefined;
	context.candidateCache.set(programId, {
		playable,
		missingDuration,
		unavailableCount: unavailable.length,
		missingReferenceMessage,
		missingMemberMessage,
		...(afterOmission ? { afterOmission } : {}),
	});

	// Surface eligibility problems once through the shared issue de-duplicator.
	for (const media of missingDuration) {
		addIssue(context, {
			code: (media.multipartStatus ?? 'none') === 'none'
				? 'media-duration-missing'
				: 'media-multipart-invalid',
			message: (media.multipartStatus ?? 'none') === 'none'
				? `Skipped ${media.title} because it has no usable duration.`
				: `Skipped ${media.title} because its multipart sequence is ${media.multipartStatus}.`,
			programId,
			mediaItemId: media.id,
		});
	}
	if (unavailable.length > 0) {
		addIssue(context, {
			code: 'source-unavailable',
			message: `${countLabel(unavailable.length, 'indexed item')} ${
				unavailable.length === 1 ? 'is' : 'are'
			} temporarily unavailable.`,
			programId,
			mediaItemId: null,
		});
	}
	if (missingMemberMessage) {
		addIssue(context, {
			code: 'source-reference-missing',
			message: missingMemberMessage,
			programId,
			mediaItemId: null,
		});
	}
	if (missingReferenceMessage) {
		addIssue(context, {
			code: 'source-reference-missing',
			message: missingReferenceMessage,
			programId,
			mediaItemId: null,
		});
	}
	if ((unavailable.length > 0 && playable.length === 0) || missingReferenceMessage) {
		context.blockedPrograms.add(programId);
	}
	return playable;
}

/**
 * Own a cursor record before mutation, preserving compatible progress. Filler branches borrow
 * immutable arrays; queue reconciliation replaces them before any membership changes.
 */
function stateFor(
	state: Map<string, SelectionStateRecord>,
	consumerKey: string,
	configFingerprint: string,
	initial: SelectionStateValue,
	now: string,
	compatibleFingerprints: readonly string[],
	filler = false,
): SelectionStateRecord {
	const existing = state.get(consumerKey);
	if (existing?.value.type === initial.type) {
		if (existing.configFingerprint === configFingerprint) {
			const owned = { ...existing, value: filler ? { ...existing.value } : structuredClone(existing.value) };
			state.set(consumerKey, owned);
			return owned;
		}
		if (compatibleFingerprints.includes(existing.configFingerprint)) {
			const migrated = { ...existing, value: filler ? { ...existing.value } : structuredClone(existing.value), configFingerprint, updatedAt: now };
			state.set(consumerKey, migrated);
			return migrated;
		}
	}

	const created = { consumerKey, configFingerprint, value: initial, updatedAt: now };
	state.set(consumerKey, created);
	return created;
}

/** Reconstruct the authored collection identity used before set fingerprints were canonicalized. */
function legacySetSelectionStateConfig(config: ProgramConfig): unknown | null {
	if (
		config.type !== 'content'
		|| config.source.type !== 'collection'
		|| config.strategy.type === 'sequential'
		|| config.source.additionBatches !== undefined
	) {
		return null;
	}

	return {
		...config,
		source: {
			type: 'collection',
			libraryId: config.source.libraryId,
			itemIds: config.source.itemIds,
		},
	};
}

/** Normalize explicit Ordered while retaining preferences in legacy state fingerprints. */
function normalizeSequenceOrdering(input: ProgramConfig): ProgramConfig {
	if (input.type === 'sequence' && input.ordering?.type === 'ordered') {
		const { ordering: _ordering, ...legacy } = input;
		void _ordering;
		return legacy;
	}

	return input;
}

/** Exclude presentation preferences and normalize legacy defaults and collection strategy identity. */
function selectionStateConfig(input: ProgramConfig): unknown {
	const { subtitlePreferences: _preferences, audioPreferences: _audio, ...config } = normalizeSequenceOrdering(input);
	void _preferences;
	void _audio;
	if (config.type === 'content' && config.source.type === 'library-query') {
		return { ...config, source: libraryQueryStateSource(config.source) };
	}
	if (
		config.type !== 'content'
		|| config.source.type !== 'collection'
	) {
		return config;
	}
	if (config.strategy.type === 'sequential') {
		if (
			config.source.additionBatches === undefined
			&& config.source.sort.type === 'date-added'
			&& config.source.sort.direction === 'asc'
		) {
			return {
				...config,
				source: {
					type: 'collection',
					libraryId: config.source.libraryId,
					itemIds: config.source.itemIds,
				},
			};
		}

		return config;
	}

	return {
		...config,
		source: {
			type: 'collection',
			libraryId: config.source.libraryId,
			itemIds: [...config.source.itemIds].sort(),
		},
	};
}

/** Keep content cursors compatible when only candidate exclusions change. */
function withoutExclusionState(input: ProgramConfig): ProgramConfig {
	if (input.type === 'content' && 'exclusions' in input.source) {
		const { exclusions: _exclusions, ...source } = input.source;
		void _exclusions;
		return { ...input, source };
	}
	return input;
}

/** Compute canonical and legacy cursor fingerprints once for each immutable generation Program. */
function stateFingerprints(program: CursorCompatibleProgram, context: SelectionContext): { fingerprint: string; compatible: string[] } {
	const cache = context.stateFingerprints ??= new Map();
	const cached = cache.get(program);
	if (cached) {
		return cached;
	}
	const ai = aiCursorFingerprints(program.config);
	if (ai) {
		const fingerprints = { fingerprint: ai.fingerprint, compatible: [ai.emptyLegacy, ai.legacy, program.legacyAiCursorFingerprint].filter(value => value !== undefined) };
		cache.set(program, fingerprints);
		return fingerprints;
	}

	const { graphicsAssignment: _graphics, introCreditSkipping: _skipping, ...config } = withoutExclusionState(program.config);
	void _graphics;
	void _skipping;
	const compatible = config.type === 'sequence' ? normalizeSequenceOrdering(config)
		: config.type === 'content' && config.source.type === 'library-query' ? config : legacySetSelectionStateConfig(config);
	const fingerprints = { fingerprint: stableJsonFingerprint(selectionStateConfig(config)),
		compatible: compatible === null ? [] : [stableJsonFingerprint(compatible)] };
	cache.set(program, fingerprints);
	return fingerprints;
}

/** Select one item from a source while applying ordering and fit rules. */
function chooseContent(
	program: SchedulingProgram,
	consumerKey: string,
	state: Map<string, SelectionStateRecord>,
	context: SelectionContext,
	fitSeconds: number | null,
	fitMode: SelectionFitMode,
): SchedulableMedia | null {
	if (program.config.type !== 'content') {
		return null;
	}

	const candidates = candidatesFor(program.config, context, program.id);
	if (candidates.length === 0) {
		if (!context.blockedPrograms.has(program.id)) {
			addIssue(context, {
				code: 'source-empty',
				message: `Program ${program.name} has no playable media.`,
				programId: program.id,
				mediaItemId: null,
			});
		}
		return null;
	}

	const strategy = program.config.strategy;
	const { fingerprint: stateConfig, compatible: legacyStateConfig } = stateFingerprints(program, context);

	// Preserve leaf order even when the containing sequence shuffles blocks.
	if (strategy.type === 'sequential') {
		context = { ...context, avoidCrossChannelDuplicates: false };
	}

	if (context.fillerSelection) {
		const initial: SelectionStateValue = strategy.type === 'sequential' ? { type: 'sequential', nextIndex: 0, lastItemId: null }
			: strategy.type === 'shuffle' ? { type: 'shuffle', cycle: 0, cycleItemIds: [], remainingItemIds: [], lastItemId: null }
				: { type: strategy.type, counter: 0, lastItemId: null };
		const record = stateFor(state, consumerKey, stateConfig, initial, context.now, legacyStateConfig, true);
		const value = record.value;
		const order = (cycle: number): SchedulableMedia[] => {
			if (strategy.type === 'sequential') {
				return candidates;
			}
			if (strategy.type === 'weighted-random') {
				return weightedOrder(candidates, strategy.seed, consumerKey, cycle, context);
			}
			return seededOrder(candidates, strategy.seed, consumerKey, cycle);
		};
		const selected = selectFillerCandidate(candidates, record, context, fitSeconds, order, context.candidateCache.get(program.id)?.afterOmission);
		if (selected) {
			if (value.type === 'sequential') {
				value.nextIndex = (candidates.indexOf(selected) + 1) % candidates.length;
			}
			else if (value.type === 'shuffle') {
				value.cycle = value.fillerCycle!.cycle;
				value.cycleItemIds = value.fillerCycle!.itemIds;
				value.remainingItemIds = value.fillerCycle!.remainingItemIds;
			}
			else if (value.type === 'random' || value.type === 'weighted-random') {
				value.counter += 1;
			}
			if ('lastItemId' in value) {
				value.lastItemId = selected.id;
			}
		}
		return selected;
	}

	// Advance a stable cursor through the source's natural media order.
	if (strategy.type === 'sequential') {
		const record = stateFor(
			state,
			consumerKey,
			stateConfig,
			{ type: 'sequential', nextIndex: 0, lastItemId: null },
			context.now,
			legacyStateConfig,
		);
		const value = record.value as Extract<SelectionStateValue, { type: 'sequential' }>;
		const start = sequentialCandidateOffset(candidates, value, context.catalog.mediaAliases, context.candidateCache.get(program.id)?.afterOmission) % candidates.length;
		const ordered = candidates.map(
			(_, offset) => candidates[(start + offset) % candidates.length]!,
		);
		const fitting = selectOrderedCandidate(ordered, context, fitSeconds, fitMode, true);
		if (!fitting) {
			return null;
		}

		value.lastItemId = fitting.id;
		value.nextIndex = (candidates.indexOf(fitting) + 1) % candidates.length;
		record.updatedAt = context.now;
		return fitting;
	}

	// Consume a deterministic shuffle cycle without repeats until exhaustion.
	if (strategy.type === 'shuffle') {
		const record = stateFor(
			state,
			consumerKey,
			stateConfig,
			{ type: 'shuffle', cycle: 0, cycleItemIds: [], remainingItemIds: [], lastItemId: null },
			context.now,
			legacyStateConfig,
		);
		const value = record.value as Extract<SelectionStateValue, { type: 'shuffle' }>;
		const availableIds = new Set(candidates.map((candidate) => candidate.id));
		value.cycleItemIds = value.cycleItemIds.filter((id) => availableIds.has(id));
		value.remainingItemIds = value.remainingItemIds.filter((id) => availableIds.has(id));
		const known = new Set(value.cycleItemIds);
		const added = seededOrder(candidates.filter(candidate => !known.has(candidate.id)), strategy.seed, consumerKey, value.cycle);
		value.remainingItemIds.push(...added.map((candidate) => candidate.id));
		value.cycleItemIds.push(...added.map((candidate) => candidate.id));
		if (value.remainingItemIds.length === 0) {
			value.cycle += 1;
			value.remainingItemIds = seededOrder(candidates, strategy.seed, consumerKey, value.cycle).map(candidate => candidate.id);
			value.cycleItemIds = [...value.remainingItemIds];
			if (value.remainingItemIds.length > 1 && value.remainingItemIds[0] === value.lastItemId) {
				value.remainingItemIds.push(value.remainingItemIds.shift()!);
			}
		}
		const ordered = value.remainingItemIds
			.map((id) => candidateIndex(candidates, context).byId.get(id))
			.filter((candidate): candidate is SchedulableMedia => Boolean(candidate));
		const selected = selectOrderedCandidate(ordered, context, fitSeconds, fitMode);
		if (!selected) {
			return null;
		}

		value.remainingItemIds = value.remainingItemIds.filter((id) => id !== selected.id);
		value.lastItemId = selected.id;
		record.updatedAt = context.now;
		return selected;
	}

	// Draw independently by learned weight while preventing avoidable immediate repeats.
	if (strategy.type === 'weighted-random') {
		const record = stateFor(
			state,
			consumerKey,
			stateConfig,
			{ type: 'weighted-random', counter: 0, lastItemId: null },
			context.now,
			legacyStateConfig,
		);
		const value = record.value as Extract<SelectionStateValue, { type: 'weighted-random' }>;
		const ordered = weightedOrder(candidates, strategy.seed, consumerKey, value.counter, context);
		const selected = selectOrderedCandidate(ordered, context, fitSeconds, fitMode, false, value.lastItemId);
		if (!selected) {
			return null;
		}

		value.counter += 1;
		value.lastItemId = selected.id;
		record.updatedAt = context.now;
		return selected;
	}

	// Select independently using a deterministic counter-based random order.
	const record = stateFor(
		state,
		consumerKey,
		stateConfig,
		{ type: 'random', counter: 0, lastItemId: null },
		context.now,
		legacyStateConfig,
	);
	const value = record.value as Extract<SelectionStateValue, { type: 'random' }>;
	const ordered = seededOrder(candidates, strategy.seed, consumerKey, value.counter);
	const selected = selectOrderedCandidate(ordered, context, fitSeconds, fitMode);
	if (!selected) {
		return null;
	}

	value.counter += 1;
	value.lastItemId = selected.id;
	record.updatedAt = context.now;
	return selected;
}

/**
 * Propose the next playable item without mutating source cursors. Branches share untouched records;
 * each content or sequence cursor is cloned before mutation, including nested sequence decisions.
 */
export function selectProgram(
	programId: string,
	consumerKey: string,
	sourceState: Map<string, SelectionStateRecord>,
	context: SelectionContext,
	fitSeconds: number | null = null,
	fitMode: SelectionFitMode = 'best-fit',
	ancestry: string[] = [],
	probes?: SequenceProbeBudget,
): SelectionResult | null {
	if (probes) {
		if (probes.remaining <= 0 || probes.unavailable.has(programId)) {
			return null;
		}
		probes.remaining -= 1;
	}

	if (ancestry.includes(programId)) {
		addIssue(context, {
			code: 'program-cycle',
			message: 'A sequence contains a recursive program reference.',
			programId,
			mediaItemId: null,
		});
		return null;
	}

	const program = context.programs.get(programId);
	if (!program) {
		addIssue(context, {
			code: 'program-missing',
			message: 'A referenced program no longer exists.',
			programId,
			mediaItemId: null,
		});
		context.blockedPrograms.add(programId);
		probes?.unavailable.add(programId);
		return null;
	}

	context.candidateIndexes ??= new WeakMap();
	const state = new Map(sourceState);

	// Fit checks and overlap checks use the exact primary selection path.
	if (program.config.type !== 'sequence') {
		if (program.config.type === 'external-media') {
			return null;
		}
		const programAncestry = [...ancestry, programId];
		const previous = context.primaryProgramAncestry;
		context.primaryProgramAncestry = programAncestry;
		try {
			if (program.config.type !== 'content') {
				const media = chooseSimilarity(programId, consumerKey, state, context, fitSeconds, fitMode);
				return media ? { media, state, programAncestry } : null;
			}
			const media = chooseContent(program, consumerKey, state, context, fitSeconds, fitMode);
			// A nonempty playable pool can fail content selection only on the requested fit limit.
			const playable = context.candidateCache.get(programId)?.playable.length;
			if (!media && fitSeconds !== null && playable) {
				context.fitRejectionCount += 1;
			}
			if (playable === 0) {
				probes?.unavailable.add(programId);
			}
			return media ? { media, state, programAncestry } : null;
		}
		finally {
			context.primaryProgramAncestry = previous;
		}
	}

	const fingerprints = stateFingerprints(program, context);
	const record = stateFor(
		state,
		consumerKey,
		fingerprints.fingerprint,
		{ type: 'sequence', entryIndex: 0, selectedInEntry: 0, completed: false },
		context.now,
		fingerprints.compatible,
	);
	const selected = selectSequence(program, consumerKey, state, record, context, fitSeconds, fitMode, ancestry, selectProgram, probes);
	// Only memoize subtrees whose eligible children cannot play under any consumer cursor.
	if (!selected && probes && program.config.entries.every(entry => entry.count === 0 || probes.unavailable.has(entry.programId))) {
		probes.unavailable.add(programId);
	}
	return selected;
}
