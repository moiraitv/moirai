import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import {
	customGraphicsCatalogEntrySchema, customGraphicsDetailSchema, customGraphicsDraftQuerySchema, customGraphicsLayoutPreviewSchema,
	customGraphicsSaveSchema, customGraphicsSummarySchema, customGraphicsTestSchema, customGraphicsThumbnailQuerySchema,
} from '@moirai/shared';
import { authenticatedSession } from '../auth/http.js';
import type { CustomGraphicsRuntime } from '../graphics/custom-runtime.js';
import { apiOperation, emptyResponseSchema, idParamsSchema, responseContent } from './contracts.js';
import { parseId } from './params.js';
import { workerRequestSignal } from './worker-response.js';

/** Manage reusable Custom Layers and expose isolated layout previews and draft tests. */
export function registerCustomGraphicsRoutes(app: FastifyInstance, runtime: CustomGraphicsRuntime): void {
	const collection = '/api/v1/graphics/custom-layers';
	const item = collection + '/:id';
	const tags = ['Graphics'];
	const detail = responseContent('Custom Layer definition and credential status', 'application/json', customGraphicsDetailSchema);
	const png = responseContent('Transparent layer image', 'image/png', z.string().meta({ format: 'binary' }));
	app.get(collection, { schema: apiOperation({
		operationId: 'listCustomGraphicsLayers', tags, summary: 'List reusable Custom Layers',
		response: { 200: responseContent('Custom Layers', 'application/json', z.array(customGraphicsSummarySchema)) }, errors: [401, 500],
	}) }, async (_request, reply) => reply.header('Cache-Control', 'no-store').send(runtime.list()));
	app.get(collection + '/catalog', { schema: apiOperation({
		operationId: 'listCustomGraphicsCatalog', tags, summary: 'List saved Custom Layers with redacted settings, usage, and thumbnail status',
		response: { 200: responseContent('Custom Layer catalog', 'application/json', z.array(customGraphicsCatalogEntrySchema)) }, errors: [401, 500],
	}) }, async (_request, reply) => reply.header('Cache-Control', 'no-store').send(runtime.catalog()));
	app.get(item, { schema: apiOperation({
		operationId: 'getCustomGraphicsLayer', tags, summary: 'Read a Custom Layer without its request headers', params: idParamsSchema,
		response: { 200: detail }, errors: [400, 401, 404, 500],
	}) }, async (request, reply) => reply.header('Cache-Control', 'no-store').send(runtime.detail(parseId(request))));
	app.get(item + '/thumbnail', { schema: apiOperation({
		operationId: 'getCustomGraphicsThumbnail', tags, summary: 'Read the cached PNG for a saved Custom Layer revision',
		params: idParamsSchema, querystring: customGraphicsThumbnailQuerySchema, response: { 200: png }, errors: [400, 401, 404, 500],
	}) }, async (request, reply) => {
		const { revision } = customGraphicsThumbnailQuerySchema.parse(request.query);
		const image = runtime.thumbnail(parseId(request), revision);
		return reply.header('Cache-Control', 'no-store').type('image/png').send(image);
	});
	app.post(collection, { schema: apiOperation({
		operationId: 'createCustomGraphicsLayer', tags, summary: 'Create a reusable Custom Layer', body: customGraphicsSaveSchema,
		querystring: customGraphicsDraftQuerySchema,
		response: { 201: detail }, errors: [400, 401, 409, 422, 500, 503],
	}) }, async (request, reply) => {
		const session = authenticatedSession(request).tokenHash;
		const { draftId } = customGraphicsDraftQuerySchema.parse(request.query);
		const saved = await runtime.save(customGraphicsSaveSchema.parse(request.body), undefined, { session, draftId });
		return reply.code(201).header('Cache-Control', 'no-store').send(saved);
	});
	app.put(item, { schema: apiOperation({
		operationId: 'updateCustomGraphicsLayer', tags, summary: 'Update a reusable Custom Layer', params: idParamsSchema, body: customGraphicsSaveSchema,
		response: { 200: detail }, errors: [400, 401, 404, 409, 422, 500, 503],
	}) }, async (request, reply) => {
		const session = authenticatedSession(request).tokenHash;
		const saved = await runtime.save(customGraphicsSaveSchema.parse(request.body), parseId(request), { session });
		return reply.header('Cache-Control', 'no-store').send(saved);
	});
	app.delete(item, { schema: apiOperation({
		operationId: 'deleteCustomGraphicsLayer', tags, summary: 'Delete a Custom Layer with no preset references', params: idParamsSchema,
		response: { 204: emptyResponseSchema }, errors: [400, 401, 404, 409, 500, 503],
	}) }, async (request, reply) => {
		await runtime.delete(parseId(request));
		return reply.code(204).send();
	});
	app.post(collection + '/test', { schema: apiOperation({
		operationId: 'testCustomGraphicsLayer', tags, summary: 'Render an unsaved Custom Layer using sample graphics context',
		body: customGraphicsTestSchema, querystring: customGraphicsDraftQuerySchema,
		response: { 200: png },
		errors: [400, 401, 404, 422, 500, 503],
	}) }, async (request, reply) => {
		const session = authenticatedSession(request).tokenHash;
		const { draftId } = customGraphicsDraftQuerySchema.parse(request.query);
		const image = await runtime.test(customGraphicsTestSchema.parse(request.body), workerRequestSignal(reply), { session, draftId });
		return reply.header('Cache-Control', 'no-store').type('image/png').send(image);
	});
	app.post(item + '/layout-preview', { schema: apiOperation({
		operationId: 'previewCustomGraphicsLayerLayout', tags, summary: 'Render a saved Custom Layer for an editable placement',
		params: idParamsSchema, body: customGraphicsLayoutPreviewSchema,
		response: { 200: png }, errors: [400, 401, 404, 422, 500, 503],
	}) }, async (request, reply) => {
		const input = customGraphicsLayoutPreviewSchema.parse(request.body);
		const image = await runtime.renderLayoutPreview(parseId(request), input, workerRequestSignal(reply));
		return reply.header('Cache-Control', 'no-store').type('image/png').send(image);
	});
}
