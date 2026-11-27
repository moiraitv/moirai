import { afterEach, expect, it, vi } from 'vitest';
import { channelSchema } from '@moirai/shared/api-contracts';
import { playbackSettingsSchema, type ScheduleGuide, type SchedulingProgram, type TimelineSegment } from '@moirai/shared';
import * as guides from '@server/guide/schedule-guide.js';
import { PlayoutPreparationReader, type PlayoutPreparation, type PreparedPlayoutDocuments } from '@server/playback/playout-preparation.js';
import type { Repository } from '@server/repository/index.js';

afterEach(() => vi.restoreAllMocks());

it('keeps full guides and Program sources private while returning only asset spans and preferences', async () => {
	const channel = channelSchema.parse({ id: '00000000-0000-4000-8000-000000000001', number: '1', name: 'Test', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });
	const programs = [
		{ id: 'off', config: { type: 'content', source: { itemIds: Array.from({ length: 5000 }, (_, index) => String(index)) } } },
		{ id: 'on', config: { type: 'content', subtitlePreferences: { policy: 'any' }, source: { itemIds: ['item'] } } },
	] as unknown as SchedulingProgram[];
	const guide = { channels: [{ channelId: channel.id, preview: { segments: [
		{ id: 'ordinary', mediaItemId: 'item', programId: 'off' },
		{ id: 'asset', mediaItemId: 'item', programId: 'on' },
	] } }] } as unknown as ScheduleGuide;
	const read = vi.spyOn(guides, 'readCommittedChannelScheduleSnapshot').mockResolvedValue({ guide, status: null });
	const repository = { graphics: { assignments: () => new Map() }, getChannel: vi.fn(async () => channel), listPrograms: vi.fn(async () => programs), getPlaybackSettings: vi.fn(async () => playbackSettingsSchema.parse({})) } as unknown as Repository;
	const reader = new PlayoutPreparationReader(repository);
	const request = { kind: 'playout-preparation' as const, channelId: channel.id, startDate: '2026-01-01', days: 3, timeZone: 'UTC' };
	const result = await reader.read(request) as PlayoutPreparation;
	expect(result.guide.channels[0]?.preview.segments.map(span => span.id)).toEqual(['asset']);
	expect(result.programs).toEqual([{ id: 'on', config: { subtitlePreferences: { policy: 'any' } } }]);
	expect(guide.channels[0]?.preview.segments).toHaveLength(2);
	await reader.read(request);
	expect(read).toHaveBeenCalledOnce();
	expect(repository.getPlaybackSettings).toHaveBeenCalledOnce();
	reader.invalidate();
	await reader.read(request);
	expect(read).toHaveBeenCalledTimes(2);
	expect(repository.getPlaybackSettings).toHaveBeenCalledTimes(2);
});


it('publishes global audio defaults from a cached snapshot and reloads them after invalidation', async () => {
	const channel = channelSchema.parse({ id: '00000000-0000-4000-8000-000000000001', number: '1', name: 'Test', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });
	const segment = { id: 'segment', channelId: channel.id, mediaItemId: 'item', playbackPath: '/movie.mkv',
		role: 'primary', title: 'Movie', start: '2026-01-01T00:00:00Z', finish: '2026-01-01T00:01:00Z',
		sourceStartSeconds: 0, sourceFinishSeconds: 60 } as TimelineSegment;
	const guide = { timeZone: 'UTC', startDate: '2026-01-01', days: 1,
		channels: [{ channelId: channel.id, preview: { segments: [segment] } }] } as ScheduleGuide;
	vi.spyOn(guides, 'readCommittedChannelScheduleSnapshot').mockResolvedValue({ guide, status: null });
	let settings = playbackSettingsSchema.parse({ audioPreferences: { language: 'fr' } });
	const readSettings = vi.fn(async () => settings);
	const repository = { graphics: { assignments: () => new Map() }, getChannel: async () => channel, listPrograms: async () => [], getPlaybackSettings: readSettings,
		audioMetadata: async () => new Map([['/movie.mkv', { streams: [
			{ type: 'audio', index: 1, language: 'eng' }, { type: 'audio', index: 2, language: 'fra' },
		] }]]) } as unknown as Repository;
	const reader = new PlayoutPreparationReader(repository);
	const request = { kind: 'playout-documents' as const, channelId: channel.id, startDate: '2026-01-01', days: 1, timeZone: 'UTC',
		fallback: { path: '/fallback.mp4', durationMilliseconds: 60_000, hasAudio: true } };
	const first = await reader.read(request) as PreparedPlayoutDocuments;
	expect(JSON.parse([...first.files.values()][0]!).items.find((item: { source: { path: string } }) => item.source.path === '/movie.mkv').tracks.audio.stream_index).toBe(2);
	settings = playbackSettingsSchema.parse({ audioPreferences: { language: 'en' } });
	expect(await reader.read(request)).toEqual(first);
	expect(readSettings).toHaveBeenCalledOnce();
	reader.invalidate();
	const refreshed = await reader.read(request) as PreparedPlayoutDocuments;
	expect(JSON.parse([...refreshed.files.values()][0]!).items.find((item: { source: { path: string } }) => item.source.path === '/movie.mkv').tracks.audio.stream_index).toBe(1);
	expect(readSettings).toHaveBeenCalledTimes(2);
});

it('returns graphics metadata for committed primary spans and authored rolls without subtitle work', async () => {
	const channel = channelSchema.parse({
		id: '00000000-0000-4000-8000-000000000001', number: '1', name: 'Test',
		graphicsPresetId: '2cd52ff4-16dc-4349-9000-166b643d1001',
		createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
	});
	const primary = { id: 'programme', role: 'primary', title: 'Feature', playbackPath: '/feature.mp4' };
	// Stored rolls retain their airing envelope and can omit the transient filler stage.
	const roll = { id: 'bumper', role: 'filler', title: 'Bumper', airing: { id: 'airing' }, playbackPath: '/bumper.mp4' };
	const fallback = { id: 'gap', role: 'filler', title: 'Filler', playbackPath: '/fallback.mp4' };
	const guide = { channels: [{ channelId: channel.id, preview: { segments: [primary, roll, fallback] } }] } as unknown as ScheduleGuide;
	vi.spyOn(guides, 'readCommittedChannelScheduleSnapshot').mockResolvedValue({ guide, status: null });
	const preparePresets = vi.fn(() => new Map());
	const repository = { graphics: { assignments: () => new Map(), preparePresets }, getChannel: async () => channel, listPrograms: async () => [],
		getPlaybackSettings: async () => playbackSettingsSchema.parse({}) } as unknown as Repository;
	const reader = new PlayoutPreparationReader(repository);
	const result = await reader.read({ kind: 'playout-preparation', channelId: channel.id,
		startDate: '2026-01-01', days: 3, timeZone: 'UTC' }) as PlayoutPreparation;
	expect(result.guide.channels[0]?.preview.segments).toEqual([]);
	expect(preparePresets).toHaveBeenCalledExactlyOnceWith(new Set([channel.graphicsPresetId]));
	expect(result.graphics?.segments.map(span => span.id)).toEqual([primary.id, roll.id]);
	expect(result.graphics?.segments[1]).toMatchObject({ role: 'filler', airing: roll.airing });
	expect(result.graphics?.segments[0]).not.toHaveProperty('playbackPath');
});

it('limits track selection to the runway while keeping channel-wide credit mode', async () => {
	const channel = channelSchema.parse({ id: '00000000-0000-4000-8000-000000000001', number: '1', name: 'Window', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });
	const parts = ['/first.mp4', '/second.mp4', '/third.mp4'];
	const segment = { id: 'film', channelId: channel.id, mediaItemId: 'film-media', playbackPath: parts[0], role: 'primary', title: 'Film',
		start: '2026-01-01T09:00:00Z', finish: '2026-01-01T12:00:00Z', sourceStartSeconds: 0, sourceFinishSeconds: 10_800,
		playbackParts: parts.map(playbackPath => ({ playbackPath, durationSeconds: 3600 })) } as TimelineSegment;
	const future = { ...segment, id: 'later', mediaItemId: 'later-media', programId: 'credits',
		start: '2026-01-01T17:00:00Z', finish: '2026-01-01T20:00:00Z' };
	const guide = { timeZone: 'UTC', startDate: '2026-01-01', days: 1,
		channels: [{ channelId: channel.id, preview: { segments: [segment, future] } }] } as ScheduleGuide;
	vi.spyOn(guides, 'readCommittedChannelScheduleSnapshot').mockResolvedValue({ guide, status: null });
	const audioMetadata = vi.fn(async () => new Map(parts.map((file, index) => [file, { streams: [{ type: 'video', index }] }])));
	const repository = { graphics: { assignments: () => new Map() }, getChannel: async () => channel,
		getPlaybackSettings: async () => playbackSettingsSchema.parse({}), audioMetadata,
		listPrograms: async () => [{ id: 'credits', config: { subtitlePreferences: { creditsTemplateId: 'future-template' } } }],
	} as unknown as Repository;
	const reader = new PlayoutPreparationReader(repository);
	const request = { channelId: channel.id, startDate: '2026-01-01', days: 1, timeZone: 'UTC',
		window: { start: Date.parse('2026-01-01T10:15:00Z'), finish: Date.parse('2026-01-01T11:15:00Z') } };
	const preparation = await reader.read({ ...request, kind: 'playout-preparation' }) as PlayoutPreparation;
	expect(preparation.guide.channels[0]?.preview.segments).toEqual([]);
	expect(preparation.subtitleMode).toBe('burn');
	const { files } = await reader.read({ ...request, kind: 'playout-documents' }) as PreparedPlayoutDocuments;
	const items = JSON.parse([...files.values()][0]!).items;
	expect(audioMetadata).toHaveBeenCalledExactlyOnceWith([segment.mediaItemId]);
	expect(items.map((item: { source: { path: string }; tracks: { video: { stream_index: number } }; finish: string }) =>
		[item.source.path, item.tracks.video.stream_index, Date.parse(item.finish)])).toEqual([
		[parts[1], 1, Date.parse('2026-01-01T11:00:00Z')],
		[parts[2], 2, Date.parse('2026-01-01T12:00:00Z')],
	]);
});
