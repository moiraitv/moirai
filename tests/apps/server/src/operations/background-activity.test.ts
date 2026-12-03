import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { LiveEvent } from '@moirai/shared';
import { backgroundActivitySchema } from '@moirai/shared/api-contracts';
import {
	BACKGROUND_ACTIVITY_HISTORY_LIMIT,
	BACKGROUND_ACTIVITY_HISTORY_MS,
	BackgroundActivity,
} from '@server/operations/background-activity.js';

it('keeps simultaneous work, coalesces notifications, and ages out individual and grouped results', () => {
	vi.useFakeTimers();
	const publish = vi.fn();
	const activity = new BackgroundActivity({ publish });
	try {
		const timestamp = new Date().toISOString();
		const item = { id: randomUUID(), libraryId: randomUUID(), title: 'Episode' };
		const scan: Extract<LiveEvent, { type: 'scan.changed' }>['data'] = {
			libraryId: item.libraryId, scanId: randomUUID(), trigger: 'manual', status: 'running',
			startedAt: timestamp, completedAt: null, discoveredCount: 0, changedCount: 0, removedCount: 0,
			issueCount: 0, affectsProgramming: false,
			progress: { phase: 'processing', processedCount: 2, totalCount: 4 },
		};

		activity.observeScan(scan);
		activity.observeSchedule({ phase: 'waiting' });
		expect(activity.snapshot().schedules).toEqual([expect.objectContaining({ channelId: null, phase: 'waiting' })]);
		activity.observeSchedule({ phase: 'checking' });
		const channelId = randomUUID();
		activity.observeSchedule({ phase: 'generating', channelId });
		activity.updateMarkers({ active: { item, phase: 'detect-credits' }, queuedCount: 3 });

		const active = backgroundActivitySchema.parse(activity.snapshot());
		expect(active.scans).toHaveLength(1);
		expect(active.scans[0]?.progress.processedCount).toBe(2);
		expect(active.schedules).toEqual([expect.objectContaining({ channelId, phase: 'generating' })]);
		expect(active.markers?.queuedCount).toBe(3);
		expect(active.recent).toEqual([]);

		activity.observeScan({ ...scan, status: 'complete', completedAt: timestamp });
		activity.observeSchedule({ phase: 'complete', channelId });
		activity.observeSchedule({ phase: 'ended' });
		activity.finishMarker(randomUUID(), item, 'cancelled', true);
		activity.finishMarker(item.id, item, 'complete', false);
		activity.finishMarker(item.id, item, 'failed', false);
		activity.updateMarkers(null);
		expect(activity.snapshot()).toMatchObject({
			scans: [], schedules: [], markers: null,
			recent: expect.arrayContaining([
				expect.objectContaining({ kind: 'scan', outcome: 'complete' }),
				expect.objectContaining({ kind: 'schedule', outcome: 'complete' }),
				expect.objectContaining({ kind: 'marker-refresh', outcome: 'cancelled' }),
				expect.objectContaining({ kind: 'marker-checks', counts: { complete: 1, failed: 1, cancelled: 0 } }),
			]),
		});
		expect(publish).not.toHaveBeenCalled();
		vi.runOnlyPendingTimers();
		expect(publish).toHaveBeenCalledExactlyOnceWith({ type: 'background-activity.changed', data: {} });
		vi.setSystemTime(Date.parse(timestamp) + BACKGROUND_ACTIVITY_HISTORY_MS - 1);
		expect(activity.snapshot().recent).toHaveLength(4);
		vi.advanceTimersByTime(1);
		expect(activity.snapshot().recent).toEqual([]);
	}
	finally {
		activity.close();
		vi.useRealTimers();
	}
});

it('keeps the newest individual outcomes without dropping the automatic aggregate', () => {
	const activity = new BackgroundActivity({ publish: () => {} });
	try {
		const item = { id: randomUUID(), libraryId: randomUUID(), title: 'Episode' };
		const earliest = randomUUID();
		activity.finishMarker(earliest, item, 'complete', true);
		for (let index = 0; index < BACKGROUND_ACTIVITY_HISTORY_LIMIT; index++) {
			activity.finishMarker(randomUUID(), item, 'complete', true);
		}
		activity.finishMarker(item.id, item, 'complete', false);
		const recent = activity.snapshot().recent;
		expect(recent).toHaveLength(BACKGROUND_ACTIVITY_HISTORY_LIMIT + 1);
		expect(recent).not.toContainEqual(expect.objectContaining({ id: earliest }));
		expect(recent).toContainEqual(expect.objectContaining({ kind: 'marker-checks' }));
	}
	finally {
		activity.close();
	}
});
