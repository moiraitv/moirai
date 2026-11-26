import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import sharp from 'sharp';
import {
	graphicsSampleStart, sampleGraphicsContext,
	type CustomGraphicsCatalogEntry, type CustomGraphicsConfig, type CustomGraphicsDetail, type CustomGraphicsLayoutPreview, type CustomGraphicsSave, type CustomGraphicsSummary, type GraphicsContext, type GraphicsSize,
} from '@moirai/shared';
import { openExternalMedia } from '../media/external-media-http.js';
import { forkResolverWorker } from '../media/external-resolver-runtime.js';
import { externalMediaUrl } from '../media/external-media-url.js';
import {
	customGraphicsCredentials, customGraphicsDetail, CustomGraphicsError, type CustomGraphicsRecord, type CustomGraphicsRepository,
} from '../repository/custom-graphics.js';
import { CustomGraphicsThumbnails, type CustomGraphicsTestScope } from './custom-thumbnails.js';

/** Bound provider and script input independently of the QuickJS heap. */
const maxInputBytes = 512 * 1024;
/** The largest permitted four-channel PNG plus encoding overhead. */
const maxOutputBytes = 9 * 1024 * 1024;
/** Total wall time including child startup, JavaScript, and rasterization. */
const renderDeadline = 8_000;
/** A fixed-endpoint response exposed as plain values to the guest. */
export type CustomGraphicsResponse = { status: number; text: string } | null;

/** One live configuration generation, with cancellation for any superseded work. */
export interface CustomGraphicsDefinition {
	record: CustomGraphicsRecord;
	version: number;
	controller: AbortController;
}

/** Make one authorized GET and read only the bounded successful response. */
export async function fetchCustomGraphics(record: CustomGraphicsRecord, signal: AbortSignal): Promise<CustomGraphicsResponse> {
	const { endpoint } = record.config;
	if (!endpoint) {
		return null;
	}
	if (endpoint.requiresHeaders && !record.credentials) {
		throw new CustomGraphicsError('This Custom Layer needs request headers.');
	}
	const url = externalMediaUrl(endpoint.url, 'http-file');
	const operation = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
	try {
		const { response } = await openExternalMedia(url, endpoint.allowLan ? url.origin : null, operation, undefined, {
			forwardStatus: true, requirePrivate: url.protocol === 'http:', ...(record.credentials && { headers: record.credentials }),
		});
		try {
			const status = response.statusCode ?? 502;
			if (status < 200 || status >= 300) {
				throw new CustomGraphicsError('The Custom Layer endpoint returned HTTP ' + status + '.');
			}
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of response as AsyncIterable<Buffer>) {
				size += chunk.length;
				if (size > maxInputBytes) {
					throw new CustomGraphicsError('The Custom Layer response exceeds 512 KiB.');
				}
				chunks.push(chunk);
			}
			return { status, text: Buffer.concat(chunks, size).toString('utf8') };
		}
		finally {
			response.destroy();
		}
	}
	catch (error) {
		signal.throwIfAborted();
		throw error instanceof CustomGraphicsError ? error : new CustomGraphicsError('The Custom Layer endpoint could not be reached. Check its URL and LAN setting.');
	}
}

/** Run guest JavaScript and static SVG decoding off the server process under one wall deadline. */
export async function renderCustomGraphics(config: CustomGraphicsConfig, context: GraphicsContext, response: CustomGraphicsResponse, refreshAt: number, timeZone: string, signal: AbortSignal): Promise<Buffer> {
	const operation = AbortSignal.any([signal, AbortSignal.timeout(renderDeadline)]);
	operation.throwIfAborted();
	const refreshLocalTime = new Intl.DateTimeFormat('en-US', {
		timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
	}).format(refreshAt);
	const input = JSON.stringify([{ ...context, refreshAt, timeZone, refreshLocalTime }, response]);
	if (Buffer.byteLength(input) > 2 * maxInputBytes) {
		throw new CustomGraphicsError('The Custom Layer input exceeds its size limit.');
	}
	const child = forkResolverWorker();
	let abort: ReturnType<typeof addAbortListener> | undefined;
	try {
		return await new Promise<Buffer>((resolve, reject) => {
			const fail = () => reject(new CustomGraphicsError('The Custom Layer script failed. Check the render function and its execution limits.'));
			abort = addAbortListener(operation, () => reject(new CustomGraphicsError('The Custom Layer render timed out or was cancelled.')));
			child.once('exit', fail);
			child.once('error', fail);
			child.once('message', (message: { type: string; output?: unknown }) => {
				if (message.type === 'invalid-svg') {
					reject(new CustomGraphicsError('Return one self-contained, static SVG within the graphics size limits.'));
				}
				else if (message.type === 'render-timeout') {
					reject(new CustomGraphicsError('The Custom Layer SVG took too long to rasterize.'));
				}
				else if (message.type === 'result' && typeof message.output === 'string' && message.output.length <= Math.ceil(maxOutputBytes / 3) * 4) {
					resolve(Buffer.from(message.output, 'base64'));
				}
				else {
					fail();
				}
			});
			child.send({ type: 'graphics', script: config.script, input, timeoutMs: 150 }, error => {
				if (error) {
					fail();
				}
			});
		});
	}
	finally {
		abort?.[Symbol.dispose]();
		child.kill('SIGKILL');
	}
}

/** Hold committed definitions in memory and isolate explicit previews from the live refresh cache. */
export class CustomGraphicsRuntime {
	private definitions = new Map<string, CustomGraphicsDefinition>();
	private version = 0;
	private readonly previewing = new Set<'explicit' | 'layout'>();
	private readonly lifetime = new AbortController();
	private readonly listeners = new Set<() => void>();
	private readonly thumbnails: CustomGraphicsThumbnails;

	constructor(private readonly repository: CustomGraphicsRepository, readonly timeZone: string) {
		this.thumbnails = new CustomGraphicsThumbnails(repository, async (record, signal) => {
			const response = await fetchCustomGraphics(record, signal);
			return renderCustomGraphics(record.config, sampleGraphicsContext, response, graphicsSampleStart, this.timeZone, signal);
		});
		this.reload();
	}

	/** Read the committed generation without a database lookup on the frame or refresh path. */
	get(id: string): CustomGraphicsDefinition | undefined {
		return this.definitions.get(id);
	}

	/** Notify live graphics when the set of committed definitions changes. */
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** List safe, named references in the repository's canonical order. */
	list(): CustomGraphicsSummary[] {
		return Array.from(this.definitions.values(), ({ record }) => {
			const { id, name, status } = customGraphicsDetail(record);
			return { id, name, status };
		});
	}

	/** List the settings, usage and preview metadata needed by the management tab. */
	catalog(): CustomGraphicsCatalogEntry[] {
		return this.thumbnails.catalog(Array.from(this.definitions.values(), ({ record }) => record));
	}

	/** Serve the current cached PNG for the revision selected by the catalog. */
	thumbnail(id: string, revision: string): Buffer {
		const png = this.repository.thumbnail(id, revision);
		if (!png) {
			throw new CustomGraphicsError('Custom Layer thumbnail not found.', 404);
		}
		return png;
	}

	/** Return the editable fields and whether private headers have been set. */
	detail(id: string): CustomGraphicsDetail {
		return customGraphicsDetail(this.require(id).record);
	}

	/** Publish the committed definition and schedule its thumbnail outside the save request. */
	async save(draft: CustomGraphicsSave, id?: string, scope?: CustomGraphicsTestScope): Promise<CustomGraphicsDetail> {
		const revision = randomUUID();
		const saved = await this.repository.save(draft, id, revision);
		this.reload();
		const { record } = this.require(saved);
		this.thumbnails.schedule(record, revision, id, scope);
		return customGraphicsDetail(record);
	}

	/** Remove a definition only after the writer has checked every saved reference. */
	async delete(id: string): Promise<void> {
		await this.repository.delete(id);
		this.thumbnails.delete(id);
		this.reload();
	}

	/** Test editable settings in the sample context without altering the live cache. */
	test(draft: CustomGraphicsSave & { id?: string | undefined }, signal: AbortSignal, scope?: CustomGraphicsTestScope): Promise<Buffer> {
		const previous = draft.id ? this.require(draft.id).record : undefined;
		const credentials = customGraphicsCredentials(draft, previous);
		const config = draft.headers && !Object.keys(draft.headers).length && draft.config.endpoint
			? { ...draft.config, endpoint: { ...draft.config.endpoint, requiresHeaders: false } } : draft.config;
		const record = { id: draft.id ?? '', nameKey: '', config, credentials };
		return this.preview(record, sampleGraphicsContext, graphicsSampleStart, signal, undefined, scope);
	}

	/** Render a saved script for one explicit preset preview without sharing its data with playout. */
	renderPreview(id: string, context: GraphicsContext, at: number, signal: AbortSignal): Promise<Buffer> {
		const { record, controller } = this.require(id);
		return this.preview(record, context, at, AbortSignal.any([signal, controller.signal]));
	}

	/** Fit a saved layer to its editable box without consuming the explicit preview slot. */
	renderLayoutPreview(id: string, input: CustomGraphicsLayoutPreview, signal: AbortSignal): Promise<Buffer> {
		const { record, controller } = this.require(id);
		const at = input.at ? Date.parse(input.at) : input.context ? Date.now() : graphicsSampleStart + input.elapsedMs;
		return this.preview(record, input.context ?? sampleGraphicsContext, at, AbortSignal.any([signal, controller.signal]), input);
	}

	/** Stop HTTP and sandbox work when the application closes. */
	close(): void {
		this.lifetime.abort();
		this.thumbnails.close();
		this.listeners.clear();
	}

	/** Preserve unchanged generations and abort attempts attached to edited definitions. */
	private reload(): void {
		const next = new Map<string, CustomGraphicsDefinition>();
		const previousVersion = this.version;
		for (const record of this.repository.all()) {
			const previous = this.definitions.get(record.id);
			const same = previous && JSON.stringify(previous.record) === JSON.stringify(record);
			next.set(record.id, same ? previous : { record, version: ++this.version, controller: new AbortController() });
		}
		for (const [id, previous] of this.definitions) {
			if (next.get(id) !== previous) {
				previous.controller.abort();
			}
		}
		const changed = next.size !== this.definitions.size || this.version !== previousVersion;
		this.definitions = next;
		if (changed) {
			for (const listener of this.listeners) {
				listener();
			}
		}
	}

	/** Fail safely when a definition moved or was removed while a draft was open. */
	private require(id: string): CustomGraphicsDefinition {
		const definition = this.get(id);
		if (!definition) {
			throw new CustomGraphicsError('Custom Layer not found.', 404);
		}
		return definition;
	}

	/** Bound layout and explicit preview work independently so editing cannot occupy both slots. */
	private async preview(record: CustomGraphicsRecord, context: GraphicsContext, at: number, signal: AbortSignal, size?: GraphicsSize, scope?: CustomGraphicsTestScope): Promise<Buffer> {
		const slot = size ? 'layout' : 'explicit';
		if (this.previewing.has(slot) || this.lifetime.signal.aborted) {
			throw new CustomGraphicsError('The Custom Layer preview is busy. Try again shortly.', 503);
		}
		this.previewing.add(slot);
		const operation = AbortSignal.any([signal, this.lifetime.signal]);
		try {
			const response = await fetchCustomGraphics(record, operation);
			const png = await renderCustomGraphics(record.config, context, response, at, this.timeZone, operation);
			operation.throwIfAborted();
			if (scope) {
				await this.thumbnails.remember(scope, record, png, operation);
				operation.throwIfAborted();
			}
			return size ? await sharp(png).resize(size.width, size.height, { fit: 'inside' }).timeout({ seconds: 1 }).png().toBuffer() : png;
		}
		finally {
			this.previewing.delete(slot);
		}
	}
}
