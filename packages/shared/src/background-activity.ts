import { z } from 'zod';
import { idSchema, isoDateSchema, scanProgressSchema } from './index.js';

/** A media item that can be opened from an activity row. */
const markerActivityItemSchema = z.object({ id: idSchema, libraryId: idSchema, title: z.string() });

/** The lookup or analysis phase reported by the marker service. */
const markerActivityPhaseSchema = z.enum(['lookup', 'detect-intro', 'detect-credits']);

/** Numeric counts reported by the activity snapshot. */
const activityCount = z.number().int().nonnegative();

/** Outcome of one finished operation reported on Status. */
const activityOutcomeSchema = z.enum(['complete', 'partial', 'failed', 'cancelled']);

/** Resource identity and terminal state for one recent operation. */
const recentActivityShape = { id: idSchema, finishedAt: isoDateSchema, outcome: activityOutcomeSchema };

/** Individual outcomes and the rolling aggregate for automatic marker work. */
const recentActivitySchema = z.discriminatedUnion('kind', [
	z.object({ ...recentActivityShape, kind: z.literal('scan'), libraryId: idSchema }),
	z.object({ ...recentActivityShape, kind: z.literal('schedule'), channelId: idSchema.nullable() }),
	z.object({ ...recentActivityShape, kind: z.literal('marker-refresh'), item: markerActivityItemSchema }),
	z.object({
		kind: z.literal('marker-checks'),
		finishedAt: isoDateSchema,
		counts: z.object({ complete: activityCount, failed: activityCount, cancelled: activityCount }),
	}),
]);

/** Inspect current background operations and their recent outcomes without starting any work. */
export const backgroundActivitySchema = z.object({
	scans: z.array(z.object({
		id: idSchema, libraryId: idSchema, progress: scanProgressSchema,
	})),
	schedules: z.array(z.object({
		id: idSchema, channelId: idSchema.nullable(), phase: z.enum(['waiting', 'checking', 'generating']),
	})),
	markers: z.object({
		queuedCount: activityCount,
		active: z.object({ item: markerActivityItemSchema, phase: markerActivityPhaseSchema }).nullable(),
	}).nullable(),
	recent: z.array(recentActivitySchema),
});

/** Current background work and the recent outcomes shown on Status. */
export type BackgroundActivitySnapshot = z.infer<typeof backgroundActivitySchema>;

/** Minimal media identity used for a marker activity link. */
export type MarkerActivityItem = z.infer<typeof markerActivityItemSchema>;

/** Operator-facing phase of one active marker check. */
export type MarkerActivityPhase = z.infer<typeof markerActivityPhaseSchema>;

/** A completed operation or the rolling aggregate of automatic marker checks. */
export type RecentActivity = z.infer<typeof recentActivitySchema>;
