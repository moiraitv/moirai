import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import {
	canonicalIdentityKey, DIRECT_EXTERNAL_RESOLVER, DIRECT_EXTERNAL_RESOLVER_ID,
	externalResolverSummarySchema, type ExternalResolver, type ExternalResolverCreate, type ExternalResolverSummary,
} from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { externalProviderOutages, externalResolvers, schedulingPrograms } from '../db/schema.js';
import { SchedulingValidationError } from '../scheduling/validation.js';

/** Safe administration errors for missing, immutable, or referenced resolvers. */
export class ExternalResolverError extends Error {
	constructor(message: string, readonly statusCode = 409) {
		super(message);
	}
}

/** Check an HLS Program's resolver in the same transaction that writes its reference. */
export function validateExternalResolver(db: Pick<MoiraiDatabase, 'select'>, id?: string): void {
	if (id && id !== DIRECT_EXTERNAL_RESOLVER_ID
		&& !db.select({ id: externalResolvers.id }).from(externalResolvers).where(eq(externalResolvers.id, id)).get()) {
		throw new SchedulingValidationError('Selected external resolver does not exist');
	}
}

/** A saved HLS address and the resolver assigned to it in the same SQLite snapshot. */
export interface SavedExternalHlsSource {
	url: string | null;
	resolverId: string | null;
	resolver: ExternalResolverCreate | null;
	outageSince: number | null;
}

/** Ignore presentation-only renames when matching a provider observation to a saved source. */
export function sameProvider(left: SavedExternalHlsSource, right: SavedExternalHlsSource): boolean {
	return left.url === right.url && left.resolverId === right.resolverId
		&& left.resolver?.script === right.resolver?.script && left.resolver?.enabled === right.resolver?.enabled
		&& JSON.stringify(left.resolver?.publicOrigins) === JSON.stringify(right.resolver?.publicOrigins)
		&& JSON.stringify(left.resolver?.lanOrigins) === JSON.stringify(right.resolver?.lanOrigins);
}

/** Persist reusable scripts and prevent dangling references from scheduled Programs. */
export class ExternalResolverRepository {
	constructor(private readonly db: MoiraiDatabase) {}

	/** List metadata without loading script bodies into the Program editor. */
	list(): ExternalResolverSummary[] {
		const records = this.db.select({
			id: externalResolvers.id,
			name: sql<string>`json_extract(${externalResolvers.config}, '$.name')`,
			enabled: sql<number>`json_extract(${externalResolvers.config}, '$.enabled')`,
		}).from(externalResolvers).orderBy(asc(externalResolvers.nameKey)).all();
		return [externalResolverSummarySchema.parse(DIRECT_EXTERNAL_RESOLVER),
			...records.map(row => ({ ...row, enabled: Boolean(row.enabled), isBuiltin: false }))];
	}

	/** Read editable details for one resolver. */
	get(id: string): ExternalResolver | null {
		if (id === DIRECT_EXTERNAL_RESOLVER_ID) {
			return DIRECT_EXTERNAL_RESOLVER;
		}
		const row = this.db.select().from(externalResolvers).where(eq(externalResolvers.id, id)).get();
		return row ? { ...row.config, id, isBuiltin: false } : null;
	}

	/** Resolve the root feed's input and current script in one read. */
	hlsSource(programId: string): SavedExternalHlsSource | undefined {
		const resolverId = sql<string | null>`json_extract(${schedulingPrograms.config}, '$.resolverId')`;
		return this.db.select({ url: schedulingPrograms.externalMediaUrl, resolverId, resolver: externalResolvers.config, outageSince: externalProviderOutages.since })
			.from(schedulingPrograms).leftJoin(externalResolvers, eq(externalResolvers.id, resolverId))
			.leftJoin(externalProviderOutages, eq(externalProviderOutages.programId, schedulingPrograms.id))
			.where(sql`${schedulingPrograms.id} = ${programId} and json_extract(${schedulingPrograms.config}, '$.sourceType') = 'hls-live'`).get();
	}

	/** Persist only a transition for the exact input and execution settings that were checked. */
	async setOutage(programId: string, source: SavedExternalHlsSource, since: number | null): Promise<void> {
		this.db.transaction(tx => {
			const current = this.hlsSource(programId);
			if (!current || !sameProvider(current, source)) {
				return;
			}
			if (since === null) {
				tx.delete(externalProviderOutages).where(eq(externalProviderOutages.programId, programId)).run();
			}
			else {
				// Recovery and a new outage can coalesce while an older write is pending.
				tx.insert(externalProviderOutages).values({ programId, since })
					.onConflictDoUpdate({ target: externalProviderOutages.programId, set: { since } }).run();
			}
		});
	}

	/** Read display fields for every external Program without returning source addresses or scripts. */
	healthSources() {
		const resolverId = sql<string | null>`json_extract(${schedulingPrograms.config}, '$.resolverId')`;
		return this.db.select({
			programId: schedulingPrograms.id,
			name: schedulingPrograms.name,
			enabled: sql<number | null>`json_extract(${externalResolvers.config}, '$.enabled')`,
			hook: sql<number | null>`instr(json_extract(${externalResolvers.config}, '$.script'), 'checkAvailability')`,
		}).from(schedulingPrograms)
			.leftJoin(externalResolvers, eq(externalResolvers.id, resolverId))
			.where(sql`json_extract(${schedulingPrograms.config}, '$.type') = 'external-media'`)
			.orderBy(asc(schedulingPrograms.nameKey)).all();
	}

	/** Create or replace a custom resolver with case-insensitive name uniqueness. */
	async save(input: ExternalResolverCreate, id?: string): Promise<ExternalResolver> {
		if (id === DIRECT_EXTERNAL_RESOLVER_ID) {
			throw new ExternalResolverError('Direct URL is a built-in resolver');
		}
		return this.db.transaction(tx => {
			const nameKey = canonicalIdentityKey(input.name);
			const conflict = tx.select({ id: externalResolvers.id }).from(externalResolvers).where(eq(externalResolvers.nameKey, nameKey)).get();
			if (conflict && conflict.id !== id) {
				throw new ExternalResolverError('An external resolver with that name already exists');
			}

			const record = { id: id ?? randomUUID(), nameKey, config: input };
			if (id) {
				if (!tx.update(externalResolvers).set(record).where(eq(externalResolvers.id, id)).run().changes) {
					throw new ExternalResolverError('External resolver not found', 404);
				}
			}
			else {
				tx.insert(externalResolvers).values(record).run();
			}
			return { ...input, id: record.id, isBuiltin: false };
		});
	}

	/** Reject removal of built-in or referenced resolvers. */
	async delete(id: string): Promise<void> {
		if (id === DIRECT_EXTERNAL_RESOLVER_ID) {
			throw new ExternalResolverError('Direct URL is a built-in resolver');
		}
		this.db.transaction(tx => {
			const program = tx.select({ name: schedulingPrograms.name }).from(schedulingPrograms)
				.where(sql`json_extract(${schedulingPrograms.config}, '$.resolverId') = ${id}`).limit(1).get();
			if (program) {
				throw new ExternalResolverError(`External resolver is used by Program ${program.name}`);
			}
			if (!tx.delete(externalResolvers).where(eq(externalResolvers.id, id)).run().changes) {
				throw new ExternalResolverError('External resolver not found', 404);
			}
		});
	}
}
