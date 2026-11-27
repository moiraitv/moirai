import { programConfigSchema, programMetadataSchema, type ProgramConfig, type ProgramMetadata } from '@moirai/shared';
import type { schedulingPrograms } from '../db/schema.js';
import type { CursorCompatibleProgram } from '../scheduling/ai-cursor.js';

/** Store custom text fields and cursor compatibility alongside the scheduling config. */
export type StoredProgramConfig = ProgramConfig & { legacyAiCursorFingerprint?: string; metadata?: ProgramMetadata };

/** Decode scheduling config and metadata while retaining private cursor compatibility. */
export function programFromRow(row: typeof schedulingPrograms.$inferSelect, includeSourceUrl = false): CursorCompatibleProgram {
	const { legacyAiCursorFingerprint, metadata } = row.config as StoredProgramConfig;
	const config = programConfigSchema.parse(row.config);
	return { id: row.id, name: row.name, config,
		createdAt: row.createdAt, updatedAt: row.updatedAt,
		...(config.type === 'external-media' ? {
			hasSourceUrl: Boolean(row.externalMediaUrl), ...(includeSourceUrl ? { sourceUrl: row.externalMediaUrl } : {}),
		} : {}),
		...(metadata === undefined ? {} : { metadata: programMetadataSchema.parse(metadata) }),
		...(typeof legacyAiCursorFingerprint === 'string' && /^[a-f0-9]{64}$/.test(legacyAiCursorFingerprint) ? { legacyAiCursorFingerprint } : {}) };
}
