import type { EtvGraphicsLayer, EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';

/** Leave room for the other video filters and the worker's command-line arguments. */
export const MAX_PLAYOUT_FADE_FILTERS = 512;
/** Avoid excessive reconnects and sub-segment seekable passes when dividing one item. */
const MIN_LIVE_CHUNK_MS = 60_000;
/** Match the pinned worker's four-second HLS segment duration. */
const MIN_SEEKABLE_CHUNK_MS = 4_000;
/** Bound publication work even when many fast layers are assigned to one item. */
const MAX_PLAYOUT_CHUNKS = 256;

/** One native periodic schedule, including once-per-item timing encoded with a cutoff. */
type Timing = NonNullable<EtvMediaGraphicsLayer['timing']>;

/** An absolute interval within the original physical item. */
export interface GraphicsPlayoutRange {
	start: number;
	finish: number;
}

/** Filter-safe ranges and the layers that can be applied in their original order. */
interface GraphicsChunkPlan {
	ranges: GraphicsPlayoutRange[];
	layers: EtvGraphicsLayer[];
	omitted: boolean;
}

/**
 * Add stable weather boundaries to seekable passes without cutting an authored fade or creating
 * fragments shorter than an HLS segment. Leave the original fade plan as the bounded fallback.
 */
export function weatherRefreshRanges(origin: number, plan: GraphicsChunkPlan, interval: number): GraphicsPlayoutRange[] {
	if (!Number.isSafeInteger(interval) || interval < MIN_SEEKABLE_CHUNK_MS) {
		return plan.ranges;
	}
	const timings = plan.layers.flatMap(layer => layer.kind === 'media' && layer.timing ? [layer.timing] : []);
	const ranges: GraphicsPlayoutRange[] = [];
	for (const range of plan.ranges) {
		let start = range.start;
		const first = origin + (Math.floor((start - origin) / interval) + 1) * interval;
		for (let cut = first; cut <= range.finish - MIN_SEEKABLE_CHUNK_MS; cut += interval) {
			if (cut - start < MIN_SEEKABLE_CHUNK_MS || timings.some(timing => rampStart(timing, origin, cut) !== cut)) {
				continue;
			}
			if (ranges.length >= MAX_PLAYOUT_CHUNKS - plan.ranges.length) {
				return plan.ranges;
			}
			ranges.push({ start, finish: cut });
			start = cut;
		}
		ranges.push({ start, finish: range.finish });
	}
	return ranges.length > plan.ranges.length ? ranges : plan.ranges;
}

/** A live input has a longer minimum and only a dynamic callback can rebase ramps at tune time. */
interface GraphicsChunkOptions {
	live: boolean;
	rebaseAtTune: boolean;
	split: boolean;
}

/** Resolve the cycle origin at or before an instant on its authored clock. */
function cycleAt(timing: Timing, origin: number, instant: number): number {
	const anchor = timing.phase_offset_ms + (timing.clock === 'content' ? origin : 0);
	const index = Math.floor((instant - anchor) / timing.frequency_ms);
	return anchor + (timing.clock === 'content' ? Math.max(0, index) : index) * timing.frequency_ms;
}

/** Bound Next's fade points, including its lookahead cycle and transparent fallback filter. */
function fadeCount(timing: Timing, origin: number, start: number, finish: number): number {
	const first = cycleAt(timing, origin, start);
	const end = Math.min(finish + timing.frequency_ms, origin + (timing.disable_after_ms ?? Infinity));
	const cycles = Math.ceil((end - first) / timing.frequency_ms);
	return Math.max(1, cycles * 2);
}

/** Find the beginning of an active ramp that would be cut by this boundary. */
function rampStart(timing: Timing, origin: number, at: number): number {
	const cycle = cycleAt(timing, origin, at);
	if (cycle >= origin + (timing.disable_after_ms ?? Infinity)) {
		return at;
	}

	const fadeOut = cycle + timing.fade_ms + timing.hold_ms;
	if (cycle < at && at < cycle + timing.fade_ms) {
		return cycle;
	}
	return fadeOut < at && at < fadeOut + timing.fade_ms ? fadeOut : at;
}

/** Split the original item into the fewest greedy passes allowed by the fade budget. */
function chunkRanges(origin: number, finish: number, timings: Timing[], minimum: number, rebaseAtTune: boolean):
	{ ranges: GraphicsPlayoutRange[]; failed?: never } | { failed: GraphicsPlayoutRange; ranges?: never } {
	const ranges: GraphicsPlayoutRange[] = [];
	/** Test the complete layer stack over one candidate worker pass. */
	const fits = (start: number, end: number): boolean => timings.reduce((count, timing) => count + fadeCount(timing, origin, start, end), 0)
		<= MAX_PLAYOUT_FADE_FILTERS;
	let start = origin;
	while (start < finish) {
		if (fits(start, finish)) {
			ranges.push({ start, finish });
			return { ranges };
		}
		if (ranges.length + 1 >= MAX_PLAYOUT_CHUNKS) {
			return { failed: { start, finish } };
		}

		// Reserve a playable tail and bisect the monotone fade count for this start.
		const earliest = start + minimum;
		let low = earliest;
		let high = finish - minimum;
		if (low > high || !fits(start, low)) {
			return { failed: { start, finish: Math.min(earliest, finish) } };
		}
		while (low < high) {
			const midpoint = Math.ceil((low + high) / 2);
			if (fits(start, midpoint)) {
				low = midpoint;
			}
			else {
				high = midpoint - 1;
			}
		}

		// Static items have no tune-time callback. Cut outside ramps so a later seek does
		// not replay a filtered input whose alpha was calculated at the split position.
		let end = low;
		while (!rebaseAtTune && end >= earliest) {
			const previous = timings.reduce((boundary, timing) => Math.min(boundary, rampStart(timing, origin, end)), end);
			if (previous === end) {
				break;
			}
			end = previous;
		}
		if (end < earliest) {
			return { failed: { start, finish: low } };
		}
		ranges.push({ start, finish: end });
		start = end;
	}
	return { ranges };
}

/** Keep playback bounded by shedding the largest fade contributor when a split is unsafe. */
export function planGraphicsChunks(origin: number, finish: number, layers: EtvGraphicsLayer[], options: GraphicsChunkOptions): GraphicsChunkPlan {
	const kept = [...layers];
	const timed = layers.flatMap(layer => layer.kind === 'media' && layer.timing ? [{ layer, timing: layer.timing }] : []);
	const minimum = options.split ? (options.live ? MIN_LIVE_CHUNK_MS : MIN_SEEKABLE_CHUNK_MS) : finish - origin;
	while (timed.length) {
		const result = chunkRanges(origin, finish, timed.map(({ timing }) => timing), minimum, options.rebaseAtTune);
		if (result.ranges) {
			return { ranges: result.ranges, layers: kept, omitted: kept.length !== layers.length };
		}

		const { start, finish: end } = result.failed;
		const counts = timed.map(({ timing }) => fadeCount(timing, origin, start, end));
		const worst = counts.indexOf(Math.max(...counts));
		const [removed] = timed.splice(worst, 1);
		kept.splice(kept.indexOf(removed!.layer), 1);
	}
	return { ranges: [{ start: origin, finish }], layers: kept, omitted: kept.length !== layers.length };
}
