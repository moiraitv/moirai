import { addAbortListener } from 'node:events';
import { z } from 'zod';
import {
	weatherEndpoint, weatherParserDaySchema, weatherReadingsSchema,
	type WeatherProduct, type WeatherReadings, type WeatherSnapshot, type WeatherSourceConfig,
} from '@moirai/shared';
import { openExternalMedia } from '../media/external-media-http.js';
import { forkResolverWorker } from '../media/external-resolver-runtime.js';
import { canonicalWeatherLocation, retryDelay, WeatherProviderError, type WeatherLocation } from './weatherkit.js';

/** Product timestamps are optional Unix milliseconds. */
const productTimes = z.object({ asOf: z.number().int().nonnegative().optional(), expiresAt: z.number().int().positive().optional() });
/** Validate parser outputs independently and reject duplicate forecast dates. */
const currentResult = productTimes.extend({ readings: weatherReadingsSchema.refine(hasReading) }).strict();
const dailyResult = productTimes.extend({ days: z.array(weatherParserDaySchema.refine(hasReading)).min(1).max(8)
	.refine(days => new Set(days.map(day => day.date)).size === days.length) }).strict();
/** Parser input and output are bounded independently of the guest's memory. */
const maxResponseBytes = 512 * 1024;

/** Require at least one displayable reading, apart from date and lighting hints. */
function hasReading(value: z.infer<typeof weatherReadingsSchema>): boolean {
	return Object.entries(value).some(([key, entry]) => key !== 'date' && key !== 'daylight' && entry != null);
}

/** Decode the bounded output without spreading unvalidated guest fields into snapshots. */
function parseProduct<T>(raw: string | null, schema: z.ZodType<T>): T | undefined {
	try {
		return raw ? schema.safeParse(JSON.parse(raw)).data : undefined;
	}
	catch {
		return undefined;
	}
}

/** Wait for a networkless parser and kill it on every terminal path. */
function runParser(text: string, script: string, context: string, signal: AbortSignal): Promise<[string | null, string | null]> {
	signal.throwIfAborted();
	const child = forkResolverWorker();
	return new Promise<[string | null, string | null]>((resolve, reject) => {
		const fail = () => reject(new WeatherProviderError(422, 0, 'Custom weather parser could not produce valid readings.'));
		const abort = addAbortListener(signal, () => reject(signal.reason));
		child.once('exit', fail);
		child.once('error', fail);
		child.once('message', (message: { type: string; output?: [string | null, string | null] }) => {
			if (message.type === 'result' && message.output) {
				resolve(message.output);
			}
			else {
				fail();
			}
		});
		child.once('close', () => abort[Symbol.dispose]());
		child.send({ type: 'weather', script, text, context, timeoutMs: 100 }, error => {
			if (error) {
				fail();
			}
		});
	}).finally(() => child.kill('SIGKILL'));
}

/** Turn missing parser fields into the same optional data used by Graphics. */
function readings(value: z.infer<typeof weatherReadingsSchema>): WeatherReadings {
	return { ...value, daylight: value.daylight ?? true };
}

/** Honor explicit parser expiry and supply a default when the response omits it. */
function product<T>(value: T, dates: z.infer<typeof productTimes>, now: number): WeatherProduct<T> | undefined {
	const expires = dates.expiresAt ?? now + 120 * 60_000;
	if (expires <= now || (dates.asOf ?? now) > now + 60_000) {
		return undefined;
	}
	return { value, expires, asOf: dates.asOf ?? now, receivedAt: now, attribution: '' };
}

/** Perform a single bounded upstream GET, then parse its text with no guest network access. */
export async function fetchCustomWeather(
	config: Extract<WeatherSourceConfig, { type: 'custom' }>,
	headers: Record<string, string> | undefined,
	requested: WeatherLocation,
	signal: AbortSignal,
): Promise<WeatherSnapshot> {
	const location = canonicalWeatherLocation(requested);
	const address = weatherEndpoint(config.endpoint, location.latitude, location.longitude);
	let text: string;
	try {
		const { response } = await openExternalMedia(address, config.allowLan ? address.origin : null, signal, undefined, {
			forwardStatus: true, ...(headers && { headers }), requirePrivate: address.protocol === 'http:',
		});
		try {
			const status = response.statusCode ?? 502;
			if (status !== 200) {
				throw new WeatherProviderError(status, retryDelay(response.headers['retry-after'] ?? null), 'Custom weather endpoint returned HTTP ' + status + '.');
			}

			const chunks: Buffer[] = [];
			let bytes = 0;
			for await (const chunk of response as AsyncIterable<Buffer>) {
				bytes += chunk.length;
				if (bytes > maxResponseBytes) {
					throw new WeatherProviderError(422, 0, 'Custom weather response exceeds 512 KiB.');
				}
				chunks.push(chunk);
			}
			text = Buffer.concat(chunks, bytes).toString('utf8');
		}
		finally {
			response.destroy();
		}
	}
	catch (error) {
		signal.throwIfAborted();
		throw error instanceof WeatherProviderError ? error : new WeatherProviderError(undefined, 0, 'Custom weather endpoint could not be reached. Check its address, protocol, and LAN access.');
	}

	const { find } = await import('geo-tz');
	const zone = find(location.latitude, location.longitude)[0] ?? 'UTC';
	const now = Date.now();
	const [rawCurrent, rawDaily] = await runParser(text, config.script, JSON.stringify({ ...location, zone, now }), signal);
	const parsedCurrent = parseProduct(rawCurrent, currentResult);
	const parsedDaily = parseProduct(rawDaily, dailyResult);
	const current = parsedCurrent && product(readings(parsedCurrent.readings), parsedCurrent, now);
	const daily = parsedDaily && product(parsedDaily.days.map(day => ({ ...readings(day), date: day.date })), parsedDaily, now);
	if (!current && !daily) {
		throw new WeatherProviderError(422, 0, 'Custom weather returned no valid products. Check the parser functions and their return values.');
	}
	return { zone, fetchedAt: now, current, daily };
}
