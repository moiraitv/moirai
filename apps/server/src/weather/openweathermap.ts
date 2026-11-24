import { readFile } from 'node:fs/promises';
import { Temporal } from '@js-temporal/polyfill';
import { weatherDate, type WeatherCondition, type WeatherDay, type WeatherReadings, type WeatherSnapshot } from '@moirai/shared';
import { z } from 'zod';
import { fetchProviderJson, weatherProduct } from './provider-http.js';
import { canonicalWeatherLocation, WeatherProviderError, weatherProviderStatus, type WeatherLocation } from './weatherkit.js';

/** Use the fixed One Call 4.0 host and the provider's public attribution URL. */
const provider = { origin: 'https://api.openweathermap.org', name: 'OpenWeatherMap',
	credit: 'https://openweathermap.org/', label: 'Weather data provided by OpenWeather · openweathermap.org' };
/** Finish each endpoint before the enclosing eight-second weather attempt expires. */
const endpointTimeoutMs = 7_500;

/** One Call reports Unix seconds and can omit sunrise and sunset at polar latitudes. */
const instant = z.number().int().positive().max(253_402_300_799).transform(value => value * 1_000);
/** Omit invalid optional measurements without losing an otherwise useful product. */
const optionalNumber = z.number().nullish().transform(value => value ?? undefined).catch(undefined);
/** Common fields on the current and daily timeline endpoints. */
const reading = z.object({
	dt: instant, sunrise: instant.optional().catch(undefined), sunset: instant.optional().catch(undefined),
	pressure: optionalNumber, humidity: optionalNumber, visibility: optionalNumber,
	wind_speed: optionalNumber, wind_gust: optionalNumber, wind_deg: optionalNumber,
	weather: z.array(z.object({ id: z.number().int(), description: z.string().trim().min(1).max(48).optional().catch(undefined),
		icon: z.string().regex(/^\d{2}[dn]$/u).optional().catch(undefined) })).max(12).optional().catch(undefined),
});
/** A nested precipitation reading is an hourly rate in mm/h. */
const hourlyPrecipitation = z.object({ '1h': z.number().nonnegative() });
/** Omit invalid or missing current precipitation while retaining the observation. */
const currentPrecipitation = hourlyPrecipitation.optional().catch(undefined);
/** Daily timeline readings may include scalar totals in mm or nested hourly rates. */
const forecastPrecipitation = z.union([z.number().nonnegative(), hourlyPrecipitation]).optional().catch(undefined);
/** Current conditions contain scalar temperatures. */
const currentReading = reading.extend({ temp: optionalNumber, feels_like: optionalNumber, rain: currentPrecipitation, snow: currentPrecipitation });
/** Daily temperatures are ranges, with optional precipitation and probability. */
const dailyReading = reading.extend({
	temp: z.object({ min: optionalNumber, max: optionalNumber }).optional().catch(undefined),
	pop: optionalNumber, rain: forecastPrecipitation, snow: forecastPrecipitation,
});
/** The timeline contains at most ten records. Ignore provider-supplied pagination URLs with keys. */
const responseSchema = z.object({ timezone: z.string().max(128).optional().catch(undefined), data: z.array(z.unknown()).max(10) });

/** Map the provider's grouped condition IDs into the bundled artwork. */
function artwork(code: number | undefined): WeatherCondition | null {
	if (code === undefined) {
		return null;
	}
	if (code === 800) {
		return 'clear';
	}
	if (code >= 801 && code <= 803) {
		return 'partly-cloudy';
	}
	if (code === 804) {
		return 'overcast';
	}
	if (code === 511 || [611, 612, 613, 615, 616].includes(code)) {
		return 'mixed';
	}
	switch (Math.floor(code / 100)) {
		case 2: return 'thunderstorms';
		case 3:
		case 5: return 'rain';
		case 6: return 'snow';
		case 7:
			switch (code) {
				case 711: return 'smoky';
				case 731:
				case 751:
				case 761: return 'blowing-dust';
				case 771: return 'windy';
				case 781: return 'thunderstorms';
				default: return 'fog';
			}
		default: return null;
	}
}

/** Reject negative or out-of-range readings while keeping valid zeros. */
function bounded(value: number | undefined, maximum = Infinity): number | undefined {
	return value !== undefined && value >= 0 && value <= maximum ? value : undefined;
}

/** Normalize the shared condition, wind and solar fields. */
function common(data: z.infer<typeof reading>, rain: number | undefined, snow: number | undefined, daylight: boolean): WeatherReadings {
	const weather = data.weather?.[0];
	const condition = artwork(weather?.id);
	const humidity = bounded(data.humidity, 100);
	const wind = bounded(data.wind_speed);
	const gust = bounded(data.wind_gust);
	let precipitationType: string | undefined;
	if (condition === 'mixed' || (rain ?? 0) > 0 && (snow ?? 0) > 0) {
		precipitationType = weather?.id === 511 ? 'Freezing rain' : 'Mixed';
	}
	else if (condition === 'snow' || (snow ?? 0) > 0) {
		precipitationType = 'Snow';
	}
	else if (condition === 'rain' || (rain ?? 0) > 0) {
		precipitationType = 'Rain';
	}
	return {
		condition, conditionLabel: condition ? weather?.description ?? null : null, daylight,
		humidity: humidity === undefined ? undefined : humidity / 100,
		pressure: data.pressure !== undefined && data.pressure > 0 ? data.pressure : undefined, visibility: bounded(data.visibility),
		wind: wind === undefined ? undefined : wind * 3.6, gust: gust === undefined ? undefined : gust * 3.6,
		windDirection: bounded(data.wind_deg, 360), sunrise: data.sunrise, sunset: data.sunset, precipitationType,
	};
}

/** Use the provider's location zone when valid, falling back to the coordinate lookup. */
function validZone(zone: string | undefined, fallback: string): string {
	try {
		return zone && /^[A-Za-z][\w+-]*(?:\/[\w+-]+)*$/u.test(zone) ? new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone : fallback;
	}
	catch {
		return fallback;
	}
}

/** Decode today's observation, keeping current solar times independent of the forecast endpoint. */
function observation(raw: unknown): { value: WeatherReadings; asOf: number } | undefined {
	const data = currentReading.safeParse(raw).data;
	if (!data) {
		return undefined;
	}
	const daylight = data.sunrise !== undefined && data.sunset !== undefined
		? data.dt >= data.sunrise && data.dt < data.sunset : !data.weather?.[0]?.icon?.endsWith('n');
	const value = { ...common(data, data.rain?.['1h'], data.snow?.['1h'], daylight), temperature: data.temp,
		feelsLike: data.feels_like, rainRate: data.rain?.['1h'], snowRate: data.snow?.['1h'] };
	return value.condition !== null || Object.values(value).some(field => typeof field === 'number') ? { value, asOf: data.dt } : undefined;
}

/** Keep the eight unique location-local days accepted by Graphics. */
function forecast(rows: unknown[], zone: string, now: number): WeatherDay[] {
	const today = Temporal.PlainDate.from(weatherDate(now, zone));
	const first = today.toString();
	const last = today.add({ days: 7 }).toString();
	const days = new Map<string, WeatherDay>();
	for (const row of rows) {
		const data = dailyReading.safeParse(row).data;
		if (!data) {
			continue;
		}
		const date = weatherDate(data.dt, zone);
		if (date < first || date > last || days.has(date)) {
			continue;
		}
		const { rain, snow } = data;
		const rainAmount = typeof rain === 'number' ? rain : undefined;
		const snowAmount = typeof snow === 'number' ? snow : undefined;
		const rainRate = typeof rain === 'number' ? undefined : rain?.['1h'];
		const snowRate = typeof snow === 'number' ? undefined : snow?.['1h'];
		const day = { date, ...common(data, rainAmount ?? rainRate, snowAmount ?? snowRate, true), high: data.temp?.max, low: data.temp?.min,
			rainAmount, snowAmount, rainRate, snowRate, chance: bounded(data.pop, 1) };
		if (day.condition !== null || Object.values(day).some(field => typeof field === 'number')) {
			days.set(date, day);
		}
	}
	return [...days.values()].sort((first, second) => first.date.localeCompare(second.date));
}

/** Read the provider's official negative mark from the source checkout or bundled assets. */
async function loadLogo(): Promise<string> {
	const name = 'assets/weather/openweather-attribution.png';
	const asset = await readFile(new URL('../../' + name, import.meta.url)).catch(() => readFile(new URL('./' + name, import.meta.url)));
	return 'data:image/png;base64,' + asset.toString('base64');
}

/** Fetch independent One Call 4.0 products under the same scheduled location refresh. */
export class OpenWeatherMap {
	private logo?: Promise<string>;

	constructor(private readonly request: typeof fetch = fetch) {}

	/** Request only documented fixed endpoints with credentials scoped to the provider host. */
	private async get(path: string, query: URLSearchParams, signal: AbortSignal): Promise<z.infer<typeof responseSchema>> {
		const url = new URL('/data/4.0/onecall/' + path, provider.origin);
		url.search = query.toString();
		const raw = await fetchProviderJson(this.request, url, provider.name, signal);
		const data = responseSchema.safeParse(raw).data;
		if (!data) {
			throw new WeatherProviderError(422, 0, provider.name + ' returned invalid weather data.');
		}
		return data;
	}

	/** Anchor the daily timeline to local midnight and keep either requested product on partial failure. */
	async fetch(apiKey: string, location: WeatherLocation, signal: AbortSignal): Promise<WeatherSnapshot> {
		const deadline = AbortSignal.timeout(endpointTimeoutMs);
		const requests = AbortSignal.any([signal, deadline]);
		const { latitude, longitude } = canonicalWeatherLocation(location);
		const { find } = await import('geo-tz');
		const fallbackZone = find(latitude, longitude)[0] ?? 'UTC';
		const start = Date.now();
		const today = Temporal.PlainDate.from(weatherDate(start, fallbackZone));
		const midnight = today.toZonedDateTime(fallbackZone).epochMilliseconds / 1_000;
		const query = new URLSearchParams({ lat: String(latitude), lon: String(longitude), units: 'metric', lang: 'en', appid: apiKey });
		const dailyQuery = new URLSearchParams(query);
		dailyQuery.set('start', String(midnight));
		const [currentResponse, dailyResponse] = await Promise.allSettled([
			this.get('current', query, requests), this.get('timeline/1day', dailyQuery, requests),
		]);
		signal.throwIfAborted();

		const now = Date.now();
		const currentData = currentResponse.status === 'fulfilled' ? currentResponse.value : undefined;
		const dailyData = dailyResponse.status === 'fulfilled' ? dailyResponse.value : undefined;
		const zone = validZone(dailyData?.timezone ?? currentData?.timezone, fallbackZone);
		const seen = observation(currentData?.data[0]);
		const days = dailyData ? forecast(dailyData.data, zone, now) : [];
		const current = seen && weatherProduct(seen.value, seen.asOf, now, provider.credit, provider.label);
		const daily = days.length ? weatherProduct(days, now, now, provider.credit, provider.label) : undefined;

		const failures = [currentResponse, dailyResponse].flatMap((result, index) => {
			if (result.status === 'fulfilled') {
				return [];
			}
			if (result.reason instanceof WeatherProviderError) {
				return [result.reason];
			}
			const product = index === 0 ? 'current conditions' : 'daily forecast';
			return [new WeatherProviderError(undefined, 0, provider.name + ' could not finish the ' + product + ' request.')];
		});
		const retryAfterMs = Math.max(0, ...failures.map(error => error.retryAfterMs));
		if (!current && !daily) {
			throw failures.find(error => error.retryAfterMs === retryAfterMs)
				?? new WeatherProviderError(422, 0, provider.name + ' returned no usable current conditions or daily forecast.');
		}

		const warnings = [...new Set(failures.map(error => error.message))];
		if (currentData && !current) {
			warnings.push(provider.name + ' returned no usable current conditions for this location.');
		}
		if (dailyData && !daily) {
			warnings.push(provider.name + ' returned no usable forecast days for this location.');
		}
		this.logo ??= loadLogo();
		return { zone, fetchedAt: now, current, daily, retryAfterMs, warnings, logo: await this.logo,
			productStatus: { current: currentResponse.status === 'rejected' ? weatherProviderStatus(currentResponse.reason) : undefined,
				daily: dailyResponse.status === 'rejected' ? weatherProviderStatus(dailyResponse.reason) : undefined } };
	}
}
