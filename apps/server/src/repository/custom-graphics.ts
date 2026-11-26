import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { canonicalIdentityKey, type CustomGraphicsDetail, type CustomGraphicsSave } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { customGraphicsLayers, customGraphicsThumbnails, graphicsPresets } from '../db/schema.js';
import { parseGraphics } from '../graphics/document.js';

/** A safe failure to manage, fetch, or render a Custom Layer. */
export class CustomGraphicsError extends Error {
	constructor(message: string, readonly statusCode = 422) {
		super(message);
	}
}

/** A stored definition and the headers kept out of public responses. */
export type CustomGraphicsRecord = typeof customGraphicsLayers.$inferSelect;

/** Layer IDs used by one saved preset, with repeated placements counted once. */
function presetCustomLayerIds(yaml: string): Set<string> {
	return new Set(parseGraphics(yaml).layers.flatMap(layer => layer.kind === 'custom' ? [layer.customLayerId] : []));
}

/** Preserve saved headers only when the authorized origin stays the same. */
export function customGraphicsCredentials(draft: CustomGraphicsSave, previous?: CustomGraphicsRecord): Record<string, string> | null {
	const { endpoint } = draft.config;
	if (!endpoint) {
		return null;
	}
	const prior = previous?.config.endpoint;
	const saved = prior && new URL(prior.url).origin === new URL(endpoint.url).origin ? previous.credentials : null;
	const headers = draft.headers ?? saved;
	return headers && Object.keys(headers).length ? headers : null;
}

/** Expose only the definition and the presence of its credentials. */
export function customGraphicsDetail({ id, config, credentials }: CustomGraphicsRecord): CustomGraphicsDetail {
	return {
		id, config, name: config.name, hasHeaders: Boolean(credentials),
		status: config.endpoint?.requiresHeaders && !credentials ? 'needs-credentials' : 'available',
	};
}

/** Persist reusable graphics independently of presets and serialize reference checks with writes. */
export class CustomGraphicsRepository {
	constructor(private readonly db: MoiraiDatabase) {}

	/** Read the complete definition set for the running graphics service. */
	all(): CustomGraphicsRecord[] {
		return this.db.select().from(customGraphicsLayers).orderBy(asc(customGraphicsLayers.nameKey)).all();
	}

	/** Commit a uniquely named definition and invalidate its previous thumbnail in the same transaction. */
	save(draft: CustomGraphicsSave, id?: string, thumbnailRevision?: string): string {
		return this.db.transaction(tx => {
			const previous = id ? tx.select().from(customGraphicsLayers).where(eq(customGraphicsLayers.id, id)).get() : undefined;
			if (id && !previous) {
				throw new CustomGraphicsError('Custom Layer not found.', 404);
			}
			const nameKey = canonicalIdentityKey(draft.config.name);
			const conflict = tx.select({ id: customGraphicsLayers.id }).from(customGraphicsLayers).where(eq(customGraphicsLayers.nameKey, nameKey)).get();
			if (conflict && conflict.id !== id) {
				throw new CustomGraphicsError('A Custom Layer with this name already exists.', 409);
			}

			const credentials = customGraphicsCredentials(draft, previous);
			const endpoint = draft.config.endpoint;
			const config = {
				...draft.config, endpoint: endpoint && {
					...endpoint, requiresHeaders: Boolean(credentials || (endpoint.requiresHeaders && draft.headers === undefined)),
				},
			};
			const record = { id: id ?? randomUUID(), nameKey, config, credentials };
			tx.insert(customGraphicsLayers).values(record).onConflictDoUpdate({ target: customGraphicsLayers.id, set: record }).run();
			if (thumbnailRevision) {
				const thumbnail = { layerId: record.id, revision: thumbnailRevision, png: null };
				tx.insert(customGraphicsThumbnails).values(thumbnail)
					.onConflictDoUpdate({ target: customGraphicsThumbnails.layerId, set: thumbnail }).run();
			}
			else if (id) {
				tx.delete(customGraphicsThumbnails).where(eq(customGraphicsThumbnails.layerId, id)).run();
			}
			return record.id;
		});
	}

	/** Count distinct saved presets per layer, including presets that are currently unassigned. */
	presetUsage(): Map<string, number> {
		const counts = new Map<string, number>();
		for (const { yaml } of this.db.select({ yaml: graphicsPresets.yaml }).from(graphicsPresets).all()) {
			for (const id of presetCustomLayerIds(yaml)) {
				counts.set(id, (counts.get(id) ?? 0) + 1);
			}
		}
		return counts;
	}

	/** Read cache metadata in one query without loading image bytes for the catalog. */
	thumbnailMetadata() {
		return this.db.select({
			layerId: customGraphicsThumbnails.layerId,
			revision: customGraphicsThumbnails.revision,
			ready: sql<number>`${customGraphicsThumbnails.png} IS NOT NULL`,
		}).from(customGraphicsThumbnails).all();
	}

	/** Verify that a queued save still owns the layer's cache entry before rendering. */
	thumbnailRevision(id: string): string | undefined {
		return this.db.select({ revision: customGraphicsThumbnails.revision }).from(customGraphicsThumbnails)
			.where(eq(customGraphicsThumbnails.layerId, id)).get()?.revision;
	}

	/** Read pixels only for the requested saved revision. */
	thumbnail(id: string, revision: string): Buffer | undefined {
		return this.db.select({ png: customGraphicsThumbnails.png }).from(customGraphicsThumbnails)
			.where(and(eq(customGraphicsThumbnails.layerId, id), eq(customGraphicsThumbnails.revision, revision))).get()?.png ?? undefined;
	}

	/** Discard a render when a later save or delete has invalidated its revision. */
	storeThumbnail(id: string, revision: string, png: Uint8Array): void {
		this.db.update(customGraphicsThumbnails).set({ png: Buffer.from(png) })
			.where(and(eq(customGraphicsThumbnails.layerId, id), eq(customGraphicsThumbnails.revision, revision))).run();
	}

	/** Keep every reference valid, including in presets that are currently unassigned. */
	delete(id: string): void {
		this.db.transaction(tx => {
			const presets = tx.select({ name: graphicsPresets.name, yaml: graphicsPresets.yaml }).from(graphicsPresets)
				.orderBy(asc(graphicsPresets.nameKey)).all();
			const names = presets.filter(({ yaml }) => presetCustomLayerIds(yaml).has(id))
				.map(({ name }) => name);
			if (names.length) {
				const more = names.length > 8 ? ' and ' + (names.length - 8) + ' more' : '';
				throw new CustomGraphicsError('Custom Layer is used in ' + names.slice(0, 8).join(', ') + more + '.', 409);
			}
			if (!tx.delete(customGraphicsLayers).where(eq(customGraphicsLayers.id, id)).run().changes) {
				throw new CustomGraphicsError('Custom Layer not found.', 404);
			}
		});
	}
}
