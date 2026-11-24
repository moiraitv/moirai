import { z } from 'zod';
import { parseExternalMediaUrl } from './external-media-url.js';
import { weatherConditions, weatherLocationSchema, weatherRefreshMinutesSchema, WEATHER_KEY_INPUT_LIMIT } from './weather.js';

/** Configurable providers, in editor order. */
export const weatherSourceKinds = ['weatherkit', 'noaa', 'open-meteo', 'openweathermap', 'custom'] as const;
/** Configuration types supported by the weather registry. */
export type WeatherSourceKind = typeof weatherSourceKinds[number];

/** Substitute only canonical coordinates into the path or query. */
export function weatherEndpoint(template: string, latitude: number, longitude: number): URL {
	const replaced = template.replaceAll('{latitude}', String(latitude)).replaceAll('{longitude}', String(longitude));
	const { url: address } = parseExternalMediaUrl(replaced, 'http-file');
	const origin = /^https?:\/\/[^/?#]+/iu.exec(template)?.[0];
	if (!origin || /[{}]/u.test(origin) || !address) {
		throw new Error('Use an HTTP(S) endpoint with coordinate placeholders in its path or query.');
	}
	return address;
}

/** Safe, persisted fields shared by source types. */
const base = z.object({ name: z.string().trim().min(1).max(120), refreshMinutes: weatherRefreshMinutesSchema });
/** Public WeatherKit identifiers used to sign requests. */
export const weatherKitSourceSchema = base.extend({
	type: z.literal('weatherkit'), teamId: z.string().trim().regex(/^[A-Z0-9]{10}$/u),
	serviceId: z.string().trim().max(256).regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u),
	keyId: z.string().trim().regex(/^[A-Z0-9]{10}$/u),
}).strict();
/** NOAA options override discovery for all layers using this source. */
export const noaaWeatherSourceSchema = base.extend({
	type: z.literal('noaa'), contact: z.email().max(254),
	grid: z.string().trim().toUpperCase().regex(/^[A-Z]{3}\/\d{1,4},\d{1,4}$/u).optional(),
	station: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3,12}$/u).optional(),
}).strict();
/** The selected Open-Meteo access plan determines the fixed API host. */
export const openMeteoSourceSchema = base.extend({
	type: z.literal('open-meteo'), access: z.enum(['public', 'commercial']).default('public'),
}).strict();
/** OpenWeatherMap uses the One Call 4.0 subscription. */
export const openWeatherMapSourceSchema = base.extend({ type: z.literal('openweathermap') }).strict();
/** A custom script parses one response from a fixed origin. */
export const customWeatherSourceSchema = base.extend({
	type: z.literal('custom'), endpoint: z.string().trim().max(4096), allowLan: z.boolean(),
	script: z.string().trim().min(1).max(16_384), requiresHeaders: z.boolean(),
}).strict().superRefine((record, ctx) => {
	try {
		const address = weatherEndpoint(record.endpoint, 0, 0);
		if (address.protocol === 'http:' && !record.allowLan) {
			throw new Error('Use HTTPS or explicitly allow this LAN endpoint.');
		}
	}
	catch {
		ctx.addIssue({ code: 'custom', path: ['endpoint'], message: 'Enter an HTTPS endpoint or allow an exact LAN origin. Placeholders belong in the path or query.' });
	}
});
/** Credential-free source definitions that can travel in backups. */
export const weatherSourceConfigSchema = z.discriminatedUnion('type', [
	weatherKitSourceSchema, noaaWeatherSourceSchema, openMeteoSourceSchema, openWeatherMapSourceSchema, customWeatherSourceSchema,
]);
/** Portable source definition. */
export type WeatherSourceConfig = z.infer<typeof weatherSourceConfigSchema>;

/** Identify the built-in plans that store a write-only API key. */
export function weatherSourceRequiresApiKey(config: WeatherSourceConfig): boolean {
	return config.type === 'openweathermap' || config.type === 'open-meteo' && config.access === 'commercial';
}

/** Prevent credential headers from overriding connection or message framing. */
const forbiddenHeaders = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'keep-alive', 'expect', 'proxy-authorization', 'proxy-connection', 'accept-encoding', 'forwarded']);
/** Author-supplied headers are private and apply only to this source origin. */
export const weatherHeadersSchema = z.record(z.string().regex(/^[!#$%&'*+.^_\x60|~\da-z-]{1,80}$/iu), z.string().min(1).max(2048).regex(/^[\x20-\x7e]+$/u))
	.refine(headers => {
		const keys = Object.keys(headers).map(key => key.toLowerCase());
		return keys.length <= 12 && new Set(keys).size === keys.length
			&& keys.every(key => !forbiddenHeaders.has(key) && !key.startsWith('x-forwarded-') && !['__proto__', 'constructor', 'prototype'].includes(key));
	}, 'Use up to 12 distinct request headers without connection or forwarding headers');
/** Limit API keys to printable, non-space characters accepted by the provider query. */
export const WEATHER_API_KEY_LIMIT = 256;

/** Secret fields are replacement-only. An empty Custom header set clears saved headers. */
export const weatherSourceCredentialsSchema = z.object({
	privateKey: z.string().trim().min(1).max(WEATHER_KEY_INPUT_LIMIT).optional(),
	apiKey: z.string().trim().min(1).max(WEATHER_API_KEY_LIMIT).regex(/^[\x21-\x7e]+$/u, 'Enter an API key without spaces.').optional(),
	headers: weatherHeadersSchema.optional(),
}).strict().meta({ writeOnly: true });
/** Credentials kept out of source responses and backups. */
export type WeatherSourceCredentials = z.infer<typeof weatherSourceCredentialsSchema>;
/** Draft fields submitted by the source editor. */
export const weatherSourceSaveSchema = z.object({ config: weatherSourceConfigSchema, credentials: weatherSourceCredentialsSchema.optional() }).strict();
/** Source draft for create, update, or test. */
export type WeatherSourceSave = z.input<typeof weatherSourceSaveSchema>;
/** Safe pick-list entry. */
export const weatherSourceSummarySchema = z.object({ id: z.uuid(), name: z.string(), type: z.enum(weatherSourceKinds),
	status: z.enum(['available', 'needs-credentials']) }).strict();
/** Source metadata visible in list and picker. */
export type WeatherSourceSummary = z.infer<typeof weatherSourceSummarySchema>;
/** Full nonsecret configuration. */
export const weatherSourceDetailSchema = weatherSourceSummarySchema.extend({ config: weatherSourceConfigSchema, hasCredentials: z.boolean() });
/** Editable source and its credential status. */
export type WeatherSourceDetail = z.infer<typeof weatherSourceDetailSchema>;
/** Test a draft at a representative location without saving it. */
export const weatherSourceTestSchema = weatherSourceSaveSchema.extend({ id: z.uuid().optional(), location: weatherLocationSchema });

/** Accept only instants representable by the date and time formatters. */
const weatherTimestamp = z.number().int().min(0).max(8_640_000_000_000_000);

/** Canonical weather measurements accepted from a parser or displayed as test results. */
export const weatherReadingsSchema = z.object({
	condition: z.enum(weatherConditions).nullable().default(null), conditionLabel: z.string().trim().min(1).max(48).nullable().default(null),
	daylight: z.boolean().optional(), temperature: z.number().optional(), feelsLike: z.number().optional(), high: z.number().optional(), low: z.number().optional(),
	humidity: z.number().min(0).max(1).optional(), pressure: z.number().positive().optional(), visibility: z.number().nonnegative().optional(),
	wind: z.number().nonnegative().optional(), windDirection: z.number().min(0).max(360).optional(), gust: z.number().nonnegative().optional(),
	rate: z.number().nonnegative().optional(), amount: z.number().nonnegative().optional(), chance: z.number().min(0).max(1).optional(),
	rainAmount: z.number().nonnegative().optional(), snowAmount: z.number().nonnegative().optional(),
	rainRate: z.number().nonnegative().optional(), snowRate: z.number().nonnegative().optional(),
	precipitationType: z.string().trim().min(1).max(32).optional(), sunrise: weatherTimestamp.optional(), sunset: weatherTimestamp.optional(),
}).strict();
/** One location-local calendar day in a Custom forecast. */
export const weatherParserDaySchema = weatherReadingsSchema.extend({ date: z.iso.date() });
/** The workbench only returns validated measurements, never a source response. */
export const weatherSourceTestResultSchema = z.object({
	zone: z.string(), current: weatherReadingsSchema.optional(), daily: z.array(weatherParserDaySchema).max(8).optional(),
	warnings: z.array(z.string().max(200)).max(2).optional(),
}).strict();
/** Sanitized draft test results. */
export type WeatherSourceTestResult = z.infer<typeof weatherSourceTestResultSchema>;
