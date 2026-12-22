import type { ProviderAvailability } from './external-source-health.js';
import type { IncomingMessage } from 'node:http';
import type { ExternalResolverCreate } from '@moirai/shared';
import { ExternalMediaAuthorizationError, externalPlaylistText, openExternalMedia } from './external-media-http.js';
import { rewriteExternalHls } from './external-hls.js';
import { resolverAllowedOrigin, type ExternalResolverRuntime, type ResolvedExternalUrl } from './external-resolver-runtime.js';

/** Refresh a resolved URL on demand, even if the provider omits an explicit expiry. */
const REFRESH_INTERVAL_MS = 60_000;
/** Never retry the same rejected credentials on every simultaneous playlist or segment request. */
const RETRY_DELAY_MS = 2_000;
/** Reuse immediate manifest reads while bounding latency before the live window is reread. */
const REBIND_CACHE_MS = 500;

/** One bounded upstream playlist body and the address used for relative references. */
interface Manifest {
	text: string;
	url: URL;
	privateOrigin: string | null;
}

/** Authoritative URL and generation used to associate upstream playlist resources. */
interface Resolution extends ResolvedExternalUrl {
	generation: number;
	refreshAt: number;
	root: { manifest: Manifest; targets: Map<string, URL>; readAt: number };
}

/** Logical resource path and the upstream URL identified by its parent playlist. */
export interface ResolvedHlsTarget {
	path: string[];
	url: URL;
	generation: number;
}

/** Cached rebinds only bridge a burst of requests after a rotation. */
interface RedirectEntry {
	generation: number;
	targets: Promise<Map<string, URL>>;
}

/** Keep all airings of one Program on a shared, demand-refreshed source resolution. */
export class ResolvedHlsSession {
	lastAccessedAt = Date.now();
	private readonly controller = new AbortController();
	private current?: Resolution;
	private refreshing: Promise<Resolution> | undefined;
	private nextAttemptAt = 0;
	private generation = 0;
	private readonly rebinds = new Map<string, RedirectEntry>();

	constructor(
		readonly resolverId: string,
		private readonly input: URL,
		private readonly resolver: ExternalResolverCreate,
		private readonly runtime: ExternalResolverRuntime,
		private readonly availability: ProviderAvailability,
	) {}

	/** Match the stored input locator and resolver assignment that own the issued rendition URLs. */
	matchesSource(url: string | null | undefined, resolverId: string | null | undefined): boolean {
		return this.input.href === url && this.resolverId === resolverId;
	}

	/** Compare execution settings while allowing the resolver's display name to change. */
	matchesSettings(settings: ExternalResolverCreate | null): boolean {
		return settings !== null && settings.enabled === this.resolver.enabled
			&& settings.script === this.resolver.script
			&& JSON.stringify(settings.publicOrigins) === JSON.stringify(this.resolver.publicOrigins)
			&& JSON.stringify(settings.lanOrigins) === JSON.stringify(this.resolver.lanOrigins);
	}

	/** Invalidate old authority and abort in-flight upstream requests. */
	close(): void {
		this.controller.abort();
		this.rebinds.clear();
	}

	/** Recheck an existing session on a new tune or when trying to recover from fallback. */
	async checkAvailability(): Promise<void> {
		await this.availability.check(this.controller.signal);
	}

	/** Read exactly one logical playlist, refreshing the resolver on upstream authorization failure. */
	async playlist(target: ResolvedHlsTarget | undefined, signal: AbortSignal, segmentId?: string) {
		await this.availability.enter(segmentId, this.controller.signal);
		this.lastAccessedAt = Date.now();
		const request = AbortSignal.any([signal, this.controller.signal, AbortSignal.timeout(10_000)]);
		const resolution = await this.resolve();
		try {
			return await this.readPlaylist(target, resolution, request);
		}
		catch (error) {
			if (!(error instanceof ExternalMediaAuthorizationError)) {
				throw error;
			}
			request.throwIfAborted();
			return this.readPlaylist(target, await this.resolve(resolution.generation), request);
		}
	}

	/** Reissue a rejected segment only if its original logical identity is still in the live window. */
	async media(target: ResolvedHlsTarget, signal: AbortSignal, range?: string): Promise<IncomingMessage> {
		this.lastAccessedAt = Date.now();
		this.availability.assertAvailable();
		const request = AbortSignal.any([signal, this.controller.signal]);
		try {
			return await this.open(target.url, request, range).then(result => result.response);
		}
		catch (error) {
			if (!(error instanceof ExternalMediaAuthorizationError)) {
				throw error;
			}
			request.throwIfAborted();
			const resolution = await this.resolve(target.generation);
			const url = await this.targetUrl(target, resolution, AbortSignal.any([request, AbortSignal.timeout(10_000)]));
			return this.open(url, request, range).then(result => result.response);
		}
	}

	/** Check every address against the resolver policy, including resources from provider manifests. */
	allow(url: URL): string | null {
		return resolverAllowedOrigin(url, this.resolver);
	}

	/** Coordinate refresh by generation so simultaneous stale requests run the script once. */
	private async resolve(rejectedGeneration?: number): Promise<Resolution> {
		this.controller.signal.throwIfAborted();
		const now = Date.now();
		const previous = this.current;
		const valid = previous && (previous.expiresAt === null || previous.expiresAt > now);
		if (valid && (rejectedGeneration === undefined ? now < previous.refreshAt : previous.generation !== rejectedGeneration)) {
			return previous;
		}

		if (!this.refreshing) {
			if (now < this.nextAttemptAt) {
				if (valid && rejectedGeneration === undefined) {
					return previous;
				}
				throw new Error('Resolved feed is awaiting refresh');
			}
			this.refreshing = this.refreshUrl(previous !== undefined).then(async result => {
				const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(4_000)]);
				const manifest = await this.readManifest(result.url, signal);
				const targets = this.references(manifest);

				signal.throwIfAborted();
				const resolvedAt = Date.now();
				const ttl = result.expiresAt === null ? Infinity : result.expiresAt - resolvedAt;
				if (ttl <= 0) {
					throw new Error('The resolved HLS URL expired during verification');
				}
				const refreshAt = resolvedAt + Math.min(REFRESH_INTERVAL_MS, ttl - Math.min(10_000, ttl / 2));
				this.rebinds.clear();
				this.nextAttemptAt = rejectedGeneration === undefined ? 0 : resolvedAt + RETRY_DELAY_MS;
				return this.current = { ...result, refreshAt, generation: ++this.generation,
					root: { manifest, targets, readAt: resolvedAt } };
			}).catch(error => {
				this.nextAttemptAt = Date.now() + RETRY_DELAY_MS;
				throw error;
			}).finally(() => {
				this.refreshing = undefined;
			});
		}

		if (valid && rejectedGeneration === undefined) {
			// Continue serving the working URL while validating the next one.
			void this.refreshing.catch(() => {});
			return previous;
		}
		return this.refreshing;
	}

	/** Share the provider check with the existing refresh, including authorization retries. */
	private async refreshUrl(refresh: boolean): Promise<ResolvedExternalUrl> {
		if (refresh) {
			await this.availability.check(this.controller.signal, true);
		}
		this.availability.assertAvailable();
		return this.runtime.run(this.resolver, this.input, false, this.controller.signal);
	}

	/** Fetch a manifest from its original or refreshed locator. */
	private async readPlaylist(target: ResolvedHlsTarget | undefined, resolution: Resolution, signal: AbortSignal) {
		signal.throwIfAborted();
		const requested = target ? await this.targetUrl(target, resolution, signal) : resolution.url;
		const manifest = !target && Date.now() - resolution.root.readAt <= REBIND_CACHE_MS
			? resolution.root.manifest : await this.readManifest(requested, signal);

		if (target && target.generation < resolution.generation) {
			target.url = requested;
			target.generation = resolution.generation;
		}
		return { ...manifest, generation: resolution.generation };
	}

	/** Walk refreshed parents to find the same rendition or media resource. */
	private async targetUrl(target: ResolvedHlsTarget, resolution: Resolution, signal: AbortSignal): Promise<URL> {
		if (target.generation === resolution.generation) {
			return target.url;
		}

		const path: string[] = [];
		let url = resolution.url;
		for (const identity of target.path) {
			const key = JSON.stringify(path);
			let entry = this.rebinds.get(key);
			if (!entry || entry.generation !== resolution.generation) {
				// Deduplicate refresh reads without binding their lifetime to one caller's socket.
				const refresh = AbortSignal.any([this.controller.signal, AbortSignal.timeout(8_000)]);
				const freshRoot = path.length === 0 && Date.now() - resolution.root.readAt <= REBIND_CACHE_MS;
				const targets = freshRoot ? Promise.resolve(resolution.root.targets)
					: this.readManifest(url, refresh).then(manifest => this.references(manifest));
				entry = { generation: resolution.generation, targets };
				const pending = entry;
				if (this.rebinds.size < 64 || this.rebinds.has(key)) {
					this.rebinds.set(key, entry);
					void entry.targets.finally(() => {
						// Media windows advance even when the resolved URL remains the same.
						setTimeout(() => {
							if (this.rebinds.get(key) === pending) {
								this.rebinds.delete(key);
							}
						}, REBIND_CACHE_MS).unref();
					}).catch(() => {});
				}
			}

			const rebound = (await entry.targets).get(identity);
			signal.throwIfAborted();
			if (!rebound) {
				throw new Error('The refreshed HLS resource is no longer available');
			}
			path.push(identity);
			url = rebound;
		}
		return url;
	}

	/** Fetch a bounded manifest while checking the real origin for relative references. */
	private async readManifest(requested: URL, signal: AbortSignal): Promise<Manifest> {
		const { response, url, privateOrigin } = await this.open(requested, signal);
		try {
			if (response.statusCode !== 200) {
				throw new Error('Source playlist could not be read');
			}
			return { text: await externalPlaylistText(response), url, privateOrigin };
		}
		finally {
			response.destroy();
		}
	}

	/** Extract a checked snapshot of references without exposing it to the worker. */
	private references(manifest: Manifest): Map<string, URL> {
		const targets = new Map<string, URL>();
		rewriteExternalHls(manifest.text, manifest.url, (target, _kind, _suffix, identity) => {
			this.allow(target);
			const previous = targets.get(identity);
			if (previous && previous.href !== target.href) {
				throw new Error('The refreshed HLS resource is ambiguous');
			}
			targets.set(identity, target);
			return target.href;
		});
		return targets;
	}

	/** Use the same DNS-pinned transport for the root, renditions, and segments. */
	private open(url: URL, signal: AbortSignal, range?: string) {
		return openExternalMedia(url, this.allow(url), signal, range);
	}
}
