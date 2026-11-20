import { eq } from 'drizzle-orm';
import type { PlaybackSettings, PlaybackSettingsUpdate } from '@moirai/shared';
import { backupSettingsSchema, type BackupSettings, playbackSettingsSchema } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { settings } from '../db/schema.js';
import { currentTimestamp } from '../time.js';

/**
 * Own application-wide playback and automatic backup configuration. Parse stored values
 * through shared schemas and supply safe defaults when no settings have been persisted.
 */
export class SettingsRepository {
	constructor(private readonly db: MoiraiDatabase) {}

	/** Return persisted playback settings or safe defaults. */
	async getPlaybackSettings(): Promise<PlaybackSettings> {
		const [row] = await this.db.select().from(settings).where(eq(settings.key, 'playback'));
		return row ? playbackSettingsSchema.parse(row.value) : playbackSettingsSchema.parse({});
	}

	/** Return the saved automatic backup policy or installation defaults. */
	async getBackupSettings(): Promise<BackupSettings> {
		const [row] = await this.db.select().from(settings).where(eq(settings.key, 'backups'));
		return backupSettingsSchema.parse(row?.value ?? {});
	}

	/** Persist automatic backup policy through the existing single writer. */
	async setBackupSettings(value: BackupSettings): Promise<BackupSettings> {
		await this.db.insert(settings).values({ key: 'backups', value, updatedAt: currentTimestamp() })
			.onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: currentTimestamp() } });
		return value;
	}

	/** Persist playback settings, preserving the timeout when an older client omits it. */
	async setPlaybackSettings(value: PlaybackSettingsUpdate): Promise<PlaybackSettings> {
		const updatedAt = currentTimestamp();

		return this.db.transaction(tx => {
			const idleTimeoutSeconds = value.idleTimeoutSeconds ?? playbackSettingsSchema.parse(
				tx.select().from(settings).where(eq(settings.key, 'playback')).get()?.value ?? {},
			).idleTimeoutSeconds;
			const saved = { ...value, idleTimeoutSeconds };
			tx.insert(settings).values({ key: 'playback', value: saved, updatedAt })
				.onConflictDoUpdate({ target: settings.key, set: { value: saved, updatedAt } }).run();
			return saved;
		}, { behavior: 'immediate' });
	}
}
