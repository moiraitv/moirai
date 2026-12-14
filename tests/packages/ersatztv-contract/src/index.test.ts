import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { CHANNEL_STARTUP_SEGMENTS, channelCreateSchema } from '@moirai/shared';
import {
	ETV_CONTRACT_REVISION,
	ETV_CHANNEL_VERSION,
	ETV_HLS_SEGMENT_MS,
	ETV_PLAYOUT_VERSION,
	toEtvChannelConfig,
	toEtvPlayout,
	type EtvCompatibleChannel,
	validateEtvDocument,
} from '@ersatztv-source/index.js';

function channel(): EtvCompatibleChannel {
	const config = channelCreateSchema.parse({ number: '7', name: 'Moirai Cinema' });
	return {
		...config,
		video: { ...config.video, accel: null },
		id: crypto.randomUUID(),
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	};
}

describe('ErsatzTV adapter', () => {
	const engine = process.env.MOIRAI_TEST_PLAYBACK_ENGINE;
	it.skipIf(!engine)('matches the pinned worker revision, schemas and HLS segment duration', () => {
		const { binary, contract } = JSON.parse(execFileSync(engine!, ['describe'], { encoding: 'utf8' }));
		expect(binary.commit).toBe(ETV_CONTRACT_REVISION);
		expect(contract).toMatchObject({
			channel_config_schema: { uri: ETV_CHANNEL_VERSION },
			playout_schema: { uri: ETV_PLAYOUT_VERSION },
			segment_seconds: ETV_HLS_SEGMENT_MS / 1000,
		});
	});

	it.each([
		['aac', 'h264', 8],
		[null, 'hevc', 10],
		['ac3', null, null],
		[null, null, null],
	] as const)('adapts audio=%s video=%s bitDepth=%s without changing the draft', (audio, video, bitDepth) => {
		const configured = channel();
		configured.audio.format = audio;
		configured.audio.normalizeLoudness = true;
		configured.video.format = video;
		configured.video.bitDepth = bitDepth;
		const baseline = structuredClone(configured);

		const document = toEtvChannelConfig(configured);
		expect(document).toMatchObject({
			version: ETV_CHANNEL_VERSION,
			normalization: {
				audio: {
					mode: audio === null ? 'copy' : 'transcode',
					format: audio ?? 'aac',
					normalize_loudness: audio !== null,
				},
				video: {
					mode: video === null ? 'copy' : 'transcode',
					format: video ?? 'h264',
					bit_depth: bitDepth ?? 8,
				},
			},
		});
		expect(document).not.toHaveProperty('normalization.audio.copy_formats');
		expect(document).not.toHaveProperty('normalization.video.copy_formats');
		expect(configured).toEqual(baseline);
		expect(() => validateEtvDocument('channel', document)).not.toThrow();
	});

	it('supports local fallback video with an explicit silent audio track', () => {
		const document = toEtvPlayout([{
			type: 'local',
			id: 'silent-fallback',
			start: '2026-01-01T00:00:00Z',
			finish: '2026-01-01T00:01:00Z',
			path: '/fallback/silent.mp4',
			inPointMs: null,
			outPointMs: 60_000,
			silentAudio: true,
		}]);

		expect(document).toMatchObject({
			items: [{
				source: { source_type: 'local', path: '/fallback/silent.mp4' },
				tracks: { audio: { source: { source_type: 'lavfi' } } },
			}],
		});
	});

	it('maps domain normalization to the pinned contract', () => {
		const document = toEtvChannelConfig(channel());
		expect(document).toMatchObject({
			normalization: {
				audio: { format: 'aac' },
				video: { format: 'h264', scaling_mode: 'scale_and_pad' },
			},
		});
		expect(() => validateEtvDocument('channel', document)).not.toThrow();
		expect(ETV_CONTRACT_REVISION).toMatch(/^[a-f0-9]{40}$/);
	});

	it('leaves the worker frame rate unset for Auto', () => {
		expect(toEtvChannelConfig(channel())).not.toHaveProperty('normalization.video.frame_rate');
	});

	it.each(['8', '30000/1001', '1', '240', '4294967295/4294967295'])('preserves the configured %s fps target', frameRate => {
		const configured = channel();
		configured.video = { ...channelCreateSchema.shape.video.parse({ format: null, frameRate }), accel: null };
		const document = toEtvChannelConfig(configured);
		expect(document).toMatchObject({ normalization: { video: { frame_rate: frameRate, mode: 'copy' } } });
		expect(() => validateEtvDocument('channel', document)).not.toThrow();
	});

	it.each(['29.97', '24/0', '0', '1/2', '241', '481/2', '4294967296/4294967296', '024', '8\n/1'])('rejects invalid output frame rate %j', frameRate => {
		const result = channelCreateSchema.safeParse({ number: '1', name: 'Camera', video: { frameRate } });
		expect(result.error?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: ['video', 'frameRate'] })]));
	});

	it('maps local media and dead air into the pinned playout contract', () => {
		const document = toEtvPlayout([
			{
				type: 'local',
				id: 'media-1',
				start: '2026-08-23T12:00:00Z',
				finish: '2026-08-23T13:00:00Z',
				path: '/media/movie.mkv',
				inPointMs: 30_000,
				outPointMs: 3_630_000,
			},
			{
				type: 'dead-air',
				id: 'dead-air-1',
				start: '2026-08-23T13:00:00Z',
				finish: '2026-08-23T14:00:00Z',
				width: 1920,
				height: 1080,
			},
		]);

		expect(document).toMatchObject({
			version: ETV_PLAYOUT_VERSION,
			items: [
				{ source: { source_type: 'local', in_point_ms: 30_000, out_point_ms: 3_630_000 } },
				{ tracks: { video: { source: { source_type: 'lavfi' } } } },
			],
		});
		expect(() => validateEtvDocument('playout', document)).not.toThrow();
	});
});

it('preserves subtitle source timing and simultaneous silent audio overrides', () => {
	const document = toEtvPlayout([{ type: 'local', id: 'credits', start: '2026-01-01T00:00:00Z', finish: '2026-01-01T00:01:00Z', path: '/video.mp4',
		inPointMs: 10_000, outPointMs: 70_000, silentAudio: true, subtitle: { path: '/credits.ass', offsetMs: 90_000 } }]);
	expect(document).toMatchObject({ items: [{ tracks: { audio: { source: { source_type: 'lavfi' } }, subtitle: { source: { source_type: 'local', path: '/credits.ass', in_point_ms: 100_000, out_point_ms: 160_000 } } } }] });
});

it('selects audio alongside subtitles while keeping generated silence authoritative', () => {
	const item = { type: 'local' as const, id: 'audio', start: '2026-01-01T00:00:00Z', finish: '2026-01-01T00:01:00Z', path: '/video.mkv',
		inPointMs: 10_000, outPointMs: 70_000, audioStreamIndex: 3, subtitle: { streamIndex: 4 } };
	expect(toEtvPlayout([item])).toMatchObject({ items: [{ source: { in_point_ms: 10_000, out_point_ms: 70_000 }, tracks: { audio: { stream_index: 3 }, subtitle: { stream_index: 4 } } }] });
	const silent = toEtvPlayout([{ ...item, silentAudio: true }]) as { items: Array<{ tracks: { audio: Record<string, unknown> } }> };
	expect(silent.items[0]!.tracks.audio).toHaveProperty('source');
	expect(silent.items[0]!.tracks.audio).not.toHaveProperty('stream_index');
});

it('keeps worker channel configuration unchanged by audio selection preferences', () => {
	const configured = channel();
	expect(toEtvChannelConfig({ ...configured, audioPreferences: { language: 'fr', title: 'Original' } }))
		.toEqual(toEtvChannelConfig(configured));
});


it.each([false, true])('validates fallback error cards when enabled=%s', (enabled) => {
	const document = toEtvChannelConfig(channel(), './playout', enabled);
	expect(document).toMatchObject({ fallback: { show_error: enabled } });
	expect(() => validateEtvDocument('channel', document)).not.toThrow();
});

it('defaults to private fallback diagnostics and emits the current playout version', () => {
	expect(toEtvChannelConfig(channel())).toMatchObject({ fallback: { show_error: false } });
	expect(toEtvPlayout([])).toMatchObject({ version: ETV_PLAYOUT_VERSION });
});

it('uses the saved startup buffer and defaults legacy channels to the pinned worker count', () => {
	const { default: standard, min } = CHANNEL_STARTUP_SEGMENTS;
	expect(toEtvChannelConfig(channel())).toMatchObject({ session: { ready_segment_count: standard } });
	expect(toEtvChannelConfig({ ...channel(), readySegmentCount: min })).toMatchObject({ session: { ready_segment_count: min } });
});
