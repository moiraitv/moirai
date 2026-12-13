import { graphicsPresets, materializedTimelineSegments } from '@server/db/schema.js';
import { graphicsContextKey, prepareGraphicsContexts } from '@server/graphics/context.js';
import { graphicsPreparationBudget, preparePlayoutGraphicsLabels } from '@server/graphics/segments.js';
import type { GraphicsClock } from '@server/graphics/clock.js';
import { resolveGraphicsPreviewPosition } from '@server/graphics/preview-context.js';
import { buildXmltv } from '@server/guide/epg.js';
import { getGraphicsSampleClip } from '@server/graphics/sample-clip.js';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import Database from 'better-sqlite3';
import { BUILTIN_GUIDE_TEMPLATE, channelCreateSchema, channelScheduleConfigSchema, graphicsSampleStart, graphicsShapeSvg, MAX_GRAPHICS_GRADIENT_STOPS, programCreateSchema, remotePlaybackReference, resolveGraphicsGeometry, sampleWeatherView, scheduleTemplateCreateSchema, SECONDS_PER_SCHEDULING_DAY, weatherGraphicLayout, XMLTV_EPG_DAYS, type GraphicsDocument, type GraphicsLayer, type SchedulableMedia, type TimelineSegment } from '@moirai/shared';
import { ETV_PLAYOUT_VERSION, toEtvPlayout } from '@moirai/ersatztv-contract';
import { graphicsAnchoredOpacity, graphicsAnchoredStart, graphicsMarkerAnchors, graphicsPreviewContextQuerySchema, graphicsPreviewContextSchema, graphicsPreviewSchema, graphicsSampleFrame, graphicsSampleTiming, segmentFadePresetIds } from '@moirai/shared';
import { Temporal } from '@js-temporal/polyfill';
import { applyNextMigration, readMigrationJournal } from '@server/db/migrations.js';
import { createDatabase } from '@server/db/index.js';
import { Repository } from '@server/repository/index.js';
import { loadConfig } from '@server/config.js';
import { graphicsAssetPath, graphicsFolder, publishGraphicsFile, removeGraphicsOriginal, runGraphicsProcess, storeGraphicsAsset } from '@server/graphics/assets.js';
import { GRAPHICS_SNAPSHOT_LIMIT, GraphicsSnapshotBusyError, GraphicsSnapshots } from '@server/graphics/snapshots.js';
import { graphicsFontFamily } from '@server/graphics/font-family.js';
import { graphicsExamples, exampleGraphicsAssets } from '@server/graphics/examples.js';
import { parseGraphics } from '@server/graphics/document.js';
import { resolveGraphicsPresets, selectGraphicsSegments } from '@server/graphics/segments.js';
import { graphicsPresetIds } from '@server/graphics/segments.js';
import { indexGraphicsTiming } from '@server/graphics/timing-bounds.js';
import { decorateGraphics } from '@server/graphics/playout.js';
import { openGraphicsWeather, type GraphicsWeather } from '@server/graphics/weather.js';
import { graphicsPreviewExecutable, graphicsPreviewOpacity, renderGraphicsPreview, renderGraphicsSampleClip } from '@server/graphics/preview.js';
import * as weatherArtwork from '@server/graphics/weather-art.js';
import { createBoundedLiquid } from '@server/liquid-template.js';
import { prepareMediaStreams } from '@server/playback/audio-selection.js';
import { MIN_PLAYOUT_DAYS, playoutItems } from '@server/playback/playout-output.js';
import { externalFileRevision, verifyExternalMediaWorkerUrl } from '@server/playback/external-media-reference.js';
import { transformedGraphics } from '@server/graphics/transforms.js';
import * as graphicsRendering from '@server/graphics/render.js';
import { graphicsContexts, graphicsTiming, MAX_GRAPHICS_APPEARANCES, prepareGraphicsLayer, sampleGraphicsContext } from '@server/graphics/render.js';
import { weatherAppearance, weatherOpacity } from '@server/weather/demand.js';

/** Keep geometry fixtures independent of protected preset designs. */
const shapedFixture = parseGraphics(JSON.stringify({ version: 1, layers: [{
	id: randomUUID(), kind: 'shape', anchor: 'bottom_left', horizontalMargin: 4, verticalMargin: 5, opacity: 70,
	withinSource: true, timing: { mode: 'always' }, width: 34,
	shape: { primitive: 'roundedRectangle', width: 652, height: 110, radius: 18, fill: '#103C36', stroke: '#8DE7FF', strokeWidth: 2 },
}, {
	id: randomUUID(), kind: 'text', anchor: 'bottom_left', horizontalMargin: 5, verticalMargin: 7, opacity: 100,
	withinSource: true, timing: { mode: 'always' }, text: '{{ next.title | default: "Schedule to be announced" }}',
	style: { size: 42, color: '#FFFFFF' },
}] }));

/** Run the graphics repository against the actual migrations and isolated managed files. */
async function fixture() {
	const root = await mkdtemp(path.join(os.tmpdir(), 'moirai-graphics-test-'));
	const database = createDatabase(':memory:', 'drizzle');
	return {
		root,
		db: database.db,
		repository: new Repository(database.db),
		async close() {
			database.close();
			await rm(root, { recursive: true, force: true });
		},
	};
}

/** Make committed primary and roll segments for the graphics preparation boundary. */
function segment(start: number, finish: number, overrides: Partial<TimelineSegment> = {}): TimelineSegment {
	return {
		id: randomUUID(), channelId: randomUUID(), scheduleLayerId: null, templateId: randomUUID(), slotId: randomUUID(),
		role: 'primary', programId: null, mediaItemId: null, title: 'Main Feature', playbackPath: '/media/feature.mp4',
		start: new Date(start).toISOString(), finish: new Date(finish).toISOString(),
		sourceStartSeconds: 0, sourceFinishSeconds: null, truncated: false, ...overrides,
	};
}

it.each(['item-end', 'slot-end'] as const)('samples a visible gallery frame for a clipped %s appearance', anchor => {
	const timing = { mode: 'once', anchor, phase: 1000, fade: 1000, hold: 6000 } as const;
	const at = graphicsSampleFrame(timing)!;
	expect(graphicsAnchoredOpacity(timing, graphicsSampleTiming(at), at)).toBeCloseTo(0.5);
});

it.each(graphicsMarkerAnchors)('samples %s on both sample items', anchor => {
	const timing = { mode: 'once', anchor, phase: 1000, fade: 500, hold: 2000 } as const;
	const at = graphicsSampleFrame(timing)!;
	const period = graphicsSampleTiming(0).item!.finish;
	expect(graphicsAnchoredOpacity(timing, graphicsSampleTiming(at), at)).toBe(1);
	expect(graphicsAnchoredOpacity(timing, graphicsSampleTiming(at + period), at + period)).toBe(1);
	expect(graphicsAnchoredOpacity(timing, {}, at)).toBe(0);
});

it('omits an offset that lands in removed source footage', () => {
	const bounds = { markers: { intro: { start: 1000, end: 2000 }, spans: [
		{ sourceStart: 0, start: 0, finish: 4000 }, { sourceStart: 8000, start: 4000, finish: 10_000 },
	] } };
	const timing = { mode: 'once', anchor: 'intro-start', phase: 4000, fade: 1000, hold: 2000 } as const;
	expect(graphicsAnchoredStart(timing, bounds)).toBeUndefined();
	expect(graphicsAnchoredStart({ ...timing, phase: 8000 }, bounds)).toBe(5000);
});

it('seeks to the committed primary ending on a 25-hour local day', async () => {
	const state = await fixture();
	const timeZone = 'America/New_York';
	const date = Temporal.PlainDate.from('2026-11-01');
	const start = date.toZonedDateTime(timeZone).epochMilliseconds;
	const finish = date.add({ days: 1 }).toZonedDateTime(timeZone).epochMilliseconds;
	const clock = vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.fromEpochMilliseconds(start + 1000));
	try {
		const { repository } = state;
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '8', name: 'Fall back' }));
		const primary = segment(start, finish, { channelId: channel.id });
		const { start: from, finish: through, slotId, templateId } = primary;
		repository.commitMaterializedTimeline({
			channelId: channel.id, windowStart: from, windowEnd: through, replaceFrom: from, continuationAt: through,
			inputFingerprint: 'dst fixture', baseState: [], finalState: [], issues: [], committedAt: from,
			guideOccurrences: [{ id: randomUUID(), slotId, templateId, programId: null, scheduleLayerId: null, start: from, finish: through,
				actualStart: from, actualFinish: through, primaryStart: from, primaryFinish: through, playbackComplete: true }],
			segments: [{ segment: primary, mediaSnapshot: null, stateDelta: [] }],
		});
		const elapsedMs = finish - start - 1000;
		expect(elapsedMs).toBeGreaterThan(SECONDS_PER_SCHEDULING_DAY * 1000);
		expect(graphicsPreviewContextQuerySchema.safeParse({ channelId: channel.id, elapsedMs: String(elapsedMs), timing: 'true' }).success).toBe(true);
		expect(graphicsPreviewSchema.safeParse({ yaml: 'version: 1\nlayers: []', channelId: channel.id, elapsedMs }).success).toBe(true);
		const position = await resolveGraphicsPreviewPosition(repository, channel, elapsedMs, timeZone, 'http://localhost', false, 3, true);
		expect(graphicsPreviewContextSchema.parse(position.preview).timing?.seekThroughMs).toBe(finish - start);
		expect(position.segment?.id).toBe(primary.id);
		expect(position.at).toBe(finish - 1000);
	}
	finally {
		clock.mockRestore();
		await state.close();
	}
});

it('publishes media endings and one slot appearance on committed primary content across midnight and filler', async () => {
	const state = await fixture();
	try {
		const { repository, root } = state;
		const midnight = Temporal.Now.plainDateISO('UTC').add({ days: 1 }).toZonedDateTime('UTC').toInstant();
		const at = midnight.epochMilliseconds;
		const stamp = (seconds: number) => new Date(at + seconds * 1000).toISOString();
		const example = shapedFixture.layers[0]!;
		const document = parseGraphics(JSON.stringify({ version: 1, layers: [
			{ ...example, timing: { mode: 'once', anchor: 'item-end', phase: 11_000, fade: 500, hold: 4500 } },
			{ ...example, id: randomUUID(), timing: { mode: 'once', anchor: 'slot-end', phase: 16_000, fade: 500, hold: 12_000 } },
		] }));
		const preset = repository.graphics.save({ name: 'End references', yaml: JSON.stringify(document) });
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '7', name: 'Test TV', graphicsPresetId: preset.id }));
		const owner = { channelId: channel.id, slotId: randomUUID(), templateId: randomUUID() };
		const first = segment(at - 12_000, at + 1000, { ...owner, sourceFinishSeconds: 13, playbackParts: [
			{ playbackPath: '/media/part-a.mp4', durationSeconds: 8 }, { playbackPath: '/media/part-b.mp4', durationSeconds: 14 },
		] });
		// Commit the old envelope format, which includes pre/post filler in its bounds.
		const airing = { id: first.id, primarySegmentId: first.id, start: stamp(-17), finish: stamp(12), truncated: true };
		first.airing = airing;
		const roll = { ...owner, role: 'filler' as const, mediaItemId: randomUUID() };
		const spans = [
			segment(at - 17_000, at - 12_000, { ...roll, airing }), first,
			segment(at + 1000, at + 3000, { ...roll, airing }),
			segment(at + 3000, at + 8000, { ...owner, airing, playbackParts: first.playbackParts!,
				sourceStartSeconds: 13, sourceFinishSeconds: 18, truncated: true }),
			segment(at + 8000, at + 12_000, { ...roll, airing }),
			segment(at + 12_000, at + 18_000, owner),
			segment(at + 18_000, at + 22_000, roll),
			segment(at + 22_000, at + 40_000, owner),
		].map(span => ({ ...span, sourceFinishSeconds: span.sourceFinishSeconds
			?? (Date.parse(span.finish) - Date.parse(span.start)) / 1000 }));
		const occurrence = { ...owner, programId: null, scheduleLayerId: null, id: randomUUID(),
			start: stamp(-18), finish: stamp(22), actualStart: stamp(-17), actualFinish: stamp(22) };
		repository.commitMaterializedTimeline({
			channelId: channel.id, windowStart: stamp(-18), windowEnd: stamp(40), replaceFrom: stamp(-18), continuationAt: stamp(40),
			inputFingerprint: 'existing timing fixture', baseState: [], finalState: [], issues: [], committedAt: stamp(-18),
			guideOccurrences: [occurrence, { ...occurrence, id: randomUUID(), start: stamp(22), finish: stamp(40),
				actualStart: stamp(22), actualFinish: stamp(40) }],
			segments: spans.map(span => ({ segment: span, mediaSnapshot: null, stateDelta: [] })),
		});
		const commit = await repository.getTimelineMaterialization(channel.id);
		const committed = (await repository.listMaterializedTimelineSegments(stamp(-18), stamp(40), channel.id)).map(row => row.segment);
		const indexed = indexGraphicsTiming(committed, commit);
		expect(indexed(committed[3]!)).toEqual({ item: { start: at - 12_000, finish: at + 8000 },
			slot: { start: at - 12_000, finish: at + 18_000 } });
		const afterMidnight = indexGraphicsTiming(committed.slice(2), commit);
		expect(afterMidnight(committed[3]!).item).toEqual({ observedStart: at + 3000, finish: at + 8000 });
		expect(indexed(committed[4]!).slot).toBeUndefined();
		expect(indexed(committed[7]!).slot).toEqual({ start: at + 22_000, finish: at + 40_000 });
		const preview = await resolveGraphicsPreviewPosition(repository, channel, 20_000, 'UTC', 'http://localhost', false, 3, true);
		expect(preview.preview.timing).toEqual({ item: { start: 5000, finish: 25_000 },
			slot: { start: 5000, finish: 35_000 }, seekThroughMs: 35_000 });
		const prepared = (await preparePlayoutGraphicsLabels(
			repository,
			channel,
			committed,
			'UTC',
			'http://localhost',
			1000,
			undefined,
			{ start: at - 12_000, finish: at + 40_000 },
			commit,
		))!;
		const days = [midnight.subtract({ hours: 24 }), midnight];
		const inputs = new Map(days.map((day, index) => {
			const date = day.toString().slice(0, 10);
			const items = committed.flatMap(span => playoutItems(span, day, day.add({ hours: 24 }), date));
			return [`day-${index}.json`, JSON.stringify(toEtvPlayout(items))];
		}));
		const result = await decorateGraphics(
			root,
			prepared.presets,
			channel,
			prepared.segments,
			inputs,
			() => false,
			await GraphicsSnapshots.open(path.join(root, 'snapshots')),
		);
		expect(result.issue).toBeUndefined();
		const items = [...result.files.values()].flatMap(file => JSON.parse(file).items as Array<{
			start: string; graphics?: Array<{ source: { path: string }; timing: NonNullable<ReturnType<typeof graphicsTiming>> }>;
		}>);
		const atStart = (seconds: number) => items.find(item => Date.parse(item.start) === at + seconds * 1000);
		expect(atStart(-12)?.graphics).toBeUndefined();
		expect(atStart(-4)?.graphics?.map(layer => layer.timing.phase_offset_ms)).toEqual([1000]);
		const midnightLayer = atStart(0)?.graphics?.[0];
		expect(midnightLayer?.timing.clock).toBe('wall');
		expect((at - 3000) % midnightLayer!.timing.frequency_ms).toBe(midnightLayer!.timing.phase_offset_ms);
		expect(atStart(1)?.graphics).toBeUndefined();
		const continued = atStart(3)?.graphics?.[0];
		expect(continued?.timing.clock).toBe('wall');
		expect((at + 2000) % continued!.timing.frequency_ms).toBe(continued!.timing.phase_offset_ms);
		expect(atStart(12)?.graphics).toHaveLength(1);
		expect(atStart(18)?.graphics).toBeUndefined();
		expect(atStart(22)?.graphics?.map(layer => layer.timing.phase_offset_ms)).toEqual([7000, 2000]);
		expect(atStart(22)?.graphics?.[0]?.source.path).toBe(continued?.source.path);
		const weather = parseGraphics(graphicsExamples[6]!.yaml).layers.find(layer => layer.kind === 'weather')!;
		const appearance = weatherAppearance({ layer: { ...weather, timing: document.layers[1]!.timing },
			start: at + 3000, finish: at + 8000, appearanceOrigin: at + 2000 }, at + 3000)!;
		expect(appearance).toMatchObject({ start: at + 3000, origin: at + 2000 });
		expect(weatherOpacity(appearance, at + 3000)).toBe(1);
	}
	finally {
		await state.close();
	}
});

it('publishes detected marker timing once across midnight and filler and omits skipped and truncated boundaries', async () => {
	const state = await fixture();
	try {
		const { repository, root, db } = state;
		const midnight = Temporal.Now.plainDateISO('UTC').add({ days: 1 }).toZonedDateTime('UTC').toInstant();
		const at = midnight.epochMilliseconds;
		const stamp = (seconds: number) => new Date(at + seconds * 1000).toISOString();
		const mediaItemId = randomUUID();
		db.$client.exec("INSERT INTO libraries (id, name, type_key, source_type, source_config) VALUES ('movies', 'Movies', 'movies', 'on-disk', '{}')");
		db.$client.prepare(`INSERT INTO media_items (id, library_id, stable_key, kind, title, sort_title, relative_path, playback_path,
			metadata_status, metadata, fingerprint, duration_milliseconds) VALUES (?, 'movies', 'feature', 'movie', 'Feature', 'Feature',
			'feature.mp4', '/media/feature.mp4', 'complete', '{}', 'fixture', 26000)`).run(mediaItemId);
		const markers = repository.introCreditMarkers;
		const media = markers.media([mediaItemId])[0]!;
		const anchors = ['intro-start', 'intro-end', 'credits-start', 'credits-end'] as const;
		const layers = anchors.map((anchor, index) => ({ ...shapedFixture.layers[0]!, id: randomUUID(),
			timing: { mode: 'once', anchor, phase: [0, 1000, 1000, 2000][index]!, fade: 500, hold: index === 0 ? 13_000 : 1500 } as const }));
		const preset = repository.graphics.save({ name: 'Detected anchors', yaml: JSON.stringify({ version: 1, layers }) });
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '9', name: 'Markers', graphicsPresetId: preset.id }));
		const owner = { channelId: channel.id, slotId: randomUUID(), templateId: randomUUID() };
		const first = segment(at - 8000, at + 2000, { ...owner, mediaItemId, sourceFinishSeconds: 10 });
		const airing = { id: first.id, primarySegmentId: first.id, start: stamp(-8), finish: stamp(21),
			primaryStart: stamp(-8), primaryFinish: stamp(21), truncated: false };
		first.airing = airing;
		const filler = segment(at + 2000, at + 5000, { ...owner, airing, role: 'filler', mediaItemId: randomUUID(), sourceFinishSeconds: 3 });
		const continued = segment(at + 5000, at + 21_000, { ...owner, airing, mediaItemId, sourceStartSeconds: 10, sourceFinishSeconds: 26 });
		const cut = segment(at + 21_000, at + 37_000, { ...owner, mediaItemId, sourceStartSeconds: 6, sourceFinishSeconds: 22, truncated: true });
		const segments = [first, filler, continued, cut];
		repository.commitMaterializedTimeline({
			channelId: channel.id, windowStart: stamp(-8), windowEnd: stamp(37), replaceFrom: stamp(-8), continuationAt: stamp(37),
			inputFingerprint: 'detected markers', baseState: [], finalState: [], issues: [], committedAt: stamp(-8),
			segments: segments.map(segment => ({ segment, mediaSnapshot: null, stateDelta: [] })),
		});
		const prepare = (committed = segments) => preparePlayoutGraphicsLabels(repository, channel, committed, 'UTC', 'http://localhost', 1000);
		const cold = (await prepare())!;
		expect(cold.markerDemand).toEqual([{ id: mediaItemId, kind: 'intro' }, { id: mediaItemId, kind: 'credits' }]);
		expect(cold.segments.every(segment => segment.timingBounds?.markers === undefined)).toBe(true);
		markers.store(media, 'credits', 'missing', [], Date.now() + 60_000);
		expect((await prepare())?.markerDemand).toEqual([{ id: mediaItemId, kind: 'intro' }]);
		markers.store(media, 'intro', 'local-chapter', [{ start: 2, end: 6 }]);
		markers.store(media, 'credits', 'local-chapter', [{ start: 23, end: 26 }, { start: 13, end: 16 }]);

		const prepared = (await prepare())!;
		expect(prepared.markerDemand).toBeUndefined();
		const timingBounds = prepared.segments.find(segment => segment.id === continued.id)!.timingBounds!;
		expect(layers.map(layer => graphicsAnchoredStart(layer.timing, timingBounds))).toEqual([
			at - 6000, at - 3000, at + 9000, at + 19_000,
		]);
		expect(graphicsAnchoredStart({ ...layers[0]!.timing, phase: 9000 }, timingBounds)).toBe(at + 6000);
		const later = (await prepare(segments.slice(1)))!;
		expect(later.segments.find(segment => segment.id === continued.id)?.timingBounds).toEqual(timingBounds);
		const preview = await resolveGraphicsPreviewPosition(repository, channel, 17_250, 'UTC', 'http://localhost', false, 3, true, true);
		const previewTiming = graphicsPreviewContextSchema.parse(preview.preview).timing!;
		expect(graphicsAnchoredOpacity(layers[2]!.timing, previewTiming, 17_250)).toBe(0.5);
		expect(graphicsAnchoredOpacity(layers[0]!.timing, previewTiming, 11_000)).toBe(0);
		const legacyPreview = await resolveGraphicsPreviewPosition(repository, channel, 17_250, 'UTC', 'http://localhost', false, 3, true);
		expect(legacyPreview.preview.timing?.markers).toBeUndefined();

		const inputs = new Map([midnight.subtract({ hours: 24 }), midnight].map(day => {
			const date = day.toString().slice(0, 10);
			return [`${date}.json`, JSON.stringify(toEtvPlayout(segments.flatMap(segment => playoutItems(segment, day, day.add({ hours: 24 }), date))))];
		}));
		const snapshots = await GraphicsSnapshots.open(path.join(root, 'snapshots'));
		const result = await decorateGraphics(root, prepared.presets, channel, prepared.segments, inputs, () => false, snapshots);
		expect(result.issue).toBeUndefined();
		const items = [...result.files.values()].flatMap(file => JSON.parse(file).items as Array<{
			start: string; graphics?: Array<{ timing: NonNullable<ReturnType<typeof graphicsTiming>> }>;
		}>);
		const atStart = (seconds: number) => items.find(item => Date.parse(item.start) === at + seconds * 1000);
		expect(atStart(-8)?.graphics?.map(layer => layer.timing.phase_offset_ms)).toEqual([2000, 5000]);
		expect(atStart(0)?.graphics?.map(layer => layer.timing.clock)).toEqual(['wall']);
		expect(atStart(2)?.graphics).toBeUndefined();
		const [carry, ...afterBreak] = atStart(5)!.graphics!;
		expect(carry?.timing.clock).toBe('wall');
		expect(carry?.timing.phase_offset_ms).toBe((at - 6000) % carry!.timing.frequency_ms);
		expect(afterBreak.map(layer => layer.timing.phase_offset_ms)).toEqual([4000, 14_000]);
		expect(atStart(21)?.graphics?.map(layer => layer.timing.phase_offset_ms)).toEqual([8000]);
	}
	finally {
		await state.close();
	}
});

it('uses the channel guide item labels for split airings and raw snapshot metadata for the playing clip', async () => {
	const state = await fixture();
	try {
		const { repository } = state;
		const base = '<programme start="{{ start }}" stop="{{ stop }}" channel="{{ channel.id }}">';
		const assigned = await repository.guideTemplates.save({ name: 'Overlay labels', description: '', sources: {
			...BUILTIN_GUIDE_TEMPLATE.sources,
			episode: base + '<title>{{ item.show_title }} &#38; Friends</title><sub-title>{{ item.title }} <![CDATA[& Beyond]]></sub-title></programme>',
			movie: base + '<title>{{ item.title }} Premiere</title></programme>',
		} });
		const channel = await repository.createChannel(channelCreateSchema.parse({
			name: 'Alpine TV', number: '72.2', guideTemplateId: assigned.id, graphicsPresetId: graphicsExamples[1]!.id,
		}));
		const start = Date.now() + 30_000;
		const rule = { type: 'content', source: { type: 'library-query', libraryId: randomUUID(), filter: {} },
			strategy: { type: 'sequential' } } as const;
		const primaryProgram = await repository.createProgram(programCreateSchema.parse({ name: 'Main feature', config: rule,
			metadata: { showcase_actor: 'A & <B>' },
		}));
		const fillerProgram = await repository.createProgram(programCreateSchema.parse({ name: 'Interstitials', config: rule,
			metadata: { showcase_actor: 'Station' },
		}));
		const nextProgram = await repository.createProgram(programCreateSchema.parse({ name: 'Next feature', config: rule,
			metadata: { showcase_actor: 'C' },
		}));
		const episodeId = randomUUID();
		const fillerId = randomUUID();
		const movieId = randomUUID();
		const primary = segment(start, start + 1000, { channelId: channel.id, mediaItemId: episodeId, title: 'Committed Title', programId: primaryProgram.id });
		const airing = { id: randomUUID(), primarySegmentId: primary.id, start: primary.start,
			finish: new Date(start + 3000).toISOString(), truncated: false };
		primary.airing = airing;
		const attached = segment(start + 1000, start + 2000, { channelId: channel.id, role: 'filler', mediaItemId: fillerId, airing, programId: fillerProgram.id });
		const split = segment(start + 2000, start + 3000, { ...primary, id: randomUUID(),
			start: new Date(start + 2000).toISOString(), finish: airing.finish });
		const gap = segment(start + 3000, start + 4000, { role: 'dead-air' });
		const standalone = segment(start + 4000, start + 5000, { channelId: channel.id, role: 'filler', mediaItemId: fillerId });
		const future = segment(start + 5000, start + 6000, { channelId: channel.id, mediaItemId: movieId, title: 'Committed Movie', programId: nextProgram.id });
		const spans = [primary, attached, split, gap, standalone, future];
		const makeMedia = (id: string, kind: string, title: string): SchedulableMedia => ({
			id, kind, title, sortTitle: title, libraryId: randomUUID(), groupId: null, playbackPath: '/private/catalog.mp4',
			durationSeconds: 600, seasonNumber: null, episodeNumber: null, genres: [], genreNames: [],
			plot: null, year: null, artworkUrl: null, availability: 'available',
		});
		const episode = { ...makeMedia(episodeId, 'episode', 'Raw Episode'), seriesTitle: 'Alpine Series',
			seasonNumber: 1, episodeNumber: 2, episodeEndNumber: 3, plot: 'Catalog synopsis' };
		const filler = makeMedia(fillerId, 'other', 'Station Ident');
		const movie = makeMedia(movieId, 'movie', 'Raw Movie');
		const snapshots = vi.spyOn(repository, 'timelineMediaSnapshots').mockResolvedValue(new Map([[primary.id, episode], [split.id, episode]]));
		const catalog = { media: [filler, movie], groupParents: {}, groupTitles: {}, libraryAvailability: {}, libraryNames: {} };
		const catalogRead = vi.spyOn(repository, 'getSchedulingCatalogForItems').mockResolvedValue(catalog);
		vi.spyOn(repository, 'listMaterializedTimelineSegments').mockResolvedValue(spans.map(item => ({
			segment: item, mediaSnapshot: null, stateDelta: [],
		})));
		const zone = 'Asia/Kolkata';
		const publicUrl = 'https://moirai.example.test';
		const contexts = await prepareGraphicsContexts(repository, channel, spans, [attached, split, standalone], zone, publicUrl);
		const inRoll = contexts.get(attached.id)!;
		expect(inRoll).toMatchObject({
			channel: { name: 'Alpine TV', number: '72.2' }, media: { title: 'Station Ident', subtitle: null },
			program: { metadata: { showcase_actor: 'Station' } },
			now: { program: { metadata: { showcase_actor: 'A & <B>' } }, title: 'Alpine Series & Friends', subtitle: 'Raw Episode & Beyond', start: primary.start, finish: airing.finish,
				media: { title: 'Raw Episode', episodeEndNumber: 3, description: 'Catalog synopsis' } },
			next: { title: 'No programming' },
			airings: { next: { program: { metadata: { showcase_actor: 'C' } }, title: 'Raw Movie Premiere', subtitle: null, media: { title: 'Raw Movie' } } },
		});
		expect(inRoll.next).toBe(inRoll.upcoming[0]);
		expect(contexts.get(split.id)?.now).toEqual(inRoll.now);
		expect(contexts.get(standalone.id)).toMatchObject({ now: { media: { title: 'Station Ident' } }, airings: { now: null, next: inRoll.airings.next } });
		expect(inRoll.airings.next?.startTime).toBe(new Intl.DateTimeFormat('en-GB', { timeZone: zone,
			hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(start + 5000));
		expect(catalogRead).toHaveBeenCalledTimes(1);
		expect(catalogRead).toHaveBeenCalledWith(expect.arrayContaining([fillerId, movieId]));
		expect(JSON.stringify(inRoll)).not.toContain('/private/');

		const guide = {
			startDate: primary.start.slice(0, 10), days: 1, timeZone: zone,
			channels: [{ channelId: channel.id, preview: { segments: [primary, split] } }],
		} as Parameters<typeof buildXmltv>[1];
		const xml = await buildXmltv([channel], guide, { ...catalog, media: [episode] }, publicUrl, {
			sourcesForChannel: () => assigned.sources,
		});
		expect(xml).toContain('<title>Alpine Series &#38; Friends</title><sub-title>Raw Episode <![CDATA[& Beyond]]></sub-title>');
		guide.channels[0]!.entries = [{
			id: randomUUID(), kind: 'block', channelId: channel.id, start: primary.start, finish: airing.finish,
			title: 'Evening Block', description: '', segmentId: null, occurrenceId: randomUUID(),
			role: 'primary', programId: null, truncated: false, posterUrl: null, landscapeUrl: null, fanartUrl: null,
		}];
		const grouped = await buildXmltv([channel], guide, { ...catalog, media: [episode] }, publicUrl, {
			sourcesForChannel: () => assigned.sources,
		});
		expect(grouped).toContain('<title>Evening Block</title>');
		const selected = await resolveGraphicsPreviewPosition(repository, channel, 1500, zone, publicUrl);
		expect(selected.preview).toEqual({ availability: 'available', context: inRoll,
			position: { at: new Date(start + 1500).toISOString(), timeZone: zone },
		});
		const inGap = await resolveGraphicsPreviewPosition(repository, channel, 3500, zone, publicUrl);
		expect(inGap.preview).toMatchObject({ availability: 'gap', position: { at: new Date(start + 3500).toISOString(), timeZone: zone }, context: {
			channel: inRoll.channel, media: null, now: { title: 'No programming' }, airings: { now: null, next: null },
		} });

		const { contexts: labels } = (await preparePlayoutGraphicsLabels(repository, channel, spans, zone, publicUrl, 1000))!;
		expect(labels?.get(split.id)?.now).toEqual(inRoll.now);
		const text = shapedFixture.layers[1]!;
		if (text.kind !== 'text') {
			throw new Error('Expected a text layer');
		}
		const snapshot = await GraphicsSnapshots.open(path.join(state.root, 'snapshots'));
		const missingSize = { ...text, text: '{{ now.program.metadata.size }}' };
		expect(await prepareGraphicsLayer(state.root, missingSize, new Map(), inRoll, 1000, snapshot, channel.video)).toBeNull();
		const layer = { ...text, text: '{{ now.program.metadata.showcase_actor }}' };
		expect(await prepareGraphicsLayer(state.root, layer, new Map(), inRoll, 1000, snapshot, channel.video)).not.toBeNull();
		await repository.updateProgram(primaryProgram.id, { metadata: { showcase_actor: 'Updated' } });
		await repository.guideTemplates.save({ name: assigned.name, description: '', sources: {
			...assigned.sources, episode: base + '<title></title></programme>',
		} }, assigned.id);
		const { contexts: refreshed } = (await preparePlayoutGraphicsLabels(repository, channel, spans, zone, publicUrl, 1000))!;
		expect(refreshed?.get(split.id)?.now).toMatchObject({ title: 'Committed Title', subtitle: null, program: { metadata: { showcase_actor: 'Updated' } } });
		await repository.guideTemplates.setDefault(assigned.id);
		const unassigned = { ...channel, guideTemplateId: null };
		const defaults = await prepareGraphicsContexts(repository, unassigned, spans, [split], zone, publicUrl);
		expect(defaults.get(split.id)?.now).toEqual(refreshed?.get(split.id)?.now);

		snapshots.mockClear();
		await preparePlayoutGraphicsLabels(repository, { ...channel, graphicsPresetId: graphicsExamples[0]!.id }, spans, zone, publicUrl, 1000);
		expect(snapshots).not.toHaveBeenCalled();
		const delayed = await preparePlayoutGraphicsLabels(repository, channel, spans, zone, publicUrl, 0);
		expect(delayed?.contexts?.size).toBe(0);
		const readMetadata = repository.programMetadataForIds.bind(repository);
		let budget = graphicsPreparationBudget.live;
		vi.spyOn(repository, 'programMetadataForIds').mockImplementationOnce(async ids => {
			const result = await readMetadata(ids);
			budget = 0;
			return result;
		});
		const expired = await preparePlayoutGraphicsLabels(repository, channel, spans, zone, publicUrl, () => budget);
		expect(expired?.contexts?.size).toBe(0);
		expect(expired?.segments.some(item => item.id === primary.id)).toBe(true);
	}
	finally {
		await state.close();
	}
});

it('recovers the committed primary label for a post-roll in the next broadcast day', async () => {
	const state = await fixture();
	try {
		const { repository, db } = state;
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '4', name: 'Overnight' }));
		const midnight = Date.parse('2026-11-05T00:00:00Z');
		const primary = segment(midnight - 10_000, midnight - 2000, { channelId: channel.id, title: 'Late feature' });
		const airing = { id: randomUUID(), primarySegmentId: primary.id, start: primary.start,
			finish: new Date(midnight + 3000).toISOString(), truncated: false };
		primary.airing = airing;
		const postRoll = segment(midnight - 2000, midnight + 3000, { channelId: channel.id, role: 'filler', airing });
		const next = segment(midnight + 3000, midnight + 9000, { channelId: channel.id, title: 'After midnight' });
		await db.insert(materializedTimelineSegments).values([primary, postRoll, next].map(span => ({
			id: span.id, channelId: span.channelId, role: span.role, title: span.title, airing: span.airing,
			templateId: span.templateId, slotId: span.slotId, startsAt: span.start, finishesAt: span.finish,
			sourceStartSeconds: 0, truncated: false, stateDelta: [],
		})));

		const rows = await repository.listMaterializedTimelineSegments(new Date(midnight).toISOString(), next.finish, channel.id);
		const spans = rows.map(row => row.segment);
		expect(spans.map(span => span.id)).toEqual([postRoll.id, next.id]);
		const contexts = await prepareGraphicsContexts(repository, channel, spans, spans, 'UTC', 'http://localhost');
		expect(contexts.get(postRoll.id)).toMatchObject({
			now: { title: 'Late feature', start: primary.start, finish: airing.finish },
			next: { title: 'After midnight' },
		});
		expect(contexts.get(next.id)?.upcoming).toEqual([]);
	}
	finally {
		await state.close();
	}
});

it('includes the same later Guide listings and individual airings in preview and live playout', async () => {
	const state = await fixture();
	const date = Temporal.PlainDate.from('2026-01-16');
	const today = date.toZonedDateTime('UTC').toInstant();
	const days = Math.max(XMLTV_EPG_DAYS, MIN_PLAYOUT_DAYS + 1);
	const priorCutoff = date.add({ days: MIN_PLAYOUT_DAYS }).toZonedDateTime('UTC').epochMilliseconds;
	const finish = date.add({ days }).toZonedDateTime('UTC').toInstant();
	const dateNow = vi.spyOn(Date, 'now').mockReturnValue(today.epochMilliseconds);
	const instantNow = vi.spyOn(Temporal.Now, 'instant').mockReturnValue(today);
	try {
		const { repository } = state;
		const channel = await repository.createChannel(channelCreateSchema.parse({
			number: '26', name: 'Weekend station', graphicsPresetId: graphicsExamples[1]!.id,
		}));
		const current = segment(priorCutoff - 600_000, priorCutoff, { channelId: channel.id, title: 'Saturday', sourceFinishSeconds: 600 });
		const next = segment(priorCutoff, finish.epochMilliseconds, { channelId: channel.id, title: 'Sunday' });
		const outside = segment(finish.epochMilliseconds, finish.epochMilliseconds + 60_000, { channelId: channel.id, title: 'Outside horizon' });
		repository.commitMaterializedTimeline({
			channelId: channel.id, windowStart: current.start, windowEnd: outside.finish, replaceFrom: current.start,
			committedAt: today.toString(), continuationAt: outside.finish, inputFingerprint: 'graphics-lookahead',
			baseState: [], finalState: [], issues: [], segments: [current, next, outside].map(segment => ({ segment, mediaSnapshot: null, stateDelta: [] })),
		});

		const rows = await repository.listMaterializedTimelineSegments(today.toString(), finish.toString(), channel.id);
		const live = await preparePlayoutGraphicsLabels(
			repository,
			channel,
			rows.map(row => row.segment),
			'UTC',
			'http://localhost',
			graphicsPreparationBudget.background,
			{ startDate: date.toString(), days },
		);
		const preview = await resolveGraphicsPreviewPosition(repository, channel, 5000, 'UTC', 'http://localhost', true, days);
		expect(preview.preview.context).toMatchObject({ next: { title: next.title, start: next.start }, airings: { next: { title: next.title } } });
		expect(preview.preview.context.upcoming).toEqual(live?.contexts?.get(current.id)?.upcoming);
		expect(preview.preview.context.airings.upcoming).toEqual(live?.contexts?.get(current.id)?.airings.upcoming);
		expect(preview.preview.context.upcoming.map(listing => listing.title)).toEqual([next.title]);
	}
	finally {
		dateNow.mockRestore();
		instantNow.mockRestore();
		await state.close();
	}
});

it.each(['scheduled', 'drift'] as const)('uses overnight Single Block listings with %s timing while retaining actual items', async boundary => {
	const state = await fixture();
	const date = Temporal.Now.plainDateISO('UTC');
	const midnight = date.toZonedDateTime('UTC').epochMilliseconds;
	const now = midnight + 1000;
	const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now);
	const instantNow = vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.fromEpochMilliseconds(now));
	try {
		const { repository } = state;
		const program = await repository.createProgram(programCreateSchema.parse({ name: 'Music programme', metadata: { showcase_actor: 'DJ' },
			config: { type: 'content', source: { type: 'library-query', libraryId: randomUUID(), filter: {} }, strategy: { type: 'sequential' } } }));
		const base = '<programme start="{{ start }}" stop="{{ stop }}" channel="{{ channel.id }}">';
		const assigned = await repository.guideTemplates.save({ name: 'Block labels', description: '', sources: {
			...BUILTIN_GUIDE_TEMPLATE.sources,
			block: base + '<title>{{ block.title }} Hour</title><sub-title>{{ program.metadata.showcase_actor }}</sub-title></programme>',
		} });
		const channel = await repository.createChannel(channelCreateSchema.parse({
			name: 'Music station', number: '27', guideTemplateId: assigned.id, graphicsPresetId: graphicsExamples[1]!.id,
		}));
		const first = randomUUID();
		const second = randomUUID();
		const firstTitle = boundary === 'scheduled' ? 'Indie' : '';
		const blockTitle = `${firstTitle || program.name} Hour`;
		const template = await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
			name: 'Music blocks', slots: [
				{ id: first, startSeconds: 0, programId: program.id, guide: { mode: 'block', boundary, title: firstTitle } },
				{ id: second, startSeconds: 10, programId: program.id, guide: { mode: 'block', boundary: 'drift', title: 'Jazz' } },
			],
			boundaries: [
				{ id: randomUUID(), leftSlotId: first, rightSlotId: second, targetSeconds: 10 },
				{ id: randomUUID(), leftSlotId: second, rightSlotId: first, targetSeconds: SECONDS_PER_SCHEDULING_DAY },
			],
		}));
		await repository.setChannelSchedule(channel.id, channelScheduleConfigSchema.parse({ defaultTemplateId: template.id }));
		const unrelatedSlot = randomUUID();
		await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
			name: 'Unrelated block', slots: [
				{ id: unrelatedSlot, startSeconds: 0, programId: program.id, guide: { mode: 'block', title: '' } },
			],
			boundaries: [{ id: randomUUID(), leftSlotId: unrelatedSlot, rightSlotId: unrelatedSlot, targetSeconds: SECONDS_PER_SCHEDULING_DAY }],
		}));
		const start = midnight - 5000;
		const instant = (offset: number) => new Date(start + offset).toISOString();
		const owner = { channelId: channel.id, templateId: template.id, slotId: first, programId: program.id };
		const intro = segment(start, start + 7000, { ...owner, title: 'First video' });
		const split = segment(start + 7000, start + 12000, { ...owner, title: 'Second video', playbackParts: [
			{ playbackPath: '/media/a.mp4', durationSeconds: 4 }, { playbackPath: '/media/b.mp4', durationSeconds: 1 },
		] });
		const guideEnd = date.add({ days: XMLTV_EPG_DAYS }).toZonedDateTime('UTC').epochMilliseconds;
		const longBlockEnd = date.add({ days: XMLTV_EPG_DAYS + 1 }).toZonedDateTime('UTC').epochMilliseconds;
		const outro = segment(start + 12000, longBlockEnd, { ...owner, slotId: second, title: 'Jazz video' });
		const segments = [intro, split, outro];
		repository.commitMaterializedTimeline({
			channelId: channel.id, windowStart: intro.start, windowEnd: outro.finish, replaceFrom: intro.start,
			committedAt: new Date().toISOString(), continuationAt: outro.finish, inputFingerprint: 'graphics-test',
			baseState: [], finalState: [], issues: [],
			segments: segments.map(segment => ({ segment, mediaSnapshot: null, stateDelta: [] })),
			guideOccurrences: [
				{ ...owner, id: randomUUID(), scheduleLayerId: null, start: instant(0), finish: instant(10000), actualStart: instant(0), actualFinish: instant(12000) },
				{ ...owner, id: randomUUID(), slotId: second, scheduleLayerId: null, start: instant(10000), finish: outro.finish, actualStart: outro.start, actualFinish: outro.finish },
			],
		});
		const templateReads = vi.spyOn(repository, 'listScheduleTemplates');
		const programReads = vi.spyOn(repository, 'listPrograms');
		const slotReads = vi.spyOn(repository, 'guideBlockSlotsForIds');
		const programNames = vi.spyOn(repository, 'guideProgramsForIds');
		const labels = (await preparePlayoutGraphicsLabels(
			repository,
			channel,
			segments,
			'UTC',
			'http://localhost',
			2000,
			{ startDate: date.toString(), days: XMLTV_EPG_DAYS },
		))?.contexts;
		const firstPart = labels?.get(graphicsContextKey(intro, midnight));
		expect(Date.parse(firstPart?.now?.start ?? '')).toBe(midnight);
		expect(firstPart).toMatchObject({
			now: { title: blockTitle, subtitle: 'DJ', finish: instant(boundary === 'scheduled' ? 10000 : 12000) },
			next: { title: boundary === 'scheduled' ? 'Second video' : 'Jazz Hour' },
			airings: { now: { title: 'First video', start: intro.start }, next: { title: 'Second video' } },
		});
		expect(labels?.get(split.id)?.now?.title).toBe(blockTitle);
		const secondPart = labels?.get(graphicsContextKey(split, start + 11000));
		expect(secondPart?.now?.title).toBe(boundary === 'scheduled' ? 'Second video' : blockTitle);
		expect(secondPart?.next?.title).toBe('Jazz Hour');
		expect(Date.parse(secondPart?.next?.finish ?? '')).toBe(guideEnd);
		expect(secondPart?.airings.now?.title).toBe('Second video');

		const midnightPreview = await resolveGraphicsPreviewPosition(repository, channel, 5000, 'UTC', 'http://localhost');
		expect(midnightPreview.preview).toEqual({ availability: 'available', context: firstPart,
			position: { at: instant(5000), timeZone: 'UTC' },
		});
		const scrubbed = await resolveGraphicsPreviewPosition(repository, channel, 11000, 'UTC', 'http://localhost');
		expect(scrubbed.preview).toEqual({ availability: 'available', context: secondPart,
			position: { at: instant(11000), timeZone: 'UTC' },
		});
		expect(templateReads).not.toHaveBeenCalled();
		expect(programReads).not.toHaveBeenCalled();
		expect(slotReads.mock.calls.every(([ids]) => ids.length === 2 && ids.includes(first) && ids.includes(second))).toBe(true);
		if (boundary === 'scheduled') {
			expect(programNames).not.toHaveBeenCalled();
		}
		else {
			expect(programNames.mock.calls).toEqual(Array.from({ length: 3 }, () => [[program.id]]));
		}
	}
	finally {
		dateNow.mockRestore();
		instantNow.mockRestore();
		await state.close();
	}
});

it('recovers block labels for older commits from the channel’s assigned template', async () => {
	const state = await fixture();
	try {
		const { repository } = state;
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '16', name: 'Legacy guide' }));
		const program = await repository.createProgram(programCreateSchema.parse({ name: 'Legacy Program',
			config: { type: 'content', source: { type: 'library-query', libraryId: randomUUID(), filter: {} }, strategy: { type: 'sequential' } } }));
		const slotId = randomUUID();
		const template = await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
			name: 'Legacy template',
			slots: [{ id: slotId, startSeconds: 0, programId: program.id, guide: { mode: 'block', title: 'Legacy block' } }],
			boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId, targetSeconds: SECONDS_PER_SCHEDULING_DAY }],
		}));
		await repository.setChannelSchedule(channel.id, channelScheduleConfigSchema.parse({ defaultTemplateId: template.id }));
		const date = Temporal.Now.plainDateISO('UTC').add({ days: 1 });
		const midnight = date.toZonedDateTime('UTC').epochMilliseconds;
		const item = segment(midnight, midnight + 180000, { channelId: channel.id, templateId: template.id, slotId, programId: program.id });
		repository.commitMaterializedTimeline({
			channelId: channel.id, windowStart: item.start, windowEnd: item.finish, replaceFrom: item.start,
			committedAt: new Date().toISOString(), continuationAt: item.finish, inputFingerprint: 'legacy-graphics-test',
			baseState: [], finalState: [], issues: [], segments: [{ segment: item, mediaSnapshot: null, stateDelta: [] }],
		});
		const templateReads = vi.spyOn(repository, 'listScheduleTemplates');
		const contexts = await prepareGraphicsContexts(repository, channel, [item], [item], 'UTC', 'http://localhost');
		expect(contexts.get(item.id)).toMatchObject({ now: { title: 'Legacy block' }, airings: { now: { title: item.title } } });
		expect(templateReads.mock.calls).toEqual([[[template.id]]]);
	}
	finally {
		await state.close();
	}
});

describe('channel graphics', () => {
	it('offers stable protected examples, preserves YAML, and rejects deleting an assigned copy', async () => {
		const state = await fixture();
		try {
			const { repository } = state;
			expect(repository.graphics.list()).toEqual(graphicsExamples);
			expect(() => repository.graphics.delete(graphicsExamples[0]!.id)).toThrow(/protected/);
			const yaml = `# Keep this comment\n${graphicsExamples[0]!.yaml}`;
			const draft = repository.graphics.save({ name: 'My Watermark', yaml });
			expect(repository.graphics.get(draft.id)?.yaml).toBe(yaml);
			expect(() => repository.graphics.save({ name: 'MY WATERMARK', yaml })).toThrow(/already exists/);
			for (const name of ['Live Clock', 'Upcoming Ticker']) {
				const nameKey = name.toLowerCase();
				expect(() => repository.graphics.save({ name: nameKey, yaml })).toThrow(/reserved/);
				expect(() => repository.graphics.save({ name, yaml }, draft.id)).toThrow(/reserved/);

				const legacyId = randomUUID();
				await state.db.insert(graphicsPresets).values({ id: legacyId, name, nameKey, yaml });
				const updated = repository.graphics.save({ name, yaml: `# Edited legacy preset\n${yaml}` }, legacyId);
				expect(repository.graphics.get(legacyId)).toEqual(updated);
				expect(repository.graphics.list().filter(preset => preset.name === name)).toHaveLength(2);
				expect(() => repository.graphics.save({ name: nameKey, yaml }, legacyId)).toThrow(/reserved/);
			}
			const channel = await repository.createChannel(channelCreateSchema.parse({ number: '42', name: 'Test TV' }));
			expect(channel.graphicsPresetId).toBeUndefined();
			await expect(repository.updateChannel(channel.id, { graphicsPresetId: randomUUID() })).rejects.toThrow(/does not exist/);
			await repository.updateChannel(channel.id, { graphicsPresetId: draft.id });
			expect(() => repository.graphics.delete(draft.id)).toThrow(/assigned/i);
			await repository.updateChannel(channel.id, { graphicsPresetId: null });
			repository.graphics.delete(draft.id);
			expect(repository.graphics.get(draft.id)).toBeUndefined();
		}
		finally {
			await state.close();
		}
	});

	it('persists scoped assignments and resolves different stacks for primary content and filler', async () => {
		const state = await fixture();
		try {
			const { repository } = state;
			const [watermark, lowerThird, channelId, animated, shaped] = graphicsExamples;
			const saved = repository.graphics.save({ name: 'Custom overlay', yaml: shaped!.yaml });
			const channel = await repository.createChannel(channelCreateSchema.parse({ number: '8', name: 'Station', graphicsPresetId: watermark!.id }));
			const add = (presetId: string) => ({ mode: 'add' as const, presetId });
			const programInput = programCreateSchema.parse({ name: 'Main', config: { type: 'content', source: {
				type: 'library-query', libraryId: randomUUID(), filter: {},
			}, strategy: { type: 'sequential' }, graphicsAssignment: add(lowerThird!.id) } });
			const program = await repository.createProgram(programInput);
			const fillerProgram = await repository.createProgram({ ...programInput, name: 'Bumpers', config: { ...programInput.config, graphicsAssignment: add(animated!.id) } });
			const filler = (await repository.fillerPresets.save({ kind: 'pre-roll', name: 'Branded break', description: '',
				budget: { type: 'count', count: 1 }, graphicsAssignment: add(saved.id) })).preset;
			const slotId = randomUUID();
			const template = await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({ name: 'Day',
				graphicsAssignment: add(channelId!.id), slots: [{ id: slotId, startSeconds: 0, programId: program.id, graphicsAssignment: add(watermark!.id) }],
				boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId, targetSeconds: 86400 }] }));
			await repository.setChannelSchedule(channel.id, channelScheduleConfigSchema.parse({ defaultTemplateId: template.id, graphicsAssignment: { mode: 'off' } }));
			const primary = segment(0, 5000, { programId: program.id, templateId: template.id, slotId });
			const roll = segment(5000, 6000, { role: 'filler', programId: fillerProgram.id, templateId: template.id, slotId, fillerPresetId: filler.id });
			const assignments = repository.graphics.assignments({ channelId: channel.id, segments: [primary, roll] });
			expect(resolveGraphicsPresets(channel, primary, assignments).map(preset => preset.id)).toEqual([channelId!.id, lowerThird!.id, watermark!.id]);
			expect(selectGraphicsSegments([primary, roll], channel, assignments)[1]?.presets).toEqual([
				{ id: channelId!.id, text: false }, { id: watermark!.id, text: false },
				{ id: animated!.id, text: true }, { id: saved.id, text: true },
			]);
			const fallback = segment(6000, 7000, {
				role: 'filler', programId: fillerProgram.id, mediaItemId: randomUUID(), templateId: template.id, slotId,
			});
			const fallbackAssignments = repository.graphics.assignments({ channelId: channel.id, segments: [fallback] });
			expect(selectGraphicsSegments([fallback], channel, fallbackAssignments)[0]?.presets).toEqual([
				{ id: channelId!.id, text: false }, { id: watermark!.id, text: false }, { id: animated!.id, text: true },
			]);
			expect(() => repository.graphics.delete(saved.id)).toThrow(/assigned/i);
			await expect(repository.updateProgram(program.id, { config: { ...program.config, graphicsAssignment: add(randomUUID()) } })).rejects.toThrow(/does not exist/);
			await repository.updateScheduleTemplate(template.id, { slots: [{ ...template.slots[0]!, graphicsAssignment: { mode: 'replace', presetId: lowerThird!.id } }] });
			const primaryAssignments = repository.graphics.assignments({ channelId: channel.id, segments: [primary] });
			expect(primaryAssignments.has(`filler:${filler.id}`)).toBe(false);
			expect(primaryAssignments.has(`program:${fillerProgram.id}`)).toBe(false);
			expect(resolveGraphicsPresets(channel, primary, primaryAssignments)).toEqual([{ id: lowerThird!.id, text: true }]);
		}
		finally {
			await state.close();
		}
	});

	it('upgrades a pre-graphics database without altering the saved channel or opting it in', async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), 'moirai-graphics-upgrade-'));
		const filename = path.join(root, 'database.sqlite');
		const before = new Database(filename);
		const id = randomUUID();
		const authored = JSON.stringify(channelCreateSchema.parse({ number: '5', name: 'Existing station' }));
		try {
			const migrations = readMigrationJournal('drizzle');
			for (const entry of migrations) {
				if (entry.tag === '0043_graphics') {
					break;
				}
				applyNextMigration(before, 'drizzle');
			}
			before.prepare("INSERT INTO channels (id, number, number_key, name, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))").run(id, '5', '5', 'Existing station', authored);
			before.close();

			const after = createDatabase(filename, 'drizzle');
			try {
				expect(after.sqlite.prepare('SELECT config FROM channels WHERE id = ?').get(id)).toEqual({ config: authored });
				const repository = new Repository(after.db);
				expect((await repository.getChannel(id))?.graphicsPresetId).toBeUndefined();
				expect(repository.graphics.list()).toEqual(graphicsExamples);
			}
			finally {
				after.close();
			}
		}
		finally {
			if (before.open) {
				before.close();
			}
			await rm(root, { recursive: true, force: true });
		}
	});

	it('rejects aliases and reports the location of an invalid layer field', () => {
		expect(() => parseGraphics('version: 1\nlayers: &layers [*layers]')).toThrow(/aliases/);
		expect(() => parseGraphics(graphicsExamples[0]!.yaml.replace('opacity: 70', 'opacity: 170'))).toThrow(/Line \d+, layers\.0\.opacity/);
	});

	it('accepts optional boolean visibility in existing version 1 layers', () => {
		const [clock] = parseGraphics(graphicsExamples[4]!.yaml).layers;
		const parseLayer = (hidden: unknown) => parseGraphics(JSON.stringify({ version: 1, layers: [{ ...clock, hidden }] })).layers[0];
		expect(parseLayer(undefined)).not.toHaveProperty('hidden');
		expect(parseLayer(false)).toHaveProperty('hidden', false);
		expect(parseLayer(true)).toHaveProperty('hidden', true);
		expect(() => parseLayer('true')).toThrow(/layers\.0\.hidden/);
	});

	it('accepts existing gradients and validates positioned stops', () => {
		const [layer] = shapedFixture.layers;
		if (layer?.kind !== 'shape') {
			throw new Error('Expected a shape fixture');
		}
		const start = { color: '#000000', opacity: 60 };
		const end = { color: '#000000', opacity: 0 };
		const radial = { mode: 'radial', start, end };
		const linear = { angle: 90, start, end };
		const parseGradient = (gradient: unknown) => parseGraphics(JSON.stringify({
			version: 1, layers: [{ ...layer, shape: { ...layer.shape, gradient } }],
		})).layers[0];

		expect(parseGradient(radial)).toMatchObject({ shape: { gradient: radial } });
		expect(parseGradient(linear)).toMatchObject({ shape: { gradient: linear } });
		expect(() => parseGradient({ ...radial, start: { ...start, opacity: 101 } })).toThrow(/gradient\.start\.opacity/);
		expect(() => parseGradient({ ...radial, end: { ...end, color: 'transparent' } })).toThrow(/gradient\.end\.color/);
		expect(() => parseGradient({ ...radial, end: undefined })).toThrow(/gradient\.end/);
		expect(() => parseGradient({ ...radial, angle: 90 })).toThrow(/Unrecognized key.*angle/);

		const stops = [{ ...start, position: 25 }, { ...end, position: 75 }];
		for (const gradient of [radial, linear]) {
			expect(parseGradient({ ...gradient, stops })).toMatchObject({ shape: { gradient: { ...gradient, stops } } });
			expect(() => parseGradient({ ...gradient, stops: stops.toReversed() })).toThrow(/gradient\.stops\.1\.position/);
			expect(() => parseGradient({ ...gradient, stops: [stops[0], stops[0]] })).toThrow(/gradient\.stops\.1\.position/);
			for (const position of [0, 0.5, 100]) {
				expect(() => parseGradient({ ...gradient, stops: [{ ...start, position }] })).toThrow(/gradient\.stops\.0\.position/);
			}
			const tooMany = Array.from({ length: MAX_GRAPHICS_GRADIENT_STOPS + 1 }, (_, index) => ({ ...start, position: index + 1 }));
			expect(() => parseGradient({ ...gradient, stops: tooMany })).toThrow(/gradient\.stops/);
		}
	});

	it('publishes primary text and images, inherited images over filler media, and no graphics over dead air', async () => {
		const state = await fixture();
		try {
			const { repository, root } = state;
			const start = Date.now() + 60_000;
			const airingId = randomUUID();
			const primary = segment(start, start + 5000);
			const airing = { id: airingId, primarySegmentId: primary.id, start: primary.start, finish: new Date(start + 15_000).toISOString(), truncated: false };
			primary.airing = airing;
			const roll = segment(start + 5000, start + 10_000, { role: 'filler', fillerStage: 'mid-roll', airing });
			const second = segment(start + 10_000, start + 15_000, { airing });
			const next = segment(start + 15_000, start + 20_000, { title: 'Coming Up' });
			const fallback = segment(start + 20_000, start + 25_000, { role: 'filler', mediaItemId: randomUUID() });
			const gap = segment(start + 25_000, start + 30_000, { role: 'dead-air' });
			const segments = [primary, roll, second, next, fallback, gap];
			const text = shapedFixture.layers[1]!;
			const image = parseGraphics(graphicsExamples[0]!.yaml).layers[0]!;
			const yaml = `version: 1\nlayers: ${JSON.stringify([{ ...text, id: randomUUID() }, image])}`;
			const preset = repository.graphics.save({ name: 'Test graphics', yaml });
			const channel = await repository.createChannel(channelCreateSchema.parse({ number: '7', name: 'Test TV', graphicsPresetId: preset.id }));
			const contexts = graphicsContexts(channel, segments, 'Asia/Kolkata');
			expect(contexts.get(primary.id)?.next?.startTime).toBe(new Intl.DateTimeFormat('en-GB', {
				timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit',
			}).format(new Date(next.start)));
			expect(contexts.get(primary.id)?.next?.title).toBe(next.title);
			expect(contexts.get(second.id)?.now?.finish).toBe(airing.finish);
			expect(contexts.get(next.id)?.next).toBeNull();
			expect(contexts.get(primary.id)?.upcoming.map(programme => programme.title)).toEqual([next.title]);
			expect(contexts.get(second.id)?.upcoming).toEqual(contexts.get(primary.id)?.upcoming);
			expect(contexts.get(next.id)?.upcoming).toEqual([]);
			const document = parseGraphics(preset.yaml);
			const assets = repository.graphics.validateAssets(document);
			for (const context of contexts.values()) {
				for (const layer of document.layers) {
					await prepareGraphicsLayer(root, layer, assets, context, 5000, await GraphicsSnapshots.open(path.join(root, 'snapshots')), channel.video);
				}
			}
			const files = new Map([['day.json', JSON.stringify({
				version: ETV_PLAYOUT_VERSION,
				items: segments.map(span => ({
					id: `${span.id}:2026-10-02:1`, start: span.start, finish: span.finish,
					source: { source_type: 'local', path: span.playbackPath },
				})),
			})]]);
			const snapshots = await GraphicsSnapshots.open(path.join(root, 'snapshots'));
			const prepared = (await preparePlayoutGraphicsLabels(repository, channel, segments, 'UTC', 'http://localhost', 1000))!;
			const result = await decorateGraphics(root, prepared.presets, channel, prepared.segments, files, () => false, snapshots, undefined, 'UTC', undefined, prepared.contexts);
			expect(result.issue).toBeUndefined();
			const items = JSON.parse(result.files.get('day.json')!).items;
			expect(items[0].graphics.map((layer: { location: string }) => layer.location)).toEqual(['bottom_left', 'bottom_right']);
			expect(items[1].graphics.map((layer: { location: string }) => layer.location)).toEqual(['bottom_right']);
			expect(items[4].graphics.map((layer: { location: string }) => layer.location)).toEqual(['bottom_right']);
			expect(items[5].graphics).toBeUndefined();
			expect((await sharp(await readFile(items[0].graphics[0].source.path)).metadata()).hasAlpha).toBe(true);

			const delayed = await decorateGraphics(root, prepared.presets, channel, prepared.segments, files, () => true, snapshots, undefined, 'UTC', undefined, new Map());
			expect(delayed.issue).toMatch(/guide labels/i);
			const first = JSON.parse(delayed.files.get('day.json')!).items[0];
			expect(first.source.path).toBe(primary.playbackPath);
			expect(first.graphics.map((layer: { location: string }) => layer.location)).toEqual(['bottom_right']);
		}
		finally {
			await state.close();
		}
	});

	it('publishes visible attachments without preparing hidden clock, weather, or custom overlays', async () => {
		const state = await fixture();
		try {
			const start = Date.now() + 60_000;
			const span = segment(start, start + 5_000);
			const preset = randomUUID();
			const channel = await state.repository.createChannel(channelCreateSchema.parse({ number: '7', name: 'Test TV' }));
			channel.graphicsPresetId = preset;
			const files = new Map([['day.json', JSON.stringify({ version: ETV_PLAYOUT_VERSION, items: [{
				id: `${span.id}:${span.start.slice(0, 10)}`, start: span.start, finish: span.finish,
				source: { source_type: 'local', path: span.playbackPath },
			}] })]]);
			const snapshots = await GraphicsSnapshots.open(path.join(state.root, 'snapshots'));
			const contexts = new Map([[graphicsContextKey(span, start), sampleGraphicsContext]]);
			const assets = new Map();
			const [shape, text] = shapedFixture.layers;
			const target = { ...text!, hidden: false, withinSource: false };
			const attached: GraphicsLayer = { ...shape!, attachment: { layerId: target.id, anchor: 'center_right', offsetX: 4, offsetY: 0 } };
			await prepareGraphicsLayer(state.root, target, assets, sampleGraphicsContext, 5_000, snapshots, channel.video);
			const prepareAttachment = transformedGraphics(state.root, [target, attached], assets, sampleGraphicsContext, snapshots, channel.video, undefined, channel.ffmpegPath, 'ffprobe');
			await prepareAttachment(attached, 5_000);

			const [clock] = parseGraphics(graphicsExamples[4]!.yaml).layers;
			const weather = parseGraphics(graphicsExamples[6]!.yaml).layers.find(layer => layer.kind === 'weather');
			const otherLayers = parseGraphics(JSON.stringify({ version: 1, layers: [
				{ ...clock, hidden: true }, { ...weather, hidden: true },
				{ id: randomUUID(), kind: 'custom', customLayerId: randomUUID(), hidden: true, width: 30, height: 15,
					anchor: 'center', horizontalMargin: 0, verticalMargin: 0, withinSource: false, opacity: 100, timing: { mode: 'always' } },
			] })).layers;
			const clockLayer = vi.fn(async () => null);
			const weatherLayer = vi.fn(async () => null);
			const weatherAvailable = vi.fn(() => true);
			const customLayer = vi.fn(async () => null);
			const publish = (layers: GraphicsLayer[]) => decorateGraphics(
				state.root,
				new Map([[preset, { document: { version: 1, layers }, assets }]]),
				channel,
				[span],
				files,
				() => false,
				snapshots,
				undefined,
				'UTC',
				{ layer: clockLayer },
				contexts,
				{ layer: weatherLayer },
				weatherAvailable,
				undefined,
				undefined,
				undefined,
				{ layer: customLayer, resume: vi.fn() },
			);

			const shown = await publish([target, attached]);
			expect(shown.issue).toBeUndefined();
			const shownLayers = JSON.parse(shown.files.get('day.json')!).items[0].graphics;
			expect(shownLayers).toHaveLength(2);
			const mixed = await publish([{ ...target, hidden: true }, ...otherLayers, attached]);
			expect(mixed.issue).toBeUndefined();
			expect(JSON.parse(mixed.files.get('day.json')!).items[0].graphics).toEqual([shownLayers[1]]);
			const hidden = await publish([{ ...target, hidden: true }, ...otherLayers, { ...attached, hidden: true }]);
			expect(hidden.issue).toBeUndefined();
			expect(JSON.parse(hidden.files.get('day.json')!).items[0].graphics).toBeUndefined();
			for (const result of [mixed, hidden]) {
				expect(result.weatherDemands).toEqual([]);
				expect(result.customCanvases.size).toBe(0);
			}
			for (const prepare of [clockLayer, weatherLayer, weatherAvailable, customLayer]) {
				expect(prepare).not.toHaveBeenCalled();
			}
		}
		finally {
			await state.close();
		}
	});

	it('prepares the intrinsic overlay size for a timed dynamic RTSP item', async () => {
		const { repository, root, close } = await fixture();
		try {
			const layer = { ...shapedFixture.layers[0], timing: { mode: 'once', phase: 2000, fade: 500, hold: 1000 } };
			const preset = repository.graphics.save({ name: 'Timed RTSP graphic', yaml: JSON.stringify({ version: 1, layers: [layer] }) });
			const channel = await repository.createChannel(channelCreateSchema.parse({ number: '8', name: 'Camera', graphicsPresetId: preset.id }));
			const at = Date.now();
			const span = segment(at, at + 5000, { channelId: channel.id });
			const files = new Map([['day.json', JSON.stringify({ version: ETV_PLAYOUT_VERSION, items: [{
				id: `external:${span.id}:2026-01-15`, start: span.start, finish: span.finish,
				source: { source_type: 'dynamic', uri: 'http://127.0.0.1/resolved-item' },
			}] })]]);
			const snapshots = await GraphicsSnapshots.open(path.join(root, 'snapshots'));
			const result = await decorateGraphics(root, repository.graphics.preparePresets(new Set([preset.id])), channel, [span], files, () => false, snapshots);
			const [{ graphics: [published] }] = JSON.parse(result.files.get('day.json')!).items;
			const { width, height } = await sharp(published.source.path).metadata();
			expect(result.rtspSizes.get(published.source.path)).toMatchObject({ width, height });
			expect(published.source.source_type).toBe('local');
		}
		finally {
			await close();
		}
	});

	it('uses native cutoff and rejects unbounded periodic expansion', () => {
		expect(graphicsTiming({ mode: 'once', phase: 3000, fade: 1000, hold: 6000 }, 60_000)).toMatchObject({
			clock: 'content', phase_offset_ms: 3000, disable_after_ms: 3001,
		});
		const periodic = { mode: 'periodic', clock: 'wall', phase: 0, fade: 1, hold: 98, frequency: 100 } as const;
		expect(graphicsTiming(periodic, periodic.frequency * MAX_GRAPHICS_APPEARANCES)).toBeDefined();
		expect(() => graphicsTiming(periodic, periodic.frequency * (MAX_GRAPHICS_APPEARANCES + 1))).toThrow(/appearances/);
	});

	it('keeps the main source playable and restores an overlay on a later preparation', async () => {
		const state = await fixture();
		try {
			const { repository, root } = state;
			const assetId = randomUUID();
			repository.graphics.addAsset({ id: assetId, name: 'missing.png', kind: 'image', format: 'png', protected: false });
			const [layer] = parseGraphics(graphicsExamples[0]!.yaml).layers;
			const preset = repository.graphics.save({ name: 'Missing asset', yaml: `version: 1\nlayers: ${JSON.stringify([{ ...layer, assetId }])}` });
			const channel = await repository.createChannel(channelCreateSchema.parse({ number: '7', name: 'Test TV', graphicsPresetId: preset.id }));
			const start = Date.now() + 60_000;
			const span = segment(start, start + 5000);
			const source = { source_type: 'local', path: span.playbackPath };
			const files = new Map([['day.json', JSON.stringify({ version: ETV_PLAYOUT_VERSION, items: [{ id: `${span.id}:2026-10-02`, start: span.start, finish: span.finish, source }] })]]);
			const result = await decorateGraphics(root, repository.graphics.preparePresets(graphicsPresetIds(channel, [span])), channel, [span], files, () => false, await GraphicsSnapshots.open(path.join(root, 'snapshots')));
			expect(result.issue).toBeTruthy();
			expect(JSON.parse(result.files.get('day.json')!).items[0]).toMatchObject({ source });
			expect(JSON.parse(result.files.get('day.json')!).items[0].graphics).toBeUndefined();

			const bundled = await graphicsAssetPath(root, exampleGraphicsAssets[0]!);
			await publishGraphicsFile(path.join(root, 'assets', `${assetId}.png`), await readFile(bundled));
			const retried = await decorateGraphics(root, repository.graphics.preparePresets(graphicsPresetIds(channel, [span])), channel, [span], files, () => false, await GraphicsSnapshots.open(path.join(root, 'snapshots')));
			expect(retried.issue).toBeUndefined();
			expect(JSON.parse(retried.files.get('day.json')!).items[0].graphics).toHaveLength(1);
		}
		finally {
			await state.close();
		}
	});

	it('rasterizes a rounded rectangle with transparent corners and an opaque fill', async () => {
		const state = await fixture();
		try {
			const document = shapedFixture;
			const snapshots = await GraphicsSnapshots.open(path.join(state.root, 'snapshots'));
			const layer = await prepareGraphicsLayer(
				state.root,
				document.layers[0]!,
				state.repository.graphics.validateAssets(document),
				sampleGraphicsContext,
				5000,
				snapshots,
				{ width: 1920, height: 1080 },
			);
			expect(layer).toMatchObject({ kind: 'media', location: 'bottom_left', width_percent: 34 });
			const { data, info } = await sharp(layer!.source.path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
			expect(data[3]).toBe(0);
			const center = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 4;
			expect([...data.subarray(center, center + 4)]).toEqual([16, 60, 54, 255]);
		}
		finally {
			await state.close();
		}
	});

	it.each([0, 90])('rasterizes both gradient colors and alpha with shape rotation %i', async rotation => {
		const state = await fixture();
		try {
			const [example] = shapedFixture.layers;
			if (example?.kind !== 'shape') {
				throw new Error('Expected a shape example');
			}
			const document = parseGraphics(JSON.stringify({ version: 1, layers: [{
				...example, anchor: 'center', horizontalMargin: 0, verticalMargin: 0, withinSource: false, width: undefined, rotation,
				shape: { ...example.shape, width: 100, height: 100, strokeWidth: 0, gradient: {
					angle: 90, start: { color: '#FF0000', opacity: 100 }, end: { color: '#0000FF', opacity: 20 },
				} },
			}] }));
			const [layer] = document.layers;
			const snapshots = await GraphicsSnapshots.open(path.join(state.root, 'snapshots'));
			const video = channelCreateSchema.parse({ number: '1', name: 'Gradient' }).video;
			const assets = state.repository.graphics.validateAssets(document);
			const rendered = rotation
				? await transformedGraphics(state.root, document.layers, assets, sampleGraphicsContext, snapshots, video, undefined, null, 'ffprobe')(layer!, 5000)
				: await prepareGraphicsLayer(state.root, layer!, assets, sampleGraphicsContext, 5000, snapshots, video);
			const { data, info } = await sharp(rendered!.source.path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
			const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
			const [startR, , startB, startAlpha] = rotation ? pixel(50, 5) : pixel(5, 50);
			const [endR, , endB, endAlpha] = rotation ? pixel(50, 94) : pixel(94, 50);
			expect(startR!).toBeGreaterThan(startB!);
			expect(endB!).toBeGreaterThan(endR!);
			expect(startAlpha!).toBeGreaterThan(230);
			expect(endAlpha!).toBeLessThan(80);
		}
		finally {
			await state.close();
		}
	});

	it.each([
		{ primitive: 'rectangle', rotation: 0 },
		{ primitive: 'roundedRectangle', rotation: 0 },
		{ primitive: 'ellipse', rotation: 90 },
	] as const)('rasterizes a centered radial fade in a $primitive rotated $rotation degrees', async ({ primitive, rotation }) => {
		const state = await fixture();
		try {
			const [example] = shapedFixture.layers;
			if (example?.kind !== 'shape') {
				throw new Error('Expected a shape fixture');
			}
			const document = parseGraphics(JSON.stringify({ version: 1, layers: [{
				...example, anchor: 'center', horizontalMargin: 0, verticalMargin: 0, withinSource: false, rotation,
				width: rotation ? 20 : undefined, height: rotation ? 25 : undefined,
				shape: { ...example.shape, primitive, width: 160, height: 80, strokeWidth: 0, gradient: {
					mode: 'radial', start: { color: '#000000', opacity: 60 }, end: { color: '#000000', opacity: 0 },
				} },
			}] }));
			const [layer] = document.layers;
			const snapshots = await GraphicsSnapshots.open(path.join(state.root, 'snapshots'));
			const video = channelCreateSchema.parse({ number: '1', name: 'Gradient', video: { width: 640, height: 360 } }).video;
			const assets = state.repository.graphics.validateAssets(document);
			const rendered = rotation
				? await transformedGraphics(state.root, document.layers, assets, sampleGraphicsContext, snapshots, video, undefined, null, 'ffprobe')(layer!, 5000)
				: await prepareGraphicsLayer(state.root, layer!, assets, sampleGraphicsContext, 5000, snapshots, video);
			const { data, info } = await sharp(rendered!.source.path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
			const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
			const x = Math.floor(info.width / 2);
			const y = Math.floor(info.height / 2);
			const [red, green, blue, alpha] = pixel(x, y);
			expect([red, green, blue]).toEqual([0, 0, 0]);
			expect(alpha).toBeGreaterThanOrEqual(145);
			expect(alpha).toBeLessThanOrEqual(153);
			for (const [sampleX, sampleY] of [[Math.floor(x / 2), y], [x, Math.floor(y / 2)]] as const) {
				const middleAlpha = pixel(sampleX, sampleY)[3];
				expect(middleAlpha).toBeGreaterThan(65);
				expect(middleAlpha).toBeLessThan(85);
			}
			for (const [sampleX, sampleY] of [[0, y], [info.width - 1, y], [x, 0], [x, info.height - 1], [0, 0]] as const) {
				expect(pixel(sampleX, sampleY)[3]).toBeLessThan(6);
			}
		}
		finally {
			await state.close();
		}
	});

	it.each(['linear', 'radial'] as const)('rasterizes authored colors and alpha at both intermediate %s stops', async mode => {
		const [layer] = shapedFixture.layers;
		if (layer?.kind !== 'shape') {
			throw new Error('Expected a shape fixture');
		}
		const paint = {
			start: { color: '#000000', opacity: 100 }, end: { color: '#FFFFFF', opacity: 0 },
			stops: [{ position: 25, color: '#FF0000', opacity: 80 }, { position: 75, color: '#0000FF', opacity: 30 }],
		};
		const geometry = {
			...layer.shape, primitive: 'rectangle' as const, width: 201, height: 101, strokeWidth: 0,
			gradient: mode === 'linear' ? { angle: 90, ...paint } : { mode, ...paint },
		};
		const { data, info } = await sharp(Buffer.from(graphicsShapeSvg(geometry))).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
		const pixel = (x: number) => [...data.subarray((50 * info.width + x) * 4, (50 * info.width + x) * 4 + 4)];
		const [first, second] = mode === 'linear' ? [pixel(50), pixel(150)] : [pixel(125), pixel(175)];
		expect(first[0]).toBeGreaterThan(245);
		expect(first[2]).toBeLessThan(10);
		expect(first[3]).toBeGreaterThanOrEqual(200);
		expect(first[3]).toBeLessThanOrEqual(208);
		expect(second[0]).toBeLessThan(10);
		expect(second[2]).toBeGreaterThan(245);
		expect(second[3]).toBeGreaterThanOrEqual(72);
		expect(second[3]).toBeLessThanOrEqual(81);
	});

	it('materializes the animated example with multiple GIF frames', async () => {
		const state = await fixture();
		try {
			const document = parseGraphics(graphicsExamples[3]!.yaml);
			const layer = await prepareGraphicsLayer(state.root, document.layers[0]!, state.repository.graphics.validateAssets(document), sampleGraphicsContext, 5000, await GraphicsSnapshots.open(path.join(state.root, 'snapshots')), { width: 1920, height: 1080 });
			expect((await sharp(layer!.source.path, { animated: true }).metadata()).pages).toBeGreaterThan(1);
		}
		finally {
			await state.close();
		}
	});
});

const engine = process.env.MOIRAI_TEST_GRAPHICS_ENGINE;

it.each([6, 7])('centers the weather preset %i and aligns its eyebrow with the bezel', index => {
	const { layers } = parseGraphics(graphicsExamples[index]!.yaml);
	const bezel = layers.find(layer => layer.name === 'Weather Bezel');
	const eyebrow = layers.find(layer => layer.name === 'Location Badge');
	const weather = layers.find(layer => layer.kind === 'weather');
	if (bezel?.kind !== 'shape' || eyebrow?.kind !== 'shape' || !weather) {
		throw new Error('Expected separate bezel, eyebrow, and weather layers');
	}

	for (const frame of [{ width: 1920, height: 1080 }, { width: 640, height: 480 }]) {
		const geometry = resolveGraphicsGeometry([bezel, eyebrow, weather], new Map([[bezel.id, bezel.shape], [eyebrow.id, eyebrow.shape]]), frame);
		const inner = geometry.get(weather.id)!.bounds;
		const outer = geometry.get(bezel.id)!.bounds;
		const badge = geometry.get(eyebrow.id)!.bounds;
		const left = inner.x - outer.x;
		const right = outer.x + outer.width - (inner.x + inner.width);
		const top = inner.y - outer.y;
		const bottom = outer.y + outer.height - (inner.y + inner.height);
		expect(Math.min(left, right, top, bottom)).toBeGreaterThan(0);
		expect(Math.abs(left - right)).toBeLessThanOrEqual(2);
		expect(Math.abs(top - bottom)).toBeLessThanOrEqual(2);
		expect(Math.abs(badge.x + badge.width - (outer.x + outer.width))).toBeLessThanOrEqual(1);

		if (weather.weather.presentation.mode === 'forecast' && frame.width === 1920) {
			const sample = sampleWeatherView(weather.weather, graphicsSampleStart);
			const fitted = weatherGraphicLayout(sample, weather.weather, inner.width, inner.height);
			const horizontal = (outer.width - fitted.width * fitted.scale) / 2;
			const vertical = (outer.height - fitted.height * fitted.scale) / 2;
			expect(Math.abs(horizontal - vertical)).toBeLessThanOrEqual(10);
		}
	}
});

it('centers capped weather rasters inside their authored boxes on 8K output', async () => {
	const frame = { width: 7680, height: 4320 };
	const { video } = channelCreateSchema.parse({ number: '8', name: '8K', video: frame });
	const forecast = parseGraphics(graphicsExamples[7]!.yaml).layers.find(layer => layer.kind === 'weather')!;
	const canvas = await openGraphicsWeather();
	try {
		const start = Date.now();
		const tall = { ...forecast, anchor: 'center' as const, height: 100, verticalMargin: 0 };
		for (const layer of [forecast, tall]) {
			const { bounds } = resolveGraphicsGeometry([layer], new Map(), frame).get(layer.id)!;
			const overlay = await canvas.layer(layer, start, start + 5_000, video, undefined, 'ffprobe');
			const origin = overlay!.layout.origin;
			const raster = overlay!.source.probe_hint.video[0]!;
			expect(raster.width).toBeLessThan(bounds.width);
			if (layer === tall) {
				expect(raster.height).toBeLessThan(bounds.height);
			}
			expect(Math.abs(origin.x + raster.width / 2 - (bounds.x + bounds.width / 2))).toBeLessThanOrEqual(1);
			expect(Math.abs(origin.y + raster.height / 2 - (bounds.y + bounds.height / 2))).toBeLessThanOrEqual(1);
		}
	}
	finally {
		await canvas.close();
	}
});

it.each([6, 7])('publishes the weather preset %i decorations when its source needs credentials', async index => {
	const state = await fixture();
	const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
	try {
		const preset = graphicsExamples[index]!;
		const span = segment(Date.now() + 60_000, Date.now() + 65_000);
		const channel = await state.repository.createChannel(channelCreateSchema.parse({
			number: '7', name: 'Weather station', video: { width: 640, height: 360 }, graphicsPresetId: preset.id,
		}));
		const prepared = (await preparePlayoutGraphicsLabels(state.repository, channel, [span], 'UTC', 'http://localhost', 1000))!;
		expect(prepared.contexts).toBeUndefined();
		const input = new Map([['day.json', JSON.stringify({ version: ETV_PLAYOUT_VERSION, items: [{
			id: span.id, start: span.start, finish: span.finish, source: { source_type: 'local', path: span.playbackPath },
		}] })]]);
		const snapshots = await GraphicsSnapshots.open(path.join(state.root, 'snapshots'));
		const result = await decorateGraphics(state.root, prepared.presets, channel, prepared.segments, input, () => false, snapshots, undefined, 'UTC', undefined, new Map(), { layer: vi.fn() }, () => false);
		const graphics = JSON.parse(result.files.get('day.json')!).items[0].graphics;
		const layers = parseGraphics(preset.yaml).layers;
		expect(result.issue).toContain('weather source is missing or needs credentials');
		expect(result.weatherDemands).toHaveLength(1);
		expect(graphics).toHaveLength(layers.filter(layer => layer.kind !== 'weather').length);
		expect(graphics.every((layer: { kind: string }) => layer.kind === 'media')).toBe(true);
	}
	finally {
		clock.mockRestore();
		await state.close();
	}
});

function currentWeatherCanvasPlacements(x: number, y: number, width: number, height: number) {
	const placement = { kind: 'canvas', layout: { mode: 'region', origin: { x, y } },
		source: { probe_hint: { video: [{ width, height }] } } };
	return [placement, placement];
}

it.each(['hls-live', 'rtsp-live'] as const)('publishes native weather placement for %s with cached dimensions', async sourceType => {
	const state = await fixture();
	let canvas: GraphicsWeather | undefined;
	try {
		canvas = await openGraphicsWeather();
		const programId = randomUUID();
		const presetId = randomUUID();
		const channel = await state.repository.createChannel(channelCreateSchema.parse({
			number: '7', name: 'Native weather', video: { width: null, height: null }, graphicsPresetId: null,
		}));
		channel.graphicsPresetId = presetId;
		const start = Date.now() + 60_000;
		const spans = [0, 5_000].map(offset => segment(start + offset, start + offset + 5_000, { programId, externalSourceType: sourceType }));
		const document = parseGraphics(JSON.stringify({ version: 1, layers: [{
			id: randomUUID(), kind: 'weather', anchor: 'center', horizontalMargin: 0, verticalMargin: 0, opacity: 100,
			withinSource: false, timing: { mode: 'always' }, width: 40, height: 50,
			weather: { source: 'mock', location: { latitude: 37, longitude: -122 }, units: 'imperial',
				presentation: { mode: 'current' }, fields: ['temperature'], unavailable: 'hide' },
		}] }));
		const presets = new Map([[presetId, { document, assets: new Map() }]]);
		const filename = 'day.json';
		const files = new Map([[filename, JSON.stringify(toEtvPlayout(spans.map(span => ({
			type: sourceType === 'rtsp-live' ? 'external-rtsp' as const : 'http' as const, live: true,
			id: `external:${span.id}:${span.start.slice(0, 10)}`, start: span.start, finish: span.finish,
			uri: 'http://127.0.0.1:9/feed', inPointMs: null, outPointMs: null,
		}))))]]);
		const snapshots = await GraphicsSnapshots.open(path.join(state.root, 'snapshots'));
		const dimensions = vi.fn<() => { width: number; height: number; aspect: number } | undefined>();
		const segments = selectGraphicsSegments(spans);
		const publish = () => decorateGraphics(
			state.root,
			presets,
			channel,
			segments,
			files,
			() => true,
			snapshots,
			'/ffprobe-must-not-run',
			'UTC',
			undefined,
			undefined,
			canvas,
			undefined,
			dimensions,
		);
		const pending = await publish();
		expect(pending.issue).toContain('waiting for the external feed');
		expect(pending.weatherDemands).toHaveLength(2);
		expect(dimensions).toHaveBeenCalledExactlyOnceWith(programId, sourceType);

		dimensions.mockClear().mockReturnValue({ width: 640, height: 360, aspect: 16 / 9 });
		const ready = await publish();
		expect(ready.issue).toBeUndefined();
		expect(dimensions).toHaveBeenCalledExactlyOnceWith(programId, sourceType);
		const { items } = JSON.parse(ready.files.get(filename)!);
		for (const item of items) {
			expect(item.graphics).toMatchObject(currentWeatherCanvasPlacements(192, 90, 256, 180));
		}
	}
	finally {
		await canvas?.close();
		await state.close();
	}
});

it.each([
	{ video: { width: null, height: null }, expected: [[0, 320, 240], [0, 640, 360]] },
	{ video: { width: 640, height: 360 }, expected: [[80, 320, 180], [0, 320, 180]] },
] as const)('uses the selected remote video dimensions per part for $video.width by $video.height output', async ({ video, expected }) => {
	const state = await fixture();
	let canvas: GraphicsWeather | undefined;
	try {
		canvas = await openGraphicsWeather();
		const presetId = randomUUID();
		const channel = await state.repository.createChannel(channelCreateSchema.parse({
			number: '7', name: 'Remote library weather', video: { ...video, scalingMode: 'scale_and_pad' }, graphicsPresetId: null,
		}));
		channel.graphicsPresetId = presetId;
		const serverId = randomUUID();
		const parts = ['first', 'second'].map(part => remotePlaybackReference(serverId, part));
		const start = Date.now() + 60_000;
		const span = segment(start, start + 10_000, { channelId: channel.id, mediaItemId: randomUUID(), playbackPath: parts[0]!,
			playbackParts: parts.map(playbackPath => ({ playbackPath, durationSeconds: 5 })) });
		const metadata = vi.spyOn(state.repository, 'audioMetadata').mockResolvedValue(new Map([
			[parts[0]!, { streams: [
				{ type: 'video', index: 0, isAttachedPicture: true, width: 100, height: 100 },
				{ type: 'video', index: 3, width: 640, height: 480 },
				{ type: 'video', index: 4, width: 1920, height: 1080 },
			] }],
			[parts[1]!, { streams: [{ type: 'video', index: 2, width: 1280, height: 720 }] }],
		]));
		const guide = { channels: [{ preview: { segments: [span] } }] } as Parameters<typeof prepareMediaStreams>[2];
		const streams = await prepareMediaStreams(state.repository, channel, guide, []);
		expect(metadata).toHaveBeenCalledExactlyOnceWith([span.mediaItemId]);

		const document = parseGraphics(JSON.stringify({ version: 1, layers: [{
			id: randomUUID(), kind: 'weather', anchor: 'top_left', horizontalMargin: 0, verticalMargin: 0, opacity: 100,
			withinSource: true, timing: { mode: 'always' }, width: 50, height: 50,
			weather: { source: 'mock', location: { latitude: 37, longitude: -122 }, units: 'imperial',
				presentation: { mode: 'current' }, fields: ['temperature'], unavailable: 'hide' },
		}] }));
		const filename = 'day.json';
		const remote = { origin: 'http://127.0.0.1:9', secret: 'fixture' };
		const items = playoutItems(
			span,
			Temporal.Instant.from(span.start),
			Temporal.Instant.from(span.finish),
			span.start.slice(0, 10),
			undefined,
			streams.audio,
			streams.video,
			remote,
		);
		const files = new Map([[filename, JSON.stringify(toEtvPlayout(items))]]);
		const result = await decorateGraphics(
			state.root,
			new Map([[presetId, { document, assets: new Map() }]]),
			channel,
			selectGraphicsSegments([span]),
			files,
			() => false,
			await GraphicsSnapshots.open(path.join(state.root, 'snapshots')),
			'/ffprobe-must-not-run',
			'UTC',
			undefined,
			undefined,
			canvas,
			undefined,
			undefined,
			remote,
			streams.remoteVideoGeometry,
		);
		expect(result.issue).toBeUndefined();
		expect(JSON.parse(result.files.get(filename)!).items).toMatchObject(expected.map(([x, width, height], index) => ({
			tracks: { video: { stream_index: [3, 2][index] } },
			graphics: currentWeatherCanvasPlacements(x, 0, width, height),
		})));
	}
	finally {
		await canvas?.close();
		await state.close();
	}
});

it.each(['still', 'gallery'] as const)('labels fixture data for configured sources and reports temporary %s raster failures', async mode => {
	const state = await fixture();
	const raster = vi.spyOn(weatherArtwork, 'rasterWeather').mockRejectedValueOnce(new Error('timeout: 10% complete\nVipsImage: killed for image "temp"'));
	try {
		const config = loadConfig({ dataDir: state.root });
		const example = graphicsExamples[6]!;
		const document = parseGraphics(example.yaml);
		const layer = document.layers.find(item => item.kind === 'weather')!;
		layer.weather.source = randomUUID();
		const preset = { ...example, yaml: JSON.stringify(document) };
		const preview = mode === 'gallery' ? getGraphicsSampleClip(config, state.repository, preset)
			: renderGraphicsPreview(config, state.repository, parseGraphics(preset.yaml), null, 5000);
		await expect(preview).rejects.toMatchObject({ stage: 'layers', reason: 'timeout', statusCode: 503 });
		expect(raster.mock.calls[0]?.[1].sample).toBe(true);
	}
	finally {
		raster.mockRestore();
		await state.close();
	}
});

it('uses a fixed upcoming strip with two, one, or zero scheduled entries', async () => {
	const ticker = parseGraphics(graphicsExamples[5]!.yaml).layers.find(layer => layer.kind === 'text' && layer.text.includes('upcoming'));
	if (ticker?.kind !== 'text') {
		throw new Error('Expected an upcoming title layer');
	}
	const liquid = createBoundedLiquid({ parseLimit: 4096, renderLimit: 100 });
	const first = { ...sampleGraphicsContext.upcoming[0]!, title: 'A very long programme title for the strip' };
	const second = sampleGraphicsContext.upcoming[1]!;
	const two = await liquid.parseAndRender(ticker.text, { upcoming: [first, second] });
	expect(two).toContain('14:30');
	expect(two).toContain('...');
	expect(two).toContain('│');
	expect(two).toContain('15:30');
	expect(await liquid.parseAndRender(ticker.text, { upcoming: [first] })).not.toContain('│');
	expect(await liquid.parseAndRender(ticker.text, { upcoming: [] })).toBe('Schedule to be announced');
});

it('resolves attachments to transformed bounds in either draw order and rejects cycles', () => {
	const [shape, text] = shapedFixture.layers;
	const target = { ...shape!, rotation: 90 };
	const child = { ...text!, anchor: 'center_left' as const, attachment: { layerId: target.id, anchor: 'center_left' as const, offsetX: 4, offsetY: 0 } };
	const geometry = resolveGraphicsGeometry([child, target], new Map([[target.id, { width: 720, height: 140 }], [child.id, { width: 190, height: 42 }]]), { width: 1920, height: 1080 });
	const parent = geometry.get(target.id)!.bounds;
	const attached = geometry.get(child.id)!.bounds;
	expect(attached.x).toBeCloseTo(parent.x + parent.width * 0.04);
	expect(attached.y + attached.height / 2).toBeCloseTo(parent.y + parent.height / 2);
	expect(() => parseGraphics(JSON.stringify({ version: 1, layers: [child, {
		...target, attachment: { layerId: child.id, anchor: 'center', offsetX: 0, offsetY: 0 },
	}] }))).toThrow(/cycle/);
});

it('keeps a corner-anchored shape and an edge-attached text layer centered as each rotates', () => {
	const [shape, text] = shapedFixture.layers;
	const target = { ...shape!, anchor: 'bottom_right' as const };
	const child = { ...text!, anchor: 'center_left' as const, attachment: { layerId: target.id, anchor: 'center_left' as const, offsetX: 4, offsetY: 0 } };
	const sizes = new Map([[target.id, { width: 720, height: 140 }], [child.id, { width: 190, height: 42 }]]);
	const frame = { width: 1920, height: 1080 };
	const baseline = resolveGraphicsGeometry([target, child], sizes, frame);
	const turnedTarget = resolveGraphicsGeometry([{ ...target, rotation: 90 }, child], sizes, frame);
	const turnedChild = resolveGraphicsGeometry([target, { ...child, rotation: 90 }], sizes, frame);
	for (const [id, after] of [[target.id, turnedTarget], [child.id, turnedChild]] as const) {
		const before = baseline.get(id)!.bounds;
		const rotated = after.get(id)!.bounds;
		expect(rotated.width).toBeCloseTo(before.height);
		expect(rotated.x + rotated.width / 2).toBeCloseTo(before.x + before.width / 2);
		expect(rotated.y + rotated.height / 2).toBeCloseTo(before.y + before.height / 2);
	}
});

it.skipIf(!engine || !existsSync(engine))('renders a large eight-day weather graphic through native playout', async () => {
	const state = await fixture();
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const weather = {
			id: randomUUID(), kind: 'weather', width: 80, height: 45, anchor: 'center', opacity: 100,
			horizontalMargin: 0, verticalMargin: 0, withinSource: false, timing: { mode: 'always' },
			weather: { source: 'mock', location: { latitude: 37.323, longitude: -122.032 }, locationName: 'Mountain Resort',
				presentation: { mode: 'forecast', start: 0, end: 7 }, units: 'imperial',
				fields: ['conditions', 'temperature', 'wind', 'sunrise', 'sunset'], unavailable: 'hide' },
		} as const;
		const png = await renderGraphicsSampleClip(config, state.repository, { version: 1, layers: [{ ...weather, weather: { ...weather.weather, fields: [...weather.weather.fields] } }] });
		expect(png.subarray(4, 8).toString('ascii')).toBe('ftyp');
	}
	finally {
		await state.close();
	}
}, 20_000);

it.skipIf(!engine || !existsSync(engine)).each([6, 7])('renders the bundled weather preset %i as a gallery clip', async index => {
	const state = await fixture();
	const render = weatherArtwork.rasterWeather;
	const raster = index === 6 ? vi.spyOn(weatherArtwork, 'rasterWeather').mockImplementationOnce(render).mockImplementationOnce(async (...args) => {
		await new Promise(resolve => setTimeout(resolve, weatherArtwork.weatherLoopFrameMs + 25));
		return render(...args);
	}) : undefined;
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const preset = graphicsExamples[index]!;
		const clip = await getGraphicsSampleClip(config, state.repository, preset);
		const file = path.join(state.root, 'weather-example.mp4');
		await writeFile(file, clip);
		const { stdout } = await runGraphicsProcess('ffprobe', [
			'-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
		]);
		expect(Number(stdout)).toBeCloseTo(6, 0);
		const { stdout: pixels } = await runGraphicsProcess('ffmpeg', [
			'-v', 'error', '-ss', '2', '-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
		], { encoding: 'buffer' });
		let accentPixels = 0;
		for (let pixel = 0; pixel < pixels.length; pixel += 3) {
			const red = pixels[pixel]!;
			if (pixels[pixel + 1]! > red + 65 && pixels[pixel + 2]! > red + 45) {
				accentPixels++;
			}
		}
		expect(accentPixels).toBeGreaterThan(60);
		if (index === 6) {
			await expectSustainedWeatherMotion(file);
		}
	}
	finally {
		raster?.mockRestore();
		await state.close();
	}
}, 35_000);

/** Compare the Current Conditions raincloud region throughout the gallery clip. */
async function expectSustainedWeatherMotion(file: string): Promise<void> {
	const { stdout: pixels } = await runGraphicsProcess('ffmpeg', [
		'-v', 'error', '-i', file, '-vf', "crop=110:86:77:126,select='not(mod(n,4))'",
		'-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
	], { encoding: 'buffer' });
	const frameBytes = 110 * 86 * 3;
	const frameCount = pixels.length / frameBytes;
	expect(frameCount).toBeGreaterThan(20);
	const changes: number[] = [];
	for (let offset = 0; offset < pixels.length; offset += frameBytes) {
		let bright = 0;
		let changed = 0;
		for (let pixel = offset; pixel < offset + frameBytes; pixel += 3) {
			const red = pixels[pixel]!;
			const green = pixels[pixel + 1]!;
			const blue = pixels[pixel + 2]!;
			if (Math.min(red, green, blue) > 204) {
				bright++;
			}
			if (offset && Math.abs(red - pixels[pixel - frameBytes]!) > 14) {
				changed++;
			}
		}
		expect(bright).toBeGreaterThan(50);
		changes.push(changed);
	}
	expect(Math.min(...changes.slice(1))).toBeGreaterThan(25);
}

it.skipIf(!engine || !existsSync(engine))('renders a rotated animated overlay and attached text through Next', async () => {
	const state = await fixture();
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const [media] = parseGraphics(graphicsExamples[3]!.yaml).layers;
		const [, text] = shapedFixture.layers;
		const rotated = { ...media!, rotation: 25 };
		const attached = { ...text!, rotation: -10, attachment: { layerId: rotated.id, anchor: 'top_left' as const, offsetX: -100, offsetY: -20 } };
		const rendered = await renderGraphicsPreview(config, state.repository, { version: 1, layers: [rotated, attached] }, null, 5000);
		const blank = await renderGraphicsPreview(config, state.repository, { version: 1, layers: [] }, null, 5000);
		expect(rendered.equals(blank)).toBe(false);

		const emptyTarget = { ...text!, text: '{{ now.missing }}' };
		const warnings: string[] = [];
		const withMissingTarget = await renderGraphicsPreview(config, state.repository, { version: 1, layers: [emptyTarget, {
			...rotated, attachment: { layerId: emptyTarget.id, anchor: 'center', offsetX: 0, offsetY: 0 },
		}] }, null, 5000, false, warning => warnings.push(warning));
		expect(withMissingTarget.equals(blank)).toBe(true);
		expect(warnings).toEqual([expect.stringContaining('no measurable bounds')]);
	}
	finally {
		await state.close();
	}
}, 30_000);

it.skipIf(!engine || !existsSync(engine))('omits hidden artwork from rendered previews and preserves its attachment bounds', async () => {
	const state = await fixture();
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const [shape, text] = shapedFixture.layers;
		const [clock] = parseGraphics(graphicsExamples[4]!.yaml).layers;
		const [wallClockText] = parseGraphics(graphicsExamples[2]!.yaml).layers;
		const attached: GraphicsLayer = { ...text!, attachment: { layerId: shape!.id, anchor: 'center_left', offsetX: 4, offsetY: 0 } };
		const render = (layers: GraphicsLayer[]) => renderGraphicsPreview(config, state.repository, { version: 1, layers }, null, 5000, true);
		const blank = await render([]);
		const transparentTarget = await render([{ ...shape!, opacity: 0 }, attached]);
		const hidden: GraphicsLayer[] = [{ ...shape!, hidden: true }, { ...clock!, hidden: true }, { ...wallClockText!, hidden: true }];
		const mixed = await render([...hidden, attached]);
		expect(mixed.equals(transparentTarget)).toBe(true);
		expect(mixed.equals(blank)).toBe(false);
		expect((await render([...hidden, { ...attached, hidden: true }])).equals(blank)).toBe(true);
	}
	finally {
		await state.close();
	}
}, 30_000);

it.skipIf(!engine || !existsSync(engine))('admits an explicit preview behind an active gallery sample', async () => {
	const state = await fixture();
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const document = parseGraphics(graphicsExamples[0]!.yaml);
		const sample = renderGraphicsSampleClip(config, state.repository, document);
		const preview = renderGraphicsPreview(config, state.repository, document, null, 0);
		const results = await Promise.allSettled([sample, preview]);
		expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
	}
	finally {
		await state.close();
	}
}, 35_000);

it.skipIf(!engine || !existsSync(engine))('saves looping gallery clips with native animation and fades', async () => {
	const state = await fixture();
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		for (const index of [1, 3, 4]) {
			const preset = graphicsExamples[index]!;
			const clip = await getGraphicsSampleClip(config, state.repository, preset);
			const file = path.join(state.root, `sample-${index}.mp4`);
			await writeFile(file, clip);
			const { stdout } = await runGraphicsProcess('ffprobe', [
				'-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
			]);
			expect(Number(stdout)).toBeCloseTo(6, 0);
			const { stdout: frames } = await runGraphicsProcess('ffmpeg', [
				'-v', 'error', '-i', file, '-vf', 'fps=4', '-f', 'framemd5', '-',
			]);
			const hashes = frames.split('\n').filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1));
			expect(new Set(hashes).size).toBeGreaterThan(1);
			const offline = { ...config, playbackEnginePath: path.join(state.root, 'missing-engine') };
			expect(await getGraphicsSampleClip(offline, state.repository, preset)).toEqual(clip);
		}
	}
	finally {
		await state.close();
	}
}, 90_000);
it('validates APNG uploads under both PNG extensions and rejects a false frame count', async () => {
	const state = await fixture();
	try {
		const file = path.join(state.root, 'overlay.apng');
		await runGraphicsProcess('ffmpeg', [
			'-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=32x32:r=4',
			'-frames:v', '4', '-plays', '0', '-f', 'apng', file,
		], { timeout: 5000 });
		const bytes = await readFile(file);
		for (const filename of ['overlay.apng', 'overlay.png']) {
			const asset = await storeGraphicsAsset(state.root, filename, bytes, 'ffprobe');
			expect(asset).toMatchObject({ name: filename, kind: 'image', format: 'apng' });
			expect(await readFile(await graphicsAssetPath(state.root, asset))).toEqual(bytes);
		}
		const still = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'black' } }).png().toBuffer();
		await expect(storeGraphicsAsset(state.root, 'still.apng', still, 'ffprobe')).rejects.toThrow(/APNG/);
		const control = bytes.indexOf('acTL');
		bytes.writeUInt32BE(241, control + 4);
		await expect(storeGraphicsAsset(state.root, 'oversized.png', bytes, 'ffprobe')).rejects.toThrow(/frame count/);
	}
	finally {
		await state.close();
	}
});

it.skipIf(!engine || !existsSync(engine))('renders an uploaded APNG over the sample channel through Next', async () => {
	const state = await fixture();
	try {
		const file = path.join(state.root, 'overlay.apng');
		await runGraphicsProcess('ffmpeg', [
			'-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=1',
			'-frames:v', '4', '-plays', '0', '-f', 'apng', file,
		], { timeout: 5000 });
		const asset = await storeGraphicsAsset(graphicsFolder(state.root), 'overlay.apng', await readFile(file), 'ffprobe');
		state.repository.graphics.addAsset(asset);
		const [layer] = parseGraphics(graphicsExamples[0]!.yaml).layers;
		const document = parseGraphics(`version: 1\nlayers: ${JSON.stringify([{ ...layer, assetId: asset.id, width: 30 }])}`);
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const first = await renderGraphicsPreview(config, state.repository, document, null, 250);
		const blank = await renderGraphicsPreview(config, state.repository, { version: 1, layers: [] }, null, 250);
		expect(blank.equals(first)).toBe(false);
	}
	finally {
		await state.close();
	}
}, 30_000);

it.skipIf(!engine || !existsSync(engine))('renders the protected examples through Next and applies the sampled content fade', async () => {
	const state = await fixture();
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const documents = graphicsExamples.map(preset => parseGraphics(preset.yaml));
		const blank = await renderGraphicsPreview(config, state.repository, { version: 1, layers: [] }, null, 5000);
		for (const [index, document] of documents.entries()) {
			const { id, name } = graphicsExamples[index]!;
			const fade = id === segmentFadePresetIds.leave || id === segmentFadePresetIds.enter;
			const elapsed = fade ? graphicsSampleFrame(document.layers[0]!.timing)! : 5000;
			const visible = await renderGraphicsPreview(config, state.repository, document, null, elapsed);
			expect(visible.equals(blank), name).toBe(false);
		}
		const lowerThird = documents[1]!;
		const hidden = await renderGraphicsPreview(config, state.repository, lowerThird, null, 0);
		expect(hidden.equals(blank)).toBe(true);
		const background = await sharp(blank).raw().toBuffer();
		const difference = async (elapsed: number): Promise<number> => {
			const frame = await renderGraphicsPreview(config, state.repository, lowerThird!, null, elapsed);
			const pixels = await sharp(frame).raw().toBuffer();
			return pixels.reduce((sum, value, index) => sum + Math.abs(value - background[index]!), 0);
		};
		const full = await difference(5000);
		for (const elapsed of [3750, 13_750]) {
			const ratio = await difference(elapsed) / full;
			expect(ratio).toBeGreaterThan(0.3);
			expect(ratio).toBeLessThan(0.7);
		}
	}
	finally {
		await state.close();
	}
}, 90_000);

it('passes the selected track and guide labels to the channel preview worker', async () => {
	const state = await fixture();
	try {
		const template = await state.repository.guideTemplates.save({ name: 'Selected channel labels', description: '', sources: {
			...BUILTIN_GUIDE_TEMPLATE.sources,
			other: '<programme start="{{ start }}" stop="{{ stop }}" channel="{{ channel.id }}"><title>Guide: {{ slot.title }}</title><sub-title>Tonight</sub-title></programme>',
		} });
		const channel = await state.repository.createChannel(channelCreateSchema.parse({
			number: '26.2', name: 'Preview station', guideTemplateId: template.id,
		}));
		const now = Date.now() + 5000;
		const mediaItemId = randomUUID();
		const source = path.join(state.root, 'source.mp4');
		await writeFile(source, '');
		vi.spyOn(state.repository, 'listMaterializedTimelineSegments').mockResolvedValue([{
			segment: segment(now, now + 8000, { channelId: channel.id, playbackPath: source, mediaItemId }),
			mediaSnapshot: null, stateDelta: [],
		}]);
		vi.spyOn(state.repository, 'audioMetadata').mockResolvedValue(new Map([[source, { streams: [
			{ type: 'video', index: 0, isAttachedPicture: true },
			{ type: 'video', index: 2 },
		] }]]));
		const captured = path.join(state.root, 'captured.json');
		const executable = path.join(state.root, 'preview-worker');
		await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(path.dirname(process.argv[3]), 'playout');
fs.copyFileSync(path.join(dir, fs.readdirSync(dir)[0]), ${JSON.stringify(captured)});
`, { mode: 0o755 });
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: executable });
		const position = await resolveGraphicsPreviewPosition(state.repository, channel, 0, config.timeZone, config.publicUrl);
		expect(position.preview.context.now).toMatchObject({ title: 'Guide: Main Feature', subtitle: 'Tonight' });
		const layer = { ...shapedFixture.layers[1]!, text: '{{ channel.number }} {{ now.title }} · {{ now.subtitle }}' };
		await expect(renderGraphicsPreview(config, state.repository, { version: 1, layers: [layer] }, channel, 0)).rejects.toMatchObject({ reason: 'no_frame' });
		const [item] = JSON.parse(await readFile(captured, 'utf8')).items;
		expect(item.tracks.video.stream_index).toBe(2);

		const literal = { ...layer, text: '26.2 Guide: Main Feature · Tonight' };
		await expect(renderGraphicsPreview(config, state.repository, { version: 1, layers: [literal] }, channel, 0)).rejects.toMatchObject({ reason: 'no_frame' });
		const [expected] = JSON.parse(await readFile(captured, 'utf8')).items;
		expect(path.basename(item.graphics[0].source.path)).toBe(path.basename(expected.graphics[0].source.path));
	}
	finally {
		await state.close();
	}
});

it.skipIf(!engine || !existsSync(engine))('renders selected channel video with physical-start and scheduled-end timing across a split', async () => {
	const state = await fixture();
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const channel = await state.repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Preview station' }));
		const video = path.join(state.root, 'red.mp4');
		await runGraphicsProcess('ffmpeg', [
			'-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=320x180:r=30',
			'-t', '10', '-c:v', 'libx264', video,
		], { timeout: 10_000 });
		const start = Math.ceil(Date.now() / 60_000) * 60_000 + 20_000;
		vi.spyOn(state.repository, 'listMaterializedTimelineSegments').mockResolvedValue([{
			segment: segment(start, start + 8000, { channelId: channel.id, playbackPath: video, sourceStartSeconds: 2,
				playbackParts: [{ playbackPath: video, durationSeconds: 6 }, { playbackPath: video, durationSeconds: 4 }] }),
			mediaSnapshot: null,
			stateDelta: [],
		}]);

		const draft = parseGraphics(graphicsExamples[2]!.yaml);
		const png = await renderGraphicsPreview(config, state.repository, draft, channel, 1000);
		const visible = await renderGraphicsPreview(config, state.repository, draft, channel, 1000, true);
		expect(visible.equals(png)).toBe(false);
		const { data } = await sharp(png).extract({ left: 50, top: 50, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
		expect(data[0]).toBeGreaterThan(200);
		expect(data[2]).toBeLessThan(30);
		const [watermark] = parseGraphics(graphicsExamples[0]!.yaml).layers;
		const afterSplit = await renderGraphicsPreview(config, state.repository, {
			version: 1, layers: [{ ...watermark!, timing: { mode: 'once', phase: 0, fade: 100, hold: 1200 } }],
		}, channel, 4500);
		const blank = await renderGraphicsPreview(config, state.repository, { version: 1, layers: [] }, channel, 4500);
		expect(afterSplit.equals(blank)).toBe(false);
		const fromEnd = await renderGraphicsPreview(config, state.repository, {
			version: 1, layers: [{ ...watermark!, timing: { mode: 'once', anchor: 'item-end', phase: 4000, fade: 100, hold: 1200 } }],
		}, channel, 4500);
		expect(fromEnd.equals(afterSplit)).toBe(true);
		await expect(renderGraphicsPreview(config, state.repository, draft, channel, 8000)).rejects.toThrow(/No committed programme video/);
	}
	finally {
		await state.close();
	}
}, 40_000);

it.skipIf(!engine || !existsSync(engine))('renders intro timing on a channel frame when the marker is cached', async () => {
	const state = await fixture();
	try {
		const { repository, db, root } = state;
		const config = loadConfig({ dataDir: root, playbackEnginePath: engine! });
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Preview station' }));
		const video = path.join(root, 'red.mp4');
		const mediaItemId = randomUUID();
		db.$client.exec("INSERT INTO libraries (id, name, type_key, source_type, source_config) VALUES ('movies', 'Movies', 'movies', 'on-disk', '{}')");
		db.$client.prepare(`INSERT INTO media_items (id, library_id, stable_key, kind, title, sort_title, relative_path, playback_path,
			metadata_status, metadata, fingerprint, duration_milliseconds) VALUES (?, 'movies', 'red', 'movie', 'Red', 'Red',
			'red.mp4', ?, 'complete', '{}', 'fixture', 10000)`).run(mediaItemId, video);
		await runGraphicsProcess('ffmpeg', [
			'-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=320x180:r=30',
			'-t', '10', '-c:v', 'libx264', video,
		], { timeout: 10_000 });
		const start = Date.now() + 120_000;
		vi.spyOn(repository, 'listMaterializedTimelineSegments').mockResolvedValue([{
			segment: segment(start, start + 8000, { channelId: channel.id, mediaItemId, playbackPath: video, sourceStartSeconds: 2 }),
			mediaSnapshot: null,
			stateDelta: [],
		}]);

		const [watermark] = parseGraphics(graphicsExamples[0]!.yaml).layers;
		const draft: GraphicsDocument = { version: 1, layers: [{ ...watermark!, timing: { mode: 'once', anchor: 'intro-end', phase: 2000, fade: 100, hold: 1200 } }] };
		const blank = await renderGraphicsPreview(config, repository, draft, channel, 4500);
		const markers = repository.introCreditMarkers;
		markers.store(markers.media([mediaItemId])[0]!, 'intro', 'local-chapter', [{ start: 4, end: 8 }]);
		const visible = await renderGraphicsPreview(config, repository, draft, channel, 4500);
		expect(visible.equals(blank)).toBe(false);
	}
	finally {
		await state.close();
	}
}, 40_000);

it.skipIf(!engine || !existsSync(engine)).each(['hls-live', 'http-file'] as const)('renders weather on a frame from a signed %s preview source', async type => {
	const state = await fixture();
	const programId = randomUUID();
	const secret = 'preview-fixture';
	const source = new URL('https://example.test/source.mp4');
	const revision = type === 'http-file' ? externalFileRevision(secret, source.href) : undefined;
	const stream = type === 'hls-live';
	const file = path.join(state.root, stream ? 'red.ts' : 'red.mp4');
	let video: Buffer;
	let admitted = 0;
	const server = createServer((request, response) => {
		const url = new URL(request.url!, 'http://127.0.0.1');
		const { searchParams: params } = url;
		if (stream && url.pathname === '/segment.ts') {
			response.end(video);
			return;
		}

		if (params.get('program') !== programId || params.get('type') !== type || params.get('rev') !== (revision ?? null)
			|| !verifyExternalMediaWorkerUrl(secret, programId, type, params.get('item')!, Number(params.get('exp')), params.get('sig')!, revision)) {
			response.writeHead(403).end();
			return;
		}
		admitted++;
		if (stream) {
			response.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n/segment.ts\n#EXT-X-ENDLIST\n');
		}
		else {
			const start = Number(/^bytes=(\d+)-/u.exec(request.headers.range ?? '')?.[1] ?? 0);
			response.writeHead(request.headers.range ? 206 : 200, { 'content-length': video.length - start, 'accept-ranges': 'bytes',
				...(request.headers.range ? { 'content-range': `bytes ${start}-${video.length - 1}/${video.length}` } : {}) }).end(video.subarray(start));
		}
	});
	try {
		const input = stream ? ['-f', 'lavfi', '-i', 'color=red:s=320x180:r=25:d=4'] : [
			'-f', 'lavfi', '-i', 'color=red:s=320x180:r=25:d=1', '-f', 'lavfi', '-i', 'color=blue:s=320x180:r=25:d=3',
			'-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-movflags', '+faststart',
		];
		await runGraphicsProcess('ffmpeg', ['-v', 'error', ...input, '-c:v', 'libx264', '-threads', '1', file]);
		video = await readFile(file);
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected a loopback preview transport');
		}
		const channel = await state.repository.createChannel(channelCreateSchema.parse({ number: '7', name: 'Preview station', video: { width: 320, height: 180 } }));
		const now = Date.now();
		vi.spyOn(state.repository, 'listMaterializedTimelineSegments').mockResolvedValue([{
			segment: segment(now, now + 4000, { channelId: channel.id, programId, playbackPath: null, externalSourceType: type }),
			mediaSnapshot: null, stateDelta: [],
		}]);
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const draft = parseGraphics(graphicsExamples[6]!.yaml);
		draft.layers = draft.layers.filter(layer => layer.kind === 'weather');
		const png = await renderGraphicsPreview(config, state.repository, draft, channel, 1250, false, undefined, undefined, {
			service: { origin: `http://127.0.0.1:${address.port}`, secret, source: async () => source, rtspSource: vi.fn() },
			signal: new AbortController().signal,
		});
		const backdrop = await sharp(png).extract({ left: 50, top: 50, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
		expect(backdrop[stream ? 0 : 2]).toBeGreaterThan(200);
		expect(backdrop[stream ? 2 : 0]).toBeLessThan(30);
		const readings = await sharp(png).extract({ left: 315, top: 220, width: 140, height: 65 }).removeAlpha().raw().toBuffer();
		expect(readings.some((value, index) => index % 3 === 0 && Math.min(value, readings[index + 1]!, readings[index + 2]!) > 210)).toBe(true);
		expect(admitted).toBeGreaterThan(0);
	}
	finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
		await state.close();
	}
}, 30_000);

it('samples the authored opacity halfway through both ramps and on the wall clock', () => {
	const [layer] = parseGraphics(graphicsExamples[1]!.yaml).layers;
	expect(graphicsPreviewOpacity(layer!, 0, 3750)).toBeCloseTo(layer!.opacity / 2);
	expect(graphicsPreviewOpacity(layer!, 0, 13_750)).toBeCloseTo(layer!.opacity / 2);
	const wall = { ...layer!, timing: { mode: 'periodic', clock: 'wall', phase: 0, fade: 1000, hold: 6000, frequency: 60_000 } as const };
	expect(graphicsPreviewOpacity(wall, 30_000, 0)).toBe(0);
	expect(graphicsPreviewOpacity(wall, 30_000, 30_500)).toBeCloseTo(layer!.opacity / 2);
});

it.skipIf(!engine || !existsSync(engine))('previews rapid cycles without counting elapsed time as render work', async () => {
	const state = await fixture();
	try {
		const config = loadConfig({ dataDir: state.root, playbackEnginePath: engine! });
		const [layer] = parseGraphics(graphicsExamples[0]!.yaml).layers;
		const draft = {
			version: 1 as const,
			layers: [{ ...layer!, timing: { mode: 'periodic', clock: 'content', phase: 0, fade: 1, hold: 8, frequency: 10 } as const }],
		};
		const png = await renderGraphicsPreview(config, state.repository, draft, null, 2000);
		expect((await sharp(png).metadata()).format).toBe('png');
	}
	finally {
		await state.close();
	}
}, 25_000);

it('rejects a zero-duration timed fade at the authoring boundary', () => {
	const example = parseGraphics(graphicsExamples[1]!.yaml);
	const [layer] = example.layers;
	const yaml = `version: 1\nlayers: ${JSON.stringify([{ ...layer, timing: { mode: 'once', phase: 0, fade: 0, hold: 500 } }])}`;
	expect(() => parseGraphics(yaml)).toThrow(/fade/);
});

it('rejects a name-table-only font before publishing the upload', async () => {
	const state = await fixture();
	try {
		const font = Buffer.alloc(54);
		font.writeUInt32BE(0x00010000, 0);
		font.writeUInt16BE(1, 4);
		font.write('name', 12, 'ascii');
		font.writeUInt32BE(28, 20);
		font.writeUInt32BE(26, 24);
		font.writeUInt16BE(1, 30);
		font.writeUInt16BE(18, 32);
		font.writeUInt16BE(3, 34);
		font.writeUInt16BE(1, 40);
		font.writeUInt16BE(8, 42);
		Buffer.from('Test', 'utf16le').swap16().copy(font, 46);
		expect(graphicsFontFamily(font)).toBe('Test');
		await expect(storeGraphicsAsset(state.root, 'names-only.ttf', font, 'ffprobe')).rejects.toThrow();
	}
	finally {
		await state.close();
	}
});

it('keeps a published snapshot after retiring its original and reclaims it when unreferenced', async () => {
	const state = await fixture();
	try {
		const bytes = await readFile(await graphicsAssetPath(state.root, exampleGraphicsAssets[0]!));
		const asset = await storeGraphicsAsset(state.root, 'watermark.png', bytes, 'ffprobe');
		state.repository.graphics.addAsset(asset);
		const original = await graphicsAssetPath(state.root, asset);
		const snapshots = await GraphicsSnapshots.open(path.join(state.root, 'snapshots'));
		const snapshot = await snapshots.media(original);
		await removeGraphicsOriginal(state.root, state.repository.graphics.deleteAsset(asset.id));
		await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' });
		await snapshots.prune(new Set([snapshot]));
		expect(await readFile(snapshot)).toEqual(bytes);
		await snapshots.prune(new Set());
		await expect(readFile(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
	}
	finally {
		await state.close();
	}
});

it('rejects new snapshots at capacity and reuses a published one', async () => {
	const state = await fixture();
	try {
		const folder = path.join(state.root, 'snapshots');
		await mkdir(folder);
		const names = Array.from({ length: GRAPHICS_SNAPSHOT_LIMIT }, (_, index) => index.toString(16).padStart(64, '0') + '.png');
		await Promise.all(names.map(name => writeFile(path.join(folder, name), 'cached')));
		const snapshots = await GraphicsSnapshots.open(folder);
		await expect(snapshots.use('f'.repeat(64) + '.png', async () => {})).rejects.toThrow(/capacity/);
		expect(await snapshots.use(names[0]!, async () => {
			throw new Error('already cached');
		})).toBe(path.join(folder, names[0]!));
	}
	finally {
		await state.close();
	}
});

it('pre-scales percentage graphics for source-sized playout', async () => {
	const state = await fixture();
	try {
		const { root, repository } = state;
		const video = path.join(root, 'source.mp4');
		await runGraphicsProcess('ffmpeg', [
			'-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180', '-frames:v', '1', '-c:v', 'libx264', video,
		], { timeout: 5000 });
		const draft = channelCreateSchema.parse({ number: '1', name: 'Source-sized', graphicsPresetId: graphicsExamples[0]!.id });
		const channel = await repository.createChannel({ ...draft, video: { ...draft.video, width: null, height: null } });
		const start = Date.now() + 10_000;
		const span = segment(start, start + 5000);
		const files = new Map([['day.json', JSON.stringify({ version: ETV_PLAYOUT_VERSION, items: [{
			id: `${span.id}:2026-10-02`, start: span.start, finish: span.finish,
			source: { source_type: 'local', path: video },
		}] })]]);
		const presets = repository.graphics.preparePresets(graphicsPresetIds(channel, [span]));
		const snapshots = await GraphicsSnapshots.open(path.join(root, 'snapshots'));
		const result = await decorateGraphics(root, presets, channel, [span], files, () => false, snapshots);
		expect(result.issue).toBeUndefined();
		const [graphic] = JSON.parse(result.files.get('day.json')!).items[0].graphics;
		expect(graphic.width_percent).toBeUndefined();
		expect((await sharp(graphic.source.path).metadata()).width).toBeCloseTo(320 * 0.12, 0);
	}
	finally {
		await state.close();
	}
});

it.each([0, 45])('keeps the primary source when an oversized image rotated %i degrees is omitted', async rotation => {
	const state = await fixture();
	try {
		const { root, repository } = state;
		const bytes = await sharp({ create: { width: 1, height: 2160, channels: 3, background: 'white' } }).png().toBuffer();
		const asset = await storeGraphicsAsset(root, 'tall.png', bytes, 'ffprobe');
		repository.graphics.addAsset(asset);
		const [layer] = parseGraphics(graphicsExamples[0]!.yaml).layers;
		const preset = repository.graphics.save({ name: 'Tall graphic', yaml: `version: 1\nlayers: ${JSON.stringify([{ ...layer, assetId: asset.id, width: 100, rotation }])}` });
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '7', name: 'Test TV', graphicsPresetId: preset.id }));
		const start = Date.now() + 60_000;
		const span = segment(start, start + 5000);
		const source = { source_type: 'local', path: span.playbackPath };
		const files = new Map([['day.json', JSON.stringify({ version: ETV_PLAYOUT_VERSION, items: [{ id: `${span.id}:2026-10-02`, start: span.start, finish: span.finish, source }] })]]);
		const result = await decorateGraphics(root, repository.graphics.preparePresets(graphicsPresetIds(channel, [span])), channel, [span], files, () => false, await GraphicsSnapshots.open(path.join(root, 'snapshots')));
		expect(result.issue).toBeTruthy();
		const [item] = JSON.parse(result.files.get('day.json')!).items;
		expect(item.source).toEqual(source);
		expect(item.graphics).toBeUndefined();
	}
	finally {
		await state.close();
	}
});

it('rejects corrupt graphics video even when its container metadata passes', async () => {
	const state = await fixture();
	try {
		const file = path.join(state.root, 'overlay.mp4');
		await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
			'-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', '-c:v', 'libx264', file,
		], { timeout: 5000 });
		const video = await readFile(file);
		const ffprobe = process.env.MOIRAI_TEST_FFMPEG
			? path.join(path.dirname(process.env.MOIRAI_TEST_FFMPEG), 'ffprobe') : 'ffprobe';
		expect((await storeGraphicsAsset(state.root, 'valid.mp4', video, ffprobe)).kind).toBe('video');
		if (process.platform !== 'win32') {
			const probeOnly = path.join(state.root, 'ffprobe');
			await symlink((await graphicsPreviewExecutable(ffprobe, ''))!, probeOnly);
			expect((await storeGraphicsAsset(state.root, 'separate-probe.mp4', video, probeOnly)).kind).toBe('video');
		}
		for (let offset = 0; offset + 8 <= video.length;) {
			const size = video.readUInt32BE(offset);
			if (video.toString('ascii', offset + 4, offset + 8) === 'mdat') {
				video.fill(0, offset + 8, offset + size);
				break;
			}
			offset += size;
		}
		await expect(storeGraphicsAsset(state.root, 'damaged.mp4', video, ffprobe)).rejects.toThrow();
	}
	finally {
		await state.close();
	}
});

it('rejects oversized generated text before it occupies a snapshot slot', async () => {
	const state = await fixture();
	try {
		const layer = shapedFixture.layers[1]!;
		if (layer.kind !== 'text') {
			throw new Error('Expected a text fixture');
		}
		const directory = path.join(state.root, 'snapshots');
		const snapshots = await GraphicsSnapshots.open(directory);
		await expect(prepareGraphicsLayer(
			state.root,
			{ ...layer, text: 'I', width: 100 },
			new Map(),
			sampleGraphicsContext,
			5000,
			snapshots,
			{ width: 1920, height: 1080 },
		)).rejects.toThrow(/dimensions/);
		expect(existsSync(directory)).toBe(false);
	}
	finally {
		await state.close();
	}
});

it('resolves a configured preview probe wrapper through PATH', async () => {
	const state = await fixture();
	try {
		const name = process.platform === 'win32' ? 'probe-wrapper.exe' : 'probe-wrapper';
		const executable = path.join(state.root, name);
		await writeFile(executable, '', { mode: 0o700 });
		vi.stubEnv('PATH', state.root);
		await expect(graphicsPreviewExecutable(name, 'ffprobe')).resolves.toBe(executable);
		await expect(graphicsPreviewExecutable('ffprobe', 'ffprobe')).resolves.toBeNull();
	}
	finally {
		vi.unstubAllEnvs();
		await state.close();
	}
});

it('reuses a prepared watermark on later items after the live preparation budget expires', async () => {
	const state = await fixture();
	let elapsed = 0;
	const timer = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
	const original = graphicsRendering.prepareGraphicsLayer;
	const prepare = vi.spyOn(graphicsRendering, 'prepareGraphicsLayer').mockImplementation(async (...args) => {
		const layer = await original(...args);
		elapsed = 60_000;
		return layer;
	});
	try {
		const { root, repository } = state;
		const [image] = parseGraphics(graphicsExamples[0]!.yaml).layers;
		const [, text] = shapedFixture.layers;
		const preset = repository.graphics.save({
			name: 'Budget test', yaml: `version: 1\nlayers: ${JSON.stringify([image, { ...text, id: randomUUID() }])}`,
		});
		const channel = await repository.createChannel(channelCreateSchema.parse({ number: '7', name: 'Test TV', graphicsPresetId: preset.id }));
		const start = Date.now() + 60_000;
		const spans = [segment(start, start + 5000), segment(start + 5000, start + 17_000)];
		const items = spans.map(span => ({
			id: `${span.id}:2026-10-02`, start: span.start, finish: span.finish,
			source: { source_type: 'local', path: span.playbackPath },
		}));
		const files = new Map([['day.json', JSON.stringify({ version: ETV_PLAYOUT_VERSION, items })]]);
		const result = await decorateGraphics(root, repository.graphics.preparePresets(graphicsPresetIds(channel, spans)), channel, spans, files, () => true, await GraphicsSnapshots.open(path.join(root, 'snapshots')));
		const [first, second] = JSON.parse(result.files.get('day.json')!).items;
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(first.graphics).toHaveLength(1);
		expect(second.graphics).toEqual(first.graphics);
		expect(result.issue).toBeTruthy();
	}
	finally {
		prepare.mockRestore();
		timer.mockRestore();
		await state.close();
	}
});

it('keeps the prepared clock and defers later clocks once the live budget expires', async () => {
	const state = await fixture();
	let elapsed = 0;
	const timer = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
	try {
		const { root, repository } = state;
		const preset = graphicsExamples[4]!;
		const channel = await repository.createChannel(channelCreateSchema.parse({
			number: '7', name: 'Test TV', graphicsPresetId: preset.id,
			video: { width: 1920, height: 1080, scalingMode: 'stretch' },
		}));
		const clock = {
			layer: vi.fn<GraphicsClock['layer']>(async () => {
				elapsed = graphicsPreparationBudget.live;
				return {
					kind: 'canvas', location: 'top_left', layout: { mode: 'region', origin: { x: 0, y: 0 } },
					source: {
						source_type: 'http', uri: 'http://127.0.0.1/clock', reconnect: false, timeout_us: 5_000_000,
						probe_hint: { format_name: 'apng', video: [{
							codec: 'apng', width: 384, height: 108, pix_fmt: 'rgba', stream_index: 0, frame_rate: '1/1',
						}] },
					},
				};
			}),
			close: vi.fn<GraphicsClock['close']>(),
		};
		const start = Date.now() + 60_000;
		const spans = [segment(start, start + 5000), segment(start + 5000, start + 10_000)];
		const items = spans.map(span => ({
			id: span.id, start: span.start, finish: span.finish,
			source: { source_type: 'local', path: span.playbackPath },
		}));
		const files = new Map([['day.json', JSON.stringify({ version: ETV_PLAYOUT_VERSION, items })]]);
		const snapshots = await GraphicsSnapshots.open(path.join(root, 'snapshots'));
		const presets = repository.graphics.preparePresets(new Set([preset.id]));
		const result = await decorateGraphics(root, presets, channel, spans, files, () => true, snapshots, undefined, 'UTC', clock);
		const [first, second] = JSON.parse(result.files.get('day.json')!).items;
		expect(clock.layer).toHaveBeenCalledTimes(1);
		expect(first.graphics).toMatchObject([{ kind: 'canvas' }]);
		expect(second.graphics).toBeUndefined();
		expect(second.source).toEqual(items[1]!.source);
		expect(result.issue).toMatch(/still being prepared/);
	}
	finally {
		timer.mockRestore();
		await state.close();
	}
});

it('prepares matching cold shapes for six channels at once and prunes their files independently', async () => {
	const state = await fixture();
	try {
		const channels = await Promise.all(Array.from({ length: 6 }, (_, index) =>
			GraphicsSnapshots.open(path.join(state.root, String(index), 'graphics'))));
		const layers = await Promise.all(channels.map(snapshots => prepareGraphicsLayer(state.root, shapedFixture.layers[0]!, new Map(), sampleGraphicsContext, 5000, snapshots, { width: 1920, height: 1080 })));
		const files = layers.map(layer => layer!.source.path);
		expect(new Set(files).size).toBe(channels.length);
		const original = await readFile(files[0]!);
		await channels[0]!.prune(new Set());
		expect(existsSync(files[0]!)).toBe(false);
		for (const file of files.slice(1)) {
			expect(await readFile(file)).toEqual(original);
		}
	}
	finally {
		await state.close();
	}
});

it('releases each channel reservation after a shared build fails and shares the retry', async () => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-shared-graphics-'));
	try {
		const channels = await Promise.all(['one', 'two'].map(name => GraphicsSnapshots.open(path.join(directory, name))));
		const name = 'a'.repeat(64) + '.png';
		const create = vi.fn(async (destination: string) => publishGraphicsFile(destination, Buffer.from('ready')))
			.mockRejectedValueOnce(new Error('failed'));
		const prepare = () => channels.map(channel => channel.use(name, create, directory));
		const failed = await Promise.allSettled(prepare());
		expect(failed.map(result => result.status)).toEqual(['rejected', 'rejected']);
		expect(create).toHaveBeenCalledTimes(1);

		const files = await Promise.all(prepare());
		expect(create).toHaveBeenCalledTimes(2);
		for (const file of files) {
			expect(await readFile(file, 'utf8')).toBe('ready');
		}
	}
	finally {
		await rm(directory, { recursive: true, force: true });
	}
});

it('shares an in-progress snapshot between preparation passes and exposes its completed file for retry', async () => {
	const state = await fixture();
	try {
		const directory = path.join(state.root, 'snapshots');
		const retries = { pending: new Map<string, Promise<void>>(), warmed: new Set<string>() };
		const first = await GraphicsSnapshots.open(directory, retries);
		const name = 'a'.repeat(64) + '.png';
		let finish!: () => void;
		const gate = new Promise<void>(resolve => {
			finish = resolve;
		});
		const render = first.use(name, async destination => {
			await gate;
			await publishGraphicsFile(destination, Buffer.from('completed'));
		});
		try {
			const next = await GraphicsSnapshots.open(directory, retries);
			const duplicate = vi.fn(async () => {});
			const reuse = next.use(name, duplicate);
			const independent = await GraphicsSnapshots.open(path.join(state.root, 'independent'));
			const second = independent.use('b'.repeat(64) + '.png', async () => {
				await gate;
			});
			try {
				const cachedDir = path.join(state.root, 'cached');
				const cachedName = 'c'.repeat(64) + '.png';
				await publishGraphicsFile(path.join(cachedDir, cachedName), Buffer.from('cached'));
				const cached = await GraphicsSnapshots.open(cachedDir);
				await expect(cached.use(cachedName, duplicate)).resolves.toBe(path.join(cachedDir, cachedName));
				await expect(independent.use('d'.repeat(64) + '.png', duplicate)).rejects.toBeInstanceOf(GraphicsSnapshotBusyError);
			}
			finally {
				finish();
				await second;
			}
			const [published, reused] = await Promise.all([render, reuse]);
			expect(reused).toBe(published);
			expect(await readFile(reused, 'utf8')).toBe('completed');
			expect(duplicate).not.toHaveBeenCalled();
			expect(retries.warmed.has(name)).toBe(true);
			expect(retries.pending.size).toBe(0);
		}
		finally {
			finish();
			await render;
		}
	}
	finally {
		await state.close();
	}
});
