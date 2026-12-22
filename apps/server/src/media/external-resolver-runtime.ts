import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ExternalResolverCreate } from '@moirai/shared';
import { openExternalMedia } from './external-media-http.js';
import { externalMediaUrl } from './external-media-url.js';

/** Wall time for the helper, including startup and all upstream requests. */
const RESOLVER_TIMEOUT_MS = 5_000;
/** Keep an optional provider check short enough to leave the normal playback path time to start. */
export const AVAILABILITY_TIMEOUT_MS = 1_500;
/** Allow an already requested status response to finish without admitting another request. */
const AVAILABILITY_FINISH_GRACE_MS = 500;
/** Bound provider requests and total bytes across parallel reads. */
const MAX_REQUESTS = 4;
const MAX_RESPONSE_BYTES = 512 * 1024;
/** Hard V8 limit of 32 MiB for each WebAssembly linear memory. */
const WASM_MAX_PAGES = 512;

/** Start a networkless helper with strictly bounded V8 and WebAssembly memory. */
export function forkResolverWorker() {
	const compiled = new URL('./external-resolver-worker.js', import.meta.url);
	const helper = existsSync(compiled) ? compiled : new URL('./external-resolver-worker.ts', import.meta.url);
	return fork(fileURLToPath(helper), [], {
		execArgv: [`--wasm-max-mem-pages=${WASM_MAX_PAGES}`, '--max-old-space-size=32'],
		env: {},
		stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
	});
}

/** Browser-safe issue text with no guest data or upstream addresses. */
export class ExternalResolverExecutionError extends Error {
	constructor(message: string) {
		super(message);
	}
}

/** A parsed, authorized result. Omitted upstream expiry uses the normal refresh interval. */
export interface ResolvedExternalUrl {
	url: URL;
	expiresAt: number | null;
}

/** Match explicit origins and public-only HTTPS subdomains before pinned DNS checks. */
export function resolverAllowedOrigin(url: URL, resolver: ExternalResolverCreate): string | null {
	if (resolver.lanOrigins.includes(url.origin)) {
		return url.origin;
	}
	if (resolver.publicOrigins.some(rule => rule === url.origin
		|| (rule.startsWith('https://*.') && url.protocol === 'https:' && !url.port && url.hostname.endsWith(rule.slice(9))))) {
		return null;
	}
	throw new ExternalResolverExecutionError('The resolver destination is outside its allowed origins');
}

/** Own bounded execution slots and broker all network access outside the sandbox. */
export class ExternalResolverRuntime {
	private readonly active = new Set<AbortController>();
	private testing = false;
	private closed = false;

	/** Run one short-lived resolver; draft tests can occupy at most one slot. */
	async run(resolver: ExternalResolverCreate, input: URL, test = false, signal?: AbortSignal): Promise<ResolvedExternalUrl> {
		const output = await this.execute(resolver, input, test, false, signal);
		try {
			const [address, expiresAt] = JSON.parse(output) as [string, number | null];
			const url = externalMediaUrl(address, 'hls-live');
			resolverAllowedOrigin(url, resolver);
			if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) {
				throw new ExternalResolverExecutionError('The resolved URL is expired');
			}
			return { url, expiresAt };
		}
		catch (error) {
			throw error instanceof ExternalResolverExecutionError ? error
				: new ExternalResolverExecutionError('External resolver returned an invalid HLS URL');
		}
	}

	/** Only literal booleans from the hook can confirm a provider's state. */
	async availability(resolver: ExternalResolverCreate, input: URL, signal: AbortSignal): Promise<boolean | null | undefined> {
		if (!resolver.script.includes('checkAvailability')) {
			return undefined;
		}
		const result = await this.execute(resolver, input, false, true, signal);
		if (result === 'missing') {
			return undefined;
		}
		return result === 'true' ? true : result === 'false' ? false : null;
	}

	/** Share the existing sandbox capacity and cancellation across both entry points. */
	private async execute(resolver: ExternalResolverCreate, input: URL, test: boolean, check: boolean, signal?: AbortSignal): Promise<string> {
		if (this.closed || this.active.size >= 2 || (test && this.testing)) {
			throw new ExternalResolverExecutionError('External resolver capacity is busy');
		}
		const controller = new AbortController();
		this.active.add(controller);
		this.testing ||= test;
		const timeoutMs = check ? AVAILABILITY_TIMEOUT_MS : RESOLVER_TIMEOUT_MS;
		const timeout = AbortSignal.timeout(timeoutMs + (check ? AVAILABILITY_FINISH_GRACE_MS : 0));
		const operation = AbortSignal.any([controller.signal, timeout, ...(signal ? [signal] : [])]);
		try {
			return await this.invoke(resolver, input, operation, check, timeoutMs);
		}
		finally {
			controller.abort();
			this.active.delete(controller);
			if (test) {
				this.testing = false;
			}
		}
	}

	/** Stop all helpers and prevent new jobs during shutdown. */
	close(): void {
		this.closed = true;
		for (const controller of this.active) {
			controller.abort();
		}
	}

	/** Keep guest code, QuickJS memory, and guest failures out of the HTTP process. */
	private invoke(resolver: ExternalResolverCreate, input: URL, signal: AbortSignal, check: boolean, timeoutMs: number): Promise<string> {
		signal.throwIfAborted();
		const target = check ? performance.now() + timeoutMs : Infinity;
		const child = forkResolverWorker();
		let requests = 0;
		let bytes = 0;

		/** Share the request budget across script calls and every redirect hop. */
		const countRequest = () => {
			if (performance.now() >= target) {
				throw new ExternalResolverExecutionError('External source check exceeded its request deadline');
			}
			if (++requests > MAX_REQUESTS) {
				throw new ExternalResolverExecutionError('External resolver exceeded its request budget');
			}
		};

		/** Keep one byte budget across all active GETs. */
		const fetchText = async (address: string) => {
			const url = externalMediaUrl(address, 'hls-live');
			const { response } = await openExternalMedia(
				url,
				resolverAllowedOrigin(url, resolver),
				signal,
				undefined,
				{ forwardStatus: true, onRedirect: countRequest },
			);
			try {
				const chunks: Buffer[] = [];
				for await (const chunk of response as AsyncIterable<Buffer>) {
					bytes += chunk.length;
					if (bytes > MAX_RESPONSE_BYTES) {
						throw new ExternalResolverExecutionError('External resolver response exceeds its budget');
					}
					chunks.push(chunk);
				}
				return { status: response.statusCode ?? 502, text: Buffer.concat(chunks).toString('utf8') };
			}
			finally {
				response.destroy();
			}
		};

		return new Promise<string>((resolve, reject) => {
			let finished = false;
			/** Close the IPC channel and reap the child independently of the guest Promise state. */
			const finish = (error: Error | null, value?: string) => {
				if (finished) {
					return;
				}
				finished = true;
				clearTimeout(startDeadline);
				signal.removeEventListener('abort', cancel);
				child.removeAllListeners('message');
				child.kill('SIGKILL');
				if (error) {
					reject(error);
				}
				else {
					resolve(value!);
				}
			};
			const cancel = () => finish(new ExternalResolverExecutionError('External resolver exceeded its deadline or was cancelled'));
			const startDeadline = check ? setTimeout(() => {
				if (!requests) {
					cancel();
				}
			}, Math.max(0, target - performance.now())).unref() : undefined;
			const failed = () => finish(new ExternalResolverExecutionError('External resolver failed or exceeded its execution limits'));
			child.once('exit', failed);
			child.once('error', failed);
			signal.addEventListener('abort', cancel, { once: true });

			child.on('message', (message: { type: string; id?: number; url?: string; output?: string }) => {
				if (message.type === 'get' && typeof message.id === 'number' && typeof message.url === 'string' && message.url.length <= 4096) {
					const send = (response: { text: string; status: number } | null) => {
						if (child.connected && !signal.aborted) {
							child.send({ type: 'http', id: message.id, response }, () => {});
						}
					};
					try {
						countRequest();
					}
					catch (error) {
						finish(error as ExternalResolverExecutionError);
						return;
					}
					void fetchText(message.url).then(send, error => {
						if (requests > MAX_REQUESTS || bytes > MAX_RESPONSE_BYTES) {
							finish(error instanceof ExternalResolverExecutionError ? error
								: new ExternalResolverExecutionError('External resolver exceeded its HTTP budget'));
						}
						else {
							send(null);
						}
					});
					return;
				}

				if (message.type !== 'result' || typeof message.output !== 'string' || message.output.length > 25_000) {
					failed();
					return;
				}
				finish(null, message.output);
			});
			child.send({ type: 'start', script: resolver.script, input: input.href, timeoutMs, check }, error => {
				if (error) {
					failed();
				}
			});
		});
	}
}
