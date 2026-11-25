import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { broadcastDaylightHours, WEATHER_LAST_KNOWN_MS, weatherReadingsSchema, weatherSourceSaveSchema, weatherView, type WeatherSourceConfig } from '@moirai/shared';
import { createDatabase } from '@server/db/index.js';
import { GraphicsRepository } from '@server/repository/graphics.js';
import { WeatherSourceRepository } from '@server/repository/weather-sources.js';
import { WeatherRegistry } from '@server/weather/registry.js';
import { NOAA_RETRY_MS, NoaaWeather } from '@server/weather/noaa.js';
import { fetchCustomWeather } from '@server/weather/custom.js';
import { solarDay } from '@server/weather/solar.js';
import * as externalHttp from '@server/media/external-media-http.js';
import { WeatherDemandCoordinator, type WeatherLayer } from '@server/weather/demand.js';
import { graphicsExamples } from '@server/graphics/examples.js';
import { parse, stringify } from 'yaml';
import { customWeatherStarterScript } from '@web/weather-sources';

const noon = Date.parse('2026-11-22T20:00:00Z');
const coordinates = { latitude: 37.323, longitude: -122.032 };
const noaa = { name: 'Bay Area', type: 'noaa', refreshMinutes: 10, contact: 'weather@example.com' } as const;
const custom = { name: 'Local station', type: 'custom', refreshMinutes: 5, endpoint: 'https://weather.example/{latitude}/{longitude}',
	allowLan: false, requiresHeaders: true, script: 'function parseCurrent(text) { return { readings: JSON.parse(text) }; }' } as const;

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it('persists stable named sources, reopens without secrets, and protects Graphics references', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	const store = new WeatherSourceRepository(database.db);
	const registry = new WeatherRegistry(store);
	try {
		const { config } = weatherSourceSaveSchema.parse({ config: {
			type: 'weatherkit', name: 'Apple Forecast', teamId: 'ABCDE12345', keyId: 'FGHIJ67890', serviceId: 'org.moirai.weather',
		} });
		const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
		const apple = await registry.save({ config, credentials: { privateKey: pem } });
		const nws = await registry.save({ config: noaa });
		await expect(registry.save({ config: { ...noaa, name: 'bay area' } })).rejects.toThrow(/name already exists/);
		await expect(registry.save({ config }, nws.id)).rejects.toThrow(/type/);
		expect(JSON.stringify(registry.list())).not.toContain(pem);
		expect(JSON.stringify(registry.detail(apple.id))).not.toContain(pem);
		expect(registry.active(apple.id)).toBeDefined();

		const graphics = new GraphicsRepository(database.db);
		const document = parse(graphicsExamples[6]!.yaml);
		const weather = document.layers.find((layer: WeatherLayer) => layer.kind === 'weather');
		expect(weather.weather.source).toBe('mock');
		weather.weather.source = apple.id;
		const preset = graphics.save({ name: 'Local Forecast', yaml: stringify(document) });
		await expect(registry.delete(apple.id)).rejects.toThrow(/Local Forecast/);
		await registry.save({ config: { ...config, name: 'Renamed Apple Forecast' } }, apple.id);
		expect(registry.active(apple.id)).toBeDefined();
		expect(new WeatherRegistry(store).detail(apple.id)).toMatchObject({ name: 'Renamed Apple Forecast', hasCredentials: true });
		graphics.delete(preset.id);
		await registry.delete(apple.id);
		expect(registry.active(apple.id)).toBeUndefined();
		expect(() => graphics.save({ name: 'Broken Forecast', yaml: stringify(document) })).toThrow(/missing weather source/);
	}
	finally {
		registry.close();
		database.close();
	}
});

it('keeps private Custom headers for the same origin only and marks restored credentials as unavailable', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	const store = new WeatherSourceRepository(database.db);
	const registry = new WeatherRegistry(store);
	try {
		const saved = await registry.save({ config: custom, credentials: { headers: { 'X-Api-Key': 'fixture-secret' } } });
		expect(saved).toMatchObject({ status: 'available', hasCredentials: true });
		expect(JSON.stringify(saved)).not.toContain('fixture-secret');
		await registry.save({ config: { ...custom, endpoint: 'https://weather.example/changed' } }, saved.id);
		await expect(registry.save({ config: { ...custom, endpoint: 'https://different.example/changed' } }, saved.id)).rejects.toThrow(/credentials/);
		database.sqlite.prepare('UPDATE weather_sources SET credentials = NULL WHERE id = ?').run(saved.id);
		const restored = new WeatherRegistry(store);
		expect(restored.detail(saved.id)).toMatchObject({ status: 'needs-credentials', hasCredentials: false });
		expect(restored.active(saved.id)).toBeUndefined();
		await restored.save({ config: { ...custom, requiresHeaders: false }, credentials: { headers: {} } }, saved.id);
		expect(restored.available(saved.id)).toBe(true);
		restored.close();
	}
	finally {
		registry.close();
		database.close();
	}
});

it('keeps same-coordinate snapshots isolated by source during invalidation', async () => {
	const document = parse(graphicsExamples[6]!.yaml);
	const original = document.layers.find((layer: WeatherLayer) => layer.kind === 'weather') as WeatherLayer;
	const ids = ['source-a', 'source-b'];
	const [a, b] = ids.map(source => ({ ...original, weather: { ...original.weather, source } })) as [WeatherLayer, WeatherLayer];
	const fetched: string[] = [];
	const coordinator = new WeatherDemandCoordinator({
		available: id => ids.includes(id) || id === 'mock',
		active: id => ids.includes(id) ? {
			refreshMinutes: 60,
			fetch: async () => {
				fetched.push(id);
				return { fetchedAt: noon, zone: 'UTC', current: { expires: noon + 180_000, asOf: noon, attribution: '',
					value: { temperature: id === ids[0] ? 1 : 2, condition: null, conditionLabel: null, daylight: true } } };
			},
		} : undefined,
	}, () => noon);
	try {
		coordinator.replace('channel-a', [a, original].map(layer => ({ start: noon, finish: noon + 120_000, layer })));
		coordinator.replace('channel-b', [{ start: noon, finish: noon + 120_000, layer: b }]);
		await vi.waitFor(() => expect(coordinator.read(b.weather, noon)).toBeDefined());
		expect(coordinator.channelsUsingSource(ids[0]!)).toEqual(['channel-a']);
		expect(coordinator.read(a.weather, noon)?.snapshot.current?.value.temperature).toBe(1);
		coordinator.invalidate(ids[0]!);
		expect(coordinator.read(b.weather, noon)?.snapshot.current?.value.temperature).toBe(2);
		await vi.waitFor(() => expect(fetched).toEqual(['source-a', 'source-b', 'source-a']));
	}
	finally {
		coordinator.close();
	}
});

it('discovers NOAA grids, picks a usable station, and pairs forecast highs and lows on local dates', async () => {
	vi.spyOn(Date, 'now').mockReturnValue(noon);
	const calls: string[] = [];
	const provider = new NoaaWeather(async (input, options) => {
		const url = new URL(String(input));
		calls.push(url.pathname);
		expect(url.origin).toBe('https://api.weather.gov');
		expect(new Headers(options?.headers).get('User-Agent')).toContain(noaa.contact);
		switch (url.pathname) {
			case '/points/37.323,-122.032':
				return Response.json({ properties: { gridId: 'MTR', gridX: 100, gridY: 104, timeZone: 'America/Los_Angeles',
					observationStations: 'https://api.weather.gov/gridpoints/MTR/100,104/stations' } });
			case '/gridpoints/MTR/100,104/stations':
				return Response.json({ features: ['FIRST', 'SECOND'].map(stationIdentifier => ({ properties: { stationIdentifier } })) });
			case '/stations/FIRST/observations/latest':
				return new Response(null, { status: 404 });
			case '/stations/SECOND/observations/latest':
				return Response.json({ properties: { timestamp: new Date(noon).toISOString(), textDescription: 'Light Rain',
					temperature: { value: 0, unitCode: 'wmoUnit:degC' }, windDirection: { value: 225, unitCode: 'wmoUnit:degree_(angle)' }, windSpeed: { value: 5, unitCode: 'wmoUnit:m_s-1' } } });
			case '/gridpoints/MTR/100,104/forecast':
				return Response.json({ properties: { periods: [
					{ startTime: '2026-11-22T12:00:00-08:00', isDaytime: true, temperature: 50, temperatureUnit: 'F',
						windSpeed: '5 to 10 mph', shortForecast: 'Partly Sunny', icon: null },
					{ startTime: '2026-11-22T19:00:00-08:00', isDaytime: false, temperature: 32, temperatureUnit: 'F',
						windSpeed: '15 mph', shortForecast: 'Clear', icon: null },
				] } });
			default:
				throw new Error('Unexpected request');
		}
	});
	const snapshot = await provider.fetch(noaa, coordinates, AbortSignal.timeout(1000));
	expect(snapshot.current?.value).toMatchObject({ temperature: 0, wind: 18, windDirection: 225, condition: 'rain', daylight: true });
	expect(snapshot.current!.value.sunrise).toBeLessThan(noon);
	expect(snapshot.current!.value.sunset).toBeGreaterThan(noon);
	expect(snapshot.daily?.value).toMatchObject([{ date: '2026-11-22', high: 10, low: 0, wind: 15 * 1.609344, daylight: true }]);
	await provider.fetch(noaa, coordinates, AbortSignal.timeout(1000));
	expect(calls.filter(call => call.startsWith('/points/'))).toHaveLength(1);
	expect(calls.filter(call => call.endsWith('/stations'))).toHaveLength(1);
});

it('honors NOAA retry guidance when only one product is available', async () => {
	vi.spyOn(Date, 'now').mockReturnValue(noon);
	const provider = new NoaaWeather(async input => String(input).includes('/forecast')
		? new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
		: Response.json({ properties: { timestamp: new Date(noon).toISOString(), textDescription: 'Clear' } }));
	const snapshot = await provider.fetch({ ...noaa, grid: 'MTR/100,104', station: 'KOAK' }, coordinates, AbortSignal.timeout(2000));
	expect(snapshot.current?.value.condition).toBe('clear');
	expect(snapshot.daily).toBeUndefined();
	expect(snapshot.retryAfterMs).toBe(90_000);
	expect(snapshot.productStatus?.daily).toBe(429);
	expect(snapshot.retryAfterMs).toBeGreaterThanOrEqual(NOAA_RETRY_MS);
});

it.each([
	['Smoke', 'smoke', 'smoky'],
	['Blowing Dust', 'dust', 'blowing-dust'],
	['Mostly Sunny', 'wind_few', 'windy'],
	['Hurricane Force Winds', 'wind_ovc', 'windy'],
	['Heavy Rain', 'hurricane', 'hurricane'],
	['Thunderstorms with Hail', 'tsra', 'hail'],
	['Sunny', 'hot', 'extreme-heat'],
	['Clear', 'cold', 'extreme-cold'],
] as const)('selects NOAA artwork from %s and the %s icon', async (textDescription, slug, condition) => {
	vi.spyOn(Date, 'now').mockReturnValue(noon);
	const provider = new NoaaWeather(async input => String(input).endsWith('/observations/latest')
		? Response.json({ properties: { timestamp: new Date(noon).toISOString(), textDescription,
			icon: 'https://api.weather.gov/icons/land/day/' + slug + '?size=medium' } })
		: new Response(null, { status: 404 }));
	const snapshot = await provider.fetch({ ...noaa, grid: 'MTR/100,104', station: 'KOAK' }, coordinates, AbortSignal.timeout(2000));
	expect(snapshot.current?.value).toMatchObject({ condition, conditionLabel: textDescription });
});

it('runs a networkless parser on a bounded response with private headers and keeps valid partial results', async () => {
	const mockRequest = vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => ({
		url, response: Object.assign(Readable.from([Buffer.from('{"temperature":7}')]), { statusCode: 200 }) as never, privateOrigin: null,
	}));
	const config: Extract<WeatherSourceConfig, { type: 'custom' }> = {
		...custom, script: `function parseCurrent(text, context) {
			return { readings: { temperature: JSON.parse(text).temperature + context.latitude, daylight: typeof http !== 'object' } };
		}
		function parseDaily() { while (true) {} }`,
	};
	const headers = { Authorization: 'Bearer fixture-secret' };
	const result = await fetchCustomWeather(config, headers, coordinates, AbortSignal.timeout(4_000));
	expect(mockRequest.mock.calls[0]?.[0].href).toBe('https://weather.example/37.323/-122.032');
	expect(mockRequest.mock.calls[0]?.[1]).toBeNull();
	expect(mockRequest.mock.calls[0]?.[4]).toMatchObject({ headers });
	expect(result.current?.value).toMatchObject({ temperature: 44.323, daylight: true });
	expect(result.daily).toBeUndefined();
});

it('normalizes every supported reading and both product timestamps with the Custom starter script', async () => {
	vi.spyOn(Date, 'now').mockReturnValue(noon);
	const readings = {
		condition: 'rain', conditionLabel: 'Light rain', daylight: false,
		temperature: 6, feelsLike: 3, high: 9, low: 1, humidity: 0.8, pressure: 1014, visibility: 8_000,
		wind: 12, windDirection: 225, gust: 22, rate: 0.4, amount: 3.2, chance: 0.7, precipitationType: 'Rain',
		rainAmount: 3.2, snowAmount: 7, rainRate: 0.2, snowRate: 0.1,
		sunrise: noon - 3_600_000, sunset: noon + 3_600_000,
	};
	const current = { ...readings, asOf: noon - 60_000, expiresAt: noon + 2 * WEATHER_LAST_KNOWN_MS };
	const day = { ...readings, date: '2026-11-22', daylight: true };
	const daily = { days: [day], asOf: noon - 30_000, expiresAt: noon + 120_000 };
	const body = Buffer.from(JSON.stringify({ current, daily }));
	vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => ({
		url, response: Object.assign(Readable.from([body]), { statusCode: 200 }) as never, privateOrigin: null,
	}));

	const result = await fetchCustomWeather({ ...custom, script: customWeatherStarterScript }, undefined, coordinates, AbortSignal.timeout(8_000));
	expect(result.current).toMatchObject({ value: readings, asOf: current.asOf, expires: current.expiresAt });
	expect(result.daily).toMatchObject({ value: [day], asOf: daily.asOf, expires: daily.expiresAt });
	expect(Object.keys(result.current!.value).sort()).toEqual(Object.keys(weatherReadingsSchema.shape).sort());
}, 12_000);

it('uses the broadcast clock without a solar lookup and preserves explicit Custom flags', async () => {
	const broadcastZone = 'America/New_York';
	const evening = Date.parse('2026-11-22T00:00:00-05:00') + broadcastDaylightHours.end * 3_600_000;
	vi.spyOn(Date, 'now').mockReturnValue(evening - 60_000);
	const day = { condition: 'partly-cloudy', temperature: 4, date: '2026-11-22', sunrise: noon - 3_600_000, sunset: evening + 3_600_000 };
	const current = { condition: day.condition, temperature: day.temperature };
	const body = Buffer.from(JSON.stringify({ current, daily: { days: [day, { ...day, date: '2026-11-23', daylight: true }] } }));
	vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => ({
		url, response: Object.assign(Readable.from([body]), { statusCode: 200 }) as never, privateOrigin: null,
	}));
	const snapshot = await fetchCustomWeather({ ...custom, script: customWeatherStarterScript }, undefined, coordinates, AbortSignal.timeout(8_000));
	const weather: Parameters<typeof weatherView>[0] = { source: 'fixture', location: coordinates, units: 'metric',
		fields: ['temperature'], unavailable: 'hide', presentation: { mode: 'current' } };
	const forecast = { ...weather, presentation: { mode: 'forecast', start: 0, end: 1 } as const };
	expect(snapshot.zone).not.toBe(broadcastZone);
	expect(weatherView(weather, snapshot, evening - 1, false, broadcastZone)?.tiles[0]?.readings).toMatchObject({ ...current, daylight: true });
	expect(weatherView(weather, snapshot, evening, false, broadcastZone)?.tiles[0]?.readings).toMatchObject({ ...current, daylight: false });
	expect(weatherView(forecast, snapshot, evening, false, broadcastZone)?.tiles.map(tile => tile.readings?.daylight))
		.toEqual([false, true]);
	const solar = (date: string) => solarDay(date, snapshot.zone, coordinates);
	snapshot.current!.value.daylight = true;
	expect(weatherView(weather, snapshot, evening + 3 * 3_600_000, false, broadcastZone, undefined, solar)?.tiles[0]?.readings?.daylight).toBe(true);
	snapshot.current!.value.daylight = false;
	expect(weatherView(weather, snapshot, evening - 1, false, broadcastZone, undefined, solar)?.tiles[0]?.readings?.daylight).toBe(false);
}, 12_000);

it('fills missing Custom solar readings for current conditions and dated forecasts in Test Connection', async () => {
	vi.spyOn(Date, 'now').mockReturnValue(noon);
	const suppliedSunrise = Date.parse('2026-11-23T15:10Z');
	const body = Buffer.from(JSON.stringify({
		current: { temperature: 5 }, daily: { days: [
			{ date: '2026-11-22', high: 10 }, { date: '2026-11-23', high: 12, sunrise: suppliedSunrise },
		] },
	}));
	vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => ({
		url, response: Object.assign(Readable.from([body]), { statusCode: 200 }) as never, privateOrigin: null,
	}));
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	const registry = new WeatherRegistry(new WeatherSourceRepository(database.db));
	try {
		const draft = weatherSourceSaveSchema.parse({ config: { ...custom, requiresHeaders: false, script: customWeatherStarterScript } });
		const result = await registry.test({ ...draft, location: coordinates }, AbortSignal.timeout(8_000));
		expect(result.zone).toBe('America/Los_Angeles');
		expect(result.current?.sunrise).toBeGreaterThan(Date.parse('2026-11-22T14:00Z'));
		expect(result.current?.sunrise).toBeLessThan(Date.parse('2026-11-22T15:30Z'));
		expect(result.current?.sunset).toBeGreaterThan(Date.parse('2026-11-23T00:00Z'));
		expect(result.current?.sunset).toBeLessThan(Date.parse('2026-11-23T01:30Z'));
		expect(result.daily?.[0]).toMatchObject({ sunrise: result.current?.sunrise, sunset: result.current?.sunset });
		expect(result.daily?.[1]).toMatchObject({ sunrise: suppliedSunrise });
		expect(result.daily?.[1]?.sunset).toBeGreaterThan(Date.parse('2026-11-24T00:00Z'));
	}
	finally {
		registry.close();
		database.close();
	}
}, 12_000);

it.each([['2026-06-21', true], ['2026-12-21', false]] as const)('resolves polar lighting on %s without inventing solar times', (date, daylightAtStart) => {
	const result = solarDay(date, 'Arctic/Longyearbyen', { latitude: 78.22, longitude: 15.65 });
	expect(result.sunrise).toBeUndefined();
	expect(result.sunset).toBeUndefined();
	expect(result.daylightAtStart).toBe(daylightAtStart);
});
