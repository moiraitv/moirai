import { channelScheduleConfigSchema } from '@moirai/shared';
import { expect, it } from 'vitest';
import { fixture } from '../semantic/fixtures.js';

it('distinguishes persisted scheduling edits from checkpoint writes and includes uncommitted failures', async () => {
	const test = await fixture(1);
	try {
		const original = test.repository.materializationInputRevision();
		expect(test.repository.materializationDeadlines()).toEqual([]);
		await test.repository.setChannelSchedule(test.channel.id, channelScheduleConfigSchema.parse({ defaultProgramId: test.source.id }));
		const assigned = test.repository.materializationInputRevision();
		expect(assigned).not.toBe(original);
		expect(test.repository.materializationDeadlines()).toEqual([{
			channelId: test.channel.id, health: null, windowEnd: null, continuationAt: null, applyAfter: null, cutover: 0,
		}]);

		test.repository.markTimelineFailed(test.channel.id, 'Fixture failure', '2026-08-22T12:00:00Z');
		expect(test.repository.materializationDeadlines()).toMatchObject([{ channelId: test.channel.id, health: 'failed' }]);
		expect(test.repository.materializationInputRevision()).toBe(assigned);
	}
	finally {
		await test.close();
	}
});
