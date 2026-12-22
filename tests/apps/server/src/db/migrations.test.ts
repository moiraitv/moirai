import { runMigrationsInWorker } from '@server/db/migrations.js';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { CAMERA_PASSTHROUGH_ENCODING_PROFILE, SECONDS_PER_SCHEDULING_DAY, channelCreateSchema, scheduleTemplateCreateSchema, segmentFadePresetIds } from '@moirai/shared';
import { createDatabase } from '@server/db/index.js';
import { Repository } from '@server/repository/index.js';
import { materializeScheduleGuide, readCommittedChannelScheduleGuide } from '@server/guide/schedule-guide.js';
import { buildEtvPlayoutFiles } from '@server/playback/playout-output.js';
import { applyPendingMigrations } from '@server/db/migrations.js';
import { TimelineMaterializer } from '@server/scheduling/timeline-materializer.js';
import { inputFingerprint } from '@server/scheduling/input-fingerprint.js';

interface MigrationJournalEntry {
	idx: number;
	version: string;
	when: number;
	tag: string;
	breakpoints: boolean;
}

interface MigrationJournal {
	version: string;
	dialect: string;
	entries: MigrationJournalEntry[];
}

type SqliteDatabase = InstanceType<typeof Database>;
type DatabaseStep = (sqlite: SqliteDatabase, database: ReturnType<typeof createDatabase>) => void | Promise<void>;
type VerifyStep = (sqlite: SqliteDatabase, database: ReturnType<typeof createDatabase>) => void | Promise<void>;

const migrationsDir = path.resolve('drizzle');

async function migrationJournal(): Promise<MigrationJournal> {
	return JSON.parse(
		await readFile(path.join(migrationsDir, 'meta/_journal.json'), 'utf8'),
	) as MigrationJournal;
}

async function createMigrationPrefix(
	root: string,
	journal: MigrationJournal,
	priorTag: string,
): Promise<{ dir: string; prior: MigrationJournalEntry }> {
	const priorIndex = journal.entries.findIndex((entry) => entry.tag === priorTag);
	if (priorIndex < 0) {
		throw new Error(`Unknown prior migration ${priorTag}`);
	}

	const entries = journal.entries.slice(0, priorIndex + 1);
	const dir = path.join(root, 'migrations');
	await mkdir(path.join(dir, 'meta'), { recursive: true });
	await writeFile(
		path.join(dir, 'meta/_journal.json'),
		`${JSON.stringify({ ...journal, entries }, null, 2)}\n`,
	);
	await Promise.all(entries.map((entry) =>
		copyFile(path.join(migrationsDir, `${entry.tag}.sql`), path.join(dir, `${entry.tag}.sql`))));

	return { dir, prior: entries.at(-1)! };
}

function migrationMarkers(sqlite: SqliteDatabase): number[] {
	return sqlite.prepare(
		'SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at',
	).all().map((row) => Number((row as { createdAt: number }).createdAt));
}

async function upgradeFrom(
	priorTag: string,
	seed: DatabaseStep,
	verify: VerifyStep,
	worker = false,
): Promise<void> {
	const root = await mkdtemp(path.join(os.tmpdir(), 'moirai-migration-'));
	const databasePath = path.join(root, 'data', 'moirai.sqlite');
	let priorDatabase: ReturnType<typeof createDatabase> | undefined;
	let currentDatabase: ReturnType<typeof createDatabase> | undefined;

	try {
		const journal = await migrationJournal();
		const prefix = await createMigrationPrefix(root, journal, priorTag);
		priorDatabase = createDatabase(databasePath, prefix.dir);
		expect(migrationMarkers(priorDatabase.sqlite)).toEqual(
			journal.entries.slice(0, prefix.prior.idx + 1).map((entry) => entry.when),
		);
		await seed(priorDatabase.sqlite, priorDatabase);
		priorDatabase.close();
		priorDatabase = undefined;

		if (worker) {
			await runMigrationsInWorker(databasePath, migrationsDir, () => {});
		}
		currentDatabase = createDatabase(databasePath, migrationsDir);
		expect(migrationMarkers(currentDatabase.sqlite)).toEqual(
			journal.entries.map((entry) => entry.when),
		);
		await verify(currentDatabase.sqlite, currentDatabase);
	}
	finally {
		priorDatabase?.close();
		currentDatabase?.close();
		await rm(root, { recursive: true, force: true });
	}
}

/** Build recovery state with current APIs, then persist only columns present in the old schema. */
async function seedLegacyRecovery(
	legacy: SqliteDatabase,
	seed: (database: ReturnType<typeof createDatabase>) => Promise<void>,
): Promise<void> {
	const fixture = createDatabase(':memory:', migrationsDir);
	try {
		await seed(fixture);

		// Keep historical schema and migration markers intact, copying dependencies before consumers.
		for (const table of ['libraries', 'media_items', 'scheduling_programs', 'channels',
			'schedule_templates', 'schedule_slots', 'schedule_boundaries', 'channel_schedules',
			'selection_states', 'timeline_materializations', 'materialized_timeline_segments']) {
			const columns = (legacy.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>)
				.map(column => `"${column.name}"`);
			const rows = fixture.sqlite.prepare(`SELECT ${columns.join(',')} FROM "${table}"`).all() as Array<Record<string, unknown>>;
			const insert = legacy.prepare(`INSERT INTO "${table}" (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
			for (const row of rows) {
				insert.run(...Object.values(row));
			}
		}
	}
	finally {
		fixture.close();
	}
}

function insertLibrary(sqlite: SqliteDatabase, id = 'library', name = 'Library'): void {
	sqlite.prepare(
		`INSERT INTO libraries (id, name, type_key, source_type, source_config)
			VALUES (?, ?, 'movies', 'on-disk', '{}')`,
	).run(id, name);
}

function insertChannel(sqlite: SqliteDatabase, id = 'channel', number = '1'): void {
	sqlite.prepare(
		'INSERT INTO channels (id, number, name, config) VALUES (?, ?, ?, ?)',
	).run(id, number, `Channel ${number}`, '{}');
}

function insertMediaItem(
	sqlite: SqliteDatabase,
	id = 'item',
	libraryId = 'library',
): void {
	sqlite.prepare(
		`INSERT INTO media_items (
			id, library_id, stable_key, kind, title, sort_title, relative_path, playback_path,
			metadata_status, metadata, fingerprint
		) VALUES (?, ?, ?, 'movie', 'Movie', 'movie', ?, ?, 'complete', '{}', 'fingerprint')`,
	).run(id, libraryId, id, `${id}.mkv`, `/media/${id}.mkv`);
}

function insertScheduleFoundation(sqlite: SqliteDatabase): void {
	insertChannel(sqlite);
	sqlite.prepare(
		"INSERT INTO scheduling_programs (id, name, config) VALUES ('program', 'Program', '{}')",
	).run();
	sqlite.prepare(
		"INSERT INTO schedule_templates (id, name) VALUES ('template', 'Template')",
	).run();
}

describe('database compatibility migrations', () => {
	it('keeps existing template assignments when adding direct program columns', async () => {
		const channelId = '00000000-0000-4000-8000-000000000001';
		const baseId = '00000000-0000-4000-8000-000000000002';
		const specialId = '00000000-0000-4000-8000-000000000003';
		const layerId = '00000000-0000-4000-8000-000000000004';
		await upgradeFrom('0037_primary_genre', (sqlite) => {
			insertChannel(sqlite, channelId);
			sqlite.prepare('INSERT INTO schedule_templates (id, name) VALUES (?, ?), (?, ?)')
				.run(baseId, 'Base', specialId, 'Special');
			for (const [index, templateId] of [baseId, specialId].entries()) {
				const slotId = `00000000-0000-4000-8000-00000000000${index + 5}`;
				const boundaryId = `00000000-0000-4000-8000-00000000000${index + 7}`;
				sqlite.prepare(`INSERT INTO schedule_slots
					(id, template_id, position, start_seconds, state_scope, start_eligibility, filler)
					VALUES (?, ?, 0, 0, 'persistent', '{"type":"allow-overrun"}', '{"mode":"disabled"}')`)
					.run(slotId, templateId);
				sqlite.prepare(`INSERT INTO schedule_boundaries
					(id, template_id, position, left_slot_id, right_slot_id, target_seconds, policy, fallback)
					VALUES (?, ?, 0, ?, ?, 86400, 'hard', 'truncate-left')`)
					.run(boundaryId, templateId, slotId, slotId);
			}
			sqlite.prepare(`INSERT INTO channel_schedules (channel_id, default_template_id, config)
				VALUES (?, ?, ?)`)
				.run(channelId, baseId, JSON.stringify({ defaultTemplateId: baseId, layers: [], defaultFiller: null }));
			sqlite.prepare(`INSERT INTO channel_schedule_layers
				(id, channel_id, position, template_id, predicate, entry_boundary, exit_boundary)
				VALUES (?, ?, 0, ?, ?, ?, ?)`)
				.run(
					layerId,
					channelId,
					specialId,
					JSON.stringify({ type: 'time-range', startSeconds: 3600, endSeconds: 7200, negated: false }),
					JSON.stringify({ policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left', earlyStartMaxDriftSeconds: 0 }),
					JSON.stringify({ policy: 'hard', maxDriftSeconds: 0, fallback: 'truncate-left', earlyStartMaxDriftSeconds: 0 }),
				);
		}, async (sqlite, database) => {
			expect(sqlite.prepare('SELECT default_template_id AS templateId, default_program_id AS programId FROM channel_schedules').get())
				.toEqual({ templateId: baseId, programId: null });
			expect(sqlite.prepare('SELECT template_id AS templateId, program_id AS programId FROM channel_schedule_layers').get())
				.toEqual({ templateId: specialId, programId: null });
			expect(sqlite.pragma('foreign_key_check')).toEqual([]);
			const repository = new Repository(database.db);
			expect(await repository.getChannelSchedule(channelId)).toMatchObject({
				defaultTemplateId: baseId, defaultProgramId: null,
				layers: [{ id: layerId, templateId: specialId, programId: null }],
			});
			const materialized = await materializeScheduleGuide(repository, 'UTC', '2026-09-19', 1);
			expect(materialized.guide.channels).toHaveLength(1);
			expect(materialized.guide.channels[0]?.preview.segments.length).toBeGreaterThan(0);
			expect(materialized.guide.channels[0]?.preview.segments.some((segment) => segment.templateId === baseId))
				.toBe(true);
		});
	});

	it('upgrades each recent migration boundary through the production installer', async () => {
		const boundaries = [
			['0010_no_program_filler', '0011_media_probe'],
			['0011_media_probe', '0012_data_identity'],
			['0012_data_identity', '0013_integrated_playback'],
			['0013_integrated_playback', '0014_video_metadata'],
			['0014_video_metadata', '0015_source_adapters'],
			['0015_source_adapters', '0016_authentication'],
			['0016_authentication', '0017_boundary_early_start'],
			['0017_boundary_early_start', '0018_timeline_continuation'],
		] as const;

		for (const [priorTag, targetTag] of boundaries) {
			await upgradeFrom(
				priorTag,
				(sqlite) => {
					sqlite.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
						.run(`upgrade:${targetTag}`, JSON.stringify({ targetTag }));
				},
				(sqlite) => {
					const value = sqlite.prepare('SELECT value FROM settings WHERE key = ?')
						.get(`upgrade:${targetTag}`) as { value: string };
					expect(JSON.parse(value.value)).toEqual({ targetTag });
				},
			);
		}
	});

	it('upgrades pre-integrated playback data while preserving playback settings', async () => {
		await upgradeFrom(
			'0012_data_identity',
			(sqlite) => {
				sqlite.prepare("INSERT INTO settings (key, value) VALUES ('ersatztv', '{}')").run();
				sqlite.prepare(
					"INSERT INTO settings (key, value) VALUES ('playback', '{\"maxActiveSessions\":4}')",
				).run();
				sqlite.exec('CREATE TABLE publish_runs (id text PRIMARY KEY NOT NULL, status text NOT NULL)');
				sqlite.prepare("INSERT INTO publish_runs VALUES ('run', 'succeeded')").run();
			},
			(sqlite) => {
				expect(sqlite.prepare('SELECT key FROM settings ORDER BY key').all())
					.toEqual([{ key: 'playback' }]);
				expect(sqlite.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'publish_runs'",
				).get()).toBeUndefined();
			},
		);
	});

	it('adds nullable continuation checkpoints without changing committed segment state', async () => {
		await upgradeFrom('0017_boundary_early_start', (sqlite) => {
			insertChannel(sqlite);
			sqlite.prepare(`INSERT INTO materialized_timeline_segments (
				id, channel_id, template_id, slot_id, role, title, starts_at, finishes_at,
				source_start_seconds, truncated, state_delta
			) VALUES ('segment', 'channel', 'template', 'slot', 'primary', 'Movie',
				'2026-09-02T23:40:00Z', '2026-09-03T00:20:00Z', 0, 0, '[{"consumerKey":"saved"}]')`).run();
		}, (sqlite) => {
			expect(sqlite.prepare('SELECT continuation, state_delta, starts_at, finishes_at FROM materialized_timeline_segments').get())
				.toEqual({ continuation: null, state_delta: '[{"consumerKey":"saved"}]', starts_at: '2026-09-02T23:40:00Z', finishes_at: '2026-09-03T00:20:00Z' });
		});
	});

	it('upgrades pre-probe media and invalidates generated output that used NFO durations', async () => {
		await upgradeFrom(
			'0010_no_program_filler',
			(sqlite) => {
				insertLibrary(sqlite);
				insertMediaItem(sqlite);
				insertChannel(sqlite);
				sqlite.prepare('UPDATE media_items SET duration_seconds = 3600 WHERE id = ?').run('item');
				sqlite.prepare(
					`INSERT INTO timeline_materializations (
						channel_id, status, window_start, window_end, continuation_at, input_fingerprint,
						base_state, issues, committed_at
					) VALUES ('channel', 'ready', 'start', 'end', 'end', 'hash', '[]', '[]', 'now')`,
				).run();
				sqlite.prepare(
					`INSERT INTO materialized_timeline_segments (
						id, channel_id, template_id, slot_id, role, title, starts_at, finishes_at,
						source_start_seconds, truncated, state_delta
					) VALUES ('segment', 'channel', 'template', 'slot', 'primary', 'Movie',
						'start', 'end', 0, 0, '[]')`,
				).run();
			},
			(sqlite) => {
				expect(sqlite.prepare(
					`SELECT duration_seconds AS durationSeconds,
						duration_milliseconds AS durationMilliseconds, probe_status AS probeStatus
					FROM media_items`,
				).get()).toEqual({
					durationSeconds: null,
					durationMilliseconds: null,
					probeStatus: 'pending',
				});
				expect(sqlite.prepare('SELECT COUNT(*) AS count FROM materialized_timeline_segments').get())
					.toEqual({ count: 0 });
				expect(sqlite.prepare('SELECT COUNT(*) AS count FROM timeline_materializations').get())
					.toEqual({ count: 0 });
			},
		);
	});

	it('upgrades early selection state while preserving valid channel-owned cursors', async () => {
		const channelId = '00000000-0000-4000-8000-000000000001';
		await upgradeFrom(
			'0002_scheduling_foundation',
			(sqlite) => {
				insertChannel(sqlite, channelId);
				sqlite.exec(`
					DROP TABLE selection_states;
					CREATE TABLE selection_states (
						consumer_key text PRIMARY KEY NOT NULL,
						config_fingerprint text NOT NULL,
						value text NOT NULL,
						updated_at text DEFAULT CURRENT_TIMESTAMP NOT NULL
					);
				`);
				sqlite.prepare(
					`INSERT INTO selection_states (consumer_key, config_fingerprint, value)
						VALUES (?, 'fingerprint', ?)`,
				).run(
					`primary:${channelId}:template:slot:program`,
					JSON.stringify({ type: 'sequential', nextIndex: 2, lastItemId: null }),
				);
			},
			(sqlite) => {
				expect(sqlite.prepare(
					'SELECT channel_id AS channelId, value FROM selection_states',
				).get()).toEqual({
					channelId,
					value: JSON.stringify({ type: 'sequential', nextIndex: 2, lastItemId: null }),
				});
				sqlite.prepare('DELETE FROM channels WHERE id = ?').run(channelId);
				expect(sqlite.prepare('SELECT COUNT(*) AS count FROM selection_states').get())
					.toEqual({ count: 0 });
			},
		);
	});

	it('upgrades fixed program slots to optional slots without losing boundaries', async () => {
		await upgradeFrom(
			'0004_media_availability',
			(sqlite) => {
				insertScheduleFoundation(sqlite);
				sqlite.prepare(
					`INSERT INTO channel_schedules (channel_id, default_template_id, config)
						VALUES ('channel', 'template', '{}')`,
				).run();
				sqlite.prepare(
					`INSERT INTO schedule_slots (
						id, template_id, position, start_seconds, program_id, state_scope,
						start_eligibility, filler
					) VALUES ('slot', 'template', 0, 0, 'program', 'persistent', '{}', '{}')`,
				).run();
				sqlite.prepare(
					`INSERT INTO schedule_boundaries (
						id, template_id, position, left_slot_id, right_slot_id, target_seconds,
						policy, max_drift_seconds, fallback
					) VALUES ('boundary', 'template', 0, 'slot', 'slot', 86400,
						'hard', 0, 'reject-start')`,
				).run();
			},
			(sqlite) => {
				expect(sqlite.prepare('SELECT id, program_id AS programId FROM schedule_slots').get())
					.toEqual({ id: 'slot', programId: 'program' });
				expect(sqlite.prepare(
					'SELECT id, left_slot_id AS leftSlotId FROM schedule_boundaries',
				).get()).toEqual({ id: 'boundary', leftSlotId: 'slot' });
				expect(() => sqlite.prepare(
					`INSERT INTO schedule_slots (
						id, template_id, position, start_seconds, program_id, state_scope,
						start_eligibility, filler
					) VALUES ('fall-through', 'template', 1, 3600, NULL, 'persistent', '{}', '{}')`,
				).run()).not.toThrow();
				expect(() => sqlite.prepare(
					`INSERT INTO channel_schedule_layers (
						id, channel_id, position, template_id, predicate, entry_boundary, exit_boundary
					) VALUES ('layer', 'channel', 0, 'template', '{}', '{}', '{}')`,
				).run()).not.toThrow();
			},
		);
	});

	it('upgrades boundary drift to nullable while preserving finite limits', async () => {
		await upgradeFrom(
			'0005_layered_schedules',
			(sqlite) => {
				insertScheduleFoundation(sqlite);
				for (const [id, position, start] of [['left', 0, 0], ['right', 1, 3600]] as const) {
					sqlite.prepare(
						`INSERT INTO schedule_slots (
							id, template_id, position, start_seconds, program_id, state_scope,
							start_eligibility, filler
						) VALUES (?, 'template', ?, ?, 'program', 'persistent', '{}', '{}')`,
					).run(id, position, start);
				}
				sqlite.prepare(
					`INSERT INTO schedule_boundaries (
						id, template_id, position, left_slot_id, right_slot_id, target_seconds,
						policy, max_drift_seconds, fallback
					) VALUES ('finite', 'template', 0, 'left', 'right', 3600,
						'finish-left', 5400, 'reject-start')`,
				).run();
			},
			(sqlite) => {
				expect(sqlite.prepare(
					'SELECT max_drift_seconds AS maxDriftSeconds FROM schedule_boundaries',
				).get()).toEqual({ maxDriftSeconds: 5_400 });
				expect(() => sqlite.prepare(
					`INSERT INTO schedule_boundaries (
						id, template_id, position, left_slot_id, right_slot_id, target_seconds,
						policy, max_drift_seconds, fallback
					) VALUES ('unlimited', 'template', 1, 'left', 'right', 7200,
						'finish-left', NULL, 'reject-start')`,
				).run()).not.toThrow();
			},
		);
	});

	it('adds zero early-start drift without changing existing boundary behavior', async () => {
		await upgradeFrom(
			'0016_authentication',
			(sqlite) => {
				insertScheduleFoundation(sqlite);
				for (const [id, position, start] of [['left', 0, 0], ['right', 1, 3_600]] as const) {
					sqlite.prepare(
						`INSERT INTO schedule_slots (
							id, template_id, position, start_seconds, program_id, state_scope,
							start_eligibility, filler
						) VALUES (?, 'template', ?, ?, 'program', 'persistent', '{}', '{}')`,
					).run(id, position, start);
				}
				sqlite.prepare(
					`INSERT INTO schedule_boundaries (
						id, template_id, position, left_slot_id, right_slot_id, target_seconds,
						policy, max_drift_seconds, fallback
					) VALUES ('boundary', 'template', 0, 'left', 'right', 3600,
						'finish-left', 5400, 'reject-start')`,
				).run();
			},
			(sqlite) => {
				expect(sqlite.prepare(
					`SELECT policy, max_drift_seconds AS maxDriftSeconds, fallback,
						early_start_max_drift_seconds AS earlyStartMaxDriftSeconds
					FROM schedule_boundaries WHERE id = 'boundary'`,
				).get()).toEqual({
					policy: 'finish-left',
					maxDriftSeconds: 5_400,
					fallback: 'reject-start',
					earlyStartMaxDriftSeconds: 0,
				});
			},
		);
	});

	it('upgrades to durable timelines with channel-owned cascading cleanup', async () => {
		await upgradeFrom(
			'0006_unlimited_boundary_drift',
			(sqlite) => insertChannel(sqlite),
			(sqlite) => {
				sqlite.prepare(
					`INSERT INTO timeline_materializations (
						channel_id, status, window_start, window_end, continuation_at, input_fingerprint,
						base_state, issues, committed_at
					) VALUES ('channel', 'ready', 'start', 'end', 'end', 'hash', '[]', '[]', 'now')`,
				).run();
				sqlite.prepare(
					`INSERT INTO materialized_timeline_segments (
						id, channel_id, template_id, slot_id, role, title, starts_at, finishes_at,
						source_start_seconds, truncated, state_delta
					) VALUES ('segment', 'channel', 'template', 'slot', 'dead-air', 'Dead air',
						'start', 'end', 0, 0, '[]')`,
				).run();
				sqlite.prepare("DELETE FROM channels WHERE id = 'channel'").run();
				expect(sqlite.prepare('SELECT COUNT(*) AS count FROM timeline_materializations').get())
					.toEqual({ count: 0 });
				expect(sqlite.prepare('SELECT COUNT(*) AS count FROM materialized_timeline_segments').get())
					.toEqual({ count: 0 });
			},
		);
	});

	it('upgrades no-program slots by disabling incompatible configured filler', async () => {
		await upgradeFrom(
			'0009_channel_tvg_index',
			(sqlite) => {
				insertScheduleFoundation(sqlite);
				sqlite.prepare(
					`INSERT INTO schedule_slots (
						id, template_id, position, start_seconds, program_id, state_scope,
						start_eligibility, filler
					) VALUES ('fall-through', 'template', 0, 0, NULL, 'persistent', '{}',
						'{"mode":"configured","config":{"programId":"old"}}')`,
				).run();
				sqlite.prepare(
					`INSERT INTO schedule_slots (
						id, template_id, position, start_seconds, program_id, state_scope,
						start_eligibility, filler
					) VALUES ('programmed', 'template', 1, 3600, 'program', 'persistent', '{}',
						'{"mode":"inherit"}')`,
				).run();
			},
			(sqlite) => {
				expect(sqlite.prepare('SELECT filler FROM schedule_slots WHERE id = ?')
					.get('fall-through')).toEqual({ filler: '{"mode":"disabled"}' });
				expect(sqlite.prepare('SELECT filler FROM schedule_slots WHERE id = ?')
					.get('programmed')).toEqual({ filler: '{"mode":"inherit"}' });
			},
		);
	});

	it('upgrades data identity fields without changing existing resource values', async () => {
		await upgradeFrom(
			'0011_media_probe',
			(sqlite) => {
				insertLibrary(sqlite);
				insertChannel(sqlite);
				sqlite.prepare(
					`INSERT INTO media_groups (
						id, library_id, stable_key, kind, title, sort_title, metadata
					) VALUES ('group', 'library', 'group', 'show', 'Show', 'show', '{}')`,
				).run();
				sqlite.prepare(
					"INSERT INTO scheduling_programs (id, name, config) VALUES ('program', 'Program', '{}')",
				).run();
				sqlite.prepare(
					"INSERT INTO schedule_templates (id, name) VALUES ('template', 'Template')",
				).run();
			},
			(sqlite) => {
				expect(sqlite.prepare(
					`SELECT l.name, l.name_key AS nameKey, g.title, g.source_key AS sourceKey,
						c.number_key AS numberKey, p.name_key AS programNameKey,
						t.name_key AS templateNameKey
					FROM libraries l, media_groups g, channels c, scheduling_programs p,
						schedule_templates t
					WHERE l.id = 'library' AND g.id = 'group' AND c.id = 'channel'
						AND p.id = 'program' AND t.id = 'template'`,
				).get()).toEqual({
					name: 'Library',
					nameKey: null,
					title: 'Show',
					sourceKey: null,
					numberKey: null,
					programNameKey: null,
					templateNameKey: null,
				});
				sqlite.prepare("UPDATE libraries SET name_key = 'library' WHERE id = 'library'").run();
				expect(() => {
					insertLibrary(sqlite, 'duplicate', 'Duplicate');
					sqlite.prepare("UPDATE libraries SET name_key = 'library' WHERE id = 'duplicate'").run();
				}).toThrow();
			},
		);
	});

	it('upgrades typed video metadata, aliases, and playback-part defaults', async () => {
		await upgradeFrom(
			'0013_integrated_playback',
			(sqlite) => {
				insertLibrary(sqlite);
				insertMediaItem(sqlite);
				insertChannel(sqlite);
				sqlite.prepare(
					`INSERT INTO materialized_timeline_segments (
						id, channel_id, template_id, slot_id, role, title, starts_at, finishes_at,
						source_start_seconds, truncated, state_delta
					) VALUES ('segment', 'channel', 'template', 'slot', 'primary', 'Movie',
						'start', 'end', 0, 0, '[]')`,
				).run();
			},
			(sqlite) => {
				expect(sqlite.prepare(
					`SELECT external_ids AS externalIds, artists, multipart_status AS multipartStatus,
						parts, subtitle_tracks AS subtitleTracks FROM media_items`,
				).get()).toEqual({
					externalIds: '[]',
					artists: '[]',
					multipartStatus: 'none',
					parts: '[]',
					subtitleTracks: '[]',
				});
				expect(sqlite.prepare(
					'SELECT playback_parts AS playbackParts FROM materialized_timeline_segments',
				).get()).toEqual({ playbackParts: '[]' });
				sqlite.prepare(
					`INSERT INTO media_item_aliases (alias_id, library_id, item_id)
						VALUES ('old-part', 'library', 'item')`,
				).run();
				sqlite.prepare("DELETE FROM media_items WHERE id = 'item'").run();
				expect(sqlite.prepare('SELECT COUNT(*) AS count FROM media_item_aliases').get())
					.toEqual({ count: 0 });
			},
		);
	});

	it('upgrades persisted source identities without changing their stable source keys', async () => {
		await upgradeFrom(
			'0014_video_metadata',
			(sqlite) => {
				insertLibrary(sqlite);
				sqlite.prepare(
					`UPDATE libraries SET accepted_source_identity = ?, candidate_source_identity = ?
						WHERE id = 'library'`,
				).run(
					JSON.stringify({ sourceType: 'on-disk', canonicalRoot: '/media', device: '1', inode: '2' }),
					JSON.stringify({ sourceType: 'on-disk', canonicalRoot: '/replacement', device: '3', inode: '4' }),
				);
			},
			(sqlite) => {
				const row = sqlite.prepare(
					`SELECT accepted_source_identity AS accepted,
						candidate_source_identity AS candidate FROM libraries`,
				).get() as { accepted: string; candidate: string };
				expect(JSON.parse(row.accepted)).toEqual({
					sourceType: 'on-disk',
					sourceKey: '/media',
					details: { canonicalRoot: '/media', device: '1', inode: '2' },
				});
				expect(JSON.parse(row.candidate)).toEqual({
					sourceType: 'on-disk',
					sourceKey: '/replacement',
					details: { canonicalRoot: '/replacement', device: '3', inode: '4' },
				});
			},
		);
	});

	it('upgrades to the bounded local and OIDC authentication capabilities', async () => {
		await upgradeFrom(
			'0015_source_adapters',
			(sqlite) => {
				sqlite.prepare(
					"INSERT INTO settings (key, value) VALUES ('authentication:fixture', '{\"enabled\":true}')",
				).run();
			},
			(sqlite) => {
				expect(sqlite.prepare(
					"SELECT value FROM settings WHERE key = 'authentication:fixture'",
				).get()).toEqual({ value: '{"enabled":true}' });
				sqlite.prepare(
					`INSERT INTO authentication_identities (
						id, provider, display_name, username, username_key, password_hash
					) VALUES ('local', 'local', 'Admin', 'Admin', 'admin', 'hash')`,
				).run();
				expect(() => sqlite.prepare(
					`INSERT INTO authentication_identities (
						id, provider, display_name, username, username_key, password_hash
					) VALUES ('other', 'local', 'Other', 'Other', 'other', 'hash')`,
				).run()).toThrow();
				sqlite.prepare(
					`INSERT INTO authentication_sessions (
						token_hash, identity_id, csrf_token, created_at, last_seen_at, expires_at
					) VALUES ('token', 'local', 'csrf', 'now', 'now', 'later')`,
				).run();
				sqlite.prepare(
					`INSERT INTO authentication_oidc_transactions (
						state_hash, binding_hash, code_verifier, nonce, return_to,
						logout_generation, expires_at
					) VALUES ('state', 'binding', 'verifier', 'nonce', '/', 3, 'later')`,
				).run();
				sqlite.prepare(
					'INSERT INTO authentication_oidc_logout_generation (id, generation) VALUES (1, 3)',
				).run();
				expect(() => sqlite.prepare(
					'INSERT INTO authentication_oidc_logout_generation (id, generation) VALUES (2, 4)',
				).run()).toThrow();
				sqlite.prepare(
					"INSERT INTO authentication_oidc_logout_tokens (token_hash, expires_at) VALUES ('hash', 'later')",
				).run();
				expect(sqlite.prepare(
					`SELECT binding_hash AS bindingHash, logout_generation AS logoutGeneration
						FROM authentication_oidc_transactions`,
				).get()).toEqual({ bindingHash: 'binding', logoutGeneration: 3 });
				expect(sqlite.prepare(
					`SELECT provider_configuration_hash AS providerConfigurationHash
						FROM authentication_sessions`,
				).get()).toEqual({ providerConfigurationHash: null });
				sqlite.prepare("DELETE FROM authentication_identities WHERE id = 'local'").run();
				expect(sqlite.prepare('SELECT COUNT(*) AS count FROM authentication_sessions').get())
					.toEqual({ count: 0 });
			},
		);
	});
});

it('upgrades subtitle settings without changing existing normalization or authored values', async () => {
	await upgradeFrom('0018_timeline_continuation', (sqlite) => {
		sqlite.prepare('INSERT INTO channels (id, number, number_key, name, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('subtitle-channel', '98', '98', 'Music', JSON.stringify({ number: '98', name: 'Music', subtitleMode: 'convert', customValue: 'preserved' }), '2026-09-01', '2026-09-01');
	}, (sqlite) => {
		const row = sqlite.prepare("SELECT config FROM channels WHERE id = 'subtitle-channel'").get() as { config: string };
		expect(JSON.parse(row.config)).toMatchObject({ subtitleMode: 'convert', customValue: 'preserved', subtitlePreferences: {}, subtitleFontsFolder: null });
		expect(sqlite.prepare('SELECT * FROM credit_templates WHERE is_builtin = 0').all()).toEqual([]);
		expect(sqlite.prepare('PRAGMA table_info(materialized_timeline_segments)').all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'program_ancestry', dflt_value: "'[]'" })]));
	});
});

it('upgrades existing channels to Custom while preserving every authored setting', async () => {
	const prior = { number: '98', name: 'Existing', video: { width: 640, height: 480, accel: null }, audio: { bitrateKbps: 128 }, subtitleMode: 'convert', subtitlePreferences: { language: 'eng', policy: 'forced' }, subtitleFontsFolder: '/fonts', ffmpegPath: '/custom/ffmpeg' };
	await upgradeFrom('0019_subtitles', (sqlite) => {
		sqlite.prepare('INSERT INTO channels (id, number, number_key, name, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('existing-channel', '98', '98', 'Existing', JSON.stringify(prior), '2026-09-01', '2026-09-01');
	}, (sqlite) => {
		const row = sqlite.prepare("SELECT config FROM channels WHERE id = 'existing-channel'").get() as { config: string };
		expect(JSON.parse(row.config)).toEqual({ ...prior, encodingProfileId: null });
		expect(sqlite.prepare('SELECT * FROM encoding_profiles WHERE is_builtin = 0').all()).toEqual([]);
	});
});

it('seeds presets during upgrade without replacing custom profiles or channel settings', async () => {
	const { BUILTIN_ENCODING_PROFILES, DEFAULT_ENCODING_PROFILE_ID } = await import('@moirai/shared');
	const custom = { name: '1080p', audio: { bitrateKbps: 123 }, video: { width: 987 } };
	await upgradeFrom('0020_encoding_profiles', (sqlite) => {
		sqlite.prepare('INSERT INTO encoding_profiles (id,name,name_key,config,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('custom', custom.name, '1080p', JSON.stringify(custom), 'before', 'before');
		sqlite.prepare('INSERT INTO channels (id,number,number_key,name,config,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('channel', '1', '1', 'Existing', JSON.stringify({ encodingProfileId: 'custom', ...custom }), 'before', 'before');
	}, (sqlite) => {
		const rows = sqlite.prepare('SELECT id,config,is_builtin AS isBuiltin,is_default AS isDefault FROM encoding_profiles').all() as Array<{ id: string; config: string; isBuiltin: number; isDefault: number }>;
		expect(JSON.parse(rows.find((row) => row.id === 'custom')!.config)).toEqual({ ...custom, description: '' });
		expect(rows.filter((row) => row.isDefault).map((row) => row.id)).toEqual([DEFAULT_ENCODING_PROFILE_ID]);
		for (const expected of BUILTIN_ENCODING_PROFILES) {
			const row = rows.find((row) => row.id === expected.id)!;
			expect(row.isBuiltin).toBe(1);
			expect(JSON.parse(row.config)).toMatchObject({ description: expected.description, audio: expected.audio, video: expected.video });
		}
		const channel = sqlite.prepare("SELECT config FROM channels WHERE id='channel'").get() as { config: string };
		expect(JSON.parse(channel.config)).toEqual({ encodingProfileId: 'custom', ...custom });
	});
});

it('adds descriptions to existing presets while preserving authored metadata and defaults', async () => {
	const { BUILTIN_ENCODING_PROFILES } = await import('@moirai/shared');
	const custom = { name: 'Music videos', description: 'Living room', audio: { bitrateKbps: 123 }, video: { width: 987 } };
	await upgradeFrom('0021_encoding_presets', (sqlite) => {
		sqlite.prepare('UPDATE encoding_profiles SET is_default = 0').run();
		sqlite.prepare('INSERT INTO encoding_profiles (id,name,name_key,config,is_default,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('custom', custom.name, 'music videos', JSON.stringify(custom), 1, 'before', 'before');
	}, (sqlite) => {
		const rows = sqlite.prepare('SELECT id,config,is_default AS isDefault FROM encoding_profiles').all() as Array<{ id: string; config: string; isDefault: number }>;
		expect(JSON.parse(rows.find((row) => row.id === 'custom')!.config)).toEqual(custom);
		expect(rows.filter((row) => row.isDefault).map((row) => row.id)).toEqual(['custom']);
		for (const expected of BUILTIN_ENCODING_PROFILES) {
			expect(JSON.parse(rows.find((row) => row.id === expected.id)!.config)).toMatchObject({ description: expected.description, audio: expected.audio, video: expected.video });
		}
	});
});

it('adds the camera preset without replacing a same-name profile, default, or channel assignment', async () => {
	const { id, name, ...settings } = CAMERA_PASSTHROUGH_ENCODING_PROFILE;
	const custom = {
		...settings,
		name: name.toUpperCase(),
		video: { ...settings.video, format: 'hevc' as const, width: 640 },
	};
	let channelId: string;
	let customId: string;
	await upgradeFrom('0047_external_media_programs', async (_sqlite, database) => {
		const repo = new Repository(database.db);
		const { profile } = await repo.encodingProfiles.save(custom);
		customId = profile.id;
		await repo.encodingProfiles.setDefault(customId);
		const channel = await repo.createChannel(channelCreateSchema.parse({ number: '42', name: 'Existing camera' }), true);
		channelId = channel.id;
	}, async (_sqlite, database) => {
		const repo = new Repository(database.db);
		const profiles = await repo.encodingProfiles.list();
		expect(profiles.find(profile => profile.id === id)).toMatchObject({
			...settings, name: `${name} (built-in 1)`, isBuiltin: true, isDefault: false,
		});
		expect(profiles.find(profile => profile.id === customId)).toMatchObject({
			...custom, isBuiltin: false, isDefault: true,
		});
		expect(await repo.getChannel(channelId)).toMatchObject({ encodingProfileId: customId, audio: custom.audio, video: custom.video });
	});
});

it('installs the built-in credit design without replacing an existing same-name template', async () => {
	const { BUILTIN_CREDIT_TEMPLATE } = await import('@moirai/shared');
	await upgradeFrom('0022_encoding_profile_descriptions', (sqlite) => {
		sqlite.prepare('INSERT INTO credit_templates (id,name,name_key,source,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('custom', BUILTIN_CREDIT_TEMPLATE.name, BUILTIN_CREDIT_TEMPLATE.name.toLowerCase(), 'Authored source', 'before', 'before');
	}, (sqlite) => {
		const rows = sqlite.prepare('SELECT id,name,source,description,is_builtin AS isBuiltin FROM credit_templates').all() as Array<{ id: string; name: string; source: string; description: string; isBuiltin: number }>;
		expect(rows.find((row) => row.id === 'custom')).toEqual({ id: 'custom', name: BUILTIN_CREDIT_TEMPLATE.name, source: 'Authored source', description: '', isBuiltin: 0 });
		expect(rows.find((row) => row.id === BUILTIN_CREDIT_TEMPLATE.id)).toMatchObject({ source: BUILTIN_CREDIT_TEMPLATE.source, description: BUILTIN_CREDIT_TEMPLATE.description, isBuiltin: 1 });
		expect(new Set(rows.map((row) => row.name.toLowerCase())).size).toBe(2);
	});
});

it('renames the built-in music video template while preserving colliding user templates', async () => {
	const { BUILTIN_CREDIT_TEMPLATE } = await import('@moirai/shared');
	await upgradeFrom('0023_builtin_credit_template', (sqlite) => {
		sqlite.prepare('INSERT INTO credit_templates (id,name,name_key,source,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('custom-name', BUILTIN_CREDIT_TEMPLATE.name, BUILTIN_CREDIT_TEMPLATE.name.toLowerCase(), 'User source', 'before', 'before');
	}, (sqlite) => {
		const builtin = sqlite.prepare('SELECT name, name_key AS nameKey FROM credit_templates WHERE id = ?').get(BUILTIN_CREDIT_TEMPLATE.id) as { name: string; nameKey: string };
		expect(builtin.name).toBe(`${BUILTIN_CREDIT_TEMPLATE.name} (built-in 1)`);
		expect(builtin.nameKey).toBe(builtin.name.toLowerCase());
		expect(sqlite.prepare("SELECT name,source FROM credit_templates WHERE id='custom-name'").get()).toEqual({ name: BUILTIN_CREDIT_TEMPLATE.name, source: 'User source' });
	});
});

it('updates built-in credit fonts while preserving user copies', async () => {
	const { BUILTIN_CREDIT_TEMPLATE } = await import('@moirai/shared');
	let previousSource = '';
	await upgradeFrom('0024_credit_template_display_name', (sqlite) => {
		previousSource = (sqlite.prepare('SELECT source FROM credit_templates WHERE id = ?').get(BUILTIN_CREDIT_TEMPLATE.id) as { source: string }).source;
		expect(previousSource).not.toBe(BUILTIN_CREDIT_TEMPLATE.source);
		sqlite.prepare('INSERT INTO credit_templates (id,name,name_key,source,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('custom-fonts', 'My credits', 'my credits', previousSource, 'before', 'before');
	}, (sqlite) => {
		expect(sqlite.prepare('SELECT source FROM credit_templates WHERE id = ?').get(BUILTIN_CREDIT_TEMPLATE.id)).toEqual({ source: BUILTIN_CREDIT_TEMPLATE.source });
		expect(sqlite.prepare("SELECT source FROM credit_templates WHERE id='custom-fonts'").get()).toEqual({ source: previousSource });
	});
});

it('upgrades slot guide defaults without changing committed state or the scheduling timestamp', async () => {
	await upgradeFrom('0025_credit_template_noto_fonts', (sqlite) => {
		insertScheduleFoundation(sqlite);
		sqlite.prepare('UPDATE schedule_templates SET updated_at = \'2026-09-01T00:00:00Z\' WHERE id = \'template\'').run();
		sqlite.prepare(`INSERT INTO schedule_slots
			(id, template_id, position, start_seconds, program_id, state_scope, start_eligibility, filler)
			VALUES ('slot', 'template', 0, 0, 'program', 'persistent', '{"type":"require-fit"}', '{"mode":"inherit"}')`).run();
		sqlite.prepare(`INSERT INTO timeline_materializations
			(channel_id, status, window_start, window_end, continuation_at, input_fingerprint, base_state, issues, committed_at)
			VALUES ('channel', 'ready', '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z',
			'original-fingerprint', '[{"cursor":"preserved"}]', '[]', '2026-09-01T00:00:00Z')`).run();
		sqlite.prepare(`INSERT INTO materialized_timeline_segments
			(id, channel_id, template_id, slot_id, role, title, starts_at, finishes_at, source_start_seconds, truncated, state_delta)
			VALUES ('segment', 'channel', 'template', 'slot', 'dead-air', 'Dead air',
			'2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', 0, 0, '[]')`).run();
	}, (sqlite) => {
		expect(sqlite.prepare('SELECT guide, start_seconds, state_scope FROM schedule_slots').get())
			.toEqual({ guide: '{"mode":"items"}', start_seconds: 0, state_scope: 'persistent' });
		expect(sqlite.prepare('SELECT updated_at, scheduling_updated_at FROM schedule_templates').get())
			.toEqual({ updated_at: '2026-09-01T00:00:00Z', scheduling_updated_at: '2026-09-01T00:00:00Z' });
		expect(sqlite.prepare('SELECT input_fingerprint, base_state, guide_occurrences FROM timeline_materializations').get())
			.toEqual({ input_fingerprint: 'original-fingerprint', base_state: '[{"cursor":"preserved"}]', guide_occurrences: '[]' });
		expect(sqlite.prepare('SELECT id, starts_at, finishes_at, state_delta FROM materialized_timeline_segments').get())
			.toEqual({ id: 'segment', starts_at: '2026-09-01T00:00:00Z', finishes_at: '2026-09-02T00:00:00Z', state_delta: '[]' });
	});
});

it('adds semantic persistence to the prior schema without replacing programs or committed cursors', async () => {
	await upgradeFrom('0030_scan_fts', (sqlite) => {
		insertScheduleFoundation(sqlite);
		sqlite.prepare(`INSERT INTO timeline_materializations
			(channel_id, status, window_start, window_end, continuation_at, input_fingerprint, base_state, issues, committed_at)
			VALUES ('channel','ready','2026-09-01T00:00:00Z','2026-09-02T00:00:00Z','2026-09-02T00:00:00Z',
			'original','[{"cursor":"preserved"}]','[]','2026-09-01T00:00:00Z')`).run();
	}, (sqlite) => {
		expect(sqlite.prepare('SELECT revision, input_fingerprint, base_state FROM timeline_materializations').get())
			.toEqual({ revision: 0, input_fingerprint: 'original', base_state: '[{"cursor":"preserved"}]' });
		expect(sqlite.prepare('SELECT id FROM scheduling_programs').get()).toEqual({ id: 'program' });
		expect(sqlite.prepare('SELECT COUNT(*) AS count FROM media_embeddings').get()).toEqual({ count: 0 });
		sqlite.prepare('INSERT INTO similarity_seeds VALUES (?,?,?,?,?,?,?)').run('consumer', 1, 'program', 'channel', '[]', '{}', 'now');
		sqlite.prepare('INSERT INTO similarity_seed_items VALUES (?,?,?,?)').run('consumer', 1, 'deleted-item', 0);
		expect(() => sqlite.prepare('INSERT INTO similarity_seed_items VALUES (?,?,?,?)').run('consumer', 1, 'other', 0)).toThrow();
		expect(() => sqlite.prepare('INSERT INTO similarity_seed_items VALUES (?,?,?,?)').run('consumer', 1, 'deleted-item', 1)).toThrow();
		expect(() => sqlite.prepare('INSERT INTO similarity_seeds VALUES (?,?,?,?,?,?,?)').run('consumer', 1, 'program', 'channel', '[]', '{}', 'later')).toThrow();
	});
});


it.each([true, false])('repairs applied semantic migrations with missing columns: %s', async (missingColumns) => {
	const embedding = Buffer.from([1, 2, 3, 4]);
	await upgradeFrom('0032_semantic_preferences', (sqlite) => {
		insertScheduleFoundation(sqlite);
		if (missingColumns) {
			sqlite.exec('ALTER TABLE semantic_preferences DROP COLUMN error_code');
			sqlite.exec('ALTER TABLE timeline_materializations DROP COLUMN revision');
		}
		sqlite.prepare(`INSERT INTO timeline_materializations
			(channel_id,status,window_start,window_end,continuation_at,input_fingerprint,base_state,issues,committed_at)
			VALUES ('channel','ready','start','end','continuation','fingerprint','[{"cursor":7}]','[]','committed')`).run();
		sqlite.prepare('INSERT INTO semantic_preferences(input_hash,input_text,embedding,status,generated_at) VALUES (?,?,?,?,?)')
			.run('retained-hash', 'retained concept', embedding, 'ready', 'generated');
		sqlite.prepare('INSERT INTO similarity_seeds VALUES (?,?,?,?,?,?,?)').run('consumer', 1, 'program', 'channel', '[]', '{}', 'now');
		sqlite.prepare('INSERT INTO similarity_seed_items VALUES (?,?,?,?)').run('consumer', 1, 'retained-media', 0);
	}, (sqlite) => {
		expect(sqlite.prepare('SELECT * FROM semantic_preferences').get()).toEqual({ input_hash: 'retained-hash', input_text: 'retained concept', embedding, status: 'ready', generated_at: 'generated', error_code: null });
		expect(sqlite.prepare('SELECT revision,input_fingerprint,base_state,continuation_at FROM timeline_materializations').get())
			.toEqual({ revision: 0, input_fingerprint: 'fingerprint', base_state: '[{"cursor":7}]', continuation_at: 'continuation' });
		expect(sqlite.prepare('SELECT media_id FROM similarity_seed_items').get()).toEqual({ media_id: 'retained-media' });
		expect(sqlite.pragma('foreign_key_check')).toEqual([]);
	});
});

it('adds preference caching while retaining existing semantic seeds and unrelated settings', async () => {
	await upgradeFrom('0031_semantic_programs', (sqlite) => {
		insertScheduleFoundation(sqlite);
		sqlite.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('preference-upgrade', '{"retained":true}');
		sqlite.prepare('INSERT INTO similarity_seeds VALUES (?,?,?,?,?,?,?)').run('consumer', 1, 'program', 'channel', '[]', '{}', 'now');
		sqlite.prepare('INSERT INTO similarity_seed_items VALUES (?,?,?,?)').run('consumer', 1, 'retained-media', 0);
	}, (sqlite) => {
		expect(sqlite.prepare('SELECT media_id,ordinal FROM similarity_seed_items').get()).toEqual({ media_id: 'retained-media', ordinal: 0 });
		expect(sqlite.prepare("SELECT value FROM settings WHERE key='preference-upgrade'").get()).toEqual({ value: '{"retained":true}' });
		expect(sqlite.prepare('SELECT COUNT(*) AS count FROM semantic_preferences').get()).toEqual({ count: 0 });
		sqlite.prepare("INSERT INTO semantic_preferences(input_hash,input_text,status) VALUES ('hash','slow sci-fi','pending')").run();
		expect(sqlite.prepare('SELECT status FROM semantic_preferences').get()).toEqual({ status: 'pending' });
	});
});

it.each([false, true])('backfills primary genres without changing metadata (worker: %s)', async (worker) => {
	const values = [
		{ genres: ['Sci-Fi', 'Drama'] },
		{ genres: ['Comedy', 'Drama'], primaryGenre: 'Drama' },
		{ genres: ['---', 'Drama'] },
		{},
	];
	await upgradeFrom('0036_ignored_media_issues', (sqlite) => {
		insertLibrary(sqlite);
		values.forEach((metadata, index) => {
			insertMediaItem(sqlite, `primary-${index}`);
			sqlite.prepare('UPDATE media_items SET metadata = ? WHERE id = ?')
				.run(JSON.stringify(metadata), `primary-${index}`);
		});
	}, (sqlite) => {
		const rows = sqlite.prepare('SELECT metadata, primary_genre_key AS primaryGenre FROM media_items ORDER BY id').all() as Array<{ metadata: string; primaryGenre: string | null }>;
		expect(rows.map(row => row.primaryGenre)).toEqual(['science-fiction', 'drama', 'drama', null]);
		expect(rows.map(row => JSON.parse(row.metadata))).toEqual(values);
	}, worker);
});

it('adds protected presets and opt-in mid-roll assignments without changing prior schedule or timeline values', async () => {
	await upgradeFrom('0038_direct_schedule_programs', sqlite => {
		insertScheduleFoundation(sqlite);
		sqlite.prepare(`INSERT INTO schedule_slots
			(id, template_id, position, start_seconds, program_id, state_scope, start_eligibility, filler)
			VALUES ('slot', 'template', 0, 0, 'program', 'persistent', '{"type":"require-fit"}', '{"mode":"inherit"}')`).run();
		sqlite.prepare(`INSERT INTO channel_schedules (channel_id, default_template_id, config)
			VALUES ('channel', 'template', '{"defaultFiller":null,"layers":[]}')`).run();
		sqlite.prepare(`INSERT INTO materialized_timeline_segments
			(id, channel_id, template_id, slot_id, role, title, starts_at, finishes_at, source_start_seconds, truncated, state_delta)
			VALUES ('segment', 'channel', 'template', 'slot', 'dead-air', 'Dead air',
			'2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', 0, 0, '[]')`).run();
	}, sqlite => {
		expect(sqlite.prepare("SELECT name, is_builtin FROM filler_presets WHERE kind = 'mid-roll' ORDER BY name").all())
			.toEqual([{ name: 'One-item breaks', is_builtin: 1 }, { name: 'Two-minute breaks', is_builtin: 1 }]);
		expect(sqlite.prepare('SELECT default_filler, default_mid_roll FROM schedule_templates').get())
			.toEqual({ default_filler: null, default_mid_roll: null });
		expect(sqlite.prepare('SELECT filler, mid_roll, state_scope FROM schedule_slots').get())
			.toEqual({ filler: '{"mode":"inherit"}', mid_roll: '{"mode":"inherit"}', state_scope: 'persistent' });
		expect(sqlite.prepare('SELECT config FROM channel_schedules').get())
			.toEqual({ config: '{"defaultFiller":null,"layers":[]}' });
		expect(sqlite.prepare('SELECT id, airing, state_delta FROM materialized_timeline_segments').get())
			.toEqual({ id: 'segment', airing: null, state_delta: '[]' });
	});
});

it.each([false, true])('upgrades filler presets and preserves tail sources and policies through the real migration path (worker: %s)', async worker => {
	const source = '00000000-0000-4000-8000-000000000001';
	const legacy = { programId: source, policy: 'best-fit-only' };
	const midId = 'a39c0000-0000-4000-8000-000000000001';
	await upgradeFrom('0039_mid_roll', sqlite => {
		insertScheduleFoundation(sqlite);
		sqlite.prepare('UPDATE schedule_templates SET default_filler = ?, default_mid_roll = ?').run(JSON.stringify(legacy), JSON.stringify({ programId: source, presetId: midId }));
		sqlite.prepare(`INSERT INTO schedule_slots (id, template_id, position, start_seconds, program_id, state_scope, start_eligibility, filler, mid_roll)
			VALUES ('slot', 'template', 0, 0, 'program', 'persistent', '{"type":"require-fit"}', ?, '{"mode":"disabled"}')`).run(JSON.stringify({ mode: 'configured', config: legacy }));
		sqlite.prepare('INSERT INTO channel_schedules (channel_id, default_template_id, config) VALUES (?, ?, ?)').run('channel', 'template', JSON.stringify({ defaultTemplateId: 'template', defaultFiller: legacy, layers: [] }));
	}, sqlite => {
		const tail = { ...legacy, presetId: 'a40c0000-0000-4000-8000-000000000004' };
		const template = sqlite.prepare('SELECT * FROM schedule_templates').get() as { default_filler: string; default_mid_roll: string; default_pre_roll: null; default_post_roll: null };
		expect(JSON.parse(template.default_filler)).toEqual(tail);
		expect(JSON.parse(template.default_mid_roll)).toEqual({ programId: source, presetId: midId });
		expect(template.default_pre_roll).toBeNull();
		const slot = sqlite.prepare('SELECT * FROM schedule_slots').get() as { filler: string; mid_roll: string; pre_roll: string; post_roll: string };
		expect(JSON.parse(slot.filler)).toEqual({ mode: 'configured', config: tail });
		expect(JSON.parse(slot.mid_roll)).toEqual({ mode: 'disabled' });
		expect(JSON.parse(slot.pre_roll)).toEqual({ mode: 'inherit' });
		expect(JSON.parse(slot.post_roll)).toEqual({ mode: 'inherit' });
		const { config } = sqlite.prepare('SELECT config FROM channel_schedules').get() as { config: string };
		expect(JSON.parse(config)).toMatchObject({ defaultFiller: null, defaultTailFiller: { ...tail, legacyEmptySlots: true } });
		expect(sqlite.prepare('SELECT count(*) AS total FROM filler_presets').get()).toEqual({ total: 8 });
		expect(sqlite.pragma('foreign_key_check')).toEqual([]);
	}, worker);
});

it.each([false, true])('repairs duplicated legacy channel filler without changing distinct authored fallback (worker: %s)', async worker => {
	const legacy = { programId: '00000000-0000-4000-8000-000000000001', policy: 'next-fit-only' };
	const tail = { ...legacy, presetId: 'a40c0000-0000-4000-8000-000000000006' };
	const separate = { ...legacy, programId: '00000000-0000-4000-8000-000000000002' };
	await upgradeFrom('0040_filler_presets', sqlite => {
		insertScheduleFoundation(sqlite);
		insertChannel(sqlite, 'separate', '2');
		sqlite.prepare('INSERT INTO channel_schedules (channel_id, default_template_id, config) VALUES (?, ?, ?)')
			.run('channel', 'template', JSON.stringify({ defaultTemplateId: 'template', layers: [], defaultFiller: legacy, defaultTailFiller: tail }));
		sqlite.prepare('INSERT INTO channel_schedules (channel_id, default_template_id, config) VALUES (?, ?, ?)')
			.run('separate', 'template', JSON.stringify({ defaultTemplateId: 'template', layers: [], defaultFiller: separate, defaultTailFiller: tail }));
		sqlite.prepare('INSERT INTO selection_states (channel_id, consumer_key, config_fingerprint, value) VALUES (?, ?, ?, ?)')
			.run('channel', 'filler:channel:template:slot:source', 'existing', '{"type":"sequential","nextIndex":4,"lastItemId":"old"}');
	}, sqlite => {
		const rows = sqlite.prepare('SELECT channel_id, config FROM channel_schedules ORDER BY channel_id').all() as Array<{ channel_id: string; config: string }>;
		expect(JSON.parse(rows[0]!.config)).toMatchObject({ defaultFiller: null, defaultTailFiller: { ...tail, legacyEmptySlots: true } });
		expect(JSON.parse(rows[1]!.config)).toMatchObject({ defaultFiller: separate, defaultTailFiller: tail });
		expect(sqlite.prepare('SELECT consumer_key, value FROM selection_states').get()).toEqual({
			consumer_key: 'filler:channel:template:slot:source', value: '{"type":"sequential","nextIndex":4,"lastItemId":"old"}',
		});
	}, worker);
});

it.each([false, true])('repairs only elapsed subsecond prefixes without changing committed playlists or cursors (worker=%s)', async worker => {
	const start = '2020-08-23T00:00:00Z';
	const finish = '2020-08-24T00:00:00Z';
	const cases = [
		{ id: 'damaged', start, first: '2020-08-23T00:00:00.71Z', repair: true },
		{ id: 'one-ms', start, first: '2020-08-23T00:00:00.001Z', repair: true },
		{ id: 'last-ms', start, first: '2020-08-22T17:00:00.999-07:00', repair: true },
		{ id: 'healthy', start, first: '2020-08-22T23:59:59.9Z', repair: false },
		{ id: 'equal', start, first: '2020-08-23T00:00:00.000Z', repair: false },
		{ id: 'one-second', start, first: '2020-08-23T00:00:01Z', repair: false },
		{ id: 'cross-second', start: '2020-08-23T00:00:00.8Z', first: '2020-08-23T00:00:01.1Z', repair: false },
		{ id: 'future', start: '2099-08-23T00:00:00Z', first: '2099-08-23T00:00:00.71Z', repair: false },
		{ id: 'empty', start, first: null, repair: false },
	];
	let originalSegments: Array<Record<string, unknown>>;
	let originalStates: unknown[];
	let originalSchedules: unknown[];
	let originalStatuses: Array<Record<string, unknown>>;
	await upgradeFrom('0041_filler_compatibility_and_guide_indexes', sqlite => {
		sqlite.prepare("INSERT INTO schedule_templates (id, name) VALUES ('00000000-0000-4000-8000-000000000001', 'Daily')").run();
		for (const [index, entry] of cases.entries()) {
			const channelConfig = channelCreateSchema.parse({ number: String(index + 1), name: entry.id });
			sqlite.prepare('INSERT INTO channels (id, number, name, config) VALUES (?, ?, ?, ?)')
				.run(entry.id, channelConfig.number, entry.id, JSON.stringify(channelConfig));
			sqlite.prepare("INSERT INTO channel_schedules (channel_id, default_template_id, config) VALUES (?, '00000000-0000-4000-8000-000000000001', ?)")
				.run(entry.id, JSON.stringify({ defaultTemplateId: '00000000-0000-4000-8000-000000000001', defaultFiller: null, layers: [], generationSeed: '00000000-0000-4000-8000-000000000002' }));
			const state = { consumerKey: entry.id, configFingerprint: 'unchanged',
				value: { type: 'shuffle', cycle: 7, cycleItemIds: ['earlier', 'next'], remainingItemIds: ['next'], lastItemId: 'earlier' }, updatedAt: start };
			sqlite.prepare('INSERT INTO selection_states (consumer_key, channel_id, config_fingerprint, value, updated_at) VALUES (?, ?, ?, ?, ?)')
				.run(entry.id, entry.id, state.configFingerprint, JSON.stringify(state.value), start);
			sqlite.prepare(`INSERT INTO timeline_materializations
				(channel_id, revision, status, window_start, window_end, continuation_at, input_fingerprint,
				base_state, issues, guide_occurrences, committed_at, pending_since, apply_after, created_at, updated_at)
				VALUES (?, 7, 'pending', ?, ?, ?, 'unchanged', ?, '[]', '[]', ?, ?, ?, ?, ?)`)
				.run(
					entry.id,
					entry.start,
					entry.id === 'future' ? '2099-08-24T00:00:00Z' : finish,
					finish,
					JSON.stringify([state]),
					start,
					start,
					finish,
					start,
					start,
				);
			if (entry.first) {
				sqlite.prepare(`INSERT INTO materialized_timeline_segments
					(id, channel_id, template_id, slot_id, role, title, playback_path, starts_at, finishes_at,
					source_start_seconds, source_finish_seconds, truncated, media_snapshot, state_delta, continuation)
					VALUES (?, ?, '00000000-0000-4000-8000-000000000001', 'slot', 'primary', 'Keep this clip', '/media/clip.mp4', ?, ?, 0, 86400, 0, ?, ?, ?)`)
					.run(
						`${entry.id}-clip`,
						entry.id,
						entry.first,
						entry.id === 'future' ? '2099-08-24T00:00:00Z' : finish,
						JSON.stringify({ title: 'Captured title' }),
						JSON.stringify([state]),
						JSON.stringify({ at: finish }),
					);
			}
		}
		originalSegments = sqlite.prepare('SELECT * FROM materialized_timeline_segments ORDER BY id').all() as Array<Record<string, unknown>>;
		originalStates = sqlite.prepare('SELECT * FROM selection_states ORDER BY consumer_key').all();
		originalSchedules = sqlite.prepare('SELECT * FROM channel_schedules ORDER BY channel_id').all();
		originalStatuses = sqlite.prepare('SELECT * FROM timeline_materializations ORDER BY channel_id').all() as Array<Record<string, unknown>>;
	}, async (sqlite, database) => {
		const repairs = sqlite.prepare("SELECT * FROM materialized_timeline_segments WHERE role = 'dead-air' ORDER BY channel_id").all() as Array<Record<string, unknown>>;
		expect(repairs.map(row => row.channel_id)).toEqual(cases.filter(entry => entry.repair).map(entry => entry.id).sort());
		for (const repair of repairs) {
			const entry = cases.find(entry => entry.id === repair.channel_id)!;
			expect(repair).toMatchObject({ starts_at: entry.start, finishes_at: entry.first, media_item_id: null,
				playback_path: null, media_snapshot: null, airing: null, continuation: null, state_delta: '[]' });
			expect(repair.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		}
		expect(sqlite.prepare("SELECT * FROM materialized_timeline_segments WHERE role = 'primary' ORDER BY id").all())
			.toEqual(originalSegments.map(segment => ({ ...segment, filler_preset_id: null, external_source_type: null, transition_edges: null })));
		expect(sqlite.prepare('SELECT * FROM selection_states ORDER BY consumer_key').all()).toEqual(originalStates);
		expect(sqlite.prepare('SELECT * FROM channel_schedules ORDER BY channel_id').all()).toEqual(originalSchedules);
		for (const original of originalStatuses) {
			const status = sqlite.prepare('SELECT * FROM timeline_materializations WHERE channel_id = ?').get(original.channel_id) as Record<string, unknown>;
			if (cases.find(entry => entry.id === original.channel_id)!.repair) {
				expect(status).toEqual({ ...original, revision: 8, updated_at: expect.any(String) });
			}
			else {
				expect(status).toEqual(original);
			}
		}

		// Recovery must satisfy the actual guide and validated playout consumers after restart.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2020-08-23T12:00:00Z'));
		try {
			const repository = new Repository(database.db);
			const guide = await readCommittedChannelScheduleGuide(repository, 'UTC', 'damaged', '2020-08-23', 1);
			const channel = (await repository.getChannel('damaged'))!;
			const files = buildEtvPlayoutFiles([channel], guide, new Map([['damaged', {
				path: '/media/fallback.mp4', durationMilliseconds: 30_000, hasAudio: true,
			}]]));
			expect(files.size).toBe(1);
			const document = JSON.parse([...files.values()][0]!);
			expect(Date.parse(document.items[0].finish) - Date.parse(document.items[0].start)).toBe(710);
			expect(document.items[1].id).toContain('damaged-clip');
		}
		finally {
			vi.useRealTimers();
		}

		const after = sqlite.prepare('SELECT * FROM materialized_timeline_segments ORDER BY id').all();
		const statuses = sqlite.prepare('SELECT * FROM timeline_materializations ORDER BY channel_id').all();
		applyPendingMigrations(sqlite, migrationsDir);
		expect(sqlite.prepare('SELECT * FROM materialized_timeline_segments ORDER BY id').all()).toEqual(after);
		expect(sqlite.prepare('SELECT * FROM timeline_materializations ORDER BY channel_id').all()).toEqual(statuses);
	}, worker);
});

it.each([
	{ health: 'failed', worker: false },
	{ health: 'failed', worker: true },
	{ health: 'pending', worker: false },
	{ health: 'pending', worker: true },
] as const)('preserves $health timeline recovery through upgrade and startup (worker=$worker)', async ({ health, worker }) => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2020-08-23T12:00:00Z'));
	let channelId: string;
	let checkpoint: NonNullable<Awaited<ReturnType<Repository['getTimelineMaterialization']>>>;
	try {
		await upgradeFrom('0041_filler_compatibility_and_guide_indexes', async sqlite => {
			await seedLegacyRecovery(sqlite, async database => {
				const repository = new Repository(database.db);
				const library = await repository.createLibrary({
					name: 'Unmeasured library', typeKey: 'movies', sourceType: 'on-disk',
					sourceConfig: { scanRoot: '/migration-fixture', playbackRoot: null }, scanIntervalMinutes: 15,
					watcherEnabled: false, enabled: true,
				});
				insertMediaItem(database.sqlite, 'unmeasured', library.id);
				const program = await repository.createProgram({
					name: 'Unmeasured films', config: {
						type: 'content', source: { type: 'library-query', libraryId: library.id, kinds: ['movie'], genres: [] },
						strategy: { type: 'sequential' },
					},
				});
				const channel = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Recovery' }));
				channelId = channel.id;
				await repository.setChannelSchedule(channelId, { defaultTemplateId: null, defaultProgramId: program.id, layers: [], defaultFiller: null });
				await new TimelineMaterializer(repository, { publish() {} }, 'UTC', undefined, undefined, 1).runNow();
				const original = (await repository.getTimelineMaterialization(channelId))!;
				expect(original.health).toBe('ready');
				expect(original.issues.some(issue => issue.code === 'media-duration-missing')).toBe(true);

				// Reproduce the retained prefix damage before the older process stopped.
				database.sqlite.prepare('UPDATE materialized_timeline_segments SET starts_at = ? WHERE channel_id = ? AND starts_at = ?')
					.run('2020-08-23T00:00:00.71Z', channelId, original.windowStart);
				vi.setSystemTime(new Date('2020-08-23T12:30:00Z'));
				if (health === 'failed') {
					repository.markTimelineFailed(channelId, 'Interrupted generation', new Date().toISOString());
				}
				else {
					if (program.config.type !== 'content') {
						throw new Error('Expected a content program fixture');
					}
					await repository.updateProgram(program.id, { config: { ...program.config, strategy: { type: 'shuffle', seed: 'pending-edit' } } });
					await new TimelineMaterializer(repository, { publish() {} }, 'UTC', undefined, undefined, 1).runNow();
				}
				checkpoint = (await repository.getTimelineMaterialization(channelId))!;
				expect(checkpoint.health).toBe(health);
				vi.setSystemTime(new Date('2020-08-23T13:00:00Z'));
			});
		}, async (_sqlite, database) => {
			const repository = new Repository(database.db);
			const migrated = (await repository.getTimelineMaterialization(channelId))!;
			await new TimelineMaterializer(repository, { publish() {} }, 'UTC', undefined, undefined, 1).runNow();
			const resumed = (await repository.getTimelineMaterialization(channelId))!;
			if (health === 'failed') {
				expect(resumed.health).toBe('ready');
			}
			else {
				expect(resumed).toEqual({ ...checkpoint, revision: checkpoint.revision! + 1 });
			}

			const guide = await readCommittedChannelScheduleGuide(repository, 'UTC', channelId, '2020-08-23', 1, 1);
			expect(guide.channels[0]?.preview.segments[0]).toMatchObject({
				role: 'dead-air', start: checkpoint.windowStart, finish: '2020-08-23T00:00:00.71Z',
			});
			expect(migrated).toEqual({ ...checkpoint, revision: checkpoint.revision! + 1 });
		}, worker);
	}
	finally {
		vi.useRealTimers();
	}
});

it('adds disabled Jellyfin reporting while preserving saved connections from the prior schema', async () => {
	await upgradeFrom('0045_media_servers', sqlite => {
		sqlite.prepare(`INSERT INTO media_servers (
			id, provider, name, name_key, base_url, server_key, server_name, client_identifier,
			access_token, allow_insecure_tls, path_replacements
		) VALUES (?, 'jellyfin', 'Home', 'home', 'https://jellyfin.example', 'server', 'Jellyfin',
			'moirai-device', 'synthetic-upgrade-token', 1, ?)`)
			.run('server-id', JSON.stringify([{ remotePrefix: '/remote', localPrefix: '/local' }]));
	}, async (sqlite, database) => {
		const row = sqlite.prepare('SELECT * FROM media_servers WHERE id = ?').get('server-id') as Record<string, unknown>;
		expect(row).toMatchObject({
			provider: 'jellyfin', name: 'Home', base_url: 'https://jellyfin.example',
			client_identifier: 'moirai-device', access_token: 'synthetic-upgrade-token',
			allow_insecure_tls: 1, playback_reporting_enabled: 0,
		});
		expect(JSON.parse(String(row.path_replacements))).toEqual([{ remotePrefix: '/remote', localPrefix: '/local' }]);
		const repository = new Repository(database.db);
		expect((await repository.mediaServers.getMediaServer('server-id'))!.playbackReportingEnabled).toBe(false);
		expect(await repository.mediaServers.playbackReportingConnections()).toEqual([]);
	}, true);
});

it('upgrades existing Programs with empty external source fields', async () => {
	const config = { type: 'content', source: { type: 'item', itemId: '393a98b9-71cf-40a2-a2e6-5f1c89e0ae33' },
		strategy: { type: 'sequential' } };
	await upgradeFrom('0046_jellyfin_playback_reporting', sqlite => {
		sqlite.prepare('INSERT INTO scheduling_programs (id, name, name_key, config) VALUES (?, ?, ?, ?)')
			.run('c2ceacea-3bd1-42b8-aeb0-9d11167559fa', 'Prior Program', 'prior program', JSON.stringify(config));
	}, async (sqlite, database) => {
		expect(sqlite.prepare('SELECT external_media_url FROM scheduling_programs').get()).toEqual({ external_media_url: null });
		expect((await new Repository(database.db).listPrograms())[0]).toMatchObject({ name: 'Prior Program', config });
	}, true);
});

it('sets up RTSP probe caching without changing saved sources from the previous database', async () => {
	const url = 'rtsp://camera.example/upgrade';
	const programId = '3ec40c1c-4439-4b79-8a40-57d3c9905ef6';
	await upgradeFrom('0048_camera_passthrough_encoding_profile', sqlite => {
		sqlite.prepare('INSERT INTO scheduling_programs (id, name, name_key, config, external_media_url) VALUES (?,?,?,?,?)').run(
			programId,
			'Camera',
			'camera',
			JSON.stringify({ type: 'external-media', sourceType: 'rtsp-live' }),
			url,
		);
	}, (_sqlite, database) => {
		const repository = new Repository(database.db);
		expect(repository.rtspProbeHints.source(programId, Date.now())).toEqual({ url, cached: null });
	});
});

it('upgrades saved source types and channel assignments to support editing in place', async () => {
	const sourceUrl = 'https://media.example/upgrade';
	const previous = { type: 'external-media', sourceType: 'hls-live' } as const;
	let programId: string;
	let channelId: string;
	await upgradeFrom('0050_external_resolvers', async (_sqlite, database) => {
		const repository = new Repository(database.db);
		programId = (await repository.createProgram({ name: 'Upgrade feed', config: previous }, sourceUrl)).id;
		channelId = (await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Upgrade channel' }))).id;
		await repository.setChannelSchedule(channelId, { defaultTemplateId: null, defaultProgramId: programId, layers: [], defaultFiller: null });
	}, async (_sqlite, database) => {
		const repository = new Repository(database.db);
		expect(await repository.getProgram(programId)).toMatchObject({ config: previous });
		expect(await repository.getChannelSchedule(channelId)).toMatchObject({ defaultProgramId: programId });
		expect(repository.listExternalSourceCutovers()).toEqual([]);
		const file = { type: 'external-media', sourceType: 'http-file', durationMs: 12_000 } as const;
		expect(await repository.updateProgram(programId, { config: file })).toMatchObject({ id: programId, config: file });
		expect(await repository.externalMediaSource(programId, 'http-file')).toBe(sourceUrl);
		expect(repository.listExternalSourceCutovers()).toMatchObject([{ channelId }]);
	}, true);
});

it('upgrades existing template slots with intro and credit skipping disabled', async () => {
	await upgradeFrom('0054_custom_graphics_thumbnails', sqlite => {
		insertScheduleFoundation(sqlite);
		sqlite.prepare(`INSERT INTO schedule_slots (id, template_id, position, start_seconds, program_id,
			state_scope, start_eligibility, filler) VALUES ('marker-slot', 'template', 0, 300, 'program', 'persistent',
			'{"type":"require-fit"}', '{"mode":"inherit"}')`).run();
	}, sqlite => {
		expect(sqlite.prepare("SELECT program_id, start_seconds, skip_intro, skip_credits FROM schedule_slots WHERE id = 'marker-slot'").get())
			.toEqual({ program_id: 'program', start_seconds: 300, skip_intro: 0, skip_credits: 0 });
	});
});

it('migrates enabled slot flags to Skip and leaves disabled flags inherited', async () => {
	await upgradeFrom('0055_intro_credit_markers', sqlite => {
		insertScheduleFoundation(sqlite);
		const insert = sqlite.prepare(`INSERT INTO schedule_slots (id, template_id, position, start_seconds, program_id,
			state_scope, start_eligibility, filler, skip_intro, skip_credits)
			VALUES (?, 'template', ?, ?, 'program', 'persistent', '{"type":"require-fit"}', '{"mode":"inherit"}', ?, ?)`);
		insert.run('intro-only', 0, 0, 1, 0);
		insert.run('credit-only', 1, 120, 0, 1);
		insert.run('both', 2, 240, 1, 1);
		insert.run('neither', 3, 360, 0, 0);
	}, (sqlite, database) => {
		const rows = sqlite.prepare(`SELECT id, skip_intro AS intro, skip_credits AS credits,
			intro_credit_skipping AS policy FROM schedule_slots ORDER BY position`).all();
		expect(rows).toEqual([
			{ id: 'intro-only', intro: 1, credits: 0, policy: '{"intro":"skip"}' },
			{ id: 'credit-only', intro: 0, credits: 1, policy: '{"credits":"skip"}' },
			{ id: 'both', intro: 1, credits: 1, policy: '{"intro":"skip","credits":"skip"}' },
			{ id: 'neither', intro: 0, credits: 0, policy: null },
		]);
		return new Repository(database.db).listScheduleTemplates().then(([template]) => {
			expect(template?.slots.map(slot => slot.introCreditSkipping)).toEqual([
				{ intro: 'skip' }, { credits: 'skip' }, { intro: 'skip', credits: 'skip' }, undefined,
			]);
		});
	});
});

it('adds inherited filler defaults to existing Templates and preserves authored slot transitions', async () => {
	await upgradeFrom('0057_segment_transitions', sqlite => {
		insertScheduleFoundation(sqlite);
		sqlite.prepare(`INSERT INTO schedule_slots (id, template_id, position, start_seconds, program_id,
			state_scope, start_eligibility, filler, filler_transitions)
			VALUES ('slot', 'template', 0, 0, 'program', 'persistent', '{"type":"require-fit"}', '{"mode":"inherit"}', ?)`)
			.run(JSON.stringify(segmentFadePresetIds));
	}, async (_sqlite, database) => {
		const [template] = await new Repository(database.db).listScheduleTemplates();
		expect(template?.fillerTransitions).toBeUndefined();
		expect(template?.slots[0]?.fillerTransitions).toEqual(segmentFadePresetIds);
	});
});

it('keeps a committed template schedule ready on upgrade when filler transitions are unset', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-01-05T12:00:00Z'));
	let channelId: string;
	let checkpoint: NonNullable<Awaited<ReturnType<Repository['getTimelineMaterialization']>>>;
	try {
		await upgradeFrom('0054_custom_graphics_thumbnails', async sqlite => {
			await seedLegacyRecovery(sqlite, async database => {
				const repository = new Repository(database.db);
				const channel = await repository.createChannel(channelCreateSchema.parse({ number: '1', name: 'Legacy schedule' }));
				channelId = channel.id;
				const slotId = '00000000-0000-4000-8000-000000000001';
				const template = await repository.createScheduleTemplate(scheduleTemplateCreateSchema.parse({
					name: 'Daily', slots: [{ id: slotId, startSeconds: 0, programId: null, filler: { mode: 'disabled' } }],
					boundaries: [{ id: '00000000-0000-4000-8000-000000000002', leftSlotId: slotId, rightSlotId: slotId,
						targetSeconds: SECONDS_PER_SCHEDULING_DAY }],
				}));
				await repository.setChannelSchedule(channelId, { defaultTemplateId: template.id, layers: [], defaultFiller: null });
				await new TimelineMaterializer(repository, { publish() {} }, 'UTC', undefined, undefined, 1).runNow();
				const committed = (await repository.getTimelineMaterialization(channelId))!;
				expect(committed.health).toBe('ready');

				// The old reader had no filler transition keys on the template or its slots.
				const [legacy] = await repository.listScheduleTemplates([template.id]);
				delete legacy!.fillerTransitions;
				for (const slot of legacy!.slots) {
					delete slot.fillerTransitions;
				}
				const [schedule] = await repository.listChannelSchedules();
				const fingerprint = inputFingerprint(schedule!, [legacy!], [], await repository.getSchedulingCatalog([]));
				database.sqlite.prepare('UPDATE timeline_materializations SET input_fingerprint = ? WHERE channel_id = ?')
					.run(fingerprint, channelId);
				checkpoint = { ...committed, inputFingerprint: fingerprint };
			});
		}, async (_sqlite, database) => {
			const repository = new Repository(database.db);
			const materializer = new TimelineMaterializer(repository, { publish() {} }, 'UTC', undefined, undefined, 1);
			await materializer.runNow();
			expect(await repository.getTimelineMaterialization(channelId)).toEqual(checkpoint);

			const [template] = await repository.listScheduleTemplates();
			await repository.updateScheduleTemplate(template!.id, { fillerTransitions: { leave: null, enter: segmentFadePresetIds.enter } });
			await materializer.runNow(true);
			expect(await repository.getTimelineMaterialization(channelId)).toMatchObject({ health: 'pending' });
		});
	}
	finally {
		vi.useRealTimers();
	}
});

it('adds provider outage storage without changing existing camera Programs or resolver settings', async () => {
	const url = 'https://camera.example/harbor';
	const settings = {
		name: 'Harbor', enabled: true, publicOrigins: ['https://camera.example'], lanOrigins: [],
		script: 'function resolve(url) { return { url }; }',
	};
	let id: string;
	let resolverId: string;
	await upgradeFrom('0058_filler_transition_defaults', async (_sqlite, database) => {
		const repository = new Repository(database.db);
		resolverId = (await repository.externalResolvers.save(settings)).id;
		id = (await repository.createProgram({
			name: 'Pier', config: { type: 'external-media', sourceType: 'hls-live', resolverId },
		}, url)).id;
	}, async (_sqlite, database) => {
		const repository = new Repository(database.db);
		const sources = repository.externalResolvers;
		const source = sources.hlsSource(id)!;
		expect(source).toMatchObject({ url, resolver: settings, resolverId, outageSince: null });
		await sources.setOutage(id, source, 123);
		await sources.save({ ...settings, name: 'Port' }, resolverId);
		expect(sources.hlsSource(id)?.outageSince).toBe(123);
		await repository.updateProgram(id, {}, url + '/new');
		await sources.setOutage(id, source, 124);
		expect(sources.hlsSource(id)?.outageSince).toBeNull();
		await sources.setOutage(id, sources.hlsSource(id)!, 125);
		expect(sources.hlsSource(id)?.outageSince).toBe(125);
		await sources.save({ ...settings, enabled: false }, resolverId);
		expect(sources.hlsSource(id)?.outageSince).toBeNull();
	}, true);
});
