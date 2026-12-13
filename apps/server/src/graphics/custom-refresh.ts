import { customGraphicsInterval, type GraphicsContext, type GraphicsLayer } from '@moirai/shared';
import { DeadlineWakeup } from '../deadline-wakeup.js';
import { CustomGraphicsError } from '../repository/custom-graphics.js';
import { weatherAppearance, type WeatherAppearance } from '../weather/demand.js';
import { canvasReadAheadMs } from './canvas-pacing.js';
import { fetchCustomGraphics, renderCustomGraphics, type CustomGraphicsDefinition, type CustomGraphicsResponse, type CustomGraphicsRuntime } from './custom-runtime.js';

/** Custom placement in one original, committed engine item. */
export interface CustomGraphicsTarget {
	appearanceOrigin?: number | undefined;
	channelId: string;
	contextKey: string;
	context: GraphicsContext;
	layer: Extract<GraphicsLayer, { kind: 'custom' }>;
	start: number;
	finish: number;
	cursor?: number;
	readAheadMs?: number;
	idle?: true;
}

/** An immutable successful image and the time at which its update was requested. */
export interface CustomGraphicsImage {
	id: number;
	revision: number;
	png: Buffer;
	at: number;
}

/** One context's refresh state or one independently frozen appearance. */
interface Entry {
	key: string;
	scope: string;
	at: number;
	image?: CustomGraphicsImage;
	previous?: CustomGraphicsImage;
	appearanceStart?: number;
	requiredBytes?: number;
	heldStart?: number;
	issue?: string;
	idle?: true;
	controller?: AbortController;
	pending?: Promise<void>;
}

/** One response or in-flight fetch shared by all contexts of a saved definition. */
interface Flight {
	until: number;
	controller: AbortController;
	signal: AbortSignal;
	result: Promise<CustomGraphicsResponse>;
	settled: boolean;
}

/** Limit optional work and encoded output retained across repeated placements. */
const capacity = { active: 2, images: 128, bytes: 32 * 1024 * 1024, sources: 64 } as const;
/** Limit how long a prior image can remain visible after a failed refresh. */
const graceMs = 120_000;
/** Coalesce densely spaced appearance deadlines within the former refresh cadence. */
const refreshWakeSpacingMs = 200;
/** Prepare the next appearance before its first frame whenever the stream is already open. */
export const customCanvasWarmMs = 5_000;

/** Warm at least the next minute without changing the encoder's frame delivery pace. */
export function customGraphicsHorizon(readAheadMs = canvasReadAheadMs()): number {
	return Math.max(60_000, readAheadMs + customCanvasWarmMs);
}

/** Hold successful interval artwork through pending work and apply expiry only after failure. */
function intervalImage(entry: Entry | undefined, seconds: number, lastKnown: boolean, now: number): CustomGraphicsImage | undefined {
	const image = entry?.image;
	return image && (!entry.issue || lastKnown && now < image.at + seconds * 1000 + graceMs) ? image : undefined;
}

/** Coalesce refreshes and retain images for upcoming placements and active Next readers. */
export class CustomGraphicsRefreshes {
	private readonly targets = new Set<CustomGraphicsTarget>();
	private readonly entries = new Map<string, Entry>();
	private readonly flights = new Map<number, Flight>();
	private readonly wakeup: DeadlineWakeup;
	private closed = false;
	private active = 0;
	private bytes = 0;
	private previousImages = 0;
	private sequence = 0;
	/** Notify the canvas when a new image is ready to fit. */
	onReady?: () => void;

	constructor(
		private readonly runtime: Pick<CustomGraphicsRuntime, 'get' | 'timeZone'>,
		private readonly canStart = () => true,
		private readonly now = Date.now,
		private readonly fetch = fetchCustomGraphics,
		private readonly render = renderCustomGraphics,
	) {
		this.wakeup = new DeadlineWakeup(() => this.update(), now);
	}

	/** Retain refresh demand until the warm placement or reader releases it. */
	watch(target: CustomGraphicsTarget): () => void {
		this.targets.add(target);
		this.wake();
		return () => {
			this.targets.delete(target);
			this.cancelUnused();
			this.wake();
		};
	}

	/** Reconsider retained demand after a definition, priority, or available slot changes. */
	wake(): void {
		if (!this.closed) {
			if (this.targets.size) {
				this.wakeup.sooner();
			}
			else {
				this.wakeup.schedule(Infinity);
			}
		}
	}

	/** Promote the first needed image even while a tune has paused speculative work. */
	prepareOpening(target: CustomGraphicsTarget, appearance?: WeatherAppearance): Promise<void> | undefined {
		const definition = this.runtime.get(target.layer.customLayerId);
		const now = this.now();
		appearance ??= weatherAppearance(target, Math.max(now, target.cursor ?? now));
		if (!definition || !appearance || appearance.start > now + customGraphicsHorizon(target.readAheadMs)) {
			return undefined;
		}
		return this.schedule(target, definition, appearance, now);
	}

	/** Read the latest available image without waiting for provider or script work. */
	image(target: CustomGraphicsTarget, appearance: WeatherAppearance): CustomGraphicsImage | undefined {
		const definition = this.runtime.get(target.layer.customLayerId);
		if (!definition) {
			return undefined;
		}
		const { refresh, onFailure } = definition.record.config;
		const scope = this.scope(target, definition);
		const entry = this.entries.get(this.key(scope, refresh.mode, appearance));
		if (refresh.mode === 'interval') {
			return intervalImage(entry, refresh.seconds, onFailure === 'last-known', this.now());
		}
		if (!entry?.issue && entry?.heldStart !== undefined) {
			return this.entries.get(scope + ':' + entry.heldStart)?.image ?? entry.image;
		}
		return entry?.image ?? this.priorAppearance(target, appearance, scope, entry?.issue ? onFailure : undefined)?.image;
	}

	/** Keep compatible pixels available until the selected generation fits the requested canvas frame. */
	fallback(target: CustomGraphicsTarget, appearance: WeatherAppearance, selected: CustomGraphicsImage, fitFailed = false): CustomGraphicsImage | undefined {
		const definition = this.runtime.get(target.layer.customLayerId);
		if (!definition) {
			return undefined;
		}
		const { refresh, onFailure } = definition.record.config;
		const scope = this.scope(target, definition);
		const entry = this.entries.get(this.key(scope, refresh.mode, appearance));
		if (entry?.image !== selected || entry.issue || entry.heldStart !== undefined) {
			return undefined;
		}
		if (refresh.mode === 'interval') {
			const prior = entry.previous;
			return prior && (!fitFailed || onFailure === 'last-known' && this.now() < prior.at + refresh.seconds * 1000 + graceMs)
				? prior : undefined;
		}
		return this.priorAppearance(target, appearance, scope, fitFailed ? onFailure : undefined)?.image;
	}

	/** Commit the first fitted image for an appearance and share that choice with concurrent joins. */
	hold(target: CustomGraphicsTarget, appearance: WeatherAppearance, displayed: CustomGraphicsImage): CustomGraphicsImage | undefined {
		const definition = this.runtime.get(target.layer.customLayerId);
		if (definition?.version !== displayed.revision) {
			return undefined;
		}
		if (definition.record.config.refresh.mode !== 'appearance') {
			return displayed;
		}
		const scope = this.scope(target, definition);
		const key = this.key(scope, 'appearance', appearance);
		const entry = this.entries.get(key);
		if (entry?.issue || entry?.heldStart !== undefined) {
			return this.image(target, appearance);
		}
		if (entry?.image === displayed) {
			entry.heldStart = appearance.start;
			return displayed;
		}
		const prior = this.priorAppearance(target, appearance, scope);
		if (prior?.image === displayed && (entry || this.makeRoom(1, 0, target.idle))) {
			const result = entry ?? { key, scope, at: -Infinity, appearanceStart: appearance.start };
			result.heldStart = prior.appearanceStart!;
			this.entries.set(key, result);
		}
		return displayed;
	}

	/** Find the most recent compatible prior appearance and apply the grace period after failure. */
	private priorAppearance(target: CustomGraphicsTarget, appearance: WeatherAppearance, scope: string, failure?: 'hide' | 'last-known'): Entry | undefined {
		if (failure === 'hide') {
			return undefined;
		}
		let previous: Entry | undefined;
		const now = this.now();
		const at = Math.max(now, target.cursor ?? now);
		for (const candidate of this.entries.values()) {
			const start = candidate.appearanceStart;
			if (candidate.scope !== scope || !candidate.image || start === undefined || start >= appearance.start
				|| previous && start <= previous.appearanceStart!) {
				continue;
			}
			const prior = weatherAppearance(target, start);
			if (prior?.start === start && prior.finish <= appearance.start && (!failure || at < prior.finish + graceMs)) {
				previous = candidate;
			}
		}
		return previous;
	}

	/** Report only issues that affect an appearance currently being delivered. */
	issue(channelId: string): string | undefined {
		const now = this.now();
		for (const target of this.targets) {
			if (target.channelId !== channelId) {
				continue;
			}
			const appearance = weatherAppearance(target, now);
			if (!appearance || appearance.start > now) {
				continue;
			}
			const definition = this.runtime.get(target.layer.customLayerId);
			if (!definition) {
				return 'An assigned Custom Layer is unavailable. Check Graphics.';
			}
			const { refresh, name } = definition.record.config;
			const entry = this.entries.get(this.key(this.scope(target, definition), refresh.mode, appearance));
			if (entry?.issue) {
				return name + ' could not refresh. ' + entry.issue;
			}
			if (!entry?.image && now >= appearance.start + customCanvasWarmMs) {
				return name + ' is waiting for its first image.';
			}
		}
		return undefined;
	}

	/** Stop pending jobs and release all retained images on shutdown. */
	close(): void {
		this.closed = true;
		this.wakeup.schedule(Infinity);
		this.targets.clear();
		this.cancelUnused();
		this.entries.clear();
		this.flights.clear();
	}

	/** Admit current and imminent appearances in time order without blocking the frame generator. */
	update(): void {
		this.cancelUnused();
		if (this.closed || !this.canStart()) {
			this.wakeup.schedule(Infinity);
			return;
		}
		const now = this.now();
		let next = Infinity;
		const pending = [];
		for (const target of this.targets) {
			const definition = this.runtime.get(target.layer.customLayerId);
			if (!definition) {
				continue;
			}
			const { refresh } = definition.record.config;
			const scope = this.scope(target, definition);
			const horizon = customGraphicsHorizon(target.readAheadMs);
			const through = now + horizon;
			let appearance = weatherAppearance(target, Math.min(now, target.cursor ?? now));
			let candidates = 0;
			while (appearance) {
				if (appearance.start > through) {
					next = Math.min(next, appearance.start - horizon);
					break;
				}
				if (appearance.finish > now) {
					next = Math.min(next, appearance.finish);
				}
				const entry = this.entries.get(this.key(scope, refresh.mode, appearance));
				const due = entry && refresh.mode === 'interval' && !entry.pending ? entry.at + refresh.seconds * 1000 : Infinity;
				if (!entry || entry.at === -Infinity || due <= now) {
					pending.push({ target, definition, appearance, hasAttempt: Number(entry !== undefined && entry.at !== -Infinity) });
					candidates++;
				}
				else {
					next = Math.min(next, due);
				}
				if (refresh.mode === 'interval' || candidates >= (target.idle ? 1 : capacity.active)) {
					break;
				}
				appearance = weatherAppearance(target, appearance.finish);
			}
		}
		pending.sort((left, right) => Number(Boolean(left.target.idle)) - Number(Boolean(right.target.idle))
			|| left.hasAttempt - right.hasAttempt || left.appearance.start - right.appearance.start);
		for (const { target, definition, appearance } of pending) {
			if (this.active >= capacity.active) {
				break;
			}
			if (!target.idle || this.active < capacity.active - 1) {
				this.schedule(target, definition, appearance, now);
			}
		}
		this.wakeup.schedule(Math.max(next, now + refreshWakeSpacingMs));
	}

	/** Use the committed original item, metadata, and definition revision as the render identity. */
	private scope(target: CustomGraphicsTarget, definition: CustomGraphicsDefinition): string {
		return definition.version + ':' + target.contextKey;
	}

	/** Distinguish on-appearance holds from the recurring cache for this original item. */
	private key(scope: string, mode: 'interval' | 'appearance', appearance: WeatherAppearance): string {
		return mode === 'interval' ? scope : scope + ':' + appearance.start;
	}

	/** Cancel a job after its last consumer goes away or its definition is superseded. */
	private cancelUnused(): void {
		const scopes = new Set<string>();
		const definitions = new Set<number>();
		for (const target of this.targets) {
			const definition = this.runtime.get(target.layer.customLayerId);
			if (definition) {
				definitions.add(definition.version);
				scopes.add(this.scope(target, definition));
			}
		}
		for (const [version, flight] of this.flights) {
			if (flight.signal.aborted || !flight.settled && !definitions.has(version)) {
				flight.controller.abort();
				this.flights.delete(version);
			}
		}
		for (const entry of this.entries.values()) {
			if (scopes.has(entry.scope) || !entry.controller) {
				continue;
			}
			entry.controller.abort();
			if (entry.image || entry.heldStart !== undefined) {
				entry.at = entry.image?.at ?? -Infinity;
			}
			else {
				this.evict(entry);
			}
		}
	}

	/** Start one bounded refresh, preserving previous pixels until the attempt settles. */
	private schedule(target: CustomGraphicsTarget, definition: CustomGraphicsDefinition, appearance: WeatherAppearance, now: number): Promise<void> | undefined {
		const { refresh, onFailure } = definition.record.config;
		const scope = this.scope(target, definition);
		const key = this.key(scope, refresh.mode, appearance);
		const previous = this.entries.get(key);
		if (previous?.pending) {
			if (!target.idle) {
				delete previous.idle;
			}
			return previous.pending;
		}
		if (this.active >= capacity.active || previous && (refresh.mode === 'appearance' ? previous.at !== -Infinity
			: now < previous.at + refresh.seconds * 1000)) {
			return undefined;
		}
		const request = { key, start: appearance.start };
		if ((!previous || previous.requiredBytes) && !this.makeRoom(previous ? 0 : 1, previous?.requiredBytes ?? 0, target.idle, request)) {
			return undefined;
		}
		const controller = new AbortController();
		const entry: Entry = { ...previous, key, scope, at: now, controller,
			...(refresh.mode === 'appearance' && { appearanceStart: appearance.start }) };
		delete entry.requiredBytes;
		if (target.idle) {
			entry.idle = true;
		}
		else {
			delete entry.idle;
		}
		this.entries.delete(key);
		this.entries.set(key, entry);
		this.active++;
		const operation = AbortSignal.any([controller.signal, definition.controller.signal]);
		const refreshAt = refresh.mode === 'appearance' ? appearance.start : Math.max(now, appearance.start);
		const pending = this.response(definition, now).then(response =>
			this.render(definition.record.config, target.context, response, refreshAt, this.runtime.timeZone, operation)).then(png => {
			if (!operation.aborted) {
				const prior = refresh.mode === 'interval' ? intervalImage(entry, refresh.seconds, onFailure === 'last-known', this.now()) : undefined;
				const addedImages = Number(Boolean(prior)) - Number(Boolean(entry.previous));
				const addedBytes = png.length - (entry.previous?.png.length ?? 0) - (prior ? 0 : entry.image?.png.length ?? 0);
				if (!this.makeRoom(addedImages, addedBytes, entry.idle, request)) {
					// Defer speculative renders until the same image could actually fit.
					if (refresh.mode === 'appearance' && png.length <= capacity.bytes) {
						entry.requiredBytes = png.length;
						entry.at = -Infinity;
						return;
					}
					throw new CustomGraphicsError('The Custom Layer image cache is full.');
				}
				if (prior) {
					entry.previous = prior;
				}
				else {
					delete entry.previous;
				}
				entry.image = { id: ++this.sequence, revision: definition.version, png, at: now };
				this.previousImages += addedImages;
				this.bytes += addedBytes;
				delete entry.issue;
				this.onReady?.();
			}
		}).catch(error => {
			if (!operation.aborted) {
				entry.issue = error instanceof CustomGraphicsError ? error.message : 'The Custom Layer could not be prepared.';
			}
		}).finally(() => {
			delete entry.controller;
			delete entry.idle;
			delete entry.pending;
			this.active--;
			this.wake();
		});
		entry.pending = pending;
		return pending;
	}

	/** Reuse one bounded request per definition and cadence across all of its contexts. */
	private async response(definition: CustomGraphicsDefinition, now: number): Promise<CustomGraphicsResponse> {
		const { version, record } = definition;
		if (!record.config.endpoint) {
			return null;
		}
		const refresh = record.config.refresh;
		const period = (refresh.mode === 'interval' ? refresh.seconds : customGraphicsInterval.min) * 1000;
		const previous = this.flights.get(version);
		if (previous && now < previous.until) {
			return previous.result;
		}
		if (!previous && this.flights.size >= capacity.sources) {
			for (const [key, flight] of this.flights) {
				if (flight.settled && flight.until <= now) {
					this.flights.delete(key);
					break;
				}
			}
			if (this.flights.size >= capacity.sources) {
				throw new CustomGraphicsError('Custom Layer request capacity is busy.');
			}
		}
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, definition.controller.signal]);
		const flight: Flight = { until: now + period, controller, signal, settled: false, result: this.fetch(record, signal) };
		this.flights.set(version, flight);
		try {
			return await flight.result;
		}
		finally {
			flight.settled = true;
		}
	}

	/** Reclaim expired and distant images without displacing nearer work on every scheduler wake. */
	private makeRoom(addedEntries: number, addedBytes: number, idle = false, request?: { key: string; start: number }): boolean {
		let imagesNeeded = this.entries.size + this.previousImages + addedEntries - capacity.images;
		let bytesNeeded = this.bytes + addedBytes - capacity.bytes;
		if (imagesNeeded <= 0 && bytesNeeded <= 0) {
			return true;
		}
		const now = this.now();
		const live = new Set<string>();
		const earliest = new Map<string, number>();
		const protectedKeys = new Set<string>();
		for (const target of this.targets) {
			const definition = this.runtime.get(target.layer.customLayerId);
			if (!definition || target.idle && !idle) {
				continue;
			}
			const scope = this.scope(target, definition);
			if (!target.idle) {
				live.add(scope);
			}
			if (definition.record.config.refresh.mode === 'interval') {
				protectedKeys.add(scope);
				continue;
			}
			const cursor = target.cursor ?? now;
			for (const at of new Set([Math.min(now, cursor), cursor])) {
				const appearance = weatherAppearance(target, at);
				if (!appearance) {
					continue;
				}
				const key = this.key(scope, 'appearance', appearance);
				earliest.set(scope, Math.min(earliest.get(scope) ?? Infinity, appearance.start));
				protectedKeys.add(key);
				if (target.idle) {
					const next = weatherAppearance(target, appearance.finish);
					if (next && next.start <= now + customGraphicsHorizon(target.readAheadMs)) {
						protectedKeys.add(this.key(scope, 'appearance', next));
					}
				}
				const held = this.entries.get(key)?.heldStart;
				const prior = held ?? this.priorAppearance(target, appearance, scope)?.appearanceStart;
				if (prior !== undefined) {
					protectedKeys.add(scope + ':' + prior);
				}
			}
		}
		// Current readers and opening frames can displace speculative work. Within each
		// priority, admit a future appearance only in place of a strictly later one.
		const cutoff = request && !protectedKeys.has(request.key) ? request.start : -Infinity;
		const upcoming = (entry: Entry): number => entry.appearanceStart !== undefined
			&& entry.appearanceStart >= (earliest.get(entry.scope) ?? Infinity) ? entry.appearanceStart : Infinity;
		const entries = [...this.entries.values()];
		entries.sort((left, right) => Number(live.has(left.scope)) - Number(live.has(right.scope))
			|| upcoming(right) - upcoming(left));
		// A large deferred image may still be too big after reclaiming every candidate.
		// Leave those candidates intact until the whole request can be admitted.
		const victims: Entry[] = [];
		for (const entry of entries) {
			if (entry.controller || entry.key === request?.key || protectedKeys.has(entry.key) || idle && live.has(entry.scope)
				|| upcoming(entry) <= cutoff || !entry.image && imagesNeeded <= 0) {
				continue;
			}
			victims.push(entry);
			imagesNeeded -= 1 + Number(Boolean(entry.previous));
			bytesNeeded -= (entry.image?.png.length ?? 0) + (entry.previous?.png.length ?? 0);
			if (imagesNeeded <= 0 && bytesNeeded <= 0) {
				for (const victim of victims) {
					this.evict(victim);
				}
				return true;
			}
		}
		return false;
	}

	/** Release the actual bytes owned by a discarded result. */
	private evict(entry: Entry): void {
		this.bytes -= (entry.image?.png.length ?? 0) + (entry.previous?.png.length ?? 0);
		this.previousImages -= Number(Boolean(entry.previous));
		this.entries.delete(entry.key);
	}
}
