import { expect, it } from 'vitest';
import type { SchedulingProgramStatus } from '@moirai/shared';
import { programUnavailableTooltip } from '@web/components/programs/program-catalog';

it('only reports unavailable counts for completed previews with a positive deficit', () => {
	const status: SchedulingProgramStatus = { programId: 'a', health: 'ready', sourceLabel: '', indexedItemCount: 10, availableItemCount: 8, previewItems: [] };
	expect(programUnavailableTooltip(status)).toBe('2 unavailable');
	expect(programUnavailableTooltip({ ...status, availableItemCount: 10 })).toBeUndefined();
	expect(programUnavailableTooltip({ ...status, previewPending: true })).toBeUndefined();
});
