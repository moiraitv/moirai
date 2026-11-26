import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { createDatabase } from '@server/db/index.js';
import { Repository as ConcreteRepository } from '@server/repository/index.js';
import { MediaStreamServer } from '@server/media-servers/stream-server.js';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { channelCreateSchema, subtitlePreferencesSchema, libraryCreateSchema, mediaServerCreateSchema, remotePlaybackReference, MUSIC_VIDEO_CREDIT_TEMPLATE, type Channel, type MediaItem, type MediaSubtitleTrack, type ScheduleGuide, type TimelineSegment } from '@moirai/shared';
import { selectSubtitle, subtitleLanguageKey, MAX_SUBTITLE_PREPARATION_ATTEMPTS } from '@server/playback/subtitle-selection.js';
import { assTimestamp, escapeAssText, renderCredits } from '@server/playback/credit-render.js';
import { renderCreditTemplate } from '@server/playback/credit-renderer.js';
import * as sourceFiles from '@server/media/source-file.js';
import * as creditRenderer from '@server/playback/credit-renderer.js';
import { creditContext } from '@server/playback/credit-context.js';
import { previewCredits } from '@server/playback/credit-preview.js';
import { MAX_SUBTITLE_TEXT_BYTES } from '@server/media/media-text.js';
import { SubtitleAssets } from '@server/playback/subtitle-assets.js';
import { SubtitleAssetDeferredError, SubtitleAssetQueue } from '@server/playback/subtitle-asset-queue.js';
import { SubtitleSnapshotStore } from '@server/playback/subtitle-snapshots.js';
import { buildEtvPlayoutFiles } from '@server/playback/playout-output.js';
import type { Repository } from '@server/repository/index.js';

const testFfmpeg = process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg';
const hasAss = execFileSync(testFfmpeg, ['-hide_banner', '-filters'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).includes(' subtitles ');
const roots: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); 
});
function channel(): Channel {
	return { ...channelCreateSchema.parse({ number: '1', name: 'Music', video: { width: 320, height: 180 } }), ffmpegPath: testFfmpeg, id: randomUUID(), createdAt: '', updatedAt: '' };
}
function item(): MediaItem {
	return { id: randomUUID(), libraryId: randomUUID(), groupId: null, kind: 'music-video', title: 'A song', sortTitle: 'A song',
		relativePath: 'video.mkv', playbackPath: '/video.mkv', plot: null, year: 2025, releaseDate: null, durationSeconds: 180,
		seasonNumber: null, episodeNumber: null, episodeEndNumber: null, edition: null, externalIds: [], trackNumber: 1, discNumber: null,
		artists: ['Artist', 'Artist'], multipartStatus: 'none', parts: [], subtitleTracks: [], metadataStatus: 'complete', availability: 'available',
		lastObservedAt: null, metadata: { album: 'Album', studio: ['Studio'], directors: ['Director'] }, artworkUrl: null, createdAt: '', updatedAt: '',
		fileModifiedAt: null, dateAddedAt: '', titleBucket: 'A' };
}
function track(overrides: Partial<MediaSubtitleTrack> = {}): MediaSubtitleTrack {
	return { id: randomUUID(), sourceType: 'embedded', partNumber: 1, streamIndex: 2, codec: 'subrip', format: null, language: 'eng', title: null,
		isDefault: false, isForced: false, isHearingImpaired: false, isCommentary: false, relativePaths: [], playbackPaths: [], ...overrides };
}
function segment(configured: Channel, media: MediaItem): TimelineSegment {
	return { id: randomUUID(), channelId: configured.id, role: 'primary', scheduleLayerId: null, templateId: randomUUID(), slotId: randomUUID(),
		programId: null, mediaItemId: media.id, title: media.title, playbackPath: media.playbackPath,
		start: '2026-09-01T23:59:00Z', finish: '2026-09-02T00:02:00Z', sourceStartSeconds: 0, sourceFinishSeconds: 180, truncated: false };
}
function guide(configured: Channel, entry: TimelineSegment): ScheduleGuide {
	return { timeZone: 'UTC', startDate: '2026-09-01', requestedDays: 2, days: 2, segmentLimitApplied: false, channels: [{ channelId: configured.id,
		preview: { channelId: configured.id, timeZone: 'UTC', startDate: '2026-09-01', days: 2, segments: [entry], issues: [], proposedState: [] } }] };
}

describe('subtitle selection', () => {
	it('validates optional title preferences and explicit inheritance clearing', () => {
		expect(subtitlePreferencesSchema.parse({ title: ' Signs ' })).toEqual({ title: 'Signs' });
		expect(subtitlePreferencesSchema.parse({ title: null })).toEqual({ title: null });
		expect(subtitlePreferencesSchema.parse({})).toEqual({});
		expect(subtitlePreferencesSchema.safeParse({ title: ' ' }).success).toBe(false);
		expect(subtitlePreferencesSchema.safeParse({ title: 'x'.repeat(201) }).success).toBe(false);
	});
	it('matches literal title substrings while retaining language, flags, and part constraints', () => {
		const dialog = track({ streamIndex: 5, title: 'Dialog' });
		const signs = track({ streamIndex: 6, title: 'Songs & Signs', isForced: true, isDefault: true });
		expect(selectSubtitle([dialog, signs], { policy: 'any', language: 'en', title: 'sIgNs' }, 1)).toBe(signs);
		expect(selectSubtitle([signs], { policy: 'any', title: 'Songs.*' }, 1)).toBeNull();
		expect(selectSubtitle([signs], { policy: 'any', language: 'fra', title: 'Signs' }, 1)).toBeNull();
		expect(selectSubtitle([signs], { policy: 'any', title: 'Signs' }, 2)).toBeNull();
		expect(selectSubtitle([dialog, signs], { policy: 'any' }, 1)).toBe(dialog);
		expect(selectSubtitle([signs], { policy: 'off', title: 'Signs' }, 1)).toBeNull();
	});
	it('distinguishes a recorded Forced title from a forced disposition', () => {
		const full = track({ streamIndex: 3, isDefault: true, isForced: true });
		const signs = track({ streamIndex: 4, title: 'Forced' });
		expect(selectSubtitle([full, signs], { policy: 'forced', language: 'eng' }, 1)).toBe(full);
		expect(selectSubtitle([full, signs], { policy: 'any', language: 'en', title: 'forced' }, 1)).toBe(signs);
		expect(selectSubtitle([full, signs], { policy: 'forced', title: 'Forced' }, 1)).toBeNull();
		expect(selectSubtitle([full], { policy: 'any', title: 'Forced' }, 1)).toBeNull();
	});
	it('ranks duplicate matching titles and treats null as any title', () => {
		const first = track({ streamIndex: 3, title: 'Signs' });
		const preferred = track({ streamIndex: 4, title: 'Signs', isDefault: true });
		expect(selectSubtitle([first, preferred], { policy: 'default', title: 'Signs' }, 1)).toBe(preferred);
		expect(selectSubtitle([preferred, first], { policy: 'any', title: 'Signs' }, 1)).toBe(first);
		expect(selectSubtitle([first, preferred], { policy: 'any', title: null }, 1)).toBe(first);
	});
	it('matches two-letter, bibliographic, and terminological language aliases', () => {
		expect(subtitleLanguageKey('EN')).toBe(subtitleLanguageKey('eng'));
		expect(subtitleLanguageKey('fre')).toBe(subtitleLanguageKey('fra'));
		expect(subtitleLanguageKey('de-DE')).toBe(subtitleLanguageKey('ger'));
	});
	it('requires forced flags and never falls back across an explicit language boundary', () => {
		const forced = track({ isForced: true });
		expect(selectSubtitle([track(), forced], { policy: 'forced', language: 'en' }, 1)).toBe(forced);
		expect(selectSubtitle([forced], { policy: 'any', language: 'es' }, 1)).toBeNull();
		expect(selectSubtitle([track()], { policy: 'forced' }, 1)).toBeNull();
		expect(selectSubtitle([forced], {}, 1)).toBeNull();
	});
	it('prefers default flags with a deterministic fallback and excludes other physical parts', () => {
		const normal = track({ streamIndex: 2 });
		const preferred = track({ streamIndex: 3, isDefault: true });
		expect(selectSubtitle([normal, preferred], { policy: 'default' }, 1)).toBe(preferred);
		expect(selectSubtitle([preferred, normal], { policy: 'any' }, 1)).toBe(normal);
		expect(selectSubtitle([normal], { policy: 'default' }, 1)).toBe(normal);
		expect(selectSubtitle([normal], { policy: 'any' }, 2)).toBeNull();
	});
	it('resolves channel, sequence, and leaf preferences independently', () => {
		const configured = channel();
		configured.subtitlePreferences = { policy: 'forced', language: 'en', creditsTemplateId: randomUUID() };
		const entry = { ...segment(configured, item()), programAncestry: ['outer', 'inner'] };
		const assets = new SubtitleAssets('/unused', {} as Repository);
		expect(assets.preferences(configured, entry, new Map([['outer', { policy: 'any' }], ['inner', { language: null, creditsTemplateId: null }]])))
			.toEqual({ policy: 'any', language: null, creditsTemplateId: null });
		configured.subtitlePreferences.title = 'Signs';
		expect(assets.preferences(configured, entry, new Map([['outer', { title: 'Forced' }]]))).toMatchObject({ title: 'Forced' });
		expect(assets.preferences(configured, entry, new Map([['outer', { title: 'Forced' }], ['inner', { title: null }]]))).toMatchObject({ title: null });
	});
});

describe('Liquid music-video credits', () => {
	it('renders complete credits with deduplicated metadata beyond worker capacity', async () => {
		const context = creditContext(item(), channel());
		const results = await Promise.all(Array.from({ length: creditRenderer.MAX_ACTIVE_CREDIT_RENDERS + 1 }, () => renderCreditTemplate(MUSIC_VIDEO_CREDIT_TEMPLATE, context)));
		for (const ass of results) {
			expect(ass).toContain('0:00:07.00,0:00:17.00');
			expect(ass).toContain('0:02:45.00,0:02:55.00');
			expect(ass).not.toContain('Artist | Artist');
			expect(ass).toContain('Director: Director');
		}
	}, 15_000);
	it('omits opening events on short videos and safely handles absent metadata', async () => {
		const media = { ...item(), durationSeconds: 10, artists: [], year: null, metadata: {} };
		const ass = await renderCredits(MUSIC_VIDEO_CREDIT_TEMPLATE, creditContext(media, channel()));
		expect(ass).not.toContain('0:00:07.00');
		expect(ass).toContain('0:00:00.00,0:00:05.00');
		expect(ass).not.toContain('Director:');
	});
	it('escapes provider text and rejects undefined variables, file loading, and invalid ASS', async () => {
		expect(escapeAssText('{\\pos(1,2)}\nSong')).toBe('｛＼pos(1,2)｝\\NSong');
		expect(assTimestamp(3661.25)).toBe('1:01:01.25');
		const context = creditContext(item(), channel());
		await expect(renderCredits(MUSIC_VIDEO_CREDIT_TEMPLATE + '{{ undefined_margin }}', context)).rejects.toThrow();
		await expect(renderCredits('{% include "secret" %}', context)).rejects.toThrow('disabled');
		await expect(renderCredits('plain text', context)).rejects.toThrow('ASS');
		await expect(renderCredits(MUSIC_VIDEO_CREDIT_TEMPLATE + '\nDialogue: 0,0:00:09.00,0:00:02.00,Title,,0,0,0,,Bad', context)).rejects.toThrow();
	});
	it('bounds pathological author loops without blocking the caller', async () => {
		await expect(renderCreditTemplate('{% for i in (1..100000000) %}x{% endfor %}', {})).rejects.toThrow();
	});
});

describe('subtitle assets and playout', () => {
	it.each(['programs', 'media', 'templates'])('keeps playback available when subtitle %s metadata cannot load', async (failure) => {
		const configured = channel();
		configured.subtitlePreferences = { policy: 'any' };
		const media = item();
		const unavailable = async () => {
			throw new Error('Database unavailable');
		};
		const repository = {
			listPrograms: failure === 'programs' ? unavailable : async () => [],
			creditTemplates: {
				media: failure === 'media' ? unavailable : async () => new Map([[media.id, media]]),
				list: failure === 'templates' ? unavailable : async () => [],
			},
		} as unknown as Repository;
		const assets = new SubtitleAssets('/unused', repository);
		const entry = segment(configured, media);
		const prepared = await assets.prepare(configured, guide(configured, entry));
		expect(prepared.size).toBe(0);
		expect(prepared.subtitleMode).toBeUndefined();
		expect(assets.issues.get(configured.id)).toHaveLength(1);
		const documents = [...buildEtvPlayoutFiles([configured], guide(configured, entry), new Map(), prepared).values()].map((value) => JSON.parse(value));
		expect(documents[0].items[0].source.path).toBe(media.playbackPath);
		expect(documents[0].items[0].tracks?.subtitle).toBeUndefined();
	});
	it('publishes video without credits on renderer overload and retries on the next pass', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-credit-overload-'));
		roots.push(root);
		const configured = channel();
		const media = item();
		const template = { id: randomUUID(), source: MUSIC_VIDEO_CREDIT_TEMPLATE };
		configured.subtitlePreferences = { creditsTemplateId: template.id };
		const repository = { listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [template] } } as unknown as Repository;
		const assets = new SubtitleAssets(root, repository);
		const render = vi.spyOn(creditRenderer, 'renderCreditTemplate').mockRejectedValueOnce(new creditRenderer.CreditRendererBusyError());
		try {
			const entry = segment(configured, media);
			const prepared = await assets.prepare(configured, guide(configured, entry));
			expect(prepared.get(entry.id)).toEqual([null]);
			expect(assets.issues.get(configured.id)?.[0]).toContain('busy');
			const documents = [...buildEtvPlayoutFiles([configured], guide(configured, entry), new Map(), prepared).values()].map((value) => JSON.parse(value));
			expect(documents[0].items[0].source.path).toBe(media.playbackPath);
			const retried = await assets.prepare(configured, guide(configured, entry));
			expect(retried.get(entry.id)?.[0]?.path).toBeTruthy();
			expect(assets.issues.get(configured.id)).toEqual([]);
		}
		finally {
			render.mockRestore();
		}
	});
	it('publishes reusable ASS before referencing it and carries source time across parts and midnight', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-credit-assets-'));
		roots.push(root);
		const configured = channel();
		const media = item();
		const template = { id: randomUUID(), source: MUSIC_VIDEO_CREDIT_TEMPLATE };
		configured.subtitlePreferences = { creditsTemplateId: template.id };
		const repository = { listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [template] } } as unknown as Repository;
		const assets = new SubtitleAssets(root, repository);
		const entry = { ...segment(configured, media), playbackParts: [{ playbackPath: '/part1.mkv', durationSeconds: 90 }, { playbackPath: '/part2.mkv', durationSeconds: 90 }] };
		const schedule = guide(configured, entry);
		const prepared = await assets.prepare(configured, schedule);
		const file = prepared.get(entry.id)![0]!.path!;
		expect(await readFile(file, 'utf8')).toContain('[Events]');
		const before = await stat(file);
		const repeated = await assets.prepare(configured, schedule);
		expect(repeated.get(entry.id)![0]!.path).toBe(file);
		expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
		const documents = [...buildEtvPlayoutFiles([configured], schedule, new Map(), prepared).values()].map((value) => JSON.parse(value));
		expect(documents[0].items[0].tracks.subtitle.source.in_point_ms).toBe(0);
		expect(documents[1].items[0].tracks.subtitle.source.in_point_ms).toBe(60_000);
		expect(documents[1].items[1].tracks.subtitle.source.in_point_ms).toBe(90_000);
		template.source += '\n; Changed';
		const changed = await assets.prepare(configured, schedule);
		expect(changed.get(entry.id)![0]!.path).not.toBe(file);
		expect(await readFile(file, 'utf8')).toContain('[Events]');
	});
	it('retains video and reports a contextual issue when generation fails', async () => {
		const configured = channel();
		const media = item();
		configured.subtitlePreferences = { creditsTemplateId: randomUUID() };
		const repository = { listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
		const assets = new SubtitleAssets('/unused', repository);
		const entry = segment(configured, media);
		const prepared = await assets.prepare(configured, guide(configured, entry));
		expect(prepared.get(entry.id)).toEqual([null]);
		expect(assets.issues.get(configured.id)?.[0]).toContain(media.title);
	});
	it('reports missing duration separately from an out-of-range preview time', async () => {
		await expect(previewCredits(MUSIC_VIDEO_CREDIT_TEMPLATE, { ...item(), durationSeconds: null }, channel(), 10)).rejects.toThrow('Video duration is unavailable');
		await expect(previewCredits(MUSIC_VIDEO_CREDIT_TEMPLATE, { ...item(), durationSeconds: 4 }, channel(), 10)).rejects.toThrow('Preview time must be within the video');
	});
	it.skipIf(!hasAss)('extracts embedded text for Burn, retains direct indices for Convert, and renders visible credit frames', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'moirai-credit-ffmpeg-'));
		roots.push(root);
		const video = path.join(root, 'video.mkv');
		const srt = path.join(root, 'subtitle.srt');
		await writeFile(srt, '1\n00:00:01,000 --> 00:00:15,000\nEmbedded caption\n');
		execFileSync(testFfmpeg, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=10:d=20', '-i', srt, '-map', '0:v', '-map', '1:s', '-c:v', 'mpeg4', '-c:s', 'srt', video]);
		const media = { ...item(), playbackPath: video, subtitleTracks: [track({ streamIndex: 1 })] };
		const configured = channel();
		configured.subtitlePreferences = { policy: 'any' };
		const repository = { listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
		const assets = new SubtitleAssets(root, repository);
		const entry = segment(configured, media);
		const burned = await assets.prepare(configured, guide(configured, entry));
		expect(await readFile(burned.get(entry.id)![0]!.path!, 'utf8')).toContain('Embedded caption');
		configured.subtitleMode = 'convert';
		expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([{ streamIndex: 1 }]);
		const absent = await previewCredits(MUSIC_VIDEO_CREDIT_TEMPLATE, media, configured, 1);
		const visible = await previewCredits(MUSIC_VIDEO_CREDIT_TEMPLATE, media, configured, 10);
		const pixels = async (image: string) => (await sharp(Buffer.from(image.split(',')[1]!, 'base64')).stats()).channels[0]!.sum;
		expect(await pixels(visible.image)).toBeGreaterThan(await pixels(absent.image));
		media.kind = 'movie';
		configured.subtitlePreferences.creditsTemplateId = randomUUID();
		const forced = await assets.prepare(configured, guide(configured, entry));
		expect(forced.subtitleMode).toBe('burn');
		expect(await readFile(forced.get(entry.id)![0]!.path!, 'utf8')).toContain('Embedded caption');
		expect(configured.subtitleMode).toBe('convert');
	}, 30_000);
});

it.each(['burn', 'convert'] as const)('omits malformed sidecars in %s mode and accepts them after repair', async (mode) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-sidecar-validation-'));
	roots.push(root);
	const configured = channel();
	configured.subtitleMode = mode;
	configured.subtitlePreferences = { policy: 'any' };
	const file = path.join(root, 'video.srt');
	await writeFile(file, 'This is not subtitle data.');
	const media = item();
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: 'srt', streamIndex: null, playbackPaths: [file] })];
	const entry = segment(configured, media);
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const prepared = await assets.prepare(configured, guide(configured, entry));
	expect(prepared.get(entry.id)).toEqual([null]);
	expect(assets.issues.get(configured.id)).toHaveLength(1);
	const documents = [...buildEtvPlayoutFiles([configured], guide(configured, entry), new Map(), prepared).values()].map((value) => JSON.parse(value));
	expect(documents[0].items[0].source).toMatchObject({ source_type: 'local', path: media.playbackPath });
	expect(documents[0].items[0].tracks?.subtitle).toBeUndefined();

	await writeFile(file, '1\n00:00:01,000 --> 00:00:02,000\nHello\n');
	const repaired = await assets.prepare(configured, guide(configured, entry));
	const snapshot = repaired.get(entry.id)![0]!.path!;
	expect(snapshot).not.toBe(file);
	await rm(file);
	expect(await readFile(snapshot, 'utf8')).toContain('Hello');
	expect(assets.issues.get(configured.id)).toEqual([]);
});

it('probes multi-language VobSub sidecars and publishes the matching stream index', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-vobsub-'));
	roots.push(root);
	const configured = channel();
	const file = path.join(root, 'video.idx');
	await writeFile(file, 'fixture');
	await writeFile(path.join(root, 'video.sub'), Buffer.from([0, 0, 1, 0xba, 0xff, 0x80]));
	const probe = path.join(root, 'ffprobe');
	await writeFile(probe, `#!${process.execPath}
process.stdout.write(JSON.stringify({streams:[{index:0,tags:{language:'fra'}},{index:1,tags:{language:'eng'},disposition:{default:1}}]}));
`, { mode: 0o755 });
	configured.ffprobePath = probe;
	configured.subtitlePreferences = { policy: 'any', language: 'en' };
	const media = item();
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: 'vobsub', codec: 'dvd_subtitle', streamIndex: null, language: null, playbackPaths: [file, path.join(root, 'video.sub')] })];
	const entry = segment(configured, media);
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const selected = await assets.prepare(configured, guide(configured, entry));
	const snapshot = selected.get(entry.id)![0]!.path!;
	expect(snapshot).not.toBe(file);
	expect(selected.get(entry.id)).toEqual([{ path: snapshot, streamIndex: 1, offsetMs: 0 }]);
	expect(await readFile(snapshot.replace(/\.idx$/, '.sub'))).toEqual(Buffer.from([0, 0, 1, 0xba, 0xff, 0x80]));
	const documents = [...buildEtvPlayoutFiles([configured], guide(configured, entry), new Map(), selected).values()].map((value) => JSON.parse(value));
	expect(documents[0].items[0].tracks.subtitle).toMatchObject({ stream_index: 1, source: { path: snapshot } });
	configured.subtitlePreferences.language = 'es';
	expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([null]);
});

it('forces channel-wide Burn for inherited scheduled credits and restores Convert when disabled', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-credit-mode-'));
	roots.push(root);
	const configured = channel();
	configured.subtitleMode = 'convert';
	const media = item();
	const template = { id: randomUUID(), source: MUSIC_VIDEO_CREDIT_TEMPLATE };
	const sequenceId = randomUUID();
	const leafId = randomUUID();
	const programs = [{ id: sequenceId, config: { subtitlePreferences: { creditsTemplateId: template.id } } }, { id: leafId, config: { subtitlePreferences: {} as Record<string, string | null> } }];
	const repository = { listPrograms: async () => programs, creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [template] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const entry = { ...segment(configured, media), programAncestry: [sequenceId, leafId] };
	const prepared = await assets.prepare(configured, guide(configured, entry));
	expect(prepared.subtitleMode).toBe('burn');
	expect(await readFile(prepared.get(entry.id)![0]!.path!, 'utf8')).toContain('[Events]');
	expect(configured.subtitleMode).toBe('convert');
	programs[1]!.config.subtitlePreferences = { creditsTemplateId: null };
	const disabled = await assets.prepare(configured, guide(configured, entry));
	expect(disabled.subtitleMode).toBe('convert');
	expect(disabled.size).toBe(0);
});

it('defers a blocked credit render, preserves an active part, and uses the cached asset on the next airing', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-deferred-credit-'));
	roots.push(root);
	const configured = channel();
	const media = item();
	const template = { id: randomUUID(), source: MUSIC_VIDEO_CREDIT_TEMPLATE };
	configured.subtitlePreferences = { creditsTemplateId: template.id };
	const repository = {
		listPrograms: async () => [],
		creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [template] },
	} as unknown as Repository;
	let release!: () => void;
	const blocked = new Promise<void>(resolve => {
		release = resolve;
	});
	const render = vi.spyOn(creditRenderer, 'renderCreditTemplate').mockImplementation(async () => {
		await blocked;
		return '[Script Info]\n';
	});
	const ready = vi.fn();
	const assets = new SubtitleAssets(root, repository, undefined, ready);
	const now = Date.now();
	const opening = { ...segment(configured, media), start: new Date(now - 1_000).toISOString(), finish: new Date(now + 179_000).toISOString() };
	const following = { ...opening, id: randomUUID(), start: opening.finish, finish: new Date(now + 359_000).toISOString() };
	const schedule = guide(configured, opening);
	schedule.channels[0]!.preview.segments.push(following);
	try {
		const initial = await assets.prepare(configured, schedule, undefined, () => true);
		expect(initial.subtitleMode).toBe('burn');
		expect(initial.get(opening.id)).toEqual([null]);
		expect(render).toHaveBeenCalledOnce();
		expect(ready).not.toHaveBeenCalled();

		release();
		await vi.waitFor(() => expect(ready).toHaveBeenCalledExactlyOnceWith(configured.id));
		const playback = { previous: initial, cursor: () => now };
		const next = await assets.prepare(configured, schedule, undefined, () => true, undefined, undefined, playback);
		expect(next.get(opening.id)).toEqual([null]);
		const snapshot = next.get(following.id)?.[0]?.path;
		expect(snapshot).toBeTruthy();
		expect(await readFile(snapshot!, 'utf8')).toContain('[Script Info]');
		const cold = await assets.prepare(configured, schedule, undefined, () => true);
		expect(cold.get(opening.id)?.[0]?.path).toBe(snapshot);
		expect(render).toHaveBeenCalledOnce();
	}
	finally {
		release();
		await assets.close();
	}
});

it.each(['embedded', 'sidecar'] as const)('keeps a valid %s subtitle when a VobSub probe fails', async (sourceType) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-vobsub-failure-'));
	roots.push(root);
	const configured = channel();
	configured.subtitleMode = 'convert';
	configured.subtitlePreferences = { policy: 'any', language: 'en' };
	const file = path.join(root, 'video.srt');
	await writeFile(file, '1\n00:00:01,000 --> 00:00:02,000\nHello\n');
	const media = item();
	media.subtitleTracks = [
		track({ sourceType: 'sidecar', format: 'vobsub', streamIndex: null, playbackPaths: [path.join(root, 'video.idx')] }),
		track({ sourceType, streamIndex: sourceType === 'embedded' ? 2 : null, format: sourceType === 'sidecar' ? 'srt' : null, playbackPaths: sourceType === 'sidecar' ? [file] : [] }),
	];
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const entry = segment(configured, media);
	const prepared = await assets.prepare(configured, guide(configured, entry));
	expect(prepared.get(entry.id)).toEqual([sourceType === 'embedded' ? { streamIndex: 2 } : { path: expect.stringContaining(path.join(configured.id, 'subtitles')), offsetMs: 0 }]);
	expect(assets.issues.get(configured.id)).toHaveLength(1);
});

it.each(['symlink', 'parent', 'traversal', 'missing', 'directory', 'idx', 'sub'])('rejects indexed sidecar %s replacements without publishing outside content', async (replacement) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-sidecar-boundary-'));
	roots.push(root);
	const library = path.join(root, 'library');
	await mkdir(library);
	const outside = path.join(root, 'outside.srt');
	await writeFile(outside, '1\n00:00:01,000 --> 00:00:02,000\nOutside content\n');
	const pair = replacement === 'idx' || replacement === 'sub';
	const file = path.join(library, pair ? 'video.idx' : 'video.srt');
	const companion = path.join(library, 'video.sub');
	await writeFile(file, 'original');
	await writeFile(companion, 'original pair');
	const media = item();
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: pair ? 'vobsub' : 'srt', streamIndex: null, playbackPaths: pair ? [file, companion] : [file] })];
	const target = replacement === 'sub' ? companion : file;
	await rm(target);
	if (replacement === 'directory') {
		await mkdir(target);
	}
	else if (replacement === 'parent') {
		await rm(library, { recursive: true });
		await mkdir(path.join(root, 'outside-folder'));
		await writeFile(path.join(root, 'outside-folder', 'video.srt'), await readFile(outside));
		await mkdir(library);
		await symlink(path.join(root, 'outside-folder'), path.join(library, 'escaped'));
		media.subtitleTracks[0]!.playbackPaths = [path.join(library, 'escaped', 'video.srt')];
	}
	else if (replacement === 'traversal') {
		media.subtitleTracks[0]!.playbackPaths = [path.join(library, '..', 'outside.srt')];
	}
	else if (replacement !== 'missing') {
		await symlink(outside, target);
	}
	const opened: sourceFiles.OpenedSourceFile[] = [];
	const originalOpen = sourceFiles.openSourceFile;
	vi.spyOn(sourceFiles, 'openSourceFile').mockImplementation(async (...args) => {
		const source = await originalOpen(...args);
		opened.push(source);
		return source;
	});
	const configured = channel();
	configured.subtitlePreferences = { policy: 'any' };
	const entry = segment(configured, media);
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [library]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const output = path.join(root, 'assets');
	const assets = new SubtitleAssets(output, repository);
	const prepared = await assets.prepare(configured, guide(configured, entry));
	expect(prepared.get(entry.id)).toEqual([null]);
	expect(assets.issues.get(configured.id)).toHaveLength(1);
	expect(await readdir(output).catch(() => [])).toEqual([]);
	for (const source of opened) {
		expect(source.handle.fd).toBe(-1);
	}
	const documents = [...buildEtvPlayoutFiles([configured], guide(configured, entry), new Map(), prepared).values()].map((value) => JSON.parse(value));
	expect(documents[0].items[0].source.path).toBe(media.playbackPath);
	if (replacement === 'symlink') {
		await rm(file);
		await writeFile(file, '1\n00:00:01,000 --> 00:00:02,000\nRepaired caption\n');
		const repaired = await assets.prepare(configured, guide(configured, entry));
		expect(await readFile(repaired.get(entry.id)![0]!.path!, 'utf8')).toContain('Repaired caption');
		expect(assets.issues.get(configured.id)).toEqual([]);
	}
});

it.each([false, true])('copies validated descriptors under a mapped root (symlinked: %s), ignoring replacement and old snapshots', async (linked) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-sidecar-descriptor-'));
	roots.push(root);
	const library = path.join(root, 'mapped');
	await mkdir(library);
	const alias = path.join(root, 'alias');
	await symlink(library, alias);
	const trustedRoot = linked ? alias : library;
	const file = path.join(trustedRoot, 'video.srt');
	const content = '1\n00:00:01,000 --> 00:00:02,000\nTrusted caption\n';
	await writeFile(file, content);
	const outside = path.join(root, 'outside.srt');
	await writeFile(outside, '1\n00:00:01,000 --> 00:00:02,000\nOutside caption\n');
	const configured = channel();
	configured.subtitlePreferences = { policy: 'any' };
	const media = item();
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: 'srt', streamIndex: null, playbackPaths: [file] })];
	const output = path.join(root, 'assets');
	const directory = path.join(output, configured.id, 'subtitles');
	await mkdir(directory, { recursive: true });
	const info = await stat(file);
	const oldKey = JSON.stringify({ sidecar: [{ path: file, size: info.size, modified: info.mtimeMs }] });
	const oldSnapshot = path.join(directory, createHash('sha256').update(oldKey).digest('hex') + '.srt');
	await writeFile(oldSnapshot, await readFile(outside));
	const originalOpen = sourceFiles.openSourceFile;
	let opened: sourceFiles.OpenedSourceFile | undefined;
	const open = vi.spyOn(sourceFiles, 'openSourceFile').mockImplementation(async (...args) => {
		opened = await originalOpen(...args);
		await rename(file, path.join(library, 'original.srt'));
		await symlink(outside, file);
		return opened;
	});
	const lookup = vi.fn(async () => new Map([[media.libraryId, [trustedRoot]]]));
	const repository = { getLibrarySubtitleRoots: lookup, listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(output, repository);
	const entry = segment(configured, media);
	const prepared = await assets.prepare(configured, guide(configured, entry));
	const snapshot = prepared.get(entry.id)![0]!.path!;
	expect(snapshot).not.toBe(oldSnapshot);
	expect(await readFile(snapshot, 'utf8')).toBe(content);
	expect(opened!.handle.fd).toBe(-1);
	expect(await readdir(directory)).toHaveLength(2);
	expect(lookup).toHaveBeenCalledOnce();
	open.mockRestore();
	expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([null]);
	expect(lookup).toHaveBeenCalledTimes(2);
	configured.subtitlePreferences = { policy: 'off' };
	await assets.prepare(configured, guide(configured, entry));
	expect(lookup).toHaveBeenCalledTimes(2);
});

it('reuses sidecar snapshots across filesystem identity changes and refreshes changed subtitles', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-sidecar-remount-'));
	roots.push(root);
	const file = path.join(root, 'video.srt');
	const content = '1\n00:00:01,000 --> 00:00:02,000\nCaption\n';
	await writeFile(file, content);
	await utimes(file, 1_000, 1_000);
	const before = await stat(file);
	const configured = channel();
	configured.subtitlePreferences = { policy: 'any' };
	const media = item();
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: 'srt', streamIndex: null, playbackPaths: [file] })];
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(path.join(root, 'assets'), repository);
	const entry = segment(configured, media);
	const first = (await assets.prepare(configured, guide(configured, entry))).get(entry.id)![0]!.path!;

	await rename(file, `${file}.old`);
	await writeFile(file, content);
	await utimes(file, 1_000, 1_000);
	expect((await stat(file)).ino).not.toBe(before.ino);
	const reused = (await assets.prepare(configured, guide(configured, entry))).get(entry.id)![0]!.path!;
	expect(reused).toBe(first);
	expect(await readFile(reused, 'utf8')).toBe(content);

	await writeFile(file, `${content}\n`);
	const refreshed = (await assets.prepare(configured, guide(configured, entry))).get(entry.id)![0]!.path!;
	expect(refreshed).not.toBe(first);
	expect(await readFile(refreshed, 'utf8')).toBe(`${content}\n`);
});

it('closes the source and removes temporary output when streaming fails', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-sidecar-copy-failure-'));
	roots.push(root);
	const file = path.join(root, 'video.srt');
	await writeFile(file, '1\n00:00:01,000 --> 00:00:02,000\nCaption\n');
	const originalOpen = sourceFiles.openSourceFile;
	let opened: sourceFiles.OpenedSourceFile | undefined;
	vi.spyOn(sourceFiles, 'openSourceFile').mockImplementation(async (...args) => {
		opened = await originalOpen(...args);
		const originalStream = opened.handle.createReadStream.bind(opened.handle);
		vi.spyOn(opened.handle, 'createReadStream').mockImplementation((options) => {
			const stream = originalStream(options);
			stream.once('data', () => stream.destroy(new Error('fixture read failure')));
			return stream;
		});
		return opened;
	});
	const media = item();
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: 'srt', streamIndex: null, playbackPaths: [file] })];
	const configured = channel();
	configured.subtitlePreferences = { policy: 'any' };
	const entry = segment(configured, media);
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([null]);
	expect(opened!.handle.fd).toBe(-1);
	expect(await readdir(path.join(root, configured.id, 'subtitles'))).toEqual([]);
});


it.each(['western', 'japanese', 'gb18030', 'big5', 'unicode-ass', 'unicode-sub-le', 'unicode-sub-be'])('normalizes %s subtitles before worker consumption and invalidates old snapshots', async name => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-subtitle-encoding-'));
	roots.push(root);
	const configured = channel();
	configured.subtitlePreferences = { policy: 'any' };
	const media = item();
	const ass = '[Script Info]\nScriptType: v4.00+\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour\nStyle: Default,Arial,20,&H00FFFFFF\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\i1}Café{\\i0}\n';
	const microdvd = '{1}{1}25.0\n{25}{50}Café\n{51}{75}Bonjour\n';
	const extension = name === 'unicode-ass' ? 'ass' : name.startsWith('unicode-sub') ? 'sub' : 'srt';
	const expected = extension === 'ass' ? ass : extension === 'sub' ? microdvd : await readFile(`tests/fixtures/media-text/${name}.utf8.txt`, 'utf8');
	const unicode = Buffer.from(expected, 'utf16le');
	const raw = name === 'unicode-sub-be' ? Buffer.concat([Buffer.from([0xfe, 0xff]), unicode.swap16()])
		: name.startsWith('unicode-') ? Buffer.concat([Buffer.from([0xff, 0xfe]), unicode])
			: await readFile(`tests/fixtures/media-text/${name}.srt`);
	const file = path.join(root, `video.${extension}`);
	await writeFile(file, raw);
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: extension, streamIndex: null, playbackPaths: [file] })];
	const source = await stat(file);
	const oldKey = JSON.stringify({ sidecarVersion: 2, sidecar: [{ path: file, size: source.size, modified: source.mtimeMs }] });
	const directory = path.join(root, configured.id, 'subtitles');
	await mkdir(directory, { recursive: true });
	const oldSnapshot = path.join(directory, createHash('sha256').update(oldKey).digest('hex') + `.${extension}`);
	await writeFile(oldSnapshot, raw);
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const entry = segment(configured, media);
	const prepared = await assets.prepare(configured, guide(configured, entry));
	expect(assets.issues.get(configured.id)).toEqual([]);
	const snapshot = prepared.get(entry.id)![0]!.path!;
	expect(snapshot).not.toBe(oldSnapshot);
	expect(await readFile(snapshot, 'utf8')).toBe(expected);
	expect(await readFile(file)).toEqual(raw);
	const decoded = execFileSync(testFfmpeg, ['-v', 'error', '-i', snapshot, '-map', '0:s:0', '-c:s', 'webvtt', '-f', 'webvtt', '-'], { encoding: 'utf8' });
	expect(decoded).toContain('00:01.000 --> 00:02.000');
	expect(decoded).toContain(name === 'japanese' ? '日本語' : name === 'gb18030' ? '这是' : name === 'big5' ? '這是' : name === 'western' ? 'café' : 'Café');
	if (name === 'western') {
		expect(decoded).toContain('café');
	}
});

it.each(['uncertain', 'oversized'])('omits %s subtitle text with an actionable issue', async kind => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-subtitle-rejected-'));
	roots.push(root);
	const configured = channel();
	configured.subtitlePreferences = { policy: 'any' };
	const media = item();
	const file = path.join(root, 'video.srt');
	await writeFile(file, kind === 'uncertain' ? Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nCaf\xe9\n', 'latin1') : Buffer.alloc(MAX_SUBTITLE_TEXT_BYTES + 1, 65));
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: 'srt', streamIndex: null, playbackPaths: [file] })];
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const entry = segment(configured, media);
	expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([null]);
	expect(assets.issues.get(configured.id)?.[0]).toContain(kind === 'uncertain' ? 'encoding' : '16 MiB');
});


it.each(['shutdown', 'channel removal'])('cancels a stalled sidecar copy during %s', async action => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-sidecar-cancellation-'));
	roots.push(root);
	const file = path.join(root, 'video.sup');
	await writeFile(file, 'binary subtitle fixture');
	const channelId = randomUUID();
	const ready = vi.fn();
	const queue = new SubtitleAssetQueue(ready);
	const snapshots = new SubtitleSnapshotStore(root);
	let startCopy!: () => void;
	const copying = new Promise<void>(resolve => {
		startCopy = resolve;
	});
	const stream = new Readable({ read: startCopy });
	const originalOpen = sourceFiles.openSourceFile;
	const handles: sourceFiles.OpenedSourceFile['handle'][] = [];
	vi.spyOn(sourceFiles, 'openSourceFile').mockImplementation(async (...args) => {
		const source = await originalOpen(...args);
		handles.push(source.handle);
		vi.spyOn(source.handle, 'createReadStream').mockReturnValue(stream as ReturnType<typeof source.handle.createReadStream>);
		return source;
	});

	const now = Date.now();
	const prepare = queue.at(channelId, now, now + 60_000, () => 0);
	const subtitle = track({ sourceType: 'sidecar', format: 'sup', playbackPaths: [file] });
	try {
		await expect(snapshots.sidecar(channelId, subtitle, file, root, 'ffprobe', prepare))
			.rejects.toBeInstanceOf(SubtitleAssetDeferredError);
		await copying;

		const stopped = action === 'shutdown' ? queue.close() : queue.remove(channelId);
		await vi.waitFor(() => expect(stream.destroyed).toBe(true));
		await stopped;
		expect(handles.every(handle => handle.fd === -1)).toBe(true);
		expect(await readdir(path.join(root, channelId, 'subtitles'))).toEqual([]);
		expect(ready).not.toHaveBeenCalled();
	}
	finally {
		stream.destroy();
		await queue.close();
	}
});

it.each(['sup', 'sub'])('preserves binary %s snapshots instead of trying to decode them as text', async extension => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-binary-subtitle-'));
	roots.push(root);
	const configured = channel();
	configured.subtitlePreferences = { policy: 'any' };
	const probe = path.join(root, 'ffprobe');
	await writeFile(probe, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({streams:[{index:0,codec_name:'dvd_subtitle'}]}));\n`, { mode: 0o755 });
	configured.ffprobePath = probe;
	const file = path.join(root, `video.${extension}`);
	const bytes = Buffer.from([0, 0, 1, 0xba, 0xff, 0x80]);
	await writeFile(file, bytes);
	const media = item();
	media.subtitleTracks = [track({ sourceType: 'sidecar', format: extension, codec: null, streamIndex: null, playbackPaths: [file] })];
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const entry = segment(configured, media);
	const prepared = await assets.prepare(configured, guide(configured, entry));
	expect(assets.issues.get(configured.id)).toEqual([]);
	expect(await readFile(prepared.get(entry.id)![0]!.path!)).toEqual(bytes);
});


it.each(['match', 'missing', 'forced', 'off'])('publishes title-constrained subtitle selections and actionable omissions: %s', async scenario => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-subtitle-title-'));
	roots.push(root);
	const configured = channel();
	configured.subtitleMode = 'convert';
	configured.subtitlePreferences = { policy: scenario === 'off' ? 'off' : scenario === 'forced' ? 'forced' : 'any', language: 'en', title: scenario === 'missing' ? 'Missing' : 'Forced' };
	const media = item();
	media.subtitleTracks = [track({ streamIndex: 3, isForced: true, isDefault: true }), track({ streamIndex: 4, title: 'Forced' })];
	const repository = { listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const entry = segment(configured, media);
	const schedule = guide(configured, entry);
	const prepared = await assets.prepare(configured, schedule);
	const documents = [...buildEtvPlayoutFiles([configured], schedule, new Map(), prepared).values()].map(value => JSON.parse(value));
	if (scenario === 'match') {
		expect(prepared.get(entry.id)).toEqual([{ streamIndex: 4 }]);
		expect(documents[0].items[0].tracks.subtitle.stream_index).toBe(4);
		expect(assets.issues.get(configured.id)).toEqual([]);
	}
	else {
		expect(documents[0].items[0].tracks?.subtitle).toBeUndefined();
		if (scenario === 'off') {
			expect(assets.issues.get(configured.id)).toEqual([]);
		}
		else {
			expect(prepared.get(entry.id)).toEqual([null]);
			expect(assets.issues.get(configured.id)).toEqual([expect.stringContaining('no eligible subtitle matches')]);
		}
	}
});

it.each(['recover', 'forced', 'language', 'part', 'limit', 'title'])('keeps subtitle fallback bounded and eligible: %s', async scenario => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-subtitle-fallback-'));
	roots.push(root);
	const configured = channel();
	configured.subtitlePreferences = { policy: scenario === 'forced' ? 'forced' : 'default', language: 'en' };
	if (scenario === 'title') {
		configured.subtitlePreferences.title = 'Signs';
	}
	const media = item();
	const valid = path.join(root, 'valid.srt');
	await writeFile(valid, '1\n00:00:01,000 --> 00:00:02,000\nHello\n');
	const broken = [];
	for (let i = 0; i < (scenario === 'limit' ? MAX_SUBTITLE_PREPARATION_ATTEMPTS : 1); i++) {
		const file = path.join(root, `broken-${i}.srt`);
		await writeFile(file, Buffer.from('Caf\xe9', 'latin1'));
		broken.push(track({ sourceType: 'sidecar', format: 'srt', streamIndex: null, playbackPaths: [file], relativePaths: [`broken-${i}.srt`], title: 'Signs', isDefault: true, isForced: true }));
	}
	media.subtitleTracks = [...broken, { ...broken[0]!, id: randomUUID() }, track({
		sourceType: 'sidecar', format: 'srt', streamIndex: null, playbackPaths: [valid], relativePaths: ['valid.srt'],
		language: scenario === 'language' ? 'fra' : 'eng', partNumber: scenario === 'part' ? 2 : 1,
	})];
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const entry = segment(configured, media);
	const repeated = { ...entry, id: randomUUID() };
	const schedule = guide(configured, entry);
	schedule.channels[0]!.preview.segments.push(repeated);
	const opened = vi.spyOn(sourceFiles, 'openSourceFile');
	const prepared = await assets.prepare(configured, schedule);
	if (scenario === 'recover') {
		expect(await readFile(prepared.get(entry.id)![0]!.path!, 'utf8')).toContain('Hello');
		expect(prepared.get(repeated.id)).toEqual(prepared.get(entry.id));
	}
	else {
		expect(prepared.get(entry.id)).toEqual([null]);
		expect(prepared.get(repeated.id)).toEqual([null]);
	}
	expect(opened).toHaveBeenCalledTimes(broken.length + (scenario === 'recover' ? 1 : 0));
	expect(assets.issues.get(configured.id)?.length).toBeGreaterThan(0);
});

it('falls back within forced multipart candidates while preserving whole-file offsets', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-multipart-subtitles-'));
	roots.push(root);
	const configured = channel();
	configured.subtitlePreferences = { policy: 'forced', language: 'en' };
	const media = item();
	const whole = path.join(root, 'whole.srt');
	const first = path.join(root, 'first.srt');
	const broken = path.join(root, 'broken.srt');
	await writeFile(whole, '1\n00:01:31,000 --> 00:01:32,000\nWhole file\n');
	await writeFile(first, '1\n00:00:01,000 --> 00:00:02,000\nFirst part\n');
	await writeFile(broken, Buffer.from('Caf\xe9', 'latin1'));
	const sidecar = (file: string, partNumber: number | null) => track({ sourceType: 'sidecar', streamIndex: null, format: 'srt', playbackPaths: [file], partNumber, isForced: true });
	media.subtitleTracks = [sidecar(whole, null)];
	media.parts = [first, broken].map((file, index) => ({ number: index + 1, kind: 'part', relativePath: `part${index + 1}.mkv`, playbackPath: `/part${index + 1}.mkv`, durationSeconds: 90, subtitleTracks: [sidecar(file, index + 1)] }));
	const repository = { getLibrarySubtitleRoots: async () => new Map([[media.libraryId, [root]]]), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
	const assets = new SubtitleAssets(root, repository);
	const entry = { ...segment(configured, media), playbackParts: media.parts.map(part => ({ playbackPath: part.playbackPath, durationSeconds: 90 })) };
	const prepared = await assets.prepare(configured, guide(configured, entry));
	const choices = prepared.get(entry.id)!;
	expect(choices.map(choice => choice?.offsetMs)).toEqual([0, 90_000]);
	expect(await readFile(choices[0]!.path!, 'utf8')).toContain('First part');
	expect(await readFile(choices[1]!.path!, 'utf8')).toContain('Whole file');
	expect(assets.issues.get(configured.id)?.[0]).toContain('encoding');
});


it.each(['burn', 'convert'] as const)('prepares mapped remote-library sidecars in %s mode and rejects files outside the mappings', async (mode) => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-remote-sidecars-'));
	roots.push(root);
	const mapped = path.join(root, 'mapped');
	await mkdir(mapped);
	const sidecar = path.join(mapped, 'movie.srt');
	const outside = path.join(root, 'outside.srt');
	await writeFile(sidecar, '1\n00:00:01,000 --> 00:00:02,000\nMapped caption\n');
	await writeFile(outside, '1\n00:00:01,000 --> 00:00:02,000\nOutside caption\n');
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	try {
		const repo = new ConcreteRepository(database.db);
		const server = await repo.mediaServers.createMediaServer(mediaServerCreateSchema.parse({
			provider: 'plex', name: 'Mapped server', baseUrl: 'https://synthetic.invalid', accessToken: 'synthetic-token',
			pathReplacements: [{ remotePrefix: '/unused', localPrefix: path.join(root, 'unused') }, { remotePrefix: '/media', localPrefix: mapped }],
		}), { serverKey: 'synthetic', serverName: 'Synthetic', libraries: [] });
		const library = await repo.createLibrary(libraryCreateSchema.parse({ name: 'Mapped movies', typeKey: 'movies', sourceType: 'plex', sourceConfig: { mediaServerId: server.id, remoteLibraryId: '1', remoteLibraryName: 'Movies' } }));
		const configured = channel();
		configured.subtitleMode = mode;
		configured.subtitlePreferences = { policy: 'any' };
		const media = { ...item(), libraryId: library.id, playbackPath: path.join(mapped, 'movie.mkv'), subtitleTracks: [track({ sourceType: 'sidecar', format: 'srt', streamIndex: null, playbackPaths: [sidecar] })] };
		const repository = { getLibrarySubtitleRoots: repo.getLibrarySubtitleRoots.bind(repo), listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] } } as unknown as Repository;
		const assets = new SubtitleAssets(path.join(root, 'assets'), repository);
		const entry = segment(configured, media);
		const prepared = await assets.prepare(configured, guide(configured, entry));
		expect(await readFile(prepared.get(entry.id)![0]!.path!, 'utf8')).toContain('Mapped caption');
		expect(assets.issues.get(configured.id)).toEqual([]);
		media.subtitleTracks[0]!.playbackPaths = [outside];
		expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([null]);
		media.subtitleTracks[0]!.playbackPaths = [sidecar];
		await rm(sidecar);
		await symlink(outside, sidecar);
		expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([null]);
	}
	finally {
		database.close();
	}
});

it('extracts remote text for Burn through the signed listener, reuses snapshots, and preserves Convert', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-09-02T00:00:00Z'));
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-remote-burn-'));
	roots.push(root);
	const video = path.join(root, 'video.mkv');
	const srt = path.join(root, 'subtitle.srt');
	await writeFile(srt, '1\n00:00:01,000 --> 00:00:02,000\nRemote caption\n');
	execFileSync(testFfmpeg, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=10:d=3', '-i', srt, '-map', '0:v', '-map', '1:s', '-c:v', 'mpeg4', '-c:s', 'srt', video]);
	const credentials: Array<string | undefined> = [];
	const upstream = createServer((request, response) => {
		credentials.push(request.headers['x-plex-token'] as string | undefined);
		response.setHeader('Content-Type', 'video/x-matroska');
		createReadStream(video).pipe(response);
	});
	await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
	const address = upstream.address() as { port: number };
	const serverId = randomUUID();
	const configured = channel();
	configured.subtitleMode = 'burn';
	configured.subtitlePreferences = { policy: 'any' };
	const media = { ...item(), playbackPath: remotePlaybackReference(serverId, '7'), fileModifiedAt: '2026-10-06T00:00:00Z', subtitleTracks: [track({ streamIndex: 1 })] };
	const repository = { listPrograms: async () => [], creditTemplates: { media: async () => new Map([[media.id, media]]), list: async () => [] }, mediaServers: { getMediaServerConnection: async () => ({ provider: 'plex', baseUrl: `http://127.0.0.1:${address.port}`, accessToken: 'synthetic-provider-token', clientIdentifier: 'synthetic-client', allowInsecureTls: false }) } } as unknown as Repository;
	const secret = 'synthetic-signing-secret';
	const listener = new MediaStreamServer(repository, secret);
	try {
		const remoteMedia = { origin: await listener.start(), secret };
		const assets = new SubtitleAssets(path.join(root, 'assets'), repository, remoteMedia);
		const entry = segment(configured, media);
		const prepared = await assets.prepare(configured, guide(configured, entry));
		const snapshot = prepared.get(entry.id)![0]!.path!;
		expect(await readFile(snapshot, 'utf8')).toContain('Remote caption');
		expect(assets.issues.get(configured.id)).toEqual([]);
		expect(credentials.length).toBeGreaterThan(0);
		expect(credentials.every((credential) => credential === 'synthetic-provider-token')).toBe(true);
		const requests = credentials.length;
		expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)![0]!.path).toBe(snapshot);
		expect(credentials).toHaveLength(requests);
		const documents = [...buildEtvPlayoutFiles([configured], guide(configured, entry), new Map(), prepared, undefined, undefined, remoteMedia).values()].map((value) => JSON.parse(value));
		expect(documents[0].items[0].tracks.subtitle.source).toMatchObject({ source_type: 'local', path: snapshot });
		configured.subtitleMode = 'convert';
		expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([{ streamIndex: 1 }]);
		expect(credentials).toHaveLength(requests);
		configured.subtitleMode = 'burn';
		media.fileModifiedAt = '2026-10-06T01:00:00Z';
		const refreshed = await assets.prepare(configured, guide(configured, entry));
		expect(refreshed.get(entry.id)![0]!.path).not.toBe(snapshot);
		expect(credentials.length).toBeGreaterThan(requests);
		await listener.close();
		media.fileModifiedAt = '2026-10-06T02:00:00Z';
		expect((await assets.prepare(configured, guide(configured, entry))).get(entry.id)).toEqual([null]);
		expect(assets.issues.get(configured.id)).toEqual([`${media.title}: Unable to extract the selected remote subtitle`]);
	}
	finally {
		await listener.close();
		await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
	}
}, 30_000);
