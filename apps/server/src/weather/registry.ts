import {
	MOCK_WEATHER_SOURCE, weatherDate, weatherSourceSaveSchema, weatherSourceTestResultSchema, withWeatherSolar, type WeatherSnapshot, type WeatherSourceDetail,
	type WeatherSourceSummary, type WeatherSourceTestResult,
} from '@moirai/shared';
import type { z } from 'zod';
import { WeatherSourceError, weatherSourceCredentials, weatherSourceDetail, type WeatherSourceRecord, type WeatherSourceRepository } from '../repository/weather-sources.js';
import { fetchCustomWeather } from './custom.js';
import { NOAA_RETRY_MS, NoaaWeather } from './noaa.js';
import { OpenMeteo } from './open-meteo.js';
import { OpenWeatherMap } from './openweathermap.js';
import { solarDay } from './solar.js';
import { validateWeatherKey, WeatherKit, WeatherProviderError, type WeatherLocation } from './weatherkit.js';

/** Capture the provider and its scheduling policies for one refresh sequence. */
export interface ActiveWeatherSource {
	refreshMinutes: number;
	solarFromDaily?: boolean;
	minRetryMs?: number;
	fetch(location: WeatherLocation, signal: AbortSignal): Promise<WeatherSnapshot>;
}

/** Bound manual tests independently from scheduled weather requests. */
const testTimeoutMs = 8_000;

/** Check new keys before persistence without exposing the underlying parser's error. */
async function checkDraft(draft: z.output<typeof weatherSourceSaveSchema>): Promise<void> {
	if (draft.config.type === 'weatherkit' && draft.credentials?.privateKey) {
		await validateWeatherKey(draft.credentials.privateKey).catch(() => {
			throw new WeatherSourceError('Enter or upload a valid WeatherKit .p8 private key.', 422);
		});
	}
}

/** Keep configured sources in memory so scheduling and rendering never need a database lookup. */
export class WeatherRegistry {
	private records = new Map<string, WeatherSourceRecord>();
	private providers = new Map<string, ActiveWeatherSource>();
	private readonly lifetime = new AbortController();
	private testing = false;
	/** Notify playout after a committed change to the source's effective configuration. */
	onChange?: (id: string, availabilityChanged: boolean) => void;

	constructor(
		private readonly repository: WeatherSourceRepository,
		private readonly apple = new WeatherKit(),
		private readonly noaa = new NoaaWeather(),
		private readonly meteo = new OpenMeteo(),
		private readonly openWeather = new OpenWeatherMap(),
	) {
		this.reload();
	}

	/** Return the redacted source names and availability for both pickers and Settings. */
	list(): WeatherSourceSummary[] {
		return [...this.records.values()].map(record => {
			const { id, type, name, status } = weatherSourceDetail(record);
			return { id, type, name, status };
		});
	}

	/** Return editable fields and credential presence without credential values. */
	detail(id: string): WeatherSourceDetail {
		return weatherSourceDetail(this.record(id));
	}

	/** Validate a draft, then publish the configuration acknowledged by the SQLite writer. */
	async save(draft: z.output<typeof weatherSourceSaveSchema>, id?: string): Promise<WeatherSourceDetail> {
		await checkDraft(draft);
		const before = id ? this.records.get(id) : undefined;
		const detail = await this.repository.save(draft.config, draft.credentials, id);
		this.reload();
		const after = this.record(detail.id);
		if (JSON.stringify(before) !== JSON.stringify(after)) {
			this.onChange?.(detail.id, detail.status === 'available' && (!before || weatherSourceDetail(before).status !== 'available'));
		}
		return detail;
	}

	/** Remove an unreferenced source and cancel active work for its former configuration. */
	async delete(id: string): Promise<void> {
		await this.repository.delete(id);
		this.reload();
		this.onChange?.(id, true);
	}

	/** Capture an available provider, keeping credentials in the request closure. */
	active(id: string): ActiveWeatherSource | undefined {
		return this.providers.get(id);
	}

	/** Check availability without starting a request or warranting upstream coverage. */
	available(id: string): boolean {
		return id === MOCK_WEATHER_SOURCE || this.providers.has(id);
	}

	/** Test a draft at the chosen coordinates without writing it or populating the live cache. */
	async test(draft: z.output<typeof weatherSourceSaveSchema> & { id?: string | undefined; location: WeatherLocation }, signal: AbortSignal): Promise<WeatherSourceTestResult> {
		if (this.testing || this.lifetime.signal.aborted) {
			throw new WeatherSourceError('A weather source test is already in progress.', 503);
		}
		this.testing = true;
		try {
			await checkDraft(draft);
			const saved = draft.id ? this.record(draft.id) : undefined;
			const source = this.provider(draft.config, weatherSourceCredentials(draft.config, draft.credentials, saved), true);
			if (!source) {
				throw new WeatherSourceError('Enter the credentials required by this weather source.', 422);
			}

			const timeout = AbortSignal.timeout(testTimeoutMs);
			const operation = AbortSignal.any([signal, this.lifetime.signal, timeout]);
			try {
				const result = await source.fetch(draft.location, operation);
				let current = result.current?.value;
				let daily = result.daily?.value;
				if (result.localSolar) {
					const day = weatherDate(result.fetchedAt, result.zone);
					current = current && withWeatherSolar(current, solarDay(day, result.zone, draft.location));
					daily = daily?.map(reading => withWeatherSolar(reading, solarDay(reading.date, result.zone, draft.location)));
				}
				return weatherSourceTestResultSchema.parse({ zone: result.zone, current, daily,
					warnings: result.warnings?.length ? result.warnings : undefined });
			}
			catch (error) {
				const message = timeout.aborted ? 'The weather source took too long to respond.' : error instanceof WeatherProviderError
					? error.message : 'The weather source could not be reached or returned unsupported data.';
				throw new WeatherSourceError(message, 422);
			}
		}
		finally {
			this.testing = false;
		}
	}

	/** Stop draft testing while the demand coordinator stops scheduled requests. */
	close(): void {
		this.lifetime.abort();
	}

	/** Read one record from the last committed registry snapshot. */
	private record(id: string): WeatherSourceRecord {
		const record = this.records.get(id);
		if (!record) {
			throw new WeatherSourceError('Weather source not found', 404);
		}
		return record;
	}

	/** Swap in one complete read after each administrative write. */
	private reload(): void {
		this.records = new Map(this.repository.all().map(record => [record.id, record]));
		this.providers.clear();
		for (const { id, config, credentials } of this.records.values()) {
			const active = this.provider(config, credentials);
			if (active) {
				this.providers.set(id, active);
			}
		}
	}

	/** Bind the saved credentials and choose provider-specific deadlines and solar behavior. */
	private provider(config: WeatherSourceDetail['config'], credentials: WeatherSourceRecord['credentials'], test = false): ActiveWeatherSource | undefined {
		const { refreshMinutes } = config;
		if (config.type === 'weatherkit') {
			const privateKey = credentials?.privateKey;
			const provider = test ? new WeatherKit() : this.apple;
			return privateKey ? { refreshMinutes, solarFromDaily: true, fetch: (location, signal) => provider.fetch({ ...config, privateKey }, location, signal) } : undefined;
		}
		if (config.type === 'noaa') {
			const provider = test ? new NoaaWeather() : this.noaa;
			return { refreshMinutes, minRetryMs: NOAA_RETRY_MS, fetch: (location, signal) => provider.fetch(config, location, signal) };
		}
		const apiKey = credentials?.apiKey;
		if (config.type === 'open-meteo') {
			return config.access === 'public' || apiKey ? { refreshMinutes, solarFromDaily: true,
				fetch: (location, signal) => this.meteo.fetch(config.access === 'commercial' ? apiKey : undefined, location, signal) } : undefined;
		}
		if (config.type === 'openweathermap') {
			return apiKey ? { refreshMinutes, fetch: (location, signal) => this.openWeather.fetch(apiKey, location, signal) } : undefined;
		}
		const headers = credentials?.headers;
		return !config.requiresHeaders || headers ? { refreshMinutes, fetch: (location, signal) => fetchCustomWeather(config, headers, location, signal) } : undefined;
	}
}
