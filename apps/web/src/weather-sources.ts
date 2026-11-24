import { weatherConditions, type WeatherSourceDetail, type WeatherSourceKind, type WeatherSourceSave, type WeatherSourceSummary, type WeatherSourceTestResult } from '@moirai/shared';
import { request } from './api';

/** Shared route for the settings collection and Graphics source picker. */
const endpoint = '/api/v1/data-sources/weather';

/** Editable JSON parser example covering both return shapes and every supported reading. */
export const customWeatherStarterScript = `// Adapt these property names to your endpoint. Omit readings your provider does not supply.
// Read current fields from the root or "current", and forecasts from "daily.days".
// All timestamps are Unix milliseconds. asOf and expiresAt are optional.

function parseCurrent(text, context) {
	const data = JSON.parse(text);
	const current = data.current ?? data;
	return {
		asOf: current.asOf,
		expiresAt: current.expiresAt,
		readings: weatherReadings(current),
	};
}

function parseDaily(text, context) {
	const { daily } = JSON.parse(text);
	if (!Array.isArray(daily?.days) || daily.days.length === 0) {
		return;
	}

	return {
		asOf: daily.asOf,
		expiresAt: daily.expiresAt,
		days: daily.days.slice(0, 8).map(day => ({
			date: day.date, // Unique location-local date in YYYY-MM-DD format
			...weatherReadings(day),
		})),
	};
}

function weatherReadings(data) {
	return {
		// condition accepts null or one of these codes:
		// ${weatherConditions.join(', ')}
		condition: data.condition,
		conditionLabel: data.conditionLabel, // e.g. "Light rain"
		daylight: data.daylight, // true for day, false for night
		temperature: data.temperature, // °C
		feelsLike: data.feelsLike, // °C
		high: data.high, // Forecast high, °C
		low: data.low, // Forecast low, °C
		humidity: data.humidity, // 0–1
		pressure: data.pressure, // hPa
		visibility: data.visibility, // metres
		wind: data.wind, // km/h
		windDirection: data.windDirection, // Degrees from north
		gust: data.gust, // km/h
		rate: data.rate, // Precipitation rate, mm/h
		amount: data.amount, // Precipitation amount, mm
		rainAmount: data.rainAmount, // Rain accumulation, mm
		snowAmount: data.snowAmount, // Snowfall accumulation, mm
		rainRate: data.rainRate, // Rain rate, mm/h
		snowRate: data.snowRate, // Snowfall rate, mm/h
		chance: data.chance, // Precipitation chance, 0–1
		precipitationType: data.precipitationType, // e.g. "Rain"
		sunrise: data.sunrise,
		sunset: data.sunset,
	};
}`;

/** Titles and descriptions for source types in Settings and Graphics. */
export const weatherSourceTypes: Record<WeatherSourceKind, { title: string; detail: string }> = {
	weatherkit: { title: 'WeatherKit', detail: 'Apple weather with current conditions and forecasts worldwide' },
	noaa: { title: 'NOAA', detail: 'U.S. National Weather Service forecasts and station observations' },
	'open-meteo': { title: 'Open-Meteo', detail: 'Global current conditions and forecasts with public and commercial access' },
	openweathermap: { title: 'OpenWeatherMap', detail: 'Global current conditions and forecasts with One Call 4.0' },
	custom: { title: 'Custom', detail: 'Fetch an endpoint and parse its response with JavaScript' },
};

/** Load summaries without the saved scripts or secrets. */
export function listWeatherSources(): Promise<WeatherSourceSummary[]> {
	return request(endpoint);
}

/** Load the safe detail for editing one saved source. */
export function getWeatherSource(id: string): Promise<WeatherSourceDetail> {
	return request(endpoint + '/' + encodeURIComponent(id));
}

/** Save a complete draft, optionally replacing its saved credentials. */
export function saveWeatherSource(draft: WeatherSourceSave, id?: string): Promise<WeatherSourceDetail> {
	return request(id ? endpoint + '/' + encodeURIComponent(id) : endpoint, {
		method: id ? 'PUT' : 'POST', body: JSON.stringify(draft),
	});
}

/** Delete one unused weather source. */
export function deleteWeatherSource(id: string): Promise<void> {
	return request(endpoint + '/' + encodeURIComponent(id), { method: 'DELETE' });
}

/** Fetch normalized readings without committing the draft. */
export function testWeatherSource(draft: WeatherSourceSave, location: { latitude: number; longitude: number }, id: string | undefined, signal: AbortSignal): Promise<WeatherSourceTestResult> {
	return request(endpoint + '/test', { method: 'POST', signal, body: JSON.stringify({ ...draft, location, id }) });
}
