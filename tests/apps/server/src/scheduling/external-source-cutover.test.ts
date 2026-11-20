import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { channelCreateSchema, channelScheduleConfigSchema, scheduleTemplateCreateSchema, SECONDS_PER_SCHEDULING_DAY } from '@moirai/shared';
import { createDatabase } from '@server/db/index.js';
import { Repository } from '@server/repository/index.js';
import { applyMaterializationWrite, type MaterializationWriter } from '@server/scheduling/materialization-writes.js';
import { TimelineMaterializer } from '@server/scheduling/timeline-materializer.js';

it('cuts over an on-air source and keeps an unrelated airing on a channel that uses the source later', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-08-22T00:15:00Z'));
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	try {
		const repository = new Repository(database.db);
		const camera = await repository.createProgram({
			name: 'Camera', config: { type: 'external-media', sourceType: 'rtsp-live' }, metadata: { title: 'Harbor' },
		}, 'rtsp://camera.example/live');
		const other = await repository.createProgram({
			name: 'Other feed', config: { type: 'external-media', sourceType: 'hls-live' },
		}, 'https://other.example/live.m3u8');
		const direct = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Direct' }));
		const layered = await repository.createChannel(channelCreateSchema.parse({ number: '2', name: 'Template' }));
		const unaffected = await repository.createChannel(channelCreateSchema.parse({ number: '3', name: 'Other' }));
		const slots = [{
			id: randomUUID(), startSeconds: 0, programId: other.id,
		}, {
			id: randomUUID(), startSeconds: 3600, programId: camera.id,
		}];
		const template = await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
			name: 'Camera later', period: 'day',
			slots: slots.map(slot => ({ ...slot, stateScope: 'persistent', startEligibility: { type: 'require-fit' }, filler: { mode: 'inherit' } })),
			boundaries: slots.map((slot, index) => {
				const next = slots[index + 1];
				return { id: randomUUID(), leftSlotId: slot.id, rightSlotId: (next ?? slots[0]!).id,
					targetSeconds: next?.startSeconds ?? SECONDS_PER_SCHEDULING_DAY, policy: 'hard', fallback: 'reject-start' };
			}),
		}));
		await repository.setChannelSchedule(direct.id, channelScheduleConfigSchema.parse({ defaultProgramId: camera.id }));
		await repository.setChannelSchedule(layered.id, channelScheduleConfigSchema.parse({ defaultTemplateId: template.id }));
		await repository.setChannelSchedule(unaffected.id, channelScheduleConfigSchema.parse({ defaultProgramId: other.id }));
		const publish = vi.fn();
		let staleProposal: Parameters<Repository['commitMaterializedTimeline']>[0] | undefined;
		const write: MaterializationWriter = async command => {
			if (command.kind === 'commit' && command.input.channelId === direct.id) {
				staleProposal = command.input;
			}
			await applyMaterializationWrite(repository, command);
		};
		const initial = new TimelineMaterializer(repository, { publish }, 'UTC', undefined, write, 1);
		await initial.runNow();

		const cut = '2026-08-22T00:30:00.250Z';
		const after = '2026-08-22T01:05:00Z';
		const before = '2026-08-22T00:29:00Z';
		const previous = (await repository.listCurrentPlaybackSegments(before, [layered.id]))[0]?.segment;
		const unrelated = await repository.getTimelineMaterialization(unaffected.id);
		vi.setSystemTime(new Date(cut));
		repository.markTimelinePending([layered.id], '2026-08-23T00:00:00Z', cut);
		const replacement = { type: 'external-media', sourceType: 'hls-live' } as const;
		expect(await repository.updateProgram(camera.id, { config: replacement }, 'https://camera.example/live.m3u8'))
			.toMatchObject({ id: camera.id, createdAt: camera.createdAt, config: replacement, metadata: camera.metadata });
		expect(new Set(repository.listExternalSourceCutovers().map(request => request.channelId))).toEqual(new Set([direct.id, layered.id]));
		expect(() => repository.commitMaterializedTimeline(staleProposal!)).toThrow(/external source changed/i);

		// A fresh reconciler consumes durable requests without an in-memory edit notification.
		const materializer = new TimelineMaterializer(repository, { publish }, 'UTC', undefined, undefined, 1);
		await materializer.runNow();
		expect(repository.listExternalSourceCutovers()).toEqual([]);
		const [old] = await repository.listCurrentPlaybackSegments(before, [direct.id]);
		const [current] = await repository.listCurrentPlaybackSegments(cut, [direct.id]);
		expect(old?.segment.externalSourceType).toBe('rtsp-live');
		expect(current?.segment).toMatchObject({ externalSourceType: 'hls-live', programId: camera.id });
		expect(Date.parse(old!.segment.finish)).toBe(Date.parse(cut));
		expect(Date.parse(current!.segment.start)).toBe(Date.parse(cut));
		expect((await repository.listCurrentPlaybackSegments(cut, [layered.id]))[0]?.segment).toEqual(previous);
		expect((await repository.listCurrentPlaybackSegments(after, [layered.id]))[0]?.segment)
			.toMatchObject({ externalSourceType: 'hls-live', programId: camera.id });
		expect(await repository.getTimelineMaterialization(unaffected.id)).toEqual(unrelated);
		expect(await repository.getChannelSchedule(direct.id)).toMatchObject({ defaultProgramId: camera.id });
		expect(await repository.getScheduleTemplate(template.id)).toMatchObject({ slots: [{ programId: other.id }, { programId: camera.id }] });
		expect(publish).toHaveBeenCalledWith({ type: 'timeline.changed', data: { channelId: direct.id, status: 'ready', sourceTypeCutover: true } });
		expect(publish).toHaveBeenCalledWith({ type: 'timeline.changed', data: { channelId: layered.id, status: 'ready', sourceTypeCutover: true } });
	}
	finally {
		database.close();
		vi.useRealTimers();
	}
});
