import { PlayoutPreparationReader, type PlayoutReadRequest, type PlayoutPreparation, type PreparedPlayoutDocuments } from '../playback/playout-preparation.js';
import { buildEtvPlayoutFiles } from '../playback/playout-output.js';
import type { MarkerDemand, MarkerRequests } from './marker-spans.js';
import type { JobTimings } from './job-timing.js';
import type { ResponsivenessMonitor } from '../operations/responsiveness.js';
import type { LiveEventInput } from '@moirai/shared';
import { DatabaseJobReader, type DatabaseReadRequest, type DatabaseReadResult } from './database-jobs.js';
import type { MaterializationWrite, MaterializationWriter } from './materialization-writes.js';
import type { ScheduleActivity, ScheduleChannelActivity } from './activity.js';
import { consumeRead, type SharedRead } from './shared-read.js';
import { CommittedGuideUnavailableError, CommittedGuideRangeError, GuideMaterializationLimitError } from '../guide/schedule-guide.js';
import { DuplicateTvgIdError } from '../guide/epg.js';
import { StaleSemanticDecisionError } from '../repository/semantic.js';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { MAX_TIMELINE_SEGMENTS, XMLTV_EPG_DAYS } from '@moirai/shared';
import type { GenerateTimelineInput, TimelineGeneration } from './engine.js';
import { generateTimelineDetailed, TimelineMaterializationLimitError } from './engine.js';
import { TimelineIssueLimitError } from './timeline-issues.js';
import { SchedulingValidationError } from './validation.js';
import { PreviewExecutor, type PreviewJob, type PreviewRequest, type PreviewResults } from './preview.js';
import type { MoiraiDatabase } from '../db/index.js';
import type { Repository } from '../repository/index.js';
import type { GuideReadRequest } from '../guide/read-job.js';

/** Report bounded scheduling work rejected because every worker slot is occupied. */
export class SchedulingQueueFullError extends Error {
	readonly statusCode = 503;

	constructor(readonly limit: number) {
		super(`Scheduling worker queue is at its ${limit} request limit`);
		this.name = 'SchedulingQueueFullError';
	}
}

/** Payloads accepted by the shared bounded scheduling queue. */
type JobInput = { kind: 'generate'; input: GenerateTimelineInput }
	| { kind: 'preview'; input: PreviewJob }
	| { kind: 'read'; input: { request: DatabaseReadRequest; revision: string } }
	| { kind: 'playout-read'; input: { request: PlayoutReadRequest; revision: string } }
	| { kind: 'playout'; input: Parameters<typeof buildEtvPlayoutFiles> }
	| { kind: 'materialize'; input: {
		timeZone: string; revision: string; guideDays: number; excluded: string[]; resolveMarkers: boolean; observeActivity: boolean;
	} };

/** Main-connection fallback and invalidation source for database-backed preview jobs. */
interface PreviewContext {
	db: MoiraiDatabase;
	repository: Repository;
	responsiveness?: ResponsivenessMonitor;
}

/** Scheduling request queued for a worker thread. */
interface Job {
	id: number;
	task: JobInput;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	background: boolean;
	prewarm?: true;
	playback: boolean;
	live: boolean;
	queuedAt: number;
	cleanup?: () => void;
	finish?: (() => void) | undefined;
	write?: MaterializationWriter;
	event?: (event: LiveEventInput) => void;
	activity?: ScheduleActivity;
	requestMarkers?: MarkerRequests;
	markerWait?: AbortController;
}

/** Worker thread and the single generation job currently assigned to it. */
interface WorkerSlot {
	worker: Worker;
	job: Job | null;
	catalogKey: string | null;
}

/** Serializable error details returned across the worker boundary. */
export interface SchedulingWorkerErrorPayload {
	name?: string;
	message: string;
	statusCode?: number;
	code?: string;
	expose?: boolean;
	limit?: number;
	channelIds?: readonly string[];
	startDate?: string;
	endDate?: string;
	tvgId?: string;
}

/** Restore expected domain errors that lose their prototype across a worker boundary. */
export function schedulingWorkerError(payload: SchedulingWorkerErrorPayload): Error {
	if (payload.name === 'CommittedGuideUnavailableError') {
		return new CommittedGuideUnavailableError(payload.channelIds!);
	}
	if (payload.name === 'CommittedGuideRangeError') {
		return new CommittedGuideRangeError(payload.startDate!, payload.endDate!);
	}
	if (payload.name === 'GuideMaterializationLimitError') {
		return new GuideMaterializationLimitError(payload.limit!);
	}
	if (payload.name === 'DuplicateTvgIdError') {
		return new DuplicateTvgIdError(payload.tvgId!);
	}
	if (payload.name === 'StaleSemanticDecisionError') {
		return new StaleSemanticDecisionError(payload.message);
	}
	if (payload.name === 'SchedulingValidationError') {
		return new SchedulingValidationError(payload.message);
	}
	if (payload.name === 'TimelineIssueLimitError') {
		return new TimelineIssueLimitError();
	}
	if (payload.name === 'TimelineMaterializationLimitError') {
		return new TimelineMaterializationLimitError(payload.limit ?? MAX_TIMELINE_SEGMENTS);
	}

	const error = new Error(payload.message);
	error.name = payload.name ?? 'Error';
	if (payload.code) {
		Object.assign(error, { code: payload.code });
	}
	if (payload.expose === true) {
		Object.assign(error, { expose: true });
	}
	if (payload.statusCode) {
		Object.assign(error, { statusCode: payload.statusCode });
	}
	return error;
}

/**
 * Bound CPU-heavy timeline generation and offload production work from Fastify's event loop. The pool
	 * enforces fixed worker and queue capacity, propagates worker failures, and can retire idle workers
 * when the process needs to release resources.
 */
export class SchedulingWorkerPool {
	private readonly slots: WorkerSlot[] = [];
	private readonly queue: Job[] = [];
	private nextId = 1;
	private closing = false;
	private readonly workerUrl: URL;
	private readonly workerExecArgv: string[];
	private localPreview: PreviewExecutor | null = null;
	private localReader: DatabaseJobReader | null = null;
	private readRevision = 0;
	private sharedPlayoutRevision = 0;
	private guideLabelRevision = 0;
	private readonly channelPlayoutRevisions = new Map<string, number>();
	private interactiveStreak = 0;
	private readonly previews = new Map<string, SharedRead<PreviewResults[PreviewRequest['kind']]>>();
	private readonly reads = new Map<string, SharedRead<DatabaseReadResult>>();

	/** Refresh read caches while isolating channel publication from unrelated background progress. */
	invalidateReads(event?: LiveEventInput, outsidePlayoutContext = false): void {
		this.readRevision += 1;
		if (event?.type === 'timeline.changed' && (outsidePlayoutContext || event.data.status === 'pending')) {
			return;
		}
		if (event?.type === 'timeline.changed' || event?.type === 'channel.changed') {
			this.channelPlayoutRevisions.set(event.data.channelId, this.readRevision);
		}
		else if (event?.type === 'scheduling.changed' && event.data.entity === 'assignment' && event.data.id) {
			this.channelPlayoutRevisions.set(event.data.id, this.readRevision);
		}
		else if (event?.type === 'scheduling.changed' && event.data.change === 'updated'
			&& (event.data.entity === 'guide-template' || (event.data.entity === 'program' && event.data.affectsProgramming === false))) {
			this.guideLabelRevision = this.readRevision;
		}
		else if (!event || (event.type === 'library.changed' && event.data.change !== 'watcher-status' && event.data.change !== 'change-detected')
			|| (event.type === 'scan.changed' && event.data.affectsProgramming)
			|| (event.type === 'scheduling.changed' && (['program', 'credit-template', 'template', 'filler-preset', 'mid-roll-preset'].includes(event.data.entity)))
			|| (event.type === 'playback.changed' && event.data.reason === 'settings-changed')) {
			// Shared media facts and rendering preferences can affect existing committed playback.
			this.sharedPlayoutRevision = this.readRevision;
		}
	}

	/** Validate publication against this channel and shared playback inputs, excluding read-only progress. */
	playoutRevision(channelId: string, withGuideLabels = false): string {
		return `${this.sharedPlayoutRevision}:${this.channelPlayoutRevisions.get(channelId) ?? 0}:${withGuideLabels ? this.guideLabelRevision : 0}`;
	}

	/** File-backed databases can be read independently without transferring their catalogs. */
	get databaseBacked(): boolean {
		return Boolean(this.workerCount > 0 && this.previewContext && !this.previewContext.db.$client.memory);
	}

	/** Coalesce identical reads while preserving independent cancellation for every caller. */
	read(request: DatabaseReadRequest, signal?: AbortSignal, prewarm = false): Promise<DatabaseReadResult> {
		if (this.closing || !this.previewContext) {
			return Promise.reject(new Error('Scheduling reads are unavailable'));
		}
		const revision = `${this.previewContext.repository.schedulingCatalogRevision}:${this.readRevision}`;
		const key = JSON.stringify([revision, request]);
		let shared = this.reads.get(key);
		if (!shared || shared.controller.signal.aborted) {
			const controller = new AbortController();
			const promise = this.databaseBacked
				? this.enqueue<DatabaseReadResult>(
					{ kind: 'read', input: { request, revision } },
					controller.signal,
					prewarm ? { prewarm: true } : {},
				)
				: (this.localReader ??= new DatabaseJobReader(this.previewContext.db)).read(request, revision);
			shared = { promise, controller, consumers: 0 };
			const owned = shared;
			this.reads.set(key, shared);
			void promise.finally(() => {
				if (this.reads.get(key) === owned) {
					this.reads.delete(key);
				}
			}).catch(() => undefined);
		}
		return consumeRead(shared, signal);
	}

	/** Warm a guide only when it can start immediately and leave a worker available for live playback. */
	async warmGuide(request: GuideReadRequest): Promise<DatabaseReadResult | undefined> {
		const active = this.slots.filter(slot => slot.job).length;
		if (!this.canWarmGuide || this.closing || this.queue.length
			|| active >= Math.min(this.workerCount - 1, this.queueLimit)) {
			return undefined;
		}
		return this.read(request, undefined, true);
	}

	/** Background guide work needs a spare database-backed scheduling worker. */
	get canWarmGuide(): boolean {
		return this.databaseBacked && this.workerCount > 1;
	}

	/** Keep the complete background preparation pass off-thread and acknowledge ordered writes. */
	materialize(
		timeZone: string,
		write: MaterializationWriter,
		event: (event: LiveEventInput) => void,
		guideDays = XMLTV_EPG_DAYS,
		excluded: string[] = [],
		requestMarkers?: MarkerRequests,
		activity?: ScheduleActivity,
	): Promise<boolean> {
		const revision = `${this.previewContext!.repository.schedulingCatalogRevision}:${this.readRevision}`;
		const markerWait = new AbortController();
		let markerDeadline: number | undefined;
		const resolve = requestMarkers && (async (demand: MarkerDemand[], requestedWaitMs: number) => {
			const live = markerWait.signal.aborted || this.queue.some(job => job.live) || this.slots.some(slot => slot.job?.live);
			const now = performance.now();
			if (!live && this.workerCount > 1 && requestedWaitMs > 0) {
				markerDeadline ??= now + 1_000;
			}
			const waitMs = live ? 0 : Math.max(0, Math.min(requestedWaitMs, (markerDeadline ?? now) - now));
			return requestMarkers(demand, waitMs, markerWait.signal);
		});
		return this.enqueue<boolean>(
			{ kind: 'materialize', input: {
				timeZone, revision, guideDays, excluded, resolveMarkers: Boolean(resolve), observeActivity: Boolean(activity),
			} },
			undefined,
			{ write, event, ...(activity ? { activity } : {}), ...(resolve ? { requestMarkers: resolve, markerWait } : {}) },
		).finally(() => markerWait.abort());
	}

	/** Release optional materialization waits when a live tune needs timeline coverage. */
	releaseMarkerWaits(): void {
		for (const job of [...this.queue, ...this.slots.map(slot => slot.job)]) {
			job?.markerWait?.abort();
		}
	}

	constructor(
		private readonly workerCount: number,
		private readonly queueLimit: number,
		private readonly previewContext?: PreviewContext,
	) {
		const compiledWorker = new URL('./worker.js', import.meta.url);
		if (existsSync(fileURLToPath(compiledWorker))) {
			this.workerUrl = compiledWorker;
			this.workerExecArgv = process.execArgv;
		}
		else {
			this.workerUrl = new URL('./worker.ts', import.meta.url);
			this.workerExecArgv = ['--import', 'tsx'];
		}
	}

	/** Generate a timeline in a worker, falling back to the main thread when disabled. */
	async generate(input: GenerateTimelineInput): Promise<TimelineGeneration> {
		if (this.closing) {
			throw new Error('Scheduling workers are shutting down');
		}

		if (this.workerCount === 0) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			return generateTimelineDetailed(input);
		}

		return this.enqueue<TimelineGeneration>({ kind: 'generate', input });
	}

	/** Resolve a draft entirely in a worker, retaining local support for in-memory databases. */
	async preview<K extends PreviewRequest['kind']>(
		request: Extract<PreviewRequest, { kind: K }>,
		signal?: AbortSignal,
	): Promise<PreviewResults[K]> {
		if (this.closing) {
			throw new Error('Scheduling workers are shutting down');
		}
		const context = this.previewContext;
		if (!context) {
			throw new Error('Scheduling previews require a database context');
		}

		const input = { request, revision: context.repository.schedulingCatalogRevision };
		if (this.workerCount === 0 || context.db.$client.memory) {
			this.localPreview ??= new PreviewExecutor(context.db);
			await new Promise<void>((resolve) => setImmediate(resolve));
			return await this.localPreview.run(input) as PreviewResults[K];
		}
		const key = JSON.stringify(input);
		let shared = this.previews.get(key);
		if (!shared || shared.controller.signal.aborted) {
			const controller = new AbortController();
			const promise = this.enqueue<PreviewResults[K]>({ kind: 'preview', input }, controller.signal);
			shared = { promise, controller, consumers: 0 };
			const owned = shared;
			this.previews.set(key, shared);
			void promise.finally(() => {
				if (this.previews.get(key) === owned) {
					this.previews.delete(key);
				}
			}).catch(() => undefined);
		}
		return consumeRead(shared, signal) as Promise<PreviewResults[K]>;
	}

	/** Global authoritative revision for refreshing worker-owned read snapshots. */
	get preparationRevision(): string {
		return `${this.previewContext!.repository.schedulingCatalogRevision}:${this.readRevision}`;
	}

	/** Prepare compact asset requests off-thread; live tunes use priority and reserved admission. */
	async playoutRead(request: PlayoutReadRequest, live = false): Promise<PlayoutPreparation | PreparedPlayoutDocuments> {
		if (!this.databaseBacked) {
			return new PlayoutPreparationReader(this.previewContext!.repository).read({ ...request, live });
		}
		return this.enqueue({ kind: 'playout-read', input: { request, revision: this.preparationRevision } }, undefined, {}, live);
	}

	/** Promote queued work and shorten optional label preparation already running for a live tune. */
	promotePlayout(channelId: string): void {
		this.releaseMarkerWaits();
		for (const job of this.queue) {
			if ((job.task.kind === 'playout-read' && job.task.input.request.channelId === channelId)
				|| (job.task.kind === 'playout' && job.task.input[0].some(channel => channel.id === channelId))) {
				job.live = true;
				job.background = false;
			}
		}
		for (const { job } of this.slots) {
			if (job?.task.kind !== 'playout-read' || job.task.input.request.channelId !== channelId) {
				continue;
			}
			const { priority } = job.task.input.request;
			if (priority) {
				Atomics.store(priority, 0, 1);
			}
		}
		this.dispatch();
	}

	/** Build documents off-thread with live priority while the caller retains publication rights. */
	async playout(input: Parameters<typeof buildEtvPlayoutFiles>, live = false): Promise<Map<string, string>> {
		if (this.closing) {
			throw new Error('Scheduling workers are shutting down');
		}
		if (this.workerCount === 0) {
			return buildEtvPlayoutFiles(...input);
		}
		return this.enqueue({ kind: 'playout', input }, undefined, {}, live);
	}

	/** Admit either job kind through the same worker and queue capacity limits. */
	private enqueue<T>(
		task: JobInput,
		signal?: AbortSignal,
		callbacks: Pick<Job, 'write' | 'event' | 'activity' | 'prewarm' | 'requestMarkers' | 'markerWait'> = {},
		live = false,
	): Promise<T> {
		if (this.closing) {
			return Promise.reject(new Error('Scheduling workers are shutting down'));
		}
		// Add at most one live admission per worker; unrelated work cannot consume this reserve.
		const admissionLimit = this.queueLimit + (live ? Math.max(1, this.workerCount) : 0);
		if (this.queue.length + this.slots.filter((slot) => slot.job).length >= admissionLimit) {
			throw new SchedulingQueueFullError(admissionLimit);
		}

		if (live) {
			this.releaseMarkerWaits();
		}
		this.ensureWorkers();
		return new Promise<T>((resolve, reject) => {
			const job: Job = { id: this.nextId++, task, resolve: (value) => resolve(value as T), reject,
				background: Boolean(callbacks.prewarm) || task.kind === 'materialize' || (!live && (task.kind === 'playout' || task.kind === 'playout-read')),
				playback: task.kind === 'playout' || task.kind === 'playout-read', live, queuedAt: performance.now(), ...callbacks };
			const abort = (): void => {
				const index = this.queue.indexOf(job);
				if (index !== -1) {
					this.queue.splice(index, 1);
					job.cleanup?.();
					reject(new DOMException('Request cancelled', 'AbortError'));
				}
			};
			job.cleanup = () => signal?.removeEventListener('abort', abort);
			this.queue.push(job);
			job.activity?.({ phase: 'waiting' });
			signal?.addEventListener('abort', abort, { once: true });
			if (signal?.aborted) {
				abort();
			}
			this.dispatch();
		});
	}

	/** Reject queued work and terminate every scheduling worker. */
	async close(): Promise<void> {
		this.closing = true;
		const error = new Error('Scheduling workers shut down before completing the request');
		this.queue.splice(0).forEach((job) => {
			job.cleanup?.();
			job.reject(error);
		});
		for (const slot of this.slots) {
			slot.job?.finish?.();
			slot.job?.reject(error);
			slot.job = null;
		}
		await Promise.allSettled(this.slots.splice(0).map((slot) => slot.worker.terminate()));
	}

	/** Retire idle worker threads so essential operations can reclaim process capacity. */
	async retireIdleWorkers(): Promise<void> {
		const idle = this.slots.filter((slot) => !slot.job);
		for (const slot of idle) {
			const index = this.slots.indexOf(slot);
			if (index >= 0) {
				this.slots.splice(index, 1);
			}
		}
		await Promise.allSettled(idle.map((slot) => slot.worker.terminate()));
	}

	/** Create worker slots until the configured pool size is available. */
	private ensureWorkers(): void {
		while (this.slots.length < this.workerCount) {
			this.addWorker();
		}
	}

	/** Start a worker and attach lifecycle handlers before accepting jobs. */
	private addWorker(): void {
		const worker = new Worker(this.workerUrl, {
			execArgv: this.workerExecArgv,
			workerData: { databasePath: this.previewContext?.db.$client.name },
		});
		const slot: WorkerSlot = { worker, job: null, catalogKey: null };
		this.slots.push(slot);
		worker.on(
			'message',
			(message: {
				id: number;
				result?: unknown;
				error?: SchedulingWorkerErrorPayload;
				write?: MaterializationWrite;
				event?: LiveEventInput;
				activity?: ScheduleChannelActivity;
				writeId?: number;
				requestId?: number;
				demand?: MarkerDemand[];
				waitMs?: number;
				timings?: JobTimings;
			}) => {
				const job = slot.job;
				if (!job || job.id !== message.id) {
					return;
				}

				if (message.demand) {
					void (job.requestMarkers?.(message.demand, message.waitMs ?? 0) ?? Promise.resolve(false)).catch(() => false).then(changed => {
						if (slot.job === job) {
							worker.postMessage({ id: job.id, kind: 'marker-result', requestId: message.requestId, changed });
						}
					});
					return;
				}
				if (message.event) {
					job.event?.(message.event);
					return;
				}
				if (message.activity) {
					job.activity?.(message.activity);
					return;
				}
				if (message.write) {
					void Promise.resolve().then(async () => {
						const finish = this.previewContext?.responsiveness?.begin(`timeline.${message.write!.kind}`);
						try {
							await job.write!(message.write!);
						}
						finally {
							finish?.();
						}
					}).then(() => {
						worker.postMessage({ id: job.id, kind: 'write-result', writeId: message.writeId });
					}, (error: Error) => {
						worker.postMessage({ id: job.id, kind: 'write-result', writeId: message.writeId,
							error: { name: error instanceof StaleSemanticDecisionError ? 'StaleSemanticDecisionError' : error.name, message: error.message } });
					});
					return;
				}
				for (const [phase, duration] of Object.entries(message.timings ?? {})) {
					this.previewContext?.responsiveness?.record(`worker.${job.task.kind}.${phase}`, duration);
				}
				job.finish?.();
				slot.job = null;
				if (message.error) {
					job.reject(schedulingWorkerError(message.error));
				}
				else {
					job.resolve(message.result!);
				}
				this.dispatch();
			},
		);
		const failed = (error: Error): void => {
			slot.job?.finish?.();
			slot.job?.reject(error);
			slot.job = null;
			const index = this.slots.indexOf(slot);
			if (index >= 0) {
				this.slots.splice(index, 1);
			}
			if (!this.closing) {
				this.addWorker();
				this.dispatch();
			}
		};
		worker.once('error', failed);
		worker.once('exit', (code) => {
			if (code !== 0 && this.slots.includes(slot)) {
				failed(new Error(`Scheduling worker exited with code ${code}`));
			}
		});
	}

	/** Serve live tunes first and keep a worker free for them during speculative guide builds. */
	private dispatch(): void {
		for (const slot of this.slots) {
			if (slot.job) {
				continue;
			}

			const live = this.queue.findIndex(entry => entry.live);
			if (live === -1 && this.slots.some(entry => entry.job?.prewarm)
				&& this.slots.filter(entry => !entry.job).length === 1) {
				return;
			}

			const backgroundAllowed = this.workerCount === 1
				|| this.slots.filter(entry => entry.job?.background).length < this.workerCount - 1;
			const interactive = this.queue.findIndex(entry => !entry.background);
			const playback = backgroundAllowed ? this.queue.findIndex(entry => entry.playback) : -1;
			const background = backgroundAllowed ? this.queue.findIndex(entry => entry.background) : -1;
			const index = live !== -1 ? live : playback !== -1 ? playback
				: background !== -1 && (interactive === -1 || this.interactiveStreak >= 3) ? background : interactive;
			const job = index === -1 ? undefined : this.queue.splice(index, 1)[0];
			if (!job) {
				return;
			}

			job.cleanup?.();
			this.previewContext?.responsiveness?.record(`worker.${job.task.kind}.queue`, performance.now() - job.queuedAt);
			job.finish = this.previewContext?.responsiveness?.begin(`worker.${job.task.kind}`);
			this.interactiveStreak = job.background ? 0 : this.interactiveStreak + 1;
			slot.job = job;
			job.activity?.({ phase: 'checking' });
			if (job.task.kind === 'playout-read') {
				const request = job.task.input.request;
				job.task.input.request = {
					...request, live: job.live,
					...(request.kind === 'playout-preparation' && !job.live
						? { priority: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)) } : {}),
				};
			}
			if (job.task.kind === 'read' || job.task.kind === 'materialize' || job.task.kind === 'playout-read' || job.task.kind === 'playout') {
				slot.worker.postMessage({ id: job.id, kind: job.task.kind, input: job.task.input });
				continue;
			}
			if (job.task.kind === 'preview') {
				slot.worker.postMessage({ id: job.id, kind: 'preview', input: job.task.input });
				continue;
			}

			const input = job.task.input;
			const catalogKey = input.catalog.cacheKey ?? null;
			const reuseCatalog = Boolean(catalogKey && slot.catalogKey === catalogKey);
			slot.worker.postMessage({
				id: job.id,
				kind: 'generate',
				catalogKey,
				input: reuseCatalog ? { ...input, catalog: undefined } : input,
			});
			if (!reuseCatalog) {
				slot.catalogKey = catalogKey;
			}
		}
	}
}
