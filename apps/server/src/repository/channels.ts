import { SchedulingValidationError } from '../scheduling/validation.js';
import { GraphicsRepository } from './graphics.js';
import { applyDefaultEncodingProfile, applyEncodingProfile } from './encoding-profiles.js';
import { validateGuideTemplateReference } from './guide-templates.js';
import { validateCreditReference } from './subtitle-validation.js';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Channel, ChannelCreate, ChannelUpdate, IntroCreditSkipping } from '@moirai/shared';
import { canonicalChannelNumberKey, effectiveChannelTvgId, introCreditSkippingChanged, normalizeIntroCreditSkipping } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { channels, channelSchedules } from '../db/schema.js';
import { ResourceIdentityConflictError } from './resource-identity.js';
import { currentTimestamp } from '../time.js';

/** Validate opt-in graphics assignments at the same boundary as channel persistence. */
function validateGraphicsReference(db: MoiraiDatabase, id: string | null | undefined): void {
	if (id && !new GraphicsRepository(db).get(id)) {
		throw new SchedulingValidationError('Graphics preset does not exist');
	}
}

/**
 * Own persisted channel identity, presentation, normalization, and logo references. This repository
 * enforces canonical channel-number uniqueness and keeps derived XMLTV identity synchronized with
 * authored channel changes.
 */
export class ChannelRepository {
	constructor(private readonly db: MoiraiDatabase) {}

	/** List channels in channel-number order. */
	async listChannels(): Promise<Channel[]> {
		const rows = await this.db.select().from(channels).orderBy(asc(channels.number));
		return rows.map((row) => ({
			...row.config,
			enabled: row.config.enabled ?? true,
			id: row.id,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		}));
	}

	/** Load only authored skip policies for scheduled channels in one batched read. */
	async listChannelIntroCreditSkipping(): Promise<Map<string, IntroCreditSkipping>> {
		const rows = await this.db.select({ id: channels.id,
			raw: sql<string>`json_extract(${channels.config}, '$.introCreditSkipping')` })
			.from(channelSchedules).innerJoin(channels, eq(channels.id, channelSchedules.channelId))
			.where(sql`json_type(${channels.config}, '$.introCreditSkipping') = 'object'`);
		return new Map(rows.map(row => [row.id, JSON.parse(row.raw) as IntroCreditSkipping]));
	}

	/** Return a channel by identifier. */
	async getChannel(id: string): Promise<Channel | null> {
		const [row] = await this.db.select().from(channels).where(eq(channels.id, id));
		return row
			? { ...row.config, enabled: row.config.enabled ?? true, id: row.id, createdAt: row.createdAt, updatedAt: row.updatedAt }
			: null;
	}

	/** Return a channel by its canonicalized public number. */
	async getChannelByNumber(number: string): Promise<Channel | null> {
		const [row] = await this.db
			.select()
			.from(channels)
			.where(eq(channels.numberKey, canonicalChannelNumberKey(number)));
		return row
			? { ...row.config, enabled: row.config.enabled ?? true, id: row.id, createdAt: row.createdAt, updatedAt: row.updatedAt }
			: null;
	}

	/** Create a channel with its stable Moirai XMLTV identifier. */
	async createChannel(input: ChannelCreate, useDefaultProfile = false): Promise<Channel> {
		input = { ...input, introCreditSkipping: normalizeIntroCreditSkipping(input.introCreditSkipping) };
		new GraphicsRepository(this.db).validateTransitions([input.introCreditSkipping?.transitions]);
		validateGraphicsReference(this.db, input.graphicsPresetId);
		validateCreditReference(this.db, input.subtitlePreferences);
		validateGuideTemplateReference(this.db, input);
		const timestamp = currentTimestamp();
		const id = randomUUID();
		const effectiveTvgId = effectiveChannelTvgId({ id, number: input.number });
		const numberKey = canonicalChannelNumberKey(input.number);

		this.db.transaction((tx) => {
			const numberConflict = tx
				.select({ id: channels.id })
				.from(channels)
				.where(eq(channels.numberKey, numberKey))
				.get();
			if (numberConflict) {
				throw new ResourceIdentityConflictError('channel-number');
			}

			tx.insert(channels)
				.values({
					id,
					number: input.number,
					numberKey,
					name: input.name,
					effectiveTvgId,
					config: useDefaultProfile ? applyDefaultEncodingProfile(tx, input) : applyEncodingProfile(tx, input),
					createdAt: timestamp,
					updatedAt: timestamp,
				})
				.run();
		});

		return (await this.getChannel(id))!;
	}

	/** Merge channel changes and refresh the derived Moirai XMLTV identifier. */
	async updateChannel(id: string, input: ChannelUpdate): Promise<Channel | null> {
		const current = await this.getChannel(id);
		if (!current) {
			return null;
		}

		const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...currentConfig } = current;
		void _id;
		void _createdAt;
		void _updatedAt;
		const config = { ...currentConfig, ...input,
			introCreditSkipping: normalizeIntroCreditSkipping(input.introCreditSkipping ?? current.introCreditSkipping) } as ChannelCreate;
		new GraphicsRepository(this.db).validateTransitions([config.introCreditSkipping?.transitions]);
		validateGraphicsReference(this.db, input.graphicsPresetId);
		if (input.subtitlePreferences !== undefined) {
			validateCreditReference(this.db, input.subtitlePreferences);
		}
		validateGuideTemplateReference(this.db, config);
		const effectiveTvgId = effectiveChannelTvgId({ id, number: config.number });
		const numberKey = canonicalChannelNumberKey(config.number);
		const updatedAt = currentTimestamp();

		this.db.transaction((tx) => {
			const numberConflict = tx
				.select({ id: channels.id })
				.from(channels)
				.where(and(eq(channels.numberKey, numberKey), sql`${channels.id} <> ${id}`))
				.get();
			if (numberConflict) {
				throw new ResourceIdentityConflictError('channel-number');
			}

			tx.update(channels)
				.set({
					number: config.number,
					numberKey,
					name: config.name,
					effectiveTvgId,
					config: applyEncodingProfile(tx, config),
					updatedAt,
				})
				.where(eq(channels.id, id))
				.run();
			// Catalog recovery must honor the usual cutover for an authored Channel default.
			if (introCreditSkippingChanged(current.introCreditSkipping, config.introCreditSkipping)) {
				tx.update(channelSchedules).set({ updatedAt }).where(eq(channelSchedules.channelId, id)).run();
			}
		});

		return this.getChannel(id);
	}

	/** Replace only the logo reference using a channel already fetched by the request. */
	async updateChannelLogo(channel: Channel, logo: string | null): Promise<Channel> {
		const { id, createdAt, updatedAt: _updatedAt, ...currentConfig } = channel;
		void _updatedAt;
		const updatedAt = currentTimestamp();
		const config = { ...currentConfig, logo } as ChannelCreate;
		await this.db.update(channels).set({ config: sql`json_set(${channels.config}, '$.logo', ${logo})`, updatedAt }).where(eq(channels.id, id));
		return { ...config, id, createdAt, updatedAt };
	}

	/** Remove a channel and report whether it existed. */
	async deleteChannel(id: string): Promise<boolean> {
		const result = await this.db.delete(channels).where(eq(channels.id, id));
		return result.changes > 0;
	}
}
