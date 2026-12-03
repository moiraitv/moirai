import type { ScheduleTemplate } from '@moirai/shared';
import type { scheduleBoundaries, scheduleSlots, scheduleTemplates } from '../db/schema.js';

/** Project a Template and its ordered slot and boundary rows into the scheduling contract. */
export function scheduleTemplateFromRows(
	template: typeof scheduleTemplates.$inferSelect,
	slots: Array<typeof scheduleSlots.$inferSelect>,
	boundaries: Array<typeof scheduleBoundaries.$inferSelect>,
): ScheduleTemplate {
	return {
		id: template.id,
		name: template.name,
		period: template.period,
		createdAt: template.createdAt,
		updatedAt: template.updatedAt,
		schedulingUpdatedAt: template.schedulingUpdatedAt ?? template.updatedAt,
		defaultFiller: template.defaultFiller ?? null,
		defaultMidRoll: template.defaultMidRoll ?? null,
		defaultPreRoll: template.defaultPreRoll ?? null,
		defaultPostRoll: template.defaultPostRoll ?? null,
		fillerTransitions: template.fillerTransitions ?? undefined,
		graphicsAssignment: template.graphicsAssignment ?? undefined,
		introCreditSkipping: template.introCreditSkipping ?? undefined,
		slots: slots.map((slot) => ({
			id: slot.id,
			startSeconds: slot.startSeconds,
			programId: slot.programId,
			stateScope: slot.stateScope,
			introCreditSkipping: slot.introCreditSkipping ?? undefined,
			skipIntro: slot.skipIntro,
			skipCredits: slot.skipCredits,
			startEligibility: slot.startEligibility,
			filler: slot.filler,
			fillerTransitions: slot.fillerTransitions ?? undefined,
			midRoll: slot.midRoll ?? { mode: 'inherit' },
			preRoll: slot.preRoll ?? { mode: 'inherit' },
			postRoll: slot.postRoll ?? { mode: 'inherit' },
			graphicsAssignment: slot.graphicsAssignment ?? undefined,
			guide: slot.guide,
		})),
		boundaries: boundaries.map((boundary) => ({
			id: boundary.id,
			leftSlotId: boundary.leftSlotId,
			rightSlotId: boundary.rightSlotId,
			targetSeconds: boundary.targetSeconds,
			policy: boundary.policy,
			maxDriftSeconds: boundary.maxDriftSeconds,
			fallback: boundary.fallback,
			earlyStartMaxDriftSeconds: boundary.earlyStartMaxDriftSeconds,
		})),
	};
}
