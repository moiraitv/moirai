import { z } from 'zod';

/** Once-per-item references supplied by intro and credits detection. */
export const graphicsMarkerAnchors = ['intro-start', 'intro-end', 'credits-start', 'credits-end'] as const;

/** A single detected boundary used by a graphics layer. */
export type GraphicsMarkerAnchor = typeof graphicsMarkerAnchors[number];

/** Identify references that need source marker data. */
export function isGraphicsMarkerAnchor(anchor: string | undefined): anchor is GraphicsMarkerAnchor {
	return graphicsMarkerAnchors.some(value => value === anchor);
}

/** Select the detection result needed by a graphics reference. */
export function graphicsMarkerKind(anchor: GraphicsMarkerAnchor): 'intro' | 'credits' {
	return anchor.startsWith('intro-') ? 'intro' : 'credits';
}

/** Path-free marker coordinates and retained source spans, measured in milliseconds. */
export const graphicsMarkerTimingSchema = z.object({
	intro: z.object({ start: z.number().int(), end: z.number().int() }).optional(),
	credits: z.object({ start: z.number().int(), end: z.number().int() }).optional(),
	spans: z.array(z.object({ sourceStart: z.number().int(), start: z.number().int(), finish: z.number().int() })),
});

/** The selected airing's source coordinates and their positions on the playout clock. */
export type GraphicsMarkerTiming = z.infer<typeof graphicsMarkerTimingSchema>;

/** Project one source-relative appearance onto retained footage in the selected airing. */
export function graphicsMarkerStart(anchor: GraphicsMarkerAnchor, phase: number, timing?: GraphicsMarkerTiming): number | undefined {
	const range = timing?.[graphicsMarkerKind(anchor)];
	if (!timing || !range) {
		return undefined;
	}

	const end = anchor.endsWith('-end');
	const edge = end ? range.end : range.start;
	const played = timing.spans.some(({ sourceStart, start, finish }) => {
		const sourceFinish = sourceStart + finish - start;
		return end ? sourceStart < edge && edge <= sourceFinish : sourceStart <= edge && edge < sourceFinish;
	});
	if (!played) {
		return undefined;
	}

	const source = end ? edge - phase : edge + phase;
	const span = timing.spans.find(({ sourceStart, start, finish }) => sourceStart <= source && source < sourceStart + finish - start);
	return span && span.start + source - span.sourceStart;
}
