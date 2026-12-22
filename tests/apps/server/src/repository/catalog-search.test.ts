import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { catalogProgramItemQuerySchema, TOP_BILLED_ACTOR_COUNT, orderSelectedMedia, type MediaPerson, type SelectedMediaSortable } from '@moirai/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabase } from '@server/db/index.js';
import { mediaItemGenres, mediaItemPeople, mediaItems } from '@server/db/schema.js';
import { openReadOnlyDatabase } from '@server/db/read-only.js';
import { openWriteDatabase } from '@server/db/write-connection.js';
import { normalizePeople } from '@server/scanner/catalog-metadata.js';
import { Repository, type DiscoveredGroup, type DiscoveredItem } from '@server/repository/index.js';
import { withCatalogSearchDefer } from '@server/repository/catalog-search-sql.js';
import { mediaMatchesLibraryQuery } from '@server/scheduling/content-query.js';

const databases: Array<ReturnType<typeof createDatabase>> = [];

function movie(title: string, plot: string | null = null): DiscoveredItem {
	return {
		id: crypto.randomUUID(),
		aliasIds: [],
		groupId: null,
		stableKey: title,
		kind: 'movie',
		title,
		sortTitle: title,
		relativePath: `${title}.mkv`,
		playbackPath: `/media/${title}.mkv`,
		nfoRelativePath: null,
		plot,
		year: null,
		durationMilliseconds: 1_800_000,
		probeFingerprint: `probe:${title}`,
		probeStatus: 'complete',
		probeUpdatedAt: '2026-08-24T00:00:00Z',
		probeErrorCode: null,
		technicalMetadata: {},
		seasonNumber: null,
		episodeNumber: null,
		episodeEndNumber: null,
		edition: null,
		externalIds: [],
		trackNumber: null,
		discNumber: null,
		artists: [],
		multipartStatus: 'none',
		parts: [],
		subtitleTracks: [],
		metadataStatus: 'complete',
		metadata: {},
		artworkRelativePath: null,
		posterRelativePath: null,
		landscapeRelativePath: null,
		fanartRelativePath: null,
		fingerprint: `metadata:${title}`,
		fileModifiedAt: '2026-08-23T00:00:00Z',
		titleBucket: title.slice(0, 1).toUpperCase(),
		genres: [],
		people: [],
	};
}

function show(id: string, title: string): DiscoveredGroup {
	return {
		id,
		stableKey: `show:${title}`,
		sourceKey: `show:${title}`,
		parentId: null,
		kind: 'show',
		title,
		sortTitle: title,
		year: null,
		plot: null,
		metadata: {},
		artworkRelativePath: null,
		posterRelativePath: null,
		landscapeRelativePath: null,
		fanartRelativePath: null,
	};
}

function season(id: string, parentId: string): DiscoveredGroup {
	return {
		id,
		stableKey: `season:${id}`,
		sourceKey: `season:${id}`,
		parentId,
		kind: 'season',
		title: 'Season 1',
		sortTitle: '00001',
		year: null,
		plot: null,
		metadata: { seasonNumber: 1 },
		artworkRelativePath: null,
		posterRelativePath: null,
		landscapeRelativePath: null,
		fanartRelativePath: null,
	};
}

function episode(groupId: string, title: string): DiscoveredItem {
	return {
		...movie(title),
		groupId,
		kind: 'episode',
		relativePath: `${title}.mkv`,
		playbackPath: `/media/${title}.mkv`,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const database of databases.splice(0)) {
		database.close();
	}
});

describe('catalog search persist', () => {
	it('reuses scan statements across rows with different credits and updates only changed associations', async () => {
		const database = createDatabase(':memory:', path.resolve('drizzle'));
		databases.push(database);
		const repository = new Repository(database.db);
		const library = await repository.createLibrary({
			name: 'Shows', typeKey: 'shows', sourceType: 'on-disk',
			sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' },
			scanIntervalMinutes: 15, watcherEnabled: false, enabled: true,
		});
		const groups = Array.from({ length: 16 }, (_, index) => show(crypto.randomUUID(), `Show ${index}`));
		const items = groups.map((group, index) => ({
			...episode(group.id, `Episode ${index}`),
			genres: [{ key: 'drama', name: 'Drama' }],
			people: Array.from({ length: index + 1 }, (_, sortOrder) => ({
				personType: 'actor' as const, name: `Actor ${sortOrder}`, normalizedName: `actor ${sortOrder}`,
				role: sortOrder === 0 ? null : 'A "guest"', sortOrder,
			})),
			technicalMetadata: { streams: [{ index }] },
		}));
		const prepare = vi.spyOn(database.sqlite, 'prepare');
		async function scan(count: number) {
			const run = await repository.beginScan(library.id, 'manual');
			prepare.mockClear();
			const result = await repository.reconcileScan(run, groups.slice(0, count), items.slice(0, count), [], true);
			return { preparations: prepare.mock.calls.length, changed: result.changedCount };
		}

		const single = await scan(1);
		const many = await scan(items.length);
		expect(many).toEqual({ preparations: single.preparations, changed: items.length - 1 });
		const last = items.at(-1)!;
		const saved = database.db.select().from(mediaItems).all().find(row => row.id === last.id)!;
		expect(saved.technicalMetadata).toEqual(last.technicalMetadata);
		const cast = database.db.select().from(mediaItemPeople).all().filter(row => row.itemId === last.id);
		expect(cast).toHaveLength(last.people.length);
		expect(cast).toEqual(expect.arrayContaining(last.people.map(person => expect.objectContaining(person))));

		last.fingerprint = 'changed';
		last.people = [];
		last.genres = [];
		expect((await scan(items.length)).changed).toBe(1);
		expect(database.db.select().from(mediaItemGenres).all().map(row => row.itemId).sort())
			.toEqual(items.slice(0, -1).map(item => item.id).sort());
		expect(database.db.select().from(mediaItemPeople).all().some(row => row.itemId === last.id)).toBe(false);
		expect(database.db.select().from(mediaItems).all().find(row => row.id === last.id)?.createdAt).toBe(saved.createdAt);
	});

	it('stores item counts and rebuilds FTS once per scan without live COUNT joins', async () => {
		const database = createDatabase(':memory:', path.resolve('drizzle'));
		databases.push(database);
		const repository = new Repository(database.db);
		const library = await repository.createLibrary({
			name: 'Movies',
			typeKey: 'movies',
			sourceType: 'on-disk',
			sourceConfig: { scanRoot: '/movies', playbackRoot: '/media' },
			scanIntervalMinutes: 15,
			watcherEnabled: false,
			enabled: true,
		});
		const alpha = movie('Alpha', 'Unstable frontier');
		const beta = movie('Beta');
		await repository.reconcileScan(
			await repository.beginScan(library.id, 'initial'),
			[],
			[alpha, beta],
			[],
			true,
		);

		expect(await repository.getLibrary(library.id)).toMatchObject({ itemCount: 2 });
		expect(await repository.listLibraries()).toMatchObject([{ itemCount: 2 }]);
		expect(database.sqlite.prepare(
			'SELECT count(*) AS count FROM catalog_search WHERE library_id = ?',
		).get(library.id)).toEqual({ count: 2 });
		expect((await repository.browseMedia(library.id, {
			parentId: null,
			page: 1,
			pageSize: 10,
			sort: 'title',
			direction: 'asc',
			search: 'frontier',
			name: '',
			releaseYearFrom: null,
			releaseYearTo: null,
			minimumDurationSeconds: null,
			maximumDurationSeconds: null,
			minimumRating: null,
			minimumUserRating: null,
			addedFrom: null,
			addedBefore: null,
			genres: [],
			primaryGenres: [],
			excludedGenres: [],
			genreMatch: 'any',
			actor: '',
			director: '',
		})).items.map((entry) => entry.id)).toEqual([alpha.id]);

		database.sqlite.prepare('DELETE FROM media_items').run();
		expect(await repository.getLibrary(library.id)).toMatchObject({ itemCount: 2 });
		expect(await repository.listLibraries()).toMatchObject([{ itemCount: 2 }]);
	});

	it('skips FTS rebuilds for artwork-only writes and while catalog persist is deferred', async () => {
		const database = createDatabase(':memory:', path.resolve('drizzle'));
		databases.push(database);
		const repository = new Repository(database.db);
		const library = await repository.createLibrary({
			name: 'Movies',
			typeKey: 'movies',
			sourceType: 'on-disk',
			sourceConfig: { scanRoot: '/movies', playbackRoot: '/media' },
			scanIntervalMinutes: 15,
			watcherEnabled: false,
			enabled: true,
		});
		const item = movie('Alpha');
		await repository.reconcileScan(
			await repository.beginScan(library.id, 'initial'),
			[],
			[item],
			[],
			true,
		);

		const body = (): string => (database.sqlite.prepare(
			'SELECT body FROM catalog_search WHERE entity_id = ? AND entity_kind = ?',
		).get(item.id, 'item') as { body: string }).body;
		const original = body();

		database.sqlite.prepare(
			'UPDATE media_items SET artwork_relative_path = ? WHERE id = ?',
		).run('poster.jpg', item.id);
		expect(body()).toBe(original);

		database.sqlite.prepare('UPDATE media_items SET title = ? WHERE id = ?').run('Beta', item.id);
		expect(body()).toContain('Beta');

		withCatalogSearchDefer(database.sqlite, () => {
			database.sqlite.prepare('UPDATE media_items SET title = ? WHERE id = ?').run('Gamma', item.id);
		});
		expect(body()).toContain('Beta');
		expect(body()).not.toContain('Gamma');

		database.sqlite.prepare('UPDATE media_items SET title = ? WHERE id = ?').run('Delta', item.id);
		expect(body()).toContain('Delta');
	});

	it('reindexes child items only when a group title changes', async () => {
		const database = createDatabase(':memory:', path.resolve('drizzle'));
		databases.push(database);
		const repository = new Repository(database.db);
		const library = await repository.createLibrary({
			name: 'Shows',
			typeKey: 'shows',
			sourceType: 'on-disk',
			sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' },
			scanIntervalMinutes: 15,
			watcherEnabled: false,
			enabled: true,
		});
		const showId = crypto.randomUUID();
		const seasonId = crypto.randomUUID();
		const item = episode(seasonId, 'Pilot');
		await repository.reconcileScan(
			await repository.beginScan(library.id, 'initial'),
			[show(showId, 'Example'), season(seasonId, showId)],
			[item],
			[],
			true,
		);

		const body = (): string => (database.sqlite.prepare(
			'SELECT body FROM catalog_search WHERE entity_id = ? AND entity_kind = ?',
		).get(item.id, 'item') as { body: string }).body;
		expect(body()).toContain('Example');

		database.sqlite.prepare(
			'UPDATE media_groups SET plot = ?, artwork_relative_path = ? WHERE id = ?',
		).run('New plot', 'fanart.jpg', showId);
		expect(body()).toContain('Example');
		expect(body()).not.toContain('New plot');

		database.sqlite.prepare('UPDATE media_groups SET title = ? WHERE id = ?').run('Renamed', showId);
		expect(body()).toContain('Renamed');
		expect(body()).not.toContain('Example');
	});
});


it('filters exact playback durations consistently in catalog counts and recursive selection', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	databases.push(database);
	const repository = new Repository(database.db);
	const library = await repository.createLibrary({ name: 'Duration', typeKey: 'shows', sourceType: 'on-disk', sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' }, scanIntervalMinutes: 15, watcherEnabled: false, enabled: true });
	const group = show(crypto.randomUUID(), 'Show');
	const items = [59_999, 60_000, 60_001, null].map((durationMilliseconds, index) => ({ ...episode(group.id, `Episode ${index}`), durationMilliseconds }));
	await repository.reconcileScan(await repository.beginScan(library.id, 'initial'), [group], items, [], true);
	for (const [bounds, expected] of [
		[{ minimumDurationSeconds: 60, maximumDurationSeconds: 60 }, [items[1]!.id]],
		[{ minimumDurationSeconds: 60 }, [items[1]!.id, items[2]!.id]],
		[{ maximumDurationSeconds: 60 }, [items[0]!.id, items[1]!.id]],
		[{ minimumDurationSeconds: 0 }, items.slice(0, 3).map(item => item.id)],
	] as const) {
		const query = catalogProgramItemQuerySchema.parse({ ...bounds });
		const result = await repository.browseMedia(library.id, { ...query, page: 1, pageSize: 100 });
		expect(result.items.map(item => item.id)).toEqual(expected);
		expect(result.pagination.totalEntries).toBe(expected.length);
		const selection = repository.resolveProgramItemSelection(library.id, { ...query, parentId: group.id });
		expect(selection.itemIds).toEqual(expected);
		expect(selection.matchedItemCount).toBe(expected.length);
	}
});

it('shares top-billed cast matching across catalog reads, recursive selection, and scheduling', async () => {
	const directory = await mkdtemp(path.join(tmpdir(), 'moirai-actor-filter-'));
	const databasePath = path.join(directory, 'catalog.sqlite');
	const database = createDatabase(databasePath, path.resolve('drizzle'));
	const connections: Array<{ close: () => void }> = [database];
	try {
		const repository = new Repository(database.db);
		const library = await repository.createLibrary({ name: 'Cast', typeKey: 'shows', sourceType: 'on-disk', sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' }, scanIntervalMinutes: 15, watcherEnabled: false, enabled: true });
		const group = show(crypto.randomUUID(), 'Show');
		const guest = 'Renée %_ Guest';
		const prefix = Array.from({ length: TOP_BILLED_ACTOR_COUNT - 1 }, (_, index) => ({ name: `Actor ${index}`, role: null, sortOrder: index * 10 }));
		const target = { name: guest, role: 'Lead', sortOrder: TOP_BILLED_ACTOR_COUNT * 10 };
		const fixtures: Array<{ label: string; cast: Array<string | MediaPerson>; top: boolean }> = [
			{ label: 'Tenth', cast: [...prefix, target], top: true },
			{ label: 'Eleventh', cast: [...prefix, { name: 'Another', role: null, sortOrder: target.sortOrder! - 1 }, target], top: false },
			{ label: 'Short', cast: [target], top: true },
			{ label: 'Empty', cast: [], top: false },
			{ label: 'Unordered tenth', cast: [...prefix.map(({ name }) => name), guest], top: true },
			{ label: 'Unordered eleventh', cast: [...prefix.map(({ name }) => name), 'Another', guest], top: false },
			{ label: 'Explicit before missing', cast: [...prefix.map(({ name }) => name), 'Another', target], top: true },
			{ label: 'Missing after explicit', cast: [guest, ...prefix, { name: 'Another', role: null, sortOrder: 500 }], top: false },
			{ label: 'Tied tenth', cast: [...prefix, { ...target, sortOrder: prefix.at(-1)!.sortOrder }, 'Another'], top: true },
			{ label: 'Tied eleventh', cast: [...prefix, { name: 'Another', role: null, sortOrder: target.sortOrder }, target], top: false },
			{ label: 'Duplicate before tenth', cast: [prefix[0]!, ...prefix, target], top: true },
			{ label: 'Duplicate earlier billing', cast: [...prefix, { ...target, name: guest.toUpperCase(), sortOrder: 0 }, 'Another', target], top: true },
		];
		const items = fixtures.map(({ label, cast }) => ({
			...episode(group.id, `Episode ${label}`),
			metadata: { actors: cast },
			people: normalizePeople([], cast.map(entry => typeof entry === 'string' ? { name: entry, role: null, sortOrder: null } : entry)),
		}));
		await repository.reconcileScan(await repository.beginScan(library.id, 'initial'), [group], items, [], true);
		const catalog = await repository.getSchedulingCatalogForItems(items.map(item => item.id));
		const readOnly = openReadOnlyDatabase(databasePath);
		connections.push(readOnly);
		const write = openWriteDatabase(databasePath);
		connections.push(write);

		for (const connection of [database, readOnly, write]) {
			const reader = new Repository(connection.db);
			for (const actorTopBilledOnly of [undefined, false, true]) {
				const query = catalogProgramItemQuerySchema.parse({ actor: 'renee %_ gUe', actorTopBilledOnly });
				const expected = items.filter((_, index) => fixtures[index]!.cast.length > 0 && (!actorTopBilledOnly || fixtures[index]!.top))
					.map(item => item.id).sort();
				const result = await reader.browseMedia(library.id, { ...query, page: 1, pageSize: 100 });
				expect(result.items.map(item => item.id).sort()).toEqual(expected);
				expect(result.pagination.totalEntries).toBe(expected.length);
				const selection = reader.resolveProgramItemSelection(library.id, { ...query, parentId: group.id });
				expect(selection.itemIds.sort()).toEqual(expected);
				expect(selection.matchedItemCount).toBe(expected.length);
				const source = { ...query, type: 'library-query' as const, libraryId: library.id, kinds: [], sort: { type: 'name' as const, direction: 'asc' as const } };
				expect(catalog.media.filter(media => mediaMatchesLibraryQuery(media, source)).map(media => media.id).sort()).toEqual(expected);
			}
			const query = catalogProgramItemQuerySchema.parse({ name: 'Episode' });
			const unrestricted = await reader.browseMedia(library.id, { ...query, page: 1, pageSize: 100 });
			const actorless = await reader.browseMedia(library.id, { ...query, actorTopBilledOnly: true, page: 1, pageSize: 100 });
			expect(actorless).toEqual(unrestricted);
		}
	}
	finally {
		for (const connection of connections.reverse()) {
			connection.close();
		}
		await rm(directory, { recursive: true, force: true });
	}
});

it.each(['1969-12-31T23:59:59.000Z', '2026-08-23T00:00:00.000Z'])('shares exact added-date boundaries around %s across browsing, recursive selection, and scheduling', async base => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	databases.push(database);
	const repository = new Repository(database.db);
	const library = await repository.createLibrary({ name: 'Dates', typeKey: 'shows', sourceType: 'on-disk', sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' }, scanIntervalMinutes: 15, watcherEnabled: false, enabled: true });
	const group = show(crypto.randomUUID(), 'Show');
	const milliseconds = Date.parse(base);
	const items = [-1, 0, 1, 999, 1000].map(offset => ({
		...episode(group.id, `Episode ${offset}`), fileModifiedAt: new Date(milliseconds + offset).toISOString(),
	}));
	await repository.reconcileScan(await repository.beginScan(library.id, 'initial'), [group], items, [], true);
	const prefix = base.slice(0, -5);
	const positiveOffset = new Date(milliseconds + 3_600_000).toISOString().replace('Z', '+01:00');
	const negativeOffset = new Date(milliseconds - 3_600_000).toISOString().replace('Z', '-01:00');
	for (const [bound, boundary] of [
		[base, milliseconds], [`${prefix}Z`, milliseconds], [`${prefix}.0Z`, milliseconds],
		[`${prefix}.000000000000Z`, milliseconds], [positiveOffset, milliseconds], [negativeOffset, milliseconds],
		[positiveOffset.replace('.000', '.0001'), milliseconds + 1], [negativeOffset.replace('.000', '.0001'), milliseconds + 1],
		[`${prefix}.0001Z`, milliseconds + 1], [`${prefix}.0000000000001Z`, milliseconds + 1],
		[`${prefix}.999999999Z`, milliseconds + 1000],
	] as const) {
		for (const field of ['addedFrom', 'addedBefore'] as const) {
			const query = catalogProgramItemQuerySchema.parse({ [field]: bound });
			const expected = items.filter(item => field === 'addedFrom'
				? Date.parse(item.fileModifiedAt) >= boundary : Date.parse(item.fileModifiedAt) < boundary).map(item => item.id).sort();
			const browsed = await repository.browseMedia(library.id, { ...query, page: 1, pageSize: 100 });
			expect(browsed.items.map(item => item.id).sort(), `${field} ${bound}`).toEqual(expected);
			expect(browsed.pagination.totalEntries).toBe(expected.length);
			const selection = repository.resolveProgramItemSelection(library.id, { ...query, parentId: group.id });
			expect(selection.itemIds.sort()).toEqual(expected);
			expect(selection.matchedItemCount).toBe(expected.length);
			const source = { ...query, type: 'library-query' as const, libraryId: library.id, kinds: [], sort: { type: 'name' as const, direction: 'asc' as const } };
			const scheduled = items.filter(item => mediaMatchesLibraryQuery({ ...item, libraryId: library.id,
				durationSeconds: 1800, dateAddedAt: item.fileModifiedAt, genres: [], genreNames: [], artworkUrl: null,
				availability: 'available' }, source));
			expect(scheduled.map(item => item.id).sort()).toEqual(expected);
		}
	}
	const plan = database.sqlite.prepare('EXPLAIN QUERY PLAN SELECT id FROM media_items WHERE library_id = ? AND date_added_at >= ? AND date_added_at < ?')
		.all(library.id, '2026-08-23T00:00:00.000Z', '2026-08-24T00:00:00.000Z');
	expect(JSON.stringify(plan)).toContain('media_items_library_added_idx');
});

it('keeps hierarchy child counts and episode ordering in browsed and searched source choices', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	databases.push(database);
	const repository = new Repository(database.db);
	const library = await repository.createLibrary({ name: 'Shows', typeKey: 'shows', sourceType: 'on-disk', sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' }, scanIntervalMinutes: 15, watcherEnabled: false, enabled: true });
	const alpha = show(crypto.randomUUID(), 'Alpha');
	const alphaSeason = season(crypto.randomUUID(), alpha.id);
	const zulu = show(crypto.randomUUID(), 'Zulu');
	const items = [
		{ ...episode(alphaSeason.id, 'Alpha Episode 2'), seasonNumber: 1, episodeNumber: 2 },
		{ ...episode(zulu.id, 'Zulu Episode 1'), seasonNumber: 1, episodeNumber: 1 },
		{ ...episode(alphaSeason.id, 'Alpha Episode 1'), seasonNumber: 1, episodeNumber: 1 },
	];
	await repository.reconcileScan(await repository.beginScan(library.id, 'initial'), [alpha, alphaSeason, zulu], items, [], true);

	const browseQuery = { ...catalogProgramItemQuerySchema.parse({}), page: 1, pageSize: 50 };
	const root = await repository.browseMedia(library.id, browseQuery);
	expect(root.groups).toMatchObject([{ id: alpha.id, childCount: 1 }, { id: zulu.id, childCount: 1 }]);
	const nested = await repository.browseMedia(library.id, { ...browseQuery, parentId: alpha.id });
	expect(nested.groups).toMatchObject([{ id: alphaSeason.id, childCount: 2 }]);

	const query = { target: 'items' as const, parentId: null, page: 1, pageSize: 50, search: 'Episode' };
	const searched = (await repository.browseMediaSourceOptions(library.id, query)).entries.flatMap(entry => entry.item ? [entry.item] : []);
	const browsed = (await Promise.all([alphaSeason.id, zulu.id].map(parentId => repository.browseMediaSourceOptions(library.id, { ...query, parentId, search: '' }))))
		.flatMap(result => result.entries.flatMap(entry => entry.item ? [entry.item] : []));
	const resolved = await repository.listMediaItemsByIds(library.id, items.map(item => item.id));
	const catalog = await repository.getSchedulingCatalogForItems(items.map(item => item.id));
	const expected = [items[2]!.id, items[0]!.id, items[1]!.id];
	for (const selection of [searched, browsed, resolved, catalog.media]) {
		expect(selection).toHaveLength(3);
		expect(selection.find(item => item.id === items[0]!.id)).toMatchObject({ showId: alpha.id, showSortTitle: alpha.sortTitle });
		expect(selection.find(item => item.id === items[1]!.id)).toMatchObject({ showId: zulu.id, showSortTitle: zulu.sortTitle });
		expect(orderSelectedMedia<SelectedMediaSortable>(selection, { type: 'episode', direction: 'asc' }).map(item => item.id)).toEqual(expected);
	}
});

it('orders TV groups and episodes numerically across pages and preserves their search scope', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	databases.push(database);
	const repository = new Repository(database.db);
	const library = await repository.createLibrary({
		name: 'TV ordering', typeKey: 'shows', sourceType: 'on-disk',
		sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' },
		scanIntervalMinutes: 15, watcherEnabled: false, enabled: true,
	});
	const alpha = show(crypto.randomUUID(), 'Alpha Signal');
	const zulu = show(crypto.randomUUID(), 'Zulu Signal');
	const seasons = [
		{ ...season(crypto.randomUUID(), alpha.id), title: 'Unknown Signal', metadata: {} },
		{ ...season(crypto.randomUUID(), alpha.id), title: 'A Signal', metadata: { seasonNumber: 10 } },
		{ ...season(crypto.randomUUID(), zulu.id), title: 'Z Signal', metadata: { seasonNumber: 2 } },
		{ ...season(crypto.randomUUID(), zulu.id), title: 'Special Signal', metadata: { seasonNumber: 0 } },
		{ ...season(crypto.randomUUID(), alpha.id), title: 'Season 4', metadata: { seasonNumber: 4 } },
	];
	const [unknown, ten, two, specials, parentMatchOnly] = seasons;
	const items = [
		{ ...episode(ten!.id, 'A Tenth Season'), seasonNumber: 10, episodeNumber: 1 },
		{ ...episode(two!.id, 'A Tenth Episode'), seasonNumber: 2, episodeNumber: 10 },
		{ ...episode(two!.id, 'Z Second Episode'), seasonNumber: 2, episodeNumber: 2, durationMilliseconds: 60_000 },
		{ ...episode(two!.id, 'An Unnumbered Episode'), seasonNumber: 2, episodeNumber: null },
		{ ...episode(unknown!.id, 'An Unnumbered Season'), seasonNumber: null, episodeNumber: 1 },
		{ ...episode(specials!.id, 'Holiday'), seasonNumber: 0, episodeNumber: 1 },
		{ ...episode(parentMatchOnly!.id, 'Inherited Match'), seasonNumber: 4, episodeNumber: 1 },
	];
	await repository.reconcileScan(await repository.beginScan(library.id, 'initial'), [zulu, alpha, ...seasons], items, [], true);

	const expectedGroups = [alpha, zulu, specials, two, ten, unknown].map(entry => entry!.id);
	const expectedItems = [5, 2, 1, 3, 6, 0, 4].map(index => items[index]!.id);
	const expected = [...expectedGroups, ...expectedItems];
	const query = { target: 'all' as const, parentId: null, page: 1, pageSize: 4, search: 'Signal' };
	const ordered = [];
	for (let page = 1; page <= Math.ceil(expected.length / query.pageSize); page += 1) {
		const result = await repository.browseMediaSourceOptions(library.id, { ...query, page });
		expect(result.pagination).toMatchObject({ totalEntries: expected.length, totalPages: 4 });
		ordered.push(...result.entries);
	}
	expect(ordered.map(entry => entry.key)).toEqual(expected);
	expect(ordered.find(entry => entry.key === two!.id)).toMatchObject({ parentTitle: zulu.title, group: { childCount: 3 } });
	expect(ordered.find(entry => entry.key === items[6]!.id)).toMatchObject({
		item: { showId: alpha.id }, matches: [{ field: 'show', label: alpha.title }],
	});

	const scoped = await repository.browseMediaSourceOptions(library.id, { ...query, parentId: zulu.id, pageSize: 20 });
	expect(scoped.entries.map(entry => entry.key)).toEqual([specials!.id, two!.id, ...expectedItems.slice(0, 4)]);
	const itemsOnly = await repository.browseMediaSourceOptions(library.id, { ...query, target: 'items', pageSize: 20 });
	expect(itemsOnly.entries.map(entry => entry.key)).toEqual(expectedItems);
	const groupsOnly = await repository.browseMediaSourceOptions(library.id, { ...query, target: 'groups', pageSize: 20 });
	expect(groupsOnly.entries.map(entry => entry.key)).toEqual([
		alpha.id, zulu.id, specials!.id, two!.id, parentMatchOnly!.id, ten!.id, unknown!.id,
	]);
	const directGroups = await repository.browseMediaSourceOptions(library.id, {
		...query, target: 'groups', groupMatch: 'direct', pageSize: 20,
	});
	expect(directGroups.entries.map(entry => entry.key)).toEqual(expectedGroups);

	const catalogQuery = catalogProgramItemQuerySchema.parse({ search: 'Signal', sort: 'date-added', direction: 'desc' });
	const catalog = await repository.browseMedia(library.id, { ...catalogQuery, page: 1, pageSize: 20 });
	expect(catalog.entries.map(entry => entry.key)).toEqual(expected);
	expect(catalog.matchedItemCount).toBe(expectedItems.length);
	expect(catalog.navigation).toEqual([]);
	const groupPage = await repository.browseMedia(library.id, { ...catalogQuery, page: 1, pageSize: 2 });
	expect(groupPage.items).toEqual([]);
	expect(groupPage.matchedItemCount).toBe(expectedItems.length);
	const bulk = repository.resolveProgramItemSelection(library.id, { ...catalogQuery, sort: 'genre' });
	expect(bulk).toEqual({ itemIds: expectedItems, matchedItemCount: expectedItems.length });
	const filtered = await repository.browseMedia(library.id, {
		...catalogQuery, parentId: zulu.id, maximumDurationSeconds: 60, page: 1, pageSize: 20,
	});
	expect(filtered.entries.map(entry => entry.key)).toEqual([two!.id, items[2]!.id]);
	const filteredRoot = await repository.browseMedia(library.id, {
		...catalogQuery, maximumDurationSeconds: 60, page: 1, pageSize: 20,
	});
	expect(filteredRoot.entries.map(entry => entry.key)).toEqual([zulu.id, two!.id, items[2]!.id]);
	const filteredBulk = repository.resolveProgramItemSelection(library.id, { ...catalogQuery, maximumDurationSeconds: 60 });
	expect(filteredBulk).toEqual({ itemIds: [items[2]!.id], matchedItemCount: 1 });
});

it('falls back to TV substring matches independently for groups and episodes', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	databases.push(database);
	const repository = new Repository(database.db);
	const library = await repository.createLibrary({
		name: 'TV substring matching', typeKey: 'shows', sourceType: 'on-disk',
		sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' },
		scanIntervalMinutes: 15, watcherEnabled: false, enabled: true,
	});
	const group = { ...show(crypto.randomUUID(), 'Example'), plot: 'Bookmark SkyBreadcrumb' };
	const item = { ...episode(group.id, 'SkyBookmark'), plot: 'Breadcrumb' };
	await repository.reconcileScan(await repository.beginScan(library.id, 'initial'), [group], [item], [], true);

	for (const search of ['Bookmark', 'Breadcrumb']) {
		const result = await repository.browseMediaSourceOptions(library.id, {
			target: 'all', parentId: null, page: 1, pageSize: 5, search,
		});
		expect(result.entries.map(entry => entry.key)).toEqual([group.id, item.id]);
		expect(result.entries[0]?.matches).toEqual([{ field: 'plot', label: group.plot }]);
		const groups = await repository.browseMediaSourceOptions(library.id, {
			target: 'groups', groupMatch: 'direct', parentId: null, page: 1, pageSize: 5, search,
		});
		expect(groups.entries).toEqual(result.entries.filter(entry => entry.kind === 'group'));
	}
});

it('returns empty search pages without fetching rows and preserves substring matches', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	databases.push(database);
	const repository = new Repository(database.db);
	const library = await repository.createLibrary({
		name: 'Shows',
		typeKey: 'shows',
		sourceType: 'on-disk',
		sourceConfig: { scanRoot: '/shows', playbackRoot: '/media' },
		scanIntervalMinutes: 15,
		watcherEnabled: false,
		enabled: true,
	});
	const group = show(crypto.randomUUID(), 'Seinfeld');
	const item = episode(group.id, 'The Contest');
	await repository.reconcileScan(await repository.beginScan(library.id, 'initial'), [group], [item], [], true);

	const prepare = vi.spyOn(database.sqlite, 'prepare');
	const pageSize = 20;
	const searches = [
		{
			browse: (search: string, page: number) => repository.browseMedia(library.id, {
				...catalogProgramItemQuerySchema.parse({ search }), page, pageSize,
			}),
			matchIds: [group.id, item.id],
		},
		...(['items', 'groups'] as const).map(target => ({
			browse: (search: string, page: number) => repository.browseMediaSourceOptions(library.id, {
				target, parentId: null, search, page, pageSize,
			}),
			matchIds: [target === 'items' ? item.id : group.id],
		})),
	];
	for (const { browse, matchIds } of searches) {
		prepare.mockClear();
		expect(await browse('unmatched', 2)).toMatchObject({
			entries: [],
			pagination: { page: 2, pageSize, totalEntries: 0, totalPages: 1 },
		});
		expect(prepare).not.toHaveBeenCalledWith(expect.stringMatching(/\bOFFSET\b/u));
		expect((await browse('nfel', 1)).entries.map(entry => entry.key)).toEqual(matchIds);
	}
});
