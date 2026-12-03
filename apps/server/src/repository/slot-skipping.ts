import { normalizeIntroCreditSkipping, normalizeSegmentTransitions, slotIntroCreditSkipping, type ScheduleSlot } from '@moirai/shared';

/** Preserve omitted transition pairs and interpret older flag edits against the saved choices. */
export function normalizeSlotSkipping(slot: ScheduleSlot, previous?: ScheduleSlot): ScheduleSlot {
	const saved = previous ? slotIntroCreditSkipping(previous) : undefined;
	const intro = slot.skipIntro === undefined || slot.skipIntro === (saved?.intro === 'skip')
		? saved?.intro : slot.skipIntro ? 'skip' : undefined;
	const credits = slot.skipCredits === undefined || slot.skipCredits === (saved?.credits === 'skip')
		? saved?.credits : slot.skipCredits ? 'skip' : undefined;
	const policy = slot.introCreditSkipping ?? { intro, credits };
	const introCreditSkipping = normalizeIntroCreditSkipping({ ...policy, transitions: slot.introCreditSkipping?.transitions ?? saved?.transitions });
	const fillerTransitions = normalizeSegmentTransitions(slot.fillerTransitions ?? previous?.fillerTransitions);
	return { ...slot, introCreditSkipping, fillerTransitions, skipIntro: introCreditSkipping?.intro === 'skip',
		skipCredits: introCreditSkipping?.credits === 'skip' };
}
