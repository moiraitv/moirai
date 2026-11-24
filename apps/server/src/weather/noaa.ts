import { Body, Observer, SearchRiseSet } from 'astronomy-engine';
import { Temporal } from '@js-temporal/polyfill';
import { z } from 'zod';
import { weatherDate, type WeatherCondition, type WeatherDay, type WeatherProduct, type WeatherReadings, type WeatherSnapshot, type WeatherSourceConfig } from '@moirai/shared';
import { boundedBody, canonicalWeatherLocation, retryDelay, WeatherProviderError, weatherProviderStatus, type WeatherLocation } from './weatherkit.js';

/** A configured NOAA source, with independent station and forecast overrides. */
type NoaaConfig = Extract<WeatherSourceConfig, { type: 'noaa' }>;
/** Automatic endpoint discovery is cached for up to one day per location. */
interface NoaaPoint {
	grid: string;
	zone: string;
	stationsPath: string;
	until: number;
	stations?: string[];
}

/** Limit NWS retry pressure, including network and partial-product failures. */
export const NOAA_RETRY_MS = 60_000;
/** Fixed official NWS origin used for all requests. */
const origin = 'https://api.weather.gov';
/** The published metadata used to construct NOAA endpoint paths. */
const pointSchema = z.object({ properties: z.object({
	gridId: z.string().regex(/^[A-Z]{3}$/u), gridX: z.number().int().nonnegative(), gridY: z.number().int().nonnegative(),
	timeZone: z.string(), observationStations: z.string(),
}) });
/** An optional, explicitly unit-tagged NOAA measurement. */
const quantity = z.object({ unitCode: z.string(), value: z.number().nullable() }).nullish();
/** Individual station observations can omit whole instruments or readings. */
const observationSchema = z.object({ properties: z.object({
	timestamp: z.iso.datetime({ offset: true }), textDescription: z.string().trim().max(100).nullish(), icon: z.string().nullish(),
	temperature: quantity, heatIndex: quantity, windChill: quantity, relativeHumidity: quantity, seaLevelPressure: quantity,
	visibility: quantity, windSpeed: quantity, windDirection: quantity, windGust: quantity, precipitationLastHour: quantity,
}) });
/** Only fields used to construct calendar-date forecast tiles are decoded. */
const forecastSchema = z.object({ properties: z.object({ updateTime: z.iso.datetime({ offset: true }).optional(),
	periods: z.array(z.object({
		startTime: z.iso.datetime({ offset: true }), isDaytime: z.boolean(), temperature: z.number(), temperatureUnit: z.enum(['F', 'C']),
		windSpeed: z.string(), shortForecast: z.string().trim().max(120), icon: z.string().nullish(), probabilityOfPrecipitation: quantity,
	})).max(32),
}) });

/** Convert known NOAA unit codes to the units expected by Graphics. */
function measurement(input: z.infer<typeof quantity>, units: Record<string, number>): number | undefined {
	const unit = input?.unitCode.split(':').at(-1);
	const factor = unit && Object.hasOwn(units, unit) ? units[unit] : undefined;
	return input?.value != null && factor !== undefined ? input.value * factor : undefined;
}

/** NOAA uses icon slugs and free-form descriptions for conditions. */
function condition(icon: string | null | undefined, label: string): WeatherCondition | null {
	const slugs = (icon?.split('?')[0]?.split('/').slice(-2).join('/') ?? '').split(/[/,]/u);
	if (slugs.includes('hurricane') || /\bhurricane\b(?![\s-]+force\b)/iu.test(label)) {
		return 'hurricane';
	}
	if (/\bhail\b/iu.test(label)) {
		return 'hail';
	}
	if (/thunder|tornado/iu.test(label) || slugs.some(slug => slug.startsWith('tsra') || slug === 'tornado')) {
		return 'thunderstorms';
	}
	if (slugs.includes('hot') || /\b(?:extreme|excessive|dangerous) heat\b|\b(?:very|extremely|dangerously) hot\b|^hot$/iu.test(label)) {
		return 'extreme-heat';
	}
	if (slugs.includes('cold') || /\bfrigid\b|\b(?:extreme|bitter|dangerous) cold\b|\b(?:very|extremely|bitterly|dangerously) cold\b|^cold$/iu.test(label)) {
		return 'extreme-cold';
	}
	if (/freezing|sleet|wintry|rain.*snow|snow.*rain|ice pellets/iu.test(label) || slugs.some(slug => ['fzra', 'ip', 'rain_snow', 'rain_sleet', 'snow_sleet', 'rain_fzra', 'snow_fzra'].includes(slug))) {
		return 'mixed';
	}
	if (/snow|flurr|blizzard/iu.test(label) || slugs.includes('snow')) {
		return 'snow';
	}
	if (/rain|drizzle|showers|tropical storm/iu.test(label) || slugs.some(slug => ['rain', 'rain_showers', 'rain_showers_hi', 'tropical_storm'].includes(slug))) {
		return 'rain';
	}
	if (slugs.includes('dust') || /\b(?:dust|sandstorm)\b/iu.test(label)) {
		return 'blowing-dust';
	}
	if (slugs.includes('smoke') || /\b(?:smoke|smoky)\b/iu.test(label)) {
		return 'smoky';
	}
	if (/fog|haze/iu.test(label) || slugs.some(slug => ['fg', 'haze', 'wind_fog'].includes(slug))) {
		return 'fog';
	}
	if (/\bwindy\b|\bstrong winds?\b|\bhurricane[\s-]+force winds?\b/iu.test(label) || slugs.some(slug => slug.startsWith('wind_'))) {
		return 'windy';
	}
	if (/mostly cloudy|overcast|cloudy/i.test(label) && !/partly/iu.test(label) || slugs.some(slug => ['ovc', 'bkn'].includes(slug))) {
		return 'overcast';
	}
	if (/partly|mostly sunny|mostly clear|fair/iu.test(label) || slugs.some(slug => ['few', 'sct'].includes(slug))) {
		return 'partly-cloudy';
	}
	return /clear|sunny/iu.test(label) || slugs.includes('skc') ? 'clear' : null;
}

/** Return precipitation type only for a reported wet condition. */
function precipitationType(kind: WeatherCondition | null): string | undefined {
	return kind === 'hail' ? 'Hail' : kind === 'snow' ? 'Snow' : kind === 'mixed' ? 'Mixed'
		: kind === 'rain' || kind === 'thunderstorms' || kind === 'hurricane' ? 'Rain' : undefined;
}

/** Search the full local day, including DST, and omit polar events outside it. */
function solar(date: string, zone: string, observer: Observer): Pick<WeatherReadings, 'sunrise' | 'sunset'> {
	const day = Temporal.PlainDate.from(date).toZonedDateTime(zone);
	const limit = day.add({ days: 1 }).epochMilliseconds;
	const start = new Date(day.epochMilliseconds);
	const days = (limit - start.valueOf()) / 86_400_000;
	const event = (direction: 1 | -1) => {
		const milliseconds = SearchRiseSet(Body.Sun, observer, direction, start, days)?.date.valueOf();
		return milliseconds !== undefined && milliseconds < limit ? milliseconds : undefined;
	};
	return { sunrise: event(1), sunset: event(-1) };
}

/** Convert observations without treating missing fields or a failed station as zeros. */
function currentReadings(observation: z.infer<typeof observationSchema>['properties'], events: ReturnType<typeof solar>, now: number): WeatherReadings {
	const label = observation.textDescription?.slice(0, 48) || null;
	const kind = condition(observation.icon, label ?? '');
	const { sunrise, sunset } = events;
	const daylight = sunrise !== undefined && sunset !== undefined ? now >= sunrise && now < sunset : !observation.icon?.includes('/night/');
	return {
		condition: kind, conditionLabel: label, daylight, ...events,
		temperature: measurement(observation.temperature, { degC: 1 }),
		feelsLike: measurement(observation.heatIndex, { degC: 1 }) ?? measurement(observation.windChill, { degC: 1 }),
		wind: measurement(observation.windSpeed, { 'km_h-1': 1, 'm_s-1': 3.6 }),
		gust: measurement(observation.windGust, { 'km_h-1': 1, 'm_s-1': 3.6 }),
		windDirection: measurement(observation.windDirection, { degree: 1, 'degree_(angle)': 1 }),
		visibility: measurement(observation.visibility, { m: 1, km: 1000 }),
		humidity: measurement(observation.relativeHumidity, { percent: 0.01 }),
		pressure: measurement(observation.seaLevelPressure, { Pa: 0.01, hPa: 1 }),
		amount: measurement(observation.precipitationLastHour, { m: 1000, mm: 1 }),
		precipitationType: precipitationType(kind),
	};
}

/** NOAA gives maximum wind as an English mph range for each forecast period. */
function forecastWind(value: string): number | undefined {
	const parts = value.match(/\d+/gu);
	return parts?.length && /mph/iu.test(value) ? Math.max(...parts.map(Number)) * 1.609344 : undefined;
}

/** Pair the daytime high with its overnight low by location-local date. */
function forecastDays(forecast: z.infer<typeof forecastSchema>['properties'], zone: string, observer: Observer, now: number): WeatherDay[] {
	const today = weatherDate(now, zone);
	const days = new Map<string, WeatherDay>();
	for (const period of forecast.periods) {
		const date = weatherDate(Date.parse(period.startTime), zone);
		if (date < today) {
			continue;
		}
		const prior = days.get(date);
		const label = period.shortForecast.slice(0, 48) || null;
		const kind = condition(period.icon, label ?? '');
		const temperature = period.temperatureUnit === 'F' ? (period.temperature - 32) / 1.8 : period.temperature;
		const wind = forecastWind(period.windSpeed);
		const chance = measurement(period.probabilityOfPrecipitation, { percent: 0.01 });
		days.set(date, {
			...prior, date,
			...(!prior && solar(date, zone, observer)),
			...(period.isDaytime || !prior
				? { condition: kind, conditionLabel: label, daylight: period.isDaytime, precipitationType: precipitationType(kind) }
				: { condition: prior.condition, conditionLabel: prior.conditionLabel, daylight: prior.daylight }),
			...(period.isDaytime ? { high: temperature } : { low: temperature }),
			wind: wind === undefined ? prior?.wind : Math.max(prior?.wind ?? 0, wind),
			chance: chance === undefined ? prior?.chance : Math.max(prior?.chance ?? 0, chance),
		});
	}
	return [...days.values()].slice(0, 8);
}

/** Supply a fixed upper limit when the NWS response does not include an expiry. */
function product<T>(value: T, asOf: number, expires: number, now: number): WeatherProduct<T> {
	return { value, asOf, expires, receivedAt: now, attribution: '' };
}

/** Discover and fetch independent NWS grid forecasts and station observations. */
export class NoaaWeather {
	private readonly points = new Map<string, NoaaPoint>();

	constructor(private readonly request: typeof fetch = fetch) {}

	/** Keep station and grid metadata bounded across coordinates. */
	private async discover(config: NoaaConfig, location: WeatherLocation, signal: AbortSignal): Promise<NoaaPoint> {
		const key = location.latitude + ',' + location.longitude;
		const cached = this.points.get(key);
		if (cached && cached.until > Date.now()) {
			return cached;
		}
		const { properties } = await this.get(config, '/points/' + key, pointSchema, signal);
		// Accept only the documented station collection path on the fixed official host.
		const stations = new URL(properties.observationStations);
		if (stations.origin !== origin || !/^\/gridpoints\/[A-Z]{3}\/\d+,\d+\/stations$/u.test(stations.pathname)) {
			throw new WeatherProviderError(422, 0, 'NOAA returned invalid station discovery data.');
		}
		const value = { grid: properties.gridId + '/' + properties.gridX + ',' + properties.gridY, zone: properties.timeZone,
			stationsPath: stations.pathname, until: Date.now() + 86_400_000 };
		this.points.delete(key);
		this.points.set(key, value);
		if (this.points.size > 512) {
			this.points.delete(this.points.keys().next().value!);
		}
		return value;
	}

	/** Request bounded JSON from a fixed origin and honor Retry-After. */
	private async get<T>(config: NoaaConfig, path: string, parser: z.ZodType<T>, signal: AbortSignal): Promise<T> {
		const response = await this.request(origin + path, { signal, redirect: 'error',
			headers: { 'User-Agent': 'Moirai weather graphics (' + config.contact + ')', Accept: 'application/geo+json' } });
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new WeatherProviderError(
				response.status,
				Math.max(NOAA_RETRY_MS, retryDelay(response.headers.get('retry-after'))),
				response.status === 404 ? 'NOAA found no weather coverage for this location or override.' : 'NOAA returned HTTP ' + response.status + '.',
			);
		}
		return parser.parse(JSON.parse((await boundedBody(response)).toString('utf8')));
	}

	/** Walk at most three nearby stations in NOAA's distance order. */
	private async observation(config: NoaaConfig, point: NoaaPoint | undefined, signal: AbortSignal) {
		if (!config.station && point && !point.stations) {
			const stations = await this.get(config, point.stationsPath, z.object({ features: z.array(z.object({
				properties: z.object({ stationIdentifier: z.string().regex(/^[A-Z0-9]{3,12}$/u) }),
			})).max(1024) }), signal);
			point.stations = stations.features.slice(0, 3).map(feature => feature.properties.stationIdentifier);
		}
		let failure: unknown;
		for (const station of config.station ? [config.station] : point?.stations ?? []) {
			try {
				const { properties } = await this.get(config, '/stations/' + station + '/observations/latest', observationSchema, signal);
				if (properties.temperature?.value != null || properties.textDescription) {
					const asOf = Date.parse(properties.timestamp);
					if (asOf + 2 * 60 * 60_000 > Date.now()) {
						return { properties, asOf };
					}
				}
			}
			catch (error) {
				signal.throwIfAborted();
				if (error instanceof WeatherProviderError && error.retryable) {
					throw error;
				}
				failure = error;
			}
		}
		throw failure ?? new WeatherProviderError(422, NOAA_RETRY_MS, 'NOAA did not return a recent observation for this location.');
	}

	/** Retain either useful product when one NOAA endpoint is unavailable. */
	async fetch(config: NoaaConfig, requested: WeatherLocation, signal: AbortSignal): Promise<WeatherSnapshot> {
		const location = canonicalWeatherLocation(requested);
		let discoveryError: unknown;
		const point = config.grid && config.station ? undefined : await this.discover(config, location, signal).catch(error => {
			signal.throwIfAborted();
			discoveryError = error;
			return undefined;
		});
		if (!point && !config.grid && !config.station) {
			throw discoveryError;
		}
		const zone = point?.zone ?? (await import('geo-tz')).find(location.latitude, location.longitude)[0] ?? 'UTC';
		const observer = new Observer(location.latitude, location.longitude, 0);
		const grid = config.grid ?? point?.grid;
		const [observation, forecast] = await Promise.allSettled([
			config.station || point ? this.observation(config, point, signal) : Promise.reject(discoveryError),
			grid ? this.get(config, '/gridpoints/' + grid + '/forecast', forecastSchema, signal) : Promise.reject(discoveryError),
		]);
		signal.throwIfAborted();

		const now = Date.now();
		const seen = observation.status === 'fulfilled' ? observation.value : undefined;
		const current = seen && product(
			currentReadings(seen.properties, solar(weatherDate(now, zone), zone, observer), now),
			seen.asOf,
			seen.asOf + 2 * 60 * 60_000,
			now,
		);
		const data = forecast.status === 'fulfilled' ? forecast.value.properties : undefined;
		const days = data && forecastDays(data, zone, observer, now);
		const daily = days?.length ? product(days, data?.updateTime ? Date.parse(data.updateTime) : now, now + 2 * 60 * 60_000, now) : undefined;
		const failures = [observation, forecast].flatMap(result => result.status === 'rejected' && result.reason instanceof WeatherProviderError ? [result.reason] : []);
		if (!current && !daily) {
			throw failures.sort((a, b) => b.retryAfterMs - a.retryAfterMs)[0] ?? new WeatherProviderError(undefined, NOAA_RETRY_MS, 'NOAA could not provide weather data.');
		}
		return { zone, fetchedAt: now, current, daily, retryAfterMs: Math.max(0, ...failures.map(error => error.retryAfterMs)),
			productStatus: { current: observation.status === 'rejected' ? weatherProviderStatus(observation.reason) : undefined,
				daily: forecast.status === 'rejected' ? weatherProviderStatus(forecast.reason) : undefined } };
	}
}
