import { z } from 'zod';
import { normalizeSegmentTransitions, segmentTransitionsSchema } from './graphics.js';

/** Portable settings key for the fallback provider's enable switch. */
export const INTRO_CREDIT_MARKER_SETTINGS_KEY = 'intro-credit-markers';

/** Public settings for the optional TheIntroDB.org fallback. */
export const introCreditMarkerSettingsSchema = z.object({
	theIntroDbEnabled: z.boolean(),
	hasApiKey: z.boolean(),
});

/** Write-only credential update. Omit to retain, or send null to remove. */
export const introCreditMarkerSettingsUpdateSchema = z.object({
	theIntroDbEnabled: z.boolean(),
	apiKey: z.string().trim().min(1).max(512).regex(/^[!-~]+$/u).nullable().optional(),
});

/** Public provider status with credential presence only. */
export type IntroCreditMarkerSettings = z.infer<typeof introCreditMarkerSettingsSchema>;

/** Provider settings input with an optional write-only key. */
export type IntroCreditMarkerSettingsUpdate = z.infer<typeof introCreditMarkerSettingsUpdateSchema>;

/** A half-open time range in seconds from the start of the source. */
export const introCreditMarkerRangeSchema = z.object({ start: z.number().nonnegative(), end: z.number().positive() })
	.refine(range => range.end > range.start);

/** One cached source interval shown in media details. */
export type IntroCreditMarkerRange = z.infer<typeof introCreditMarkerRangeSchema>;

/** Provider or local evidence that yielded a cached marker result. */
export const introCreditMarkerSourceSchema = z.enum([
	'introdb.app', 'theintrodb.org', 'local', 'local-chapter', 'local-audio', 'local-visual', 'local-visual-audio',
]);

/** Origin of a result, including legacy results with a generic local source. */
export type IntroCreditMarkerSource = z.infer<typeof introCreditMarkerSourceSchema>;

/** Observable progress of a process-local manual refresh. */
export const introCreditMarkerRefreshSchema = z.object({
	id: z.uuid(),
	status: z.enum(['queued', 'running', 'complete', 'partial', 'failed', 'cancelled']),
});

/** Active or recently completed refresh for one item. */
export type IntroCreditMarkerRefresh = z.infer<typeof introCreditMarkerRefreshSchema>;

/** Cache-only inspection of one item with optional manual refresh progress. */
export const mediaIntroCreditMarkersSchema = z.object({
	durationSeconds: z.number().positive().nullable(),
	canRefresh: z.boolean(),
	intro: z.array(introCreditMarkerRangeSchema).nullable().describe('Null when uncached. An empty array is a cached miss.'),
	credits: z.array(introCreditMarkerRangeSchema).nullable().describe('Null when uncached. An empty array is a cached miss.'),
	introSource: introCreditMarkerSourceSchema.nullable().describe('The method that resolved the cached intro result, if known.'),
	creditsSource: introCreditMarkerSourceSchema.nullable().describe('The method that resolved the cached credits result, if known.'),
	refresh: introCreditMarkerRefreshSchema.nullable(),
});

/** Marker timeline and refresh state returned to media details. */
export type MediaIntroCreditMarkers = z.infer<typeof mediaIntroCreditMarkersSchema>;

/** Identifier of newly queued or coalesced manual work. */
export const introCreditMarkerRefreshAcceptedSchema = introCreditMarkerRefreshSchema.pick({ id: true });

/** Counts of eligible items with both marker results and items still missing a result. */
export const programMarkerCountsSchema = z.object({
	populatedItems: z.number().int().nonnegative(),
	missingItems: z.number().int().nonnegative(),
});

/** Current item counts and any queued or running lookups for the saved Program. */
export const programMarkerProgressSchema = programMarkerCountsSchema.extend({
	workingItems: z.number().int().nonnegative(),
});

/** Admission counts for missing markers across a saved Program's media. */
export const programMarkerRefreshSchema = programMarkerProgressSchema.extend({
	queuedItems: z.number().int().nonnegative(),
	alreadyQueuedItems: z.number().int().nonnegative(),
});

/** Count media items with at least one removed cache entry. */
export const programMarkerClearSchema = programMarkerCountsSchema.extend({ clearedItems: z.number().int().nonnegative() });

/** Current eligible item counts displayed in the saved Program editor. */
export type ProgramMarkerCounts = z.infer<typeof programMarkerCountsSchema>;

/** Public view of the Program's marker progress. */
export type ProgramMarkerProgress = z.infer<typeof programMarkerProgressSchema>;

/** Public result of admitting a Program marker refresh. */
export type ProgramMarkerRefresh = z.infer<typeof programMarkerRefreshSchema>;

/** Public result of clearing a Program's shared marker cache entries. */
export type ProgramMarkerClear = z.infer<typeof programMarkerClearSchema>;

/** An independently inherited decision for one segment in a scheduled airing. */
export const introCreditSkippingChoiceSchema = z.enum(['inherit', 'skip', 'play'])
	.describe('Inherit the preceding choice, skip marked intervals, or play the full section');

/** Optional scheduling overrides for intros and credits. Omitted choices inherit. */
export const introCreditSkippingSchema = z.object({
	intro: introCreditSkippingChoiceSchema.optional(),
	credits: introCreditSkippingChoiceSchema.optional(),
	transitions: segmentTransitionsSchema.optional(),
}).strict().describe('Independent intro and credits overrides for this scope. Omitted choices inherit.');

/** Authored skip choices for a single scheduling scope. */
export type IntroCreditSkipping = z.infer<typeof introCreditSkippingSchema>;

/** Keep only choices that override inheritance when persisting or hashing a policy. */
export function normalizeIntroCreditSkipping(policy?: IntroCreditSkipping | null): IntroCreditSkipping | undefined {
	const intro = policy?.intro === 'inherit' ? undefined : policy?.intro;
	const credits = policy?.credits === 'inherit' ? undefined : policy?.credits;
	const transitions = normalizeSegmentTransitions(policy?.transitions);
	return intro || credits || transitions ? { ...(intro && { intro }), ...(credits && { credits }), ...(transitions && { transitions }) } : undefined;
}

/** Detect a change in either authored override, treating omitted and inherited choices alike. */
export function introCreditSkippingChanged(previous?: IntroCreditSkipping, next?: IntroCreditSkipping): boolean {
	const before = normalizeIntroCreditSkipping(previous);
	const after = normalizeIntroCreditSkipping(next);
	return before?.intro !== after?.intro || before?.credits !== after?.credits
		|| before?.transitions?.leave !== after?.transitions?.leave || before?.transitions?.enter !== after?.transitions?.enter;
}

/** Read slot choices from the new policy or a pre-policy API payload. */
export function slotIntroCreditSkipping(slot: {
	introCreditSkipping?: IntroCreditSkipping | undefined;
	skipIntro?: boolean | undefined;
	skipCredits?: boolean | undefined;
}): IntroCreditSkipping | undefined {
	return slot.introCreditSkipping ?? normalizeIntroCreditSkipping({
		intro: slot.skipIntro ? 'skip' : undefined,
		credits: slot.skipCredits ? 'skip' : undefined,
	});
}
