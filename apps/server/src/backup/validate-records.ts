import type Database from 'better-sqlite3';
import { z } from 'zod';
import { validateLibrarySources } from './validate-library-sources.js';
import { BackupContentError } from './errors.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { scheduleTemplates, scheduleSlots, scheduleBoundaries } from '../db/schema.js';
import {
	channelCreateSchema, programConfigSchema, programMetadataSchema, encodingProfileCreateSchema, channelScheduleConfigSchema,
	fillerPresetCreateSchema, midRollPresetCreateSchema, guideTemplateSourcesSchema,
	sourceIdentitySchema, scheduleTemplateCreateSchema, externalResolverCreateSchema, DIRECT_EXTERNAL_RESOLVER_ID, canonicalIdentityKey,
	parseExternalMediaUrl,
} from '@moirai/shared';

/** Validate configuration payloads after historical migrations have supplied current defaults. */
export function validateConfigurationRecords(sqlite: Database.Database): void {
	const configurations: Array<[string, string, z.ZodType]> = [
		['channels', 'config', channelCreateSchema],
		['encoding_profiles', 'config', encodingProfileCreateSchema],
		['channel_schedules', 'config', channelScheduleConfigSchema],
		['guide_templates', 'sources', guideTemplateSourcesSchema],
	];
	for (const [table, column, schema] of configurations) {
		for (const row of sqlite.prepare(`SELECT "${column}" AS value FROM "${table}"`).iterate() as Iterable<{ value: string }>) {
			schema.parse(JSON.parse(row.value));
		}
	}
	validateLibrarySources(sqlite);
	validateProgramRecords(sqlite);
	for (const row of sqlite.prepare('SELECT id, name_key, config FROM external_resolvers').iterate() as Iterable<{ id: string; name_key: string; config: string }>) {
		const config = externalResolverCreateSchema.parse(JSON.parse(row.config));
		if (!z.uuid().safeParse(row.id).success || row.id === DIRECT_EXTERNAL_RESOLVER_ID || row.name_key !== canonicalIdentityKey(config.name)) {
			throw new BackupContentError('Backup contains an invalid external resolver identity');
		}
	}
	if (sqlite.prepare(`SELECT 1 FROM scheduling_programs AS p
		LEFT JOIN external_resolvers AS r ON r.id = json_extract(p.config, '$.resolverId')
		WHERE json_extract(p.config, '$.resolverId') != ? AND r.id IS NULL LIMIT 1`).get(DIRECT_EXTERNAL_RESOLVER_ID)) {
		throw new BackupContentError('Backup contains a Program with a missing external resolver');
	}
	validateScheduleTemplates(sqlite);
	for (const row of sqlite.prepare('SELECT kind,config FROM filler_presets').iterate() as Iterable<{ kind: string; config: string }>) {
		(row.kind === 'mid-roll' ? midRollPresetCreateSchema : fillerPresetCreateSchema).parse(JSON.parse(row.config));
	}
	for (const row of sqlite.prepare('SELECT accepted_source_identity AS identity FROM libraries WHERE accepted_source_identity IS NOT NULL').iterate() as Iterable<{ identity: string }>) {
		sourceIdentitySchema.parse(JSON.parse(row.identity));
	}
}

/** Accept saved source URLs only for compatible External Media Programs. Legacy archives may omit them. */
function validateProgramRecords(sqlite: Database.Database): void {
	const schema = programConfigSchema.and(z.object({ metadata: programMetadataSchema.optional() }));
	const rows = sqlite.prepare('SELECT config, external_media_url AS sourceUrl FROM scheduling_programs');
	for (const row of rows.iterate() as Iterable<{ config: string; sourceUrl: string | null }>) {
		const config = schema.parse(JSON.parse(row.config));
		if (row.sourceUrl !== null && (config.type !== 'external-media' || !parseExternalMediaUrl(row.sourceUrl, config.sourceType).url)) {
			throw new BackupContentError('Backup contains an invalid External Media Program source URL');
		}
	}
}

/** Parse authored schedule JSON through the same columns and shared contracts used by editors. */
function validateScheduleTemplates(sqlite: Database.Database): void {
	const db = drizzle(sqlite);
	const templates = db.select().from(scheduleTemplates).all();
	const slots = db.select().from(scheduleSlots).all();
	const boundaries = db.select().from(scheduleBoundaries).all();
	for (const template of templates) {
		scheduleTemplateCreateSchema.parse({
			...template,
			graphicsAssignment: template.graphicsAssignment ?? undefined,
			introCreditSkipping: template.introCreditSkipping ?? undefined,
			fillerTransitions: template.fillerTransitions ?? undefined,
			slots: slots.filter(slot => slot.templateId === template.id)
				.map(slot => ({ ...slot, graphicsAssignment: slot.graphicsAssignment ?? undefined,
					introCreditSkipping: slot.introCreditSkipping ?? undefined, fillerTransitions: slot.fillerTransitions ?? undefined })),
			boundaries: boundaries.filter(boundary => boundary.templateId === template.id),
		});
	}
}
