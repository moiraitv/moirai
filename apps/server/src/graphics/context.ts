import { Temporal } from '@js-temporal/polyfill';
import {
	effectiveChannelTvgId, emptyGraphicsContext, emptyGraphicsMedia, graphicsTimeFormatter, MAX_GRAPHICS_UPCOMING,
	type Channel, type GraphicsAiring, type GraphicsContext, type GraphicsMedia, type GraphicsNeighbours, type GuideEntry, type SchedulableMedia,
	type ProgramMetadata, type ProgramTemplateContext, type SchedulingCatalog, type TimelineSegment,
} from '@moirai/shared';
import { metadataProgramIds, resolveProgramMetadata } from '../scheduling/program-metadata.js';
import { renderGuideListing } from '../guide/listing.js';
import { itemGuideEntry } from '../guide/projection.js';
import { channelContext, compileGuideTemplate, seriesTitle, xmlProgrammeText } from '../guide/xmltv-template.js';
import type { Repository } from '../repository/index.js';
import type { GraphicsSegment } from './segments.js';
import { graphicsGuideListings, graphicsListingsAt, graphicsPlayoutStarts, type GraphicsListingWindow } from './guide-listings.js';

/** Represent the current airing and its lookahead without loading any catalog metadata. */
interface AiringReferences<T> {
	now: T | null;
	upcoming: T[];
}

/** Keep all physical splits of a primary airing under the same identity. */
function airingId(segment: GraphicsSegment): string {
	return segment.airing?.id ?? segment.id;
}

/** Resolve context across rolls and boundaries while keeping the next distinct main airings. */
function airingReferences<T extends GraphicsSegment>(segments: T[], anchors: T[] = []): Map<string, AiringReferences<T>> {
	const primary = new Map(anchors.map(item => [airingId(item), item]));
	for (const segment of segments) {
		if (segment.role === 'primary' && (!primary.has(airingId(segment)) || segment.id === segment.airing?.primarySegmentId)) {
			primary.set(airingId(segment), segment);
		}
	}

	const references = new Map<string, AiringReferences<T>>();
	const byAiring = new Map<string, AiringReferences<T>>();
	let future: T[] = [];
	for (let index = segments.length - 1; index >= 0; index--) {
		const segment = segments[index]!;
		if (segment.role === 'primary') {
			const id = airingId(segment);
			const main = primary.get(id)!;
			const reference = byAiring.get(id) ?? { now: main, upcoming: future.filter(item => airingId(item) !== id) };
			byAiring.set(id, reference);
			references.set(segment.id, reference);
			future = [main, ...reference.upcoming].slice(0, MAX_GRAPHICS_UPCOMING);
		}
		else if (segment.role === 'filler') {
			references.set(segment.id, { now: segment.airing ? primary.get(segment.airing.id) ?? null : null, upcoming: future });
		}
	}

	for (const segment of segments) {
		const attached = segment.role === 'filler' && segment.airing ? byAiring.get(segment.airing.id) : undefined;
		if (attached) {
			references.set(segment.id, attached);
		}
	}
	return references;
}

/** Expose raw catalog fields without any playback paths or internal identifiers. */
function rawMedia(
	segment: GraphicsSegment,
	media?: SchedulableMedia,
	catalog?: SchedulingCatalog,
	live?: SchedulableMedia,
): GraphicsMedia {
	const subtitle = segment.subtitle ?? null;
	if (!media) {
		return { ...emptyGraphicsMedia, subtitle };
	}

	// Only fields introduced for graphics borrow values absent from an older snapshot.
	const {
		displayMetadata = live?.displayMetadata, rating = live?.rating, userRating = live?.userRating,
		tags = live?.tags, directors = live?.directors, artists = live?.artists,
		trackNumber = live?.trackNumber, discNumber = live?.discNumber,
	} = media;
	const musicVideo = media.kind === 'music-video';
	const genres = media.genreNames ?? live?.genreNames ?? [];
	const genreKeys = media.genres ?? live?.genres ?? [];
	const primaryGenreKey = media.primaryGenreKey === undefined ? live?.primaryGenreKey : media.primaryGenreKey;

	return {
		title: media.title ?? null, subtitle, kind: media.kind ?? null, seriesTitle: catalog ? seriesTitle(media, catalog) : null,
		seasonNumber: media.seasonNumber ?? null, episodeNumber: media.episodeNumber ?? null,
		episodeEndNumber: media.episodeEndNumber ?? null, year: media.year ?? null,
		releaseDate: media.releaseDate ?? null, description: media.plot ?? null, durationSeconds: media.durationSeconds ?? null,
		originalTitle: displayMetadata?.originalTitle ?? null, certification: displayMetadata?.certification ?? null,
		genres, primaryGenre: primaryGenreKey ? genres[genreKeys.indexOf(primaryGenreKey)] ?? null : null,
		tags: tags ?? [], rating: rating ?? null, userRating: userRating ?? null,
		cast: displayMetadata?.cast ?? media.actors?.map(name => ({ name, role: null })) ?? [],
		directors: directors ?? [], writers: displayMetadata?.writers ?? [], studios: displayMetadata?.studios ?? [],
		countries: displayMetadata?.countries ?? [], edition: media.kind === 'movie' ? displayMetadata?.edition ?? null : null,
		artist: musicVideo ? artists?.[0] ?? null : null, artists: musicVideo ? artists ?? [] : [],
		album: musicVideo ? displayMetadata?.album ?? null : null,
		trackNumber: musicVideo ? trackNumber ?? null : null, discNumber: musicVideo ? discNumber ?? null : null,
	};
}

/** Keep the full airing envelope independently of individual playout spans. */
function airingMetadata(segment: GraphicsSegment, formatter: Intl.DateTimeFormat, media: GraphicsMedia, program?: ProgramTemplateContext): GraphicsAiring {
	const start = segment.airing?.start ?? segment.start;
	return {
		title: segment.title, subtitle: null, start, finish: segment.airing?.finish ?? segment.finish,
		startTime: formatter.format(Date.parse(start)), media, ...(program ? { program } : {}),
	};
}

/** Build a context from resolved metadata, keeping next identical to the first upcoming entry. */
function contextAt<T extends GraphicsSegment>(
	channel: Channel,
	segment: T,
	reference: AiringReferences<T>,
	media: (item: T) => GraphicsMedia,
	airing: (item: T) => GraphicsAiring,
	program?: ProgramTemplateContext,
): GraphicsContext {
	const airings = resolvedNeighbours(reference, airing);
	return { ...airings, airings, channel: { name: channel.name, number: channel.number },
		media: media(segment), ...(program ? { program } : {}) };
}

/** Keep Next identical to the first upcoming entry in either timeline. */
function resolvedNeighbours<T>(reference: AiringReferences<T>, resolve: (value: T) => GraphicsAiring): GraphicsNeighbours {
	const upcoming = reference.upcoming.map(resolve);
	return { now: reference.now ? resolve(reference.now) : null, next: upcoming[0] ?? null, upcoming };
}

/** Resolve schedule-only context for callers that have no guide metadata preparation. */
export function graphicsContexts(channel: Channel, segments: GraphicsSegment[], timeZone = 'UTC'): Map<string, GraphicsContext> {
	const formatter = graphicsTimeFormatter(timeZone);
	const references = airingReferences(segments);
	return new Map(segments.flatMap(segment => {
		const reference = references.get(segment.id);
		return reference ? [[segment.id, contextAt(
			channel,
			segment,
			reference,
			rawMedia,
			item => airingMetadata(item, formatter, rawMedia(item)),
		)]] : [];
	}));
}

/** Load missing primary segments without adding earlier airings to the playout lookahead. */
async function missingPrimaryAnchors(repository: Repository, channel: Channel, segments: TimelineSegment[], targets: TimelineSegment[]) {
	const present = new Set(segments.map(segment => segment.id));
	const missing = new Set(targets.flatMap(({ airing }) =>
		airing?.primarySegmentId && !present.has(airing.primarySegmentId) ? [airing.primarySegmentId] : []));
	return missing.size ? repository.listTimelinePrimaryAnchors(channel.id, [...missing]) : [];
}

/** Read only required metadata, favoring committed catalog values over later edits. */
async function loadMedia(repository: Repository, required: TimelineSegment[], hasTime: () => boolean) {
	const snapshots = await repository.timelineMediaSnapshots(required.map(item => item.id));
	if (!hasTime()) {
		return null;
	}
	// Guide templates can use current artwork. Read the needed IDs and their groups in one batch.
	const catalog = await repository.getSchedulingCatalogForItems(required.flatMap(item => item.mediaItemId ? [item.mediaItemId] : []));
	if (!hasTime()) {
		return null;
	}
	const current = new Map(catalog.media.map(item => [item.id, item]));
	const currentMedia = (item: TimelineSegment): SchedulableMedia | undefined => item.mediaItemId
		? current.get(catalog.mediaAliases?.[item.mediaItemId] ?? item.mediaItemId)
		: undefined;
	const media = new Map<string, SchedulableMedia>();
	for (const item of required) {
		const snapshot = snapshots.get(item.id);
		const live = currentMedia(item);
		if (snapshot) {
			media.set(item.id, {
				...snapshot, artworkUrl: live?.artworkUrl ?? snapshot.artworkUrl,
				posterUrl: live?.posterUrl ?? snapshot.posterUrl ?? null,
				landscapeUrl: live?.landscapeUrl ?? snapshot.landscapeUrl ?? null,
				fanartUrl: live?.fanartUrl ?? snapshot.fanartUrl ?? null,
			});
		}
		else if (live) {
			media.set(item.id, live);
		}
	}
	return { catalog, media, currentMedia };
}

/** Bound metadata reads between playout deadline checks without querying per item. */
const GRAPHICS_CONTEXT_BATCH_SIZE = 32;

/** Pick the exact scrub time or sample each emitted physical playout item. */
interface GraphicsContextPosition {
	window?: GraphicsListingWindow;
	playoutThrough?: number | undefined;
	at?: number;
	playout?: boolean;
}

/** Keep the segment key for its first sample and distinguish later physical parts and daily clips. */
export function graphicsContextKey(segment: Pick<TimelineSegment, 'id' | 'start'>, at: number): string {
	return at === Date.parse(segment.start) ? segment.id : `${segment.id}@${at}`;
}

/** Share a rendered item label between both timelines when its visible interval is identical. */
function listingKey(entry: GuideEntry): string {
	return JSON.stringify([entry.segmentId ?? entry.id, entry.start, entry.finish]);
}

/** Use the same date horizon as the underlying segment read. */
function segmentWindow(segments: TimelineSegment[], timeZone: string): GraphicsListingWindow {
	const start = Temporal.Instant.from(segments[0]!.start).toZonedDateTimeISO(timeZone).toPlainDate();
	const end = Temporal.Instant.from(segments.at(-1)!.finish).toZonedDateTimeISO(timeZone).toPlainDate();
	return { startDate: start.toString(), days: start.until(end).days + 1 };
}

/** Render only labels used at the requested positions, nearest items first within the caller's budget. */
export async function prepareGraphicsContexts(
	repository: Repository,
	channel: Channel,
	segments: TimelineSegment[],
	targets: TimelineSegment[],
	timeZone: string,
	publicUrl: string,
	remainingMs?: () => number,
	position: GraphicsContextPosition = {},
): Promise<Map<string, GraphicsContext>> {
	const contexts = new Map<string, GraphicsContext>();
	const hasTime = (): boolean => !remainingMs || remainingMs() > 0;
	if (!targets.length || !hasTime()) {
		return contexts;
	}

	// Load one committed listing window and preserve the separate primary-airing lookahead.
	const window = position.window ?? segmentWindow(segments, timeZone);
	const [anchors, sources] = await Promise.all([
		missingPrimaryAnchors(repository, channel, segments, targets), repository.guideTemplates.sourcesForChannel(channel),
	]);
	if (!hasTime()) {
		return contexts;
	}
	const listingSegments = [...anchors, ...segments];
	const listings = await graphicsGuideListings(repository, channel.id, listingSegments, timeZone, window, hasTime);
	if (!hasTime()) {
		return contexts;
	}
	const byId = new Map(listingSegments.map(segment => [segment.id, segment]));
	const references = airingReferences(segments, anchors);
	const compiled = compileGuideTemplate(sources, { fallback: true });
	const formatter = graphicsTimeFormatter(timeZone);
	const guideChannel = channelContext(channel, publicUrl, effectiveChannelTvgId(channel));
	const labels = new Map<string, GraphicsAiring>();
	const programMetadata = new Map<string, ProgramMetadata>();
	const loadedProgramIds = new Set<string>();

	// Resolve a bounded group of clips and their distinct lookahead labels in each batch.
	for (let offset = 0; offset < targets.length && hasTime(); offset += GRAPHICS_CONTEXT_BATCH_SIZE) {
		const batch = targets.slice(offset, offset + GRAPHICS_CONTEXT_BATCH_SIZE);
		const required = new Map(batch.filter(item => item.role !== 'dead-air').map(item => [item.id, item]));
		const entries = new Map<string, GuideEntry>();
		const selections = batch.flatMap(segment => {
			const reference = references.get(segment.id);
			const airings = {
				now: reference?.now ? itemGuideEntry(reference.now) : null,
				upcoming: reference?.upcoming.map(itemGuideEntry) ?? [],
			};
			const starts = position.playout ? graphicsPlayoutStarts(segment, timeZone, window) : [position.at ?? Date.parse(segment.start)];
			return starts.filter(at => at < (position.playoutThrough ?? Infinity)).map(at => {
				const guide = graphicsListingsAt(listings, at);
				for (const entry of [guide.now, ...guide.upcoming, airings.now, ...airings.upcoming]) {
					if (!entry || labels.has(listingKey(entry))) {
						continue;
					}
					entries.set(listingKey(entry), entry);
					const item = entry.segmentId ? byId.get(entry.segmentId) : undefined;
					if (item && item.role !== 'dead-air') {
						required.set(item.id, item);
					}
				}
				return { segment, at, guide, airings };
			});
		});
		const loaded = await loadMedia(repository, [...required.values()], hasTime);
		if (!loaded) {
			break;
		}

		// Load Program fields for item and block templates once per distinct Program.
		const programIds = [...new Set([
			...[...required.values()].flatMap(item => metadataProgramIds(item)),
			...[...entries.values()].flatMap(entry => entry.kind === 'block' ? metadataProgramIds(entry) : []),
		])].filter(id => !loadedProgramIds.has(id));
		if (programIds.length) {
			const fields = await repository.programMetadataForIds(programIds);
			if (!hasTime()) {
				break;
			}
			for (const id of programIds) {
				loadedProgramIds.add(id);
				const metadata = fields.get(id);
				if (metadata) {
					programMetadata.set(id, metadata);
				}
			}
		}

		const { catalog, media, currentMedia } = loaded;
		const raw = (item: TimelineSegment): GraphicsMedia => rawMedia(item, media.get(item.id), catalog, currentMedia(item));
		for (const { segment, at, guide, airings } of selections) {
			for (const entry of [guide.now, ...guide.upcoming, airings.now, ...airings.upcoming]) {
				if (!entry || labels.has(listingKey(entry))) {
					continue;
				}
				if (!hasTime()) {
					return contexts;
				}
				const item = entry.segmentId ? byId.get(entry.segmentId) : undefined;
				try {
					const listing = await renderGuideListing(
						entry,
						item,
						item ? media.get(item.id) : undefined,
						catalog,
						guideChannel,
						timeZone,
						publicUrl,
						compiled,
						{ fallback: true, ...(remainingMs ? { remainingMs } : {}) },
						programMetadata,
					);
					const text = listing ? xmlProgrammeText(listing.xml) : null;
					labels.set(listingKey(entry), {
						title: text?.title || entry.title, subtitle: text?.subtitle || null, start: entry.start, finish: entry.finish,
						startTime: formatter.format(Date.parse(entry.start)), media: item ? raw(item) : emptyGraphicsMedia,
						program: resolveProgramMetadata(entry.kind === 'block' ? entry : item, programMetadata),
					});
				}
				catch (error) {
					if (!hasTime()) {
						return contexts;
					}
					throw error;
				}
			}
			if (!hasTime()) {
				return contexts;
			}
			const resolve = (entry: GuideEntry): GraphicsAiring => labels.get(listingKey(entry))!;
			contexts.set(graphicsContextKey(segment, at), {
				...emptyGraphicsContext(channel), ...resolvedNeighbours(guide, resolve), airings: resolvedNeighbours(airings, resolve),
				...(segment.role !== 'dead-air' ? { media: raw(segment), program: resolveProgramMetadata(segment, programMetadata) } : {}),
			});
		}
	}
	return contexts;
}
