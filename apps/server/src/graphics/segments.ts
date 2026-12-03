import { prepareGraphicsContexts } from './context.js';
import type { GraphicsListingWindow } from './guide-listings.js';
import { intersectsPlayout, type PlayoutWindow } from '../playback/playout-window.js';
import { needsCustomGraphicsContext, needsGraphicsContext } from './render.js';
import type { Repository } from '../repository/index.js';
import { graphicsLayerMarkerAnchor, graphicsMarkerKind, graphicsRenderLayers, isGraphicsMarkerAnchor, type Channel, type GraphicsAssignment, type GraphicsContext, type GraphicsTimingBounds, type SegmentTransitions, type TimelineSegment } from '@moirai/shared';
import type { GraphicsAssignments, GraphicsRepository, PreparedGraphicsPresets } from '../repository/graphics.js';
import { indexGraphicsTiming, recoverGraphicsSlotOccurrences, type GraphicsTimingCommit } from './timing-bounds.js';
import { indexSegmentTransitions } from './segment-transitions.js';
import { graphicsMarkerMediaId, indexGraphicsMarkerTiming } from './marker-timing.js';
import { MAX_MARKER_DEMAND, type MarkerDemand } from '../scheduling/marker-spans.js';

/** Optional graphics work yields quickly when a viewer is waiting. */
export const graphicsPreparationBudget = { live: 120, background: 2_000 };

/** One active preset and whether its text is eligible on the current item. */
export interface ResolvedGraphicsPreset {
	id: string;
	text: boolean;
	edge?: 'enter' | 'leave';
}

/** Committed metadata and ordered graphics needed by the playout adapter. */
export type GraphicsSegment = Pick<TimelineSegment, 'id' | 'airing' | 'role' | 'title' | 'subtitle' | 'start' | 'finish' | 'fillerPresetId' | 'mediaItemId' | 'programId' | 'externalSourceType'> & {
	presets?: ResolvedGraphicsPreset[];
	timingBounds?: GraphicsTimingBounds;
	transitions?: SegmentTransitions | undefined;
};

/** Keep primary items, authored rolls, and indexed filler eligible for graphics. */
export function isGraphicsEligible(segment: Pick<GraphicsSegment, 'role' | 'airing' | 'fillerPresetId' | 'mediaItemId'>): boolean {
	return segment.role === 'primary'
		|| (segment.role === 'filler' && Boolean(segment.airing || segment.fillerPresetId || segment.mediaItemId));
}

/** Resolve a stack for one committed item using its actual selection and placement. */
export function resolveGraphicsPresets(channel: Channel, segment: TimelineSegment, assignments: GraphicsAssignments): ResolvedGraphicsPreset[] {
	const primary = segment.role === 'primary';
	let stack: ResolvedGraphicsPreset[] = channel.graphicsPresetId ? [{ id: channel.graphicsPresetId, text: primary }] : [];
	const apply = (assignment: GraphicsAssignment | undefined, text: boolean): void => {
		if (!assignment || assignment.mode === 'inherit') {
			return;
		}
		if (assignment.mode === 'off') {
			stack = [];
			return;
		}
		stack = assignment.mode === 'replace' ? [] : stack.filter(preset => preset.id !== assignment.presetId);
		stack.push({ id: assignment.presetId, text });
	};

	apply(assignments.get(`schedule:${channel.id}`), primary);
	apply(assignments.get(`template:${segment.templateId}`), primary);
	const slot = assignments.get(`slot:${segment.slotId}`);
	if (!primary) {
		apply(slot, false);
	}
	const ancestry = segment.programAncestry?.length ? segment.programAncestry : segment.programId ? [segment.programId] : [];
	for (const id of ancestry) {
		apply(assignments.get(`program:${id}`), true);
	}
	if (primary) {
		apply(slot, true);
	}
	else if (segment.fillerPresetId) {
		apply(assignments.get(`filler:${segment.fillerPresetId}`), true);
	}
	return stack;
}

/** Keep eligible context even if only some items have assigned graphics. */
export function selectGraphicsSegments(segments: TimelineSegment[], channel?: Channel, assignments?: GraphicsAssignments): GraphicsSegment[] {
	const transitionsFor = indexSegmentTransitions(segments);
	return segments
		.filter(isGraphicsEligible)
		.map(segment => {
			const { id, airing, role, title, subtitle, start, finish, fillerPresetId, mediaItemId, programId, externalSourceType } = segment;
			const transitions = transitionsFor(segment);
			return { id, airing, role, title, subtitle, start, finish, fillerPresetId, mediaItemId, programId, externalSourceType, transitions,
				...(channel && assignments ? { presets: resolveGraphicsPresets(channel, segment, assignments) } : {}) };
		});
}

/** Resolve the assignments used for a physical item, including legacy channel defaults. */
export function graphicsAssignmentsForSegment(channel: Channel, segment: GraphicsSegment): ResolvedGraphicsPreset[] {
	const stack = segment.presets ?? (channel.graphicsPresetId ? [{ id: channel.graphicsPresetId, text: segment.role === 'primary' }] : []);
	const { enter, leave } = segment.transitions ?? {};
	return [
		...stack,
		...(enter ? [{ id: enter, text: true, edge: 'enter' as const }] : []),
		...(leave ? [{ id: leave, text: true, edge: 'leave' as const }] : []),
	];
}

/** Collect the distinct preset IDs required by a committed window. */
export function graphicsPresetIds(channel: Channel, segments: GraphicsSegment[]): Set<string> {
	return new Set(segments.flatMap(segment => graphicsAssignmentsForSegment(channel, segment).map(preset => preset.id)));
}

/** Optional graphics data transferred from the preparation worker with the compact guide. */
export interface PlayoutGraphics {
	segments: GraphicsSegment[];
	presets: PreparedGraphicsPresets;
	contexts?: Map<string, GraphicsContext>;
	markerDemand?: MarkerDemand[];
}

/** Hydrate the committed window once and allow video publication if preset data is unavailable. */
export function preparePlayoutGraphics(repository: GraphicsRepository, channel: Channel, committed: TimelineSegment[]): PlayoutGraphics | undefined {
	const assignments = repository.assignments({ channelId: channel.id, segments: committed });
	if (!channel.graphicsPresetId && !assignments.size && !committed.some(segment => segment.transitionEdges)) {
		return undefined;
	}
	const segments = selectGraphicsSegments(committed, channel, assignments);
	const ids = graphicsPresetIds(channel, segments);
	if (!ids.size) {
		return undefined;
	}
	try {
		return { segments, presets: repository.preparePresets(ids) };
	}
	catch {
		return { segments, presets: new Map() };
	}
}


/** Hydrate committed labels only for eligible text or Custom Layers. */
export async function preparePlayoutGraphicsLabels(
	repository: Repository,
	channel: Channel,
	committed: TimelineSegment[],
	timeZone: string,
	publicUrl: string,
	budgetMs: number | (() => number),
	window?: GraphicsListingWindow,
	playout?: PlayoutWindow,
	commit?: GraphicsTimingCommit | null,
): Promise<PlayoutGraphics | undefined> {
	const graphics = preparePlayoutGraphics(repository.graphics, channel, playout ? committed.filter((segment, index) =>
		intersectsPlayout(segment, playout) || Boolean(segment.transitionEdges
			&& [committed[index - 1], committed[index + 1]].some(neighbor => neighbor && intersectsPlayout(neighbor, playout)))) : committed);
	if (!graphics) {
		return undefined;
	}

	const normalPresetIds = new Set(graphics.segments.flatMap(segment => (segment.presets ?? []).map(preset => preset.id)));
	const timed = new Set([...graphics.presets].flatMap(([id, preset]) => normalPresetIds.has(id) && preset.document.layers.some(layer =>
		!layer.hidden && layer.timing.mode === 'once' && layer.timing.anchor && !isGraphicsMarkerAnchor(layer.timing.anchor)) ? [id] : []));
	let listingWindow: GraphicsListingWindow | undefined = window && { ...window, commit };
	if (timed.size) {
		const status = commit === undefined ? await repository.getTimelineMaterialization(channel.id).catch(() => null) : commit;
		const needsSlot = [...timed].some(id => graphics.presets.get(id)?.document.layers.some(layer => !layer.hidden
			&& layer.timing.mode === 'once' && (layer.timing.anchor === 'slot-start' || layer.timing.anchor === 'slot-end')));
		const occurrences = needsSlot && window && status && !status.guideOccurrences?.length
			? await recoverGraphicsSlotOccurrences(repository, channel.id, status, timeZone, window).catch(() => []) : undefined;
		listingWindow = window && { ...window, commit: status, recoveredOccurrences: occurrences };
		const timingFor = indexGraphicsTiming(committed, status, occurrences);
		const byId = new Map(committed.map(segment => [segment.id, segment]));
		for (const segment of graphics.segments) {
			if (segment.presets?.some(preset => timed.has(preset.id))) {
				segment.timingBounds = timingFor(byId.get(segment.id)!);
			}
		}
	}

	prepareGraphicsMarkers(repository, channel, committed, graphics, playout);

	const now = playout?.start ?? Date.now();
	const textPresets = new Set([...graphics.presets].flatMap(([id, preset]) =>
		graphicsRenderLayers(preset.document.layers).some(needsGraphicsContext) ? [id] : []));
	const customPresets = new Set([...graphics.presets].flatMap(([id, preset]) =>
		preset.document.layers.some(layer => !layer.hidden && needsCustomGraphicsContext(layer)) ? [id] : []));
	const targetIds = new Set(graphics.segments.filter(segment => Date.parse(segment.finish) > now
		&& graphicsAssignmentsForSegment(channel, segment).some(preset => customPresets.has(preset.id) || preset.text && textPresets.has(preset.id)))
		.map(segment => segment.id));
	if (!targetIds.size) {
		return graphics;
	}

	const started = performance.now();
	try {
		graphics.contexts = await prepareGraphicsContexts(
			repository,
			channel,
			committed,
			committed.filter(segment => targetIds.has(segment.id)),
			timeZone,
			publicUrl,
			() => (typeof budgetMs === 'number' ? budgetMs : budgetMs()) - (performance.now() - started),
			{ ...(listingWindow ? { window: listingWindow } : {}), playout: true, playoutThrough: playout?.finish },
		);
	}
	catch {
		graphics.contexts = new Map();
	}
	return graphics;
}

/** Read marker timing for the effective layers and return unresolved work for the publication owner. */
function prepareGraphicsMarkers(repository: Repository, channel: Channel, committed: TimelineSegment[], graphics: PlayoutGraphics, playout?: PlayoutWindow): void {
	const byPreset = new Map([...graphics.presets].flatMap(([id, preset]) => {
		const layers = preset.document.layers.flatMap(layer => {
			const anchor = graphicsLayerMarkerAnchor(layer);
			return anchor ? [{ kind: graphicsMarkerKind(anchor), text: layer.kind === 'text' }] : [];
		});
		return layers.length ? [[id, layers] as const] : [];
	}));
	if (!byPreset.size) {
		return;
	}
	const targets = graphics.segments.flatMap(segment => {
		const id = graphicsMarkerMediaId(segment);
		const kinds = new Set(segment.presets?.flatMap(assignment => (byPreset.get(assignment.id) ?? [])
			.flatMap(layer => assignment.text || !layer.text ? [layer.kind] : [])));
		return id && kinds.size ? [{ segment, id, kinds }] : [];
	});
	if (!targets.length) {
		return;
	}

	// The cache distinguishes an eligible uncached item from a definitive miss or ineligible source.
	try {
		const snapshot = repository.introCreditMarkers.eligibleSnapshot([...new Set(targets.map(target => target.id))]);
		const byId = new Map(committed.map(segment => [segment.id, segment]));
		const demand = new Map<string, MarkerDemand>();
		const now = Date.now();
		for (const { segment, id, kinds } of targets) {
			if (!channel.enabled || !snapshot[id] || Date.parse(segment.finish) <= now || playout && !intersectsPlayout(byId.get(segment.id)!, playout)) {
				continue;
			}
			for (const kind of kinds) {
				if (snapshot[id][kind] === undefined && demand.size < MAX_MARKER_DEMAND) {
					demand.set(`${id}:${kind}`, { id, kind });
				}
			}
		}
		if (demand.size) {
			graphics.markerDemand = [...demand.values()];
		}

		const timingFor = indexGraphicsMarkerTiming(repository, channel.id, committed, targets.map(({ segment }) => byId.get(segment.id)!), snapshot);
		for (const { segment } of targets) {
			const markers = timingFor(byId.get(segment.id)!);
			if (markers) {
				segment.timingBounds = { ...segment.timingBounds, markers };
			}
		}
	}
	catch {
		// Optional marker timing can be omitted when its cache is unavailable.
	}
}
