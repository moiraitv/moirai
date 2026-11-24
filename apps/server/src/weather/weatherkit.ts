import { importPKCS8, SignJWT } from 'jose';
import sharp from 'sharp';
import { z } from 'zod';
import { weatherDate, weatherLocationSchema, weatherKitSourceSchema, type WeatherCondition, type WeatherDay, type WeatherProduct, type WeatherReadings, type WeatherSnapshot } from '@moirai/shared';

/** A grouped WeatherKit location request. */
export type WeatherLocation = z.infer<typeof weatherLocationSchema>;
/** Server-only WeatherKit configuration. */
export type WeatherKitConfig = Pick<z.infer<typeof weatherKitSourceSchema>, 'teamId' | 'serviceId' | 'keyId'> & { privateKey: string };

/** Fixed origin used for data and official attribution assets. */
const origin = 'https://weatherkit.apple.com';
/** WeatherKit limits a response to the requested products and forecast horizon. */
const maximumBody = 512 * 1024;
/** Optional metric reading accepted from Apple. */
const metric = z.number().nullish().transform(value => value ?? undefined);
/** Optional timestamp accepted from Apple, including unusual days with no solar event. */
const instant = z.iso.datetime({ offset: true }).nullish().transform(value => value ? Date.parse(value) : undefined);
/** Provider fields used to reject expired and temporarily unavailable products. */
const metadata = z.object({
	readTime: z.iso.datetime({ offset: true }), expireTime: z.iso.datetime({ offset: true }),
	attributionURL: z.string().max(512), temporarilyUnavailable: z.boolean().optional(),
});
/** Optional measurements shared by each WeatherKit product. */
const readings = z.object({
	conditionCode: z.string().regex(/^[A-Za-z]{1,48}$/u).optional(), daylight: z.boolean().optional(),
	temperature: metric, temperatureMax: metric, temperatureMin: metric, windSpeed: metric, highWindSpeed: metric,
	windGust: metric, precipitationIntensity: metric, precipitationAmount: metric, precipitationChance: metric,
	precipitationType: z.string().regex(/^[A-Za-z]{1,24}$/u).optional(), sunrise: instant, sunset: instant,
});
/** Decode each product independently so a partial response can still display useful weather. */
const products = {
	current: readings.extend({
		metadata, temperatureApparent: metric, humidity: metric, pressure: metric, visibility: metric, windDirection: metric,
	}),
	daily: z.object({ metadata, days: z.array(readings.extend({
		forecastStart: z.iso.datetime({ offset: true }),
		snowfallAmount: metric.catch(undefined),
		daytimeForecast: readings.nullish(), overnightForecast: readings.nullish(),
	})).max(12) }),
	hourly: z.object({ metadata, hours: z.array(readings.extend({ forecastStart: z.iso.datetime({ offset: true }) })).max(250) }),
};

/** Group Apple's documented WeatherCondition cases by artwork, with Smoke as an alias. */
const conditions: Record<string, WeatherCondition> = {
	Clear: 'clear', MostlyClear: 'clear', PartlyCloudy: 'partly-cloudy', MostlyCloudy: 'partly-cloudy',
	Cloudy: 'overcast', Windy: 'windy', Breezy: 'partly-cloudy', Hot: 'extreme-heat', Frigid: 'extreme-cold',
	Drizzle: 'rain', HeavyRain: 'rain', Rain: 'rain', SunShowers: 'rain', TropicalStorm: 'rain', Hurricane: 'hurricane',
	Flurries: 'snow', Snow: 'snow', HeavySnow: 'snow', SunFlurries: 'snow', Blizzard: 'snow', BlowingSnow: 'snow',
	FreezingDrizzle: 'mixed', FreezingRain: 'mixed', Hail: 'hail', Sleet: 'mixed', WintryMix: 'mixed',
	IsolatedThunderstorms: 'thunderstorms', ScatteredThunderstorms: 'thunderstorms', Thunderstorms: 'thunderstorms', StrongStorms: 'thunderstorms',
	Foggy: 'fog', Haze: 'fog', Smoky: 'smoky', Smoke: 'smoky', BlowingDust: 'blowing-dust',
};

/** A provider failure whose public description can safely omit credential and response data. */
export class WeatherProviderError extends Error {
	constructor(readonly status?: number, readonly retryAfterMs = 0, message?: string) {
		super(message ?? (status === 401 || status === 403 ? 'WeatherKit rejected the credentials.' : 'WeatherKit could not provide weather data.'));
	}

	/** Whether another request in the same prefetch window is worthwhile. */
	get retryable(): boolean {
		return this.status === undefined || this.status === 429 || this.status >= 500;
	}
}

/** Keep only a provider error's numeric status for playback diagnostics. */
export function weatherProviderStatus(error: unknown): number | undefined {
	return error instanceof WeatherProviderError ? error.status : undefined;
}

/** Validate that a key can sign Apple tokens without exposing parse errors. */
export async function validateWeatherKey(value: string): Promise<void> {
	await importPKCS8(value, 'ES256');
}

/** Normalize coordinates before both looking up the zone and contacting a provider. */
export function canonicalWeatherLocation(location: WeatherLocation): WeatherLocation {
	const latitude = Number(location.latitude.toFixed(4)) || 0;
	const longitude = Number(location.longitude.toFixed(4)) || 0;
	return { latitude, longitude: longitude === 180 ? -180 : longitude };
}

/** Render provider enum names as recognizable weather descriptions. */
function words(value: string): string {
	return value.replace(/([a-z])([A-Z])/gu, '$1 $2');
}

/** Convert common Apple fields without inventing missing or zero measurements. */
function normalizeReading(data: z.infer<typeof readings>, daylight: boolean): WeatherReadings {
	const code = data.conditionCode;
	const condition = code && Object.hasOwn(conditions, code) ? conditions[code]! : null;
	const type = data.precipitationType ? words(data.precipitationType)
		: condition === 'rain' || condition === 'hurricane' ? 'Rain'
			: condition === 'snow' ? 'Snow' : condition === 'hail' ? 'Hail' : condition === 'mixed' ? 'Mixed' : undefined;
	return {
		condition, conditionLabel: code ? words(code) : null, daylight,
		temperature: data.temperature, high: data.temperatureMax, low: data.temperatureMin, wind: data.highWindSpeed ?? data.windSpeed,
		gust: data.windGust, rate: data.precipitationIntensity, amount: data.precipitationAmount,
		chance: data.precipitationChance, precipitationType: type, sunrise: data.sunrise, sunset: data.sunset,
	};
}

/** Build a bounded product with the official HTTPS attribution link. */
function product<T>(details: z.infer<typeof metadata>, value: T, now: number): WeatherProduct<T> | undefined {
	const expires = Date.parse(details.expireTime);
	const attribution = URL.canParse(details.attributionURL, origin) ? new URL(details.attributionURL, origin) : undefined;
	if (details.temporarilyUnavailable || expires <= now || !attribution || attribution.username || attribution.password) {
		return undefined;
	}
	if (attribution.protocol !== 'https:' || !attribution.hostname.replace(/\.$/u, '').endsWith('.apple.com')) {
		return undefined;
	}
	return { value, expires, receivedAt: now, asOf: Date.parse(details.readTime), attribution: attribution.href };
}

/** Use the maximum reported speed across available forecast readings. */
function peak(...values: (number | undefined)[]): number | undefined {
	const valid = values.filter((value): value is number => value !== undefined);
	return valid.length ? Math.max(...valid) : undefined;
}

/** Keep products independently usable and aggregate hourly wind against local forecast dates. */
export function normalizeWeatherKit(payload: unknown, zone: string, now: number): WeatherSnapshot {
	const data = z.object({ currentWeather: z.unknown().optional(), forecastDaily: z.unknown().optional(), forecastHourly: z.unknown().optional() }).safeParse(payload).data;
	const current = products.current.safeParse(data?.currentWeather).data;
	const daily = products.daily.safeParse(data?.forecastDaily).data;
	const hourly = products.hourly.safeParse(data?.forecastHourly).data;
	const hours = hourly && product(hourly.metadata, hourly.hours, now);
	const peaks = new Map<string, { wind?: number | undefined; gust?: number | undefined }>();
	for (const hour of hours?.value ?? []) {
		const date = weatherDate(Date.parse(hour.forecastStart), zone);
		const prior = peaks.get(date);
		peaks.set(date, { wind: peak(prior?.wind, hour.windSpeed), gust: peak(prior?.gust, hour.windGust) });
	}

	const days: WeatherDay[] = (daily?.days ?? []).map(day => {
		const date = weatherDate(Date.parse(day.forecastStart), zone);
		const summary = normalizeReading(day, true);
		const rainReported = /^(rain|mixed)$/iu.test(summary.precipitationType ?? '') || summary.condition === 'rain' || summary.condition === 'hurricane';
		return { ...summary, date, temperature: undefined, rainAmount: rainReported ? day.precipitationAmount : undefined,
			snowAmount: day.snowfallAmount, wind: peak(summary.wind, day.daytimeForecast?.windSpeed, day.overnightForecast?.windSpeed, peaks.get(date)?.wind),
			gust: peak(summary.gust, day.daytimeForecast?.windGust, day.overnightForecast?.windGust, peaks.get(date)?.gust) };
	});
	const conditions = current && product(current.metadata, {
		...normalizeReading(current, current.daylight ?? true), feelsLike: current.temperatureApparent,
		humidity: current.humidity, pressure: current.pressure, visibility: current.visibility, windDirection: current.windDirection,
	}, now);
	return { zone, fetchedAt: now, current: conditions, daily: daily && days.length ? product(daily.metadata, days, now) : undefined };
}

/** Read a provider response without allocating its entire untrusted body in one operation. */
export async function boundedBody(response: Response): Promise<Buffer> {
	const reader = response.body?.getReader();
	if (!reader) {
		throw new WeatherProviderError(422);
	}
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				return Buffer.concat(chunks);
			}
			length += value.length;
			if (length > maximumBody) {
				throw new WeatherProviderError(422);
			}
			chunks.push(value);
		}
	}
	finally {
		await reader.cancel().catch(() => {});
	}
}

/** Translate Retry-After delta seconds or an HTTP date to a delay. */
export function retryDelay(value: string | null): number {
	if (!value) {
		return 0;
	}
	return /^\d+$/u.test(value) ? Number(value) * 1_000 : Math.max(0, Date.parse(value) - Date.now()) || 0;
}

/** Request WeatherKit data and reuse its official logo across locations. */
export class WeatherKit {
	private logo?: string;

	constructor(private readonly request: typeof fetch = fetch) {}

	/** Send a request to Apple's fixed origin with redirects disabled. */
	private async get(path: string, signal: AbortSignal, token?: string): Promise<Buffer> {
		const response = await this.request(origin + path, { signal, redirect: 'error',
			...(token && { headers: { Authorization: 'Bearer ' + token } }) });
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new WeatherProviderError(response.status, retryDelay(response.headers.get('retry-after')));
		}
		return boundedBody(response);
	}

	/** Cache Apple's white logo for the weather panel's dark background. */
	private async attribution(signal: AbortSignal): Promise<string> {
		if (this.logo) {
			return this.logo;
		}
		const data = z.object({ 'logoDark@2x': z.string().max(512).regex(/^\/(?!\/)[\w/@%. -]+$/u) }).parse(
			JSON.parse((await this.get('/attribution/en-US', signal)).toString()),
		);
		const asset = await this.get(data['logoDark@2x'], signal);
		const image = sharp(asset, { limitInputPixels: 262_144 });
		if ((await image.metadata()).format !== 'png') {
			throw new WeatherProviderError(422);
		}
		const png = await image.resize({ width: 240, withoutEnlargement: true }).png().toBuffer();
		return (this.logo = 'data:image/png;base64,' + png.toString('base64'));
	}

	/** Fetch a location's current and daily products together with hourly wind coverage. */
	async fetch(config: WeatherKitConfig, location: WeatherLocation, signal: AbortSignal): Promise<WeatherSnapshot> {
		const { latitude, longitude } = canonicalWeatherLocation(location);
		const { find } = await import('geo-tz');
		const zone = find(latitude, longitude)[0] ?? 'UTC';
		const key = await importPKCS8(config.privateKey, 'ES256');
		const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: config.keyId, id: config.teamId + '.' + config.serviceId })
			.setIssuer(config.teamId).setSubject(config.serviceId).setIssuedAt().setExpirationTime('10m').sign(key);
		const query = new URLSearchParams({ timezone: zone, dataSets: 'currentWeather,forecastDaily,forecastHourly' });
		const [body, logo] = await Promise.all([
			this.get('/api/v1/weather/en-US/' + latitude + '/' + longitude + '?' + query, signal, token),
			this.attribution(signal),
		]);
		let payload: unknown;
		try {
			payload = JSON.parse(body.toString());
		}
		catch {
			throw new WeatherProviderError(422);
		}
		const snapshot = normalizeWeatherKit(payload, zone, Date.now());
		if (!snapshot.current && !snapshot.daily) {
			throw new WeatherProviderError();
		}
		return { ...snapshot, logo };
	}
}
