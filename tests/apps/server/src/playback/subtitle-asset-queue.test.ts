import { setImmediate as immediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { SubtitleAssetDeferredError, SubtitleAssetQueue } from '@server/playback/subtitle-asset-queue.js';

it('skips expired queued assets and advances to an airing that can still use its asset', async () => {
	const ready = vi.fn();
	const queue = new SubtitleAssetQueue(ready);
	const now = 10_000;
	const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
	let release!: (value: string) => void;
	const gate = new Promise<string>(resolve => {
		release = resolve;
	});
	const active = vi.fn(() => gate);
	const expired = vi.fn(async () => 'expired');
	const obsoleteWork = vi.fn(async () => 'old');
	const futureWork = vi.fn(async () => 'future');
	const immediateWork = vi.fn(async () => 'next');
	try {
		await expect(queue.at('channel', now, now + 20_000, () => 0)('active', active)).rejects.toBeInstanceOf(SubtitleAssetDeferredError);
		await immediate();
		expect(active).toHaveBeenCalledOnce();
		await expect(queue.at('channel', now + 1, now + 1_000, () => 0)('expired', expired))
			.rejects.toBeInstanceOf(SubtitleAssetDeferredError);
		await expect(queue.at('channel', now + 2, now + 1_000, () => 0)('shared', obsoleteWork))
			.rejects.toBeInstanceOf(SubtitleAssetDeferredError);
		await expect(queue.at('channel', now + 2_000, now + 3_000, () => 0)('shared', futureWork))
			.rejects.toBeInstanceOf(SubtitleAssetDeferredError);
		await expect(queue.at('channel', now + 1_600, now + 1_900, () => 0)('earlier', immediateWork))
			.rejects.toBeInstanceOf(SubtitleAssetDeferredError);

		clock.mockReturnValue(now + 1_500);
		release('completed');
		await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(3));
		expect(expired).not.toHaveBeenCalled();
		expect(obsoleteWork).not.toHaveBeenCalled();
		expect(futureWork).toHaveBeenCalledOnce();
		expect(immediateWork).toHaveBeenCalledBefore(futureWork);
	}
	finally {
		release('completed');
		await queue.close();
		clock.mockRestore();
	}
});
