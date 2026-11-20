import { randomUUID } from 'node:crypto';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { channelScheduleSchema } from '@moirai/shared/api-contracts';
import type { SchedulingOverview } from '@moirai/shared';
import { api } from '@web/api.js';
import { useSchedulingStore } from '@web/stores/scheduling.js';

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.restoreAllMocks());

function schedule(channelId: string = randomUUID()) {
	return channelScheduleSchema.parse({
		channelId, defaultTemplateId: randomUUID(),
		createdAt: '2026-08-01T00:00:00Z', updatedAt: '2026-08-01T00:00:00Z',
	});
}

it('inserts or replaces a confirmed channel assignment without disturbing other schedules', async () => {
	const other = schedule();
	vi.spyOn(api, 'schedulingOverview').mockResolvedValue({
		channelSchedules: [other], programs: [], templates: [], programStatuses: [],
	});
	const store = useSchedulingStore();
	await store.load();

	const added = schedule();
	store.acceptSavedChannelSchedule(added);
	expect(store.overview?.channelSchedules).toEqual([other, added]);

	const edited = schedule(added.channelId);
	store.acceptSavedChannelSchedule(edited);
	expect(store.overview?.channelSchedules).toEqual([other, edited]);
});

it('retains the confirmed assignment across older responses and failed refreshes', async () => {
	const empty = (): SchedulingOverview => ({ channelSchedules: [], programs: [], templates: [], programStatuses: [] });
	let resolveStale!: (value: SchedulingOverview) => void;
	const stale = new Promise<SchedulingOverview>(resolve => {
		resolveStale = resolve;
	});
	const read = vi.spyOn(api, 'schedulingOverview')
		.mockResolvedValueOnce(empty())
		.mockReturnValueOnce(stale)
		.mockRejectedValueOnce(new Error('Overview temporarily unavailable'));
	const store = useSchedulingStore();
	await store.load();
	const pending = store.load();
	const saved = schedule();
	store.acceptSavedChannelSchedule(saved);
	resolveStale(empty());
	await pending;
	expect(store.overview?.channelSchedules).toEqual([saved]);

	await store.load();
	expect(store.overview?.channelSchedules).toEqual([saved]);
	const later = schedule(saved.channelId);
	read.mockResolvedValueOnce({ ...empty(), channelSchedules: [later] });
	await store.load();
	expect(store.overview?.channelSchedules).toEqual([later]);
});
