import { z } from 'zod';
import { weatherDate, type WeatherCondition, type WeatherDay, type WeatherReadings, type WeatherSnapshot } from '@moirai/shared';
import { fetchProviderJson, weatherProduct } from './provider-http.js';
import { canonicalWeatherLocation, WeatherProviderError, type WeatherLocation } from './weatherkit.js';

/** A grouped request for Open-Meteo's current model data and local-day forecast. */
const currentFields = ['temperature_2m', 'apparent_temperature', 'relative_humidity_2m', 'pressure_msl', 'visibility',
	'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'precipitation', 'rain', 'showers', 'snowfall', 'weather_code', 'is_day'] as const;
/** Fetch the daily totals, maximum winds and local solar events used by Graphics. */
const dailyFields = ['temperature_2m_max', 'temperature_2m_min', 'wind_speed_10m_max', 'wind_direction_10m_dominant',
	'wind_gusts_10m_max', 'precipitation_sum', 'rain_sum', 'showers_sum', 'snowfall_sum', 'precipitation_probability_max', 'weather_code', 'sunrise', 'sunset'] as const;
/** Provider-required credit and the page containing its license. */
const credit = { url: 'https://open-meteo.com/en/license', text: 'Weather data by Open-Meteo.com · CC BY 4.0' };

/** Open-Meteo reports numeric readings and uses null for gaps. */
const optionalNumber = z.number().nullish().transform(value => value ?? undefined).catch(undefined);
/** Restrict provider Unix seconds to calendar years with four-digit dates. */
const unixSeconds = z.number().int().positive().max(253_402_300_799);
/** Only supported normalized measurements may propagate into Graphics or Test Connection. */
const currentSchema = z.object({
	time: unixSeconds, interval: optionalNumber,
	...Object.fromEntries(currentFields.map(field => [field, optionalNumber])) as Record<typeof currentFields[number], typeof optionalNumber>,
});
/** Keep array positions aligned when individual days have missing readings. */
const optionalSeries = z.array(optionalNumber).max(8).optional().catch(undefined);
/** The response arrays are indexed by the requested location-local days. */
const dailySchema = z.object({
	time: z.array(unixSeconds).max(8),
	...Object.fromEntries(dailyFields.map(field => [field, optionalSeries])) as Record<typeof dailyFields[number], typeof optionalSeries>,
});
/** Decode products separately so an absent or malformed section does not erase the other. */
const responseSchema = z.object({ timezone: z.string().max(128), utc_offset_seconds: z.number().int().min(-50_400).max(50_400),
	current: z.unknown().optional(), daily: z.unknown().optional() });

/** WMO weather codes used by Open-Meteo, grouped into Moirai's artwork categories. */
const conditions = new Map<number, [WeatherCondition, string, string?]>([
	[0, ['clear', 'Clear sky']], [1, ['clear', 'Mainly clear']], [2, ['partly-cloudy', 'Partly cloudy']], [3, ['overcast', 'Overcast']],
	[45, ['fog', 'Fog']], [48, ['fog', 'Rime fog']],
	[51, ['rain', 'Light drizzle', 'Rain']], [53, ['rain', 'Drizzle', 'Rain']], [55, ['rain', 'Heavy drizzle', 'Rain']],
	[56, ['mixed', 'Light freezing drizzle', 'Freezing drizzle']], [57, ['mixed', 'Freezing drizzle', 'Freezing drizzle']],
	[61, ['rain', 'Light rain', 'Rain']], [63, ['rain', 'Rain', 'Rain']], [65, ['rain', 'Heavy rain', 'Rain']],
	[66, ['mixed', 'Light freezing rain', 'Freezing rain']], [67, ['mixed', 'Freezing rain', 'Freezing rain']],
	[71, ['snow', 'Light snow', 'Snow']], [73, ['snow', 'Snow', 'Snow']], [75, ['snow', 'Heavy snow', 'Snow']], [77, ['snow', 'Snow grains', 'Snow']],
	[80, ['rain', 'Light showers', 'Rain']], [81, ['rain', 'Showers', 'Rain']], [82, ['rain', 'Heavy showers', 'Rain']],
	[85, ['snow', 'Snow showers', 'Snow']], [86, ['snow', 'Heavy snow showers', 'Snow']],
	[95, ['thunderstorms', 'Thunderstorms']], [96, ['hail', 'Thunderstorms with hail', 'Hail']],
	[99, ['hail', 'Severe thunderstorms with hail', 'Hail']],
]);

/** Preserve missing values and discard negatives for fields that cannot be negative. */
function nonnegative(value: number | undefined): number | undefined {
	return value !== undefined && value >= 0 ? value : undefined;
}

/** Accept only valid percentages and bearings. */
function bounded(value: number | undefined, maximum: number): number | undefined {
	return value !== undefined && value >= 0 && value <= maximum ? value : undefined;
}

/** Classify a reported weather code without inventing an unknown condition. */
function conditionReading(code: number | undefined): Pick<WeatherReadings, 'condition' | 'conditionLabel' | 'precipitationType'> {
	const condition = code === undefined ? undefined : conditions.get(code);
	return { condition: condition?.[0] ?? null, conditionLabel: condition?.[1] ?? null, precipitationType: condition?.[2] };
}

/** Combine liquid rain and showers in millimeters and convert snowfall from centimeters. */
function precipitationAmounts(rain: number | undefined, showers: number | undefined, snow: number | undefined) {
	const steady = nonnegative(rain);
	const intermittent = nonnegative(showers);
	const snowfall = nonnegative(snow);
	return {
		rainAmount: steady === undefined && intermittent === undefined ? undefined : (steady ?? 0) + (intermittent ?? 0),
		snowAmount: snowfall === undefined ? undefined : snowfall * 10,
	};
}

/** Normalize current conditions and convert interval precipitation to mm per hour. */
function currentReading(data: z.infer<typeof currentSchema>): WeatherReadings {
	const amount = nonnegative(data.precipitation);
	const humidity = bounded(data.relative_humidity_2m, 100);
	const amounts = precipitationAmounts(data.rain, data.showers, data.snowfall);
	const interval = data.interval;
	const hourly = (depth: number | undefined): number | undefined => depth !== undefined && interval && interval > 0 ? depth / interval * 3600 : undefined;
	return {
		...conditionReading(data.weather_code), daylight: data.is_day !== 0,
		temperature: data.temperature_2m, feelsLike: data.apparent_temperature,
		humidity: humidity === undefined ? undefined : humidity / 100,
		pressure: data.pressure_msl && data.pressure_msl > 0 ? data.pressure_msl : undefined, visibility: nonnegative(data.visibility),
		wind: nonnegative(data.wind_speed_10m), windDirection: bounded(data.wind_direction_10m, 360), gust: nonnegative(data.wind_gusts_10m),
		...amounts, amount, rate: hourly(amount), rainRate: hourly(amounts.rainAmount), snowRate: hourly(amounts.snowAmount),
	};
}

/** Convert solar times only when the provider supplies a representable event. */
function solarInstant(seconds: number | undefined): number | undefined {
	const parsed = unixSeconds.safeParse(seconds).data;
	return parsed === undefined ? undefined : parsed * 1_000;
}

/** Decode local-day labels with the API's fixed offset, leaving solar instants in UTC. */
function forecastDays(data: z.infer<typeof dailySchema>, offset: number): WeatherDay[] {
	const days = new Map<string, WeatherDay>();
	for (const [index, time] of data.time.entries()) {
		const date = weatherDate((time + offset) * 1_000, 'UTC');
		const chance = bounded(data.precipitation_probability_max?.[index], 100);
		const day = {
			date, daylight: true, ...conditionReading(data.weather_code?.[index]),
			...precipitationAmounts(data.rain_sum?.[index], data.showers_sum?.[index], data.snowfall_sum?.[index]),
			high: data.temperature_2m_max?.[index], low: data.temperature_2m_min?.[index],
			wind: nonnegative(data.wind_speed_10m_max?.[index]), windDirection: bounded(data.wind_direction_10m_dominant?.[index], 360),
			gust: nonnegative(data.wind_gusts_10m_max?.[index]), amount: nonnegative(data.precipitation_sum?.[index]),
			chance: chance === undefined ? undefined : chance / 100,
			sunrise: solarInstant(data.sunrise?.[index]), sunset: solarInstant(data.sunset?.[index]),
		};
		if (day.condition !== null || Object.entries(day).some(([key, value]) => key !== 'date' && typeof value === 'number')) {
			days.set(date, day);
		}
	}
	return [...days.values()];
}

/** Build independent products with the solar times for the current location date. */
export function normalizeOpenMeteo(payload: unknown, now: number): WeatherSnapshot {
	const data = responseSchema.safeParse(payload).data;
	if (!data) {
		throw new WeatherProviderError(422, 0, 'Open-Meteo returned invalid weather data.');
	}

	let today: string;
	try {
		today = weatherDate(now, data.timezone);
	}
	catch {
		throw new WeatherProviderError(422, 0, 'Open-Meteo returned an invalid location time zone.');
	}
	const forecast = dailySchema.safeParse(data.daily).data;
	const days = forecast ? forecastDays(forecast, data.utc_offset_seconds) : [];
	const observation = currentSchema.safeParse(data.current).data;
	const reading = observation && currentReading(observation);
	const solar = days.find(day => day.date === today);
	const current = observation && reading && (reading.condition !== null || Object.values(reading).some(value => typeof value === 'number'))
		? weatherProduct({ ...reading, sunrise: solar?.sunrise, sunset: solar?.sunset }, observation.time * 1_000, now, credit.url, credit.text) : undefined;
	const daily = days.length ? weatherProduct(days, now, now, credit.url, credit.text) : undefined;
	if (!current && !daily) {
		throw new WeatherProviderError(422, 0, 'Open-Meteo returned no usable current conditions or daily forecast.');
	}
	const missing = current ? 'daily forecast' : 'current conditions';
	return { zone: data.timezone, fetchedAt: now, current, daily,
		warnings: current && daily ? undefined : ['Open-Meteo did not return usable ' + missing + ' for this location.'] };
}

/** Request both weather products from the public or commercial Open-Meteo host. */
export class OpenMeteo {
	constructor(private readonly request: typeof fetch = fetch) {}

	/** Select the customer endpoint only when the source supplies its required key. */
	async fetch(apiKey: string | undefined, location: WeatherLocation, signal: AbortSignal): Promise<WeatherSnapshot> {
		const { latitude, longitude } = canonicalWeatherLocation(location);
		const url = new URL('/v1/forecast', apiKey ? 'https://customer-api.open-meteo.com' : 'https://api.open-meteo.com');
		url.search = new URLSearchParams({ latitude: String(latitude), longitude: String(longitude),
			timezone: 'auto', timeformat: 'unixtime', forecast_days: '8', temperature_unit: 'celsius', wind_speed_unit: 'kmh', precipitation_unit: 'mm',
			current: currentFields.join(','), daily: dailyFields.join(','), ...(apiKey && { apikey: apiKey }),
		}).toString();
		const payload = await fetchProviderJson(this.request, url, 'Open-Meteo', signal);
		return normalizeOpenMeteo(payload, Date.now());
	}
}
