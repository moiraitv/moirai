import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ETV_EXTERNAL_RTSP_CALLBACK_TIMEOUT_MS } from '@moirai/ersatztv-contract';
import { externalSourceHealthSchema, externalMediaSourceResponseSchema, externalMediaSourceTypeSchema, externalMediaUrlSchema } from '@moirai/shared';
import type { ExternalHlsResource } from '../media/external-hls-resources.js';
import type { ExternalMediaService } from '../media/external-media-service.js';
import { externalMediaUrl } from '../media/external-media-url.js';
import { externalMediaBytes } from '../media/external-media-http.js';
import { externalPlayoutSegmentId, externalFileRevision, externalMediaWorkerUrl, EXTERNAL_MEDIA_WORKER_PREFIX, verifyExternalMediaWorkerUrl } from '../playback/external-media-reference.js';
import type { Repository } from '../repository/index.js';
import { apiOperation, binaryBodySchema, idParamsSchema, responseContent } from './contracts.js';
import { parseId } from './params.js';

/** Probe an entered address or reuse a saved source by Program identity. */
const durationRequestSchema = z.union([
	z.object({ sourceUrl: externalMediaUrlSchema }).strict(),
	z.object({ programId: z.uuid() }).strict(),
]);

/** Worker capability for one source and airing. */
const workerQuerySchema = z.object({
	program: z.uuid(), type: externalMediaSourceTypeSchema, item: z.string().min(1).max(180),
	exp: z.coerce.number().int(), sig: z.string().min(1).max(64),
	rev: z.string().regex(/^[\w-]{43}$/u).optional(),
});

/** Leave time to deliver the bounded item if upstream name resolution stalls. */
const RTSP_RESOLUTION_BUDGET_MS = ETV_EXTERNAL_RTSP_CALLBACK_TIMEOUT_MS - 1_000;

/** Return a timed item even when its source is unavailable so the worker bounds fallback. */
async function rtspWorkerItem(service: ExternalMediaService, query: z.infer<typeof workerQuerySchema>, start: string, finish: string) {
	// Capture the selected document's overlays before source lookup can overlap republication.
	const graphics = service.rtspGraphics(query.item, Date.parse(start), query.rev, Date.parse(finish));
	let deadline: NodeJS.Timeout | undefined;
	const controller = new AbortController();
	let source: Awaited<ReturnType<ExternalMediaService['rtspHints']['resolve']>> = null;
	try {
		source = await Promise.race([
			service.rtspHints.resolve(query.program, controller.signal),
			new Promise<null>(resolve => {
				deadline = setTimeout(() => resolve(null), RTSP_RESOLUTION_BUDGET_MS).unref();
			}),
		]);
	}
	catch {
		// Treat an invalid saved address or failed DNS lookup like any unavailable source.
	}
	finally {
		controller.abort();
		clearTimeout(deadline);
	}

	const item = { id: query.item, start, finish };
	if (source) {
		return { ...item, source: { source_type: 'rtsp', uri: source.uri, timeout_us: 8_000_000,
			...(source.hint ? { probe_hint: source.hint } : {}) }, ...(graphics?.length ? { graphics } : {}) };
	}

	// An ordinary media request has no callback headers and fails locally before contacting the source.
	// The worker now associates the failed input with this item and uses its normal fallback and recovery.
	const unavailable = externalMediaWorkerUrl(service.origin, service.secret, query.program, 'rtsp-live', query.item, query.exp, query.rev);
	return { ...item, source: { source_type: 'http', uri: unavailable, reconnect: false, timeout_us: 1_000_000 } };
}

/** Forward cancellation when a browser or worker abandons the request. */
function requestSignal(reply: FastifyReply): AbortSignal {
	const controller = new AbortController();
	reply.raw.once('close', () => controller.abort());
	return controller.signal;
}

/** Prevent public requests or other local applications from using the source transport. */
function isLocalWorker(request: FastifyRequest): boolean {
	return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '');
}

/** Read a worker range and forward only bounded range metadata and validated media bytes. */
async function sendExternalBytes(
	service: ExternalMediaService,
	request: FastifyRequest,
	reply: FastifyReply,
	url: URL,
	origin: string | null,
	segment: boolean,
	resource?: ExternalHlsResource,
	file?: { programId: string; segmentId: string },
): Promise<FastifyReply> {
	const range = request.headers.range;
	if (range && !/^bytes=\d+-\d*$/u.test(range)) {
		return reply.code(416).send();
	}
	const upstream = await service.media(url, origin, requestSignal(reply), range, resource);
	if (upstream.statusCode === 416 || (range && !range.startsWith('bytes=0-') && upstream.statusCode !== 206)) {
		upstream.destroy();
		return reply.code(416).send();
	}
	for (const name of ['content-length', 'content-range', 'accept-ranges'] as const) {
		if (upstream.headers[name]) {
			reply.header(name, upstream.headers[name]);
		}
	}
	const id = file?.programId ?? (resource?.feed.segmentId ? resource.feed.programId : undefined);
	const validated = id ? () => {
		// A file header can be validated before the viewer's current Program ends.
		if (file) {
			service.watched(id, file.segmentId);
		}
		service.health.playback(id, true);
	} : undefined;
	const bytes = Readable.from(externalMediaBytes(upstream, !range || range.startsWith('bytes=0-'), segment, validated));
	return reply.code(upstream.statusCode ?? 200).type('application/octet-stream').send(bytes);
}

/** Register the administrator's per-Program source read and duration probe. */
export function registerExternalMediaManagementRoutes(app: FastifyInstance, service: ExternalMediaService, repository: Repository): void {
	app.get('/api/v1/programs/external-media/health', {
		schema: apiOperation({
			operationId: 'listExternalSourceHealth', tags: ['Programs'],
			summary: 'Read last known external source health without contacting providers',
			response: { 200: responseContent('External source observations', 'application/json', z.array(externalSourceHealthSchema)) },
			errors: [500, 503],
		}),
	}, async (_request, reply) => reply.header('Cache-Control', 'private, no-store').send(service.health.list()));

	app.get('/api/v1/programs/:id/external-media/source', {
		schema: apiOperation({
			operationId: 'getExternalMediaSource', tags: ['Programs'],
			summary: 'Read the saved source URL for a Program', params: idParamsSchema,
			response: { 200: responseContent('Saved source URL, if configured', 'application/json', externalMediaSourceResponseSchema) },
			errors: [400, 500, 503],
		}),
	}, async (request, reply) => reply.header('Cache-Control', 'private, no-store')
		.send({ sourceUrl: await repository.externalMediaSource(parseId(request)) }));

	app.post('/api/v1/programs/external-media/duration', {
		schema: apiOperation({
			operationId: 'detectExternalMediaDuration', tags: ['Programs'],
			summary: 'Detect the duration of an HTTP video file',
			body: durationRequestSchema,
			response: { 200: responseContent('Detected duration', 'application/json', z.object({ durationMs: z.number().int().positive() })) },
			errors: [400, 404, 502, 503],
		}),
	}, async (request, reply) => {
		const input = durationRequestSchema.parse(request.body);
		const url = 'sourceUrl' in input ? externalMediaUrl(input.sourceUrl, 'http-file')
			: await service.source(input.programId, 'http-file');
		if (!url) {
			throw app.httpErrors.notFound('The file source URL has not been configured');
		}
		try {
			return { durationMs: await service.duration(url, requestSignal(reply)) };
		}
		catch {
			throw app.httpErrors.badGateway('Could not detect the video duration. Enter its duration manually or check the source.');
		}
	});
}

/** Register private source delivery on the worker-only listener. */
export function registerExternalMediaWorkerRoutes(app: FastifyInstance, service: ExternalMediaService): void {
	/** Worker paths are separate so FFmpeg detects playlist files from their stable suffix. */
	const pathSchema = z.object({ kind: z.enum(['file', 'index.m3u8', 'resolve']) });
	app.get(`${EXTERNAL_MEDIA_WORKER_PREFIX}/:kind`, {
		schema: apiOperation({
			operationId: 'resolveExternalMediaWorkerSource', tags: ['Playback'],
			summary: 'Resolve one signed external source for the loopback channel worker',
			authentication: 'public', params: pathSchema, querystring: workerQuerySchema,
			response: {
				200: { description: 'Source media, playlist, or dynamic playout item', content: {
					'application/octet-stream': { schema: binaryBodySchema },
					'application/vnd.apple.mpegurl': { schema: z.string() },
					'application/json': { schema: z.record(z.string(), z.unknown()) },
				} },
				206: responseContent('Partial media bytes', 'application/octet-stream', binaryBodySchema),
			},
			errors: [403, 404, 409, 416, 502],
		}),
	}, async (request, reply) => {
		const { kind } = pathSchema.parse(request.params);
		const query = workerQuerySchema.parse(request.query);
		const expected = query.type === 'rtsp-live' ? 'resolve' : query.type === 'hls-live' ? 'index.m3u8' : 'file';
		if (!isLocalWorker(request) || kind !== expected
			|| !verifyExternalMediaWorkerUrl(service.secret, query.program, query.type, query.item, query.exp, query.sig, query.rev)) {
			throw app.httpErrors.forbidden('External media capability is invalid');
		}
		reply.header('Cache-Control', 'private, no-store');
		if (kind === 'resolve') {
			const start = request.headers['x-etv-now'];
			const finish = request.headers['x-etv-until'];
			if (request.headers['x-etv-dynamic-id'] !== query.item || typeof start !== 'string' || typeof finish !== 'string'
				|| !(Date.parse(start) < Date.parse(finish)) || Date.parse(finish) > query.exp) {
				throw app.httpErrors.forbidden('External media callback timing is invalid');
			}
			return rtspWorkerItem(service, query, start, finish);
		}

		if (kind === 'index.m3u8') {
			let playlist: string | null;
			try {
				playlist = await service.hlsPlaylist(query.program, { scope: query.sig, expires: query.exp, programId: query.program, segmentId: externalPlayoutSegmentId(query.item) }, requestSignal(reply));
			}
			catch {
				throw app.httpErrors.badGateway('The external media source could not be read');
			}
			if (playlist === null) {
				throw app.httpErrors.notFound('The external source URL has not been configured');
			}
			return reply.type('application/vnd.apple.mpegurl').send(playlist);
		}

		const url = query.item === 'probe' ? service.probeSource(query.program)
			: await service.source(query.program, query.type);
		if (!url) {
			throw app.httpErrors.notFound('The external source URL has not been configured');
		}
		if (kind === 'file' && query.item !== 'probe' && query.rev !== externalFileRevision(service.secret, url.href)) {
			throw app.httpErrors.conflict('The external file source has changed');
		}
		try {
			const segmentId = externalPlayoutSegmentId(query.item);
			const file = segmentId ? { programId: query.program, segmentId } : undefined;
			return await sendExternalBytes(service, request, reply, url, url.origin, false, undefined, file);
		}
		catch {
			throw app.httpErrors.badGateway('The external media source could not be read');
		}
	});

	/** Opaque manifest child IDs keep upstream URLs out of the worker and diagnostics. */
	const resourceSchema = z.object({ id: z.string().regex(/^[\w-]{43}\.[a-z\d]{2,5}$/iu) });
	app.get(`${EXTERNAL_MEDIA_WORKER_PREFIX}/resource/:id`, {
		schema: apiOperation({
			operationId: 'streamExternalHlsResource', tags: ['Playback'],
			summary: 'Read one opaque HLS resource from the loopback source listener',
			authentication: 'public', params: resourceSchema,
			response: { 200: { description: 'Media or a rewritten playlist', content: {
				'application/octet-stream': { schema: binaryBodySchema },
				'application/vnd.apple.mpegurl': { schema: z.string() },
			} }, 206: responseContent('Partial media bytes', 'application/octet-stream', binaryBodySchema) },
			errors: [403, 404, 416, 502],
		}),
	}, async (request, reply) => {
		if (!isLocalWorker(request)) {
			throw app.httpErrors.forbidden('External media is available only to the local channel worker');
		}
		const { id } = resourceSchema.parse(request.params);
		const resource = service.resource(id.slice(0, id.indexOf('.')));
		if (!resource) {
			throw app.httpErrors.notFound('External media resource has expired');
		}
		reply.header('Cache-Control', 'private, no-store');
		try {
			if (resource.kind === 'playlist') {
				const playlist = await service.resourcePlaylist(resource, requestSignal(reply));
				return reply.type('application/vnd.apple.mpegurl').send(playlist);
			}
			return await sendExternalBytes(service, request, reply, resource.url, resource.allowedOrigin, true, resource);
		}
		catch {
			throw app.httpErrors.badGateway('The external media resource could not be read');
		}
	});
}
