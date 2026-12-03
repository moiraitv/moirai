import {
	introCreditMarkerRefreshAcceptedSchema, introCreditMarkerSettingsSchema, introCreditMarkerSettingsUpdateSchema,
	mediaIntroCreditMarkersSchema, programMarkerRefreshSchema, programMarkerClearSchema, programMarkerProgressSchema,
} from '@moirai/shared';
import type { FastifyInstance } from 'fastify';
import type { ProgramMarkerScope } from '../scheduling/program-markers.js';
import type { HttpRouteDependencies } from './index.js';
import { apiOperation, emptyResponseSchema, idParamsSchema, responseContent } from './contracts.js';
import { parseId } from './params.js';
import { workerRequestSignal } from './worker-response.js';

/** Register administrator-only provider preferences and marker cache maintenance. */
export function registerIntroCreditMarkerRoutes(
	app: FastifyInstance,
	{ introCreditMarkers: service, schedulingWorkers }: Pick<HttpRouteDependencies, 'introCreditMarkers' | 'schedulingWorkers'>,
): void {
	const url = '/api/v1/data-sources/intro-credit-markers';
	const detail = responseContent('Marker source configuration and credential presence', 'application/json', introCreditMarkerSettingsSchema);
	app.get(url, { schema: apiOperation({
		operationId: 'getIntroCreditMarkerSettings', tags: ['Data Sources'], summary: 'Read intro and credit marker settings',
		response: { 200: detail }, errors: [401, 500],
	}) }, async (_request, reply) => reply.header('Cache-Control', 'no-store').send(service.settings()));
	app.put(url, { schema: apiOperation({
		operationId: 'saveIntroCreditMarkerSettings', tags: ['Data Sources'], summary: 'Save intro and credit marker settings',
		body: introCreditMarkerSettingsUpdateSchema, response: { 200: detail }, errors: [400, 401, 500, 503],
	}) }, async (request, reply) => reply.header('Cache-Control', 'no-store')
		.send(await service.save(introCreditMarkerSettingsUpdateSchema.parse(request.body))));
	app.get('/api/v1/media/:id/intro-credit-markers', { schema: apiOperation({
		operationId: 'getMediaIntroCreditMarkers', tags: ['Catalog'], summary: 'Read cached intro and credit markers and refresh status',
		params: idParamsSchema, response: { 200: responseContent('Marker ranges, sources, and recent refresh', 'application/json', mediaIntroCreditMarkersSchema) },
		errors: [400, 401, 404, 500],
	}) }, async (request, reply) => {
		const markers = service.inspect(parseId(request));
		if (!markers) {
			throw app.httpErrors.notFound('Media item not found');
		}
		return reply.header('Cache-Control', 'no-store').send(markers);
	});
	app.post('/api/v1/media/:id/intro-credit-markers/refresh', { schema: apiOperation({
		operationId: 'refreshMediaIntroCreditMarkers', tags: ['Catalog'], summary: 'Queue a fresh lookup for intro and credit markers',
		params: idParamsSchema, response: { 202: responseContent('Accepted or active refresh identifier', 'application/json', introCreditMarkerRefreshAcceptedSchema) },
		errors: [400, 401, 403, 404, 409, 500, 503],
	}) }, async (request, reply) => {
		const result = service.queueRefresh(parseId(request));
		if (result === 'missing') {
			throw app.httpErrors.notFound('Media item not found');
		}
		if (result === 'ineligible') {
			throw app.httpErrors.conflict('This item is unavailable for marker refresh');
		}
		if (result === 'busy') {
			throw app.httpErrors.serviceUnavailable('Marker refresh is busy. Try again shortly.');
		}
		return reply.header('Cache-Control', 'no-store').status(202).send(result);
	});
	app.delete('/api/v1/media/:id/intro-credit-markers', { schema: apiOperation({
		operationId: 'clearMediaIntroCreditMarkers', tags: ['Catalog'], summary: 'Clear cached intro and credit markers for a media item',
		params: idParamsSchema, response: { 204: emptyResponseSchema }, errors: [400, 401, 404, 500, 503],
	}) }, async (request, reply) => {
		if (!await service.clear(parseId(request))) {
			throw app.httpErrors.notFound('Media item not found');
		}
		return reply.status(204).send();
	});
	app.get('/api/v1/programs/:id/intro-credit-markers', { schema: apiOperation({
		operationId: 'getProgramIntroCreditMarkerCounts', tags: ['Programs'], summary: 'Count current, missing, and in-progress marker results in a saved Program',
		params: idParamsSchema, response: { 200: responseContent('Populated, missing, and working eligible item counts', 'application/json', programMarkerProgressSchema) },
		errors: [400, 401, 404, 500, 503],
	}) }, async (request, reply) => {
		const result = await schedulingWorkers.read({ kind: 'program-markers', id: parseId(request), action: 'status' }, workerRequestSignal(reply));
		const { counts, eligibleIds } = JSON.parse(result.body.toString()) as Extract<ProgramMarkerScope, { action: 'status' }>;
		return reply.header('Cache-Control', 'no-store').send({ ...counts, workingItems: service.workingItems(eligibleIds) });
	});
	app.post('/api/v1/programs/:id/intro-credit-markers/refresh', { schema: apiOperation({
		operationId: 'refreshProgramIntroCreditMarkers', tags: ['Programs'], summary: 'Queue lookups for missing intro and credit markers in a saved Program',
		params: idParamsSchema, response: { 202: responseContent('Marker queue admission counts', 'application/json', programMarkerRefreshSchema) },
		errors: [400, 401, 403, 404, 500, 503],
	}) }, async (request, reply) => {
		const result = await schedulingWorkers.read({ kind: 'program-markers', id: parseId(request), action: 'refresh' }, workerRequestSignal(reply));
		const { counts, eligibleIds, demand } = JSON.parse(result.body.toString()) as Extract<ProgramMarkerScope, { action: 'refresh' }>;
		const queued = service.queueMissing(demand);
		if (queued === 'busy') {
			throw app.httpErrors.serviceUnavailable('The missing markers do not fit in the current queue. Try again when marker work has finished or select a smaller Program.');
		}
		return reply.header('Cache-Control', 'no-store').status(202).send({ ...counts, ...queued, workingItems: service.workingItems(eligibleIds) });
	});
	app.delete('/api/v1/programs/:id/intro-credit-markers', { schema: apiOperation({
		operationId: 'clearProgramIntroCreditMarkers', tags: ['Programs'], summary: 'Clear shared intro and credit markers for a saved Program',
		params: idParamsSchema, response: { 200: responseContent('Affected media item count', 'application/json', programMarkerClearSchema) },
		errors: [400, 401, 403, 404, 500, 503],
	}) }, async (request, reply) => {
		const result = await schedulingWorkers.read({ kind: 'program-markers', id: parseId(request), action: 'clear' }, workerRequestSignal(reply));
		const { ids, eligibleItems } = JSON.parse(result.body.toString()) as Extract<ProgramMarkerScope, { action: 'clear' }>;
		const clearedItems = await service.clearItems(ids);
		return reply.header('Cache-Control', 'no-store').send({ clearedItems, populatedItems: 0, missingItems: eligibleItems });
	});
}
