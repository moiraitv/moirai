import { eq, getTableColumns, sql, type Placeholder } from 'drizzle-orm';
import type { MoiraiDatabase } from '../db/index.js';
import { mediaGroups, mediaItemAliases, mediaItems, mediaRemovalTombstones } from '../db/schema.js';
import { primaryGenreKey } from '../scanner/catalog-metadata.js';
import type { DiscoveredGroup, DiscoveredItem } from './contracts.js';

/** All writes share the transaction that publishes the completed scan. */
type ScanTransaction = Parameters<Parameters<MoiraiDatabase['transaction']>[0]>[0];

/** Bind full rows through Drizzle's column encoders and keep original creation times on update. */
function scanColumns<T extends typeof mediaGroups | typeof mediaItems | typeof mediaRemovalTombstones>(table: T) {
	const columns = Object.entries(getTableColumns(table));
	const values = Object.fromEntries(columns.map(([key]) => [key, sql.placeholder(key)])) as {
		[K in keyof T['$inferSelect']]: Placeholder;
	};
	const set = Object.fromEntries(columns
		.filter(([key]) => key !== 'createdAt' && (key !== 'libraryId' || table === mediaRemovalTombstones))
		.map(([key, column]) => [key, sql`excluded.${sql.identifier(column.name)}`]));
	return { values, set };
}

/** Save the hierarchy before its members, preparing each statement once per reconciliation. */
export function persistScanRows(
	tx: ScanTransaction,
	sqlite: MoiraiDatabase['$client'],
	libraryId: string,
	completedAt: string,
	groups: DiscoveredGroup[],
	items: DiscoveredItem[],
	previous: ReadonlyMap<string, { createdAt: string; fingerprint: string }>,
): void {
	if (groups.length > 0) {
		const { values, set } = scanColumns(mediaGroups);
		const upsert = tx.insert(mediaGroups).values(values).onConflictDoUpdate({ target: mediaGroups.id, set }).prepare();
		for (const group of groups) {
			upsert.run({
				...group,
				sourceKey: group.sourceKey ?? group.stableKey,
				libraryId,
				createdAt: completedAt,
				updatedAt: completedAt,
			} satisfies typeof mediaGroups.$inferSelect);
		}
	}
	if (items.length === 0) {
		return;
	}

	// Keep the same bindings for every media row, even when its association counts differ.
	const { values, set } = scanColumns(mediaItems);
	const upsert = tx.insert(mediaItems).values(values).onConflictDoUpdate({
		target: [mediaItems.libraryId, mediaItems.relativePath], set,
	}).prepare();
	const id = sql.placeholder('id');
	const clearAlias = tx.delete(mediaItemAliases).where(eq(mediaItemAliases.aliasId, id)).prepare();
	const clearTombstone = tx.delete(mediaRemovalTombstones).where(eq(mediaRemovalTombstones.itemId, id)).prepare();

	// Bind each list as one JSON parameter. WHERE true disambiguates the SQLite upsert clause.
	const clearGenres = sqlite.prepare('DELETE FROM media_item_genres WHERE item_id = ?');
	const clearPeople = sqlite.prepare('DELETE FROM media_item_people WHERE item_id = ?');
	const insertGenres = sqlite.prepare(`
		INSERT INTO media_item_genres (item_id, library_id, genre_key, genre_name)
		SELECT ?, ?, json_extract(value, '$.key'), json_extract(value, '$.name')
		FROM json_each(?)
	`);
	const insertPeople = sqlite.prepare(`
		INSERT INTO media_item_people (item_id, library_id, person_type, name, normalized_name, role, sort_order)
		SELECT ?, ?, json_extract(value, '$.personType'), json_extract(value, '$.name'),
			json_extract(value, '$.normalizedName'), json_extract(value, '$.role'), json_extract(value, '$.sortOrder')
		FROM json_each(?) WHERE true
		ON CONFLICT (item_id, person_type, normalized_name) DO NOTHING
	`);

	// Keep first-index dates across rescans and refresh associations only when the fingerprint changes.
	for (const item of items) {
		const prior = previous.get(item.relativePath);
		const firstIndexedAt = prior?.createdAt ?? completedAt;
		clearAlias.run({ id: item.id });
		upsert.run({
			...item,
			primaryGenreKey: item.primaryGenreKey ?? primaryGenreKey(item.metadata)
				?? primaryGenreKey({}, item.genres.map(genre => genre.name)),
			durationSeconds: null,
			libraryId,
			availability: 'available',
			lastObservedAt: completedAt,
			dateAddedAt: item.fileModifiedAt < firstIndexedAt ? item.fileModifiedAt : firstIndexedAt,
			createdAt: completedAt,
			updatedAt: completedAt,
		} satisfies typeof mediaItems.$inferSelect);
		if (prior?.fingerprint !== item.fingerprint) {
			clearGenres.run(item.id);
			clearPeople.run(item.id);
			if (item.genres.length > 0) {
				insertGenres.run(item.id, libraryId, JSON.stringify(item.genres));
			}
			if (item.people.length > 0) {
				insertPeople.run(item.id, libraryId, JSON.stringify(item.people));
			}
		}
		clearTombstone.run({ id: item.id });
	}
}

/** Reuse the same upsert for all missing-item observations in this scan. */
export function persistScanTombstones(
	tx: ScanTransaction,
	tombstones: ReadonlyMap<string, typeof mediaRemovalTombstones.$inferSelect>,
): void {
	if (tombstones.size === 0) {
		return;
	}

	const { values, set } = scanColumns(mediaRemovalTombstones);
	const upsert = tx.insert(mediaRemovalTombstones).values(values).onConflictDoUpdate({
		target: mediaRemovalTombstones.itemId, set,
	}).prepare();
	for (const tombstone of tombstones.values()) {
		upsert.run(tombstone);
	}
}
