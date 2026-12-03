import { semanticMatchesRequestSchema, semanticMatchesResponseSchema, type SemanticMatchesRequest } from '@moirai/shared';
import { semanticMatches } from '../semantic/matches.js';
import { browseProgramContent } from './program-content.js';
import type { ProgramContentBrowseRequest } from '@moirai/shared';
import { mediaSourcePickerResultSchema } from '@moirai/shared/api-contracts';
import { referencedMidRollPresetIds } from './mid-roll-presets.js';
import { timePhase, recordJobPhase } from './job-timing.js';
import { Temporal } from '@js-temporal/polyfill';
import {
	catalogProgramItemFilterSchema, type QuickChannelQueryPreviewRequest, type TimelineDraftPreview,
	type SchedulingProgram, type ProgramConfig,
} from '@moirai/shared';
import { schedulingOverviewSchema, quickChannelQueryPreviewResultSchema, timelinePreviewSchema,
	schedulingProgramStatusSchema, programCatalogResultSchema, programInspectionSchema, type ProgramCatalogQuery } from '@moirai/shared/api-contracts';
import type { Repository } from '../repository/index.js';
import { currentTimestamp } from '../time.js';
import { schedulingRootProgramIds } from './catalog.js';
import { resolveProgramSchedule } from './direct-program-templates.js';
import { schedulingProgramStatuses } from './status.js';
import { indexedContentMatches, withoutContentExclusions } from './content-source.js';
import { orderedLibraryQueryMatches } from './content-query.js';
import { libraryTypeMediaKind } from './quick-setup-resources.js';
import { generateTimelineDetailed } from './engine.js';
import { markerEligible } from './marker-spans.js';
import { scheduleUsesMarkers } from './skipping-policy.js';
import { validateTemplate } from './validation.js';
import { guideTimelinePreview } from '../guide/preview.js';
import { semanticSource } from '../semantic/source.js';
import { similarityProgramStatus } from '../semantic/status.js';
import { refinementTexts } from '../semantic/refinement.js';
import { publicSchedulingProgram } from './ai-cursor.js';
import { readProgramCatalog, readProgramInspection } from './program-catalog-read.js';
import { readProgramMarkerScope, type ProgramMarkerScope } from './program-markers.js';

/** Read jobs keep catalog data on their executing thread and return only public results. */
export type SchedulingReadRequest
	= | { kind: 'overview'; includeProgramStatuses?: false }
		| { kind: 'program-catalog'; query: ProgramCatalogQuery }
		| { kind: 'program-inspection'; id: string }
		| { kind: 'program-markers'; id: string; action: ProgramMarkerScope['action'] }
		| { kind: 'semantic-matches'; input: SemanticMatchesRequest }
		| { kind: 'query'; input: QuickChannelQueryPreviewRequest }
		| { kind: 'program-content'; input: ProgramContentBrowseRequest }
		| { kind: 'persisted'; id: string; input: { startDate?: string | undefined; days: number }; timeZone: string }
		| { kind: 'template'; input: TimelineDraftPreview; timeZone: string }
		| { kind: 'similarity'; config: Extract<ProgramConfig, { type: 'similarity' | 'theme' }>; retry?: boolean };

/** Validated JSON with optional compact semantic preparation commands for the owning writer. */
export interface SchedulingReadResult {
	body: string;
	preferences?: string[];
	retryItemIds?: string[];
}

/** Synthetic resource identities are never written or reserved by preview jobs. */
const QUICK_QUERY_PREVIEW_PROGRAM_ID = '00000000-0000-4000-8000-000000000001';
/** Stable consumer identity for template drafts without a channel. */
const DRAFT_PREVIEW_CHANNEL_ID = '00000000-0000-4000-8000-000000000001';
/** Retain safe route-authored client errors across worker transport. */
const app = { httpErrors: { notFound: (message: string) => Object.assign(new Error(message), { statusCode: 404, expose: true }), badRequest: (message: string) => Object.assign(new Error(message), { statusCode: 400, expose: true }) } };

/** Load, compute, validate, and serialize a scheduling read without transferring its catalog. */
export async function schedulingRead(repository: Repository, request: SchedulingReadRequest, readComplete = (): void => {}): Promise<SchedulingReadResult> {
	const started = performance.now();
	const completeRead = (): void => {
		recordJobPhase('read', performance.now() - started);
		readComplete();
	};
	if (request.kind === 'overview') {
		const value = await overview(repository, completeRead, request.includeProgramStatuses !== false);

		return { body: serialize(value, schedulingOverviewSchema) };
	}
	if (request.kind === 'program-catalog') {
		const value = await readProgramCatalog(repository, request.query, completeRead);
		return { body: serialize(value, programCatalogResultSchema) };
	}
	if (request.kind === 'program-inspection') {
		const value = await readProgramInspection(repository, request.id, completeRead);
		if (!value) {
			throw app.httpErrors.notFound('Program not found');
		}
		return { body: serialize(value, programInspectionSchema) };
	}
	if (request.kind === 'program-markers') {
		const scope = await readProgramMarkerScope(repository, request.id, request.action, completeRead);
		if (!scope) {
			throw app.httpErrors.notFound('Program not found');
		}
		return { body: JSON.stringify(scope) };
	}
	if (request.kind === 'query') {
		const value = await queryPreview(repository, request.input, completeRead);

		return { body: serialize(value, quickChannelQueryPreviewResultSchema) };
	}
	if (request.kind === 'program-content') {
		const value = await browseProgramContent(repository, request.input);
		completeRead();

		return { body: serialize(value, mediaSourcePickerResultSchema) };
	}
	if (request.kind === 'semantic-matches') {
		const input = semanticMatchesRequestSchema.parse(request.input);
		const programs = await repository.listPrograms();
		const draft: SchedulingProgram = { id: '00000000-0000-4000-8000-000000000002', name: 'Match review',
			config: input.config, createdAt: currentTimestamp(), updatedAt: currentTimestamp() };
		// Resolve both original and new removals without expanding the media scope.
		const catalogDraft = { ...draft, config: { ...input.config,
			excludedItemIds: [...new Set([...input.config.excludedItemIds ?? [], ...input.additionalExcludedItemIds ?? []])] } };
		const catalog = await repository.getSchedulingCatalog([...programs, catalogDraft], [draft.id]);
		completeRead();
		const value = timePhase('compute', () => semanticMatches(input, catalogDraft, programs, catalog));

		return { body: serialize(value, semanticMatchesResponseSchema), preferences: refinementTexts(input.config)
			.filter(text => catalog.semantic?.preferences?.[text]?.status === 'pending') };
	}
	if (request.kind === 'similarity') {
		const programs = await repository.listPrograms();
		const draft: SchedulingProgram = { id: '00000000-0000-4000-8000-000000000002', name: 'Sample matches',
			config: request.config, createdAt: currentTimestamp(), updatedAt: currentTimestamp() };
		const catalog = await repository.getSchedulingCatalog([...programs, draft], [draft.id]);
		completeRead();
		const source = semanticSource(request.config, programs, catalog);
		if (!source.valid) {
			throw app.httpErrors.badRequest(source.missing);
		}
		const value = timePhase('compute', () => similarityProgramStatus(draft, programs, catalog));

		return { body: serialize(value, schedulingProgramStatusSchema), preferences: refinementTexts(request.config)
			.filter(text => request.retry || catalog.semantic?.preferences?.[text]?.status === 'pending'),
		...(request.retry ? { retryItemIds: [...source.sourceIds, ...source.items.map(media => media.id)] } : {}) };
	}
	const value = request.kind === 'persisted' ? await persisted(repository, request, completeRead) : await templateDraft(repository, request, completeRead);

	return { body: serialize(value, timelinePreviewSchema) };
}

/** Validate and encode large payloads before returning bytes to the HTTP thread. */
function serialize(value: unknown, schema: { parse: (value: unknown) => unknown }): string {
	return timePhase('serialize', () => {
		schema.parse(value);
		return JSON.stringify(value);
	});
}

/** Load saved scheduling configuration and evaluate program health only on request. */
async function overview(repository: Repository, readComplete: () => void, includeProgramStatuses: boolean) {
	const programsPromise = repository.listPrograms();
	const [programs, templates, channelSchedules, catalog] = await Promise.all([
		programsPromise,
		repository.listScheduleTemplates(),
		repository.listChannelSchedules(),
		includeProgramStatuses ? programsPromise.then(programs => repository.getSchedulingCatalog(programs)) : null,
	]);
	readComplete();
	return {
		programs: programs.map(publicSchedulingProgram),
		templates,
		channelSchedules,
		programStatuses: catalog ? timePhase('compute', () => schedulingProgramStatuses(programs, catalog)) : [],
	};
}

/** Filter and order one catalog before selecting the requested result page. */
async function queryPreview(repository: Repository, input: QuickChannelQueryPreviewRequest, readComplete: () => void) {
	const library = await repository.getLibrary(input.libraryId);
	if (!library) {
		throw app.httpErrors.notFound('Library not found');
	}
	if (library.typeKey !== input.scenario) {
		throw app.httpErrors.badRequest('The library is not compatible with this scenario');
	}

	const timestamp = currentTimestamp();
	const query = catalogProgramItemFilterSchema.parse(input);
	const programConfig = {
		type: 'content',
		source: {
			type: 'library-query',
			...query,
			libraryId: input.libraryId,
			kinds: [libraryTypeMediaKind(input.scenario)],
			sort: input.sort,
			itemLimit: input.itemLimit,
			...(input.exclusions ? { exclusions: input.exclusions } : {}),
		},
		strategy: { type: 'sequential' },
	} satisfies Extract<SchedulingProgram['config'], { type: 'content' }>;
	const program: SchedulingProgram = {
		id: QUICK_QUERY_PREVIEW_PROGRAM_ID,
		name: 'Quick Setup query preview',
		config: programConfig,
		createdAt: timestamp,
		updatedAt: timestamp,
	};
	const catalog = await repository.getSchedulingCatalog([program]);
	readComplete();
	const source = programConfig.source;
	const eligible = withoutContentExclusions(indexedContentMatches(source, catalog), source, catalog);
	const matches = orderedLibraryQueryMatches(eligible, source);
	const offset = input.cursor === null ? 0 : Number.parseInt(input.cursor, 10);
	if (!Number.isSafeInteger(offset) || offset > matches.length) {
		throw app.httpErrors.badRequest('The query cursor is invalid');
	}

	const end = Math.min(matches.length, offset + input.limit);
	return {
		indexedItemCount: matches.length,
		items: matches.slice(offset, end).map((media) => ({
			id: media.id,
			libraryId: media.libraryId,
			title: media.title,
			year: media.year,
			artworkUrl: media.artworkUrl,
			availability: media.availability,
		})),
		nextCursor: end < matches.length ? String(end) : null,
	};
}

/** Resolve an existing channel without advancing its persistent cursor. */
async function persisted(repository: Repository, request: Extract<SchedulingReadRequest, { kind: 'persisted' }>, readComplete: () => void) {
	const id = request.id;
	const channel = await repository.getChannel(id);
	if (!channel) {
		throw app.httpErrors.notFound('Channel not found');
	}

	const query = request.input;
	const schedule = await repository.getChannelSchedule(id);
	if (!schedule) {
		throw app.httpErrors.notFound('Channel schedule not found');
	}

	const programsPromise = repository.listPrograms();
	const [templates, programs, state] = await Promise.all([
		repository.listScheduleTemplates(),
		programsPromise,
		repository.getSelectionState(id),
	]);
	const baseCatalog = await repository.getSchedulingCatalog(
		programs,
		schedulingRootProgramIds(templates, [schedule]),
		referencedMidRollPresetIds(templates, [schedule]),
	);
	const catalog = await repository.withSchedulingCursorAliases(baseCatalog, state);
	const resolved = resolveProgramSchedule(id, schedule, templates, programs);
	const template = resolved.template;
	if (!template) {
		throw app.httpErrors.notFound('Schedule template not found');
	}

	const markers = scheduleUsesMarkers(resolved.schedule, resolved.templates, programs, channel.introCreditSkipping)
		? repository.introCreditMarkers.snapshot(catalog.media.filter(markerEligible).map(item => item.id)) : undefined;
	readComplete();
	const generated = timePhase('compute', () => generateTimelineDetailed({
		channelId: id,
		timeZone: request.timeZone,
		startDate: query.startDate ?? Temporal.Now.plainDateISO(request.timeZone).toString(),
		days: query.days,
		schedule: { ...schedule, ...resolved.schedule },
		template,
		templates: resolved.templates,
		programs,
		catalog,
		state,
		markers,
		channelIntroCreditSkipping: channel.introCreditSkipping,
	}));
	return guideTimelinePreview(generated, resolved.templates, programs);
}

/** Apply the authored template to the same schedule context used by the editor. */
async function templateDraft(repository: Repository, request: Extract<SchedulingReadRequest, { kind: 'template' }>, readComplete: () => void) {
	const input = request.input;
	const channel = input.channelId ? await repository.getChannel(input.channelId) : null;
	if (input.channelId && !channel) {
		throw app.httpErrors.notFound('Channel not found');
	}

	const channelId = input.channelId ?? DRAFT_PREVIEW_CHANNEL_ID;
	const programsPromise = repository.listPrograms();
	const [programs, templates] = await Promise.all([
		programsPromise,
		repository.listScheduleTemplates(),
	]);
	const [state, currentSchedule] = input.channelId
		? await Promise.all([
			repository.getSelectionState(input.channelId),
			repository.getChannelSchedule(input.channelId),
		])
		: [[], null];
	validateTemplate(input.template, programs);
	const timestamp = currentTimestamp();
	const draftTemplate = { ...input.template, createdAt: timestamp, updatedAt: timestamp };
	const draftIsAssigned = Boolean(
		currentSchedule
		&& (currentSchedule.defaultTemplateId === input.template.id
			|| currentSchedule.layers.some((layer) => layer.templateId === input.template.id)),
	);
	const previewSchedule
		= draftIsAssigned && currentSchedule
			? currentSchedule
			: {
				channelId,
				avoidCrossChannelDuplicates: currentSchedule?.avoidCrossChannelDuplicates,
				introCreditSkipping: currentSchedule?.introCreditSkipping,
				fillerTransitions: currentSchedule?.fillerTransitions,
				fallbackFillerTransitions: currentSchedule?.fallbackFillerTransitions,
				defaultTemplateId: input.template.id,
				defaultProgramId: null,
				layers: [],
				defaultFiller: currentSchedule?.defaultFiller ?? null,
				defaultMidRoll: currentSchedule?.defaultMidRoll ?? null,
				defaultPreRoll: currentSchedule?.defaultPreRoll ?? null,
				defaultPostRoll: currentSchedule?.defaultPostRoll ?? null,
				defaultTailFiller: currentSchedule?.defaultTailFiller ?? null,
				createdAt: currentSchedule?.createdAt ?? timestamp,
				updatedAt: timestamp,
			};
	const previewTemplates = templates.some((template) => template.id === input.template.id)
		? templates.map((template) =>
			template.id === input.template.id
				? { ...draftTemplate, createdAt: template.createdAt }
				: template)
		: [...templates, draftTemplate];
	const resolved = resolveProgramSchedule(channelId, previewSchedule, previewTemplates, programs);
	const baseTemplate = resolved.template;
	if (!baseTemplate) {
		throw app.httpErrors.notFound('Base schedule template not found');
	}

	const baseCatalog = await repository.getSchedulingCatalog(
		programs,
		schedulingRootProgramIds(previewTemplates, [previewSchedule]),
		referencedMidRollPresetIds(previewTemplates, [previewSchedule]),
	);
	const catalog = await repository.withSchedulingCursorAliases(baseCatalog, state);
	const markers = scheduleUsesMarkers(resolved.schedule, resolved.templates, programs, channel?.introCreditSkipping)
		? repository.introCreditMarkers.snapshot(catalog.media.filter(markerEligible).map(item => item.id)) : undefined;
	readComplete();
	const generated = timePhase('compute', () => generateTimelineDetailed({
		channelId,
		timeZone: request.timeZone,
		startDate: input.startDate ?? Temporal.Now.plainDateISO(request.timeZone).toString(),
		days: input.days,
		schedule: { ...previewSchedule, ...resolved.schedule },
		template: baseTemplate,
		templates: resolved.templates,
		programs,
		catalog,
		state,
		markers,
		channelIntroCreditSkipping: channel?.introCreditSkipping,
	}));
	return guideTimelinePreview(generated, resolved.templates, programs);
}
