import { programCatalogQuerySchema, programCatalogResultSchema, programInspectionSchema } from '@moirai/shared/api-contracts';
import type { FastifyInstance } from 'fastify';
import type { SchedulingWorkerPool } from '../scheduling/worker-pool.js';
import { apiOperation, idParamsSchema, responseContent } from './contracts.js';
import { parseId } from './params.js';
import { sendWorkerJson, workerRequestSignal } from './worker-response.js';

/** Register the paged catalog and individually scoped Program inspection reads. */
export function registerProgramCatalogRoutes(app: FastifyInstance, workers: SchedulingWorkerPool): void {
	app.get('/api/v1/programs/catalog', {
		schema: apiOperation({
			operationId: 'browseProgramCatalog', tags: ['Programs'], summary: 'Search, filter, and page the Programs catalog',
			querystring: programCatalogQuerySchema,
			response: { 200: responseContent('Program catalog page', 'application/json', programCatalogResultSchema) },
			errors: [400, 500, 503],
		}),
	}, async (request, reply) => {
		const query = programCatalogQuerySchema.parse(request.query);
		const result = await workers.read({ kind: 'program-catalog', query }, workerRequestSignal(reply));
		return sendWorkerJson(reply, result.body);
	});
	app.get('/api/v1/programs/:id/inspection', {
		schema: apiOperation({
			operationId: 'inspectProgram', tags: ['Programs'], summary: 'Read one Program and its inspection status',
			params: idParamsSchema,
			response: { 200: responseContent('Program inspection', 'application/json', programInspectionSchema) },
			errors: [400, 404, 500, 503],
		}),
	}, async (request, reply) => {
		const result = await workers.read({ kind: 'program-inspection', id: parseId(request) }, workerRequestSignal(reply));
		return sendWorkerJson(reply, result.body);
	});
}
