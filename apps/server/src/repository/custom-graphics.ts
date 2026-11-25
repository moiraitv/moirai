import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { canonicalIdentityKey, type CustomGraphicsDetail, type CustomGraphicsSave } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { customGraphicsLayers, graphicsPresets } from '../db/schema.js';
import { parseGraphics } from '../graphics/document.js';

/** A safe failure to manage, fetch, or render a Custom Layer. */
export class CustomGraphicsError extends Error {
	constructor(message: string, readonly statusCode = 422) {
		super(message);
	}
}

/** A stored definition and the headers kept out of public responses. */
export type CustomGraphicsRecord = typeof customGraphicsLayers.$inferSelect;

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

	/** Commit a definition under a stable ID and a case-insensitive unique name. */
	save(draft: CustomGraphicsSave, id?: string): string {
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
			return record.id;
		});
	}

	/** Keep every reference valid, including in presets that are currently unassigned. */
	delete(id: string): void {
		this.db.transaction(tx => {
			const presets = tx.select({ name: graphicsPresets.name, yaml: graphicsPresets.yaml }).from(graphicsPresets)
				.orderBy(asc(graphicsPresets.nameKey)).all();
			const names = presets.filter(({ yaml }) => parseGraphics(yaml).layers.some(layer => layer.kind === 'custom' && layer.customLayerId === id))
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
