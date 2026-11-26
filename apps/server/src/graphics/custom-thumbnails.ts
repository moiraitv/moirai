import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import sharp from 'sharp';
import type { CustomGraphicsCatalogEntry } from '@moirai/shared';
import { customGraphicsDetail, type CustomGraphicsRecord, type CustomGraphicsRepository } from '../repository/custom-graphics.js';

/** Retain a small set of recent test images across all administrator sessions. */
const testCacheLimit = 8;
/** Reuse a successful test for up to five minutes. */
const testCacheTtlMs = 5 * 60_000;
/** Cap pending work independently of explicit previews and live refreshes. */
const waitingLimit = 16;

/** Scope a reusable test to the administrator session and, for creation, its unsaved draft. */
export interface CustomGraphicsTestScope {
	session: string;
	draftId?: string | undefined;
}

/** A reduced test image and the rendering inputs it represents. */
interface TestedThumbnail {
	inputs: string;
	expiresAt: number;
	png: Buffer;
}

/** A single committed revision eligible to publish its catalog image. */
interface ThumbnailJob {
	record: CustomGraphicsRecord;
	revision: string;
	controller: AbortController;
	tested?: Buffer | undefined;
}

/** Render a saved definition in the existing sample context. */
type RenderSample = (record: CustomGraphicsRecord, signal: AbortSignal) => Promise<Buffer>;

/** Keep saved and unsaved drafts in separate namespaces. */
function testKey(scope: CustomGraphicsTestScope, id?: string): string | undefined {
	if (!id && !scope.draftId) {
		return undefined;
	}
	return JSON.stringify([scope.session, id ?? null, id ? null : scope.draftId]);
}

/** Fingerprint the script and effective request, independent of header name case and order. */
function renderInputs({ config, credentials }: CustomGraphicsRecord): string {
	const headers = Object.entries(credentials ?? {}).map(([name, value]) => [name.toLowerCase(), value]).sort();
	const endpoint = config.endpoint;
	return createHash('sha256').update(JSON.stringify([
		config.script, endpoint && [endpoint.url, endpoint.allowLan, Boolean(endpoint.requiresHeaders && !credentials)], headers,
	])).digest('hex');
}

/** Fit transparent sample pixels within 320 × 180 without enlarging small graphics. */
function resizeThumbnail(png: Buffer): Promise<Buffer> {
	return sharp(png).resize(320, 180, { fit: 'inside', withoutEnlargement: true }).timeout({ seconds: 1 }).png().toBuffer();
}

/**
 * Own the bounded sample-test cache and one background render slot. The repository conditionally
 * publishes output for the saved revision, so old work cannot replace a newer save or deletion.
 */
export class CustomGraphicsThumbnails {
	private readonly tests = new Map<string, TestedThumbnail>();
	private readonly waiting = new Map<string, ThumbnailJob>();
	private active?: ThumbnailJob | undefined;
	private closed = false;

	constructor(private readonly repository: CustomGraphicsRepository, private readonly render: RenderSample) {}

	/** Remember a successful test without letting thumbnail resizing fail the explicit preview. */
	async remember(scope: CustomGraphicsTestScope, record: CustomGraphicsRecord, png: Buffer, signal: AbortSignal): Promise<void> {
		const key = testKey(scope, record.id || undefined);
		if (!key || this.closed) {
			return;
		}
		try {
			const thumbnail = await resizeThumbnail(png);
			if (this.closed || signal.aborted) {
				return;
			}
			this.tests.delete(key);
			this.tests.set(key, { inputs: renderInputs(record), expiresAt: Date.now() + testCacheTtlMs, png: thumbnail });
			if (this.tests.size > testCacheLimit) {
				const oldest = this.tests.keys().next().value;
				if (oldest) {
					this.tests.delete(oldest);
				}
			}
		}
		catch {
			// The next save can render its own thumbnail.
		}
	}

	/** Replace an older waiting revision, and leave overflow revisions unavailable. */
	schedule(record: CustomGraphicsRecord, revision: string, existingId?: string, scope?: CustomGraphicsTestScope): void {
		if (this.closed) {
			return;
		}
		const key = scope && testKey(scope, existingId);
		const test = key ? this.tests.get(key) : undefined;
		const tested = test && test.expiresAt > Date.now() && test.inputs === renderInputs(record) ? test.png : undefined;
		const job = { record, revision, tested, controller: new AbortController() };
		if (this.active?.record.id === record.id) {
			this.active.controller.abort();
		}
		if (!this.active) {
			this.start(job);
		}
		else if (this.waiting.has(record.id) || this.waiting.size < waitingLimit) {
			this.waiting.set(record.id, job);
		}
	}

	/** Drop pending work for a deleted definition. */
	delete(id: string): void {
		this.waiting.delete(id);
		if (this.active?.record.id === id) {
			this.active.controller.abort();
		}
	}

	/** Join cached states and per-preset usage without reading images or contacting providers. */
	catalog(records: Iterable<CustomGraphicsRecord>): CustomGraphicsCatalogEntry[] {
		const usage = this.repository.presetUsage();
		const cache = new Map(this.repository.thumbnailMetadata().map(row => [row.layerId, row]));
		return Array.from(records, record => {
			const { id, config, name, status } = customGraphicsDetail(record);
			const entry = cache.get(id);
			const pending = entry && ((this.active?.record.id === id && this.active.revision === entry.revision)
				|| this.waiting.get(id)?.revision === entry.revision);
			const thumbnail: CustomGraphicsCatalogEntry['thumbnail'] = entry?.ready
				? { state: 'ready', revision: entry.revision }
				: { state: pending ? 'pending' : entry ? 'unavailable' : 'missing' };
			return {
				id, name, status, thumbnail, usedByPresetCount: usage.get(id) ?? 0,
				hasHttpEndpoint: Boolean(config.endpoint), refresh: config.refresh, onFailure: config.onFailure,
			};
		});
	}

	/** Cancel pending HTTP and render work when the application closes. */
	close(): void {
		this.closed = true;
		this.tests.clear();
		this.waiting.clear();
		this.active?.controller.abort();
	}

	/** Reserve the single active slot before returning to the save handler. */
	private start(job: ThumbnailJob): void {
		this.active = job;
		void this.run(job);
	}

	/** Publish best-effort pixels after giving the save response a chance to leave. */
	private async run({ record, revision, controller, tested }: ThumbnailJob): Promise<void> {
		try {
			await setImmediate();
			controller.signal.throwIfAborted();
			if (this.repository.thumbnailRevision(record.id) !== revision) {
				return;
			}
			const png = tested ?? await resizeThumbnail(await this.render(record, controller.signal));
			controller.signal.throwIfAborted();
			await this.repository.storeThumbnail(record.id, revision, png);
		}
		catch {
			// A failed preview leaves the saved definition intact and can be retried on a later save.
		}
		finally {
			this.active = undefined;
			const next = this.waiting.values().next().value;
			if (next) {
				this.waiting.delete(next.record.id);
				this.start(next);
			}
		}
	}
}
