import { randomUUID } from 'node:crypto';
import type { IntroCreditMarkerRefresh, IntroCreditMarkerSettings, IntroCreditMarkerSettingsUpdate, MediaIntroCreditMarkers } from '@moirai/shared';
import type { MarkerActivityItem, MarkerActivityPhase } from '@moirai/shared/api-contracts';
import type { BackgroundActivity } from '../../operations/background-activity.js';
import type { IntroCreditMarkerRepository, MarkerMedia, MarkerSource, MarkerUpdate } from '../../repository/intro-credit-markers.js';
import { markerEligible, MARKER_KINDS, MAX_MARKER_DEMAND, type MarkerDemand, type MarkerKind, type MarkerRange } from '../../scheduling/marker-spans.js';
import { markerChapters } from './chapters.js';
import { localMarkerSource, LocalMarkerDetector } from './detector.js';
import { MarkerProviders } from './providers.js';

/** Expire definitive misses so community submissions and newly indexed peers can be discovered. */
const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
/** Retry optional analysis failures without pinning an unresolved item indefinitely. */
const LOCAL_RETRY_MS = 5 * 60 * 1_000;

/** Keep completed refresh status long enough for clients to reopen the disclosure. */
const REFRESH_STATUS_TTL_MS = 10 * 60 * 1_000;

/** Bound deferred Program work independently of the live scheduling demand queue. */
const MAX_PROGRAM_MARKER_BACKLOG = 50_000;

/** Admission outcomes let the HTTP route distinguish missing, ineligible, and busy items. */
type RefreshAdmission = { id: string } | 'missing' | 'ineligible' | 'busy';

/** Recognize explicit scene labels without treating an ordinary credit chapter as footage. */
function creditSceneChapters(media: MarkerMedia): MarkerRange[] {
	return markerChapters(media)
		.filter(({ title }) => /^(?:post|mid)[\s\p{Pd}]+credits?[\s\p{Pd}]+scenes?(?:\s+\d+)?$/iu.test(title))
		.map(({ startSeconds, finishSeconds }) => ({ start: startSeconds, end: finishSeconds }));
}

/** Subtract all known scene footage before credit cuts enter the shared cache. */
function protectCreditScenes(kind: MarkerKind, ranges: MarkerRange[], scenes: MarkerRange[]): MarkerRange[] {
	if (kind !== 'credits') {
		return ranges;
	}
	for (const scene of scenes) {
		ranges = ranges.flatMap(range => {
			if (scene.end <= range.start || scene.start >= range.end) {
				return [range];
			}
			return [
				...(scene.start > range.start ? [{ start: range.start, end: scene.start }] : []),
				...(scene.end < range.end ? [{ start: scene.end, end: range.end }] : []),
			];
		});
	}
	return ranges;
}

/** One coalesced resolution of the enabled marker types for a media item. */
interface MarkerJob {
	id: string;
	kinds: Set<MarkerKind>;
	controller: AbortController;
	done: Promise<void>;
	published: boolean;
	finish: () => void;
	item?: MarkerActivityItem;
	phase?: MarkerActivityPhase;
	refresh?: { state: IntroCreditMarkerRefresh; version: string; reported?: boolean };
}

/** Write automatic results incrementally and collect manual results for one atomic commit. */
type ResolveMarker = (result: MarkerUpdate) => Promise<void>;

/** Own the bounded optional lookup queue and prevent cancelled resolutions from publishing cache entries. */
export class IntroCreditMarkerService {
	private readonly queue: MarkerJob[] = [];
	private readonly jobs = new Map<string, MarkerJob>();
	private readonly pending = new Map<string, Set<MarkerKind>>();
	private readonly recentRefreshes = new Map<string, { state: IntroCreditMarkerRefresh; expires: number }>();
	private active: Promise<void> | undefined;
	private runningJob: MarkerJob | undefined;
	private closed = false;
	private settingsWrites = 0;
	private readonly detector: LocalMarkerDetector;

	constructor(
		private readonly repository: IntroCreditMarkerRepository,
		private readonly localRoots: (ids: string[]) => Promise<Map<string, string[]>>,
		ffmpeg: string,
		private readonly providers = new MarkerProviders(),
		private readonly activity?: Pick<BackgroundActivity, 'updateMarkers' | 'finishMarker'>,
	) {
		this.detector = new LocalMarkerDetector(ffmpeg);
	}

	/** Return the public provider settings. */
	settings(): IntroCreditMarkerSettings {
		return this.repository.settings();
	}

	/** Inspect the current cache without calling a provider or queuing work. */
	inspect(id: string): MediaIntroCreditMarkers | null {
		const cached = this.repository.inspect(id);
		if (!cached) {
			return null;
		}
		const recent = this.recentRefreshes.get(id);
		if (recent && recent.expires <= Date.now()) {
			this.recentRefreshes.delete(id);
		}
		return { ...cached, refresh: this.jobs.get(id)?.refresh?.state ?? this.recentRefreshes.get(id)?.state ?? null };
	}

	/** Bypass the result cache for both types while retaining existing ranges until publication. */
	queueRefresh(id: string): RefreshAdmission {
		const existing = this.jobs.get(id);
		if (existing?.refresh) {
			return { id: existing.refresh.state.id };
		}
		const [media] = this.repository.media([id]);
		if (!media) {
			return this.repository.inspect(id) ? 'ineligible' : 'missing';
		}
		if (!markerEligible(media)) {
			return 'ineligible';
		}
		if (this.closed || (!existing && this.jobs.size >= MAX_MARKER_DEMAND)) {
			return 'busy';
		}

		// Supersede ordinary work for this item and preserve FIFO order among manual refreshes.
		this.cancel(id);
		this.recentRefreshes.delete(id);
		const state = { id: randomUUID(), status: 'queued' } as const;
		const job = this.createJob(id);
		job.item = { id, libraryId: media.libraryId, title: media.title };
		job.refresh = { state, version: media.version };
		job.kinds = new Set(MARKER_KINDS);
		const firstAutomatic = this.queue.findIndex(queued => !queued.refresh);
		this.queue.splice(firstAutomatic === -1 ? this.queue.length : firstAutomatic, 0, job);
		this.dispatch();
		return { id: state.id };
	}

	/** Admit missing-only work without consuming the scheduler's queue capacity. */
	queueMissing(demand: MarkerDemand[]): { queuedItems: number; alreadyQueuedItems: number } | 'busy' {
		const requested = new Map<string, Set<MarkerKind>>();
		for (const { id, kind } of demand) {
			const kinds = requested.get(id) ?? new Set<MarkerKind>();
			kinds.add(kind);
			requested.set(id, kinds);
		}
		const newItems = [...requested.keys()].filter(id => !this.jobs.has(id) && !this.pending.has(id)).length;
		if (this.closed || this.pending.size + newItems > MAX_PROGRAM_MARKER_BACKLOG) {
			return 'busy';
		}

		let queuedItems = 0;
		for (const [id, kinds] of requested) {
			const queued = this.jobs.get(id)?.kinds ?? this.pending.get(id);
			if (!queued) {
				this.pending.set(id, kinds);
				queuedItems++;
			}
			else if ([...kinds].some(kind => !queued.has(kind))) {
				kinds.forEach(kind => queued.add(kind));
				queuedItems++;
			}
		}
		this.dispatch();
		return { queuedItems, alreadyQueuedItems: requested.size - queuedItems };
	}

	/** Count admitted or deferred lookups for the supplied unique media IDs. */
	workingItems(ids: string[]): number {
		return ids.reduce((count, id) => count + (this.jobs.has(id) || this.pending.has(id) ? 1 : 0), 0);
	}

	/** Abort resolutions made with an obsolete provider preference or credential. */
	async save(input: IntroCreditMarkerSettingsUpdate): Promise<IntroCreditMarkerSettings> {
		this.settingsWrites++;
		for (const id of this.jobs.keys()) {
			this.cancel(id);
		}
		try {
			return await this.repository.save(input);
		}
		finally {
			this.settingsWrites--;
			this.dispatch();
		}
	}

	/** Clear the cache and cancel work admitted before the clear. */
	async clear(id: string): Promise<boolean> {
		this.recentRefreshes.delete(id);
		this.cancel(id);
		this.publishActivity();
		return await this.repository.clear(id);
	}

	/** Cancel current and deferred work before removing the shared Program items' cache. */
	async clearItems(ids: string[]): Promise<number> {
		for (const id of ids) {
			this.recentRefreshes.delete(id);
			this.cancel(id);
		}
		this.publishActivity();
		return await this.repository.clearItems(ids);
	}

	/** Admit bounded background work and optionally wait once for available results. */
	async request(demand: MarkerDemand[], waitMs: number, stopWaiting?: AbortSignal): Promise<boolean> {
		if (this.closed) {
			return false;
		}
		const jobs = new Set<MarkerJob>();
		for (const { id, kind } of demand) {
			let job = this.jobs.get(id);
			if (!job && this.jobs.size < MAX_MARKER_DEMAND) {
				job = this.createJob(id);
				this.queue.push(job);
			}
			if (job) {
				job.kinds.add(kind);
				jobs.add(job);
			}
		}
		this.dispatch();
		if (!jobs.size || waitMs <= 0 || stopWaiting?.aborted) {
			return false;
		}

		// A live tune only stops waiting. Completed writes remain available to future generation.
		const completed = Promise.all([...jobs].map(job => job.done));
		let stop!: () => void;
		const deadline = new Promise<void>(resolve => {
			stop = resolve;
		});
		const timer = setTimeout(stop, waitMs);
		timer.unref();
		stopWaiting?.addEventListener('abort', stop, { once: true });
		try {
			await Promise.race([completed, deadline]);
			return !stopWaiting?.aborted && [...jobs].some(job => job.published && !job.controller.signal.aborted);
		}
		finally {
			clearTimeout(timer);
			stopWaiting?.removeEventListener('abort', stop);
		}
	}

	/** Register a job shared by all requests for the same item. */
	private createJob(id: string): MarkerJob {
		let finish!: () => void;
		const done = new Promise<void>(resolve => {
			finish = resolve;
		});
		const kinds = this.pending.get(id) ?? new Set<MarkerKind>();
		this.pending.delete(id);
		const job = { id, kinds, controller: new AbortController(), done, finish, published: false };
		this.jobs.set(id, job);
		return job;
	}

	/** Retain bounded terminal status independently of scheduler work for the item. */
	private finishRefresh(
		job: MarkerJob,
		status: Exclude<IntroCreditMarkerRefresh['status'], 'queued' | 'running'>,
	): void {
		if (!job.refresh) {
			return;
		}
		if (job.item && !job.refresh.reported) {
			this.activity?.finishMarker(job.refresh.state.id, job.item, status, true);
			job.refresh.reported = true;
		}
		if (this.recentRefreshes.size >= MAX_MARKER_DEMAND) {
			this.recentRefreshes.delete(this.recentRefreshes.keys().next().value!);
		}
		this.recentRefreshes.set(job.id, { state: { id: job.refresh.state.id, status }, expires: Date.now() + REFRESH_STATUS_TTL_MS });
	}

	/** Shut down optional work before closing the database. */
	async close(): Promise<void> {
		this.closed = true;
		this.pending.clear();
		for (const id of this.jobs.keys()) {
			this.cancel(id);
		}
		await this.active;
	}

	/** Release queued capacity immediately and invalidate the publication token. */
	private cancel(id: string): void {
		this.pending.delete(id);
		const job = this.jobs.get(id);
		if (!job) {
			return;
		}
		this.jobs.delete(id);
		const queued = this.queue.indexOf(job);
		if (queued !== -1) {
			this.queue.splice(queued, 1);
		}
		job.controller.abort();
		this.finishRefresh(job, 'cancelled');
		job.finish();
		this.publishActivity();
	}

	/** Notify Status of the one running lookup and the number of waiting items. */
	private publishActivity(): void {
		const job = this.runningJob;
		const active = job?.item && job.phase && !job.controller.signal.aborted ? { item: job.item, phase: job.phase } : null;
		const queuedCount = this.queue.length + this.pending.size;
		this.activity?.updateMarkers(active || queuedCount ? { active, queuedCount } : null);
	}

	/** Keep detection and upstream traffic to one optional job at a time. */
	private dispatch(): void {
		if (this.active || this.closed || this.settingsWrites) {
			this.publishActivity();
			return;
		}
		const pendingId = this.pending.keys().next().value;
		const job = this.queue.shift() ?? (pendingId === undefined ? undefined : this.createJob(pendingId));
		if (!job) {
			this.publishActivity();
			return;
		}
		const requested = new Set(job.kinds);
		this.runningJob = job;
		if (job.refresh) {
			job.refresh.state = { ...job.refresh.state, status: 'running' };
		}
		this.active = this.resolve(job, requested).catch(() => {
			if (!job.controller.signal.aborted) {
				this.finishRefresh(job, 'failed');
			}
			return true;
		}).then(failed => {
			if (!job.refresh && job.item && (job.phase || failed)) {
				const outcome = job.controller.signal.aborted ? 'cancelled' : failed ? 'failed' : 'complete';
				this.activity?.finishMarker(job.id, job.item, outcome, false);
			}
			this.runningJob = undefined;
			this.active = undefined;
			if (this.jobs.get(job.id) === job) {
				this.jobs.delete(job.id);
				const late = [...job.kinds].filter(kind => !requested.has(kind));
				if (late.length) {
					void this.request(late.map(kind => ({ id: job.id, kind })), 0);
				}
			}
			job.finish();
			if (!this.queue.length && this.pending.size) {
				setImmediate(() => this.dispatch());
			}
			else {
				this.dispatch();
			}
		});
	}

	/** Publish current results and report whether a provider failure left a requested kind unresolved. */
	private async resolve(job: MarkerJob, requested: Set<MarkerKind>): Promise<boolean> {
		const [media] = this.repository.media([job.id]);
		if (!media || !markerEligible(media) || (job.refresh && job.refresh.version !== media.version)) {
			this.finishRefresh(job, 'failed');
			return false;
		}

		job.item ??= { id: media.id, libraryId: media.libraryId, title: media.title };
		const cached = job.refresh ? undefined : this.repository.snapshot([job.id])[job.id];
		const unresolved = new Set([...requested].filter(kind => !cached?.[kind]));
		if (!unresolved.size) {
			return false;
		}

		const signal = job.controller.signal;
		const updates: MarkerUpdate[] = [];
		const accept: ResolveMarker = async update => {
			signal.throwIfAborted();
			if (job.refresh) {
				updates.push(update);
			}
			else {
				await this.repository.store(media, update.kind, update.source, update.ranges, update.retryAt);
				job.published ||= Boolean(update.ranges.length);
			}
		};

		// Resolve available evidence before falling back to local analysis.
		job.phase = 'lookup';
		this.publishActivity();
		const primary = await this.providers.lookup('introdb.app', media, undefined, signal);
		const scenes = unresolved.has('credits') ? creditSceneChapters(media) : [];
		if (primary.postCreditScene) {
			scenes.push(primary.postCreditScene);
		}
		await this.resolveProvider(accept, unresolved, 'introdb.app', scenes, primary.markers);
		const secondary = this.repository.enabled() && unresolved.size
			? await this.providers.lookup('theintrodb.org', media, this.repository.apiKey(), signal) : undefined;
		await this.resolveProvider(accept, unresolved, 'theintrodb.org', scenes, secondary?.markers);

		const retryAt = Math.min(primary.retryAt ?? Infinity, secondary?.retryAt ?? Infinity);
		let unavailable = false;
		if (unresolved.size) {
			signal.throwIfAborted();
			const roots = media.scanRoot ? [] : (await this.localRoots([media.libraryId])).get(media.libraryId) ?? [];
			const hasLocalFile = Boolean(localMarkerSource(media, roots));
			const peers = hasLocalFile ? this.repository.peers(media).filter(peer => localMarkerSource(peer, roots)) : [];
			for (const kind of unresolved) {
				job.phase = kind === 'intro' ? 'detect-intro' : 'detect-credits';
				this.publishActivity();
				const detected = await this.detector.detect(media, peers, roots, kind, signal);
				const ranges = detected && protectCreditScenes(kind, detected.ranges, scenes);
				const localApplicable = hasLocalFile && (kind === 'credits' || peers.length >= 2);
				unavailable ||= !ranges?.length && (retryAt !== Infinity || (localApplicable && !detected));
				const confirmedMiss = retryAt === Infinity && (localApplicable ? detected !== undefined : Boolean(primary.markers || secondary?.markers));
				if (job.refresh && !detected?.ranges.length && !confirmedMiss) {
					continue;
				}
				const source: MarkerSource = detected && ranges?.length ? detected.source : 'missing';
				const expires = ranges?.length ? null : Math.min(retryAt, Date.now() + (ranges || job.refresh ? MISS_TTL_MS : LOCAL_RETRY_MS));
				await accept({ kind, source, ranges: ranges ?? [], retryAt: expires });
			}
		}

		// A manual refresh only publishes once, preserving inconclusive types in the cache.
		if (job.refresh) {
			signal.throwIfAborted();
			const stored = updates.length > 0 && await this.repository.storeRefresh(media, updates);
			if (!signal.aborted) {
				job.published = stored && updates.some(update => update.ranges.length > 0);
				const status = stored ? (updates.length === requested.size ? 'complete' : 'partial') : 'failed';
				this.finishRefresh(job, status);
			}
		}
		return unavailable;
	}

	/** Resolve provider ranges or explicitly absent types before evaluating fallback tiers. */
	private async resolveProvider(
		accept: ResolveMarker,
		unresolved: Set<MarkerKind>,
		source: MarkerSource,
		scenes: MarkerRange[],
		markers?: Partial<Record<MarkerKind, MarkerRange[]>>,
	): Promise<void> {
		for (const kind of unresolved) {
			const found = markers?.[kind];
			if (found) {
				const ranges = protectCreditScenes(kind, found, scenes);
				await accept({ kind, source, ranges, retryAt: ranges.length ? null : Date.now() + MISS_TTL_MS });
				unresolved.delete(kind);
			}
		}
	}
}
