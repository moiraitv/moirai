import type { WeatherProduct } from '@moirai/shared';
import { boundedBody, retryDelay, WeatherProviderError } from './weatherkit.js';

/** Default validity for providers that do not publish an expiry. */
const maximumAgeMs = 2 * 60 * 60_000;

/** Fetch a fixed provider endpoint without following redirects or surfacing the request URL. */
export async function fetchProviderJson(request: typeof fetch, url: URL, name: string, signal: AbortSignal): Promise<unknown> {
	let response: Response;
	try {
		response = await request(url, { signal, redirect: 'error', headers: { Accept: 'application/json' } });
	}
	catch {
		signal.throwIfAborted();
		throw new WeatherProviderError(undefined, 0, name + ' could not be reached.');
	}

	if (!response.ok) {
		void response.body?.cancel().catch(() => {});
		let message = name + ' returned HTTP ' + response.status + '.';
		if ([401, 402, 403].includes(response.status)) {
			message = name + ' denied access. Check your API key and subscription.';
		}
		else if (response.status === 429) {
			message = name + ' rate limit reached. Try again later or check your plan limits.';
		}
		throw new WeatherProviderError(response.status, retryDelay(response.headers.get('retry-after')), message);
	}

	let body: Buffer;
	try {
		body = await boundedBody(response);
	}
	catch (error) {
		signal.throwIfAborted();
		if (error instanceof WeatherProviderError) {
			throw new WeatherProviderError(422, 0, name + ' returned an empty or oversized weather response.');
		}
		throw new WeatherProviderError(undefined, 0, name + ' interrupted the weather response.');
	}
	try {
		return JSON.parse(body.toString('utf8')) as unknown;
	}
	catch {
		throw new WeatherProviderError(422, 0, name + ' returned an invalid weather response.');
	}
}

/** Give a normalized product without explicit expiry two hours of provider validity after receipt. */
export function weatherProduct<T>(value: T, asOf: number, receivedAt: number, attribution: string, attributionLabel: string): WeatherProduct<T> {
	return { value, asOf, receivedAt, expires: receivedAt + maximumAgeMs, attribution, attributionLabel };
}
