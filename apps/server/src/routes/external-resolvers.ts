import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
	externalResolverCreateSchema, externalResolverSchema, externalResolverSummarySchema,
	externalResolverTestResultSchema, externalResolverTestSchema,
} from '@moirai/shared';
import { ExternalResolverExecutionError } from '../media/external-resolver-runtime.js';
import type { ExternalMediaService } from '../media/external-media-service.js';
import { externalMediaUrl } from '../media/external-media-url.js';
import type { ExternalResolverRepository } from '../repository/external-resolvers.js';
import { apiOperation, emptyResponseSchema, idParamsSchema, responseContent } from './contracts.js';
import { parseId } from './params.js';

/** Register authenticated administration and draft testing for reusable HLS resolvers. */
export function registerExternalResolverRoutes(app: FastifyInstance, repository: ExternalResolverRepository, service: ExternalMediaService): void {
	const collection = '/api/v1/external-resolvers';
	const item = `${collection}/:id`;
	const tags = ['External resolvers'];
	const record = () => responseContent('External resolver settings', 'application/json', externalResolverSchema);
	app.get(collection, { schema: apiOperation({
		operationId: 'listExternalResolvers', tags, summary: 'List external resolver names and availability',
		response: { 200: responseContent('External resolvers', 'application/json', z.array(externalResolverSummarySchema)) }, errors: [500, 503],
	}) }, async () => repository.list());
	app.get(item, { schema: apiOperation({
		operationId: 'getExternalResolver', tags, summary: 'Read one external resolver', params: idParamsSchema,
		response: { 200: record() }, errors: [400, 404, 500, 503],
	}) }, async (request, reply) => {
		const resolver = repository.get(parseId(request));
		if (!resolver) {
			throw app.httpErrors.notFound('External resolver not found');
		}
		return reply.header('Cache-Control', 'private, no-store').send(resolver);
	});
	app.post(collection, { schema: apiOperation({
		operationId: 'createExternalResolver', tags, summary: 'Create a reusable JavaScript resolver',
		body: externalResolverCreateSchema, response: { 201: record() }, errors: [400, 409, 500, 503],
	}) }, async (request, reply) => reply.status(201).send(await repository.save(externalResolverCreateSchema.parse(request.body))));
	app.put(item, { schema: apiOperation({
		operationId: 'updateExternalResolver', tags, summary: 'Edit or disable an external resolver', params: idParamsSchema,
		body: externalResolverCreateSchema, response: { 200: record() }, errors: [400, 404, 409, 500, 503],
	}) }, async (request) => {
		const resolver = await repository.save(externalResolverCreateSchema.parse(request.body), parseId(request));
		service.reconcileResolver(resolver.id);
		return resolver;
	});
	app.delete(item, { schema: apiOperation({
		operationId: 'deleteExternalResolver', tags, summary: 'Delete an unused external resolver',
		params: idParamsSchema, response: { 204: emptyResponseSchema }, errors: [400, 404, 409, 500, 503],
	}) }, async (request, reply) => {
		const id = parseId(request);
		await repository.delete(id);
		service.reconcileResolver(id);
		return reply.status(204).send();
	});
	app.post(`${collection}/test`, { schema: apiOperation({
		operationId: 'testExternalResolver', tags, summary: 'Resolve and check a live HLS playlist using draft settings',
		body: externalResolverTestSchema, response: {
			200: responseContent('Checked playlist origin and expiry', 'application/json', externalResolverTestResultSchema),
		}, errors: [400, 502, 503],
	}) }, async (request, reply) => {
		const input = externalResolverTestSchema.parse(request.body);
		const url = externalMediaUrl(input.inputUrl, 'hls-live');
		const controller = new AbortController();
		reply.raw.once('close', () => controller.abort());
		try {
			const result = await service.testResolver(input.resolver, url, controller.signal);
			return reply.header('Cache-Control', 'private, no-store').send(result);
		}
		catch (error) {
			throw error instanceof ExternalResolverExecutionError ? error
				: new ExternalResolverExecutionError('The resolved live playlist could not be read');
		}
	});
}
