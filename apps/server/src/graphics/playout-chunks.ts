import { createHash } from 'node:crypto';
import type { EtvGraphicsLayer } from '@moirai/ersatztv-contract';
import { ETV_PLAYOUT_VERSION, validateEtvDocument } from '@moirai/ersatztv-contract';
import type { Channel, GraphicsSize } from '@moirai/shared';
import { MEDIA_STREAM_GRACE_MILLISECONDS } from '../media-servers/stream-url.js';
import { EMPTY_RTSP_GRAPHICS_REVISION, EXTERNAL_MEDIA_WORKER_PREFIX, externalMediaWorkerUrl, rtspGraphicsPublicationKey } from '../playback/external-media-reference.js';
import type { RemoteMediaPublishOptions } from '../playback/playout-output.js';
import type { GraphicsClock } from './clock.js';
import { planGraphicsChunks, weatherRefreshRanges, type GraphicsPlayoutRange } from './fade-budget.js';
import { resumePlayoutGraphic, type PublishedRtspGraphics, type RtspGraphicsLayer } from './rtsp-playout.js';
import type { GraphicsWeather } from './weather.js';
import type { CustomGraphicsCanvas } from './custom-canvas.js';

/** Source offsets that may appear on a validated primary or separate track source. */
interface PlayoutSource {
	source_type: string;
	path?: string;
	uri?: string;
	is_live?: boolean;
	in_point_ms?: number | null;
	out_point_ms?: number | null;
}

/** An override keeps its source and stream selection independent of the primary input. */
interface PlayoutTrack {
	source?: PlayoutSource | null;
	stream_index?: number | null;
}

/** One physical item from a schema-validated playout document. */
export interface GraphicsPlayoutItem {
	id: string;
	start: string;
	finish: string;
	source?: PlayoutSource | null;
	tracks?: Partial<Record<'video' | 'audio' | 'subtitle', PlayoutTrack | null>> | null;
	graphics?: EtvGraphicsLayer[];
}

/** A published item can use native media or already phased input for a resumed ramp. */
export type PublishedGraphicsPlayoutItem = Omit<GraphicsPlayoutItem, 'graphics'> & { graphics?: RtspGraphicsLayer[] };

/** Originals and their resume functions for the worker's newly generated items. */
interface ChunkPublication {
	rtsp: Map<string, PublishedRtspGraphics>;
	sizes: ReadonlyMap<string, GraphicsSize>;
	clock?: Pick<GraphicsClock, 'resume'>;
	weather?: Pick<GraphicsWeather, 'resume'>;
	custom?: Pick<CustomGraphicsCanvas, 'resume'>;
	remote?: RemoteMediaPublishOptions;
	subtitleMode: Channel['subtitleMode'];
}

/** Explain missing regular layers using the existing channel graphics status. */
export const GRAPHICS_FADE_BUDGET_WARNING = 'Some periodic graphics were skipped to keep playback stable. Increase their repeat interval or use fewer layers.';

/** Slice each seekable source from its own in-point while preserving a shorter explicit out-point. */
function sliceSource(source: PlayoutSource, start: number, finish: number): PlayoutSource {
	if (source.is_live || (source.source_type !== 'local' && source.source_type !== 'http')) {
		return source;
	}

	const base = source.in_point_ms ?? 0;
	const inPoint = base + start;
	const outPoint = Math.min(base + finish, source.out_point_ms ?? Infinity);
	if (outPoint <= inPoint) {
		throw new Error('A generated chunk is outside its source range');
	}
	return { ...source, in_point_ms: inPoint, out_point_ms: outPoint };
}

/** Fingerprint the layers and their original clock so identical republications reuse a URL. */
function rtspGraphicsRevision(published: PublishedRtspGraphics): string {
	return published.layers.length === 0 ? EMPTY_RTSP_GRAPHICS_REVISION
		: createHash('sha256').update(JSON.stringify([published.start, published.finish, published.layers])).digest('base64url');
}

/** Sign a dynamic item's graphics version without changing which RTSP program it resolves. */
function signRtspGraphics(source: PlayoutSource, originalId: string, id: string, finish: number, revision: string, remote?: RemoteMediaPublishOptions): PlayoutSource {
	const url = source.uri && URL.parse(source.uri);
	const program = url ? url.searchParams.get('program') : null;
	if (!remote || !url || url.pathname !== `${EXTERNAL_MEDIA_WORKER_PREFIX}/resolve` || !program
		|| url.searchParams.get('item') !== originalId || url.searchParams.get('type') !== 'rtsp-live') {
		throw new Error('Published RTSP graphics require a signed worker callback');
	}
	return { ...source, uri: externalMediaWorkerUrl(remote.origin, remote.secret, program, 'rtsp-live', id, finish + MEDIA_STREAM_GRACE_MILLISECONDS, revision) };
}

/** Prepare new item boundaries before publishing or remembering any RTSP continuation. */
function makeChunk(item: GraphicsPlayoutItem, originalStart: number, range: GraphicsPlayoutRange, published: PublishedRtspGraphics, context: ChunkPublication, revision?: string, refreshWindow = false): PublishedGraphicsPlayoutItem {
	const start = range.start - originalStart;
	const finish = range.finish - originalStart;
	const id = `${item.id}:chunk:${range.start}:${range.finish}`;
	const { source, tracks } = item;
	const chunk: PublishedGraphicsPlayoutItem = { ...item, id, start: new Date(range.start).toISOString(), finish: new Date(range.finish).toISOString() };
	if (source) {
		chunk.source = revision !== undefined
			? signRtspGraphics(source, item.id, id, range.finish, revision, context.remote)
			: sliceSource(source, start, finish);
	}
	if (tracks) {
		chunk.tracks = { ...tracks };
		for (const key of ['video', 'audio', 'subtitle'] as const) {
			const track = tracks[key];
			if (track?.source) {
				chunk.tracks[key] = { ...track, source: sliceSource(track.source, start, finish) };
			}
		}
	}

	chunk.graphics = published.layers.flatMap(layer => {
		const resumed = resumePlayoutGraphic(layer, published.start, start, context.clock, context.weather, context.sizes, range.finish, context.custom, refreshWindow);
		if (resumed === undefined && layer.kind === 'canvas') {
			throw new Error('An overlay canvas could not continue in a generated chunk');
		}
		if (resumed?.source.source_type === 'lavfi' && source?.source_type !== 'dynamic') {
			throw new Error('A generated boundary needs tune-time ramp resumption');
		}
		return resumed ? [resumed] : [];
	});
	return chunk;
}

/** Keep the original duration intact if the generated ranges cannot replace it exactly. */
function assertChunkCoverage(chunks: PublishedGraphicsPlayoutItem[], start: number, finish: number): void {
	let cursor = start;
	for (const item of chunks) {
		const end = Date.parse(item.finish);
		if (Date.parse(item.start) !== cursor || end <= cursor) {
			throw new Error('Generated graphics chunks have invalid coverage');
		}
		cursor = end;
	}
	if (cursor !== finish) {
		throw new Error('Generated graphics chunks do not cover the original item');
	}
}

/** Enforce the fade budget while retaining the unsplit item as a playback fallback. */
export function publishGraphicsChunks(item: GraphicsPlayoutItem, context: ChunkPublication, weatherInterval?: number): { items: PublishedGraphicsPlayoutItem[]; omitted: boolean } {
	if (!weatherInterval && !item.graphics?.some(layer => layer.kind === 'media' && layer.timing) && item.source?.source_type !== 'dynamic') {
		return { items: [item], omitted: false };
	}

	const dynamic = item.source?.source_type === 'dynamic';
	const start = Date.parse(item.start);
	const finish = Date.parse(item.finish);
	const layers = item.graphics ?? [];
	// Next reopens live playlists and animated inputs at each boundary and uses the
	// item ID as its cue conversion cache key, including for auto-selected subtitles.
	const liveHttp = item.source?.source_type === 'http' && item.source.is_live === true;
	const animated = layers.some(layer => layer.kind === 'media' && /\.(?:apng|gif|mkv|mp4|webm)$/iu.test(layer.source.path));
	const options = { live: dynamic || liveHttp, rebaseAtTune: dynamic, split: !liveHttp && !animated && context.subtitleMode !== 'convert' };
	let omitted: boolean;
	try {
		const plan = planGraphicsChunks(start, finish, layers, options);
		const seekable = (item.source?.source_type === 'local' || item.source?.source_type === 'http') && !liveHttp
			&& Object.values(item.tracks ?? {}).every(track => !track?.source || (['http', 'local'].includes(track.source.source_type) && !track.source.is_live));
		const ranges = weatherInterval && options.split && seekable ? weatherRefreshRanges(start, plan, weatherInterval) : plan.ranges;
		const published = { start, finish, layers: plan.layers, sizes: context.sizes };
		const revision = dynamic && ranges.length > 1 ? rtspGraphicsRevision(published) : undefined;
		/** Validate the complete replacement before retaining any callbacks. */
		const build = (windows: GraphicsPlayoutRange[]) => {
			const chunks = windows.map(range => makeChunk(item, start, range, published, context, revision, windows !== plan.ranges));
			assertChunkCoverage(chunks, start, finish);
			validateEtvDocument('playout', { version: ETV_PLAYOUT_VERSION, items: chunks });
			return chunks;
		};
		let chunks: PublishedGraphicsPlayoutItem[] | undefined;
		if (ranges !== plan.ranges) {
			try {
				chunks = build(ranges);
			}
			catch {
				// A source or overlay cannot continue at this optional boundary.
			}
		}
		if (!chunks && plan.ranges.length > 1) {
			chunks = build(plan.ranges);
		}
		if (chunks) {
			if (dynamic) {
				for (const chunk of chunks) {
					context.rtsp.set(rtspGraphicsPublicationKey(chunk.id, revision), { ...published, finish: Date.parse(chunk.finish) });
				}
			}
			return { items: chunks, omitted: plan.omitted };
		}
		omitted = plan.omitted;
		if (omitted) {
			item = { ...item, graphics: plan.layers };
		}
	}
	catch {
		const fallback = planGraphicsChunks(start, finish, layers, { ...options, split: false });
		item = { ...item, graphics: fallback.layers };
		omitted = true;
	}
	if (dynamic && item.graphics?.length) {
		const published = { start, finish, layers: item.graphics, sizes: context.sizes };
		const revision = context.remote ? rtspGraphicsRevision(published) : undefined;
		if (revision !== undefined) {
			item = { ...item, source: signRtspGraphics(item.source!, item.id, item.id, finish, revision, context.remote) };
		}
		context.rtsp.set(rtspGraphicsPublicationKey(item.id, revision), published);
	}
	return { items: [item], omitted };
}
