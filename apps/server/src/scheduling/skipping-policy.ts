import { eligibleSequenceEntries, slotIntroCreditSkipping, type ChannelScheduleConfig, type IntroCreditSkipping,
	type ScheduleSlot, type ScheduleTemplate, type SchedulingProgram, type SegmentTransitions } from '@moirai/shared';

/** Effective decisions for the two independently skippable segments. */
export interface EffectiveIntroCreditSkipping { intro: boolean; credits: boolean; transitions?: SegmentTransitions }

/** Play both sections when no applicable scope requests skipping. */
export const DEFAULT_INTRO_CREDIT_SKIPPING: EffectiveIntroCreditSkipping = { intro: false, credits: false };

/** Apply one scope, leaving omitted and inherited choices to the preceding scope. */
export function applyIntroCreditSkipping(
	inherited: EffectiveIntroCreditSkipping,
	policy?: IntroCreditSkipping,
): EffectiveIntroCreditSkipping {
	if (!policy) {
		return inherited;
	}
	const { leave = inherited.transitions?.leave, enter = inherited.transitions?.enter } = policy.transitions ?? {};
	return {
		intro: policy.intro === 'skip' || ((policy.intro === undefined || policy.intro === 'inherit') && inherited.intro),
		credits: policy.credits === 'skip' || ((policy.credits === undefined || policy.credits === 'inherit') && inherited.credits),
		...(leave !== undefined || enter !== undefined ? { transitions: { leave, enter } } : {}),
	};
}

/** Resolve the actual Program path before applying its placement-specific slot. */
export function resolveAiringSkipping(
	base: EffectiveIntroCreditSkipping,
	programs: ReadonlyMap<string, SchedulingProgram>,
	ancestry: readonly string[],
	slot: ScheduleSlot,
): EffectiveIntroCreditSkipping {
	const selected = ancestry.reduce((policy, id) => applyIntroCreditSkipping(policy, programs.get(id)?.config.introCreditSkipping), base);
	return applyIntroCreditSkipping(selected, slotIntroCreditSkipping(slot));
}

/** Determine whether assigned, reachable primary programming can use markers at all. */
export function scheduleUsesMarkers(
	schedule: Pick<ChannelScheduleConfig, 'defaultTemplateId' | 'layers' | 'introCreditSkipping'>,
	templates: ScheduleTemplate[],
	programs: SchedulingProgram[],
	channel?: IntroCreditSkipping,
): boolean {
	const ids = new Set([schedule.defaultTemplateId, ...schedule.layers.map(layer => layer.templateId)]);
	const selected = templates.filter(template => ids.has(template.id));
	const schedulePolicy = applyIntroCreditSkipping(applyIntroCreditSkipping(DEFAULT_INTRO_CREDIT_SKIPPING, channel), schedule.introCreditSkipping);
	const byId = new Map(programs.map(program => [program.id, program]));
	const memo = new Map<string, boolean>();

	/** Walk playable Sequence branches, memoizing by incoming choices and slot overrides. */
	function canSkip(id: string, inherited: EffectiveIntroCreditSkipping, slot?: IntroCreditSkipping): boolean {
		const config = byId.get(id)?.config;
		if (!config || config.type === 'external-media') {
			return false;
		}
		const effective = applyIntroCreditSkipping(inherited, config.introCreditSkipping);
		if (config.type !== 'sequence') {
			const placed = applyIntroCreditSkipping(effective, slot);
			return placed.intro || placed.credits;
		}
		const key = JSON.stringify([id, effective.intro, effective.credits, slot?.intro, slot?.credits]);
		const known = memo.get(key);
		if (known !== undefined) {
			return known;
		}
		memo.set(key, false);
		const reachable = eligibleSequenceEntries(config).some(entry => canSkip(entry.programId, effective, slot));
		memo.set(key, reachable);
		return reachable;
	}

	return selected.some(template => {
		const base = applyIntroCreditSkipping(schedulePolicy, template.introCreditSkipping);
		return template.slots.some(slot => slot.programId && canSkip(slot.programId, base, slotIntroCreditSkipping(slot)));
	});
}
