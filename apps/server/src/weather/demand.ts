import { weatherLastKnownUntil, type WeatherPresentation, type WeatherProduct, type WeatherSnapshot } from '@moirai/shared';
import type { GraphicsLayer } from '@moirai/shared';
import { setTimeout as delay } from 'node:timers/promises';
import { DeadlineWakeup } from '../deadline-wakeup.js';
import type { GraphicsCanvasSize } from '../graphics/canvas-placement.js';
import type { ActiveWeatherSource, WeatherRegistry } from './registry.js';
import { canonicalWeatherLocation, WeatherProviderError, weatherProviderStatus } from './weatherkit.js';

/** Weather layer with the geometry and presentation required by playout. */
export type WeatherLayer = Extract<GraphicsLayer, { kind: 'weather' }>;
/** Weather demand from one committed engine item. */
export interface WeatherDemand {
	start: number;
	finish: number;
	layer: WeatherLayer;
	appearanceOrigin?: number | undefined;
	size?: GraphicsCanvasSize;
	components?: true;
}

/** One committed canvas and the full-opacity frame to prepare. */
export interface WeatherPosterDemand {
	demand: WeatherDemand & { size: GraphicsCanvasSize };
	at: number;
}

/** How early to discover a scheduled weather fetch. */
export const WEATHER_LEAD_MS = 120_000;
/** Populate snapshots for weather scheduled within the next hour. */
export const WEATHER_PREFETCH_MS = 60 * 60_000;
/** Stagger successive background poster renders. */
const posterSpacingMs = 5_000;
/** Coalesce densely spaced scheduled deadlines within the former weather cadence. */
const weatherWakeSpacingMs = 1_000;
/** Leave the engine work-ahead and graphics preparation time before airtime. */
export const WEATHER_READY_LEAD_MS = 50_000;
/** An unsuccessful attempt has time to wait for the provider and parse its products. */
export const WEATHER_ATTEMPT_MS = 8_000;
/** Backoffs after the first and second attempts. */
const backoffs = [3_000, 7_000] as const;
/** Time to attempt all retries with the default backoff. */
const retryWindow = (backoffs.length + 1) * WEATHER_ATTEMPT_MS + backoffs[0] + backoffs[1];
/** Reserve a scheduler tick, the retry window, and playout preparation before data goes stale. */
const freshnessLead = WEATHER_READY_LEAD_MS + retryWindow + 1_000;
/** Minimum spacing after an unsuccessful or incomplete refresh. */
const cooldown = 60_000;
/** Keep simultaneous provider requests bounded. */
const concurrency = 4;
/** Reserve half the provider slots for approaching or on-air demand. */
const speculativeConcurrency = 2;
/** Limit retained coordinate entries during large published windows. */
const cacheLimit = 512;

/** Report why a playout frame could not use the cached reading without logging provider payloads. */
interface WeatherUnavailableDiagnostic {
	sourceId: string;
	product: typeof weatherProducts[number];
	reason: 'source-unavailable' | 'cache-miss' | 'refresh-interval-elapsed' | 'provider-expired' | 'retention-elapsed' | 'missing-forecast-dates';
	frameAt: number;
	cachedExpiresAt?: number | undefined;
	refreshAt?: number | undefined;
	lastKnownUntil?: number | undefined;
	providerStatus?: number | undefined;
}

/** Keep enough of the last cached reading to diagnose a miss after eviction. */
interface WeatherDiagnosticState {
	lastProduct?: { expires: number; receivedAt: number; asOf: number } | undefined;
	providerStatus?: number | undefined;
	lastReported?: Partial<Record<WeatherUnavailableDiagnostic['reason'], number>> | undefined;
}

/** Absolute timing for one on-screen interval. */
export interface WeatherAppearance {
	start: number;
	finish: number;
	fade: number;
	origin: number;
	end: number;
}

/** Resolve the current or next visible interval across item and wall-clock boundaries. */
export function weatherAppearance(demand: Pick<WeatherDemand, 'start' | 'finish' | 'appearanceOrigin'> & {
	layer: Pick<GraphicsLayer, 'timing' | 'opacity'>;
}, after: number): WeatherAppearance | undefined {
	const { start, finish, layer } = demand;
	const { timing } = layer;
	if (!layer.opacity || finish <= after) {
		return undefined;
	}
	if (timing.mode === 'always') {
		return { start, finish, origin: start, end: finish, fade: 0 };
	}
	if (timing.mode === 'once' && timing.anchor && demand.appearanceOrigin === undefined) {
		return undefined;
	}

	const duration = timing.hold + 2 * timing.fade;
	const at = Math.max(start, after);
	const wall = timing.mode === 'periodic' && timing.clock === 'wall';
	let origin = demand.appearanceOrigin ?? (wall ? timing.phase : start + timing.phase);
	if (timing.mode === 'periodic') {
		const cycle = Math.floor((at - origin) / timing.frequency);
		origin += (wall ? cycle : Math.max(0, cycle)) * timing.frequency;
		if (origin + duration <= at) {
			origin += timing.frequency;
		}
	}
	if (origin >= finish || origin + duration <= at || (timing.mode === 'periodic' && origin >= start + (timing.cutoff ?? Infinity))) {
		return undefined;
	}
	return { start: Math.max(start, origin), finish: Math.min(finish, origin + duration), origin, end: origin + duration, fade: timing.fade };
}

/** Sample the authored fade without rebasing it at a mid-item join. */
export function weatherOpacity(appearance: WeatherAppearance, instant: number): number {
	if (instant < appearance.start || instant >= appearance.finish) {
		return 0;
	}
	return appearance.fade ? Math.min(
		1,
		(instant - appearance.origin) / appearance.fade,
		(appearance.end - instant) / appearance.fade,
	) : 1;
}

/** Find a full-opacity frame in the current or next imminent appearance. */
function posterInstant(demand: WeatherDemand, appearance: WeatherAppearance, now: number, revisit: (at: number) => void): number | undefined {
	const at = Math.max(now, appearance.start, appearance.origin + appearance.fade);
	if (weatherOpacity(appearance, at) === 1) {
		revisit(appearance.end - appearance.fade + Number(appearance.fade > 0));
		if (at <= now + WEATHER_LEAD_MS) {
			return at;
		}
		revisit(at - WEATHER_LEAD_MS);
	}
	const next = demand.layer.timing.mode === 'periodic' ? weatherAppearance(demand, appearance.finish) : undefined;
	if (!next) {
		return undefined;
	}
	const nextAt = Math.max(next.start, next.origin + next.fade);
	if (weatherOpacity(next, nextAt) === 1) {
		revisit(nextAt - WEATHER_LEAD_MS);
		return nextAt <= now + WEATHER_LEAD_MS ? nextAt : undefined;
	}
}

/** Canonical key shared across channels, layers, and refresh attempts. */
function locationKey(settings: WeatherPresentation): string {
	const { latitude, longitude } = canonicalWeatherLocation(settings.location);
	return [settings.source, latitude, longitude].join(':');
}

/** Delay or skip retries to protect the playout preparation deadline. */
export async function retryWeather<T>(
	request: (signal: AbortSignal) => Promise<T>,
	deadline: number,
	signal: AbortSignal,
	now = Date.now,
	pause: (milliseconds: number, signal: AbortSignal) => Promise<void> = (milliseconds, signal) => delay(milliseconds, undefined, { signal, ref: false }),
	minimumBackoff = 0,
): Promise<T> {
	let failure: unknown;
	for (let attempt = 0; attempt <= backoffs.length; attempt++) {
		signal.throwIfAborted();
		if (deadline - now() < WEATHER_ATTEMPT_MS) {
			break;
		}
		try {
			return await request(AbortSignal.any([signal, AbortSignal.timeout(WEATHER_ATTEMPT_MS)]));
		}
		catch (error) {
			failure = error;
		}
		if (attempt === backoffs.length || (failure instanceof WeatherProviderError && !failure.retryable)) {
			break;
		}
		const wait = Math.max(backoffs[attempt]!, minimumBackoff, failure instanceof WeatherProviderError ? failure.retryAfterMs : 0);
		if (deadline - now() < wait + WEATHER_ATTEMPT_MS) {
			break;
		}
		await pause(wait, signal);
	}
	throw failure ?? new WeatherProviderError();
}

/** The products a single location request can return independently. */
const weatherProducts = ['current', 'daily'] as const;

/** Select the base product for a presentation. */
function primaryProduct(weather: WeatherPresentation): typeof weatherProducts[number] {
	return weather.presentation.mode === 'current' ? 'current' : 'daily';
}

/** A partial response still lacks the product that prompted this refresh. */
class IncompleteWeatherRefresh extends WeatherProviderError {
	constructor(retryAfterMs?: number) {
		super(undefined, retryAfterMs);
	}
}

/** Current conditions can also need the daily product for sunrise or sunset. */
function needsSolar(weather: WeatherPresentation, settings: ActiveWeatherSource): boolean {
	return Boolean(settings.solarFromDaily) && weather.presentation.mode === 'current' && weather.fields.some(field => field === 'sunrise' || field === 'sunset');
}

/** Apply the refresh interval to freshness and retain coverage for last-known display. */
function productValidity(data: Pick<WeatherProduct<unknown>, 'expires' | 'asOf' | 'receivedAt'>, fetchedAt: number, refreshMinutes: number) {
	const receivedAt = data.receivedAt ?? fetchedAt;
	const refreshAt = receivedAt + refreshMinutes * 60_000;
	const lastKnownUntil = weatherLastKnownUntil(data, fetchedAt);
	const freshUntil = Math.min(refreshAt, data.expires);
	return { refreshAt, freshUntil, lastKnownUntil };
}

/** Find when one product next needs refreshing under the source's configured interval. */
function freshUntil(snapshot: WeatherSnapshot | undefined, product: typeof weatherProducts[number], settings: ActiveWeatherSource): number {
	const data = snapshot?.[product];
	if (!snapshot || !data) {
		return 0;
	}
	return productValidity(data, snapshot.fetchedAt, settings.refreshMinutes).freshUntil;
}

/** Drop readings only after both provider validity and the last-known window end. */
function retain<T>(product: WeatherProduct<T> | undefined, fetchedAt: number, now: number): WeatherProduct<T> | undefined {
	if (!product || now >= weatherLastKnownUntil(product, fetchedAt)) {
		return undefined;
	}
	return product.receivedAt === undefined ? { ...product, receivedAt: fetchedAt } : product;
}

/** Keep an eligible cached product if a repeated or older reading would reduce its coverage. */
function mergeProduct<T>(previous: WeatherProduct<T> | undefined, previousAt: number, next: WeatherProduct<T> | undefined, nextAt: number, now: number, refreshMinutes: number): WeatherProduct<T> | undefined {
	const cached = retain(previous, previousAt, now);
	const incoming = next && next.expires > now ? retain(next, nextAt, now) : undefined;
	if (!cached || !incoming || incoming.asOf > cached.asOf) {
		return incoming ?? cached;
	}
	const prior = productValidity(cached, previousAt, refreshMinutes);
	const fresh = productValidity(incoming, nextAt, refreshMinutes);
	return prior.freshUntil > Math.max(now, fresh.freshUntil) ? cached : incoming;
}

/** A queued refresh and the time by which its result must be usable. */
interface Refresh {
	key: string;
	weather: WeatherPresentation;
	product: typeof weatherProducts[number];
	deadline: number;
	airtime: number;
}

/** A location already refreshing, with its current admission priority. */
interface WeatherFlight {
	controller: AbortController;
	speculative: boolean;
}

/** A scheduled appearance retained for hour-ahead admission between discovery passes. */
interface ScheduledWeather {
	demand: WeatherDemand;
	appearance: WeatherAppearance;
}

/** Own bounded location snapshots and refresh sequences for committed channel weather. */
export class WeatherDemandCoordinator {
	private readonly channels = new Map<string, WeatherDemand[]>();
	private readonly cache = new Map<string, WeatherSnapshot>();
	private readonly speculativeCache = new Set<string>();
	private readonly speculativeUntil = new Map<string, number>();
	private readonly suppressed = new Map<string, number>();
	private readonly flights = new Map<string, WeatherFlight>();
	private readonly diagnostics = new Map<string, WeatherDiagnosticState>();
	private hourly: ScheduledWeather[] = [];
	private scanAt = -Infinity;
	private postersAt = -Infinity;
	private readonly wakeup: DeadlineWakeup;
	private running = false;
	private settingsRevision = 0;
	/** Offer current and imminent committed rasters to the live renderer. */
	preparePosters?: (targets: WeatherPosterDemand[], now: number, revisit: (at: number) => void) => Promise<unknown> | undefined;

	/** Distinguish snapshots held by existing streams across settings changes. */
	get revision(): number {
		return this.settingsRevision;
	}

	/** Whether live playout can fetch weather from a configured source. */
	available(id: string): boolean {
		return this.settings.available(id);
	}

	constructor(
		private readonly settings: Pick<WeatherRegistry, 'active' | 'available'>,
		private readonly now = Date.now,
		private readonly onUnavailable?: (diagnostic: WeatherUnavailableDiagnostic) => void,
	) {
		this.wakeup = new DeadlineWakeup(() => this.tick(), now);
	}

	/** Identify channels whose committed graphics reference the changed source. */
	channelsUsingSource(id: string): string[] {
		const now = this.now();
		return [...this.channels].filter(([, items]) => items.some(({ finish, layer }) => finish > now
			&& layer.weather.source === id)).map(([channel]) => channel);
	}

	/** Read the configured refresh window independently of cached provider data. */
	refreshInterval(source: string): number | undefined {
		const minutes = this.settings.active(source)?.refreshMinutes;
		return minutes === undefined ? undefined : minutes * 60_000;
	}

	/** Enable deadline wakes for committed demand, including channels without a worker. */
	start(): void {
		this.running = true;
		this.wake();
	}

	/** Reconsider committed demand after a reader, provider result, or available slot changes it. */
	wake(): void {
		if (this.running && this.channels.size) {
			this.wakeup.sooner();
		}
	}

	/** Replace one channel's registered appearances only after publication. */
	replace(channel: string, demands: WeatherDemand[]): void {
		const now = this.now();
		const upcoming = demands.filter(demand => demand.finish > now);
		if (upcoming.length) {
			this.channels.set(channel, upcoming.sort((first, second) => first.start - second.start));
		}
		else if (!this.channels.delete(channel)) {
			return;
		}
		this.discoverHourly(now);
		const scheduled = new Set(this.hourly.map(({ demand }) => locationKey(demand.layer.weather)));
		for (const [key, { controller }] of this.flights) {
			if (!scheduled.has(key)) {
				controller.abort();
			}
		}
		this.postersAt = -Infinity;
		this.tick();
	}

	/** Abort obsolete requests and prevent old credentials from populating a new cache. */
	invalidate(sourceId?: string): void {
		this.settingsRevision++;
		const matches = (key: string): boolean => !sourceId || key.startsWith(sourceId + ':');
		for (const entries of [this.cache, this.suppressed, this.diagnostics, this.speculativeUntil]) {
			for (const key of entries.keys()) {
				if (matches(key)) {
					entries.delete(key);
				}
			}
		}
		for (const key of this.speculativeCache) {
			if (matches(key)) {
				this.speculativeCache.delete(key);
			}
		}
		for (const [key, { controller }] of this.flights) {
			if (matches(key)) {
				controller.abort();
			}
		}
		this.scanAt = -Infinity;
		this.postersAt = -Infinity;
		this.tick();
	}

	/** Stop coordinator work and prevent requests from publishing after shutdown. */
	close(): void {
		this.running = false;
		this.wakeup.schedule(Infinity);
		this.channels.clear();
		this.invalidate();
	}

	/** Read weather at the frame timestamp with its source interval and next cache check. */
	read(weather: WeatherPresentation, instant: number): { snapshot: WeatherSnapshot; stale: boolean; refreshMinutes: number; recheckAt: number } | undefined {
		const state = this.settings.active(weather.source);
		const key = locationKey(weather);
		const snapshot = this.cache.get(key);
		const product = primaryProduct(weather);
		const data = snapshot?.[product];
		if (!state || !snapshot || !data) {
			return undefined;
		}
		const { freshUntil, lastKnownUntil } = productValidity(data, snapshot.fetchedAt, state.refreshMinutes);
		const stale = instant >= freshUntil;
		if (stale && (weather.unavailable !== 'last-known' || instant >= lastKnownUntil)) {
			return undefined;
		}
		// While showing last-known readings, let recovered data replace them on the next frame.
		return { snapshot, stale, refreshMinutes: state.refreshMinutes, recheckAt: stale ? instant : freshUntil };
	}

	/** Report transitions into playout fallback, at most once per product and reason per minute. */
	reportUnavailable(weather: WeatherPresentation, instant: number): void {
		if (!this.onUnavailable) {
			return;
		}
		const product = primaryProduct(weather);
		const key = locationKey(weather);
		const entry = this.diagnosticState(key + ':' + product);
		const snapshot = this.cache.get(key);
		const cached = snapshot?.[product];
		const data = cached ?? entry.lastProduct;
		const source = this.settings.active(weather.source);
		const validity = data && source && productValidity(data, snapshot?.fetchedAt ?? instant, source.refreshMinutes);
		let reason: WeatherUnavailableDiagnostic['reason'] = 'cache-miss';
		if (!source) {
			reason = 'source-unavailable';
		}
		else if (validity && weather.unavailable === 'last-known' && instant >= validity.lastKnownUntil) {
			reason = 'retention-elapsed';
		}
		else if (data && instant >= data.expires && weather.unavailable !== 'last-known') {
			reason = 'provider-expired';
		}
		else if (cached && validity && instant >= validity.refreshAt && weather.unavailable !== 'last-known') {
			reason = 'refresh-interval-elapsed';
		}
		else if (cached && product === 'daily') {
			reason = 'missing-forecast-dates';
		}

		const now = this.now();
		const lastReported = entry.lastReported ??= {};
		if ((lastReported[reason] ?? -Infinity) + cooldown > now) {
			return;
		}
		lastReported[reason] = now;
		this.onUnavailable({ sourceId: weather.source, product, reason, frameAt: instant, cachedExpiresAt: data?.expires,
			refreshAt: validity?.refreshAt, lastKnownUntil: validity?.lastKnownUntil, providerStatus: entry.providerStatus });
	}

	/** Bound diagnostic history independently of the active weather cache. */
	private diagnosticState(key: string): WeatherDiagnosticState {
		let entry = this.diagnostics.get(key);
		if (!entry) {
			entry = {};
			this.diagnostics.set(key, entry);
			if (this.diagnostics.size > cacheLimit * weatherProducts.length) {
				this.diagnostics.delete(this.diagnostics.keys().next().value!);
			}
		}
		return entry;
	}

	/** Ask for a cold-tune refresh without delaying the frame path. */
	warm(demand: WeatherDemand, instant: number): void {
		const appearance = weatherAppearance(demand, instant);
		const now = this.now();
		if (!appearance || appearance.start > now + WEATHER_LEAD_MS) {
			return;
		}
		this.wake();
		const settings = this.settings.active(demand.layer.weather.source);
		if (!settings) {
			return;
		}
		this.promote(demand.layer.weather);
		const candidate = this.candidate(demand.layer.weather, appearance, settings, now, instant);
		if (candidate) {
			this.launch(candidate, settings);
		}
	}

	/** Check schedule eligibility and admit the earliest useful refreshes first. */
	tick(): void {
		const now = this.now();
		let next = Infinity;
		const revisit = (at: number) => {
			if (at > now) {
				next = Math.min(next, at);
			}
		};
		const pending = new Map<string, Refresh>();
		const posters: WeatherPosterDemand[] = [];
		const planPosters = this.preparePosters && now >= this.postersAt ? this.preparePosters : undefined;
		if (now >= this.scanAt) {
			this.discoverHourly(now);
		}
		revisit(this.scanAt);

		// Keep last-known products while dropping expired cache and retry bookkeeping.
		for (const [key, snapshot] of this.cache) {
			const current = retain(snapshot.current, snapshot.fetchedAt, now);
			const daily = retain(snapshot.daily, snapshot.fetchedAt, now);
			if (!current && !daily) {
				this.cache.delete(key);
				this.speculativeCache.delete(key);
			}
			else if (current !== snapshot.current || daily !== snapshot.daily) {
				this.cache.set(key, { ...snapshot, current, daily });
			}
		}
		for (const entries of [this.suppressed, this.speculativeUntil]) {
			for (const [key, until] of entries) {
				if (until <= now) {
					entries.delete(key);
				}
			}
		}

		// Prepare imminent demand first, promoting matching speculative work in place.
		for (const { demand, appearance } of this.appearances(now, WEATHER_LEAD_MS, revisit)) {
			revisit(appearance.finish);
			const weather = demand.layer.weather;
			this.promote(weather);
			if (planPosters && demand.size) {
				const at = posterInstant(demand, appearance, now, revisit);
				if (at !== undefined) {
					posters.push({ demand: { ...demand, size: demand.size }, at });
				}
			}
			const settings = this.settings.active(weather.source);
			if (!settings) {
				continue;
			}
			let candidate = this.candidate(weather, appearance, settings, now, now + freshnessLead, revisit, freshnessLead);
			if (!candidate && demand.layer.timing.mode === 'periodic' && appearance.start <= now) {
				const next = weatherAppearance(demand, appearance.finish);
				if (next) {
					revisit(next.start - WEATHER_LEAD_MS);
					if (next.start <= now + WEATHER_LEAD_MS) {
						candidate = this.candidate(weather, next, settings, now, next.start, revisit);
					}
				}
			}
			if (candidate && candidate.airtime < (pending.get(candidate.key)?.airtime ?? Infinity)) {
				pending.set(candidate.key, candidate);
			}
		}
		for (const refresh of [...pending.values()].sort((a, b) => a.airtime - b.airtime)) {
			const settings = this.settings.active(refresh.weather.source);
			if (settings) {
				this.launch(refresh, settings);
			}
			if (this.flights.size >= concurrency) {
				break;
			}
		}
		this.prefetchHourly(now, revisit);
		if (planPosters) {
			const job = planPosters(posters.sort((first, second) => first.at - second.at), now, revisit);
			if (job) {
				this.postersAt = now + posterSpacingMs;
				void job.then(() => this.wake(), () => this.wake());
			}
		}
		else {
			revisit(this.postersAt);
		}
		if (this.running) {
			this.wakeup.schedule(Math.max(next, now + weatherWakeSpacingMs));
		}
	}

	/** Visit the visible portion of each schedule and track when more demand enters the horizon. */
	private *appearances(now: number, lead: number, revisit: (at: number) => void): Generator<ScheduledWeather> {
		for (const items of this.channels.values()) {
			for (const demand of items) {
				if (demand.start > now + lead) {
					revisit(demand.start - lead);
					break;
				}
				const appearance = weatherAppearance(demand, now);
				if (!appearance) {
					continue;
				}
				if (appearance.start <= now + lead) {
					yield { demand, appearance };
				}
				else {
					revisit(appearance.start - lead);
				}
			}
		}
	}

	/** Keep the earliest appearance per location and product between hour-ahead scans. */
	private discoverHourly(now: number): void {
		for (const [channel, items] of this.channels) {
			const upcoming = items.filter(demand => demand.finish > now);
			if (!upcoming.length) {
				this.channels.delete(channel);
			}
			else if (upcoming.length < items.length) {
				this.channels.set(channel, upcoming);
			}
		}
		this.scanAt = Infinity;
		const keys = new Map<string, ScheduledWeather>();
		for (const scheduled of this.appearances(now, WEATHER_PREFETCH_MS, at => {
			this.scanAt = Math.min(this.scanAt, at);
		})) {
			const weather = scheduled.demand.layer.weather;
			const solar = weather.fields.some(field => field === 'sunrise' || field === 'sunset');
			const key = locationKey(weather) + ':' + primaryProduct(weather) + ':' + solar;
			if (scheduled.appearance.start < (keys.get(key)?.appearance.start ?? Infinity)) {
				keys.set(key, scheduled);
			}
		}
		this.hourly = [...keys.values()].sort((first, second) => first.appearance.start - second.appearance.start);
		for (const { appearance } of this.hourly) {
			this.scanAt = Math.min(this.scanAt, appearance.finish);
		}
	}

	/** Reuse an hour-ahead snapshot or flight once its location is needed for playback. */
	private promote(weather: WeatherPresentation): void {
		const key = locationKey(weather);
		this.speculativeCache.delete(key);
		const flight = this.flights.get(key);
		if (flight) {
			flight.speculative = false;
		}
	}

	/** Fill spare provider slots without repeatedly polling a location far from airtime. */
	private prefetchHourly(now: number, revisit: (at: number) => void): void {
		let occupied = [...this.flights.values()].filter(flight => flight.speculative).length;
		for (const { demand, appearance } of this.hourly) {
			if (occupied >= speculativeConcurrency || this.flights.size >= concurrency) {
				break;
			}
			if (appearance.start <= now + WEATHER_LEAD_MS) {
				continue;
			}
			const weather = demand.layer.weather;
			const settings = this.settings.active(weather.source);
			if (!settings) {
				continue;
			}
			const key = locationKey(weather);
			const due = this.speculativeUntil.get(key) ?? 0;
			if (due > now) {
				revisit(due);
				continue;
			}
			const refresh = this.candidate(weather, appearance, settings, now, now, revisit);
			if (!refresh) {
				continue;
			}
			const snapshot = this.cache.get(refresh.key);
			const interval = settings.refreshMinutes * 60_000;
			const freshEnough = snapshot ? (snapshot[refresh.product]?.receivedAt ?? snapshot.fetchedAt) + interval : 0;
			if (freshEnough > now) {
				revisit(freshEnough);
				continue;
			}
			if (!snapshot && this.cache.size >= cacheLimit) {
				continue;
			}

			this.speculativeUntil.set(refresh.key, now + interval);
			if (this.speculativeUntil.size > cacheLimit) {
				this.speculativeUntil.delete(this.speculativeUntil.keys().next().value!);
			}
			this.launch({ ...refresh, deadline: Math.min(refresh.deadline, now + retryWindow + 1_000) }, settings, true);
			occupied++;
		}
	}

	/** Choose an on-time deadline or a short late-discovery window. */
	private candidate(
		weather: WeatherPresentation,
		appearance: WeatherAppearance,
		settings: ActiveWeatherSource,
		now: number,
		through: number,
		revisit?: (at: number) => void,
		lead = 0,
	): Refresh | undefined {
		const key = locationKey(weather);
		if (this.flights.has(key)) {
			return undefined;
		}
		const snapshot = this.cache.get(key);
		const eligibleExpiry = (product: Refresh['product']): number => {
			const expiry = freshUntil(snapshot, product, settings);
			if (expiry >= appearance.finish) {
				return Infinity;
			}
			const eligibleAt = Math.max(
				this.suppressed.get(key) ?? 0,
				this.suppressed.get(key + ':' + product) ?? 0,
				expiry > Math.max(appearance.start, through) ? expiry - lead : 0,
			);
			if (eligibleAt > now) {
				revisit?.(eligibleAt);
				return Infinity;
			}
			return expiry;
		};
		let product = primaryProduct(weather);
		let expiry = eligibleExpiry(product);
		if (needsSolar(weather, settings)) {
			const dailyExpiry = eligibleExpiry('daily');
			if (dailyExpiry < expiry) {
				product = 'daily';
				expiry = dailyExpiry;
			}
		}
		if (expiry > Math.min(appearance.finish - 1, Math.max(now, appearance.start, through))) {
			return undefined;
		}
		const airtime = Math.max(now, appearance.start, expiry);
		const cutoff = airtime - WEATHER_READY_LEAD_MS;
		const deadline = cutoff - now >= WEATHER_ATTEMPT_MS ? cutoff : now + retryWindow + 1_000;
		return { key, weather, product, airtime, deadline };
	}

	/** Preserve products obtained on earlier attempts until replaced or expired. */
	private remember(key: string, snapshot: WeatherSnapshot, now: number, refreshMinutes: number, speculative: boolean): WeatherSnapshot {
		const previous = this.cache.get(key);
		const merged = {
			...snapshot,
			current: mergeProduct(previous?.current, previous?.fetchedAt ?? 0, snapshot.current, snapshot.fetchedAt, now, refreshMinutes),
			daily: mergeProduct(previous?.daily, previous?.fetchedAt ?? 0, snapshot.daily, snapshot.fetchedAt, now, refreshMinutes),
			logo: snapshot.logo ?? previous?.logo,
		};
		if (speculative && !previous) {
			if (this.cache.size >= cacheLimit) {
				return merged;
			}
			this.speculativeCache.add(key);
		}
		this.cache.delete(key);
		this.cache.set(key, merged);
		this.postersAt = -Infinity;
		if (this.cache.size > cacheLimit) {
			const oldest = this.speculativeCache.values().next().value ?? this.cache.keys().next().value!;
			this.cache.delete(oldest);
			this.speculativeCache.delete(oldest);
		}
		if (this.onUnavailable) {
			for (const product of weatherProducts) {
				const data = merged[product];
				const status = snapshot.productStatus?.[product];
				if (!data && status === undefined) {
					continue;
				}
				const entry = this.diagnosticState(key + ':' + product);
				if (status !== undefined) {
					entry.providerStatus = status;
				}
				if (data) {
					entry.lastProduct = { expires: data.expires, receivedAt: data.receivedAt ?? snapshot.fetchedAt, asOf: data.asOf };
					if (snapshot[product] && data !== previous?.[product]) {
						entry.providerStatus = undefined;
					}
				}
			}
		}
		return merged;
	}

	/** Back off only the unchanged requested product, and clear stale backoff when data advances. */
	private spaceProducts(refresh: Refresh, settings: ActiveWeatherSource, previous: WeatherSnapshot | undefined, snapshot: WeatherSnapshot | undefined, now: number): void {
		for (const product of weatherProducts) {
			const key = refresh.key + ':' + product;
			const expiry = freshUntil(snapshot, product, settings);
			if (expiry > Math.max(now, freshUntil(previous, product, settings))) {
				if (expiry <= now + freshnessLead) {
					this.suppressed.set(key, now + WEATHER_ATTEMPT_MS);
				}
				else {
					this.suppressed.delete(key);
				}
			}
			else if (product === refresh.product) {
				this.suppressed.set(key, now + cooldown);
			}
		}
	}

	/** Run an isolated sequence and retain successful products until eviction or expiration. */
	private launch(refresh: Refresh, settings: ActiveWeatherSource, speculative = false): void {
		const { key, weather, product, deadline, airtime } = refresh;
		if (this.flights.size >= concurrency || this.flights.has(key)) {
			return;
		}

		const controller = new AbortController();
		const flight = { controller, speculative };
		const previous = this.cache.get(key);
		this.flights.set(key, flight);
		void retryWeather(async signal => {
			const snapshot = await settings.fetch(weather.location, signal);
			signal.throwIfAborted();
			const now = this.now();
			const merged = this.remember(key, snapshot, now, settings.refreshMinutes, flight.speculative);
			this.wake();
			if (!snapshot[product] && freshUntil(merged, product, settings) <= Math.max(now, airtime)) {
				throw new IncompleteWeatherRefresh(snapshot.retryAfterMs);
			}
			return merged;
		}, deadline, controller.signal, this.now, undefined, settings.minRetryMs)
			.then(snapshot => {
				if (controller.signal.aborted) {
					return;
				}
				const now = this.now();
				this.spaceProducts(refresh, settings, previous, snapshot, now);
				if (snapshot.retryAfterMs) {
					this.suppressed.set(key, now + snapshot.retryAfterMs);
				}
			})
			.catch(error => {
				if (controller.signal.aborted) {
					return;
				}
				const now = this.now();
				const wait = error instanceof WeatherProviderError ? error.retryAfterMs : 0;
				const status = weatherProviderStatus(error);
				if (this.onUnavailable && status !== undefined) {
					this.diagnosticState(key + ':' + product).providerStatus = status;
				}
				if (error instanceof IncompleteWeatherRefresh) {
					this.spaceProducts(refresh, settings, previous, this.cache.get(key), now);
					if (wait) {
						this.suppressed.set(key, now + wait);
					}
				}
				else {
					this.suppressed.set(key, now + Math.max(wait, cooldown));
				}
			})
			.finally(() => {
				if (this.flights.get(key) === flight) {
					this.flights.delete(key);
					this.wake();
				}
			});
	}
}
