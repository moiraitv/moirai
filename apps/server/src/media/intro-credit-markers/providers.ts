import { z } from 'zod';
import type { MarkerMedia } from '../../repository/intro-credit-markers.js';
import type { MarkerKind, MarkerRange } from '../../scheduling/marker-spans.js';

/** Fixed origins keep credentials and catalog identifiers out of arbitrary destinations. */
const PROVIDER_URLS = {
	'introdb.app': 'https://api.introdb.app/segments',
	'theintrodb.org': 'https://api.theintrodb.org/v4/media',
} as const;

/** Bound recent media cooldowns while per-item misses are also cached durably. */
const MAX_MEDIA_COOLDOWNS = 128;

/** Supported marker services in resolution order. */
export type MarkerProvider = keyof typeof PROVIDER_URLS;

/** Resolved markers, any known post-credit scene, and retry timing for transient failures. */
export interface ProviderResult {
	markers?: Partial<Record<MarkerKind, MarkerRange[]>>;
	postCreditScene?: MarkerRange;
	retryAt?: number;
}

/** Validate only the timestamp fields exposed by the two upstream APIs. */
const rangeSchema = z.object({ start_ms: z.number().int().nullable(), end_ms: z.number().int().nullable() });

/** Validate IntroDB.app's aggregate response, including its explicit absence flags. */
const introDbSchema = z.object({
	intro: rangeSchema.nullish(), outro: rangeSchema.nullish(), post_credits: rangeSchema.nullish(),
	no_intro: z.boolean().optional(), no_outro: z.boolean().optional(),
});

/** Validate the independently supplied ranges for each segment type in a release. */
const theIntroDbSchema = z.object({
	intro: z.array(rangeSchema).max(16).optional(),
	credits: z.array(rangeSchema).max(16).optional(),
});

/** Parse shared external identifiers while tolerating metadata from earlier scans. */
const idsSchema = z.array(z.object({ provider: z.string(), value: z.string() }));

/** Canonicalize lookup IDs without changing the catalog's stored spelling. */
function externalId(raw: string | null, provider: string, pattern: RegExp): string | undefined {
	if (!raw) {
		return undefined;
	}
	const ids = idsSchema.safeParse(JSON.parse(raw));
	if (ids.success) {
		for (const id of ids.data) {
			const value = id.value.trim().toLowerCase();
			if (id.provider.toLowerCase() === provider && pattern.test(value)) {
				return value;
			}
		}
	}
	return undefined;
}

/** Build request coordinates without including paths, filenames, or account metadata. */
export function markerProviderUrl(provider: MarkerProvider, media: MarkerMedia): URL | undefined {
	const url = new URL(PROVIDER_URLS[provider]);
	const episode = media.kind === 'episode';
	if (episode && (media.seasonNumber == null || media.episodeNumber == null)) {
		return undefined;
	}

	const idSource = episode ? media.showIds : media.itemIds;
	const imdb = externalId(idSource, 'imdb', /^tt\d{7,10}$/u);
	if (provider === 'introdb.app') {
		if (!imdb || (episode && (media.seasonNumber! < 1 || media.episodeNumber! < 1)) || media.edition) {
			return undefined;
		}
		url.searchParams.set('imdb_id', imdb);
		if (!episode) {
			url.searchParams.set('is_movie', 'true');
		}
	}
	else {
		const numericId = /^[1-9]\d{0,8}$/u;
		const tvdb = externalId(idSource, 'tvdb', numericId);
		const tmdb = externalId(idSource, 'tmdb', numericId);
		const identity = tvdb ? ['tvdb_id', tvdb] : tmdb ? ['tmdb_id', tmdb] : imdb ? ['imdb_id', imdb] : undefined;
		if (!identity) {
			return undefined;
		}
		url.searchParams.set(identity[0]!, identity[1]!);
		url.searchParams.set('duration_ms', String(Math.round(media.durationSeconds! * 1_000)));
		const episodeId = episode && externalId(media.itemIds, 'tvdb', numericId);
		if (episodeId) {
			url.searchParams.set('tvdb_episode_id', episodeId);
		}
	}
	if (episode) {
		url.searchParams.set('season', String(media.seasonNumber));
		url.searchParams.set('episode', String(media.episodeNumber));
	}
	return url;
}

/** Reject malformed or cut-incompatible markers, allowing rounding at the source endpoint. */
function normalizeRange(raw: z.infer<typeof rangeSchema>, duration: number, kind: MarkerKind): MarkerRange | undefined {
	const start = (raw.start_ms ?? 0) / 1_000;
	const end = raw.end_ms === null && kind === 'credits' ? duration : (raw.end_ms ?? 0) / 1_000;
	return start >= 0 && end > start && end <= duration + 0.5 && start < duration
		&& (start > 0 || end < duration - 0.5) ? { start, end: Math.min(duration, end) } : undefined;
}

/** Normalize marker and scene evidence while distinguishing missing markers from confirmed absences. */
function parseMarkerResponse(provider: MarkerProvider, body: unknown, duration: number): ProviderResult {
	if (provider === 'introdb.app') {
		const parsed = introDbSchema.parse(body);
		const intro = parsed.intro && normalizeRange(parsed.intro, duration, 'intro');
		const credits = parsed.outro && normalizeRange(parsed.outro, duration, 'credits');
		const scene = parsed.post_credits && normalizeRange(parsed.post_credits, duration, 'credits');
		return {
			markers: {
				...(intro ? { intro: [intro] } : parsed.no_intro ? { intro: [] } : {}),
				...(credits ? { credits: [credits] } : parsed.no_outro ? { credits: [] } : {}),
			},
			...(scene ? { postCreditScene: scene } : {}),
		};
	}
	const parsed = theIntroDbSchema.parse(body);
	const result: NonNullable<ProviderResult['markers']> = {};
	for (const kind of ['intro', 'credits'] as const) {
		const raw = parsed[kind];
		if (raw?.length) {
			const ranges = raw.map(range => normalizeRange(range, duration, kind));
			if (ranges.every(range => range !== undefined)) {
				result[kind] = ranges;
			}
		}
	}
	return { markers: result };
}

/** Bound response size before decoding potentially malformed upstream JSON. */
async function readMarkerResponse(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) {
		throw new Error('Missing marker response');
	}
	try {
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				return JSON.parse(Buffer.concat(chunks, bytes).toString());
			}
			bytes += value.length;
			if (bytes > 64 * 1_024) {
				throw new Error('Marker response exceeds size limit');
			}
			chunks.push(value);
		}
	}
	finally {
		await reader.cancel().catch(() => undefined);
	}
}

/** Respect reset headers for the quota that was exhausted, accepting seconds and HTTP dates. */
function backoffUntil(headers: Headers, now: number, specificMedia: boolean): number {
	const names = specificMedia ? ['retry-after', 'x-usagelimit-specificmedia-reset']
		: ['retry-after', 'x-ratelimit-reset', 'x-usagelimit-reset'];
	const values = names.map(name => headers.get(name)).filter((value): value is string => value !== null);
	const times = values.map(value => /^\d+$/u.test(value) ? now + Number(value) * 1_000 : Date.parse(value));
	return times.reduce((until, time) => Number.isFinite(time) ? Math.max(until, time) : until, now + 30_000);
}

/** Use the request's media identity across different release durations. */
function markerTarget(url: URL): string {
	const exactEpisode = url.searchParams.get('tvdb_episode_id');
	if (exactEpisode) {
		return 'tvdb_episode_id=' + exactEpisode;
	}

	const identity = new URLSearchParams(url.searchParams);
	identity.delete('duration_ms');
	return identity.toString();
}

/** Share provider quotas across the bounded process-local lookup queue. */
export class MarkerProviders {
	private readonly blocked = new Map<MarkerProvider, number>();
	private readonly blockedMedia = new Map<string, number>();
	private theIntroDbKey: string | undefined;
	private nextTheIntroDbRequest = 0;

	constructor(private readonly request: typeof fetch = fetch) {}

	/** Fetch at most one upstream response, or return a transient failure without disrupting scheduling. */
	async lookup(provider: MarkerProvider, media: MarkerMedia, apiKey: string | undefined, signal: AbortSignal): Promise<ProviderResult> {
		const url = markerProviderUrl(provider, media);
		if (!url) {
			return {};
		}

		const target = provider === 'theintrodb.org' ? markerTarget(url) : undefined;
		if (target && apiKey !== this.theIntroDbKey) {
			this.theIntroDbKey = apiKey;
			this.blocked.delete(provider);
			this.blockedMedia.clear();
		}

		const now = Date.now();
		const blocked = Math.max(this.blocked.get(provider) ?? 0, target ? this.blockedMedia.get(target) ?? 0 : 0);
		if (blocked > now) {
			return { retryAt: blocked };
		}
		try {
			if (provider === 'theintrodb.org') {
				const start = Math.max(now, this.nextTheIntroDbRequest);
				this.nextTheIntroDbRequest = start + 400;
				if (start > now) {
					await new Promise<void>(resolve => setTimeout(resolve, start - now));
				}
			}
			const response = await this.request(url, {
				...(provider === 'theintrodb.org' && apiKey ? { headers: { Authorization: 'Bearer ' + apiKey } } : {}),
				redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
			});
			if (response.status === 429) {
				const body = target ? await readMarkerResponse(response).catch(() => undefined) : undefined;
				if (!target) {
					await response.body?.cancel();
				}
				const specificMedia = Boolean(body && typeof body === 'object' && 'code' in body
					&& body.code === 'specific_media_usage_limit_exceeded');
				const retryAt = backoffUntil(response.headers, Date.now(), specificMedia);
				if (specificMedia && target) {
					if (this.blockedMedia.size >= MAX_MEDIA_COOLDOWNS) {
						this.blockedMedia.delete(this.blockedMedia.keys().next().value!);
					}
					this.blockedMedia.set(target, retryAt);
				}
				else {
					this.blocked.set(provider, retryAt);
				}
				return { retryAt };
			}
			if (!response.ok) {
				await response.body?.cancel();
				if (response.status === 404) {
					return { markers: {} };
				}
				return { retryAt: Date.now() + 60_000 };
			}
			return parseMarkerResponse(provider, await readMarkerResponse(response), media.durationSeconds!);
		}
		catch {
			return { retryAt: Date.now() + 60_000 };
		}
	}
}
