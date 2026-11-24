import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { canonicalIdentityKey, SAMPLE_WEATHER_NAME, weatherEndpoint, weatherSourceRequiresApiKey, type WeatherSourceConfig, type WeatherSourceCredentials, type WeatherSourceDetail } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { graphicsPresets, weatherSources } from '../db/schema.js';
import { validateGraphicsDocument } from './graphics.js';

/** Public administration failures that exclude private provider data. */
export class WeatherSourceError extends Error {
	constructor(message: string, readonly statusCode = 409) {
		super(message);
	}
}

/** A persisted definition and its write-only credentials. */
export type WeatherSourceRecord = typeof weatherSources.$inferSelect;

/** Reuse secrets for the same provider and Custom origin, or replace them explicitly. */
export function weatherSourceCredentials(config: WeatherSourceConfig, draft?: WeatherSourceCredentials, previous?: WeatherSourceRecord): WeatherSourceCredentials | null {
	if (config.type === 'weatherkit') {
		const privateKey = draft?.privateKey ?? (previous?.config.type === 'weatherkit' ? previous.credentials?.privateKey : undefined);
		return privateKey ? { privateKey } : null;
	}
	if (weatherSourceRequiresApiKey(config)) {
		const apiKey = draft?.apiKey ?? (previous?.config.type === config.type && weatherSourceRequiresApiKey(previous.config)
			? previous.credentials?.apiKey : undefined);
		return apiKey ? { apiKey } : null;
	}
	if (config.type !== 'custom') {
		return null;
	}
	const saved = previous?.config.type === 'custom' && weatherEndpoint(previous.config.endpoint, 0, 0).origin === weatherEndpoint(config.endpoint, 0, 0).origin
		? previous.credentials?.headers : undefined;
	const headers = draft?.headers ?? saved;
	return headers && Object.keys(headers).length ? { headers } : null;
}

/** Project a persisted definition without exposing credential values. */
export function weatherSourceDetail(record: WeatherSourceRecord): WeatherSourceDetail {
	const { id, config, credentials } = record;
	const needsApiKey = weatherSourceRequiresApiKey(config);
	const hasCredentials = Boolean(needsApiKey ? credentials?.apiKey : credentials?.privateKey || credentials?.headers);
	const needsCredentials = needsApiKey || config.type === 'weatherkit' || config.type === 'custom' && config.requiresHeaders;
	return { id, config, name: config.name, type: config.type, status: needsCredentials && !hasCredentials ? 'needs-credentials' : 'available', hasCredentials };
}

/** Persist named sources and prevent removing references owned by Graphics. */
export class WeatherSourceRepository {
	constructor(private readonly db: MoiraiDatabase) {}

	/** Load source definitions for the in-memory registry. */
	all(): WeatherSourceRecord[] {
		return this.db.select().from(weatherSources).orderBy(asc(weatherSources.nameKey)).all();
	}

	/** Commit a complete source under a unique name and immutable provider type. */
	save(config: WeatherSourceConfig, draft?: WeatherSourceCredentials, id?: string): WeatherSourceDetail {
		return this.db.transaction(tx => {
			const previous = id ? tx.select().from(weatherSources).where(eq(weatherSources.id, id)).get() : undefined;
			if (id && !previous) {
				throw new WeatherSourceError('Weather source not found', 404);
			}
			if (previous && previous.config.type !== config.type) {
				throw new WeatherSourceError('The type of a saved weather source cannot be changed.');
			}

			const nameKey = canonicalIdentityKey(config.name);
			const conflict = tx.select({ id: weatherSources.id }).from(weatherSources).where(eq(weatherSources.nameKey, nameKey)).get();
			if (conflict && conflict.id !== id || nameKey === canonicalIdentityKey(SAMPLE_WEATHER_NAME)) {
				throw new WeatherSourceError('A weather source with that name already exists.');
			}

			const credentials = weatherSourceCredentials(config, draft, previous);
			const normalized = config.type === 'custom' && credentials?.headers ? { ...config, requiresHeaders: true } : config;
			const record = { id: id ?? randomUUID(), nameKey, config: normalized, credentials };
			const detail = weatherSourceDetail(record);
			if (detail.status === 'needs-credentials') {
				throw new WeatherSourceError('Enter the credentials required by this weather source.', 422);
			}

			tx.insert(weatherSources).values(record).onConflictDoUpdate({ target: weatherSources.id, set: record }).run();
			return detail;
		});
	}

	/** Prevent deleting sources still used by any saved graphics preset. */
	delete(id: string): void {
		this.db.transaction(tx => {
			const presets = tx.select({ name: graphicsPresets.name, yaml: graphicsPresets.yaml }).from(graphicsPresets).orderBy(asc(graphicsPresets.nameKey)).all();
			const references = presets.filter(({ yaml }) => {
				try {
					return validateGraphicsDocument(yaml).layers.some(layer => layer.kind === 'weather' && layer.weather.source === id);
				}
				catch {
					return false;
				}
			});
			if (references.length) {
				const names = references.slice(0, 8).map(preset => preset.name).join(', ');
				const remaining = references.length - 8;
				throw new WeatherSourceError('Weather source is assigned in ' + names + (remaining > 0 ? ' and ' + remaining + ' more presets.' : '.'));
			}
			if (!tx.delete(weatherSources).where(eq(weatherSources.id, id)).run().changes) {
				throw new WeatherSourceError('Weather source not found', 404);
			}
		});
	}
}
