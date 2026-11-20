import { describe, expect, it } from 'vitest';
import {
	CHANNEL_EXTERNAL_LOGO_MAX_LENGTH,
	CHANNEL_NUMBER_PATTERN,
	CHANNEL_STARTUP_SEGMENTS,
	PLAYBACK_IDLE_TIMEOUT,
	channelCreateSchema,
	channelUpdateSchema,
	effectiveChannelTvgId,
	playbackSettingsSchema,
	playbackSettingsUpdateSchema,
} from '@shared-source/index.js';

describe('channel external contracts', () => {
	it('defaults publication on and preserves explicit updates', () => {
		expect(channelCreateSchema.parse({ number: '1', name: 'Channel' }).enabled).toBe(true);
		expect(channelUpdateSchema.parse({ enabled: false }).enabled).toBe(false);
		expect(channelUpdateSchema.parse({ name: 'Renamed' })).not.toHaveProperty('enabled');
		expect(channelUpdateSchema.safeParse({ enabled: 'false' }).success).toBe(false);
	});

	it('accepts whole startup segment counts without changing them on unrelated patches', () => {
		const { min, max, default: standard } = CHANNEL_STARTUP_SEGMENTS;
		expect(channelUpdateSchema.parse({ name: 'Renamed' })).not.toHaveProperty('readySegmentCount');
		for (const readySegmentCount of [min, standard, max]) {
			expect(channelCreateSchema.parse({ number: '1', name: 'Camera', readySegmentCount }).readySegmentCount).toBe(readySegmentCount);
		}
		for (const readySegmentCount of [min - 1, max + 1, standard + 0.5]) {
			expect(channelUpdateSchema.safeParse({ readySegmentCount }).success).toBe(false);
		}
	});

	it('defaults new channels to Automatic while preserving explicit None', () => {
		expect(channelCreateSchema.parse({ number: '1', name: 'Automatic' }).video.accel).toBe(
			'automatic',
		);
		expect(channelCreateSchema.parse({
			number: '2',
			name: 'None',
			video: { accel: null },
		}).video.accel).toBeNull();
	});

	it('accepts only bounded credential-free HTTP(S) external logos', () => {
		expect(
			channelCreateSchema.safeParse({
				number: '1',
				name: 'Safe',
				logo: 'https://example.test/logo.png',
			}).success,
		).toBe(true);
		for (const logo of [
			'javascript:alert(1)',
			'data:image/png;base64,AA==',
			'file:///tmp/logo.png',
			'https://user:secret@example.test/logo.png',
			`https://example.test/${'x'.repeat(CHANNEL_EXTERNAL_LOGO_MAX_LENGTH)}`,
		]) {
			expect(channelCreateSchema.safeParse({ number: '1', name: 'Unsafe', logo }).success).toBe(
				false,
			);
		}
	});

	it('derives the authoritative TVG identifier from the channel number and UUID', () => {
		expect(
			effectiveChannelTvgId({
				id: '3a9bb80f-e7a0-4fa9-ad69-e67e92473e25',
				number: '100.2',
			}),
		).toBe('C100.2.3a9bb80f.moirai.tv');
	});

	it('rejects TVG identifier overrides outside the channel contract', () => {
		expect(channelCreateSchema.safeParse({
			number: '100.2',
			name: 'Example',
			tvgId: 'custom.id',
		}).success).toBe(false);
		expect(channelUpdateSchema.safeParse({ tvgId: 'custom.id' }).success).toBe(false);
	});

	it('uses a Unicode Sets-safe HTML pattern for channel numbers', () => {
		expect(() => new RegExp(`^${CHANNEL_NUMBER_PATTERN}$`, 'v')).not.toThrow();
		expect(channelCreateSchema.safeParse({ number: '100.2-a_1', name: 'Safe' }).success).toBe(true);
	});

	it('rejects channel numbers that are relative path segments', () => {
		for (const number of ['.', '..']) {
			expect(channelCreateSchema.safeParse({ number, name: 'Unsafe' }).success).toBe(false);
		}
		expect(channelCreateSchema.safeParse({ number: '100.1', name: 'Safe' }).success).toBe(true);
	});

	it('bounds the configurable concurrent playback capacity', () => {
		expect(playbackSettingsSchema.parse({})).toEqual({
			audioPreferences: {},
			maxActiveSessions: 4,
			idleTimeoutSeconds: PLAYBACK_IDLE_TIMEOUT.default,
			viewingPreferencesEnabled: true,
			fillerShortfallWarningThresholdPercent: 80,
		});
		expect(playbackSettingsSchema.safeParse({ maxActiveSessions: 32 }).success).toBe(true);
		expect(playbackSettingsSchema.safeParse({ maxActiveSessions: 33 }).success).toBe(false);
	});
});

it('accepts only supported idle timeout steps and allows omitted updates', () => {
	const { min, max, step } = PLAYBACK_IDLE_TIMEOUT;
	for (const idleTimeoutSeconds of [min, min + step, max]) {
		expect(playbackSettingsUpdateSchema.parse({ idleTimeoutSeconds }).idleTimeoutSeconds).toBe(idleTimeoutSeconds);
	}
	for (const idleTimeoutSeconds of [min - step, min + 1, max + step, null, String(min)]) {
		expect(playbackSettingsUpdateSchema.safeParse({ idleTimeoutSeconds }).success).toBe(false);
	}
	expect(playbackSettingsUpdateSchema.parse({})).not.toHaveProperty('idleTimeoutSeconds');
});

it('defaults legacy settings and validates whole filler warning percentages', () => {
	expect(playbackSettingsSchema.parse({ maxActiveSessions: 8 }).fillerShortfallWarningThresholdPercent).toBe(80);
	for (const value of [0, 90, 100]) {
		expect(playbackSettingsSchema.safeParse({ fillerShortfallWarningThresholdPercent: value }).success).toBe(true);
	}
	for (const value of [-1, 101, 89.5, '90', NaN]) {
		expect(playbackSettingsSchema.safeParse({ fillerShortfallWarningThresholdPercent: value }).success).toBe(false);
	}
});
