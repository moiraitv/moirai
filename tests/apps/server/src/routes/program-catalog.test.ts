import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import Fastify from 'fastify';
import { validatorCompiler } from 'fastify-type-provider-zod';
import { defaultCatalogPageSize } from '@moirai/shared';
import { programCatalogResultSchema, programInspectionSchema } from '@moirai/shared/api-contracts';
import { registerProgramCatalogRoutes } from '@server/routes/program-catalog.js';
import { responseSerializerCompiler } from '@server/routes/contracts.js';
import { publicError } from '@server/routes/public-errors.js';
import { SchedulingWorkerPool } from '@server/scheduling/worker-pool.js';
import { fixture } from '../semantic/fixtures.js';

it('serves bounded catalog and inspection payloads on the read workers without including source URLs', async () => {
	const f = await fixture(1);
	const workers = new SchedulingWorkerPool(2, 4, { db: f.database.db, repository: f.repository });
	const app = Fastify();
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(responseSerializerCompiler);
	app.setErrorHandler((error, request, reply) => {
		const mapped = publicError(error, request.id);
		return reply.code(mapped.statusCode).send(mapped.body);
	});
	registerProgramCatalogRoutes(app, workers);

	try {
		const sourceUrl = 'rtsp://camera.example/live?stream=harbor';
		const program = await f.repository.createProgram({
			name: 'Camera', config: { type: 'external-media', sourceType: 'rtsp-live' },
		}, sourceUrl);
		const [browse, inspect, overview] = await Promise.all([
			app.inject('/api/v1/programs/catalog?q=RTSP&page=3'),
			app.inject(`/api/v1/programs/${program.id}/inspection`),
			workers.read({ kind: 'overview' }),
		]);
		expect(browse.statusCode, browse.body).toBe(200);
		expect(inspect.statusCode, inspect.body).toBe(200);
		expect(JSON.parse(overview.body).programs).toHaveLength(3);
		expect(programCatalogResultSchema.parse(browse.json())).toMatchObject({
			entries: [{ id: program.id, type: 'external-media' }],
			totalPrograms: 3, pagination: { page: 1, pageSize: defaultCatalogPageSize, totalEntries: 1, totalPages: 1 },
		});
		expect(programInspectionSchema.parse(inspect.json())).toMatchObject({ program: { id: program.id, hasSourceUrl: true } });
		expect(browse.body).not.toContain('camera.example');
		expect(inspect.body).not.toContain('camera.example');
		expect((await app.inject('/api/v1/programs/catalog?pageSize=1')).statusCode).toBe(400);
		expect((await app.inject('/api/v1/programs/catalog?page=1.5')).statusCode).toBe(400);
		expect((await app.inject(`/api/v1/programs/${randomUUID()}/inspection`)).statusCode).toBe(404);
	}
	finally {
		await app.close();
		await workers.close();
		await f.close();
	}
}, 20_000);
