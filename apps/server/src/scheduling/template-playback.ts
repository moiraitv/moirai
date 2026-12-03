import { normalizeIntroCreditSkipping, normalizeSegmentTransitions, slotIntroCreditSkipping, type ScheduleTemplateCreate, type ScheduleTemplate } from '@moirai/shared';

/** Remove presentation settings and omit inherited transition pairs to preserve existing scheduling hashes. */
export function templatePlaybackInput<T extends ScheduleTemplateCreate>(template: T): T {
	const { schedulingUpdatedAt, introCreditSkipping, fillerTransitions, ...value } = template as T & Partial<ScheduleTemplate>;
	const templateSkipping = normalizeIntroCreditSkipping(introCreditSkipping);
	const templateTransitions = normalizeSegmentTransitions(fillerTransitions);
	return {
		...value,
		...(schedulingUpdatedAt ? { updatedAt: schedulingUpdatedAt } : {}),
		...(templateSkipping ? { introCreditSkipping: templateSkipping } : {}),
		...(templateTransitions ? { fillerTransitions: templateTransitions } : {}),
		slots: template.slots.map(({ guide: _guide, skipIntro, skipCredits, introCreditSkipping: policy, fillerTransitions: slotTransitions, ...slot }) => {
			void _guide;
			const skipping = slotIntroCreditSkipping({ skipIntro, skipCredits, introCreditSkipping: policy });
			const play = normalizeIntroCreditSkipping({
				intro: skipping?.intro === 'play' ? 'play' : undefined,
				credits: skipping?.credits === 'play' ? 'play' : undefined,
				transitions: skipping?.transitions,
			});
			const transitions = normalizeSegmentTransitions(slotTransitions);
			return {
				...slot,
				...(skipping?.intro === 'skip' ? { skipIntro: true } : {}),
				...(skipping?.credits === 'skip' ? { skipCredits: true } : {}),
				...(play ? { introCreditSkipping: play } : {}),
				...(transitions ? { fillerTransitions: transitions } : {}),
			};
		}),
	} as T;
}
