import path from 'node:path';
import { expect, it } from 'vitest';
import { libraryCreateSchema, mediaServerCreateSchema } from '@moirai/shared';
import { createDatabase } from '@server/db/index.js';
import { markerProviderUrl } from '@server/media/intro-credit-markers/providers.js';
import type { MediaFetch } from '@server/media-servers/http.js';
import { MEDIA_LISTING_MAX_ITEMS } from '@server/media-servers/limits.js';
import { Repository } from '@server/repository/index.js';
import { MediaServerSourceAdapter } from '@server/scanner/media-server-adapter.js';

it.each(['plex', 'jellyfin', 'emby'] as const)('syncs %s episodes and retains series IDs through enrichment failures', async provider => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	try {
		const repository = new Repository(database.db);
		const server = await repository.mediaServers.createMediaServer(mediaServerCreateSchema.parse({
			provider, name: 'Media', baseUrl: 'https://media.example', accessToken: 'synthetic-token',
		}), { serverKey: 'server', serverName: 'Media', libraries: [] });
		const library = await repository.createLibrary(libraryCreateSchema.parse({
			name: 'TV', typeKey: 'shows', sourceType: provider,
			sourceConfig: { mediaServerId: server.id, remoteLibraryId: 'library', remoteLibraryName: 'TV' },
		}));
		const calls: string[] = [];
		let seriesMode: 'empty' | 'available' | 'unavailable' | 'over-budget' | 'missing-series' = 'empty';
		let episodeCount = 2;
		const fetch: MediaFetch = async url => {
			const query = new URL(url).searchParams;
			const plex = provider === 'plex';
			const type = query.get(plex ? 'type' : 'IncludeItemTypes');
			const series = type === (plex ? '2' : 'Series');
			expect(type).toBe(plex ? (series ? '2' : '4') : (series ? 'Series' : 'Episode'));
			calls.push(series ? 'series' : 'episodes');
			if (series) {
				expect(query.get(plex ? 'includeGuids' : 'Fields')).toBe(plex ? '1' : 'ProviderIds');
				if (seriesMode === 'unavailable') {
					return new Response(null, { status: 503 });
				}
				const total = seriesMode === 'over-budget' ? MEDIA_LISTING_MAX_ITEMS : 1;
				const hasIds = seriesMode === 'available';
				const id = seriesMode === 'missing-series' ? 'other-series' : 'series';
				return Response.json(plex ? { MediaContainer: { totalSize: total, Metadata: [{
					ratingKey: id, Guid: hasIds ? [{ id: 'imdb://TT0123456' }, { id: 'tvdb://1234' }, { id: 'tvdb://1234' }] : [],
				}] } } : { TotalRecordCount: total, Items: [{
					Id: id, ProviderIds: hasIds ? { Imdb: 'TT0123456', Tvdb: '1234' } : {},
				}] });
			}

			const episodes = Array.from({ length: episodeCount }, (_, index) => index + 1);
			return Response.json(plex ? { MediaContainer: { totalSize: episodeCount, Metadata: episodes.map(episode => ({
				ratingKey: `episode-${episode}`, title: `Episode ${episode}`, grandparentRatingKey: 'series', grandparentTitle: 'Example',
				parentIndex: 1, index: episode, Guid: [{ id: `tvdb://${9000 + episode}` }],
				Media: [{ Part: [{ id: episode, duration: 30_000 }] }],
			})) } } : { TotalRecordCount: episodeCount, Items: episodes.map(episode => ({
				Id: `episode-${episode}`, Name: `Episode ${episode}`, SeriesId: 'series', SeriesName: 'Example',
				ParentIndexNumber: 1, IndexNumber: episode, ProviderIds: { Tvdb: String(9000 + episode) },
				MediaSources: [{ Id: `file-${episode}`, RunTimeTicks: 300_000_000 }],
			})) });
		};
		const adapter = new MediaServerSourceAdapter(provider, repository.mediaServers, undefined, () => fetch);
		async function scan() {
			const found = await adapter.discover(library, { signal: new AbortController().signal, probeCache: new Map(), onProgress: () => undefined });
			const run = await repository.beginScan(library.id, 'manual');
			await repository.reconcileScan(run, found.groups, found.items, found.issues, found.traversalComplete, found.sourceIdentity, found.conflicts);
			return found.items.map(item => item.id);
		}

		const ids = await scan();
		const [before] = repository.introCreditMarkers.media(ids);
		expect(markerProviderUrl('introdb.app', before!)).toBeUndefined();
		expect(markerProviderUrl('theintrodb.org', before!)).toBeUndefined();
		repository.introCreditMarkers.store(before!, 'intro', 'missing', []);

		seriesMode = 'available';
		expect(await scan()).toEqual(ids);
		const [after] = repository.introCreditMarkers.media(ids);
		expect(repository.introCreditMarkers.snapshot(ids)).toEqual({});
		expect(markerProviderUrl('introdb.app', after!)?.searchParams.get('imdb_id')).toBe('tt0123456');
		const secondary = markerProviderUrl('theintrodb.org', after!)?.searchParams;
		expect(secondary?.get('tvdb_id')).toBe('1234');
		expect(secondary?.get('tvdb_episode_id')).toBe('9001');
		repository.introCreditMarkers.store(after!, 'intro', 'introdb.app', [{ start: 1, end: 3 }]);

		seriesMode = 'unavailable';
		episodeCount++;
		const appended = await scan();
		expect(appended.slice(0, ids.length)).toEqual(ids);
		expect(appended).toHaveLength(episodeCount);
		expect(await repository.getLibrary(library.id)).toMatchObject({ sourceAvailability: 'available', itemCount: episodeCount });

		seriesMode = 'over-budget';
		expect(await scan()).toEqual(appended);
		expect(repository.introCreditMarkers.media(ids)[0]?.showIds).toBe(after!.showIds);
		expect(repository.introCreditMarkers.snapshot(ids)[ids[0]!]?.intro).toEqual([{ start: 1, end: 3 }]);

		seriesMode = 'missing-series';
		expect(await scan()).toEqual(appended);
		expect(repository.introCreditMarkers.media(ids)[0]?.showIds).toBe(after!.showIds);
		expect(repository.introCreditMarkers.snapshot(ids)[ids[0]!]?.intro).toEqual([{ start: 1, end: 3 }]);

		seriesMode = 'empty';
		expect(await scan()).toEqual(appended);
		expect(markerProviderUrl('introdb.app', repository.introCreditMarkers.media(ids)[0]!)).toBeUndefined();
		expect(repository.introCreditMarkers.snapshot(ids)).toEqual({});
		expect(calls).toEqual(Array.from({ length: 6 }, () => ['episodes', 'series']).flat());
	}
	finally {
		database.close();
	}
});
