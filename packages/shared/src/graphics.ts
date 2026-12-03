import { z } from 'zod';
import { weatherPresentationSchema } from './weather.js';
import { programTemplateContextSchema } from './program-metadata.js';
import { MAX_MEDIA_DURATION_MILLISECONDS, SECONDS_PER_SCHEDULING_DAY } from './time.js';
import { graphicsMarkerAnchors, graphicsMarkerStart, graphicsMarkerTimingSchema, isGraphicsMarkerAnchor, type GraphicsMarkerAnchor } from './graphics-marker-timing.js';

/** How a scheduling scope modifies its inherited graphics stack. */
export const graphicsAssignmentSchema = z.discriminatedUnion('mode', [
	z.object({ mode: z.literal('inherit') }).strict(),
	z.object({ mode: z.literal('off') }).strict(),
	z.object({ mode: z.literal('add'), presetId: z.uuid() }).strict(),
	z.object({ mode: z.literal('replace'), presetId: z.uuid() }).strict(),
]);

/** A scheduling scope's optional override of inherited graphics. */
export type GraphicsAssignment = z.infer<typeof graphicsAssignmentSchema>;

/** Optional graphics on either side of a cut. Omission inherits and null clears. */
export const segmentTransitionsSchema = z.object({ leave: z.uuid().nullable().optional(), enter: z.uuid().nullable().optional() }).strict();

/** Independently assigned presets on the outgoing and incoming footage. */
export type SegmentTransitions = z.infer<typeof segmentTransitionsSchema>;

/** Preserve explicit None choices and omit a pair whose sides both inherit. */
export function normalizeSegmentTransitions(transitions?: SegmentTransitions | null): SegmentTransitions | undefined {
	const { leave, enter } = transitions ?? {};
	return leave !== undefined || enter !== undefined ? { ...(leave !== undefined && { leave }), ...(enter !== undefined && { enter }) } : undefined;
}

/** A committed edge can belong to a media skip, an authored filler block, or both. */
export interface SegmentTransitionEdges {
	start?: { skip?: SegmentTransitions | undefined; filler?: SegmentTransitions | undefined } | undefined;
	finish?: { skip?: SegmentTransitions | undefined; filler?: SegmentTransitions | undefined } | undefined;
}

/** Fixed window on either side of a scheduled cut. */
export const SEGMENT_TRANSITION_MS = 250;

/** Stable IDs for the direction-specific bundled transitions. */
export const segmentFadePresetIds = {
	leave: '2cd52ff4-16dc-4349-9000-166b643d1009',
	enter: '2cd52ff4-16dc-4349-9000-166b643d1010',
} as const;

/** Anchors accepted by the pinned playout engine. */
export const graphicsAnchors = ['top_left', 'top_center', 'top_right', 'center_left', 'center', 'center_right', 'bottom_left', 'bottom_center', 'bottom_right'] as const;

/** The maximum frame margin or centered offset, as a percentage of the reference dimension. */
export const MAX_GRAPHICS_MARGIN_PERCENT = 100;

/** IDs of the protected, bundled examples. */
export const graphicsExampleIds = [
	'2cd52ff4-16dc-4349-9000-166b643d1001',
	'2cd52ff4-16dc-4349-9000-166b643d1002',
	'2cd52ff4-16dc-4349-9000-166b643d1003',
	'2cd52ff4-16dc-4349-9000-166b643d1004',
	'2cd52ff4-16dc-4349-9000-166b643d1005',
	'2cd52ff4-16dc-4349-9000-166b643d1006',
	'2cd52ff4-16dc-4349-9000-166b643d1007',
	'2cd52ff4-16dc-4349-9000-166b643d1008',
	segmentFadePresetIds.leave,
	segmentFadePresetIds.enter,
] as const;

/** The visual editor's percentage domain. */
const percent = z.number().min(0).max(100);
/** Allow signed frame offsets on either axis at every anchor. */
const marginPercent = z.number().min(-MAX_GRAPHICS_MARGIN_PERCENT).max(MAX_GRAPHICS_MARGIN_PERCENT);
/** Bounded milliseconds accepted from an author. */
const milliseconds = z.number().int().min(0).max(86_400_000);
/** Bound preview seeking independently of authored timing, including long committed airings. */
export const MAX_GRAPHICS_PREVIEW_ELAPSED_MS = MAX_MEDIA_DURATION_MILLISECONDS + SECONDS_PER_SCHEDULING_DAY * 1_000;
/** Elapsed position on the committed preview timeline. */
const previewMilliseconds = z.number().int().min(0).max(MAX_GRAPHICS_PREVIEW_ELAPSED_MS);
/** A positive fade avoids FFmpeg's default frame-count fade for zero duration. */
export const MIN_GRAPHICS_FADE_MS = 1;

/** An installed graphics font and its bounded styling controls. */
const style = z.object({
	fontId: z.uuid().optional(),
	size: z.number().int().min(8).max(192),
	color: z.string().regex(/^#[0-9a-f]{6}$/i),
	bold: z.boolean().optional(),
	italic: z.boolean().optional(),
}).strict();

/** Give each managed font a family independent of its installed name. */
export function graphicsFontAlias(id: string): string {
	return `MoiraiGraphics-${id}`;
}
/** Maximum length of a layer name in the editor and YAML. */
export const MAX_GRAPHICS_LAYER_NAME_LENGTH = 80;
/** Maximum number of layers in one graphics preset. */
export const MAX_GRAPHICS_LAYERS = 8;

/** Fields shared by all graphics layers. */
const common = {
	id: z.uuid(),
	name: z.string().trim().min(1).max(MAX_GRAPHICS_LAYER_NAME_LENGTH).optional(),
	hidden: z.boolean().optional(),
	anchor: z.enum(graphicsAnchors),
	rotation: z.number().min(-180).max(180).optional(),
	attachment: z.object({
		layerId: z.uuid(),
		anchor: z.enum(graphicsAnchors),
		offsetX: z.number().min(-100).max(100),
		offsetY: z.number().min(-100).max(100),
	}).strict().optional(),
	horizontalMargin: marginPercent,
	verticalMargin: marginPercent,
	width: percent.min(1).optional(),
	opacity: percent,
	withinSource: z.boolean(),
	timing: z.discriminatedUnion('mode', [
		z.object({ mode: z.literal('always') }).strict(),
		z.object({
			mode: z.literal('once'), anchor: z.enum(['item-end', 'slot-start', 'slot-end', ...graphicsMarkerAnchors]).optional(),
			phase: milliseconds, fade: milliseconds.min(MIN_GRAPHICS_FADE_MS), hold: milliseconds,
		}).strict(),
		z.object({
			mode: z.literal('periodic'), clock: z.enum(['content', 'wall']), frequency: milliseconds.min(1),
			phase: milliseconds, fade: milliseconds.min(MIN_GRAPHICS_FADE_MS), hold: milliseconds, cutoff: milliseconds.min(1).optional(),
		}).strict(),
	]),
};

/** Shape primitives supported by the visual editor and rasterizer. */
export const graphicsShapes = ['rectangle', 'roundedRectangle', 'ellipse', 'line'] as const;

/** Color and independent alpha at one point of a shape gradient. */
const gradientStop = z.object({
	color: z.string().regex(/^#[0-9a-f]{6}$/i),
	opacity: percent,
}).strict();

/** Maximum number of intermediate stops in one shape gradient. */
export const MAX_GRAPHICS_GRADIENT_STOPS = 16;

/** A gradient stop with an explicit position between the endpoints. */
const positionedGradientStop = gradientStop.extend({ position: z.number().int().min(1).max(99) });

/** A strictly ascending sequence gives each intermediate stop a distinct position. */
const gradientStops = z.array(positionedGradientStop).max(MAX_GRAPHICS_GRADIENT_STOPS).superRefine((stops, context) => {
	for (let index = 1; index < stops.length; index++) {
		if (stops[index]!.position <= stops[index - 1]!.position) {
			context.addIssue({ code: 'custom', path: [index, 'position'], message: 'Stop positions must be unique and in increasing order' });
			break;
		}
	}
});

/** Paint fields shared by the two gradient modes. */
const gradientPaint = { start: gradientStop, end: gradientStop, stops: gradientStops.optional() };

/** Linear fills use a clockwise angle from up. Radial fills run from center to edge. */
const shapeGradient = z.discriminatedUnion('mode', [
	z.object({
		mode: z.undefined().optional(), angle: z.number().min(0).max(360), ...gradientPaint,
	}).strict(),
	z.object({ mode: z.literal('radial'), ...gradientPaint }).strict(),
]);

/** The authorable paint for a linear or radial shape fill. */
export type GraphicsShapeGradient = z.infer<typeof shapeGradient>;

/** One color and opacity on a gradient ramp, including its percentage position. */
export type GraphicsGradientStop = z.infer<typeof positionedGradientStop>;

/** Combine the fixed endpoints with any authored stops for display or rendering. */
export function graphicsGradientStops(gradient: GraphicsShapeGradient): GraphicsGradientStop[] {
	return [{ ...gradient.start, position: 0 }, ...(gradient.stops ?? []), { ...gradient.end, position: 100 }];
}

/** Bounded vector geometry in pixels, before native layer scaling. */
const shape = z.object({
	primitive: z.enum(graphicsShapes),
	skewX: z.number().min(-40).max(40).optional(),
	skewY: z.number().min(-40).max(40).optional(),
	width: z.number().int().min(1).max(1920),
	height: z.number().int().min(1).max(1080),
	fill: z.string().regex(/^#[0-9a-f]{6}$/i),
	gradient: shapeGradient.optional(),
	stroke: z.string().regex(/^#[0-9a-f]{6}$/i),
	strokeWidth: z.number().int().min(0).max(64),
	radius: z.number().int().min(0).max(540),
}).strict();

/** Maximum length of a graphics text template before Liquid rendering. */
export const MAX_GRAPHICS_TEXT_LENGTH = 4096;

/** Ordered, bounded authoring model shared by YAML and visual editing. */
export const graphicsDocumentSchema = z.object({
	version: z.literal(1),
	layers: z.array(z.discriminatedUnion('kind', [
		z.object({ ...common, kind: z.literal('weather'), width: percent.min(1), height: percent.min(1),
			weather: weatherPresentationSchema }).strict(),
		z.object({ ...common, kind: z.literal('custom'), width: percent.min(1), height: percent.min(1),
			customLayerId: z.uuid() }).strict(),
		z.object({ ...common, kind: z.literal('media'), assetId: z.uuid() }).strict(),
		z.object({ ...common, kind: z.literal('shape'), height: percent.min(1).optional(), shape }).strict(),
		z.object({
			...common, kind: z.literal('clock'), width: percent.min(4).max(25),
			badge: z.object({
				color: gradientStop.shape.color, background: gradientStop.shape.color, backgroundOpacity: percent,
			}).strict(),
		}).strict(),
		z.object({
			...common, kind: z.literal('text'), text: z.string().max(MAX_GRAPHICS_TEXT_LENGTH),
			style, styles: z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), style).optional(),
		}).strict(),
	])).max(MAX_GRAPHICS_LAYERS),
}).strict().superRefine(({ layers }, context) => {
	const ids = new Set<string>();
	const byId = new Map(layers.map(layer => [layer.id, layer]));
	for (const [index, layer] of layers.entries()) {
		if (ids.has(layer.id)) {
			context.addIssue({ code: 'custom', path: ['layers', index, 'id'], message: 'Layer IDs must be unique' });
		}
		ids.add(layer.id);

		const chain = new Set([layer.id]);
		for (let link = layer.attachment; link; link = byId.get(link.layerId)?.attachment) {
			if (chain.has(link.layerId) || !byId.has(link.layerId) || ['clock', 'weather', 'custom'].includes(byId.get(link.layerId)?.kind ?? '')) {
				context.addIssue({ code: 'custom', path: ['layers', index, 'attachment', 'layerId'], message: 'Attach to an existing media, text, or shape layer without creating a cycle' });
				break;
			}
			chain.add(link.layerId);
		}

		if (layer.kind === 'clock' && (layer.timing.mode !== 'always' || layer.rotation !== undefined || layer.attachment)) {
			context.addIssue({ code: 'custom', path: ['layers', index], message: 'Clock layers require always timing and use frame or source placement without rotation' });
		}

		if (layer.kind === 'weather' && (layer.rotation !== undefined || layer.attachment)) {
			context.addIssue({ code: 'custom', path: ['layers', index], message: 'Weather layers use frame or source placement without rotation' });
		}
		if (layer.kind === 'custom' && (layer.rotation !== undefined || layer.attachment)) {
			context.addIssue({ code: 'custom', path: ['layers', index], message: 'Custom layers use frame or source placement without rotation' });
		}

		const timing = layer.timing;
		if (timing.mode !== 'always' && (timing.fade > timing.hold || timing.hold + 2 * timing.fade === 0
			|| (timing.mode === 'periodic' && (timing.hold + 2 * timing.fade > timing.frequency || timing.phase >= timing.frequency)))) {
			context.addIssue({ code: 'custom', path: ['layers', index, 'timing'], message: 'Require a nonempty appearance, fade ≤ hold, and periodic phase and appearance within the cycle' });
		}
		if (layer.kind === 'text' && Object.keys(layer.styles ?? {}).length > 12) {
			context.addIssue({ code: 'custom', path: ['layers', index, 'styles'], message: 'Use at most 12 named styles' });
		}
	}
});

/** Validated graphics preset content. */
export type GraphicsDocument = z.infer<typeof graphicsDocumentSchema>;
/** One authorable graphics layer. */
export type GraphicsLayer = GraphicsDocument['layers'][number];
/** Aspect ratio of the clock badge in the preview and playback. */
export const graphicsClockSize = { width: 384, height: 108 } as const;

/** A deterministic UTC timeline used in the sample gallery. */
export const graphicsSampleStart = Date.parse('2026-01-01T14:27:36Z');

/** Design frame and maximum raster dimensions for the editable graphics canvas. */
export const graphicsLayoutSize = { width: 1920, height: 1080 } as const;

/** Format a programme or clock instant using an explicit broadcast time zone. */
export function graphicsTimeFormatter(timeZone: string, seconds = false): Intl.DateTimeFormat {
	return new Intl.DateTimeFormat('en-GB', {
		timeZone, hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hourCycle: 'h23',
	});
}

/** Shared sample schedule for the browser layout and rendered previews. */
export const graphicsSampleSchedule = [
	{ title: 'The Alpine Expedition', subtitle: 'A journey through the high Alps', start: '2026-01-01T14:00:00Z', finish: '2026-01-01T14:30:00Z', startTime: '14:00' },
	{ title: 'Mountain Rescue', subtitle: null, start: '2026-01-01T14:30:00Z', finish: '2026-01-01T15:30:00Z', startTime: '14:30' },
	{ title: 'Alpine Wildlife', subtitle: null, start: '2026-01-01T15:30:00Z', finish: '2026-01-01T16:30:00Z', startTime: '15:30' },
] as const;

/** Raw catalog fields exposed to Liquid for a playing clip or scheduled airing. */
export const graphicsMediaSchema = z.object({
	title: z.string().nullable(), subtitle: z.string().nullable(), kind: z.string().nullable(),
	seriesTitle: z.string().nullable(), seasonNumber: z.number().nullable(), episodeNumber: z.number().nullable(),
	episodeEndNumber: z.number().nullable(), year: z.number().nullable(), releaseDate: z.string().nullable(),
	description: z.string().nullable(), durationSeconds: z.number().nullable(),
	originalTitle: z.string().nullable(), edition: z.string().nullable(), certification: z.string().nullable(),
	rating: z.number().nullable(), userRating: z.number().nullable(), primaryGenre: z.string().nullable(),
	genres: z.array(z.string()), tags: z.array(z.string()),
	cast: z.array(z.object({ name: z.string(), role: z.string().nullable() })), directors: z.array(z.string()),
	writers: z.array(z.string()), studios: z.array(z.string()), countries: z.array(z.string()),
	artist: z.string().nullable(), artists: z.array(z.string()), album: z.string().nullable(),
	trackNumber: z.number().nullable(), discNumber: z.number().nullable(),
});

/** Raw graphics metadata with null scalars and empty lists for unavailable fields. */
export type GraphicsMedia = z.infer<typeof graphicsMediaSchema>;

/** Committed airing times and guide labels with separate raw catalog metadata. */
export const graphicsAiringSchema = z.object({
	title: z.string(), subtitle: z.string().nullable(), start: z.iso.datetime({ offset: true }),
	finish: z.iso.datetime({ offset: true }), startTime: z.string(), media: graphicsMediaSchema,
	program: programTemplateContextSchema.optional(),
});

/** One complete primary airing exposed to Liquid. */
export type GraphicsAiring = z.infer<typeof graphicsAiringSchema>;

/** Maximum number of upcoming listings or primary airings available to a graphics template. */
export const MAX_GRAPHICS_UPCOMING = 8;

/** Current, next, and upcoming entries in a single timeline. */
const graphicsNeighboursSchema = z.object({
	now: graphicsAiringSchema.nullable(), next: graphicsAiringSchema.nullable(),
	upcoming: z.array(graphicsAiringSchema).max(MAX_GRAPHICS_UPCOMING),
});

/** One sequence of resolved listings or individual airings. */
export type GraphicsNeighbours = z.infer<typeof graphicsNeighboursSchema>;

/** Path-free Liquid context shared by both previews and playback. */
export const graphicsContextSchema = graphicsNeighboursSchema.extend({
	channel: z.object({ name: z.string(), number: z.string() }), media: graphicsMediaSchema.nullable(),
	program: programTemplateContextSchema.optional(),
	airings: graphicsNeighboursSchema,
});

/** Complete graphics Liquid values at one point in the broadcast. */
export type GraphicsContext = z.infer<typeof graphicsContextSchema>;

/** Defaults keep the raw media shape stable when catalog metadata is absent. */
export const emptyGraphicsMedia: GraphicsMedia = {
	title: null, subtitle: null, kind: null, seriesTitle: null, seasonNumber: null, episodeNumber: null,
	episodeEndNumber: null, year: null, releaseDate: null, description: null, durationSeconds: null,
	originalTitle: null, edition: null, certification: null, rating: null, userRating: null, primaryGenre: null,
	genres: [], tags: [], cast: [], directors: [], writers: [], studios: [], countries: [],
	artist: null, artists: [], album: null, trackNumber: null, discNumber: null,
};

/** Keep channel identity available while no item can be resolved. */
export function emptyGraphicsContext(channel: GraphicsContext['channel']): GraphicsContext {
	return {
		channel: { name: channel.name, number: channel.number }, media: null, now: null, next: null, upcoming: [],
		airings: { now: null, next: null, upcoming: [] },
	};
}

/** Use the same representative guide and catalog values in every sample preview. */
const sampleAirings = graphicsSampleSchedule.map((airing, index): GraphicsAiring => ({
	...airing,
	program: { metadata: { showcase_actor: ['Sigourney Weaver', 'Michelle Yeoh', 'Tony Leung'][index]! } },
	media: { ...emptyGraphicsMedia, title: airing.title, kind: 'episode', seriesTitle: 'The Alpine Expedition',
		seasonNumber: 1, episodeNumber: index + 1, year: 2026, durationSeconds: index === 0 ? 1800 : 3600 },
}));

/** Both sample timelines use the same representative individual listings. */
const sampleNeighbours: GraphicsNeighbours = {
	now: sampleAirings[0]!, next: sampleAirings[1]!, upcoming: sampleAirings.slice(1),
};

/** Shared deterministic sample Liquid values. */
export const sampleGraphicsContext: GraphicsContext = {
	channel: { name: 'Moirai TV', number: '12' }, media: sampleAirings[0]!.media,
	program: { metadata: { showcase_actor: 'Sigourney Weaver' } },
	...sampleNeighbours, airings: sampleNeighbours,
};

/** Draw a validated clock badge at a fixed aspect ratio for compositing. */
export function graphicsClockSvg(badge: Extract<GraphicsLayer, { kind: 'clock' }>['badge'], time: string, width = 384, height = 108, opacity = 100): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 384 108"><g opacity="${opacity / 100}"><rect width="384" height="108" rx="22" fill="${badge.background}" fill-opacity="${badge.backgroundOpacity / 100}"/><text x="192" y="75" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="74" fill="${badge.color}">${time}</text></g></svg>`;
}

/** Fit radial stops to the fill bounds and linear stops to the CSS gradient line. */
function graphicsGradientSvg(gradient: GraphicsShapeGradient, width: number, height: number): string {
	const stops = graphicsGradientStops(gradient).map(({ position, color, opacity }) =>
		`<stop offset="${position / 100}" stop-color="${color}" stop-opacity="${opacity / 100}"/>`).join('');
	if (gradient.mode === 'radial') {
		return `<defs><radialGradient id="fill-gradient" gradientUnits="objectBoundingBox" cx="50%" cy="50%" r="50%">${stops}</radialGradient></defs>`;
	}

	const radians = gradient.angle * Math.PI / 180;
	const x = Math.sin(radians);
	const y = -Math.cos(radians);
	const halfSpan = (Math.abs(x) * width + Math.abs(y) * height) / 2;
	return `<defs><linearGradient id="fill-gradient" gradientUnits="userSpaceOnUse" x1="${width / 2 - x * halfSpan}" y1="${height / 2 - y * halfSpan}" x2="${width / 2 + x * halfSpan}" y2="${height / 2 + y * halfSpan}">${stops}</linearGradient></defs>`;
}

/** Draw a shape at its authored size or stretch it to the resolved viewport. */
export function graphicsShapeSvg(geometry: z.infer<typeof shape>, viewport?: { width: number; height: number }): string {
	const { width, height, fill, gradient, stroke, strokeWidth, radius, primitive } = geometry;
	const inset = Math.min(primitive === 'line' ? Math.max(1, strokeWidth) : strokeWidth, width, height) / 2;
	const definition = gradient && primitive !== 'line' ? graphicsGradientSvg(gradient, width, height) : '';
	const paint = `fill="${definition ? 'url(#fill-gradient)' : fill}" stroke="${stroke}" stroke-width="${inset * 2}"`;
	let element: string;
	if (primitive === 'ellipse') {
		element = `<ellipse cx="${width / 2}" cy="${height / 2}" rx="${width / 2 - inset}" ry="${height / 2 - inset}" ${paint}/>`;
	}
	else if (primitive === 'line') {
		element = `<line x1="${inset}" y1="${height - inset}" x2="${width - inset}" y2="${inset}" ${paint}/>`;
	}
	else {
		const rounding = primitive === 'roundedRectangle' ? radius : 0;
		element = `<rect x="${inset}" y="${inset}" width="${width - 2 * inset}" height="${height - 2 * inset}" rx="${rounding}" ${paint}/>`;
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${viewport?.width ?? width}" height="${viewport?.height ?? height}" viewBox="0 0 ${width} ${height}"${viewport ? ' preserveAspectRatio="none"' : ''}>${definition}${element}</svg>`;
}

/** Preset draft accepted by create and update operations. */
export const graphicsDraftSchema = z.object({
	name: z.string().trim().min(1).max(120),
	yaml: z.string().min(1).max(32_768),
}).strict();
/** Stored preset including its protection status. */
export const graphicsPresetSchema = graphicsDraftSchema.extend({ id: z.uuid(), protected: z.boolean() });
/** Stored graphics preset. */
export type GraphicsPreset = z.infer<typeof graphicsPresetSchema>;
/** Managed asset metadata available to the editor. */
export const graphicsAssetSchema = z.object({
	id: z.uuid(),
	name: z.string(),
	kind: z.enum(['image', 'video', 'font']),
	format: z.enum(['png', 'apng', 'jpeg', 'gif', 'webp', 'webm', 'mp4', 'ttf', 'otf']),
	protected: z.boolean(),
});
/** Managed asset metadata. */
export type GraphicsAsset = z.infer<typeof graphicsAssetSchema>;
/** Render a preset draft against sample data or a committed channel airing. */
export const graphicsPreviewSchema = z.object({
	yaml: graphicsDraftSchema.shape.yaml,
	channelId: z.uuid().optional(),
	elapsedMs: previewMilliseconds,
	showWallClockLayers: z.boolean().optional(),
}).strict();

/** Select a point in a committed channel timeline relative to the preview reference. */
export const graphicsPreviewContextQuerySchema = z.object({
	channelId: z.uuid(), elapsedMs: z.coerce.number().pipe(previewMilliseconds),
	timing: z.literal('true').optional(),
	markers: z.literal('true').optional(),
}).strict();

/** Tell the editor whether item fields are available for the selected position. */
export const graphicsPreviewContextSchema = z.object({
	availability: z.enum(['available', 'gap', 'unavailable']), context: graphicsContextSchema,
	position: z.object({ at: z.iso.datetime(), timeZone: z.string() }).optional(),
	timing: z.object({
		item: z.object({ start: z.number().int().optional(), observedStart: z.number().int().optional(), finish: z.number().int() }).optional(),
		slot: z.object({
			start: z.number().int().optional(), finish: z.number().int().optional(),
			observedStart: z.number().int().optional(),
		}).optional(),
		markers: graphicsMarkerTimingSchema.optional(),
		seekThroughMs: previewMilliseconds,
	}).optional(),
});

/** Public response for the editable graphics preview. */
export type GraphicsPreviewContext = z.infer<typeof graphicsPreviewContextSchema>;

/** Timing coordinates for the current media, detected markers, and slot. */
export type GraphicsTimingBounds = Omit<NonNullable<GraphicsPreviewContext['timing']>, 'seekThroughMs'>;

/** Read a visible layer's marker reference when it needs detected source timing. */
export function graphicsLayerMarkerAnchor(layer: GraphicsLayer): GraphicsMarkerAnchor | undefined {
	return !layer.hidden && layer.opacity > 0 && layer.timing.mode === 'once' && isGraphicsMarkerAnchor(layer.timing.anchor)
		? layer.timing.anchor : undefined;
}

/** The sample slot contains two equally long videos. */
export const GRAPHICS_SAMPLE_SLOT_MS = 60_000;

/** Resolve the sample video and slot on the editor's elapsed clock. */
export function graphicsSampleTiming(at: number): GraphicsTimingBounds {
	const part = GRAPHICS_SAMPLE_SLOT_MS / 2;
	const start = at < part ? 0 : part;
	const finish = start + part;
	return at >= 0 && at < GRAPHICS_SAMPLE_SLOT_MS ? {
		item: { start, finish },
		slot: { start: 0, finish: GRAPHICS_SAMPLE_SLOT_MS },
		markers: { intro: { start: 3_000, end: 10_000 }, credits: { start: 18_000, end: 24_000 }, spans: [{ sourceStart: 0, start, finish }] },
	} : {};
}

/** Count once from a reference boundary and reject offsets outside the known interval. */
export function graphicsAnchoredStart(timing: Extract<GraphicsLayer['timing'], { mode: 'once' }>, bounds: GraphicsTimingBounds): number | undefined {
	if (isGraphicsMarkerAnchor(timing.anchor)) {
		return graphicsMarkerStart(timing.anchor, timing.phase, bounds.markers);
	}
	const range = timing.anchor === 'item-end' ? bounds.item : bounds.slot;
	const lower = range?.start ?? range?.observedStart;
	if (!timing.anchor || !range || lower === undefined) {
		return undefined;
	}
	const origin = timing.anchor === 'slot-start' ? (range.start === undefined ? undefined : range.start + timing.phase)
		: range.finish === undefined ? undefined : range.finish - timing.phase;
	return origin !== undefined && origin >= lower && (range.finish === undefined || origin < range.finish) ? origin : undefined;
}

/** Sample one fade, hold, and fade-out at the given offset from its origin. */
export function graphicsAppearanceOpacity(timing: { fade: number; hold: number }, elapsed: number): number {
	return Math.max(0, Math.min(1, elapsed / timing.fade, (timing.hold + 2 * timing.fade - elapsed) / timing.fade));
}

/** Sample an anchored appearance and clip it at the reference ending. */
export function graphicsAnchoredOpacity(timing: Extract<GraphicsLayer['timing'], { mode: 'once' }>, bounds: GraphicsTimingBounds, at: number): number {
	const origin = graphicsAnchoredStart(timing, bounds);
	if (isGraphicsMarkerAnchor(timing.anchor) && !bounds.markers?.spans.some(span => span.start <= at && at < span.finish)) {
		return 0;
	}
	const finish = graphicsAnchoredFinish(timing.anchor, bounds) ?? Infinity;
	return origin === undefined || at >= finish ? 0 : graphicsAppearanceOpacity(timing, at - origin);
}

/** Clip a shared appearance at its scheduled media or slot ending. */
function graphicsAnchoredFinish(anchor: Extract<GraphicsLayer['timing'], { mode: 'once' }>['anchor'], bounds: GraphicsTimingBounds): number | undefined {
	return isGraphicsMarkerAnchor(anchor) ? bounds.markers?.spans.at(-1)?.finish
		: anchor === 'item-end' ? bounds.item?.finish : anchor ? bounds.slot?.finish : undefined;
}

/** Choose the first valid occurrence on the sample timeline for gallery previews. */
export function graphicsSampleAppearance(timing: Extract<GraphicsLayer['timing'], { mode: 'once' }>): { start: number; finish: number } | undefined {
	const bounds = graphicsSampleTiming(0);
	const start = timing.anchor ? graphicsAnchoredStart(timing, bounds) : timing.phase;
	if (start === undefined) {
		return undefined;
	}
	const end = graphicsAnchoredFinish(timing.anchor, bounds);
	return { start, finish: Math.min(end ?? Infinity, start + 2 * timing.fade + timing.hold) };
}

/** Select a gallery frame inside the clipped appearance, including a truncated fade. */
export function graphicsSampleFrame(timing: GraphicsLayer['timing']): number | undefined {
	if (timing.mode === 'periodic' && timing.clock === 'content') {
		return timing.phase < (timing.cutoff ?? Infinity) ? timing.phase + timing.fade + timing.hold / 2 : undefined;
	}
	if (timing.mode === 'once') {
		const appearance = graphicsSampleAppearance(timing);
		return appearance && (appearance.start + appearance.finish) / 2;
	}
}

/** Fit one saved Custom Layer to the layout canvas using already resolved, path-free values. */
export const customGraphicsLayoutPreviewSchema = z.object({
	width: z.number().int().min(1).max(graphicsLayoutSize.width),
	height: z.number().int().min(1).max(graphicsLayoutSize.height),
	elapsedMs: previewMilliseconds,
	context: graphicsContextSchema.optional(),
	at: z.iso.datetime().optional(),
}).strict();

/** Inputs for the isolated Custom Layer layout render. */
export type CustomGraphicsLayoutPreview = z.infer<typeof customGraphicsLayoutPreviewSchema>;

/** A complete text style used by a base layer or one named run. */
export type GraphicsTextStyle = z.infer<typeof style>;

/** Protect interpolated metadata from being interpreted as authored style tags. */
export function escapeGraphicsTextValue(value: unknown): string {
	return String(value ?? '').replaceAll('&', '&amp;').replaceAll('[', '&#91;').replaceAll(']', '&#93;');
}

/** Decode only the escapes used to protect interpolated graphics values. */
export function unescapeGraphicsTextValue(text: string): string {
	return text.replace(/&amp;|&#91;|&#93;/g, entity => ({ '&amp;': '&', '&#91;': '[', '&#93;': ']' })[entity]!);
}

/** Split authored text into styled runs, preserving unknown or mismatched tags literally. */
export function graphicsTextRuns(text: string, base: GraphicsTextStyle, styles: Record<string, GraphicsTextStyle> = {}): Array<{ text: string; style: GraphicsTextStyle }> {
	const stack: string[] = [];
	const runs: Array<{ text: string; style: GraphicsTextStyle }> = [];
	let cursor = 0;
	for (const match of text.matchAll(/\[(\/?)([a-z][a-z0-9_-]{0,31})\]/g)) {
		const name = match[2]!;
		const current = stack.at(-1);
		if (!Object.hasOwn(styles, name) || (match[1] && current !== name)) {
			continue;
		}
		if (match.index! > cursor) {
			runs.push({ text: text.slice(cursor, match.index), style: (current ? styles[current] : undefined) ?? base });
		}
		if (match[1]) {
			stack.pop();
		}
		else {
			stack.push(name);
		}
		cursor = match.index! + match[0].length;
	}
	const final = stack.at(-1);
	if (cursor < text.length) {
		runs.push({ text: text.slice(cursor), style: (final ? styles[final] : undefined) ?? base });
	}
	return runs;
}
