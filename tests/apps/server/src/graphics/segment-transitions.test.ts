import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Temporal } from '@js-temporal/polyfill';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { toEtvChannelConfig, toEtvPlayout } from '@moirai/ersatztv-contract';
import { SEGMENT_TRANSITION_MS, SECONDS_PER_SCHEDULING_DAY, channelCreateSchema, scheduleTemplateCreateSchema, segmentFadePresetIds, type TimelineSegment } from '@moirai/shared';
import { loadConfig } from '@server/config.js';
import { createDatabase } from '@server/db/index.js';
import { runGraphicsProcess } from '@server/graphics/assets.js';
import { graphicsExamples } from '@server/graphics/examples.js';
import { decorateGraphics } from '@server/graphics/playout.js';
import { getGraphicsSampleClip } from '@server/graphics/sample-clip.js';
import { indexSegmentTransitions, segmentTransitionTiming } from '@server/graphics/segment-transitions.js';
import { preparePlayoutGraphics } from '@server/graphics/segments.js';
import { GraphicsSnapshots } from '@server/graphics/snapshots.js';
import { readCommittedChannelScheduleSnapshot } from '@server/guide/schedule-guide.js';
import { Repository } from '@server/repository/index.js';
import { StaleSemanticDecisionError } from '@server/repository/semantic.js';

const engine = process.env.MOIRAI_TEST_GRAPHICS_ENGINE;

function span(start: number, finish: number, channelId: string, transitionEdges?: TimelineSegment['transitionEdges']): TimelineSegment {
	return {
		id: randomUUID(), channelId, templateId: randomUUID(), slotId: randomUUID(), scheduleLayerId: null, programId: null,
		mediaItemId: null, role: 'primary', title: 'Feature', playbackPath: '/feature.mkv', sourceStartSeconds: 0,
		sourceFinishSeconds: (finish - start) / 1000, truncated: false, transitionEdges,
		start: new Date(start).toISOString(), finish: new Date(finish).toISOString(),
	};
}

it.each([false, ...(engine ? [true] : [])])('keeps both sides of a committed cut, using skip choices before filler (render=%s)', async (render) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-segment-transitions-'));
	const database = createDatabase(':memory:', 'drizzle');
	try {
		const repository = new Repository(database.db);
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Transitions', video: { width: 320, height: 240 } }));
		const custom = repository.graphics.save({ name: 'Custom filler transition', yaml: graphicsExamples[0]!.yaml });
		const start = Date.parse('2026-01-01T14:00:00Z');
		const outgoing = span(start, start + 5_000, channel.id, { finish: { skip: { leave: segmentFadePresetIds.leave } } });
		const incoming = span(
			start + 5_000,
			start + 10_000,
			channel.id,
			{ start: { filler: { leave: custom.id, enter: segmentFadePresetIds.enter } } },
		);
		const items = [outgoing, incoming];
		await repository.commitMaterializedTimeline({ channelId: channel.id, windowStart: outgoing.start, windowEnd: incoming.finish,
			replaceFrom: outgoing.start, continuationAt: incoming.finish, inputFingerprint: 'test',
			baseState: [], finalState: [], issues: [], committedAt: outgoing.start,
			segments: items.map(segment => ({ segment, mediaSnapshot: null, stateDelta: [] })) });
		const committed = (await repository.listMaterializedTimelineSegments(outgoing.start, incoming.finish, channel.id)).map(record => record.segment);
		const graphics = preparePlayoutGraphics(repository.graphics, channel, committed)!;
		expect(graphics.segments.map(segment => segment.transitions)).toEqual([{ leave: segmentFadePresetIds.leave }, { enter: segmentFadePresetIds.enter }]);

		const source = path.join(root, 'white.png');
		const body = toEtvPlayout(items.map(({ id, start, finish }) => ({
			type: 'local', id, start, finish, path: source, inPointMs: null, outPointMs: null, silentAudio: true,
		}))) as { items: Array<Record<string, unknown>> };
		const files = new Map([['day.json', JSON.stringify(body)]]);
		const published = await decorateGraphics(
			root,
			graphics.presets,
			channel,
			graphics.segments,
			files,
			() => false,
			await GraphicsSnapshots.open(path.join(root, 'snapshots')),
			undefined,
			'UTC',
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			start - 1,
		);
		expect(published.issue).toBeUndefined();
		const emitted = JSON.parse(published.files.get('day.json')!).items;
		expect(emitted).toEqual(body.items.map(item => ({ ...item, graphics: expect.any(Array) })));
		const outgoingTiming = emitted[0].graphics[0].timing;
		const incomingTiming = emitted[1].graphics[0].timing;
		expect(outgoingTiming).toMatchObject({ clock: 'content', phase_offset_ms: 5_000 - SEGMENT_TRANSITION_MS, fade_ms: SEGMENT_TRANSITION_MS });
		const origin = start + 5_000 - 2 * SEGMENT_TRANSITION_MS;
		expect(incomingTiming).toMatchObject({ clock: 'wall', phase_offset_ms: origin % incomingTiming.frequency_ms, fade_ms: SEGMENT_TRANSITION_MS });
		for (const item of emitted) {
			const image = sharp(item.graphics[0].source.path);
			expect(await image.metadata()).toMatchObject({ width: 320, height: 240 });
			const pixel = await image.extract({ left: 319, top: 239, width: 1, height: 1 }).ensureAlpha().raw().toBuffer();
			expect([...pixel]).toEqual([0, 0, 0, 255]);
		}
		if (render) {
			const playout = path.join(root, 'playout');
			const output = path.join(root, 'output');
			const configFile = path.join(root, 'channel.json');
			const config = toEtvChannelConfig({ ...channel, video: { ...channel.video, accel: null } }, playout);
			(config.playout as { virtual_start: string }).virtual_start = outgoing.start;
			await mkdir(playout);
			await Promise.all([
				sharp({ create: { width: 320, height: 240, channels: 3, background: 'white' } }).png().toFile(source),
				writeFile(configFile, JSON.stringify(config)),
				writeFile(path.join(playout, `${start}_${start + 10_000}.json`), published.files.get('day.json')!),
			]);
			await runGraphicsProcess(engine!, ['run', configFile, '--output-folder', output, '--number', '1', '--troubleshoot'], { timeout: 16_000 });
			const transportStreams = (await readdir(output)).filter(file => /^live\d+\.ts$/u.test(file)).sort();
			const list = path.join(output, 'segments.txt');
			await writeFile(list, transportStreams.map(file => `file '${file}'`).join('\n'));
			const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
				'-v', 'error', '-f', 'concat', '-safe', '1', '-i', list, '-vf', 'fps=20,scale=1:1,format=gray', '-f', 'rawvideo', '-',
			], { encoding: 'buffer', timeout: 4_000 });
			const brightnessAt = (seconds: number) => stdout[Math.round(seconds * 20)]!;
			for (const seconds of [4.5, 5.5]) {
				expect(brightnessAt(seconds)).toBeGreaterThan(220);
			}
			// Transport-stream boundaries can shift samples by a frame. Check the dark trough around the cut.
			expect(Math.min(...stdout.subarray(98, 104))).toBeLessThan(65);
			expect(brightnessAt(4.85)).toBeGreaterThan(brightnessAt(4.95));
			expect(brightnessAt(5.3)).toBeGreaterThan(brightnessAt(5.2));
		}
	}
	finally {
		database.close();
		await rm(root, { recursive: true, force: true });
	}
}, 24_000);

it('renders a native-size fade at each remote item’s indexed dimensions', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-native-remote-fades-'));
	const database = createDatabase(':memory:', 'drizzle');
	try {
		const repository = new Repository(database.db);
		const channel = await repository.createChannel(channelCreateSchema.parse({
			number: '1', name: 'Native remote', video: { width: null, height: null },
		}));
		const start = Date.parse('2026-01-01T14:00:00Z');
		const edge = { finish: { skip: { leave: segmentFadePresetIds.leave } } };
		const spans = [span(start, start + 5_000, channel.id, edge), span(start + 5_000, start + 10_000, channel.id, edge)];
		const prepared = preparePlayoutGraphics(repository.graphics, channel, spans)!;
		const body = toEtvPlayout(spans.map(({ id, start, finish }) => ({
			type: 'http', id, start, finish, uri: 'http://127.0.0.1/media', inPointMs: null, outPointMs: null, silentAudio: false,
		})));
		const dimensions = [{ width: 320, height: 180, aspect: 16 / 9 }, { width: 640, height: 360, aspect: 16 / 9 }];
		const indexed = new Map(spans.map(({ id }, index) => [id, [dimensions[index]!]]));
		const result = await decorateGraphics(
			root,
			prepared.presets,
			channel,
			prepared.segments,
			new Map([['day.json', JSON.stringify(body)]]),
			() => false,
			await GraphicsSnapshots.open(path.join(root, 'snapshots')),
			undefined,
			'UTC',
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			indexed,
			undefined,
			start - 1,
		);
		expect(result.issue).toBeUndefined();
		const emitted = JSON.parse(result.files.get('day.json')!).items;
		expect(emitted).toHaveLength(2);
		for (const [index, item] of emitted.entries()) {
			expect(item.graphics).toHaveLength(1);
			const image = await sharp(item.graphics[0].source.path).metadata();
			expect({ width: image.width, height: image.height }).toEqual({ width: dimensions[index]!.width, height: dimensions[index]!.height });
		}
	}
	finally {
		database.close();
		await rm(root, { recursive: true, force: true });
	}
});

it('clips both fades on very short adjacent footage and leaves unrelated edges alone', () => {
	const first = span(1_000, 2_000, 'channel', { finish: { skip: segmentFadePresetIds } });
	const middle = span(2_000, 2_300, 'channel');
	const last = span(2_300, 3_000, 'channel', { start: { filler: segmentFadePresetIds } });
	const resolve = indexSegmentTransitions([first, middle, last]);
	expect(resolve(middle)).toEqual(segmentFadePresetIds);
	expect(segmentTransitionTiming(middle, 'enter', true, 2_000, 2_300)?.timing.fade).toBe(150);
	expect(segmentTransitionTiming(middle, 'leave', true, 2_000, 2_140)).toBeUndefined();
	expect(segmentTransitionTiming(middle, 'enter', true, 2_150, 2_300)).toBeUndefined();
	expect(resolve(first)?.enter).toBeUndefined();
	expect(resolve(last)?.leave).toBeUndefined();
});

it('lets two adjacent skip claims control their own sides of the same cut', () => {
	const outgoing = span(1_000, 2_000, 'channel', { finish: { skip: { leave: segmentFadePresetIds.leave, enter: randomUUID() } } });
	const incoming = span(2_000, 3_000, 'channel', { start: { skip: { leave: randomUUID(), enter: segmentFadePresetIds.enter } } });
	for (const segments of [[outgoing, incoming], [incoming, outgoing]]) {
		const resolve = indexSegmentTransitions(segments);
		expect(resolve(outgoing)?.leave).toBe(segmentFadePresetIds.leave);
		expect(resolve(incoming)?.enter).toBe(segmentFadePresetIds.enter);
	}
});

it.each([false, true])('honors explicit None over a neighboring skip preset with filler=%s', withFiller => {
	const outgoing = span(1_000, 2_000, 'channel', { finish: {
		skip: { leave: null, enter: randomUUID() },
		...(withFiller && { filler: segmentFadePresetIds }),
	} });
	const incoming = span(2_000, 3_000, 'channel', { start: { skip: { leave: randomUUID(), enter: null } } });
	for (const segments of [[outgoing, incoming], [incoming, outgoing]]) {
		const resolve = indexSegmentTransitions(segments);
		expect(resolve(outgoing)?.leave).toBe(withFiller ? segmentFadePresetIds.leave : undefined);
		expect(resolve(incoming)?.enter).toBe(withFiller ? segmentFadePresetIds.enter : undefined);
	}
});

it('keeps the preceding cut when playout prepares a new calendar day', async () => {
	const database = createDatabase(':memory:', 'drizzle');
	try {
		const repository = new Repository(database.db);
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Midnight transitions' }));
		const slotId = randomUUID();
		const template = await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
			name: 'Midnight schedule', slots: [{ id: slotId, startSeconds: 0, programId: null, filler: { mode: 'disabled' } }],
			boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId, targetSeconds: SECONDS_PER_SCHEDULING_DAY }],
		}));
		await repository.setChannelSchedule(channel.id, { defaultTemplateId: template.id, layers: [], defaultFiller: null });
		const date = Temporal.Now.plainDateISO('UTC');
		const cut = date.toZonedDateTime('UTC').epochMilliseconds;
		const outgoing = span(cut - 1_000, cut, channel.id, { finish: { skip: { enter: segmentFadePresetIds.enter } } });
		const incoming = span(cut, cut + 1_000, channel.id);
		await repository.commitMaterializedTimeline({ channelId: channel.id, windowStart: outgoing.start, windowEnd: incoming.finish,
			replaceFrom: outgoing.start, continuationAt: incoming.finish, inputFingerprint: 'midnight-cut',
			baseState: [], finalState: [], issues: [], committedAt: outgoing.start,
			segments: [outgoing, incoming].map(segment => ({ segment, mediaSnapshot: null, stateDelta: [] })) });
		const { guide } = await readCommittedChannelScheduleSnapshot(repository, 'UTC', channel.id, date.toString(), 1, 1, { start: cut, finish: cut + 1_000 });
		const graphics = preparePlayoutGraphics(repository.graphics, channel, guide.channels[0]!.preview.segments);
		expect(graphics?.segments.find(segment => segment.id === incoming.id)?.transitions?.enter).toBe(segmentFadePresetIds.enter);
	}
	finally {
		database.close();
	}
});

it('persists authored transitions and protects presets assigned before materialization', async () => {
	const database = createDatabase(':memory:', 'drizzle');
	try {
		const repository = new Repository(database.db);
		const custom = repository.graphics.save({ name: 'Custom transition', yaml: graphicsExamples[0]!.yaml });
		const slotId = randomUUID();
		const input = scheduleTemplateCreateSchema.parse({
			name: 'Transition choices',
			introCreditSkipping: { intro: 'skip', transitions: { enter: segmentFadePresetIds.enter, leave: custom.id } },
			slots: [{ id: slotId, startSeconds: 0, programId: null, filler: { mode: 'disabled' }, fillerTransitions: { enter: custom.id },
				introCreditSkipping: { transitions: { enter: null } } }],
			boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId, targetSeconds: SECONDS_PER_SCHEDULING_DAY }],
		});
		const template = await repository.createScheduleTemplate(input);
		const saved = await repository.getScheduleTemplate(template.id);
		expect(saved?.introCreditSkipping).toEqual(input.introCreditSkipping);
		expect(saved?.slots[0]?.introCreditSkipping).toEqual(input.slots[0]?.introCreditSkipping);
		expect(saved?.slots[0]?.fillerTransitions).toEqual(input.slots[0]?.fillerTransitions);
		expect(() => repository.graphics.delete(custom.id)).toThrow(/Assigned/);
		await expect(repository.updateScheduleTemplate(template.id, { introCreditSkipping: { transitions: { enter: segmentFadePresetIds.leave } } }))
			.rejects.toThrow(/matching segment edge/);
	}
	finally {
		database.close();
	}
});

it('preserves filler defaults on legacy saves and protects their referenced graphics', async () => {
	const database = createDatabase(':memory:', 'drizzle');
	try {
		const repository = new Repository(database.db);
		const [templatePreset, schedulePreset, fallbackPreset] = ['Template', 'Schedule', 'Fallback']
			.map(scope => repository.graphics.save({ name: `${scope} cut`, yaml: graphicsExamples[0]!.yaml }));
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Filler transitions' }));
		const slotId = randomUUID();
		const template = await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
			name: 'Filler defaults', fillerTransitions: { leave: templatePreset!.id },
			slots: [{ id: slotId, startSeconds: 0, programId: null, filler: { mode: 'disabled' }, fillerTransitions: { leave: null, enter: null } }],
			boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId, targetSeconds: SECONDS_PER_SCHEDULING_DAY }],
		}));
		const schedule = { defaultTemplateId: template.id, layers: [], defaultFiller: null };
		await repository.setChannelSchedule(channel.id, { ...schedule, fillerTransitions: { enter: schedulePreset!.id },
			fallbackFillerTransitions: { enter: fallbackPreset!.id } });
		const savedSchedule = await repository.setChannelSchedule(channel.id, schedule);
		expect(savedSchedule?.fillerTransitions).toEqual({ enter: schedulePreset!.id });
		expect(savedSchedule?.fallbackFillerTransitions).toEqual({ enter: fallbackPreset!.id });
		const savedTemplate = await repository.updateScheduleTemplate(template.id, { name: 'Renamed defaults' });
		expect(savedTemplate?.fillerTransitions).toEqual({ leave: templatePreset!.id });
		expect(savedTemplate?.slots[0]?.fillerTransitions).toEqual({ leave: null, enter: null });
		for (const preset of [templatePreset!, schedulePreset!, fallbackPreset!]) {
			expect(() => repository.graphics.delete(preset.id)).toThrow(/Assigned/u);
		}

		const cleared = await repository.updateScheduleTemplate(template.id, { fillerTransitions: {}, slots: [{ ...template.slots[0]!, fillerTransitions: {} }] });
		expect(cleared?.fillerTransitions).toBeUndefined();
		expect(cleared?.slots[0]?.fillerTransitions).toBeUndefined();
		const clearedSchedule = await repository.setChannelSchedule(channel.id, { ...schedule, fillerTransitions: {}, fallbackFillerTransitions: {} });
		expect(clearedSchedule?.fillerTransitions).toBeUndefined();
		expect(clearedSchedule?.fallbackFillerTransitions).toBeUndefined();
		for (const preset of [templatePreset!, schedulePreset!, fallbackPreset!]) {
			repository.graphics.delete(preset.id);
		}
	}
	finally {
		database.close();
	}
});

it('retains an unassigned preset until the last committed transition finishes', async () => {
	const database = createDatabase(':memory:', 'drizzle');
	const cut = Date.now() + 5_000;
	const clock = vi.spyOn(Date, 'now').mockReturnValue(cut - 1_000);
	try {
		const repository = new Repository(database.db);
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Transition preservation' }));
		const custom = repository.graphics.save({ name: 'Custom committed transition', yaml: graphicsExamples[0]!.yaml });
		const outgoing = span(cut - 1_000, cut, channel.id, { finish: { skip: { enter: custom.id } } });
		const incoming = span(cut, cut + 1_000, channel.id);
		await repository.commitMaterializedTimeline({ channelId: channel.id, windowStart: outgoing.start, windowEnd: incoming.finish,
			replaceFrom: outgoing.start, continuationAt: incoming.finish, inputFingerprint: 'previous-config',
			baseState: [], finalState: [], issues: [], committedAt: new Date().toISOString(),
			segments: [outgoing, incoming].map(segment => ({ segment, mediaSnapshot: null, stateDelta: [] })) });
		expect(() => repository.graphics.delete(custom.id)).toThrow(/committed transitions/u);

		clock.mockReturnValue(cut + 1);
		expect(() => repository.graphics.delete(custom.id)).toThrow(/committed transitions/u);
		expect(repository.graphics.get(custom.id)).toMatchObject({ id: custom.id });

		clock.mockReturnValue(cut + SEGMENT_TRANSITION_MS);
		repository.graphics.delete(custom.id);
		expect(repository.graphics.get(custom.id)).toBeUndefined();
	}
	finally {
		clock.mockRestore();
		database.close();
	}
});

it('rejects a proposed timeline if its transition preset was deleted after generation', async () => {
	const database = createDatabase(':memory:', 'drizzle');
	try {
		const repository = new Repository(database.db);
		const custom = repository.graphics.save({ name: 'Pending transition', yaml: graphicsExamples[0]!.yaml });
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Concurrent transition edits',
			introCreditSkipping: { intro: 'skip', transitions: { leave: custom.id } } }));
		const start = Date.parse('2026-01-01T14:00:00Z');
		const original = span(start, start + 5_000, channel.id);
		const outgoing = span(start, start + 2_000, channel.id, { finish: { skip: channel.introCreditSkipping!.transitions } });
		const incoming = span(start + 2_000, start + 5_000, channel.id);
		const record = (segment: TimelineSegment) => ({ segment, mediaSnapshot: null, stateDelta: [] });
		const commit = { channelId: channel.id, windowStart: original.start, windowEnd: original.finish,
			replaceFrom: original.start, continuationAt: original.finish, inputFingerprint: 'previous-config',
			baseState: [], finalState: [], issues: [], committedAt: original.start, segments: [record(original)] };
		repository.commitMaterializedTimeline(commit);

		await repository.updateChannel(channel.id, { introCreditSkipping: { intro: 'skip', transitions: { leave: segmentFadePresetIds.leave } } });
		repository.graphics.delete(custom.id);

		const proposal = { ...commit, inputFingerprint: 'next-config', segments: [record(outgoing), record(incoming)] };
		expect(() => repository.commitMaterializedTimeline(proposal)).toThrow(StaleSemanticDecisionError);
		expect((await repository.getTimelineMaterialization(channel.id))?.inputFingerprint).toBe('previous-config');
		const read = async () => (await repository.listMaterializedTimelineSegments(original.start, original.finish, channel.id))
			.map(({ segment }) => segment);
		expect((await read()).map(segment => segment.id)).toEqual([original.id]);

		outgoing.transitionEdges = { finish: { skip: { leave: segmentFadePresetIds.leave } } };
		repository.commitMaterializedTimeline(proposal);
		const committed = await read();
		expect(committed.map(segment => segment.id)).toEqual([outgoing.id, incoming.id]);
		expect(indexSegmentTransitions(committed)(committed[0]!)).toMatchObject({ leave: segmentFadePresetIds.leave });
	}
	finally {
		database.close();
	}
});

it.skipIf(!engine)('previews each bundled fade in its actual direction', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-transition-preview-'));
	const database = createDatabase(':memory:', 'drizzle');
	try {
		const repository = new Repository(database.db);
		const config = loadConfig({ dataDir: root, playbackEnginePath: engine! });
		for (const edge of ['enter', 'leave'] as const) {
			const preset = repository.graphics.get(segmentFadePresetIds[edge])!;
			const file = path.join(root, `${edge}.mp4`);
			await writeFile(file, await getGraphicsSampleClip(config, repository, preset));
			const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
				'-v', 'error', '-i', file, '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-',
			], { encoding: 'buffer', timeout: 4_000 });
			const darkEnd = edge === 'enter' ? stdout.subarray(0, 3) : stdout.subarray(-4);
			const brightEnd = edge === 'enter' ? stdout.subarray(-4) : stdout.subarray(0, 3);
			expect(Math.max(...brightEnd), edge).toBeGreaterThan(Math.min(...darkEnd) + 55);
		}
	}
	finally {
		database.close();
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);
