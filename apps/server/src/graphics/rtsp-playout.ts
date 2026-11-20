import type { EtvGraphicsLayer, EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import type { GraphicsClock } from './clock.js';

/** Native overlays and their original clock anchor, retained for a published RTSP airing. */
export interface PublishedRtspGraphics {
	start: number;
	layers: EtvGraphicsLayer[];
}

/** Reanchor the next appearance without replaying elapsed once-per-item decorations. */
function resumeMediaLayer(layer: EtvMediaGraphicsLayer, start: number, elapsed: number): EtvMediaGraphicsLayer | undefined {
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
	if (cutoff !== undefined && elapsed >= cutoff && (
		(timing.clock === 'content' && lastStart < anchor)
		|| lastStart >= start + cutoff
		|| lastStart + timing.hold_ms + 2 * timing.fade_ms <= resumedAt
	)) {
		return undefined;
	}

	// The worker rebases the item's start to the join. Wall timing also preserves a cycle
	// that began before the join, which a nonnegative content phase cannot represent.
	const awaitingFirst = timing.clock === 'content' && elapsed < phase;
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
): EtvGraphicsLayer[] {
	const elapsed = resumedAt - published.start;
	return elapsed <= 0 ? published.layers : published.layers.flatMap(layer => {
		const resumed = layer.kind === 'canvas' ? clock?.resume(layer, elapsed) : resumeMediaLayer(layer, published.start, elapsed);
		return resumed ? [resumed] : [];
	});
}
