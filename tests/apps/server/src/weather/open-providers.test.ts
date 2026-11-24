import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { formatWeatherPrecipitation, formatWeatherReading, weatherGraphicSvg, weatherSourceSaveSchema, weatherView, type WeatherPresentation } from '@moirai/shared';
import { createDatabase } from '@server/db/index.js';
import { WeatherSourceRepository } from '@server/repository/weather-sources.js';
import { OpenMeteo } from '@server/weather/open-meteo.js';
import { OpenWeatherMap } from '@server/weather/openweathermap.js';
import { WeatherRegistry } from '@server/weather/registry.js';

const now = Date.parse('2026-10-31T17:00:00Z');
const zone = 'America/Los_Angeles';
const location = { latitude: 37.323, longitude: -122.032 };
const epoch = (date: string) => Date.parse(date) / 1_000;
const midnight = epoch('2026-10-31T07:00:00Z');
const forecastTimes = Array.from({ length: 8 }, (_, index) => midnight + index * 86_400);
const signal = new AbortController().signal;
const presentation: WeatherPresentation = { source: 'mock', location, units: 'imperial', presentation: { mode: 'current' },
	fields: ['conditions', 'temperature', 'sunrise', 'sunset'], unavailable: 'hide' };

const meteoFixture = {
	timezone: zone, utc_offset_seconds: -25_200,
	current: { time: now / 1_000, interval: 900, is_day: 1, weather_code: 66, temperature_2m: 0, apparent_temperature: -4,
		relative_humidity_2m: 58, pressure_msl: 1008, visibility: 10_000, wind_speed_10m: 12, wind_direction_10m: 0,
		wind_gusts_10m: 24, precipitation: 0.25, rain: 0.1, showers: 0.15, snowfall: 0.5 },
	daily: { time: forecastTimes, temperature_2m_max: forecastTimes.map(() => 18), temperature_2m_min: forecastTimes.map(() => 3),
		weather_code: [2, 95, 45, 0, 3, 63, 75, 67], precipitation_probability_max: [0, 25, 50, null, 0, 100, 70, 50],
		rain_sum: [1], showers_sum: [2], snowfall_sum: [4],
		sunrise: [epoch('2026-10-31T14:00:00Z'), epoch('2026-11-01T15:00:00Z')],
		sunset: [epoch('2026-11-01T00:00:00Z'), epoch('2026-11-02T01:00:00Z')] },
};
const openObservation = { dt: now / 1_000, temp: 12, feels_like: 10, humidity: 85, pressure: 1003, visibility: 9_500,
	wind_speed: 5, wind_gust: 0, wind_deg: 90, rain: { '1h': 1 }, snow: { '1h': 0.4 },
	sunrise: epoch('2026-10-31T14:00:00Z'), sunset: epoch('2026-11-01T00:00:00Z'), weather: [{ id: 616, description: 'rain and snow', icon: '13d' }] };
const openDays = forecastTimes.map((time, index) => ({ dt: time + 43_200, temp: { min: 4, max: 12 }, wind_speed: 10, pop: 0,
	rain: 1, snow: 2, weather: [{ id: 616, description: 'rain and snow', icon: '13d' }],
	sunrise: index === 7 ? undefined : time + (index ? 28_800 : 25_200), sunset: index === 7 ? undefined : time + 61_200 }));

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it('fetches Open-Meteo public and commercial forecasts and keeps local dates across a DST change', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(meteoFixture));
	const provider = new OpenMeteo(request);
	const snapshot = await provider.fetch(undefined, location, signal);
	await provider.fetch('example-metered-key', location, signal);
	const [publicUrl, commercialUrl] = request.mock.calls.map(([url]) => new URL(String(url)));
	expect(publicUrl?.host).toBe('api.open-meteo.com');
	expect(publicUrl?.searchParams.has('apikey')).toBe(false);
	expect(publicUrl?.searchParams.get('forecast_days')).toBe('8');
	expect(publicUrl?.searchParams.get('timeformat')).toBe('unixtime');
	expect(commercialUrl?.host).toBe('customer-api.open-meteo.com');
	expect(commercialUrl?.searchParams.get('apikey')).toBe('example-metered-key');
	expect(snapshot.zone).toBe(zone);
	expect(snapshot.current?.value).toMatchObject({ temperature: 0, feelsLike: -4, humidity: 0.58, condition: 'mixed',
		windDirection: 0, rate: 1, sunrise: Date.parse('2026-10-31T14:00:00Z'), sunset: Date.parse('2026-11-01T00:00:00Z') });
	expect(snapshot.daily?.value.map(day => day.date)).toEqual([
		'2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07',
	]);
	const view = weatherView({ ...presentation, presentation: { mode: 'forecast', start: 0, end: 7 } }, snapshot, now, false, 'America/New_York');
	expect(view?.tiles).toHaveLength(8);
	expect(formatWeatherReading('sunrise', view!.tiles[1]!.readings, 'imperial', zone, view?.showSolarTimeZone)).toMatch(/7:00\s*AM PST/u);
	expect(view?.tiles[7]?.readings?.sunrise).toBeUndefined();
	expect(snapshot.current?.value).toMatchObject({ rainAmount: 0.25, snowAmount: 5, rainRate: 1, snowRate: 20 });
	expect(snapshot.daily?.value[0]).toMatchObject({ rainAmount: 3, snowAmount: 40 });
	expect(publicUrl?.searchParams.get('current')?.split(',')).toEqual(expect.arrayContaining(['rain', 'showers', 'snowfall']));
	expect(publicUrl?.searchParams.get('daily')?.split(',')).toEqual(expect.arrayContaining(['rain_sum', 'showers_sum', 'snowfall_sum']));
	const current = weatherView(presentation, snapshot, now)!;
	const render = (settings: WeatherPresentation) => weatherGraphicSvg(settings, current, 800, 400, () => undefined);
	expect(render(presentation)).toContain('href="https://open-meteo.com/en/license"');
	expect(render({ ...presentation, showAttributionLink: false })).not.toContain('open-meteo.com');
});

it('normalizes OpenWeather One Call 4.0 and renders the official logo and link independently', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	const request = vi.fn<typeof fetch>().mockImplementation(async input => Response.json({ timezone: zone,
		data: String(input).includes('/timeline/') ? openDays : [openObservation], next: 'https://other.example/?appid=secret' }));
	const snapshot = await new OpenWeatherMap(request).fetch('example-weather-key', location, signal);
	const urls = request.mock.calls.map(([url]) => new URL(String(url)));
	expect(urls.map(url => url.pathname)).toEqual(['/data/4.0/onecall/current', '/data/4.0/onecall/timeline/1day']);
	expect(urls[1]?.searchParams.get('start')).toBe(String(midnight));
	expect(urls[0]?.searchParams.get('units')).toBe('metric');
	expect(request.mock.calls.every(([, options]) => options?.redirect === 'error')).toBe(true);
	expect(snapshot.current?.value).toMatchObject({ temperature: 12, humidity: 0.85, wind: 18, gust: 0,
		rainRate: 1, snowRate: 0.4, precipitationType: 'Mixed', sunrise: openObservation.sunrise * 1_000, sunset: openObservation.sunset * 1_000 });
	expect(snapshot.daily?.value).toHaveLength(8);
	expect(snapshot.daily?.value[0]).toMatchObject({ date: '2026-10-31', high: 12, low: 4, wind: 36, rainAmount: 1, snowAmount: 2, chance: 0 });
	expect(snapshot.daily?.value[7]).toMatchObject({ date: '2026-11-07', sunrise: undefined, sunset: undefined });
	expect(snapshot.logo).toMatch(/^data:image\/png;base64,/u);
	const view = weatherView(presentation, snapshot, now)!;
	const render = (settings: WeatherPresentation) => weatherGraphicSvg(settings, view, 800, 400, () => undefined);
	expect(render(presentation)).toContain(snapshot.logo!);
	expect(render(presentation)).toContain('href="https://openweathermap.org/"');
	expect(render({ ...presentation, showAttributionLink: false })).toContain(snapshot.logo!);
	expect(render({ ...presentation, showAttributionLink: false })).not.toContain('https://openweathermap.org/');
	expect(render({ ...presentation, showAttributionLogo: false })).toContain('href="https://openweathermap.org/"');
	expect(render({ ...presentation, showAttributionLogo: false })).not.toContain(snapshot.logo!);
});

it('preserves OpenWeather forecast precipitation rates alongside separate totals', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	const days = [
		{ ...openDays[0], rain: { '1h': 1.5 }, snow: { '1h': 2.5 }, weather: undefined },
		{ ...openDays[1], rain: 15, snow: { '1h': 2.5 } },
		{ ...openDays[2], rain: { '1h': 0 }, snow: { '1h': -1 } },
	];
	const provider = new OpenWeatherMap(async input => Response.json({ timezone: zone,
		data: String(input).includes('/timeline/') ? days : [openObservation] }));
	const snapshot = await provider.fetch('example-weather-key', location, signal);
	const [rates, mixed, zero] = snapshot.daily!.value;
	expect(rates).toMatchObject({ rainRate: 1.5, snowRate: 2.5, precipitationType: 'Mixed' });
	expect(rates?.rainAmount).toBeUndefined();
	expect(rates?.snowAmount).toBeUndefined();
	expect(formatWeatherPrecipitation(rates!, 'metric', 'forecast').values).toEqual(['1.5 mm/h rain', '2.5 mm/h snow']);
	expect(mixed).toMatchObject({ rainAmount: 15, snowRate: 2.5 });
	expect(formatWeatherPrecipitation(mixed!, 'metric', 'forecast').values).toEqual(['1.5 cm rain', '2.5 mm/h snow']);
	expect(zero?.rainRate).toBe(0);
	expect(zero?.snowRate).toBeUndefined();
});

it.each([96, 99])('keeps the Open-Meteo thunderstorm label and selects hail artwork for code %i', async code => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	const provider = new OpenMeteo(async () => Response.json({
		...meteoFixture, current: { ...meteoFixture.current, weather_code: code },
	}));
	const snapshot = await provider.fetch(undefined, location, signal);
	expect(snapshot.current?.value).toMatchObject({
		condition: 'hail', precipitationType: 'Hail', conditionLabel: expect.stringMatching(/thunderstorms with hail/iu),
	});
});

it.each([
	[711, 'smoke', 'smoky'],
	[731, 'sand/dust whirls', 'blowing-dust'],
	[751, 'sand', 'blowing-dust'],
	[761, 'dust', 'blowing-dust'],
	[771, 'squalls', 'windy'],
] as const)('selects distinct OpenWeather artwork for code %i', async (id, description, condition) => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	const provider = new OpenWeatherMap(async input => Response.json({ timezone: zone,
		data: String(input).includes('/timeline/') ? openDays : [{ ...openObservation, weather: [{ id, description }] }],
	}));

	const snapshot = await provider.fetch('example-weather-key', location, signal);
	expect(snapshot.current?.value).toMatchObject({ condition, conditionLabel: description });
});

it('keeps usable weather when an OpenWeather endpoint rate limits and excludes the request key from errors', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	const apiKey = 'example-private-key';
	const request = vi.fn<typeof fetch>().mockImplementation(async input => String(input).includes('/timeline/')
		? Response.json({ message: apiKey }, { status: 429, headers: { 'retry-after': '75' } })
		: Response.json({ timezone: zone, data: [openObservation] }));
	const provider = new OpenWeatherMap(request);
	const snapshot = await provider.fetch(apiKey, location, signal);
	expect(snapshot).toMatchObject({ current: { value: { temperature: 12 } }, daily: undefined, retryAfterMs: 75_000, productStatus: { daily: 429 } });
	expect(snapshot.warnings?.[0]).toMatch(/rate limit/i);
	expect(JSON.stringify(snapshot)).not.toContain(apiKey);
	request.mockImplementation(async () => Response.json({ message: apiKey }, { status: 401 }));
	const credentialsError = provider.fetch(apiKey, location, signal);
	await expect(credentialsError).rejects.toThrow(/API key and subscription/u);
	await expect(credentialsError).rejects.not.toThrow(apiKey);
});

it('keeps the completed OpenWeather product when the other endpoint times out', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	const timeout = new AbortController();
	vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
	const request = vi.fn<typeof fetch>().mockImplementation(async (input, options) => {
		if (!String(input).includes('/timeline/')) {
			return Response.json({ timezone: zone, data: [openObservation] });
		}
		const requestSignal = options?.signal;
		return await new Promise<Response>((_resolve, reject) => {
			requestSignal?.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
			timeout.abort();
		});
	});
	const snapshot = await new OpenWeatherMap(request).fetch('example-weather-key', location, signal);
	expect(snapshot.current?.value.temperature).toBe(openObservation.temp);
	expect(snapshot.daily).toBeUndefined();
	expect(snapshot.warnings).toEqual([expect.stringContaining('daily forecast')]);
});

it('tests drafts independently and retains only keys for the saved provider and access plan', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	const repository = new WeatherSourceRepository(database.db);
	const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(meteoFixture));
	const registry = new WeatherRegistry(repository, undefined, undefined, new OpenMeteo(request));
	const apiKey = 'metered-saved-key';
	try {
		const meteo = weatherSourceSaveSchema.parse({ config: { type: 'open-meteo', name: 'Meteo source', access: 'commercial' } });
		const publicMeteo = weatherSourceSaveSchema.parse({ config: { type: 'open-meteo', name: 'Meteo source' } });
		const open = weatherSourceSaveSchema.parse({ config: { type: 'openweathermap', name: 'OpenWeather source' } });
		await expect(registry.save(meteo)).rejects.toThrow(/credentials/u);
		await expect(registry.save(open)).rejects.toThrow(/credentials/u);
		await expect(registry.test({ ...publicMeteo, location }, signal)).resolves.toMatchObject({ current: { temperature: 0 } });
		expect(registry.list()).toEqual([]);

		const saved = await registry.save({ ...meteo, credentials: { apiKey } });
		await expect(registry.test({ ...meteo, id: saved.id, location }, signal)).resolves.toMatchObject({ current: { temperature: 0 } });
		const active = registry.active(saved.id)!;
		await active.fetch(location, signal);
		expect(request).toHaveBeenCalledTimes(3);
		expect(new URL(String(request.mock.calls[1]?.[0])).searchParams.get('apikey')).toBe(apiKey);
		const replacement = 'replacement-api-key';
		await registry.save({ ...meteo, credentials: { apiKey: replacement } }, saved.id);
		await registry.save(meteo, saved.id);
		expect(registry.detail(saved.id)).toMatchObject({ hasCredentials: true, status: 'available' });
		expect(JSON.stringify(registry.detail(saved.id))).not.toContain(replacement);
		await registry.active(saved.id)!.fetch(location, signal);
		expect(new URL(String(request.mock.calls[3]?.[0])).searchParams.get('apikey')).toBe(replacement);
		await registry.save(publicMeteo, saved.id);
		await expect(registry.save(meteo, saved.id)).rejects.toThrow(/credentials/u);
		expect(registry.detail(saved.id)).toMatchObject({ hasCredentials: false, status: 'available' });

		const savedOpen = await registry.save({ ...open, credentials: { apiKey } });
		database.sqlite.prepare('UPDATE weather_sources SET credentials = NULL WHERE id = ?').run(savedOpen.id);
		const restored = new WeatherRegistry(repository);
		try {
			expect(restored.detail(savedOpen.id)).toMatchObject({ hasCredentials: false, status: 'needs-credentials' });
			expect(restored.active(savedOpen.id)).toBeUndefined();
		}
		finally {
			restored.close();
		}
	}
	finally {
		registry.close();
		database.close();
	}
});
