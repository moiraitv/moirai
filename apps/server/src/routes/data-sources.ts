import { z } from 'zod';
import {
	weatherSourceDetailSchema, weatherSourceSaveSchema, weatherSourceSummarySchema, weatherSourceTestResultSchema, weatherSourceTestSchema,
} from '@moirai/shared';
import type { FastifyInstance } from 'fastify';
import type { WeatherRegistry } from '../weather/registry.js';
import { apiOperation, emptyResponseSchema, idParamsSchema, responseContent } from './contracts.js';
import { parseId } from './params.js';

/** Register the named weather source collection, editing operations, and bounded draft test. */
export function registerDataSourceRoutes(app: FastifyInstance, registry: WeatherRegistry): void {
	const collection = '/api/v1/data-sources/weather';
	const item = collection + '/:id';
	const tags = ['Data Sources'];
	const detail = responseContent('Weather source configuration and credential status', 'application/json', weatherSourceDetailSchema);
	app.get(collection, { schema: apiOperation({
		operationId: 'listWeatherSources', tags, summary: 'List named weather sources and their availability',
		response: { 200: responseContent('Weather sources', 'application/json', z.array(weatherSourceSummarySchema)) }, errors: [401, 500],
	}) }, async (_request, reply) => reply.header('Cache-Control', 'no-store').send(registry.list()));
	app.get(item, { schema: apiOperation({
		operationId: 'getWeatherSource', tags, summary: 'Read one weather source', params: idParamsSchema,
		response: { 200: detail }, errors: [400, 401, 404, 500],
	}) }, async (request, reply) => reply.header('Cache-Control', 'no-store').send(registry.detail(parseId(request))));
	app.post(collection, { schema: apiOperation({
		operationId: 'createWeatherSource', tags, summary: 'Create a named weather source', body: weatherSourceSaveSchema,
		response: { 201: detail }, errors: [400, 401, 409, 422, 500, 503],
	}) }, async (request, reply) => reply.status(201).header('Cache-Control', 'no-store').send(await registry.save(weatherSourceSaveSchema.parse(request.body))));
	app.put(item, { schema: apiOperation({
		operationId: 'updateWeatherSource', tags, summary: 'Update a named weather source', params: idParamsSchema, body: weatherSourceSaveSchema,
		response: { 200: detail }, errors: [400, 401, 404, 409, 422, 500, 503],
	}) }, async (request, reply) => reply.header('Cache-Control', 'no-store').send(await registry.save(weatherSourceSaveSchema.parse(request.body), parseId(request))));
	app.delete(item, { schema: apiOperation({
		operationId: 'deleteWeatherSource', tags, summary: 'Delete a weather source with no saved Graphics references', params: idParamsSchema,
		response: { 204: emptyResponseSchema }, errors: [400, 401, 404, 409, 500, 503],
	}) }, async (request, reply) => {
		await registry.delete(parseId(request));
		return reply.status(204).send();
	});
	app.post(collection + '/test', { schema: apiOperation({
		operationId: 'testWeatherSource', tags, summary: 'Fetch normalized weather from a draft at a chosen location', body: weatherSourceTestSchema,
		response: { 200: responseContent('Validated weather products', 'application/json', weatherSourceTestResultSchema) },
		errors: [400, 401, 404, 422, 500, 503],
	}) }, async (request, reply) => {
		const controller = new AbortController();
		reply.raw.once('close', () => controller.abort());
		const result = await registry.test(weatherSourceTestSchema.parse(request.body), controller.signal);
		return reply.header('Cache-Control', 'no-store').send(result);
	});
}
