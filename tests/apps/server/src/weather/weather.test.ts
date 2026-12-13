import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import sharp from 'sharp';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CHANNEL_STARTUP_SEGMENTS, availableWeatherFields, channelCreateSchema, formatWeatherReading, graphicsDocumentSchema, sampleWeatherView, weatherArtwork, weatherArtworkGeometry, weatherConditions, weatherDate, weatherGraphicLayout, weatherGraphicSvg, weatherLayouts, weatherPresentationSchema, weatherView, WEATHER_CURRENT_INSET_RATIO, WEATHER_LAST_KNOWN_MS, type WeatherArtworkPlacement, type WeatherCondition, type WeatherLayout, type WeatherSnapshot, type WeatherView } from '@moirai/shared';
import { ETV_HLS_SEGMENT_MS, toEtvPlayout, validateEtvDocument } from '@moirai/ersatztv-contract';
import { createWeatherSampleRenderer, openGraphicsWeather } from '@server/graphics/weather.js';
import { loadWeatherArt, rasterWeather, WeatherAnimationCache, weatherArtworkFrames, weatherLoopFrameMs, weatherLoopFrames, WeatherRasterCache, weatherRasterBytes } from '@server/graphics/weather-art.js';
import * as pacing from '@server/graphics/canvas-pacing.js';
import * as weatherArt from '@server/graphics/weather-art.js';
import { runGraphicsProcess } from '@server/graphics/assets.js';
import { retryWeather, WeatherDemandCoordinator, weatherAppearance, WEATHER_ATTEMPT_MS, WEATHER_LEAD_MS, WEATHER_PREFETCH_MS, WEATHER_READY_LEAD_MS, type WeatherLayer } from '@server/weather/demand.js';
import { normalizeWeatherKit, WeatherKit, WeatherProviderError } from '@server/weather/weatherkit.js';
import { solarDay } from '@server/weather/solar.js';

const start = Date.parse('2026-03-08T09:30:00Z');
const attribution = 'https://weatherkit.apple.com/legal-attribution.html';
const developerAttribution = 'https://developer.apple.com/weatherkit/data-source-attribution/';
const layer = graphicsDocumentSchema.parse({ version: 1, layers: [{
	kind: 'weather', id: 'e169efbf-ddb5-4132-b324-1f34918ee8b4', anchor: 'center',
	width: 80, height: 80, horizontalMargin: 0, verticalMargin: 0, opacity: 100, withinSource: false,
	timing: { mode: 'periodic', clock: 'content', phase: 0, fade: 250, hold: 500, frequency: 1500 },
	weather: { source: '6000762e-c116-4520-93e8-f3df14734a25', location: { latitude: 37.323, longitude: -122.032 }, units: 'imperial',
		presentation: { mode: 'current' }, fields: ['conditions', 'temperature', 'wind', 'sunrise', 'sunset'], unavailable: 'hide' },
}] }).layers[0] as WeatherLayer;
const config = { enabled: true, teamId: 'ABCDE12345', serviceId: 'org.moirai.weather', keyId: 'FGHIJ67890', refreshMinutes: 2, privateKey: 'fixture' };

function observations(at: number, temperature = 12): WeatherSnapshot {
	return { zone: 'America/Los_Angeles', fetchedAt: at,
		current: { asOf: at, expires: at + 600_000, attribution,
			value: { condition: 'rain', conditionLabel: 'Rain', daylight: false, temperature, wind: 0 } } };
}

describe('weather products and scheduled demand', () => {
	it('maps every documented Apple WeatherCondition to artwork while preserving its label', () => {
		// https://developer.apple.com/documentation/weatherkit/weathercondition
		const families = {
			clear: ['Clear', 'MostlyClear'],
			'partly-cloudy': ['PartlyCloudy', 'MostlyCloudy', 'Breezy'],
			overcast: ['Cloudy'],
			rain: ['Drizzle', 'HeavyRain', 'Rain', 'SunShowers', 'TropicalStorm'],
			snow: ['Flurries', 'Snow', 'SunFlurries', 'Blizzard', 'BlowingSnow', 'HeavySnow'],
			mixed: ['Sleet', 'WintryMix', 'FreezingDrizzle', 'FreezingRain'],
			thunderstorms: ['IsolatedThunderstorms', 'ScatteredThunderstorms', 'StrongStorms', 'Thunderstorms'],
			fog: ['Foggy', 'Haze'],
			smoky: ['Smoky', 'Smoke'],
			'blowing-dust': ['BlowingDust'],
			windy: ['Windy'],
			hurricane: ['Hurricane'],
			hail: ['Hail'],
			'extreme-cold': ['Frigid'],
			'extreme-heat': ['Hot'],
		};
		const metadata = { attributionURL: attribution, readTime: new Date(start).toISOString(), expireTime: new Date(start + 600_000).toISOString() };
		for (const [condition, codes] of Object.entries(families)) {
			for (const conditionCode of codes) {
				for (const daylight of [true, false]) {
					const snapshot = normalizeWeatherKit({ currentWeather: { metadata, conditionCode, daylight } }, 'UTC', start);
					expect(snapshot.current?.value, conditionCode).toMatchObject({ condition, daylight });
					expect(snapshot.current?.value.conditionLabel?.replaceAll(' ', ''), conditionCode).toBe(conditionCode);
				}
			}
		}
	});

	it.each([attribution, developerAttribution, 'https://support.apple.com/guide/weather'])('normalizes WeatherKit products with attribution at %s', attributionURL => {
		const metadata = { attributionURL, readTime: new Date(start).toISOString(), expireTime: new Date(start + 600_000).toISOString() };
		const zone = 'America/Los_Angeles';
		const snapshot = normalizeWeatherKit({
			currentWeather: { metadata, conditionCode: 'Rain', temperature: 0, daylight: false, windSpeed: 0, precipitationIntensity: 0,
				temperatureApparent: -4, humidity: 0.92, pressure: 1012.2, visibility: 9700 },
			forecastDaily: { metadata, days: [{ forecastStart: '2026-03-08T08:00:00Z', conditionCode: 'Cloudy', temperatureMax: 14, temperatureMin: 3,
				sunrise: '2026-03-08T14:30:00Z', sunset: '2026-03-09T02:00:00Z', daylight: true }] },
			forecastHourly: { metadata, hours: [{ forecastStart: '2026-03-08T10:00:00Z', windSpeed: 10, windGust: 23 }] },
		}, zone, start);
		const current = weatherView(layer.weather, snapshot, start)!;
		expect(current.attribution).toBe(attributionURL);
		expect(current.tiles[0]?.readings).toMatchObject({ daylight: false, temperature: 0, rate: 0, wind: 0, precipitationType: 'Rain' });
		expect(formatWeatherReading('temperature', current.tiles[0]!.readings, 'imperial', zone)).toBe('32°F');
		expect(formatWeatherReading('sunrise', current.tiles[0]!.readings, 'imperial', zone)).toContain('7:30 AM');
		expect(formatWeatherReading('wind', current.tiles[0]!.readings, 'metric', zone)).toBe('0 km/h');
		expect(formatWeatherReading('feelsLike', current.tiles[0]!.readings, 'metric', zone)).toBe('-4°C');
		expect(formatWeatherReading('humidity', current.tiles[0]!.readings, 'imperial', zone)).toBe('92%');
		expect(formatWeatherReading('pressure', current.tiles[0]!.readings, 'imperial', zone)).toBe('29.89 inHg');
		expect(formatWeatherReading('visibility', current.tiles[0]!.readings, 'imperial', zone)).toBe('6 mi');
		expect(snapshot.daily?.value[0]).toMatchObject({ date: '2026-03-08', wind: 10, gust: 23 });
		expect(weatherDate(Date.parse('2026-03-09T05:00:00Z'), zone)).toBe('2026-03-08');
		expect(weatherDate(Date.parse('2026-03-09T07:00:00Z'), zone)).toBe('2026-03-09');
	});

	it('keeps WeatherKit snowfall depth separate from liquid precipitation', () => {
		const metadata = { attributionURL: attribution, readTime: new Date(start).toISOString(), expireTime: new Date(start + 600_000).toISOString() };
		const forecastStart = new Date(start).toISOString();
		const snapshot = normalizeWeatherKit({ currentWeather: { metadata, conditionCode: 'Snow', precipitationIntensity: 0.5 },
			forecastDaily: { metadata, days: [
				{ forecastStart, conditionCode: 'Snow', precipitationType: 'snow', precipitationAmount: 4, snowfallAmount: 50 },
				{ forecastStart, conditionCode: 'WintryMix', precipitationType: 'mixed', precipitationAmount: 5.08, snowfallAmount: 76.2 },
			] } }, 'UTC', start);
		expect(snapshot.current?.value).toMatchObject({ rate: 0.5 });
		expect(snapshot.current?.value.snowRate).toBeUndefined();
		expect(formatWeatherReading('precipitation', snapshot.daily!.value[0]!, 'metric', 'UTC')).toBe('5 cm snow');
		expect(formatWeatherReading('precipitation', snapshot.daily!.value[1]!, 'imperial', 'UTC')).toBe('0.2" rain · 3" snow');
	});

	it.each(['https://developer.apple.com.example.org/attribution', 'https://notapple.com/attribution',
		'http://developer.apple.com/attribution', 'https://user@developer.apple.com/attribution',
	])('ignores a product with untrusted attribution at %s', attributionURL => {
		const snapshot = normalizeWeatherKit({
			currentWeather: { temperature: 10, metadata: { attributionURL,
				readTime: new Date(start).toISOString(), expireTime: new Date(start + 60_000).toISOString() } },
		}, 'UTC', start);
		expect(snapshot.current).toBeUndefined();
	});

	it('retries a transient failure twice, respects Retry-After and stops before a missed deadline', async () => {
		const controller = new AbortController();
		let now = start;
		const pause = vi.fn(async (milliseconds: number) => {
			now += milliseconds;
		});
		const request = vi.fn()
			.mockRejectedValueOnce(new WeatherProviderError(429, 5000))
			.mockRejectedValueOnce(new WeatherProviderError(503))
			.mockResolvedValueOnce('ready');
		await expect(retryWeather(request, start + WEATHER_LEAD_MS - WEATHER_READY_LEAD_MS, controller.signal, () => now, pause)).resolves.toBe('ready');
		expect(request).toHaveBeenCalledTimes(3);
		expect(pause.mock.calls.map(([ms]) => ms)).toEqual([5000, 7000]);

		const exhausted = vi.fn().mockRejectedValue(new WeatherProviderError(503));
		await expect(retryWeather(exhausted, now + 10_000, controller.signal, () => now, pause)).rejects.toThrow();
		expect(exhausted).toHaveBeenCalledTimes(1);
		const unauthorized = vi.fn().mockRejectedValue(new WeatherProviderError(401));
		await expect(retryWeather(unauthorized, now + 70_000, controller.signal, () => now, pause)).rejects.toThrow(/credentials/);
		expect(unauthorized).toHaveBeenCalledTimes(1);
	});

	it('warms idle committed channels once per location and keeps last-known readings past provider expiry', async () => {
		let now = start;
		const provider = new WeatherKit();
		const fetch = vi.spyOn(provider, 'fetch').mockImplementation(async () => observations(now));
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: config.refreshMinutes, fetch: (location, signal) => provider.fetch(config, location, signal) }), available: () => true }, () => now);
		try {
			const scheduled = start + WEATHER_PREFETCH_MS + 1;
			const demand = { start: scheduled, finish: scheduled + 720_000, layer: { ...layer, timing: { mode: 'always' } as const } };
			coordinator.replace('unwatched', [demand]);
			expect(fetch).not.toHaveBeenCalled();
			now = scheduled - WEATHER_PREFETCH_MS;
			const fetchedAt = now;
			coordinator.tick();
			coordinator.replace('another-channel', [demand]);
			await vi.waitFor(() => expect(coordinator.read(layer.weather, now)).toBeDefined());
			expect(fetch).toHaveBeenCalledTimes(1);
			now += config.refreshMinutes * 60_000;
			expect(coordinator.read(layer.weather, now)).toBeUndefined();
			const lastKnown = { ...layer.weather, unavailable: 'last-known' as const };
			expect(coordinator.read(lastKnown, now)?.stale).toBe(true);
			now = fetchedAt + 600_001;
			expect(coordinator.read(layer.weather, now)).toBeUndefined();
			expect(coordinator.read(lastKnown, now)?.stale).toBe(true);
			now = fetchedAt + WEATHER_LAST_KNOWN_MS;
			coordinator.tick();
			expect(coordinator.read(lastKnown, now)).toBeUndefined();
		}
		finally {
			coordinator.close();
		}
	});

	it('parks weather without demand and wakes when a delayed appearance enters the hour-ahead window', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(start);
		const fetch = vi.fn(async () => observations(Date.now()));
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: config.refreshMinutes, fetch }), available: () => true });
		try {
			coordinator.start();
			expect(vi.getTimerCount()).toBe(0);
			const tick = vi.spyOn(coordinator, 'tick');
			const phase = 120_000;
			const begins = start + WEATHER_PREFETCH_MS;
			const timing = { mode: 'once', phase, hold: 60_000, fade: 0 } as const;
			coordinator.replace('idle', [{ start: begins, finish: begins + phase + timing.hold, layer: { ...layer, timing } }]);
			tick.mockClear();
			await vi.advanceTimersByTimeAsync(phase - 1);
			expect(tick).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(fetch).toHaveBeenCalledTimes(1);
			coordinator.replace('idle', []);
			await vi.advanceTimersByTimeAsync(1);
			expect(vi.getTimerCount()).toBe(0);
		}
		finally {
			coordinator.close();
			vi.useRealTimers();
		}
	});

	it('refreshes on-air weather at its freshness deadline and parks after airtime', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(start);
		const fetch = vi.fn(async () => observations(Date.now()));
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: config.refreshMinutes, fetch }), available: () => true });
		try {
			coordinator.start();
			const readyMargin = WEATHER_READY_LEAD_MS + 3 * WEATHER_ATTEMPT_MS + 3_000 + 7_000 + 1_000;
			const due = config.refreshMinutes * 60_000 - readyMargin;
			const finish = start + config.refreshMinutes * 60_000 + 1;
			coordinator.replace('on-air', [{ start, finish, layer: { ...layer, timing: { mode: 'always' } } }]);
			expect(fetch).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(due - 1);
			expect(fetch).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(fetch).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(finish - Date.now());
			expect(vi.getTimerCount()).toBe(0);
		}
		finally {
			coordinator.close();
			vi.useRealTimers();
		}
	});

	it('wakes on the provider cooldown and only prepares a poster once readings arrive', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(start);
		const retryAfter = 100_000;
		const fetch = vi.fn(async () => observations(Date.now())).mockRejectedValueOnce(new WeatherProviderError(401, retryAfter));
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: config.refreshMinutes, fetch }), available: () => true });
		const render = vi.fn(async () => {});
		coordinator.preparePosters = targets => targets.length && coordinator.read(layer.weather, targets[0]!.at) && !render.mock.calls.length
			? render() : undefined;
		try {
			coordinator.start();
			coordinator.replace('on-air', [{ start, finish: start + 2 * retryAfter, size: { width: 160, height: 90 },
				layer: { ...layer, timing: { mode: 'always' } } }]);
			await vi.advanceTimersByTimeAsync(retryAfter - 1);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(render).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(fetch).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(2);
			expect(render).toHaveBeenCalledOnce();
			coordinator.replace('on-air', []);
			expect(vi.getTimerCount()).toBe(0);
		}
		finally {
			coordinator.close();
			vi.useRealTimers();
		}
	});

	it('coalesces closely spaced weather appearance deadlines', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(start);
		const coordinator = new WeatherDemandCoordinator({ active: () => undefined, available: () => true });
		try {
			coordinator.start();
			const tick = vi.spyOn(coordinator, 'tick');
			const timing = { mode: 'periodic', clock: 'content', phase: 0, hold: 5, fade: 5, frequency: 20 } as const;
			coordinator.replace('on-air', [{ start, finish: start + 10_000, layer: { ...layer, timing } }]);
			tick.mockClear();
			await vi.advanceTimersByTimeAsync(999);
			expect(tick).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(tick).toHaveBeenCalledOnce();
		}
		finally {
			coordinator.close();
			vi.useRealTimers();
		}
	});

	it('reserves provider slots for imminent work and promotes a matching hour-ahead flight', () => {
		const cancelled = new Map<number, AbortSignal>();
		const fetch = vi.fn((location: { latitude: number }, signal: AbortSignal) => {
			cancelled.set(location.latitude, signal);
			return new Promise<WeatherSnapshot>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		});
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: 60, fetch }), available: () => true }, () => start);
		const committed = (latitude: number, at: number) => ({
			start: at, finish: at + 1_000,
			layer: { ...layer, timing: { mode: 'always' } as const, weather: { ...layer.weather, location: { latitude, longitude: 1 } } },
		});
		try {
			const far = [1, 2, 3].map(latitude => committed(latitude, start + WEATHER_PREFETCH_MS / 2));
			coordinator.replace('future', far);
			expect(fetch.mock.calls.map(([location]) => location.latitude)).toEqual([1, 2]);

			coordinator.replace('live', [committed(4, start), committed(1, start)]);
			expect(fetch.mock.calls.map(([location]) => location.latitude)).toEqual([1, 2, 4, 3]);
			expect(cancelled.get(1)?.aborted).toBe(false);
			coordinator.replace('future', []);
			expect(cancelled.get(1)?.aborted).toBe(false);
			expect(cancelled.get(2)?.aborted).toBe(true);
			expect(cancelled.get(3)?.aborted).toBe(true);
		}
		finally {
			coordinator.close();
		}
	});

	it('spaces hour-ahead fetches while allowing provider expiry to refresh closer to airtime', async () => {
		let now = start;
		const fetch = vi.fn(async () => {
			const snapshot = observations(now);
			snapshot.current!.expires = now + 5 * 60_000;
			return snapshot;
		});
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: 60, fetch }), available: () => true }, () => now);
		const at = start + WEATHER_PREFETCH_MS - 5 * 60_000;
		try {
			coordinator.replace('idle', [{ start: at, finish: at + 60_000, layer: { ...layer, timing: { mode: 'always' } } }]);
			await vi.waitFor(() => expect(coordinator.read(layer.weather, now)).toBeDefined());
			now = start + WEATHER_PREFETCH_MS / 2;
			coordinator.tick();
			expect(coordinator.read(layer.weather, now)).toBeUndefined();
			expect(fetch).toHaveBeenCalledOnce();
			now = at - WEATHER_LEAD_MS;
			coordinator.tick();
			await vi.waitFor(() => expect(coordinator.read(layer.weather, at)).toBeDefined());
			expect(fetch).toHaveBeenCalledTimes(2);
		}
		finally {
			coordinator.close();
		}
	});

	it('honors speculative provider backoff at airtime and clears it when the source changes', async () => {
		let now = start;
		const fetch = vi.fn().mockRejectedValueOnce(new WeatherProviderError(429, 2 * WEATHER_PREFETCH_MS)).mockImplementation(async () => observations(now));
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: 60, fetch }), available: () => true }, () => now);
		const at = start + WEATHER_PREFETCH_MS / 2;
		try {
			coordinator.replace('idle', [{ start: at, finish: at + WEATHER_LEAD_MS, layer: { ...layer, timing: { mode: 'always' } } }]);
			await new Promise(setImmediate);
			now = at;
			coordinator.tick();
			expect(fetch).toHaveBeenCalledOnce();
			coordinator.invalidate(layer.weather.source);
			await vi.waitFor(() => expect(coordinator.read(layer.weather, now)).toBeDefined());
			expect(fetch).toHaveBeenCalledTimes(2);
		}
		finally {
			coordinator.close();
		}
	});

	it.each([15, 60])('labels a last-known WeatherKit reading at its configured %i-minute refresh interval', async refreshMinutes => {
		const asOf = Date.parse('2026-11-23T22:28:00-07:00');
		const cameraTime = Date.parse('2026-11-23T21:35:44-08:00');
		const labelAt = asOf + refreshMinutes * 60_000;
		let now = asOf;
		const snapshot = normalizeWeatherKit({ currentWeather: { conditionCode: 'MostlyCloudy', temperature: -4.4,
			metadata: { attributionURL: attribution, readTime: new Date(asOf).toISOString(), expireTime: new Date(asOf + 5 * 60_000).toISOString() },
		} }, 'America/Denver', now);
		const weather: WeatherLayer['weather'] = { ...layer.weather, fields: ['temperature'], unavailable: 'last-known' };
		const demand = { start: now, finish: labelAt + 60_000, layer: { ...layer, weather, timing: { mode: 'always' as const } } };
		const fetch = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValue(new WeatherProviderError(503));
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes, fetch }), available: () => true }, () => now);
		try {
			coordinator.replace('live', [demand]);
			await vi.waitFor(() => expect(coordinator.read(weather, now)?.stale).toBe(false));
			now = cameraTime;
			coordinator.tick();
			await vi.waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(1));

			const cached = coordinator.read(weather, now)!;
			expect(cached.stale).toBe(true);
			const viewAt = (instant: number) => weatherView(weather, cached.snapshot, instant, cached.stale, 'America/Los_Angeles', cached.refreshMinutes);
			expect(viewAt(cameraTime)).toMatchObject({ tiles: [{ readings: { temperature: -4.4 } }] });
			expect(viewAt(cameraTime)?.asOf).toBeUndefined();
			expect(viewAt(labelAt - 1)?.asOf).toBeUndefined();
			expect(viewAt(labelAt)?.asOf).toBe('As of 10:28 PM MST');
		}
		finally {
			coordinator.close();
		}
	});

	it('uses the offset at observation time when the weather location enters daylight saving time', () => {
		const asOf = Date.parse('2026-03-08T01:55:00-07:00');
		const at = Date.parse('2026-03-08T03:05:00-06:00');
		const snapshot = { ...observations(asOf), zone: 'America/Denver' };
		const weather = { ...layer.weather, unavailable: 'last-known' as const };
		expect(weatherView(weather, snapshot, at, true, 'America/Denver', config.refreshMinutes)?.asOf).toBe('As of 1:55 AM MST');
	});

	it('uses the forecast observation time for the last-known cutoff and labels it across midnight', async () => {
		const midnight = Date.parse('2026-02-01T08:00:00Z');
		const asOf = midnight - 30 * 60_000;
		let now = midnight - 5 * 60_000;
		const snapshot = observations(now);
		snapshot.daily = { ...snapshot.current!, asOf, expires: midnight, value: [{ ...snapshot.current!.value, date: '2026-02-01', high: 11 }] };
		const forecast = { ...layer.weather, unavailable: 'last-known' as const, presentation: { mode: 'forecast', start: 0, end: 0 } as const };
		const demand = { start: now, finish: midnight + 3_600_000, layer: { ...layer, weather: forecast, timing: { mode: 'always' as const } } };
		const fetch = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValue(new WeatherProviderError(401));
		const log = vi.fn();
		const refreshMinutes = 60;
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes, fetch }), available: () => true }, () => now, log);
		try {
			coordinator.warm(demand, now);
			await vi.waitFor(() => expect(coordinator.read(forecast, now)?.stale).toBe(false));
			now = midnight;
			coordinator.warm(demand, now);
			await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
			const entry = coordinator.read(forecast, now)!;
			expect(entry.stale).toBe(true);
			const viewAt = (instant: number) => weatherView(forecast, entry.snapshot, instant, entry.stale, undefined, entry.refreshMinutes);
			const labelAt = asOf + refreshMinutes * 60_000;
			expect(viewAt(labelAt - 1)).toMatchObject({ tiles: [{ readings: { high: 11 } }] });
			expect(viewAt(labelAt - 1)?.asOf).toBeUndefined();
			expect(viewAt(labelAt)).toMatchObject({
				asOf: 'As of 2026-01-31 11:30 PM PST', tiles: [{ readings: { high: 11 } }],
			});
			now = asOf + WEATHER_LAST_KNOWN_MS;
			coordinator.tick();
			expect(coordinator.read(forecast, now)).toBeUndefined();
			coordinator.reportUnavailable(forecast, now);
			expect(log).toHaveBeenCalledWith(expect.objectContaining({ reason: 'retention-elapsed', lastKnownUntil: now }));
		}
		finally {
			coordinator.close();
		}
	});

	it('keeps current conditions past three hours when the provider supplies a later expiry', async () => {
		let now = start;
		const cutoff = start + 2 * WEATHER_READY_LEAD_MS;
		const providerExpiry = start + 2 * WEATHER_LAST_KNOWN_MS;
		const refreshMinutes = 60;
		const first = observations(start);
		Object.assign(first.current!, { asOf: cutoff - WEATHER_LAST_KNOWN_MS, expires: providerExpiry });
		const lastKnown = { ...layer.weather, unavailable: 'last-known' as const };
		const fetch = vi.fn().mockResolvedValueOnce(first).mockRejectedValue(new WeatherProviderError(401));
		const log = vi.fn();
		const demand = { start, finish: providerExpiry, layer: { ...layer, timing: { mode: 'always' } as const } };
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes, fetch }), available: () => true }, () => now, log);
		try {
			coordinator.warm(demand, now);
			await vi.waitFor(() => expect(coordinator.read(layer.weather, now)).toBeDefined());
			now = cutoff - WEATHER_READY_LEAD_MS;
			coordinator.warm(demand, cutoff);
			const refreshAt = start + refreshMinutes * 60_000;
			expect(coordinator.read(layer.weather, cutoff)).toMatchObject({ stale: false, recheckAt: refreshAt });
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(coordinator.read(layer.weather, refreshAt)).toBeUndefined();
			expect(coordinator.read(lastKnown, refreshAt)?.stale).toBe(true);

			now = providerExpiry - 1;
			coordinator.tick();
			const fallback = coordinator.read(lastKnown, now)!;
			expect(fallback.stale).toBe(true);
			expect(weatherView(lastKnown, fallback.snapshot, now, fallback.stale, undefined, fallback.refreshMinutes)).toMatchObject({
				asOf: expect.stringContaining('As of '), tiles: [{ readings: { temperature: first.current!.value.temperature } }],
			});
			now = providerExpiry;
			expect(coordinator.read(lastKnown, now)).toBeUndefined();
			coordinator.tick();
			coordinator.reportUnavailable(lastKnown, now);
			expect(log).toHaveBeenCalledWith(expect.objectContaining({ reason: 'retention-elapsed', lastKnownUntil: providerExpiry }));
		}
		finally {
			coordinator.close();
		}
	});

	it('accepts an older current observation that is still within provider validity', async () => {
		const snapshot = observations(start);
		snapshot.current!.asOf = start - WEATHER_LAST_KNOWN_MS - 1;
		snapshot.daily = { ...snapshot.current!, value: [{ ...snapshot.current!.value, date: weatherDate(start, snapshot.zone), high: 19 }] };
		const weather = { ...layer.weather, unavailable: 'last-known' as const };
		const forecast = { ...weather, presentation: { mode: 'forecast', start: 0, end: 0 } as const };
		const demand = { start, finish: start + WEATHER_LEAD_MS, layer: { ...layer, weather, timing: { mode: 'always' } as const } };
		const fetch = vi.fn().mockResolvedValue(snapshot);
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: 60, fetch }), available: () => true }, () => start);
		try {
			coordinator.warm(demand, start);
			await vi.waitFor(() => expect(coordinator.read(forecast, start)?.snapshot.daily?.value[0]?.high).toBe(19));
			expect(coordinator.read(weather, start)).toMatchObject({ stale: false, recheckAt: snapshot.current!.expires });
		}
		finally {
			coordinator.close();
		}
	});

	it('keeps current conditions from a partial response while retrying its missing forecast', async () => {
		const provider = new WeatherKit();
		const first = observations(start);
		const { zone, fetchedAt, current } = first;
		const fetch = vi.spyOn(provider, 'fetch').mockResolvedValueOnce(first).mockResolvedValueOnce({
			zone, fetchedAt, daily: { ...current!, value: [{ ...current!.value, date: weatherDate(start, zone), high: 19 }] },
		});
		const forecastLayer: WeatherLayer = { ...layer, timing: { mode: 'always' },
			weather: { ...layer.weather, fields: ['temperature'], presentation: { mode: 'forecast', start: 0, end: 0 } } };
		const airtime = start + WEATHER_LEAD_MS - 1;
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: 10, fetch: (location, signal) => provider.fetch(config, location, signal) }), available: () => true }, () => start);
		try {
			coordinator.replace('forecast', [{ start: airtime, finish: airtime + 6_000, layer: forecastLayer }]);
			await vi.waitFor(() => expect(coordinator.read(layer.weather, airtime)?.snapshot.current).toBeDefined());
			expect(coordinator.read(forecastLayer.weather, airtime)).toBeUndefined();
			await vi.waitFor(() => expect(coordinator.read(forecastLayer.weather, airtime)?.snapshot.daily?.value[0]?.high).toBe(19), { timeout: 5_000 });
			expect(coordinator.read(layer.weather, airtime)?.snapshot.current?.value.temperature).toBe(current?.value.temperature);
			expect(fetch).toHaveBeenCalledTimes(2);
		}
		finally {
			coordinator.close();
		}
	});

	it.each(['scheduled refresh', 'cold tune'] as const)('%s covers upcoming frames before current readings expire', async mode => {
		let now = start;
		const provider = new WeatherKit();
		const fetch = vi.spyOn(provider, 'fetch').mockImplementation(async () => observations(now));
		const demand: Parameters<WeatherDemandCoordinator['warm']>[0] = {
			start, finish: start + 600_000, layer: { ...layer, weather: { ...layer.weather, fields: ['temperature'] }, timing: { mode: 'always' } },
		};
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: config.refreshMinutes, fetch: (location, signal) => provider.fetch(config, location, signal) }), available: () => true }, () => now);
		try {
			coordinator.replace('continuous', [demand]);
			await vi.waitFor(() => expect(coordinator.read(demand.layer.weather, now)).toBeDefined());
			const expiry = start + config.refreshMinutes * 60_000;
			const frame = expiry + 1;
			expect(coordinator.read(demand.layer.weather, frame)).toBeUndefined();

			if (mode === 'scheduled refresh') {
				now = expiry - WEATHER_READY_LEAD_MS - 2 * WEATHER_ATTEMPT_MS;
				coordinator.tick();
			}
			else {
				now = expiry - WEATHER_READY_LEAD_MS / 2;
				coordinator.warm(demand, frame);
			}
			await vi.waitFor(() => expect(coordinator.read(demand.layer.weather, frame)).toBeDefined());
			expect(fetch).toHaveBeenCalledTimes(2);
		}
		finally {
			coordinator.close();
		}
	});

	it.each(['shorter response', 'failed refresh'] as const)('reuses a retune cache during a %s and diagnoses provider expiry', async variant => {
		let now = start;
		const first = observations(start);
		first.current!.expires = start + 150_000;
		const fetch = vi.fn().mockResolvedValueOnce(first);
		if (variant === 'shorter response') {
			const next = observations(start + 75_000, 19);
			next.current = { ...next.current!, asOf: first.current!.asOf, expires: start + 100_000 };
			next.daily = { ...first.current!, receivedAt: start + 75_000, value: [{ ...first.current!.value, date: '2026-03-08' }] };
			fetch.mockResolvedValueOnce(next);
		}
		else {
			fetch.mockRejectedValueOnce(new WeatherProviderError(403));
		}
		const log = vi.fn();
		const demand = { start, finish: start + 600_000, layer: { ...layer, timing: { mode: 'always' } as const } };
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: 10, fetch }), available: () => true }, () => now, log);
		try {
			coordinator.warm(demand, now);
			await vi.waitFor(() => expect(coordinator.read(layer.weather, now)).toBeDefined());

			now += 60_000;
			const frame = now + 44_000;
			coordinator.warm(demand, frame);
			expect(coordinator.read(layer.weather, frame)?.snapshot.current?.value.temperature).toBe(12);
			expect(fetch).toHaveBeenCalledOnce();

			now += 15_000;
			coordinator.warm(demand, start + 151_000);
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(coordinator.read(layer.weather, now + 44_000)?.snapshot.current?.value.temperature).toBe(12);
			if (variant === 'shorter response') {
				const forecast = { ...layer.weather, presentation: { mode: 'forecast', start: 7, end: 7 } as const };
				const entry = coordinator.read(forecast, now)!;
				expect(entry.snapshot.daily?.value).toHaveLength(1);
				expect(weatherView(forecast, entry.snapshot, now)).toBeNull();
				coordinator.reportUnavailable(forecast, now);
				expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ product: 'daily', reason: 'missing-forecast-dates' }));
			}

			now = start + 151_000;
			coordinator.tick();
			expect(coordinator.read(layer.weather, now)).toBeUndefined();
			log.mockClear();
			coordinator.reportUnavailable(layer.weather, now);
			coordinator.reportUnavailable(layer.weather, now + 125);
			expect(log).toHaveBeenCalledOnce();
			expect(log).toHaveBeenCalledWith(expect.objectContaining({ product: 'current', reason: 'provider-expired',
				frameAt: now, cachedExpiresAt: start + 150_000, providerStatus: variant === 'failed refresh' ? 403 : undefined }));
		}
		finally {
			coordinator.close();
		}
	});

	it('refreshes healthy short-lived data before work-ahead reaches its expiry and backs off when coverage stops extending', async () => {
		let now = start;
		const ttl = 60_000;
		const observation = (at: number): WeatherSnapshot => {
			const snapshot = observations(at);
			snapshot.current!.expires = at + ttl;
			return snapshot;
		};
		const updated = observation(start + 20_000);
		const fetch = vi.fn().mockResolvedValueOnce(observation(start)).mockResolvedValue(updated);
		const demand = { start, finish: start + 600_000,
			layer: { ...layer, weather: { ...layer.weather, fields: ['temperature'] } as WeatherLayer['weather'], timing: { mode: 'always' } as const } };
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: config.refreshMinutes, fetch }), available: () => true }, () => now);
		try {
			coordinator.replace('continuous', [demand]);
			await vi.waitFor(() => expect(coordinator.read(demand.layer.weather, now)).toBeDefined());
			now += WEATHER_ATTEMPT_MS - 1;
			coordinator.tick();
			expect(fetch).toHaveBeenCalledOnce();

			now = updated.fetchedAt;
			const frame = start + ttl + 4_000;
			expect(coordinator.read(demand.layer.weather, frame)).toBeUndefined();
			coordinator.tick();
			await vi.waitFor(() => expect(coordinator.read(demand.layer.weather, frame)).toBeDefined());
			expect(fetch).toHaveBeenCalledTimes(2);

			now += WEATHER_ATTEMPT_MS;
			coordinator.tick();
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(fetch).toHaveBeenCalledTimes(3);
			now += WEATHER_ATTEMPT_MS;
			coordinator.tick();
			expect(fetch).toHaveBeenCalledTimes(3);
		}
		finally {
			coordinator.close();
		}
	});

	it.each([false, true])('refreshes current conditions independently of an unchanged forecast while respecting Retry-After (%s)', async retryAfter => {
		let now = start;
		const ttl = WEATHER_READY_LEAD_MS + 10_000;
		const initial = observations(start);
		const daily = { ...initial.current!, expires: start + ttl,
			value: [{ ...initial.current!.value, date: weatherDate(start, initial.zone), high: 19 }] };
		const fetch = vi.fn(async (): Promise<WeatherSnapshot> => {
			const snapshot = observations(now);
			snapshot.current!.expires = now + ttl;
			return { ...snapshot, daily, ...(retryAfter && now > start && { retryAfterMs: ttl }) };
		});
		const current: WeatherLayer = { ...layer, timing: { mode: 'always' }, weather: { ...layer.weather, fields: ['temperature'] } };
		const forecast: WeatherLayer = { ...current, weather: { ...current.weather, presentation: { mode: 'forecast', start: 0, end: 0 } } };
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: config.refreshMinutes, fetch }), available: () => true }, () => now);
		try {
			coordinator.replace('forecast', [{ start, finish: start + 600_000, layer: forecast }]);
			coordinator.replace('current', [{ start, finish: start + 600_000, layer: current }]);
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(fetch).toHaveBeenCalledOnce();

			now += WEATHER_ATTEMPT_MS;
			coordinator.tick();
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(fetch).toHaveBeenCalledTimes(2);

			now += 2 * WEATHER_ATTEMPT_MS;
			const frame = now + WEATHER_READY_LEAD_MS;
			expect(coordinator.read(current.weather, frame)).toBeUndefined();
			coordinator.tick();
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(fetch).toHaveBeenCalledTimes(retryAfter ? 2 : 3);
			expect(Boolean(coordinator.read(current.weather, frame))).toBe(!retryAfter);
		}
		finally {
			coordinator.close();
		}
	});

	it('aborts the only outstanding location when its committed appearance is removed', async () => {
		const provider = new WeatherKit();
		let requestSignal: AbortSignal | undefined;
		vi.spyOn(provider, 'fetch').mockImplementation(async (_config, _location, signal) => {
			requestSignal = signal;
			return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
		});
		const coordinator = new WeatherDemandCoordinator({ active: () => ({ refreshMinutes: config.refreshMinutes, fetch: (location, signal) => provider.fetch(config, location, signal) }), available: () => true }, () => start);
		try {
			coordinator.replace('removed', [{ start: start + 90_000, finish: start + 96_000, layer }]);
			expect(requestSignal?.aborted).toBe(false);
			coordinator.replace('removed', []);
			expect(requestSignal?.aborted).toBe(true);
		}
		finally {
			coordinator.close();
		}
	});

	it('tracks content-offset, wall-clock and cutoff appearances from committed item times', () => {
		const demand = { start, finish: start + 5_000, layer };
		expect(weatherAppearance(demand, start + 1_200)).toMatchObject({ start: start + 1_500 });
		const wall = { ...layer, timing: { ...layer.timing, mode: 'periodic', phase: 500, fade: 250, hold: 500,
			frequency: 1500, clock: 'wall', cutoff: 1000 } as const };
		expect(weatherAppearance({ ...demand, layer: wall }, start + 530)).toMatchObject({ start: start + 500 });
		expect(weatherAppearance({ ...demand, layer: wall }, start + 1550)).toBeUndefined();
	});
});

it.each([
	{ zone: 'America/Phoenix', server: 'America/Los_Angeles', instant: '2026-07-01T13:00:00Z', label: 'MST', time: '6:00 AM' },
	{ zone: 'America/Los_Angeles', server: 'America/Phoenix', instant: '2026-07-01T13:00:00Z', label: 'PDT', time: '6:00 AM' },
	{ zone: 'America/Los_Angeles', server: 'America/Phoenix', instant: '2026-01-01T14:00:00Z', label: 'PST', time: '6:00 AM' },
	{ zone: 'America/Los_Angeles', server: 'America/Los_Angeles', instant: '2026-07-01T13:00:00Z', label: '', time: '6:00 AM' },
	{ zone: 'America/Los_Angeles', server: 'US/Pacific', instant: '2026-07-01T13:00:00Z', label: '', time: '6:00 AM' },
	{ zone: 'Europe/Paris', server: 'UTC', instant: '2026-07-01T04:00:00Z', label: 'GMT+2', time: '6:00 AM' },
])('renders solar times in $zone with server zone $server at $instant', ({ zone, server, instant, label, time }) => {
	const sunrise = Date.parse(instant);
	const sunset = sunrise + 12 * 3_600_000;
	const snapshot = observations(sunrise);
	snapshot.zone = zone;
	Object.assign(snapshot.current!.value, { sunrise, sunset });
	snapshot.daily = { ...snapshot.current!, value: [{ ...snapshot.current!.value, date: weatherDate(sunrise, zone) }] };
	const expectedSunrise = [time, label].filter(Boolean).join(' ');
	const expectedSunset = [time.replace('AM', 'PM'), label].filter(Boolean).join(' ');
	for (const layout of weatherLayouts) {
		for (const presentation of [{ mode: 'current' }, { mode: 'forecast', start: 0, end: 0 }] as const) {
			const weather: WeatherLayer['weather'] = { ...layer.weather, layout, presentation, fields: ['sunrise', 'sunset'] };
			const view = weatherView(weather, snapshot, sunrise, false, server)!;
			const svg = weatherGraphicSvg(weather, view, 1280, 720, () => undefined);
			const rendered = svg.replace(/<[^>]*>/gu, '');
			expect(rendered).toContain(expectedSunrise);
			expect(rendered).toContain(expectedSunset);
		}
	}
});

it('signs WeatherKit requests for the canonical location and bundles official attribution', async () => {
	const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
	const calls: URL[] = [];
	const logo = await sharp({ create: { width: 4, height: 2, channels: 4, background: 'white' } }).png().toBuffer();
	const now = Date.now();
	const provider = new WeatherKit(async (url, options) => {
		const endpoint = new URL(String(url));
		calls.push(endpoint);
		expect(options?.redirect).toBe('error');
		if (endpoint.pathname === '/attribution/en-US') {
			return Response.json({ 'logoLight@2x': '/logos/black@2x.png', 'logoDark@2x': '/logos/white@2x.png' });
		}
		if (endpoint.pathname === '/logos/white@2x.png') {
			return new Response(new Uint8Array(logo));
		}

		const jwt = new Headers(options?.headers).get('authorization')!.slice('Bearer '.length);
		expect(decodeProtectedHeader(jwt)).toMatchObject({ alg: 'ES256', kid: config.keyId, id: config.teamId + '.' + config.serviceId });
		expect(decodeJwt(jwt)).toMatchObject({ iss: config.teamId, sub: config.serviceId });
		return Response.json({ currentWeather: { temperature: 10, conditionCode: 'Clear', daylight: true,
			metadata: { attributionURL: attribution, readTime: new Date(now).toISOString(), expireTime: new Date(now + 90_000).toISOString() } } });
	});
	const snapshot = await provider.fetch({ ...config, privateKey: pem }, { latitude: 37.32301, longitude: -122.03202 }, new AbortController().signal);
	expect(snapshot.current?.value).toMatchObject({ condition: 'clear', temperature: 10, daylight: true });
	expect(snapshot.logo).toMatch(/^data:image\/png;base64,/);
	expect(calls.every(url => url.origin === 'https://weatherkit.apple.com')).toBe(true);
	const query = calls.find(url => url.pathname.startsWith('/api/v1/weather'))!;
	expect(query.pathname).toBe('/api/v1/weather/en-US/37.323/-122.032');
	expect(query.searchParams.get('timezone')).toBe('America/Los_Angeles');
});

it.each([
	{ logo: undefined, link: undefined, showLogo: true, showLink: true },
	{ logo: false, link: true, showLogo: false, showLink: true },
	{ logo: true, link: false, showLogo: true, showLink: false },
	{ logo: false, link: false, showLogo: false, showLink: false },
])('renders the requested weather credit with logo $logo and link $link', async ({ logo, link, showLogo, showLink }) => {
	const settings = weatherPresentationSchema.parse({
		...layer.weather, ...(logo !== undefined && { showAttributionLogo: logo }),
		...(link !== undefined && { showAttributionLink: link }),
	});
	const sample = sampleWeatherView(settings, start);
	const mark = await sharp({ create: { width: 72, height: 15, channels: 4, background: '#FF00FF' } }).png().toBuffer();
	const logoUrl = 'data:image/png;base64,' + mark.toString('base64');
	const view = { ...sample, attribution, attributionLabel: 'Credit', logo: logoUrl };
	const width = 1280;
	const height = 720;
	const svg = weatherGraphicSvg(settings, view, width, height, () => undefined);
	expect(svg.includes(logoUrl)).toBe(showLogo);
	expect(svg.includes(`<a href="${attribution}">`)).toBe(showLink);
	if (showLogo && showLink) {
		const { data, info } = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
		let left = Infinity;
		let bottom = -Infinity;
		for (let y = 0; y < info.height; y++) {
			for (let x = 0; x < info.width; x++) {
				const pixel = (y * info.width + x) * info.channels;
				if (data[pixel] === 255 && data[pixel + 1] === 0 && data[pixel + 2] === 255 && data[pixel + 3] === 255) {
					left = Math.min(left, x);
					bottom = y + 1;
				}
			}
		}
		const inset = height * WEATHER_CURRENT_INSET_RATIO;
		expect(Math.abs(left - inset)).toBeLessThan(2);
		expect(Math.abs(bottom - (height - inset))).toBeLessThan(2);
	}
});

it('keeps wrapped attribution visible inside a one-day weather panel', async () => {
	const logo = await sharp({ create: { width: 4, height: 2, channels: 4, background: 'white' } }).png().toBuffer();
	const width = 227;
	const height = 400;
	const svg = weatherGraphicSvg({ ...layer.weather, presentation: { mode: 'forecast', start: 0, end: 0 } }, {
		mode: 'forecast', tiles: [{ heading: 'Today', readings: null }], attribution,
		logo: 'data:image/png;base64,' + logo.toString('base64'),
	}, width, height, () => undefined);
	expect(svg).toContain(`<a href="${attribution}">`);
	const { data, info } = await sharp(Buffer.from(svg)).raw().toBuffer({ resolveWithObject: true });
	const textRows = new Set<number>();
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const index = (y * width + x) * info.channels;
			if (data[index] === 197 && data[index + 1] === 217 && data[index + 2] === 228) {
				textRows.add(y);
				expect(x).toBeLessThan(width - 1);
			}
		}
	}
	const rows = [...textRows];
	expect(rows.some((row, index) => index > 0 && row - rows[index - 1]! >= 4)).toBe(true);
});

it.each(weatherLayouts)('uses title case for sample conditions in the %s layout', layout => {
	const settings = { ...layer.weather, layout };
	const current = sampleWeatherView(settings, start);
	const forecast = sampleWeatherView({ ...settings, presentation: { mode: 'forecast', start: 0, end: 3 } }, start);
	const labels = [...current.tiles, ...forecast.tiles].map(tile => formatWeatherReading('conditions', tile.readings, settings.units, 'UTC'));
	expect(labels).toContain('Partly Cloudy');
	for (const label of labels) {
		expect(label).toMatch(/^[A-Z][a-z]*(?: [A-Z][a-z]*)*$/u);
	}
});

function artworkPlacements(settings: WeatherLayer['weather'], view: WeatherView, width: number, height: number) {
	const placements: WeatherArtworkPlacement[] = [];
	const svg = weatherGraphicSvg(settings, view, width, height, () => undefined, 1, placement => {
		placements.push(placement);
		return true;
	});
	return { placements, svg };
}

it.each(weatherLayouts)('fits sparse and dense %s layouts and keeps their slots stable when readings change', layout => {
	for (const presentation of [{ mode: 'current' }, { mode: 'forecast', start: 0, end: 6 }] as const) {
		for (const [width, height] of [[640, 280], [280, 640], [440, 440]] as const) {
			const inset = presentation.mode === 'current' ? Math.min(width, height) * WEATHER_CURRENT_INSET_RATIO : 0;
			const settings = { ...layer.weather, layout, presentation, fields: [...availableWeatherFields(presentation.mode)] };
			const sparse = { ...settings, fields: [] };
			const view = { ...sampleWeatherView(settings, start), sample: false };
			const updated = { ...view, showSolarTimeZone: true, tiles: view.tiles.map(tile => ({
				...tile,
				readings: { condition: 'mixed' as const, conditionLabel: 'Very Long Description with Rain and Heavy Snow', daylight: false,
					temperature: -101, high: 111, low: -99, rainAmount: 5.08, snowAmount: 76.2, chance: 1 },
			})) };

			for (const selection of [settings, sparse]) {
				const fitted = weatherGraphicLayout(view, selection, width, height);
				const fit = Math.max(fitted.width * fitted.scale / (width - 2 * inset), fitted.height * fitted.scale / (height - 2 * inset));
				expect(fit).toBeCloseTo(1, 8);
				expect(weatherGraphicLayout(updated, selection, width, height)).toEqual(fitted);
				const before = artworkPlacements(selection, view, width, height);
				const after = artworkPlacements(selection, updated, width, height);
				expect(after.placements).toHaveLength(view.tiles.length);
				for (const [index, placement] of after.placements.entries()) {
					const original = before.placements[index]!;
					const oldGeometry = weatherArtworkGeometry(original.name);
					const { center: [cx, cy], bounds: [l, t, r, b] } = weatherArtworkGeometry(placement.name);
					expect(placement.left + cx * placement.size).toBeCloseTo(original.left + oldGeometry.center[0] * original.size, 7);
					expect(placement.top + cy * placement.size).toBeCloseTo(original.top + oldGeometry.center[1] * original.size, 7);
					expect(placement.left + l * placement.size).toBeGreaterThanOrEqual(inset - .001);
					expect(placement.top + t * placement.size).toBeGreaterThanOrEqual(inset - .001);
					expect(placement.left + r * placement.size).toBeLessThanOrEqual(width - inset + .001);
					expect(placement.top + b * placement.size).toBeLessThanOrEqual(height - inset + .001);
				}
			}
			const artworkOnly = weatherGraphicLayout(view, sparse, width, height);
			const dense = weatherGraphicLayout(view, settings, width, height);
			expect(artworkOnly.scale).toBeGreaterThan(dense.scale);
		}
	}
});

it.each(['adaptive', 'broadcast', 'lower-third', 'side-rail'] as const)('draws transparent %s day tiles with shared dividers', async layout => {
	const settings = { ...layer.weather, layout, presentation: { mode: 'forecast', start: 0, end: 3 } as const, fields: [] };
	const view = { ...sampleWeatherView(settings, start), sample: false };
	const width = layout === 'side-rail' ? 230 : 650;
	const height = 300;
	const { placements, svg } = artworkPlacements(settings, view, width, height);
	const data = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer();
	const alpha = (x: number, y: number) => data[(Math.round(y) * width + Math.round(x)) * 4 + 3]!;
	const anchors = placements.map(({ name, left, top, size }) => {
		const { center } = weatherArtworkGeometry(name);
		return { x: left + center[0] * size, y: top + center[1] * size };
	});
	const horizontal = layout === 'side-rail';
	const fitted = weatherGraphicLayout(view, settings, width, height);
	const paintedWidth = fitted.width * fitted.scale;
	for (const [index, first] of anchors.slice(0, -1).entries()) {
		const second = anchors[index + 1]!;
		const x = (first.x + second.x) / 2;
		const y = (first.y + second.y) / 2;
		if (horizontal) {
			const quarter = paintedWidth / 4;
			expect(Array.from({ length: Math.floor(second.y) - Math.ceil(first.y) }, (_, offset) => offset + Math.ceil(first.y))
				.some(row => [width / 2 - quarter, width / 2, width / 2 + quarter].every(column => alpha(column, row) > 0))).toBe(true);
		}
		else {
			expect(Math.max(alpha(x, y), alpha(x - 1, y))).toBeGreaterThan(0);
		}
	}
	expect(alpha(0, 0)).toBe(0);
});

it.each(weatherLayouts)('centers the full %s artwork envelope within the current conditions inset', layout => {
	const settings = { ...layer.weather, layout, fields: [] };
	const width = 640;
	const height = 240;
	const frames = weatherConditions.flatMap(condition => [true, false].map(daylight => {
		const view: WeatherView = { mode: 'current', tiles: [{ readings: { condition, daylight, conditionLabel: null } }] };
		const { placements: [placement] } = artworkPlacements(settings, view, width, height);
		const { name, left, top, size } = placement!;
		const [l, t, r, b] = weatherArtworkGeometry(name).bounds;
		return [left + l * size, top + t * size, left + r * size, top + b * size];
	}));
	const left = Math.min(...frames.map(frame => frame[0]!));
	const top = Math.min(...frames.map(frame => frame[1]!));
	const right = Math.max(...frames.map(frame => frame[2]!));
	const bottom = Math.max(...frames.map(frame => frame[3]!));
	expect(left + right).toBeCloseTo(width, 6);
	expect(top + bottom).toBeCloseTo(height, 6);
	expect(Math.min(left, top)).toBeCloseTo(height * WEATHER_CURRENT_INSET_RATIO, 6);
});

it.each([
	{ readings: { rainAmount: 5.08, snowAmount: 0 }, metric: '0.5 cm rain', imperial: '0.2" rain' },
	{ readings: { rainAmount: 0, snowAmount: 76.2 }, metric: '7.6 cm snow', imperial: '3" snow' },
	{ readings: { rainAmount: 5.08, snowAmount: 76.2, chance: 0.75 }, metric: '75% · 0.5 cm rain · 7.6 cm snow', imperial: '75% · 0.2" rain · 3" snow' },
	{ readings: { snowAmount: 0 }, metric: '0 cm snow', imperial: '0" snow' },
	{ readings: { rainRate: 2.54, snowRate: 25.4 }, metric: '2.5 mm/h rain · 2.5 cm/h snow', imperial: '0.1"/h rain · 1"/h snow' },
	{ readings: { rate: 9.9 }, metric: '9.9 mm/h', imperial: '0.4"/h' },
	{ readings: { rate: 10 }, metric: '1 cm/h', imperial: '0.4"/h' },
	{ readings: { rate: 0.08 }, metric: '<0.1 mm/h', imperial: '<0.1"/h' },
	{ readings: { amount: 0.8 }, metric: '<0.1 cm', imperial: '<0.1"' },
	{ readings: { amount: 1 }, metric: '0.1 cm', imperial: '<0.1"' },
	{ readings: { amount: 5.08 }, metric: '0.5 cm', imperial: '0.2"' },
	{ readings: {}, metric: '—', imperial: '—' },
])('formats precipitation as $metric in metric and $imperial in imperial', ({ readings, metric, imperial }) => {
	const data = { ...observations(start).current!.value, ...readings };
	expect(formatWeatherReading('precipitation', data, 'metric', 'UTC')).toBe(metric);
	expect(formatWeatherReading('precipitation', data, 'imperial', 'UTC')).toBe(imperial);
});

it.each([undefined, 'None', ' none ', 'NONE'])('displays an em dash for absent precipitation type %s', precipitationType => {
	const reading = { ...observations(start).current!.value, precipitationType };
	expect(formatWeatherReading('precipitationType', reading, 'metric', 'UTC')).toBe('—');
});

it.each(weatherLayouts)('renders a temperature fallback and preserves the missing low in %s', layout => {
	const settings: WeatherLayer['weather'] = { ...layer.weather, layout, units: 'imperial',
		presentation: { mode: 'forecast', start: 0, end: 1 }, fields: ['temperature'] };
	const view = sampleWeatherView(settings, start);
	Object.assign(view.tiles[0]!.readings!, { high: undefined, low: undefined, temperature: 10 });
	Object.assign(view.tiles[1]!.readings!, { high: 11, low: undefined });
	const svg = weatherGraphicSvg(settings, view, 800, 450, () => undefined);
	const text = svg.replace(/<[^>]*>/gu, '');
	expect(text).toContain(layout === 'broadcast' ? '50°' : '50°F');
	expect(svg.match(/aria-label="High /gu)).toHaveLength(1);
	expect(svg).toContain('aria-label="Low —"');
});

it.each(weatherLayouts)('retains mixed precipitation amounts and probability in the %s forecast', layout => {
	const settings = { ...layer.weather, layout, fields: ['precipitation'] as const,
		presentation: { mode: 'forecast', start: 0, end: 6 } as const };
	const weather = { ...settings, fields: [...settings.fields] };
	const view = sampleWeatherView(weather, start);
	view.tiles[0]!.readings = { ...view.tiles[0]!.readings!, rainAmount: 5.08, snowAmount: 76.2, rainRate: 10, snowRate: 20, chance: 0.75 };
	const svg = weatherGraphicSvg(weather, view, 480, 290, () => undefined);
	const rendered = svg.replace(/<[^>]*>/gu, '');
	expect(rendered).toContain('75%0.2&quot;3&quot;');
	expect(svg).toContain('aria-label="Rain 0.2&quot;"');
	expect(svg).toContain('aria-label="Snow 3&quot;"');
	expect(rendered).not.toContain('/h');
});

const additionalStyles = [
	{ layout: 'lower-third', columns: 7, rows: [7] },
	{ layout: 'side-rail', columns: 1, rows: [1, 1, 1, 1, 1, 1, 1] },
	{ layout: 'today-focus', columns: 4, rows: [3, 3] },
	{ layout: 'corner-card', columns: 4, rows: [4, 3] },
] as const satisfies readonly { layout: WeatherLayout; columns: number; rows: readonly number[] }[];

it.each(additionalStyles)('fits the $layout forecast from one day through a week ahead', ({ layout, columns, rows }) => {
	const size = { width: 546, height: 318 };
	for (const [first, end] of [[3, 3], [0, 6], [0, 7]] as const) {
		const presentation = { mode: 'forecast', start: first, end } as const;
		const settings = { ...layer.weather, layout, presentation, fields: [...availableWeatherFields('forecast')] };
		const view = { ...sampleWeatherView(settings, start), attribution, asOf: 'As of 2026-03-08 1:30 AM', sample: false };
		const fitted = weatherGraphicLayout(view, settings, size.width, size.height);
		expect(fitted.width * fitted.scale).toBeLessThanOrEqual(size.width + 0.01);
		expect(fitted.height * fitted.scale).toBeLessThanOrEqual(size.height + 0.01);

		const positions: WeatherArtworkPlacement[] = [];
		const svg = weatherGraphicSvg(settings, view, size.width, size.height, () => undefined, 1, position => {
			positions.push(position);
			return true;
		});
		expect(positions).toHaveLength(end - first + 1);
		expect(svg).toContain(attribution);
		expect(svg.replace(/<[^>]*>/gu, '')).toContain(view.asOf);
		expect(svg.match(/>Sunrise<\/text>/gu)).toHaveLength(end - first + 1);
		for (const { name, left, top, size: artworkSize } of positions) {
			const [l, t, r, b] = weatherArtworkGeometry(name).bounds;
			expect(left + l * artworkSize).toBeGreaterThan(0);
			expect(top + t * artworkSize).toBeGreaterThan(0);
			expect(left + r * artworkSize).toBeLessThan(size.width);
			expect(top + b * artworkSize).toBeLessThan(size.height);
		}

		if (end === 6) {
			expect(fitted.columns).toBe(columns);
			const observedRows = new Map<number, number>();
			const days = layout === 'today-focus' ? positions.slice(1) : positions;
			for (const { name, top, size } of days) {
				const row = Math.round(top + weatherArtworkGeometry(name).center[1] * size);
				observedRows.set(row, (observedRows.get(row) ?? 0) + 1);
			}
			expect([...observedRows.values()]).toEqual(rows);
			if (layout === 'today-focus') {
				expect(positions[0]!.left).toBeLessThan(positions[1]!.left);
				expect(positions[0]!.size).toBeGreaterThan(positions[1]!.size);
			}
		}
	}
});

it('measures the sun disc and places the precipitation anchors in their cloud bodies', () => {
	const sun = weatherArtworkGeometry('clear-day');
	expect(sun.center[0]).toBeCloseTo(0.53, 2);
	expect(sun.center[1]).toBeCloseTo(0.585, 3);
	for (const condition of ['rain', 'snow', 'mixed', 'hail', 'thunderstorms']) {
		for (const daylight of [true, false]) {
			const { center, bounds } = weatherArtworkGeometry(weatherArtwork(condition, daylight));
			expect(center[1]).toBeGreaterThan(bounds[1] + 0.13);
			expect(center[1]).toBeLessThan(0.43);
			expect(bounds[3] - center[1]).toBeGreaterThan(0.48);
		}
	}
});

it.each(weatherLayouts)('keeps the same %s current-conditions anchor when the subject changes', layout => {
	const settings = { ...layer.weather, layout, presentation: { mode: 'current' } } as const;
	const conditions = ['clear', 'rain', 'hail', 'thunderstorms', 'partly-cloudy', 'hurricane'] as const;
	const centers = conditions.map(condition => {
		const view = { mode: 'current' as const, tiles: [{ readings: { condition, conditionLabel: null, daylight: true } }] };
		const positions: WeatherArtworkPlacement[] = [];
		weatherGraphicSvg(settings, view, 320, 160, () => undefined, 1, placement => {
			positions.push(placement);
			return true;
		});
		const { name, left, top, size } = positions[0]!;
		const [x, y] = weatherArtworkGeometry(name).center;
		return [left + size * x, top + size * y];
	});
	for (const [x, y] of centers) {
		expect(x).toBeCloseTo(centers[0]![0]!, 7);
		expect(y).toBeCloseTo(centers[0]![1]!, 7);
	}
});

it('keeps bright forecast artwork clear of readings while giving soft precipitation a small overhang', () => {
	const settings = { ...layer.weather, layout: 'adaptive', presentation: { mode: 'forecast', start: 0, end: 2 }, fields: ['temperature'] } as const;
	const conditions: WeatherCondition[] = ['clear', 'rain', 'thunderstorms'];
	const view = { mode: 'forecast' as const, tiles: conditions.map(condition => ({ readings: { condition, conditionLabel: null, daylight: true } })) };
	const positions: WeatherArtworkPlacement[] = [];
	const layout = weatherGraphicLayout(view, { ...settings, fields: [...settings.fields] }, 1000, 360);
	const svg = weatherGraphicSvg({ ...settings, fields: [...settings.fields] }, view, 1000, 360, () => undefined, 1, placement => {
		positions.push(placement);
		return true;
	});
	expect(layout.columns).toBe(3);
	const anchors = positions.map(({ name, top, size }) => top + weatherArtworkGeometry(name).center[1] * size);
	expect(Math.max(...anchors) - Math.min(...anchors)).toBeLessThan(0.001);
	const [sun, rain, storm] = positions.map(({ name, top, size }) => top + weatherArtworkGeometry(name).bounds[3] * size);
	expect(Math.max(sun!, storm!)).toBeLessThan(rain!);
	const readingBaseline = Math.min(...[...svg.matchAll(/<text[^>]*y="([\d.]+)"[^>]*xml:space|<text xml:space="preserve"[^>]*y="([\d.]+)"/gu)].map(match => Number(match[1] ?? match[2])));
	const top = (360 - layout.height * layout.scale) / 2;
	expect(rain!).toBeLessThan(top + readingBaseline * layout.scale);
});

it.each([null, 5])('preserves SVG artwork scale and position when server frame %s has off-canvas padding', async motionFrame => {
	const width = 640;
	const height = 360;
	const settings = { ...layer.weather, layout: 'side-rail', presentation: { mode: 'current' }, fields: [] } as const;
	const view = { mode: 'current' as const, tiles: [{ readings: { condition: 'partly-cloudy' as const, conditionLabel: null, daylight: true } }] };
	const assets = await loadWeatherArt();
	const art = assets.get('partly-cloudy-day')!;
	const frame = motionFrame === null ? art.poster : await sharp(art.loop!, { page: motionFrame }).png().toBuffer();
	const svg = weatherGraphicSvg({ ...settings, fields: [] }, view, width, height, () => `data:image/png;base64,${frame.toString('base64')}`);
	weatherGraphicSvg({ ...settings, fields: [] }, view, width, height, () => undefined, 1, placement => {
		expect(placement.top < 0 || placement.left < 0 || placement.top + placement.size > height || placement.left + placement.size > width).toBe(true);
		return true;
	});
	const raster = await rasterWeather({ ...settings, fields: [] }, view, width, height, assets, motionFrame, 1, { timeoutSeconds: 10 });
	const bounds = async (input: Buffer) => {
		const pixels = await sharp(input).ensureAlpha().raw().toBuffer();
		let left = width;
		let top = height;
		let right = 0;
		let bottom = 0;
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				if (pixels[(y * width + x) * 4 + 3]! >= 128) {
					left = Math.min(left, x);
					top = Math.min(top, y);
					right = Math.max(right, x);
					bottom = Math.max(bottom, y);
				}
			}
		}
		expect(right - left).toBeGreaterThan(100);
		return [left, top, right, bottom];
	};
	const browser = await bounds(Buffer.from(svg));
	expect((await bounds(raster)).map((edge, index) => Math.abs(edge - browser[index]!)).every(delta => delta <= 1)).toBe(true);
});

it.each(additionalStyles)('keeps available $layout readings when a forecast has missing days', ({ layout }) => {
	const presentation = { mode: 'forecast', start: 0, end: 2 } as const;
	const settings = { ...layer.weather, layout, units: 'metric' as const, presentation, fields: ['temperature'] as WeatherLayer['weather']['fields'] };
	const view = sampleWeatherView(settings, start);
	view.tiles[0]!.readings = { condition: null, conditionLabel: null, daylight: true, temperature: 0 };
	view.tiles[1]!.readings = null;
	const artwork = vi.fn(() => true);
	const svg = weatherGraphicSvg(settings, view, 640, 360, () => undefined, 1, artwork);
	expect(artwork).toHaveBeenCalledOnce();
	const text = [...svg.matchAll(/<text\b[^>]*>(.*?)<\/text>/gu)].map(match => match[1]!.replace(/<[^>]*>/gu, ''));
	expect(text).toContain('0°C');
	expect(text).toContain('—');
	expect(svg).toContain('>' + view.tiles[1]!.heading!.toUpperCase() + '</text>');
});

it.each(additionalStyles)('composites only weather content for $layout in current and forecast modes', async ({ layout }) => {
	const assets = await loadWeatherArt(false);
	for (const presentation of [{ mode: 'current' }, { mode: 'forecast', start: 0, end: 6 }] as const) {
		const settings = { ...layer.weather, layout, units: 'metric' as const, presentation, fields: [...availableWeatherFields(presentation.mode)] };
		const view = sampleWeatherView(settings, start);
		const svg = weatherGraphicSvg(settings, view, 576, 324, () => undefined);
		expect(svg).toContain('°C');
		expect(svg).toContain('Sunset');
		expect(svg).not.toContain('<rect');
		const png = await rasterWeather(settings, view, 576, 324, assets, null, 0.5, { timeoutSeconds: 10 });
		const data = await sharp(png).ensureAlpha().raw().toBuffer();
		expect(data[3]).toBe(0);
		expect(data.at(-1)).toBe(0);
		expect(data.some((value, index) => index % 4 === 3 && value > 100)).toBe(true);
		expect(data.every((value, index) => index % 4 !== 3 || value < 150)).toBe(true);
	}
});

it('bundles every opening still as the first decoded frame of its WebP', async () => {
	const assets = await loadWeatherArt();
	for (const condition of weatherConditions) {
		for (const daylight of [true, false]) {
			const name = weatherArtwork(condition, daylight);
			const still = await readFile(path.resolve('apps/server/assets/weather', name + '-poster.png'));
			const { poster, loop } = assets.get(name)!;
			const [stillPixels, framePixels] = await Promise.all([
				sharp(still).ensureAlpha().raw().toBuffer(),
				sharp(loop!, { page: 0 }).ensureAlpha().raw().toBuffer(),
			]);
			expect(stillPixels.equals(framePixels), name).toBe(true);
			expect(poster.equals(still), name).toBe(true);
		}
	}
});

it('renders the same pixels for the half-opacity still and first motion pose at a fitted size', async () => {
	const settings = { ...layer.weather, presentation: { mode: 'forecast', start: 0, end: 3 } as const };
	const view = sampleWeatherView(settings, start);
	const [stills, loops] = await Promise.all([loadWeatherArt(false), loadWeatherArt()]);
	const still = await rasterWeather(settings, view, 576, 324, stills, null, 0.5, { timeoutSeconds: 10 });
	const firstPose = await rasterWeather(settings, view, 576, 324, loops, 0, 0.5, { timeoutSeconds: 10 });
	expect((await sharp(still).raw().toBuffer()).equals(await sharp(firstPose).raw().toBuffer())).toBe(true);
}, 30_000);

it('preserves late weather poses and their alpha when using a predecoded loop', async () => {
	const assets = await loadWeatherArt();
	const view = weatherView(layer.weather, observations(start), start)!;
	const condition = view.tiles[0]!.readings!.condition!;
	const loop = assets.get(weatherArtwork(condition, false))!.loop!;
	const late = weatherArtworkFrames(condition) - 1;
	const animation = new WeatherAnimationCache();
	try {
		const warming = animation.prepare(loop);
		expect(warming).toBeDefined();
		const cold = await rasterWeather(layer.weather, view, 480, 216, assets, late, 0.5, { timeoutSeconds: 3 });
		await warming;
		expect(animation.get(loop, late)).toBeDefined();
		const ready = await rasterWeather(layer.weather, view, 480, 216, assets, late, 0.5, { animation, timeoutSeconds: 3 });
		const [before, after] = await Promise.all([sharp(cold).raw().toBuffer(), sharp(ready).raw().toBuffer()]);
		expect(after.equals(before)).toBe(true);
	}
	finally {
		animation.close();
	}
	expect(animation.get(loop, late)).toBeUndefined();
});

it('warms current conditions at the displayed icon size after preparing both posters', async () => {
	const snapshot = observations(start);
	const canvas = await openGraphicsWeather({ revision: 0, warm: () => {}, read: () => ({
		snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires,
	}) });
	const render = useFastWeatherRasters();
	try {
		const authored = { ...layer, timing: { mode: 'always' } as const };
		const demand = { layer: authored, start, finish: start + 60_000, size: { width: 320, height: 120 }, components: true as const };
		const prepare = () => canvas.preparePosters([{ demand, at: start }], true, start);
		expect(await prepare()).toBeTruthy();
		expect(await prepare()).toBeTruthy();
		const [, , , , assets, , , options] = render.mock.calls.find(call => call[7]?.component === 'artwork')!;
		const placement = options!.artwork![0]!;
		const loop = assets.get(placement.name)!.loop!;
		const size = Math.round(placement.size);
		const warming = prepare();
		expect(warming).toBeDefined();
		await warming;
		expect(options!.animation!.get(loop, 1, size)).toMatchObject({ width: size, height: size });
	}
	finally {
		render.mockRestore();
		await canvas.close();
	}
});

it('uses a fitted pose at full opacity without pinning its entire animation in the raster cache', async () => {
	const assets = await loadWeatherArt();
	const view = weatherView(layer.weather, observations(start), start)!;
	const name = weatherArtwork('rain', false);
	const size = 96;
	const artwork = [{ name, size, left: 0, top: 0 }];
	const animation = new WeatherAnimationCache();
	const cache = new WeatherRasterCache();
	const retain = vi.spyOn(cache, 'get');
	try {
		const loop = assets.get(name)!.loop!;
		await animation.prepare(loop, size);
		const pose = animation.get(loop, 1, size)!;
		expect(pose.pixels.buffer.byteLength).toBeGreaterThan(pose.pixels.length);
		const png = await rasterWeather(layer.weather, view, size, size, assets, 1, 1, { component: 'artwork', artwork, animation, cache });
		expect((await sharp(png).raw().toBuffer()).equals(pose.pixels)).toBe(true);
		expect(retain).not.toHaveBeenCalled();
	}
	finally {
		retain.mockRestore();
		animation.close();
	}
});

it('pads one clipped illustration without moving it or changing its faded alpha', async () => {
	const assets = await loadWeatherArt();
	const view = weatherView(layer.weather, observations(start), start)!;
	const name = weatherArtwork('rain', false);
	const size = 96;
	const artwork = [{ name, size, left: -8, top: 4 }];
	const png = await rasterWeather(layer.weather, view, 100, 90, assets, null, 0.5, { component: 'artwork', artwork });
	const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
	expect(info).toMatchObject({ width: 100, height: 90, channels: 4 });
	const source = await sharp(assets.get(name)!.poster).resize(size, size).ensureAlpha().raw().toBuffer();
	const expected = Buffer.alloc(data.length);
	for (let y = 4; y < info.height; y++) {
		for (let x = 0; x < size - 8; x++) {
			const from = ((y - 4) * size + x + 8) * 4;
			const to = (y * info.width + x) * 4;
			source.copy(expected, to, from, from + 3);
			expected[to + 3] = Math.round(source[from + 3]! * 0.5);
		}
	}
	expect(hasVisibleWeather(data)).toBe(true);
	expect(data.equals(expected)).toBe(true);
});

it('keeps four fitted forecast loops ready together and preserves resized pixels', async () => {
	const assets = await loadWeatherArt();
	const size = 96;
	const loops = ['partly-cloudy', 'snow', 'mixed', 'rain'].map(condition => assets.get(condition + '-day')!);
	const animation = new WeatherAnimationCache();
	try {
		for (const { loop } of loops) {
			const pending = animation.prepare(loop!, size);
			expect(pending).toBeDefined();
			await pending;
		}
		for (const { loop, frames } of loops) {
			const frame = frames - 1;
			const pose = animation.get(loop!, frame, size);
			const individual = await sharp(loop!, { page: frame }).resize(size, size).ensureAlpha().raw().toBuffer();
			expect(pose).toMatchObject({ width: size, height: size });
			expect(pose?.pixels.equals(individual)).toBe(true);
		}
	}
	finally {
		animation.close();
	}
});

it('reuses decoded rasters within the byte budget and bypasses it for a full 4K background', async () => {
	const cache = new WeatherRasterCache();
	const render = vi.fn(async () => Buffer.alloc(0));
	const half = weatherRasterBytes / 2;
	await cache.get('first', half, render);
	await cache.get('second', half, render);
	await cache.get('first', half, render);
	await cache.get('third', half, render);
	await cache.get('first', half, render);
	expect(render).toHaveBeenCalledTimes(3);
	await cache.get('second', half, render);
	expect(render).toHaveBeenCalledTimes(4);
	await cache.get('4K', 3840 * 2160 * 4, render);
	await cache.get('4K', 3840 * 2160 * 4, render);
	expect(render).toHaveBeenCalledTimes(6);
});

function hasVisibleWeather(frame: Buffer): boolean {
	return frame.some((value, index) => index % 4 === 3 && value > 100);
}

function useFastWeatherRasters() {
	// Keep timestamp and opacity assertions independent of the live raster wait budget.
	return vi.spyOn(weatherArt, 'rasterWeather').mockImplementation((_settings, view, width, height, _assets, _frame, alpha) => {
		const [r, g, b] = createHash('sha256').update(JSON.stringify(view)).digest();
		return sharp({ create: { width, height, channels: 4, background: { r: r!, g: g!, b: b!, alpha } } })
			.png({ compressionLevel: 1 }).toBuffer();
	});
}

it('warms the committed poster before tuning and reuses only valid readings at the requested size', async () => {
	const expiry = start + 2_000;
	const snapshot = observations(start);
	snapshot.current!.value.condition = null;
	const canvas = await openGraphicsWeather({
		revision: 0,
		warm: () => {},
		read: (_weather, at) => at < expiry ? { snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: expiry } : undefined,
	});
	const render = useFastWeatherRasters();
	try {
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 320, height: 240 } }).video;
		const authored = { ...layer, timing: { mode: 'always' } as const };
		const finish = expiry + 1_000;
		const overlay = await canvas.layer(authored, start, finish, video, undefined, 'ffprobe');
		const { width, height } = overlay!.source.probe_hint.video[0]!;
		const demand = { layer: authored, start, finish, size: { width, height } };
		const targets = [{ demand, at: start }];
		expect(canvas.preparePosters(targets, false, start)).toBeUndefined();
		expect(render).not.toHaveBeenCalled();
		expect(await canvas.preparePosters([...targets, ...targets], true, start)).toBeTruthy();
		expect(render).toHaveBeenCalledOnce();

		const consume = async (offset: number) => {
			const response = await fetch(overlay!.source.uri, { headers: { 'x-etv-offset-ms': String(offset), 'x-etv-duration-ms': '125' },
				signal: AbortSignal.timeout(5_000) });
			expect(response.ok).toBe(true);
			return Buffer.from(await response.arrayBuffer());
		};
		const warm = await consume(0);
		expect(render).toHaveBeenCalledOnce();
		expect(await consume(expiry - start)).not.toEqual(warm);
		expect(render).toHaveBeenCalledOnce();

		const resized = { ...demand, size: { width: width + 2, height } };
		expect(await canvas.preparePosters([{ demand: resized, at: start }], true, start)).toBeTruthy();
		expect(render.mock.calls.map(call => call[2])).toEqual([width, width + 2]);

		const fade = 250;
		const timed = await canvas.layer({ ...authored, timing: { mode: 'once', phase: 0, fade, hold: 500 } }, start, finish, video, undefined, 'ffprobe');
		const response = await fetch(timed!.source.uri, { headers: { 'x-etv-offset-ms': String(fade / 2), 'x-etv-duration-ms': '125' },
			signal: AbortSignal.timeout(5_000) });
		expect(response.ok).toBe(true);
		await response.arrayBuffer();
		expect(render.mock.calls.map(call => call[6])).toEqual([1, 1, 0.5]);
	}
	finally {
		render.mockRestore();
		await canvas.close();
	}
});

it('drops an obsolete speculative poster before a late render can retain it', async () => {
	const snapshot = observations(start);
	snapshot.current!.value.condition = null;
	const canvas = await openGraphicsWeather({ revision: 0, warm: () => {},
		read: () => ({ snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires }) });
	const render = useFastWeatherRasters();
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	const paint = render.getMockImplementation()!;
	render.mockImplementationOnce(async (...args) => {
		await gate;
		return paint(...args);
	});
	try {
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 320, height: 240 } }).video;
		const authored = { ...layer, timing: { mode: 'always' } as const };
		const finish = start + 125;
		const overlay = await canvas.layer(authored, start, finish, video, undefined, 'ffprobe');
		const { width, height } = overlay!.source.probe_hint.video[0]!;
		const demand = { layer: authored, start, finish, size: { width, height } };
		const pending = canvas.preparePosters([{ demand, at: start }], true, start);
		await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
		canvas.preparePosters([], true, start);
		release();
		await pending;
		expect(await canvas.preparePosters([{ demand, at: start }], true, start)).toBeTruthy();
		expect(render).toHaveBeenCalledTimes(2);
	}
	finally {
		release();
		render.mockRestore();
		await canvas.close();
	}
});

it('bundles a transparent animated loop for each artwork family in daylight and at night', async () => {
	const assets = await loadWeatherArt();
	for (const condition of weatherConditions) {
		const loopFrames = weatherArtworkFrames(condition);
		for (const daylight of [true, false]) {
			const name = weatherArtwork(condition, daylight);
			const loop = assets.get(name)?.loop;
			expect(loop, name).toBeDefined();
			const metadata = await sharp(loop!).metadata();
			expect(metadata, name).toMatchObject({ format: 'webp', hasAlpha: true, pages: loopFrames, loop: 0,
				delay: Array.from({ length: loopFrames }, () => weatherLoopFrameMs) });
			const first = await sharp(loop!, { page: 0 }).raw().toBuffer();
			const later = await sharp(loop!, { page: Math.floor(loopFrames / 2) }).raw().toBuffer();
			expect(first[3], name).toBe(0);
			expect(later[3], name).toBe(0);
			expect(hasVisibleWeather(first), name).toBe(true);
			expect(first.equals(later), name).toBe(false);
		}
	}
});

function airflowCorrelation(frames: Float32Array[], width: number, height: number, direction: number): number {
	return Math.max(...[0.02, 0.03, 0.04, 0.06, 0.08, 0.10].map(travel => {
		const shift = Math.round(width * travel) * direction;
		let product = 0;
		let beforeEnergy = 0;
		let afterEnergy = 0;
		for (const [page, before] of frames.entries()) {
			const after = frames[(page + 1) % frames.length]!;
			for (let y = Math.ceil(height * 0.44); y < height * 0.66; y += 2) {
				for (let x = Math.ceil(width * 0.28); x < width * 0.68; x += 2) {
					const pixel = y * width + x;
					const a = before[pixel]!;
					const b = after[pixel + shift]!;
					product += a * b;
					beforeEnergy += a * a;
					afterEnergy += b * b;
				}
			}
		}
		return product / Math.sqrt(beforeEnergy * afterEnergy);
	}));
}

it.each([
	{ condition: 'windy', direction: 1, daylight: true },
	{ condition: 'windy', direction: 1, daylight: false },
	{ condition: 'blowing-dust', direction: -1, daylight: true },
	{ condition: 'blowing-dust', direction: -1, daylight: false },
] as const)('moves $condition texture downstream with small contour changes at half cadence ($daylight)', async ({ condition, direction, daylight }) => {
	const assets = await loadWeatherArt();
	const loop = assets.get(weatherArtwork(condition, daylight))!.loop!;
	const { data, info } = await sharp(loop, { animated: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	const { width } = info;
	const poses = weatherArtworkFrames(condition);
	expect(poses).toBe(condition === 'blowing-dust' ? 2 * weatherLoopFrames : weatherLoopFrames);
	const height = info.height / poses;
	const area = width * height;

	let firstAlpha = 0;
	for (let pixel = 0; pixel < area; pixel++) {
		firstAlpha += data[pixel * 4 + 3]!;
	}
	let largestContourChange = 0;
	const frames = Array.from({ length: poses / 2 }, (_, page) => {
		let alphaChange = 0;
		const texture = Float32Array.from({ length: area }, (_, pixel) => {
			const offset = (page * 2 * area + pixel) * 4;
			const alpha = data[offset + 3]!;
			alphaChange += Math.abs(data[pixel * 4 + 3]! - alpha);
			return data[offset + 1]! * alpha / 255;
		});
		largestContourChange = Math.max(largestContourChange, alphaChange / firstAlpha);
		return texture;
	});
	expect(largestContourChange).toBeGreaterThan(0.02);
	expect(largestContourChange).toBeLessThan(0.08);

	// Remove stationary photographic detail before tracking texture through successive frames.
	for (let pixel = 0; pixel < area; pixel++) {
		const mean = frames.reduce((sum, frame) => sum + frame[pixel]!, 0) / frames.length;
		for (const frame of frames) {
			frame[pixel] = frame[pixel]! - mean;
		}
	}
	const downstream = airflowCorrelation(frames, width, height, direction);
	expect(downstream).toBeGreaterThan(0.08);
	expect(downstream - airflowCorrelation(frames, width, height, -direction)).toBeGreaterThan(0.05);
});

it.each(['day', 'night'] as const)('carries the $variant hurricane bands counterclockwise around a steady eye at half cadence', async variant => {
	const assets = await loadWeatherArt();
	const loop = assets.get(weatherArtwork('hurricane', variant === 'day'))!.loop!;
	const { data, info } = await sharp(loop, { animated: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	const { width } = info;
	const poses = weatherArtworkFrames('hurricane');
	const height = info.height / poses;
	const eyeX = 0.495 * width;
	const eyeY = 0.514 * height;
	const angleStep = 2 * Math.PI / (poses / 2);
	const sample = (page: number, radius: number, angle: number) => {
		const x = Math.round(eyeX + radius * width * Math.cos(angle));
		const y = Math.round(eyeY + radius * height * Math.sin(angle));
		const pixel = ((page * height + y) * width + x) * 4;
		return data[pixel + 1]! * data[pixel + 3]! / 255;
	};

	const eye = [];
	for (let page = 0; page < poses; page += 2) {
		eye.push(sample(page, 0, 0));
		const next = (page + 2) % poses;
		let counterclockwiseError = 0;
		let clockwiseError = 0;
		for (const radius of [0.14, 0.21, 0.29, 0.37, 0.41]) {
			for (let point = 0; point < 72; point++) {
				const angle = point * 2 * Math.PI / 72;
				const before = sample(page, radius, angle);
				counterclockwiseError += (before - sample(next, radius, angle - angleStep)) ** 2;
				clockwiseError += (before - sample(next, radius, angle + angleStep)) ** 2;
			}
		}
		expect(counterclockwiseError).toBeLessThan(clockwiseError * 0.5);
	}
	expect(Math.max(...eye) - Math.min(...eye)).toBeLessThan(10);
});

it.each(['day', 'night'] as const)('shows and hides both ends of the %s lightning bolt at half cadence', async variant => {
	const assets = await loadWeatherArt();
	const loop = assets.get(weatherArtwork('thunderstorms', variant === 'day'))!.loop!;
	const { data, info } = await sharp(loop, { animated: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	const { width } = info;
	const height = info.height / weatherArtworkFrames('thunderstorms');
	const bands = [[0.42, 0.37, 0.63, 0.54], [0.30, 0.61, 0.71, 0.81]] as const;
	const boltAt = (page: number) => bands.map(([left, top, right, bottom]) => {
		let bright = 0;
		for (let y = Math.round(height * top); y < height * bottom; y++) {
			for (let x = Math.round(width * left); x < width * right; x++) {
				const pixel = ((page * height + y) * width + x) * 4;
				const white = Math.min(data[pixel]!, data[pixel + 1]!, data[pixel + 2]!);
				if (white * data[pixel + 3]! / 255 > 170) {
					bright++;
				}
			}
		}
		return bright > 5;
	});

	for (let start = 0; start < weatherArtworkFrames('thunderstorms'); start += weatherLoopFrames) {
		expect(boltAt(start)).toEqual([false, false]);
		const sampled = Array.from({ length: weatherLoopFrames / 2 }, (_, pose) => boltAt(start + pose * 2));
		expect(sampled).toContainEqual([true, true]);
		expect(sampled.at(-1)).toEqual([false, false]);
	}
});

it.each(['adaptive', 'today-focus'] as const)('renders the full weather animation loop in the %s gallery sample', async layout => {
	const settings = { ...layer.weather, layout };
	const condition = sampleWeatherView(settings, start).tiles[0]!.readings!.condition!;
	const directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-weather-loop-'));
	try {
		const render = await createWeatherSampleRenderer('UTC');
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 320, height: 240 } }).video;
		const loopFrames = weatherArtworkFrames(condition);
		const finish = start + (loopFrames + 1) * weatherLoopFrameMs;
		const file = path.join(directory, 'loop.apng');
		expect(await render({ ...layer, weather: settings, timing: { mode: 'always' } }, start, finish, video, undefined, 'ffprobe', file)).toBeTruthy();
		const encoded = await readFile(file);
		const length = encoded.readUInt32BE(16) * encoded.readUInt32BE(20) * 4;
		const bytes = (loopFrames + 1) * length;
		const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
			'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 10_000, maxBuffer: bytes });
		const frame = (index: number) => stdout.subarray(index * length, (index + 1) * length);
		expect(stdout).toHaveLength(bytes);
		expect(frame(0)[3]).toBe(0);
		expect(hasVisibleWeather(frame(0))).toBe(true);
		expect(frame(0).equals(frame(2))).toBe(false);
		if (loopFrames > weatherLoopFrames) {
			expect(frame(0).equals(frame(weatherLoopFrames))).toBe(false);
		}
		expect(frame(0).equals(frame(loopFrames))).toBe(true);
	}
	finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 30_000);

it('shares a cold poster across eight streams and uses the ready animation at its authored phase', async () => {
	const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 320, height: 240 } }).video;
	const snapshot = observations(start);
	const read = vi.fn(() => ({ snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires }));
	const canvas = await openGraphicsWeather({ revision: 0, warm: () => {}, read });
	const directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-weather-poster-'));
	let releasePoster!: (png: Buffer) => void;
	let releaseMotion!: (png: Buffer) => void;
	const poster = new Promise<Buffer>(resolve => {
		releasePoster = resolve;
	});
	const motion = new Promise<Buffer>(resolve => {
		releaseMotion = resolve;
	});
	const raster = vi.spyOn(weatherArt, 'rasterWeather').mockImplementation((...[, , , , , frame]) => frame === null ? poster : motion);
	try {
		const duration = 2 * weatherLoopFrameMs;
		const overlay = await canvas.layer({ ...layer, timing: { mode: 'always' } }, start, start + duration, video, undefined, 'ffprobe');
		const { width, height } = overlay!.source.probe_hint.video[0]!;
		const png = (background: string) => sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();
		const [red, blue] = await Promise.all([png('#ff0000ff'), png('#0000ffff')]);
		const consume = async () => {
			const response = await fetch(overlay!.source.uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(10_000) });
			expect(response.ok).toBe(true);
			return Buffer.from(await response.arrayBuffer());
		};
		const requests = Promise.all(Array.from({ length: 8 }, consume));
		await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(8));
		expect(raster.mock.calls.map(call => call[5])).toEqual([null]);
		releasePoster(red);
		const buffers = await requests;
		expect(buffers.every(buffer => buffer.equals(buffers[0]!))).toBe(true);
		expect(raster.mock.calls.map(call => call[5])).toEqual([null, 1]);

		const decode = async (bytes: Buffer, name: string) => {
			const file = path.join(directory, name + '.apng');
			await writeFile(file, bytes);
			const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
				'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
			], { encoding: 'buffer', timeout: 10_000, maxBuffer: 2 * width * height * 4 });
			return [0, width * height * 4].map(index => [...stdout.subarray(index, index + 4)]);
		};
		expect(await decode(buffers[0]!, 'cold')).toEqual([[255, 0, 0, 255], [255, 0, 0, 255]]);
		releaseMotion(blue);
		await motion;
		expect(await decode(await consume(), 'warm')).toEqual([[255, 0, 0, 255], [0, 0, 255, 255]]);
	}
	finally {
		releasePoster(Buffer.alloc(0));
		releaseMotion(Buffer.alloc(0));
		raster.mockRestore();
		await canvas.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 20_000);

it.each([1, 2])('holds the opening weather still on a join and advances by %i poses when motion is ready', async firstMotionFrame => {
	let releaseMotion!: (png: Buffer) => void;
	const slowMotion = new Promise<Buffer>(resolve => {
		releaseMotion = resolve;
	});
	let adjacent: Buffer;
	const step = weatherLoopFrameMs * firstMotionFrame;
	const offset = 6 * weatherLoopFrameMs;
	const outputStart = start + offset;
	const snapshot = observations(start);
	snapshot.daily = { ...snapshot.current!, value: [{ ...snapshot.current!.value, date: weatherDate(start, snapshot.zone) }] };
	const canvas = await openGraphicsWeather({
		revision: 0,
		warm: () => {},
		read: (_weather, at) => {
			if (at === outputStart + 2 * step) {
				releaseMotion(adjacent);
			}
			return { snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires };
		},
	});
	let directory: string | undefined;
	const raster = vi.spyOn(weatherArt, 'rasterWeather');
	try {
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 320, height: 240 } }).video;
		const weather = firstMotionFrame === 2 ? { ...layer.weather, presentation: { mode: 'forecast', start: 0, end: 4 } as const } : layer.weather;
		const overlay = await canvas.layer({ ...layer, weather, timing: { mode: 'always' } }, start, outputStart + 4 * step, video, undefined, 'ffprobe');
		const { width, height } = overlay!.source.probe_hint.video[0]!;
		const png = (background: string) => sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();
		const [red, blue, green, unexpected] = await Promise.all([png('#ff0000ff'), png('#0000ffff'), png('#00ff00ff'), png('#ffffffff')]);
		adjacent = blue;
		raster.mockImplementation(async (...[, , , , , frame]) => {
			if (frame === firstMotionFrame) {
				return slowMotion;
			}
			return frame === null ? red : frame === 2 * firstMotionFrame ? green : unexpected;
		});

		const response = await fetch(overlay!.source.uri, { headers: { 'x-etv-offset-ms': String(offset) }, signal: AbortSignal.timeout(10_000) });
		expect(response.ok).toBe(true);
		directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-weather-cadence-'));
		const file = path.join(directory, 'cadence.apng');
		await writeFile(file, Buffer.from(await response.arrayBuffer()));
		const frameBytes = width * height * 4;
		const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
			'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 10_000, maxBuffer: 4 * frameBytes });
		expect(stdout).toHaveLength(4 * frameBytes);
		expect([0, 1, 2, 3].map(index => [...stdout.subarray(index * frameBytes, index * frameBytes + 4)]))
			.toEqual([[255, 0, 0, 255], [255, 0, 0, 255], [0, 0, 255, 255], [0, 255, 0, 255]]);

		const warm = await fetch(overlay!.source.uri, {
			headers: { 'x-etv-offset-ms': String(step), 'x-etv-duration-ms': String(step) }, signal: AbortSignal.timeout(10_000),
		});
		expect(warm.ok).toBe(true);
		const opening = await sharp(Buffer.from(await warm.arrayBuffer())).raw().toBuffer();
		expect([...opening.subarray(0, 4)]).toEqual([0, 0, 255, 255]);
	}
	finally {
		releaseMotion(Buffer.alloc(0));
		raster.mockRestore();
		await canvas.close();
		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
}, 20_000);

it.each([
	{ readySegmentCount: CHANNEL_STARTUP_SEGMENTS.min, bufferedMs: 0 },
	{ readySegmentCount: CHANNEL_STARTUP_SEGMENTS.max, bufferedMs: 0 },
	{ readySegmentCount: CHANNEL_STARTUP_SEGMENTS.min, bufferedMs: 20_000 },
	{ readySegmentCount: CHANNEL_STARTUP_SEGMENTS.max, bufferedMs: 20_000 },
	{ readySegmentCount: CHANNEL_STARTUP_SEGMENTS.min, bufferedMs: 30_000 },
])(
	'paces resumed weather with $readySegmentCount startup segments and $bufferedMs ms already buffered',
	async ({ readySegmentCount, bufferedMs }) => {
		const offset = 45_000;
		const join = start + 3_600_000 + offset;
		const lead = Math.max(30_000, (readySegmentCount + 1) * ETV_HLS_SEGMENT_MS);
		const finish = join + 2 * lead;
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 160, height: 90 } }).video;
		const read = vi.fn(() => undefined);
		const canvas = await openGraphicsWeather({ revision: 0, warm: () => {}, read });
		const now = join - bufferedMs;
		const wall = vi.spyOn(Date, 'now').mockReturnValue(now);
		const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
		const wait = vi.spyOn(pacing, 'waitForCanvasFrame');
		const controller = new AbortController();
		try {
			const prepared = await canvas.layers({ ...layer, timing: { mode: 'always' } }, start, finish, video, undefined, 'ffprobe', undefined, readySegmentCount);
			const readings = canvas.resume(prepared!.canvases[0]!, join - start - offset, finish)!;
			const response = await fetch(readings.source.uri, { headers: { 'x-etv-offset-ms': String(offset) }, signal: controller.signal });
			expect(response.ok).toBe(true);
			await vi.waitFor(() => expect(wait).toHaveBeenCalled());
			expect(read).toHaveBeenCalledWith(layer.weather, join);
			expect(read).toHaveBeenLastCalledWith(layer.weather, now + lead);

			clock.mockReturnValue(1_000);
			await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith(layer.weather, now + lead + 1_000), { timeout: 3_000 });
			const signal = wait.mock.calls.at(-1)![1];
			expect(signal.aborted).toBe(false);
			controller.abort();
			await vi.waitFor(() => expect(signal.aborted).toBe(true));
		}
		finally {
			controller.abort();
			wait.mockRestore();
			clock.mockRestore();
			wall.mockRestore();
			await canvas.close();
		}
	},
);

it.each([false, true])('decodes separate readings and artwork across a condition change (seekable window %s)', async seekable => {
	const boundary = start + 1_000;
	const finish = boundary + 1_000;
	let useSnow = false;
	const canvas = await openGraphicsWeather({
		revision: 0,
		warm: () => {},
		read: (_weather, at) => {
			const snow = seekable ? useSnow : at >= boundary;
			const snapshot = observations(start, snow ? -4 : 12);
			snapshot.current!.value.condition = snow ? 'snow' : 'rain';
			return { snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires };
		},
	});
	const directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-weather-components-'));
	const raster = vi.spyOn(weatherArt, 'rasterWeather');
	try {
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 160, height: 90 } }).video;
		const { canvases } = (await canvas.layers({ ...layer, timing: { mode: 'always' } }, start, finish, video, undefined, 'ffprobe'))!;
		const [readings, artwork] = canvases;
		expect(canvases).toHaveLength(2);
		const { width, height } = readings!.source.probe_hint.video[0]!;
		const frameBytes = width * height * 4;
		const png = (background: string) => sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();
		const [red, blue, green, purple] = await Promise.all([png('#f00'), png('#00f'), png('#0f0'), png('#f0f')]);
		raster.mockImplementation(async (...[, view, , , , frame, , options]) => {
			const snow = view.tiles[0]?.readings?.condition === 'snow';
			if (options?.component === 'readings') {
				expect(frame).toBeNull();
				return snow ? blue : red;
			}
			expect(options?.artwork?.[0]?.name).toBe(weatherArtwork(snow ? 'snow' : 'rain', false));
			return snow ? purple : green;
		});

		/** Decode complete APNG frames on the same contract used by Next. */
		const decode = async (uri: string, name: string) => {
			const response = await fetch(uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(10_000) });
			expect(response.ok).toBe(true);
			const file = path.join(directory, name + '.apng');
			await writeFile(file, Buffer.from(await response.arrayBuffer()));
			const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
				'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
			], { encoding: 'buffer', timeout: 10_000, maxBuffer: 32 * frameBytes });
			return Array.from({ length: stdout.length / frameBytes }, (_, index) => stdout.subarray(index * frameBytes, index * frameBytes + 3).toString('hex'));
		};
		if (seekable) {
			const firstText = canvas.resume(readings!, 0, boundary, true)!;
			const firstArt = canvas.resume(artwork!, 0, boundary, true)!;
			expect(await decode(firstText.source.uri, 'first-text')).toEqual(['ff0000', 'ff0000']);
			// Next opens two graphics inputs independently. Both must use the first snapshot.
			useSnow = true;
			expect(await decode(firstArt.source.uri, 'first-art')).toEqual(Array(8).fill('00ff00'));
			const next = canvases.map(input => canvas.resume(input, boundary - start, finish, true)!);
			expect(await decode(next[0]!.source.uri, 'next-text')).toEqual(['0000ff', '0000ff']);
			expect(await decode(next[1]!.source.uri, 'next-art')).toEqual(Array(8).fill('ff00ff'));
		}
		else {
			const textColors = await decode(readings!.source.uri, 'live-text');
			const artColors = await decode(artwork!.source.uri, 'live-art');
			expect(textColors).toEqual(['ff0000', 'ff0000', '0000ff', '0000ff']);
			expect(artColors).toEqual([...Array(8).fill('00ff00'), ...Array(8).fill('ff00ff')]);
		}
	}
	finally {
		raster.mockRestore();
		await canvas.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 20_000);

it.each([false, true])('shares unavailable opening weather and picks up recovered conditions (seekable window %s)', async seekable => {
	const duration = 4 * weatherLoopFrameMs;
	const finish = start + 2 * duration;
	let snapshot: WeatherSnapshot | undefined;
	const canvas = await openGraphicsWeather({ revision: 0, warm: () => {}, read: () => snapshot && {
		snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires,
	} });
	const render = useFastWeatherRasters();
	try {
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 160, height: 90 } }).video;
		const { canvases } = (await canvas.layers({ ...layer, timing: { mode: 'always' } }, start, finish, video, undefined, 'ffprobe'))!;
		const inputs = seekable ? canvases.map(input => canvas.resume(input, 0, finish, true)!) : canvases;
		const consume = async (index: number, offset: number) => {
			const response = await fetch(inputs[index]!.source.uri, {
				headers: { 'x-etv-offset-ms': String(offset), 'x-etv-duration-ms': String(duration) }, signal: AbortSignal.timeout(5_000),
			});
			expect(response.ok).toBe(true);
			await response.arrayBuffer();
		};
		await consume(0, 0);
		snapshot = observations(start);
		await consume(1, 0);
		expect(render).not.toHaveBeenCalled();

		await consume(0, duration);
		await consume(1, duration);
		expect(render.mock.calls.filter(call => call[5] === null).map(call => [call[7]?.component, call[1].tiles[0]?.readings?.condition]))
			.toEqual([['readings', 'rain'], ['artwork', 'rain']]);
	}
	finally {
		render.mockRestore();
		await canvas.close();
	}
});

it.each(['sunrise', 'sunset'] as const)('switches Custom weather artwork at local %s in a held playout window', async event => {
	const location = { latitude: 47.469, longitude: -115.795 };
	const zone = 'America/Los_Angeles';
	const { [event]: transition } = solarDay('2026-03-08', zone, location);
	const boundary = Math.ceil(transition! / weatherLoopFrameMs) * weatherLoopFrameMs;
	const begin = boundary - 1_000;
	const finish = boundary + 1_000;
	const snapshot = { ...observations(begin), zone, localSolar: true as const };
	snapshot.current!.value.condition = 'partly-cloudy';
	delete snapshot.current!.value.daylight;
	const read = vi.fn(() => ({ snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires }));
	const canvas = await openGraphicsWeather({ revision: 0, warm: () => {}, read }, 'America/New_York');
	const render = useFastWeatherRasters();
	try {
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 160, height: 90 } }).video;
		const { canvases } = (await canvas.layers({ ...layer, timing: { mode: 'always' }, weather: { ...layer.weather, location } }, begin, finish, video, undefined, 'ffprobe'))!;
		const artwork = canvas.resume(canvases[1]!, 0, finish, true)!;
		const response = await fetch(artwork.source.uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(5_000) });
		expect(response.ok).toBe(true);
		await response.arrayBuffer();
		const posters = render.mock.calls.filter(call => call[5] === null).map(call => call[7]?.artwork?.[0]?.name);
		const dusk = event === 'sunset';
		expect(posters).toEqual([weatherArtwork('partly-cloudy', dusk), weatherArtwork('partly-cloudy', !dusk)]);
		expect(read).toHaveBeenCalledOnce();
	}
	finally {
		render.mockRestore();
		await canvas.close();
	}
});

it('updates computed Custom solar readings at local midnight using the held snapshot', async () => {
	const zone = 'America/Los_Angeles';
	const location = layer.weather.location;
	const midnight = Date.parse('2026-03-09T00:00:00-07:00');
	const begin = midnight - 1_000;
	const finish = midnight + 1_000;
	const snapshot = { ...observations(begin), zone, localSolar: true as const };
	const read = vi.fn(() => ({ snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires }));
	const canvas = await openGraphicsWeather({ revision: 0, warm: () => {}, read }, 'America/New_York');
	const render = useFastWeatherRasters();
	try {
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 160, height: 90 } }).video;
		const { canvases } = (await canvas.layers({ ...layer, timing: { mode: 'always' } }, begin, finish, video, undefined, 'ffprobe'))!;
		const readings = canvas.resume(canvases[0]!, 0, finish, true)!;
		const response = await fetch(readings.source.uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(5_000) });
		expect(response.ok).toBe(true);
		await response.arrayBuffer();
		const sunrise = render.mock.calls.map(call => call[1].tiles[0]?.readings?.sunrise);
		expect(sunrise).toEqual([begin, midnight].map(at => solarDay(weatherDate(at, zone), zone, location).sunrise));
		expect(read).toHaveBeenCalledOnce();
	}
	finally {
		render.mockRestore();
		await canvas.close();
	}
});

it('animates all four illustrations in a timed live forecast with independent readings', async () => {
	const conditions = ['partly-cloudy', 'snow', 'mixed', 'rain'] as const;
	const now = start;
	const finish = start + 3_000;
	const snapshot: WeatherSnapshot = { zone: 'UTC', fetchedAt: now, daily: {
		asOf: now, expires: finish + 60_000, attribution: '', value: conditions.map((condition, index) => ({
			date: weatherDate(now + index * 86_400_000, 'UTC'), high: 10, low: 5, condition, conditionLabel: condition, daylight: true,
		})),
	} };
	const hold = 2_000;
	const forecast: WeatherLayer = { ...layer, width: 100, height: 100, opacity: 100,
		timing: { mode: 'once', phase: 250, fade: 250, hold },
		weather: { ...layer.weather, layout: 'broadcast', fields: ['temperature'], presentation: { mode: 'forecast', start: 0, end: 3 } } };
	const canvas = await openGraphicsWeather({ revision: 0, warm: () => {}, read: () => ({
		snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.daily!.expires,
	}) });
	const directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-live-forecast-'));
	try {
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 480, height: 270 } }).video;
		const { canvases, interval } = (await canvas.layers(forecast, start, finish, video, undefined, 'ffprobe'))!;
		expect(canvases).toHaveLength(2);
		expect(interval).toBeUndefined();
		const [readings, artwork] = canvases;
		const { width, height } = artwork!.source.probe_hint.video[0]!;
		const demand = { start, finish, layer: forecast, size: { width, height }, components: true as const };
		for (let index = 0; index < conditions.length + canvases.length; index++) {
			await canvas.preparePosters([{ demand, at: start + 500 }], true, now);
		}

		const frameBytes = width * height * 4;
		const frames = async (uri: string, name: string) => {
			const response = await fetch(uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(10_000) });
			expect(response.ok).toBe(true);
			const file = path.join(directory, name + '.apng');
			await writeFile(file, Buffer.from(await response.arrayBuffer()));
			const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
				'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
			], { encoding: 'buffer', timeout: 10_000, maxBuffer: 32 * frameBytes });
			return Array.from({ length: stdout.length / frameBytes }, (_, index) => stdout.subarray(index * frameBytes, (index + 1) * frameBytes));
		};
		const [textFrames, artFrames] = await Promise.all([frames(readings!.source.uri, 'readings'), frames(artwork!.source.uri, 'artwork')]);
		for (const input of [textFrames, artFrames]) {
			expect(hasVisibleWeather(input[0]!)).toBe(false);
			expect(hasVisibleWeather(input.at(-1)!)).toBe(false);
		}
		// The fully opaque hold starts after the gap and two fade samples.
		const textHold = textFrames.slice(3, 7).filter(hasVisibleWeather);
		const artHold = artFrames.slice(3, 3 + hold / weatherLoopFrameMs).filter(hasVisibleWeather);
		expect(textHold.length).toBeGreaterThan(1);
		expect(textHold.every(frame => frame.equals(textHold[0]!))).toBe(true);
		expect(artHold.length).toBeGreaterThan(1);

		const view = weatherView(forecast.weather, snapshot, start)!;
		const placements = weatherArt.weatherArtworkLayout(forecast.weather, view, width, height, await loadWeatherArt(false));
		expect(placements).toHaveLength(conditions.length);
		for (const { left, top, size } of placements) {
			const x = Math.max(0, Math.floor(left));
			const finishX = Math.min(width, Math.ceil(left + size));
			const y = Math.max(0, Math.floor(top));
			const finishY = Math.min(height, Math.ceil(top + size));
			const first = artHold[0]!;
			expect(artHold.slice(1).some(frame => {
				for (let row = y; row < finishY; row++) {
					const from = (row * width + x) * 4;
					const through = (row * width + finishX) * 4;
					if (!frame.subarray(from, through).equals(first.subarray(from, through))) {
						return true;
					}
				}
				return false;
			})).toBe(true);
		}
	}
	finally {
		await canvas.close();
		await rm(directory, { recursive: true, force: true });
	}
}, 30_000);

it('decodes two weather appearances in the same item with transparency and new readings', async () => {
	const render = useFastWeatherRasters();
	const canvas = await openGraphicsWeather({
		revision: 0,
		warm: () => {},
		read: (_weather, at) => {
			const snapshot = observations(at, at < start + 1_500 ? -10 : 25);
			snapshot.current!.value.condition = null;
			return { snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: snapshot.current!.expires };
		},
	});
	let directory: string | undefined;
	try {
		directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-weather-render-'));
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 320, height: 240 } }).video;
		const overlay = await canvas.layer({ ...layer, weather: { ...layer.weather, fields: ['temperature'] } }, start, start + 2_750, video, undefined, 'ffprobe');
		expect(overlay).toBeTruthy();
		validateEtvDocument('playout', toEtvPlayout([{ type: 'local', id: 'weather', start: new Date(start).toISOString(), finish: new Date(start + 2_750).toISOString(),
			path: '/sample.mp4', inPointMs: null, outPointMs: null, graphics: [overlay!] }]));
		const response = await fetch(overlay!.source.uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(35_000) });
		expect(response.ok).toBe(true);
		const file = path.join(directory, 'weather.apng');
		await writeFile(file, Buffer.from(await response.arrayBuffer()));
		const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
			'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
		const { width, height } = overlay!.source.probe_hint.video[0]!;
		const length = width * height * 4;
		const first = stdout.subarray(2 * length, 3 * length);
		const second = stdout.subarray(11 * length, 12 * length);
		expect(hasVisibleWeather(stdout.subarray(0, length))).toBe(false);
		expect(hasVisibleWeather(first)).toBe(true);
		expect(hasVisibleWeather(second)).toBe(true);
		expect(first.equals(second)).toBe(false);
	}
	finally {
		render.mockRestore();
		await canvas.close();
		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
}, 50_000);

it('redraws a timed forecast from the same snapshot at local midnight', async () => {
	const zone = 'America/Los_Angeles';
	const midnight = Date.parse('2026-03-08T08:00:00Z');
	const begin = midnight - 500;
	const expires = midnight + 60_000;
	const snapshot: WeatherSnapshot = { zone, fetchedAt: begin, daily: {
		asOf: begin, expires, attribution: '', value: [begin, midnight].map((at, index) => ({
			date: weatherDate(at, zone), high: 10 + index * 10, low: 5, condition: null, conditionLabel: null, daylight: true,
		})),
	} };
	const read = vi.fn(() => ({ snapshot, stale: false, refreshMinutes: config.refreshMinutes, recheckAt: expires }));
	const canvas = await openGraphicsWeather({ revision: 0, warm: () => {}, read });
	const render = useFastWeatherRasters();
	let directory: string | undefined;
	try {
		const timed: WeatherLayer = { ...layer, timing: { mode: 'once', phase: 0, fade: 125, hold: 1500 },
			weather: { ...layer.weather, presentation: { mode: 'forecast', start: 0, end: 0 }, fields: ['temperature'] } };
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 320, height: 240 } }).video;
		const finish = begin + 1750;
		const overlay = await canvas.layer(timed, begin, finish, video, undefined, 'ffprobe');
		const { width, height, frame_rate } = overlay!.source.probe_hint.video[0]!;
		await canvas.preparePosters([{ demand: { layer: timed, start: begin, finish, size: { width, height } }, at: begin + 125 }], true, begin);
		expect(render).toHaveBeenCalledOnce();
		const response = await fetch(overlay!.source.uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(15_000) });
		expect(response.ok).toBe(true);

		directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-weather-midnight-'));
		const file = path.join(directory, 'midnight.apng');
		await writeFile(file, Buffer.from(await response.arrayBuffer()));
		const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
			'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });

		const [numerator, denominator] = frame_rate.split('/').map(Number);
		const firstNewDay = (midnight - begin) * numerator! / (1000 * denominator!);
		const frameBytes = width * height * 4;
		const before = stdout.subarray((firstNewDay - 1) * frameBytes, firstNewDay * frameBytes);
		const after = stdout.subarray(firstNewDay * frameBytes, (firstNewDay + 1) * frameBytes);
		expect(hasVisibleWeather(before)).toBe(true);
		expect(hasVisibleWeather(after)).toBe(true);
		expect(before.equals(after)).toBe(false);
		expect(read).toHaveBeenCalledTimes(2);
	}
	finally {
		render.mockRestore();
		await canvas.close();
		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
}, 30_000);

it.each([{ fade: 100, hold: 200 }, { fade: 150, hold: 201 }])('decodes the full short hold on a large canvas ($fade ms ramps)', async ({ fade, hold }) => {
	const canvas = await openGraphicsWeather();
	const render = useFastWeatherRasters();
	let directory: string | undefined;
	try {
		directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-short-weather-'));
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 1280, height: 800 } }).video;
		const opacity = 3;
		const overlay = await canvas.layer({ ...layer, width: 100, height: 100, opacity,
			timing: { mode: 'once', phase: 0, fade, hold },
			weather: { ...layer.weather, unavailable: 'message' },
		}, start, start + hold + 2 * fade + 100, video, undefined, 'ffprobe');
		const response = await fetch(overlay!.source.uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(15_000) });
		expect(response.ok).toBe(true);
		const file = path.join(directory, 'short.apng');
		await writeFile(file, Buffer.from(await response.arrayBuffer()));
		const crop = { width: 96, height: 40 };
		const frameBytes = crop.width * crop.height * 4;
		const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
			'-v', 'error', '-i', file, '-vf', `crop=${crop.width}:${crop.height}`, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 10_000, maxBuffer: 512 * 1024 });
		const { stdout: timing } = await runGraphicsProcess('ffprobe', [
			'-v', 'error', '-show_entries', 'frame=pts_time', '-of', 'json', file,
		], { timeout: 10_000, maxBuffer: 8192 });
		const times = (JSON.parse(timing).frames as Array<{ pts_time: string }>).map(frame => Math.round(Number(frame.pts_time) * 1000));
		const alphas = Array.from({ length: stdout.length / frameBytes }, (_, frame) => {
			const pixels = stdout.subarray(frame * frameBytes, (frame + 1) * frameBytes);
			return pixels.reduce((maximum, value, index) => index % 4 === 3 ? Math.max(maximum, value) : maximum, 0);
		});
		expect(alphas[0]).toBe(0);
		const holdFrame = times.indexOf(fade);
		expect(holdFrame).toBeGreaterThan(0);
		expect(times[holdFrame + 1]).toBe(fade + hold);
		expect(alphas[holdFrame]).toBeGreaterThanOrEqual(Math.floor(255 * opacity / 100));
		expect(Math.max(...alphas)).toBeLessThanOrEqual(Math.ceil(255 * opacity / 100));
		expect(alphas.at(-1)).toBe(0);
	}
	finally {
		render.mockRestore();
		await canvas.close();
		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
}, 30_000);

it.each(['hide', 'message', 'last-known'] as const)('applies %s when readings become stale during one appearance', async unavailable => {
	const freshUntil = start + config.refreshMinutes * 60_000;
	const snapshot = observations(start);
	snapshot.current!.expires = freshUntil + 1_000;
	snapshot.current!.value.condition = null;
	const provider = new WeatherKit();
	vi.spyOn(provider, 'fetch').mockResolvedValue(snapshot);
	const diagnostic = vi.fn();
	const coordinator = new WeatherDemandCoordinator(
		{ active: () => ({ refreshMinutes: config.refreshMinutes, fetch: (location, signal) => provider.fetch(config, location, signal) }), available: () => true },
		() => start,
		diagnostic,
	);
	const canvas = await openGraphicsWeather(coordinator);
	const render = useFastWeatherRasters();
	let directory: string | undefined;
	try {
		const begin = freshUntil - 500;
		const finish = begin + 2_250;
		const timed: WeatherLayer = { ...layer, timing: { mode: 'once', phase: 0, fade: 125, hold: 2_000 },
			weather: { ...layer.weather, fields: ['temperature'], unavailable } };
		coordinator.warm({ start: begin, finish, layer: timed }, begin);
		await vi.waitFor(() => expect(coordinator.read(timed.weather, begin)).toBeDefined());

		directory = await mkdtemp(path.join(os.tmpdir(), 'moirai-weather-freshness-'));
		const video = channelCreateSchema.parse({ number: '1', name: 'Weather', video: { width: 320, height: 240 } }).video;
		const overlay = await canvas.layer(timed, begin, finish, video, undefined, 'ffprobe');
		const response = await fetch(overlay!.source.uri, { headers: { 'x-etv-offset-ms': '0' }, signal: AbortSignal.timeout(15_000) });
		expect(response.ok).toBe(true);
		const file = path.join(directory, 'freshness.apng');
		await writeFile(file, Buffer.from(await response.arrayBuffer()));
		if (unavailable === 'last-known') {
			expect(diagnostic).not.toHaveBeenCalled();
		}
		else {
			expect(diagnostic).toHaveBeenCalledOnce();
			expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({
				reason: 'refresh-interval-elapsed', frameAt: freshUntil, cachedExpiresAt: freshUntil + 1_000,
			}));
		}
		const { stdout } = await runGraphicsProcess(process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg', [
			'-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
		], { encoding: 'buffer', timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });

		const { width, height } = overlay!.source.probe_hint.video[0]!;
		const length = width * height * 4;
		const frame = (index: number) => stdout.subarray(index * length, (index + 1) * length);
		const fresh = frame(3);
		const stale = frame(4);
		const expired = frame(12);
		expect(hasVisibleWeather(fresh)).toBe(true);
		switch (unavailable) {
			case 'hide':
				expect(hasVisibleWeather(stale)).toBe(false);
				expect(hasVisibleWeather(expired)).toBe(false);
				break;
			case 'message':
				expect(hasVisibleWeather(stale)).toBe(true);
				expect(fresh.equals(stale)).toBe(false);
				expect(stale.equals(expired)).toBe(true);
				break;
			case 'last-known':
				// The label appears when the observation's age reaches the configured interval.
				expect(hasVisibleWeather(stale)).toBe(true);
				expect(fresh.equals(stale)).toBe(false);
				expect(stale.equals(expired)).toBe(true);
				break;
		}
	}
	finally {
		render.mockRestore();
		coordinator.close();
		await canvas.close();
		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
}, 30_000);
