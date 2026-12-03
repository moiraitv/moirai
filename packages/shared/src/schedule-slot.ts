import { z } from 'zod';
import { graphicsAssignmentSchema, segmentTransitionsSchema } from './graphics.js';
import { introCreditSkippingSchema } from './intro-credit-markers.js';
import { SECONDS_PER_SCHEDULING_DAY } from './time.js';
import { slotFillerAssignmentSchema } from './filler-presets.js';
import { slotFillerSchema } from './filler.js';
import { slotMidRollSchema } from './mid-roll.js';
import { slotGuideSchema } from './guide.js';

/** Validate the start eligibility contract at runtime. */
export const startEligibilitySchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('require-fit') }),
	z.object({ type: z.literal('allow-truncate') }),
	z.object({ type: z.literal('allow-overrun') }),
	z.object({
		type: z.literal('within-drift'),
		maxDriftSeconds: z.number().int().min(0).max(SECONDS_PER_SCHEDULING_DAY),
	}),
]);
/** Shared wire contract for start eligibility. */
export type StartEligibility = z.infer<typeof startEligibilitySchema>;

/** Validate the schedule slot contract at runtime. */
export const scheduleSlotSchema = z
	.object({
		id: z.uuid(),
		startSeconds: z
			.number()
			.int()
			.min(0)
			.max(SECONDS_PER_SCHEDULING_DAY - 1),
		programId: z.uuid().nullable(),
		graphicsAssignment: graphicsAssignmentSchema.optional(),
		introCreditSkipping: introCreditSkippingSchema.optional()
			.describe('Omit transitions on an existing slot to retain its choices. Send an empty transitions object to inherit both edges.'),
		fillerTransitions: segmentTransitionsSchema.optional()
			.describe('Omit on an existing slot to retain its filler transitions. Send an empty object to inherit both sides.'),
		stateScope: z.enum(['persistent', 'occurrence']).default('persistent'),
		skipIntro: z.boolean().optional().describe('Legacy slot flag. Prefer introCreditSkipping.intro.'),
		skipCredits: z.boolean().optional().describe('Legacy slot flag. Prefer introCreditSkipping.credits.'),
		guide: slotGuideSchema.optional(),
		startEligibility: startEligibilitySchema.default({ type: 'require-fit' }),
		filler: slotFillerSchema.default({ mode: 'inherit' }),
		midRoll: slotMidRollSchema.optional(),
		preRoll: slotFillerAssignmentSchema.optional(), postRoll: slotFillerAssignmentSchema.optional(),
	})
	.superRefine((slot, context) => {
		for (const kind of ['preRoll', 'midRoll', 'postRoll'] as const) {
			if (slot.programId === null && slot[kind]?.mode === 'configured') {
				context.addIssue({ code: 'custom', path: [kind], message: 'A no-program slot cannot configure item filler' });
			}
		}
		if (slot.programId === null && slot.filler.mode !== 'disabled') {
			context.addIssue({
				code: 'custom',
				path: ['filler'],
				message: 'A no-program slot must disable slot filler',
			});
		}
	});
/** Shared wire contract for schedule slot. */
export type ScheduleSlot = z.infer<typeof scheduleSlotSchema>;
