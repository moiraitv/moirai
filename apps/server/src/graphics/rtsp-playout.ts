import type { GraphicsWeather } from './weather.js';
import type { CustomGraphicsCanvas } from './custom-canvas.js';
import type { EtvGraphicsLayer, EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import type { GraphicsSize } from '@moirai/shared';
import type { GraphicsClock } from './clock.js';

/** Native overlays and their original clock anchor, retained for a published RTSP airing. */
export interface PublishedRtspGraphics {
	start: number;
	/** End of the physical worker item supplying these graphics. */
	finish?: number;
	layers: EtvGraphicsLayer[];
	sizes?: ReadonlyMap<string, GraphicsSize>;
}

/** A resumed overlay may apply alpha in its input while keeping native placement. */
export type RtspGraphicsLayer = EtvGraphicsLayer | (Omit<EtvMediaGraphicsLayer, 'source' | 'timing'> & {
	source: { source_type: 'lavfi'; params: string; probe_hint?: {
		format_name: 'lavfi';
		video: Array<GraphicsSize & { codec: 'rawvideo'; pix_fmt: 'rgba'; stream_index: 0; frame_rate: string }>;
	} };
});

/** Sample alpha at up to one frame per 60 Hz output interval, including for slow animations. */
const FADE_FRAME_RATE = 60;

/** Quote a literal at one FFmpeg parsing boundary, without invoking a shell. */
function quoteFilter(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Continue a partially elapsed ramp with a frame-level alpha multiplier in the worker's existing FFmpeg process. */
function resumeFade(layer: EtvMediaGraphicsLayer, timing: NonNullable<EtvMediaGraphicsLayer['timing']>, offset: number, cutoff: number | undefined, size: GraphicsSize | undefined): RtspGraphicsLayer {
	const still = /\.(?:png|jpe?g|webp)$/iu.test(layer.source.path);
	const filename = quoteFilter(quoteFilter(`file:${layer.source.path}`));
	const movie = `movie=filename=${filename}:format_opts=protocol_whitelist=file:dec_threads=1${still ? '' : ':loop=0'}`;
	// Carry forward frame spacing when the demuxer rewinds an animated file.
	const fallbackFrameUs = Math.round(1_000_000 / FADE_FRAME_RATE);
	const timestamps = still ? `loop=loop=-1:size=1,settb=AVTB,setpts=N/(${FADE_FRAME_RATE}*TB)`
		: `settb=AVTB,setpts='if(eq(N,0),0,PREV_OUTPTS+if(gt(PTS,PREV_INPTS),st(0,PTS-PREV_INPTS),if(ld(0),ld(0),${fallbackFrameUs})))'`;
	const time = `(T*1000+${offset})`;
	const cycle = `mod(${time},${timing.frequency_ms})`;
	const fade = timing.fade_ms;
	const appearance = timing.hold_ms + 2 * fade;
	const alpha = `clip(min(${cycle},${appearance}-${cycle})/${fade},0,1)`;
	const opacity = cutoff === undefined ? alpha : `${alpha}*lt(${time}-${cycle},${cutoff})`;
	const commands = quoteFilter(quoteFilter(`0 [expr] colorchannelmixer aa ${quoteFilter(opacity)}`));

	// After a finite schedule, hold a transparent frame and release the overlay decoder.
	const finalFade = cutoff === undefined ? undefined : Math.floor((cutoff - 1) / timing.frequency_ms) * timing.frequency_ms + appearance - offset;
	const trim = finalFade === undefined ? '' : `,trim=end=${finalFade / 1000 + 2 / FADE_FRAME_RATE}`;
	const tail = finalFade === undefined ? '' : ',tpad=stop_mode=clone:stop=-1';
	const params = `${movie},${timestamps},fps=${FADE_FRAME_RATE}${trim},format=rgba,sendcmd=commands=${commands},colorchannelmixer${tail}`;
	const source = { source_type: 'lavfi' as const, params, ...(size ? { probe_hint: { format_name: 'lavfi' as const, video: [{
		width: size.width, height: size.height, codec: 'rawvideo' as const, pix_fmt: 'rgba' as const, stream_index: 0 as const, frame_rate: `${FADE_FRAME_RATE}/1`,
	}] } } : {}) };
	const resumed = { ...layer, source };
	delete resumed.timing;
	return resumed;
}

/** Reanchor the next appearance without replaying elapsed once-per-item decorations. */
export function resumeMediaLayer(layer: EtvMediaGraphicsLayer, start: number, elapsed: number, sizes?: ReadonlyMap<string, GraphicsSize>): RtspGraphicsLayer | undefined {
	const timing = layer.timing;
	if (!timing) {
		return layer;
	}
	const phase = timing.phase_offset_ms;
	const interval = timing.frequency_ms;
	const cutoff = timing.disable_after_ms;
	const resumedAt = start + elapsed;
	const anchor = timing.clock === 'content' ? start + phase : phase;
	const lastStart = anchor + Math.floor((resumedAt - anchor) / interval) * interval;
	const awaitingFirst = timing.clock === 'content' && elapsed < phase;
	const offset = resumedAt - lastStart;
	const fadeOut = timing.fade_ms + timing.hold_ms;
	const appearance = fadeOut + timing.fade_ms;
	if (cutoff !== undefined && elapsed >= cutoff && (
		awaitingFirst
		|| lastStart >= start + cutoff
		|| offset >= appearance
	)) {
		return undefined;
	}

	// Next skips ramp starts before the join. Sample the original cycle in the input instead.
	if (!awaitingFirst && ((offset > 0 && offset < timing.fade_ms) || (offset > fadeOut && offset < appearance))) {
		return resumeFade(layer, timing, offset, cutoff === undefined ? undefined : start + cutoff - lastStart, sizes?.get(layer.source.path));
	}

	// The worker rebases the item's start to the join. Wall timing also preserves a cycle
	// that began before the join, which a nonnegative content phase cannot represent.
	return { ...layer, timing: {
		...timing,
		clock: awaitingFirst ? 'content' : 'wall',
		phase_offset_ms: awaitingFirst ? phase - elapsed : anchor % interval,
		...(cutoff === undefined ? {} : { disable_after_ms: Math.max(1, cutoff - elapsed) }),
	} };
}

/** Rebase published RTSP decorations to the concrete start used by the native pipeline. */
export function resumeRtspGraphics(
	published: PublishedRtspGraphics,
	resumedAt: number,
	clock?: Pick<GraphicsClock, 'resume'>,
	weather?: Pick<GraphicsWeather, 'resume'>,
	finish?: number,
	custom?: Pick<CustomGraphicsCanvas, 'resume'>,
): RtspGraphicsLayer[] {
	const elapsed = Math.max(0, resumedAt - published.start);
	const windowFinish = Math.min(finish ?? Infinity, published.finish ?? Infinity);
	return published.layers.flatMap(layer => {
		const resumed = layer.kind === 'media' && (elapsed > 0 || layer.timing?.clock === 'wall')
			? resumeMediaLayer(layer, published.start, elapsed, published.sizes)
			: resumePlayoutGraphic(layer, published.start, elapsed, clock, weather, published.sizes, windowFinish, custom);
		return resumed ? [resumed] : [];
	});
}

/** Continue a layer on its original clock, returning null for weather known to be invisible. */
export function resumePlayoutGraphic(
	layer: EtvGraphicsLayer,
	start: number,
	elapsed: number,
	clock?: Pick<GraphicsClock, 'resume'>,
	weather?: Pick<GraphicsWeather, 'resume'>,
	sizes?: ReadonlyMap<string, GraphicsSize>,
	finish?: number,
	custom?: Pick<CustomGraphicsCanvas, 'resume'>,
	refreshWindow = false,
): RtspGraphicsLayer | null | undefined {
	if (layer.kind === 'canvas') {
		if (layer.source.source_type === 'local') {
			return elapsed === 0 ? layer : { ...layer, source: { ...layer.source, in_point_ms: (layer.source.in_point_ms ?? 0) + elapsed } };
		}
		const httpLayer = layer as Extract<EtvGraphicsLayer, { source: { source_type: 'http' } }>;
		const customLayer = custom?.resume(httpLayer, elapsed, finish);
		if (customLayer !== undefined) {
			return customLayer;
		}
		const weatherLayer = weather?.resume(httpLayer, elapsed, finish, refreshWindow);
		if (weatherLayer !== undefined) {
			return weatherLayer;
		}
		return elapsed === 0 ? layer : clock?.resume(httpLayer, elapsed);
	}
	return elapsed === 0 ? layer : resumeMediaLayer(layer, start, elapsed, sizes);
}
