import { z } from 'zod';
import { weatherPrecipitation } from './weather-precipitation.js';

/** Selectable weather readings supported by forecast graphics. */
export const weatherFields = ['conditions', 'temperature', 'wind', 'gust', 'precipitation', 'precipitationType', 'sunrise', 'sunset',
	'feelsLike', 'humidity', 'pressure', 'visibility'] as const;
/** A selected reading or forecast metric. */
export type WeatherField = typeof weatherFields[number];
/** Readings supplied by the current-conditions product. */
const currentOnlyFields: readonly WeatherField[] = ['feelsLike', 'humidity', 'pressure', 'visibility'];

/** Offer only the readings supported by the selected presentation. */
export function availableWeatherFields(mode: 'current' | 'forecast'): readonly WeatherField[] {
	return mode === 'current' ? weatherFields : weatherFields.filter(field => !currentOnlyFields.includes(field));
}
/** Provider-independent artwork categories. */
export const weatherConditions = ['clear', 'partly-cloudy', 'overcast', 'rain', 'snow', 'mixed', 'thunderstorms', 'fog',
	'smoky', 'blowing-dust', 'windy', 'hurricane', 'hail', 'extreme-cold', 'extreme-heat'] as const;
/** A condition with a matching day and night illustration. */
export type WeatherCondition = typeof weatherConditions[number];

/** A location accepted by the weather providers. */
export const weatherLocationSchema = z.object({
	latitude: z.number().min(-90).max(90),
	longitude: z.number().min(-180).max(180),
}).strict();

/** A built-in sample which never makes upstream requests. */
export const MOCK_WEATHER_SOURCE = 'mock';
/** Display name of the built-in sample in Graphics and playout. */
export const SAMPLE_WEATHER_NAME = 'Sample Weather';

/** Stable layout values stored in Graphics YAML. */
export const weatherLayouts = ['adaptive', 'broadcast', 'lower-third', 'side-rail', 'today-focus', 'corner-card'] as const;

/** A supported arrangement of weather readings and condition artwork. */
export type WeatherLayout = typeof weatherLayouts[number];

/** Layout names shared by the editor and its saved variants. */
export const weatherLayoutLabels: Record<WeatherLayout, string> = {
	adaptive: 'Adaptive',
	broadcast: 'Broadcast',
	'lower-third': 'Lower Third',
	'side-rail': 'Side Rail',
	'today-focus': 'Today Focus',
	'corner-card': 'Corner Card',
};

/** One saved weather presentation, independent of placement and timing. */
export const weatherPresentationSchema = z.object({
	source: z.union([z.literal(MOCK_WEATHER_SOURCE), z.uuid()]),
	location: weatherLocationSchema,
	// Retained for saved graphics YAML. Location captions are authored as separate text layers.
	locationName: z.string().trim().min(1).max(48).optional(),
	units: z.enum(['imperial', 'metric']),
	layout: z.enum(weatherLayouts).optional(),
	presentation: z.discriminatedUnion('mode', [
		z.object({ mode: z.literal('current') }).strict(),
		z.object({ mode: z.literal('forecast'), start: z.number().int().min(0).max(7), end: z.number().int().min(0).max(7) }).strict(),
	]),
	fields: z.array(z.enum(weatherFields)).max(weatherFields.length).refine(fields => new Set(fields).size === fields.length, 'Select each field at most once'),
	showAttributionLogo: z.boolean().optional(),
	showAttributionLink: z.boolean().optional(),
	unavailable: z.enum(['hide', 'message', 'last-known']),
}).strict().refine(value => value.presentation.mode !== 'forecast' || value.presentation.start <= value.presentation.end, {
	path: ['presentation', 'end'], message: 'Choose an end day on or after the start day',
});

/** Weather layer settings shared by draft and playout. */
export type WeatherPresentation = z.infer<typeof weatherPresentationSchema>;
/** Default weather cache freshness in minutes. */
export const DEFAULT_WEATHER_REFRESH_MINUTES = 60;
/** Maximum WeatherKit private-key input size. */
export const WEATHER_KEY_INPUT_LIMIT = 4096;
/** Allowed operator-configured refresh intervals. */
export const weatherRefreshMinutesSchema = z.number().int().min(2).max(60).default(DEFAULT_WEATHER_REFRESH_MINUTES);
/** One set of readings in canonical metric units with optional provider fields. */
export interface WeatherReadings {
	condition: WeatherCondition | null;
	conditionLabel: string | null;
	daylight?: boolean | undefined;
	temperature?: number | undefined;
	feelsLike?: number | undefined;
	/** Relative humidity as a fraction of saturation. */
	humidity?: number | undefined;
	/** Sea-level pressure in hectopascals. */
	pressure?: number | undefined;
	/** Terrain visibility in metres. */
	visibility?: number | undefined;
	high?: number | undefined;
	low?: number | undefined;
	wind?: number | undefined;
	/** The bearing the wind comes from, in degrees. */
	windDirection?: number | undefined;
	gust?: number | undefined;
	rate?: number | undefined;
	amount?: number | undefined;
	/** Rain and snowfall totals for the same period, in millimeters. */
	rainAmount?: number | undefined;
	snowAmount?: number | undefined;
	/** Provider-reported rain and snowfall rates, in millimeters per hour. */
	rainRate?: number | undefined;
	snowRate?: number | undefined;
	chance?: number | undefined;
	precipitationType?: string | undefined;
	sunrise?: number | undefined;
	sunset?: number | undefined;
}

/** One local calendar day's forecast. */
export interface WeatherDay extends WeatherReadings {
	date: string;
}

/** Location-local solar events and the lighting state at the start of that date. */
export interface WeatherSolarDay {
	sunrise?: number | undefined;
	sunset?: number | undefined;
	daylightAtStart: boolean;
}

/** Resolve offline solar data for a location-local calendar date. */
export type WeatherSolarLookup = (date: string) => WeatherSolarDay;

/** Validity and attribution for an independently expiring weather product. */
export interface WeatherProduct<T> {
	value: T;
	receivedAt?: number;
	asOf: number;
	expires: number;
	attribution: string;
	/** Provider credit shown in place of the bare URL when supplied. */
	attributionLabel?: string | undefined;
}

/** Observation age through which Show Last Known can extend a provider's shorter expiry. */
export const WEATHER_LAST_KNOWN_MS = 3 * 60 * 60_000;

/** Honor a later provider expiry without restarting the fallback window on repeated observations. */
export function weatherLastKnownUntil(product: Pick<WeatherProduct<unknown>, 'asOf' | 'expires' | 'receivedAt'>, fetchedAt: number): number {
	return Math.max(product.expires, Math.min(product.asOf, product.receivedAt ?? fetchedAt) + WEATHER_LAST_KNOWN_MS);
}

/** Provider-independent weather data shared across a location's appearances. */
export interface WeatherSnapshot {
	zone: string;
	fetchedAt: number;
	/** Fill missing Custom solar fields and lighting at the requested location. */
	localSolar?: true;
	retryAfterMs?: number;
	/** Sanitized status codes for products unavailable in an otherwise usable response. */
	productStatus?: Partial<Record<'current' | 'daily', number | undefined>> | undefined;
	/** Safe provider diagnostics for a test that returned only some products. */
	warnings?: string[] | undefined;
	current?: WeatherProduct<WeatherReadings> | undefined;
	daily?: WeatherProduct<WeatherDay[]> | undefined;
	logo?: string | undefined;
}

/** Display-ready values for one current conditions or forecast tile. */
export interface WeatherTile {
	heading?: string;
	readings: (WeatherReadings & { daylight: boolean }) | null;
}

/** Content needed by the common browser and playout graphic. */
export interface WeatherView {
	zone?: string;
	showSolarTimeZone?: boolean;
	mode: 'current' | 'forecast';
	tiles: WeatherTile[];
	asOf?: string;
	attribution?: string;
	attributionLabel?: string | undefined;
	logo?: string | undefined;
	unavailable?: boolean;
	sample?: boolean;
}

/** Format a location date without taking the host's time zone into account. */
export function weatherDate(instant: number, zone: string): string {
	const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(instant);
	return parts.filter(part => part.type !== 'literal').map(part => part.value).join('-');
}

/** Format local time with the short abbreviation in effect at the given instant when requested. */
function localTime(instant: number, zone: string, units: WeatherPresentation['units'], showTimeZone = false): string {
	return new Intl.DateTimeFormat('en-US', {
		timeZone: zone, hour: 'numeric', minute: '2-digit', hourCycle: units === 'imperial' ? 'h12' : 'h23',
		...(showTimeZone && { timeZoneName: 'short' }),
	}).format(instant);
}

/** Compare IANA zones using the same alias resolution as the time formatter. */
function differentTimeZones(location: string, server: string): boolean {
	return location !== server
		&& new Intl.DateTimeFormat('en-US', { timeZone: location }).resolvedOptions().timeZone
		!== new Intl.DateTimeFormat('en-US', { timeZone: server }).resolvedOptions().timeZone;
}

/** Treat the middle twelve hours of the broadcast day as daylight for missing Custom hints. */
export const broadcastDaylightHours = { start: 6, end: 18 } as const;

/** Report whether a Custom product can switch artwork independently of a provider refresh. */
export function usesLocalDaylight(snapshot: WeatherSnapshot, mode: WeatherView['mode']): boolean {
	return Boolean(snapshot.localSolar && (mode === 'current'
		? snapshot.current && snapshot.current.value.daylight === undefined
		: snapshot.daily?.value.some(day => day.daylight === undefined)));
}

/** Classify a timestamp by the broadcast clock, including its current daylight-saving offset. */
function daylightOnBroadcastClock(instant: number, timeZone: string): boolean {
	const hour = Number(new Intl.DateTimeFormat('en', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(instant));
	return hour >= broadcastDaylightHours.start && hour < broadcastDaylightHours.end;
}

/** Choose the lighting after the last solar event, or the state carried in from midnight. */
function daylightAt(instant: number, solar: WeatherSolarDay): boolean {
	const rise = solar.sunrise !== undefined && solar.sunrise <= instant ? solar.sunrise : -Infinity;
	const set = solar.sunset !== undefined && solar.sunset <= instant ? solar.sunset : -Infinity;
	return rise === set ? solar.daylightAtStart : rise > set;
}

/** Supply missing solar times while retaining the provider's own readings. */
export function withWeatherSolar<T extends WeatherReadings>(reading: T, solar?: WeatherSolarDay): Omit<T, 'sunrise' | 'sunset'> & Pick<WeatherReadings, 'sunrise' | 'sunset'> {
	return solar ? { ...reading, sunrise: reading.sunrise ?? solar.sunrise, sunset: reading.sunset ?? solar.sunset } : reading;
}

/** Project readings in the location's time zone and label fallbacks at the configured age. */
export function weatherView(
	settings: WeatherPresentation,
	snapshot: WeatherSnapshot,
	instant: number,
	stale = false,
	serverTimeZone?: string,
	refreshMinutes = DEFAULT_WEATHER_REFRESH_MINUTES,
	solarForDate?: WeatherSolarLookup,
): WeatherView | null {
	const mode = settings.presentation.mode;
	const product = mode === 'current' ? snapshot.current : snapshot.daily;
	if (!product) {
		return null;
	}

	const today = weatherDate(instant, snapshot.zone);
	const daily = snapshot.daily;
	const days = daily && (daily.expires > instant || stale && weatherLastKnownUntil(daily, snapshot.fetchedAt) > instant) ? daily.value : [];
	const todaySolar = solarForDate?.(today);
	const defaultDaylight = !usesLocalDaylight(snapshot, mode)
		|| (todaySolar ? daylightAt(instant, todaySolar) : daylightOnBroadcastClock(instant, serverTimeZone ?? 'UTC'));
	let tiles: WeatherTile[];
	if (settings.presentation.mode === 'current') {
		const day = days.find(day => day.date === today);
		const current = snapshot.current!.value;
		const daylight = !snapshot.localSolar && day?.sunrise !== undefined && day.sunset !== undefined
			? instant >= day.sunrise && instant < day.sunset : current.daylight ?? defaultDaylight;
		const readings = { ...current, daylight, ...(day?.sunrise !== undefined && { sunrise: day.sunrise }),
			...(day?.sunset !== undefined && { sunset: day.sunset }) };
		tiles = [{ readings: withWeatherSolar(readings, todaySolar) }];
	}
	else {
		const { start, end } = settings.presentation;
		const dayFormatter = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });
		tiles = Array.from({ length: end - start + 1 }, (_, index) => {
			const offset = start + index;
			const date = new Date(Date.parse(today + 'T00:00:00Z') + offset * 86_400_000);
			const dateKey = date.toISOString().slice(0, 10);
			const day = days.find(day => day.date === dateKey);
			const readings = day ? withWeatherSolar({ ...day, daylight: day.daylight ?? defaultDaylight }, offset === 0 ? todaySolar : solarForDate?.(dateKey)) : null;
			return { heading: offset === 0 ? 'Today' : dayFormatter.format(date), readings };
		});
		if (tiles.every(tile => !tile.readings)) {
			return null;
		}
	}

	const showTimestamp = stale && instant - product.asOf >= refreshMinutes * 60_000;
	const observedDate = showTimestamp ? weatherDate(product.asOf, snapshot.zone) : undefined;
	return {
		mode, tiles, zone: snapshot.zone,
		...(serverTimeZone && settings.fields.some(field => field === 'sunrise' || field === 'sunset')
			&& differentTimeZones(snapshot.zone, serverTimeZone) && { showSolarTimeZone: true }),
		...(observedDate && { asOf: 'As of ' + (observedDate === today ? '' : observedDate + ' ')
			+ localTime(product.asOf, snapshot.zone, settings.units, true) }),
		attribution: product.attribution, attributionLabel: product.attributionLabel, logo: snapshot.logo,
	};
}

/** Deterministic values labeled as sample weather for editing and visual checks. */
export function sampleWeatherView(settings: WeatherPresentation, instant: number, night = false, serverTimeZone?: string): WeatherView {
	const today = weatherDate(instant, 'UTC');
	const bulletin = settings.layout !== undefined && settings.layout !== 'adaptive';
	const sampleWeek = [
		[3, 56, 45], [1, 63, 47], [0, 68, 50], [3, 61, 48],
		[2, 58, 46], [0, 54, 42], [1, 57, 44], [2, 59, 46],
	] as const;
	const sample = (index: number): WeatherReadings => {
		const condition = weatherConditions[index % weatherConditions.length]!;
		const conditionLabel = condition.replaceAll('-', ' ').replace(/\b[a-z]/gu, letter => letter.toUpperCase());
		return { condition, conditionLabel, daylight: !night,
			temperature: 19, high: 21 - index, low: 11 - index, wind: 17 + index, gust: 31 + index, rate: 0.2,
			amount: index, chance: index / 8, precipitationType: index ? 'Rain' : 'None', sunrise: Date.parse(today + 'T06:41:00Z'),
			sunset: Date.parse(today + 'T17:52:00Z') };
	};
	const view = weatherView(settings, { zone: 'UTC', fetchedAt: instant,
		current: { value: bulletin ? { ...sample(3), conditionLabel: 'Light Rain',
			temperature: 11.1, feelsLike: 9.4, wind: 12.9, windDirection: 45, humidity: 0.92, pressure: 1012.2, visibility: 9700 }
			: { ...sample(night ? 1 : 2), feelsLike: 17, humidity: 0.78, pressure: 1015, visibility: 9500 },
		asOf: instant, expires: Infinity, attribution: '' },
		daily: { value: sampleWeek.map(([condition, high, low], index) => ({
			...(bulletin ? { ...sample(condition), high: (high - 32) / 1.8, low: (low - 32) / 1.8, daylight: !night && index !== 5 } : sample(index)),
			temperature: undefined, date: new Date(Date.parse(today + 'T00:00:00Z') + index * 86_400_000).toISOString().slice(0, 10),
		})), asOf: instant, expires: Infinity, attribution: '' },
	}, instant, false, serverTimeZone)!;
	return { ...view, sample: true };
}

/** Format a temperature in Celsius or Fahrenheit, preserving missing readings. */
export function formatWeatherTemperature(value: number | undefined, units: WeatherPresentation['units']): string {
	if (value === undefined) {
		return '—';
	}
	return (units === 'imperial' ? value * 1.8 + 32 : value).toFixed(0) + (units === 'imperial' ? '°F' : '°C');
}

/** Format probability and separate rain and snow measurements as plain reading text. */
export function formatWeatherPrecipitation(reading: WeatherReadings, units: WeatherPresentation['units'], mode: WeatherView['mode'] = 'current'): { chance?: string | undefined; values: string[] } {
	const { chance, amounts } = weatherPrecipitation(reading, units, mode);
	return { chance, values: amounts.map(({ value, unit, kind }) => value + unit + (kind ? ' ' + kind : '')) };
}

/** Convert a metric reading to the selected unit system, retaining real zero values. */
export function formatWeatherReading(field: WeatherField, reading: WeatherReadings | null, units: WeatherPresentation['units'], zone: string, showSolarTimeZone = false): string {
	const imperial = units === 'imperial';
	const number = (value: number | undefined, scale = 1, offset = 0, digits = 0): string =>
		value === undefined ? '—' : (value * scale + offset).toFixed(digits);
	const temperature = (value: number | undefined): string => formatWeatherTemperature(value, units);
	const speed = (value: number | undefined): string => value === undefined ? '—' : number(value, imperial ? 0.621371 : 1) + (imperial ? ' mph' : ' km/h');
	const solarTime = (value: number | undefined): string => value === undefined ? '—' : localTime(value, zone, units, showSolarTimeZone);

	if (!reading) {
		return '—';
	}
	switch (field) {
		case 'conditions': return reading.conditionLabel ?? '—';
		case 'temperature': {
			if (reading.temperature !== undefined) {
				return temperature(reading.temperature);
			}
			return reading.high === undefined && reading.low === undefined ? '—' : [temperature(reading.high), temperature(reading.low)].join(' / ');
		}
		case 'wind': {
			const compass = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
			const direction = reading.windDirection === undefined ? undefined : compass[Math.round(reading.windDirection / 45) % compass.length];
			return direction && reading.wind ? direction + ' ' + speed(reading.wind) : speed(reading.wind);
		}
		case 'gust': return speed(reading.gust);
		case 'precipitation': {
			const { chance, values } = formatWeatherPrecipitation(reading, units);
			return [chance, ...values].filter(Boolean).join(' · ') || '—';
		}
		case 'precipitationType': {
			const type = reading.precipitationType?.trim();
			return type && type.toLowerCase() !== 'none' ? type : '—';
		}
		case 'sunrise': return solarTime(reading.sunrise);
		case 'sunset': return solarTime(reading.sunset);
		case 'feelsLike': return temperature(reading.feelsLike);
		case 'humidity': return reading.humidity === undefined ? '—' : number(reading.humidity, 100) + '%';
		case 'pressure': return reading.pressure === undefined ? '—' : imperial
			? number(reading.pressure, 0.02953, 0, 2) + ' inHg' : number(reading.pressure) + ' hPa';
		case 'visibility': return reading.visibility === undefined ? '—' : imperial
			? number(reading.visibility, 1 / 1609.344) + ' mi' : number(reading.visibility, 0.001) + ' km';
	}
}
