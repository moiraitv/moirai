import type { ResolvedHlsSession, ResolvedHlsTarget } from './resolved-hls-session.js';

/** A signed root playlist and the capability lifetime inherited by its descendants. */
export interface ExternalHlsFeed {
	scope: string;
	segmentId?: string | undefined;
	programId?: string;
	expires: number;
	resolver?: ResolvedHlsSession;
}

/** A private child address registered under one root playlist capability. */
export interface ExternalHlsResource {
	url: URL;
	allowedOrigin: string | null;
	feed: ExternalHlsFeed;
	kind: 'playlist' | 'segment';
	resolved?: ResolvedHlsTarget;
	validUntil: number;
}

/** Limit one feed's outstanding rendition and segment references. */
export const MAX_HLS_FEED_RESOURCES = 1_024;
/** Bound the total number of child references on the worker listener. */
export const MAX_HLS_RESOURCES = 8_192;
/** Renew rendition leases on access and allow time for outstanding segment reads. */
export const HLS_RESOURCE_TTL_MS = 120_000;

/** Admit complete playlists without evicting outstanding references, including other feeds' leases. */
export class ExternalHlsResources {
	private readonly resources = new Map<string, ExternalHlsResource>();
	private readonly byFeed = new Map<string, Set<string>>();

	/** Extend an active rendition up to its root expiry. Segment reads keep their original lease. */
	get(id: string, now = Date.now()): ExternalHlsResource | null {
		const resource = this.resources.get(id);
		if (!resource) {
			return null;
		}
		if (resource.validUntil <= now) {
			this.remove(id, resource.feed.scope);
			return null;
		}
		if (resource.kind === 'playlist') {
			resource.validUntil = Math.min(resource.feed.expires, now + HLS_RESOURCE_TTL_MS);
		}
		return resource;
	}

	/** Reclaim expired leases if needed, then publish a whole manifest or leave active leases intact. */
	publish(feed: ExternalHlsFeed, batch: ReadonlyMap<string, ExternalHlsResource>, now = Date.now()): void {
		if (feed.expires <= now) {
			throw new Error('Source playlist has expired');
		}
		if (batch.size === 0) {
			return;
		}

		const ids = this.byFeed.get(feed.scope);
		const additions = [...batch.keys()].filter(id => !ids?.has(id)).length;
		if ((ids?.size ?? 0) + additions > MAX_HLS_FEED_RESOURCES) {
			for (const id of ids ?? []) {
				if (!batch.has(id) && this.resources.get(id)!.validUntil <= now) {
					this.remove(id, feed.scope);
				}
			}
			if ((ids?.size ?? 0) + additions > MAX_HLS_FEED_RESOURCES) {
				throw new Error('Source feed has too many outstanding HLS references');
			}
		}
		if (this.resources.size + additions > MAX_HLS_RESOURCES) {
			for (const [id, resource] of this.resources) {
				if (!batch.has(id) && resource.validUntil <= now) {
					this.remove(id, resource.feed.scope);
				}
			}
			if (this.resources.size + additions > MAX_HLS_RESOURCES) {
				throw new Error('External HLS reference capacity has been reached');
			}
		}

		const published = this.byFeed.get(feed.scope) ?? new Set<string>();
		for (const [id, resource] of batch) {
			this.resources.set(id, resource);
			published.add(id);
		}
		this.byFeed.set(feed.scope, published);
	}

	/** Release a reference and its feed index when the last lease expires. */
	private remove(id: string, scope: string): void {
		this.resources.delete(id);
		const ids = this.byFeed.get(scope);
		ids?.delete(id);
		if (ids?.size === 0) {
			this.byFeed.delete(scope);
		}
	}
}
