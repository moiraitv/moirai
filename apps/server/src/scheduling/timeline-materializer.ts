import { referencedMidRollPresetIds } from './mid-roll-presets.js';
import { applyMaterializationWrite, type MaterializationWrite, type MaterializationWriter } from './materialization-writes.js';
import { MATERIALIZATION_RECOVERY_MS, MATERIALIZATION_RETRY_MS, MaterializationDeadlines } from './materialization-deadlines.js';
import { InputFingerprintContext, inputFingerprint, referencedPrograms } from './input-fingerprint.js';
import { StaleSemanticDecisionError } from '../repository/semantic.js';
import { Temporal } from '@js-temporal/polyfill';
import {
	XMLTV_EPG_DAYS,
	compareInstants,
	type ChannelSchedule,
	type IntroCreditSkipping,
	type LiveEvent,
	type LiveEventInput,
	type ScheduleTemplate,
	type SchedulingCatalog,
	type SchedulingProgram,
	type SelectionStateRecord,
	type ViewingPreferenceScores,
} from '@moirai/shared';
import type { LiveEventPublisher } from '../operations/live-events.js';
import { internalErrorMessage } from '../error-message.js';
import type { Repository } from '../repository/index.js';
import type {
	ExternalSourceCutover,
	MaterializedSegmentRecord,
	OccupiedMediaInterval,
	TimelineMaterializationRecord,
} from '../repository/contracts.js';
import { generateTimelineDetailed, type GenerateTimelineInput } from './engine.js';
import { markerEligible, type MarkerRequests, type ScheduleMarkers } from './marker-spans.js';
import { scheduleUsesMarkers } from './skipping-policy.js';
import type { RetainedSlotPlayback, TimelineContinuation } from './continuation.js';
import { mergeTimelineIssues } from './timeline-issues.js';
import type { SchedulingWorkerPool } from './worker-pool.js';
import type { ScheduleActivity } from './activity.js';
import { indexSchedulingCatalog, schedulingRootProgramIds } from './catalog.js';
import { mergeGuideOccurrences, recoverGuideOccurrences } from '../guide/occurrences.js';
import { templatePlaybackInput } from './template-playback.js';
import { directProgramTemplates, resolveProgramSchedule } from './direct-program-templates.js';
import { currentTimestamp, yieldToEventLoop } from '../time.js';

/** Detect a committed window or generated tail that has already run out. */
function timelineExpired(record: TimelineMaterializationRecord, now: string | Temporal.Instant): boolean {
	return Temporal.Instant.compare(record.windowEnd, now) <= 0 || Temporal.Instant.compare(record.continuationAt, now) <= 0;
}

/** Defer pending work only while its existing timeline can still serve the channel. */
function timelineDeferred(record: TimelineMaterializationRecord, now: string | Temporal.Instant): boolean {
	return record.health !== 'failed' && record.applyAfter !== null
		&& Temporal.Instant.compare(now, record.applyAfter) < 0
		&& !timelineExpired(record, now)
		&& !record.issues.some(issue => issue.code === 'source-unavailable' || issue.code === 'media-duration-missing');
}

/** Reuse a recent successful pass for repeated ordinary callers on the same local day. */
const RECENT_MATERIALIZATION_MS = 60_000;
/**
 * Extra local day kept beyond the advertised XMLTV window. Yesterday's lookahead day becomes
 * today's final advertised day, so midnight does not uncover the far edge before the next pass.
 */
const MATERIALIZED_LOOKAHEAD_DAYS = 1;

/** Restore the selection state recorded immediately after a committed segment. */
function stateAfter(
	initial: SelectionStateRecord[],
	segments: MaterializedSegmentRecord[],
	cutoff: string,
): SelectionStateRecord[] {
	const state = new Map(initial.map((record) => [record.consumerKey, structuredClone(record)]));
	for (const record of segments) {
		if (Date.parse(record.segment.start) >= Date.parse(cutoff)) {
			break;
		}

		for (const changed of record.stateDelta) {
			state.set(changed.consumerKey, structuredClone(changed));
		}
	}
	return [...state.values()].sort((left, right) =>
		left.consumerKey.localeCompare(right.consumerKey));
}

/** Keep only persistent cursor records when advancing the durable window. */
function persistentState(records: SelectionStateRecord[]): SelectionStateRecord[] {
	return records.filter((record) => !/:\d{4}-\d{2}-\d{2}(?::|$)/u.test(record.consumerKey));
}

/** Retain active occurrence cursors when next-day programming began before the window's midnight. */
function windowBaseState(records: SelectionStateRecord[], startDate: string): SelectionStateRecord[] {
	return records.filter((record) => {
		const occurrenceDate = /:(\d{4}-\d{2}-\d{2})(?::|$)/u.exec(record.consumerKey)?.[1];
		return !occurrenceDate || occurrenceDate >= startDate;
	});
}

/** Freeze catalog availability for media already committed to the durable timeline. */
function committedCatalog(catalog: SchedulingCatalog): SchedulingCatalog {
	return indexSchedulingCatalog({
		...catalog,
		// A worker may already hold the live preview catalog for this revision and scope.
		...(catalog.cacheKey ? { cacheKey: `committed:${catalog.cacheKey}` } : {}),
		media: catalog.media.map((media) => ({
			...media,
			availability: catalog.libraryEnabled?.[media.libraryId] === false
				? media.availability
				: 'available',
		})),
		libraryAvailability: Object.fromEntries(
			Object.keys(catalog.libraryAvailability).map((libraryId) => [
				libraryId,
				catalog.libraryEnabled?.[libraryId] === false ? 'unavailable' : 'available',
			]),
		),
	});
}

/** Keep the active airing or a closing already in progress before replacing future coverage. */
function finishActiveProgramming(existing: MaterializedSegmentRecord[], at: string): string {
	const active = existing.find(({ segment }) =>
		(compareInstants(segment.start, at) < 0
			|| (segment.airing && compareInstants(segment.start, at) === 0 && compareInstants(segment.airing.start, at) < 0))
		&& compareInstants(segment.finish, at) > 0
		&& segment.role !== 'dead-air');
	// A cut exactly between closing clips is still within the committed outro.
	const checkpoint = active ? active.continuation
		: existing.findLast(({ segment }) => compareInstants(segment.finish, at) === 0)?.continuation;
	const committedEnd = existing.at(-1)?.segment.finish;
	if (checkpoint?.phase === 'outro' && committedEnd && compareInstants(checkpoint.intervalEnd, committedEnd) <= 0) {
		return checkpoint.intervalEnd;
	}
	return active?.segment.airing?.finish ?? active?.segment.finish ?? at;
}

/** Find the committed external item whose saved source can no longer serve its old format. */
function supersededExternalAiring(existing: MaterializedSegmentRecord[], programs: SchedulingProgram[], at: string): MaterializedSegmentRecord | undefined {
	const active = existing.find(({ segment }) => segment.externalSourceType
		&& compareInstants(segment.start, at) <= 0 && compareInstants(segment.finish, at) > 0);
	const config = active && programs.find(program => program.id === active.segment.programId)?.config;
	return config?.type === 'external-media' && config.sourceType !== active?.segment.externalSourceType ? active : undefined;
}

/** Keep exact continuation for the same plan, or recover only committed playback for a rebuild. */
function replacementContinuation(
	existing: MaterializedSegmentRecord[],
	at: string,
	samePlan: boolean,
): TimelineContinuation | RetainedSlotPlayback | null {
	const retained = existing.findLast(({ segment }) => compareInstants(segment.finish, at) <= 0
		|| (segment.role === 'dead-air' && compareInstants(segment.start, at) <= 0));
	let checkpoint = retained?.continuation;
	if (!checkpoint && retained?.segment.role === 'dead-air' && compareInstants(retained.segment.finish, at) > 0) {
		// A gap ending at the handoff has no checkpoint of its own. Recover its prior playback.
		const previous = existing.findLast(({ segment }) => compareInstants(segment.finish, at) <= 0)?.continuation;
		if (previous?.templateId === retained.segment.templateId && previous.slotId === retained.segment.slotId
			&& previous.scheduleLayerId === retained.segment.scheduleLayerId) {
			checkpoint = previous;
		}
	}
	if (!checkpoint || compareInstants(checkpoint.intervalEnd, at) <= 0) {
		return null;
	}
	if (samePlan && compareInstants(checkpoint.at, at) === 0) {
		return checkpoint;
	}
	if (!checkpoint.hadPrimary && checkpoint.phase !== 'intro') {
		return null;
	}

	const { date, templateId, slotId, scheduleLayerId, intervalStart, intervalEnd, hadPrimary } = checkpoint;
	return { at, date, templateId, slotId, scheduleLayerId, intervalStart, intervalEnd, hadPrimary };
}

/**
 * Retry catalog-caused dead air as soon as indexed facts change. Only an entirely empty remaining
 * timeline qualifies, and pending authored edits keep their normal application boundary.
 */
function canRecoverEmptyTimeline(
	current: TimelineMaterializationRecord,
	fingerprint: string,
	existing: MaterializedSegmentRecord[],
	now: string,
	schedule: ChannelSchedule,
	templates: ScheduleTemplate[],
	programs: SchedulingProgram[],
): boolean {
	if (current.inputFingerprint === fingerprint
		|| !current.issues.some((issue) =>
			issue.code === 'source-unavailable' || issue.code === 'media-duration-missing')) {
		return false;
	}

	const remaining = existing.filter((record) => compareInstants(record.segment.finish, now) > 0);
	if (remaining.length === 0 || remaining.some((record) => record.segment.role !== 'dead-air')) {
		return false;
	}

	const virtualTemplates = directProgramTemplates(schedule.channelId, schedule, programs);
	const templateIds = new Set([
		schedule.defaultTemplateId,
		...schedule.layers.map((layer) => layer.templateId),
		...virtualTemplates.map((template) => template.id),
	].filter((id): id is string => id !== null));
	const authored = [
		schedule,
		...[...templates, ...virtualTemplates].filter((template) => templateIds.has(template.id)).map(templatePlaybackInput),
		...referencedPrograms(
			templateIds,
			[...templates, ...virtualTemplates],
			programs,
			[
				...(schedule.defaultFiller ? [schedule.defaultFiller.programId] : []),
				...[schedule.defaultPreRoll, schedule.defaultPostRoll, schedule.defaultTailFiller].flatMap(config => config ? [config.programId] : []),
				...(schedule.defaultMidRoll ? [schedule.defaultMidRoll.programId] : []),
				...(schedule.defaultProgramId ? [schedule.defaultProgramId] : []),
				...schedule.layers.flatMap((layer) => layer.programId ? [layer.programId] : []),
			],
		),
	];
	return authored.every((resource) => compareInstants(resource.updatedAt, current.committedAt) <= 0);
}

/** Convert an instant to the configured scheduling calendar date. */
function localDate(value: string, timeZone: string): Temporal.PlainDate {
	return Temporal.Instant.from(value).toZonedDateTimeISO(timeZone).toPlainDate();
}

/** Convert a scheduling date to its first instant in the configured time zone. */
function startOfDate(date: Temporal.PlainDate, timeZone: string): string {
	return date.toZonedDateTime(timeZone).toInstant().toString();
}

/** Preserve the established materializer export for issue merging. */
export { mergeTimelineIssues } from './timeline-issues.js';

/** Share scheduling inputs and limit activity notifications to the pass that started them. */
interface MaterializationPass {
	fingerprints: InputFingerprintContext;
	markers: () => ScheduleMarkers;
	activity: ScheduleActivity | undefined;
}

/**
 * Own the durable rolling schedule and act as the only production cursor-state writer. The
 * materializer reacts to scheduling and catalog changes, generates authoritative future windows,
 * and commits segments, selection state, and health as one persistence workflow.
 */
export class TimelineMaterializer {
	private timer: NodeJS.Timeout | null = null;
	private active: Promise<void> | null = null;
	private activeExclusions: ReadonlySet<string> = new Set();
	private running = false;
	private dirty = true;
	private lastCheckedAt = 0;
	private lastCheckedLocalDate: string | null = null;
	private revision = 0;
	private closed = false;
	private readonly channelWaiters = new Map<string, Set<() => void>>();
	private readonly tailAppends = new Map<string, number>();
	private readonly deadlines = new MaterializationDeadlines();
	private checkpointDeadline = Infinity;
	private recoveryAt = Infinity;
	private retryPassAt = Infinity;
	private passFailed = false;
	private checkedInputRevision: string | undefined;
	private checkedCatalogRevision: number | undefined;
	private hasSchedules = false;

	constructor(
		private readonly repository: Repository,
		private readonly events: LiveEventPublisher,
		private readonly timeZone: string,
		private readonly workers?: SchedulingWorkerPool,
		private readonly write: MaterializationWriter = async command => applyMaterializationWrite(repository, command),
		private readonly guideDays = XMLTV_EPG_DAYS,
		private readonly requestMarkers?: MarkerRequests,
		private readonly activity?: ScheduleActivity,
	) {}

	/** Report invalidation observed during an active pass so its owner can retry. */
	get needsRefresh(): boolean {
		return this.dirty;
	}

	/** Take the first changed instant of a proven append when distributing its ready event. */
	takeTailAppend(channelId: string): number | undefined {
		const from = this.tailAppends.get(channelId);
		this.tailAppends.delete(channelId);
		return from;
	}

	/** Keep playout coverage repairs ahead of optional marker work until the channel is acknowledged. */
	async waitForChannel(channelId: string): Promise<boolean> {
		const waiters = this.channelWaiters.get(channelId) ?? new Set();
		this.channelWaiters.set(channelId, waiters);
		let wake!: () => void;
		const committed = new Promise<true>(resolve => {
			wake = () => resolve(true);
			waiters.add(wake);
		});
		try {
			this.workers?.releaseMarkerWaits();
			return await Promise.race([committed, this.repairCoverage([channelId])]);
		}
		finally {
			waiters.delete(wake);
			if (!waiters.size) {
				this.channelWaiters.delete(channelId);
			}
		}
	}

	/** Admit optional work without delaying a pass that playout is waiting for. */
	private readonly resolveMarkers: MarkerRequests = (demand, waitMs, signal) =>
		this.requestMarkers?.(demand, this.channelWaiters.size ? 0 : waitMs, signal) ?? Promise.resolve(false);

	/** Repair newly missing coverage while honoring retry deadlines for unsuccessful passes. */
	async repairCoverage(channelIds: readonly string[]): Promise<boolean> {
		if (this.closed) {
			return false;
		}

		const now = Date.now();
		const excluded = this.deadlines.excluded(now);
		if (this.active) {
			const included = channelIds.some(id => !this.activeExclusions.has(id));
			const followup = channelIds.some(id => this.activeExclusions.has(id) && !excluded.has(id));
			if (!included && !followup) {
				return false;
			}
			await this.active;
			if (followup || this.dirty) {
				return await this.repairCoverage(channelIds) || included;
			}
			return included;
		}

		if ((this.passFailed && this.retryPassAt > now) || channelIds.every(id => excluded.has(id))) {
			return false;
		}
		await this.runNow(true, excluded);
		return true;
	}

	/** Publish status after the write acknowledgement and then release that channel's readers. */
	private publishMaterialization(event: LiveEventInput): void {
		this.events.publish(event);
		if (event.type === 'timeline.changed' && (event.data.status === 'ready' || event.data.status === 'failed')) {
			for (const wake of this.channelWaiters.get(event.data.channelId) ?? []) {
				wake();
			}
			this.tailAppends.delete(event.data.channelId);
		}
	}

	/** Record only acknowledged appends for the upcoming ready notification. */
	private async writeMaterialization(command: MaterializationWrite): Promise<void> {
		await this.write(command);
		if (command.kind === 'commit' && command.appendOnly) {
			this.tailAppends.set(command.input.channelId, Date.parse(command.input.replaceFrom));
		}
	}

	/** Return whether the rolling materializer is accepting background work. */
	health(): { status: 'ready' | 'degraded'; detail?: string } {
		return this.running
			? { status: 'ready' }
			: { status: 'degraded', detail: 'Timeline materializer is not running' };
	}

	/** Check persisted coverage at startup before arming deadline and recovery wakeups. */
	start(): void {
		if (this.running) {
			return;
		}

		this.closed = false;
		this.running = true;
		this.recoveryAt = Date.now() + MATERIALIZATION_RECOVERY_MS;
		void this.runNow(true).catch(() => undefined);
	}

	/** Stop scheduled work and wait for the active materialization to settle. */
	async close(): Promise<void> {
		this.closed = true;
		this.running = false;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		await this.active?.catch(() => undefined);
	}

	/** Mark timelines dirty when scheduling or playable catalog inputs change. */
	handleEvent(event: LiveEvent): void {
		const relevantScan = event.type === 'scan.changed' && event.data.affectsProgramming;
		const relevantReconciliation
			= event.type === 'library.changed' && event.data.affectsProgramming;
		const relevantEmbeddings = event.type === 'embeddings.changed' && event.data.status !== 'model-missing';
		if (event.type === 'scheduling.changed'
			&& (event.data.entity === 'guide-template' || (event.data.entity === 'program' && event.data.affectsProgramming === false))) {
			return;
		}

		const relevantSettings = event.type === 'playback.changed' && event.data.reason === 'settings-changed';
		if (event.type === 'scheduling.changed' || relevantEmbeddings || relevantScan || relevantReconciliation || relevantSettings) {
			this.dirty = true;
			this.revision += 1;
			void this.runNow().catch(() => undefined);
		}
	}

	/** Materialize rolling timelines now, sharing one active pass across callers. */
	async runNow(force = false, excluded: ReadonlySet<string> = new Set()): Promise<void> {
		if (this.closed) {
			return;
		}
		if (this.active) {
			const needsUnrestrictedPass = force && this.activeExclusions.size > 0;
			if (force) {
				this.dirty = true;
				this.revision += 1;
			}
			await this.active;
			if (!this.closed && (this.dirty || needsUnrestrictedPass)) {
				return this.runNow(needsUnrestrictedPass && !this.active);
			}

			return;
		}

		const today = Temporal.Now.plainDateISO(this.timeZone).toString();
		if (
			!force
			&& !this.dirty
			&& Date.now() - this.lastCheckedAt < RECENT_MATERIALIZATION_MS
			&& this.lastCheckedLocalDate === today
		) {
			return;
		}

		await this.runPass(today, excluded);
	}

	/** Serialize a full state reset with active generation, then rebuild from the saved templates. */
	async regenerate(channelId: string): Promise<void> {
		while (this.active) {
			await this.active;
		}

		this.dirty = true;
		this.revision += 1;
		await this.runPass(Temporal.Now.plainDateISO(this.timeZone).toString(), new Set(), async () => {
			await this.repository.resetChannelScheduleState(channelId);
			this.events.publish({ type: 'timeline.changed', data: { channelId, status: 'pending' } });
		});
	}

	/** Apply pending schedule configuration after the current committed item. */
	async applyNow(channelId: string): Promise<void> {
		if (this.active) {
			await this.active;
		}
		const now = Temporal.Now.instant()
			.round({ smallestUnit: 'second', roundingMode: 'ceil' })
			.toString();
		await this.write({ kind: 'pending', channelIds: [channelId], applyAfter: now, pendingSince: now });
		this.dirty = true;
		this.revision += 1;
		this.events.publish({ type: 'timeline.changed', data: { channelId, status: 'pending' } });
		await this.runNow(true);
	}

	/** Run one ordered pass and record its durable deadline inventory before releasing it. */
	private async runPass(today: string, excluded: ReadonlySet<string>, before?: () => Promise<void>): Promise<void> {
		let ended = false;
		const activity: ScheduleActivity | undefined = this.activity ? update => {
			if (!ended) {
				this.activity?.(update);
			}
		} : undefined;
		this.activeExclusions = excluded;
		this.active = Promise.resolve().then(async () => {
			await before?.();
			const revision = this.revision;
			const attemptedAt = Date.now();
			const inputRevision = this.running ? this.repository.materializationInputRevision() : undefined;
			await this.materializeAll(excluded, activity);
			this.dirty = revision !== this.revision;
			this.lastCheckedAt = Date.now();
			this.lastCheckedLocalDate = today;
			if (this.running) {
				this.updateDeadlines(attemptedAt, excluded);
				this.checkedInputRevision = inputRevision;
				this.checkedCatalogRevision = this.repository.schedulingCatalogRevision;
			}
			this.retryPassAt = this.dirty ? this.lastCheckedAt + MATERIALIZATION_RETRY_MS : Infinity;
			this.passFailed = false;
		});
		try {
			await this.active;
		}
		catch (error) {
			this.retryPassAt = Date.now() + MATERIALIZATION_RETRY_MS;
			this.passFailed = true;
			activity?.({ phase: 'failed' });
			throw error;
		}
		finally {
			ended = true;
			this.activity?.({ phase: 'ended' });
			this.active = null;
			this.activeExclusions = new Set();
			this.schedule();
		}
	}

	/** Read only the lightweight checkpoint fields needed to maintain the next wakeup. */
	private updateDeadlines(attemptedAt?: number, excluded?: ReadonlySet<string>): void {
		const checkpoints = this.repository.materializationDeadlines();
		this.hasSchedules = checkpoints.length > 0;
		const advertisedEnd = Date.parse(startOfDate(Temporal.Now.plainDateISO(this.timeZone).add({ days: this.guideDays }), this.timeZone));
		this.checkpointDeadline = this.deadlines.update(checkpoints, advertisedEnd, Date.now(), attemptedAt, excluded);
	}

	/** Wake at the first calendar, checkpoint, retry, or recovery deadline. */
	private schedule(): void {
		if (!this.running) {
			return;
		}
		clearTimeout(this.timer ?? undefined);
		const due = Math.min(this.recoveryAt, this.workDeadline());
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.wake()
				.catch(() => undefined)
				.finally(() => this.schedule());
		}, Math.max(1, due - Date.now()));
		this.timer.unref();
	}

	/** Back off a failed pass while retaining earlier checkpoints after a successful pass. */
	private workDeadline(): number {
		return this.passFailed ? this.retryPassAt : Math.min(this.midnightDeadline(), this.checkpointDeadline, this.retryPassAt);
	}

	/** Calculate midnight from the last checked local date, including DST-length days. */
	private midnightDeadline(): number {
		if (!this.hasSchedules || !this.lastCheckedLocalDate) {
			return Infinity;
		}
		return Date.parse(startOfDate(Temporal.PlainDate.from(this.lastCheckedLocalDate).add({ days: 1 }), this.timeZone));
	}

	/** Compare persisted inputs on recovery and dispatch materialization only when work is due. */
	private async wake(): Promise<void> {
		if (!this.running) {
			return;
		}
		if (this.active) {
			await this.active.catch(() => undefined);
			return;
		}
		const now = Date.now();
		let changedInputs = false;
		if (this.recoveryAt <= now) {
			this.recoveryAt = now + MATERIALIZATION_RECOVERY_MS;
			try {
				this.updateDeadlines();
				changedInputs = this.checkedInputRevision !== this.repository.materializationInputRevision()
					|| this.checkedCatalogRevision !== this.repository.schedulingCatalogRevision;
				if (changedInputs) {
					this.repository.invalidateSchedulingCatalog();
				}
			}
			catch (error) {
				this.retryPassAt = now + MATERIALIZATION_RETRY_MS;
				this.passFailed = true;
				throw error;
			}
		}
		if (changedInputs || this.workDeadline() <= now) {
			await this.runNow(true, changedInputs ? undefined : this.deadlines.excluded(now));
		}
	}

	/** Refresh each configured channel using one shared catalog snapshot. */
	private async materializeAll(excluded: ReadonlySet<string>, activity?: ScheduleActivity): Promise<void> {
		if (this.workers?.databaseBacked) {
			const retry = await this.workers.materialize(
				this.timeZone,
				command => this.writeMaterialization(command),
				event => this.publishMaterialization(event),
				this.guideDays,
				[...excluded],
				this.requestMarkers && this.resolveMarkers,
				activity,
			);
			if (retry) {
				this.revision += 1;
				this.dirty = true;
			}
			return;
		}

		activity?.({ phase: 'checking' });
		// Read cutover revisions before authored inputs so an in-flight change invalidates this pass.
		const cutovers = new Map(this.repository.listExternalSourceCutovers?.().map(request => [request.channelId, request]));
		const records = this.repository.listMaterializationCheckpoints
			? new Map((await this.repository.listMaterializationCheckpoints()).map(record => [record.channelId, record]))
			: null;
		const programsPromise = this.repository.listPrograms();
		const [schedules, templates, programs, playbackSettings, channelSkipping] = await Promise.all([
			this.repository.listChannelSchedules(),
			this.repository.listScheduleTemplates(),
			programsPromise,
			this.repository.getPlaybackSettings(),
			this.repository.listChannelIntroCreditSkipping(),
		]);
		if (schedules.length === 0) {
			return;
		}
		const now = Temporal.Now.instant().round({ smallestUnit: 'second', roundingMode: 'ceil' }).toString();
		const eligibleSchedules = schedules.filter(schedule => {
			const record = records?.get(schedule.channelId);
			return !excluded.has(schedule.channelId) && (cutovers.has(schedule.channelId) || !record || !timelineDeferred(record, now));
		});
		if (eligibleSchedules.length === 0) {
			return;
		}
		const preferenceAsOf = currentTimestamp();
		const viewingPreferences = playbackSettings.viewingPreferencesEnabled
			? this.repository.viewingPreferenceScores(preferenceAsOf)
			: { itemScores: {}, showScores: {} };
		const catalog = await this.repository.getSchedulingCatalog(
			programs,
			schedulingRootProgramIds(templates, eligibleSchedules),
			referencedMidRollPresetIds(templates, eligibleSchedules),
		);
		let cachedMarkers: ScheduleMarkers | undefined;
		const pass: MaterializationPass = {
			fingerprints: new InputFingerprintContext(),
			markers: () => cachedMarkers ??= this.repository.introCreditMarkers.snapshot(catalog.media.filter(markerEligible).map(item => item.id)),
			activity,
		};
		const occupancyStart = currentTimestamp();
		const today = Temporal.Instant.from(occupancyStart).toZonedDateTimeISO(this.timeZone).toPlainDate();
		// One extra local day past the stored window covers DST-length days and far-edge overruns.
		const occupancyEnd = startOfDate(
			today.add({ days: this.guideDays + MATERIALIZED_LOOKAHEAD_DAYS + 1 }),
			this.timeZone,
		);
		const occupiedMedia = await this.repository.listOccupiedMediaIntervals(
			occupancyStart,
			occupancyEnd,
		);
		const orderedSchedules = [...schedules].sort((left, right) =>
			left.channelId.localeCompare(right.channelId));
		const priorityDate = today;
		const priorityDay = Temporal.PlainDate.from('1970-01-01')
			.until(priorityDate, { largestUnit: 'days' }).days;
		const rotation = orderedSchedules.length === 0
			? 0
			: priorityDay % orderedSchedules.length;
		orderedSchedules.push(...orderedSchedules.splice(0, rotation));

		// Preserve channel rotation while limiting generation to the catalog's scope.
		const eligible = new Set(eligibleSchedules);
		const generationOrder = orderedSchedules.filter(schedule => eligible.has(schedule));
		let index = 0;
		let ready: (() => Promise<void>) | null = null;
		while (index < generationOrder.length || ready) {
			const schedule = generationOrder[index++];
			const upcoming = schedule
				? this.materializeChannel(
					schedule,
					templates,
					programs,
					catalog,
					viewingPreferences,
					playbackSettings.fillerShortfallWarningThresholdPercent,
					occupiedMedia,
					records,
					pass,
					cutovers.get(schedule.channelId),
					channelSkipping.get(schedule.channelId),
				)
				: null;
			// Observe preparation failures while a previous commit awaits its writer acknowledgement.
			void upcoming?.catch(() => undefined);
			if (ready) {
				await ready();
			}
			if (!upcoming) {
				break;
			}

			try {
				ready = await upcoming;
			}
			catch (error) {
				ready = null;
				const message = internalErrorMessage(error);
				await this.write({ kind: 'failed', channelId: schedule!.channelId, message, failedAt: currentTimestamp() });
				activity?.({ phase: 'failed', channelId: schedule!.channelId });
				this.publishMaterialization({
					type: 'timeline.changed',
					data: { channelId: schedule!.channelId, status: 'failed' },
				});
			}
			await yieldToEventLoop();
		}
	}

	/** Generate one channel's missing window and return a commit that must run in occupancy order. */
	private async materializeChannel(
		schedule: ChannelSchedule,
		templates: ScheduleTemplate[],
		programs: SchedulingProgram[],
		sourceCatalog: SchedulingCatalog,
		viewingPreferences: ViewingPreferenceScores,
		fillerShortfallWarningThresholdPercent: number,
		occupiedMedia: OccupiedMediaInterval[],
		records: Map<string, TimelineMaterializationRecord> | null,
		pass: MaterializationPass,
		cutover?: ExternalSourceCutover,
		channelIntroCreditSkipping?: IntroCreditSkipping,
	): Promise<(() => Promise<void>) | null> {
		// Deferred channels need neither catalog hashing nor state-bearing segment reads.
		let current = records ? records.get(schedule.channelId) ?? null : await this.repository.getTimelineMaterialization(schedule.channelId);
		const now = Temporal.Now.instant().round({ smallestUnit: 'second', roundingMode: 'ceil' });
		if (current && !cutover && timelineDeferred(current, now)) {
			return null;
		}
		const recoveringExpiredTimeline = current && timelineExpired(current, now);

		// Resolve the base template and desired rolling guide window.
		const resolved = resolveProgramSchedule(schedule.channelId, schedule, templates, programs);
		const template = resolved.template;
		if (!template) {
			return null;
		}

		const today = now.toZonedDateTimeISO(this.timeZone).toPlainDate();
		const desiredStart = startOfDate(today, this.timeZone);
		const desiredEndDate = today.add({ days: this.guideDays + MATERIALIZED_LOOKAHEAD_DAYS });
		const desiredEnd = startOfDate(desiredEndDate, this.timeZone);
		const currentFingerprint = inputFingerprint(schedule, templates, programs, sourceCatalog, pass.fingerprints, channelIntroCreditSkipping);

		// Load the current commit and its state-bearing segments once.
		if (current && !cutover && current.health !== 'failed' && !current.pendingSince && !current.applyAfter
			&& current.inputFingerprint === currentFingerprint && Temporal.Instant.compare(current.windowEnd, desiredEnd) >= 0
			&& Temporal.Instant.compare(current.continuationAt, current.windowEnd) >= 0) {
			return null;
		}
		const retryingFailure = current?.health === 'failed';
		const existing = current
			? await this.repository.listMaterializedTimelineSegments(
				current.windowStart,
				current.continuationAt,
				schedule.channelId,
			)
			: [];
		const recoveringEmptyTimeline = current && canRecoverEmptyTimeline(
			current,
			currentFingerprint,
			existing,
			now.toString(),
			schedule,
			templates,
			programs,
		);
		const retryImmediately = retryingFailure || recoveringEmptyTimeline || recoveringExpiredTimeline;

		// Stage changed configuration at the next local-day boundary.
		if (
			current
			&& !cutover
			&& !retryImmediately
			&& current.inputFingerprint !== currentFingerprint
			&& !current.pendingSince
		) {
			const applyAfter = startOfDate(today.add({ days: 1 }), this.timeZone);
			const pendingSince = now.toString();
			await this.write({ kind: 'pending', channelIds: [schedule.channelId], applyAfter, pendingSince });
			current = { ...current, health: 'pending', pendingSince, applyAfter };
			this.events.publish({
				type: 'timeline.changed',
				data: { channelId: schedule.channelId, status: 'pending' },
			});
		}

		if (
			!cutover && !retryImmediately
			&& current?.applyAfter
			&& Temporal.Instant.compare(now, current.applyAfter) < 0
		) {
			return null;
		}

		// Choose the replacement boundary and reconstruct selection state at that instant.
		let replaceFrom = desiredStart;
		let initialState: SelectionStateRecord[];
		let baseState: SelectionStateRecord[] = [];
		let interruptedExternal: MaterializedSegmentRecord | undefined;
		if (current) {
			baseState = windowBaseState(stateAfter(current.baseState, existing, desiredStart), today.toString());
			if (cutover) {
				const at = compareInstants(cutover.requestedAt, desiredStart) > 0
					? Temporal.Instant.from(cutover.requestedAt).toString() : desiredStart;
				interruptedExternal = supersededExternalAiring(existing, programs, at);
				replaceFrom = interruptedExternal ? at : finishActiveProgramming(existing, at);
				initialState = stateAfter(current.baseState, existing, replaceFrom);
			}
			else if (recoveringExpiredTimeline) {
				// Resume the retained tail or rebuild from midnight after a longer outage.
				if (compareInstants(current.continuationAt, desiredStart) > 0) {
					replaceFrom = current.continuationAt;
				}
				initialState = stateAfter(current.baseState, existing, replaceFrom);
			}
			else if (current.applyAfter && !recoveringEmptyTimeline) {
				replaceFrom = finishActiveProgramming(existing, current.applyAfter);
				initialState = stateAfter(current.baseState, existing, replaceFrom);
			}
			else if (retryImmediately) {
				replaceFrom
					= Temporal.Instant.compare(now, Temporal.Instant.from(desiredStart)) > 0
						? now.toString()
						: desiredStart;
				replaceFrom = finishActiveProgramming(existing, replaceFrom);
				initialState = stateAfter(current.baseState, existing, replaceFrom);
			}
			else if (Temporal.Instant.compare(current.windowEnd, desiredEnd) < 0
				|| Temporal.Instant.compare(current.continuationAt, current.windowEnd) < 0) {
				// Also repair older commits that advertised time beyond their generated tail.
				replaceFrom = current.continuationAt;
				initialState = stateAfter(current.baseState, existing, replaceFrom);
			}
			else {
				return null;
			}
		}
		else {
			initialState = await this.repository.getSelectionState(schedule.channelId);
			baseState = persistentState(initialState);
		}

		if (compareInstants(replaceFrom, desiredEnd) >= 0) {
			return null;
		}

		// Generate only the missing or replaceable part of the rolling window.
		pass.activity?.({ phase: 'generating', channelId: schedule.channelId });
		const generationDate = localDate(replaceFrom, this.timeZone);
		const days = Math.max(1, generationDate.until(desiredEndDate, { largestUnit: 'days' }).days);
		const catalog = committedCatalog(await this.repository.withSchedulingCursorAliases(sourceCatalog, initialState));
		const initialContinuation = replacementContinuation(existing, replaceFrom, current?.inputFingerprint === currentFingerprint);
		const markers = scheduleUsesMarkers(resolved.schedule, resolved.templates, programs, channelIntroCreditSkipping)
			? pass.markers() : undefined;
		const input: GenerateTimelineInput = {
			channelId: schedule.channelId, timeZone: this.timeZone, startDate: generationDate.toString(), days,
			schedule: { ...schedule, ...resolved.schedule }, template, templates: resolved.templates, programs, catalog,
			state: initialState, viewingPreferences, fillerShortfallWarningThresholdPercent,
			occupiedMedia: occupiedMedia.filter(entry => entry.channelId !== schedule.channelId)
				.map(({ mediaItemId, start, finish }) => ({ mediaItemId, start, finish })),
			initialCursor: replaceFrom, initialContinuation, channelIntroCreditSkipping,
			markers, collectMarkerDemand: Boolean(markers && this.requestMarkers),
		};
		const generate = async () => this.workers ? this.workers.generate(input) : generateTimelineDetailed(input);
		let generated = await generate();
		if (markers && generated.markerDemand?.length && this.requestMarkers
			&& await this.resolveMarkers(generated.markerDemand, 1_000)) {
			// Only requested items can affect this retry. Keep the refreshed values for later channels.
			const ids = [...new Set(generated.markerDemand.map(item => item.id))];
			const refreshed = this.repository.introCreditMarkers.snapshot(ids);
			for (const id of ids) {
				if (refreshed[id]) {
					markers[id] = refreshed[id];
				}
				else {
					delete markers[id];
				}
			}
			generated = await generate();
			if (generated.markerDemand?.length) {
				await this.resolveMarkers(generated.markerDemand, 0);
			}
		}

		// Snapshot media labels and state deltas so committed output survives catalog changes.
		const transitions = new Map(
			generated.stateTransitions.map((transition) => [transition.segmentId, transition]),
		);
		const media = new Map(catalog.media.map((item) => [item.id, item]));
		const segments: MaterializedSegmentRecord[] = generated.segments
			.filter((segment) => compareInstants(segment.airing?.start ?? segment.start, desiredEnd) < 0)
			.map((segment) => ({
				segment,
				mediaSnapshot: segment.mediaItemId
					? (() => {
						const item = media.get(segment.mediaItemId);
						if (!item) {
							return null;
						}

						const parentId = item.groupId ? catalog.groupParents[item.groupId] : null;
						return {
							...item,
							seriesTitle: item.kind === 'episode' && item.groupId
								? (catalog.groupTitles[parentId ?? item.groupId] ?? null)
								: null,
						};
					})()
					: null,
				stateDelta: transitions.get(segment.id)?.stateDelta ?? [],
				continuation: transitions.get(segment.id)?.continuation ?? null,
			}));

		// Replacing an active gap must preserve the elapsed portion of the advertised guide.
		const interruptedGap = existing.find(({ segment }) =>
			segment.role === 'dead-air'
			&& Temporal.Instant.compare(segment.start, replaceFrom) < 0
			&& Temporal.Instant.compare(segment.finish, replaceFrom) > 0);
		if (interruptedGap) {
			segments.unshift({
				...interruptedGap,
				segment: { ...interruptedGap.segment, finish: replaceFrom },
				stateDelta: [],
				continuation: null,
			});
		}
		if (interruptedExternal && compareInstants(interruptedExternal.segment.start, replaceFrom) < 0) {
			const original = interruptedExternal.segment;
			segments.unshift({
				...interruptedExternal,
				segment: { ...original, finish: replaceFrom, truncated: true,
					sourceFinishSeconds: original.sourceFinishSeconds === null ? null
						: original.sourceStartSeconds + (Date.parse(replaceFrom) - Date.parse(original.start)) / 1_000 },
				continuation: null,
			});
		}

		// Atomically commit the replacement range and notify guide and playout consumers.
		const committedAt = currentTimestamp();
		// The final advertised item can consume slots beyond midnight. Keep those warnings for the roll.
		const issueWindowEnd = Temporal.Instant.compare(generated.continuationAt, desiredEnd) > 0
			? generated.continuationAt : desiredEnd;
		const issues = mergeTimelineIssues(
			current?.issues ?? [],
			generated.issues,
			desiredStart,
			replaceFrom,
			issueWindowEnd,
		);
		for (let index = occupiedMedia.length - 1; index >= 0; index -= 1) {
			const entry = occupiedMedia[index]!;
			if (entry.channelId === schedule.channelId && compareInstants(entry.finish, replaceFrom) > 0) {
				occupiedMedia.splice(index, 1);
			}
		}
		occupiedMedia.push(...segments
			.filter((record) => Boolean(record.segment.mediaItemId))
			.map((record) => ({
				channelId: schedule.channelId,
				mediaItemId: record.segment.mediaItemId!,
				start: record.segment.start,
				finish: record.segment.finish,
			})));
		const guideOccurrences = mergeGuideOccurrences(
			current?.guideOccurrences?.length ? current.guideOccurrences
				: current && current.inputFingerprint === currentFingerprint ? recoverGuideOccurrences(
					{ ...schedule, ...resolved.schedule },
					resolved.templates,
					existing,
					localDate(current.windowStart, this.timeZone).toString(),
					this.guideDays + MATERIALIZED_LOOKAHEAD_DAYS,
					this.timeZone,
				) : [],
			generated.guideOccurrences,
			desiredStart,
			desiredEnd,
			replaceFrom,
			existing.map(({ segment }) => segment),
		);
		return async () => {
			try {
				const appendOnly = current && !cutover && !interruptedGap && !interruptedExternal
					&& !current.pendingSince && current.health === 'ready' && current.inputFingerprint === currentFingerprint
					&& compareInstants(replaceFrom, current.continuationAt) >= 0;
				await this.writeMaterialization({ kind: 'commit', ...(appendOnly && { appendOnly: true }), input: {
					expectedCommittedAt: current?.committedAt ?? null,
					expectedRevision: current?.revision ?? 0,
					expectedExternalSourceCutover: cutover?.revision ?? null,
					channelId: schedule.channelId,
					windowStart: desiredStart,
					windowEnd: desiredEnd,
					replaceFrom,
					continuationAt: generated.continuationAt,
					inputFingerprint: currentFingerprint,
					baseState,
					finalState: persistentState(generated.proposedState),
					guideOccurrences,
					segments,
					issues,
					committedAt,
				} });
				pass.activity?.({ phase: 'complete', channelId: schedule.channelId });
				this.publishMaterialization({
					type: 'timeline.changed',
					data: { channelId: schedule.channelId, status: 'ready',
						...(current && cutover ? { sourceTypeCutover: true as const } : {}) },
				});
			}
			catch (error) {
				if (error instanceof StaleSemanticDecisionError) {
					pass.activity?.({ phase: 'cancelled', channelId: schedule.channelId });
					this.dirty = true;
					this.revision += 1;
					return;
				}
				const message = internalErrorMessage(error);
				await this.write({ kind: 'failed', channelId: schedule.channelId, message, failedAt: currentTimestamp() });
				pass.activity?.({ phase: 'failed', channelId: schedule.channelId });
				this.publishMaterialization({
					type: 'timeline.changed',
					data: { channelId: schedule.channelId, status: 'failed' },
				});
			}
		};
	}
}
