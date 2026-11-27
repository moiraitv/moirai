<script setup lang="ts">
import { Context, Liquid } from 'liquidjs';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import sampleStill from '../../../../server/assets/graphics-preview.jpg';
import { graphicsResizeCursor, limitGraphicsTransform, moveGraphicsLayer, resizeGraphicsLayer } from '../../graphics-transform';
import { useChannelsStore } from '../../stores/channels';
import { useProgramMetadataLookup, escapeGraphicsTextValue, unescapeGraphicsTextValue, graphicsAnchoredOpacity, graphicsAppearanceOpacity, graphicsClockSize, graphicsClockSvg, graphicsFontAlias, graphicsLayoutSize, graphicsRenderLayers, sampleGraphicsContext, graphicsSampleStart, graphicsSampleTiming, graphicsTimeFormatter, graphicsShapeSvg, graphicsTextRuns, resolveGraphicsGeometry, sampleWeatherView, weatherGraphicSvg, type GraphicsContext, type GraphicsGeometry, type GraphicsSize, type GraphicsAsset, type GraphicsLayer, type GraphicsRect, type GraphicsTextStyle, type GraphicsTimingBounds } from '@moirai/shared';

const props = defineProps<{ layers: GraphicsLayer[]; assets: GraphicsAsset[]; selected?: string; disabled?: boolean; elapsedMs: number; frame?: string; context?: GraphicsContext | undefined; thumbnail?: boolean; animateWeather?: boolean; customPreviews?: ReadonlyMap<string, string>; timingBounds?: GraphicsTimingBounds | null | undefined }>();
const emit = defineEmits<{ select: [id: string]; patch: [id: string, changes: Record<string, unknown>]; customPreviewError: [url: string] }>();
const stage = ref<HTMLElement>();
const channelsStore = useChannelsStore();
const sampleClock = computed(() => clockFormatter.format(graphicsSampleStart + props.elapsedMs));
const sizes = ref(new Map<string, GraphicsSize>());
const stageWidth = ref(0);
const gesture = ref<GraphicsGesture>();
/** Render bounded templates against representative data without loading external files. */
const sampleLiquid = new Liquid({
	strictFilters: true, lenientIf: true, ownPropertyOnly: true, parseLimit: 4096, renderLimit: 100, memoryLimit: 64 * 1024, outputEscape: escapeGraphicsTextValue,
});
for (const tag of ['include', 'render', 'layout']) {
	sampleLiquid.registerTag(tag, {
		parse() {
			throw new Error('File-loading tags are disabled');
		},
		render() {
			return '';
		},
	});
}
/** Use the same deterministic zone as the sample video renderer. */
const clockFormatter = graphicsTimeFormatter('UTC', true);
/** A common editing coordinate system for the sample frame. */
const frameSize = graphicsLayoutSize;
/** Keep handle centers clear of the clipping edge in CSS pixels. */
const handleInset = 8;
/** Keep neighboring hit targets apart in CSS pixels. */
const handleSpacing = 16;
/** The same posters and transparent loops used by the on-air renderer. */
const weatherArt = import.meta.glob<string>('../../../../server/assets/weather/*.{png,webp}', { eager: true, import: 'default', query: '?url' });
/** Handles are positioned on the untransformed layer and projected through its matrix. */
const handles = [
	{ id: 'nw', x: -1, y: -1 }, { id: 'n', x: 0, y: -1 }, { id: 'ne', x: 1, y: -1 },
	{ id: 'e', x: 1, y: 0 }, { id: 'se', x: 1, y: 1 }, { id: 's', x: 0, y: 1 },
	{ id: 'sw', x: -1, y: 1 }, { id: 'w', x: -1, y: 0 }, { id: 'rotate', x: 0, y: -1 },
] as const;

/** The handle being dragged or nudged, including gestures on the layer itself. */
type GraphicsHandle = typeof handles[number]['id'] | 'move';

/** Snapshot the layer and its coordinate references before applying interactive changes. */
interface GraphicsGesture {
	layer: GraphicsLayer;
	geometry: GraphicsGeometry;
	source: GraphicsSize | undefined;
	target: GraphicsRect | undefined;
	x: number;
	y: number;
	handle: GraphicsHandle;
	pointerId?: number;
	changes: Record<string, unknown>;
}

const displayed = computed(() => props.layers.map(layer => gesture.value?.layer.id === layer.id ? { ...layer, ...gesture.value.changes } as GraphicsLayer : layer));
const renderLayers = computed(() => graphicsRenderLayers(displayed.value));
// Hidden text and media targets still need an element to measure their intrinsic size.
const canvasLayers = computed(() => renderLayers.value.filter(layer => !layer.hidden || layer.kind === 'text' || layer.kind === 'media'));
const geometry = computed(() => resolveGraphicsGeometry(
	renderLayers.value,
	new Map(renderLayers.value.flatMap(layer => {
		const size = intrinsicSize(layer);
		return size ? [[layer.id, size] as const] : [];
	})),
	frameSize,
));
const selectedLayer = computed(() => displayed.value.find(layer => layer.id === props.selected && !layer.hidden));
const selectedGeometry = computed(() => selectedLayer.value ? geometry.value.get(selectedLayer.value.id) : undefined);
const visibleHandles = computed(() => {
	const value = selectedGeometry.value;
	if (!value || !stageWidth.value) {
		return [];
	}
	const kind = selectedLayer.value?.kind;
	const pixel = frameSize.width / stageWidth.value;
	const inset = handleInset * pixel;
	const spacing = handleSpacing * pixel;
	const hasSides = kind === 'shape' || kind === 'weather' || kind === 'custom';
	const canRotate = kind === 'shape' || kind === 'text' || kind === 'media';
	const guide = handleGuide(value, inset, spacing * (hasSides ? 2 : 1));
	return handles.filter(handle => handle.id === 'rotate' ? canRotate : hasSides || handle.id.length === 2).flatMap(handle => {
		const { left, top } = handlePosition(handle, value);
		const outside = handle.id !== 'rotate' && (left < -inset || top < -inset || left > frameSize.width + inset || top > frameSize.height + inset);
		// Keep an active handle mounted so it retains pointer capture during the drag.
		if (outside && gesture.value?.handle !== handle.id) {
			return [];
		}

		let position = handlePosition(handle, guide, handle.id === 'rotate' ? Math.max(48, spacing) : 0);
		if (handle.id === 'rotate') {
			const topHandle = handlePosition(handle, guide);
			const dx = clampHandle(position.left, frameSize.width, inset) - clampHandle(topHandle.left, frameSize.width, inset);
			const dy = clampHandle(position.top, frameSize.height, inset) - clampHandle(topHandle.top, frameSize.height, inset);
			if (Math.hypot(dx, dy) < spacing - 2 * pixel) {
				position = handlePosition(handle, guide, -spacing);
			}
		}
		return [{ id: handle.id, style: {
			left: unit(clampHandle(position.left, frameSize.width, inset)),
			top: unit(clampHandle(position.top, frameSize.height, inset)),
			cursor: handle.id === 'rotate' ? 'crosshair' : graphicsResizeCursor(handle, value.matrix),
			visibility: outside ? 'hidden' as const : undefined,
		} }];
	});
});
let observer: ResizeObserver | undefined;
const fontFaces = new Map<string, FontFace>();
const fontIds = computed(() => new Set(renderLayers.value.flatMap(layer => layer.kind === 'text'
	? [layer.style, ...Object.values(layer.styles ?? {})].flatMap(style => style.fontId ? [style.fontId] : [])
	: [])));

/** Use authored dimensions for shapes and measured dimensions for intrinsic content. */
function intrinsicSize(layer: GraphicsLayer): GraphicsSize | undefined {
	return layer.kind === 'shape' ? layer.shape : layer.kind === 'clock' ? graphicsClockSize : sizes.value.get(layer.id);
}

/** Load only referenced faces and remeasure geometry when the browser can use them. */
function syncFonts(): void {
	const fonts = new Set(props.assets.filter(asset => asset.kind === 'font' && fontIds.value.has(asset.id)).map(asset => asset.id));
	let removedFace = false;
	for (const [id, face] of fontFaces) {
		if (!fonts.has(id)) {
			removedFace = document.fonts.delete(face) || removedFace;
			fontFaces.delete(id);
		}
	}
	if (removedFace) {
		measure();
	}

	for (const id of fonts) {
		if (fontFaces.has(id)) {
			continue;
		}
		const face = new FontFace(graphicsFontAlias(id), `url("/api/v1/graphics/assets/${id}")`);
		fontFaces.set(id, face);
		void face.load().then(() => {
			if (fontFaces.get(id) === face) {
				document.fonts.add(face);
				measure();
			}
		}).catch(() => undefined);
	}
}

/** Store intrinsic media or text size without reacting to its own CSS transform. */
function measure(): void {
	const width = stage.value?.clientWidth;
	if (!width) {
		return;
	}
	stageWidth.value = width;

	const measured = new Map<string, GraphicsSize>();
	for (const node of stage.value!.querySelectorAll<HTMLElement>('[data-graphics-source]')) {
		const id = node.dataset.graphicsSource!;
		const size = node instanceof HTMLImageElement ? { width: node.naturalWidth, height: node.naturalHeight }
			: node instanceof HTMLVideoElement ? { width: node.videoWidth, height: node.videoHeight }
				: { width: node.offsetWidth * 1920 / width, height: node.offsetHeight * 1920 / width };
		if (size.width && size.height) {
			measured.set(id, size);
		}
	}
	if (measured.size !== sizes.value.size || [...measured].some(([id, size]) => size.width !== sizes.value.get(id)?.width || size.height !== sizes.value.get(id)?.height)) {
		sizes.value = measured;
	}
}

/** Convert design coordinates to responsive canvas units. */
function unit(value: number): string {
	return `${value / 19.2}cqw`;
}

/** Apply the shared bounds and centered transform while keeping timing independent. */
function layout(layer: GraphicsLayer) {
	const timing = layer.timing;
	let alpha = layer.opacity / 100;
	if (timing.mode === 'once' && timing.anchor) {
		const bounds = props.timingBounds === undefined ? graphicsSampleTiming(props.elapsedMs) : props.timingBounds ?? {};
		alpha *= graphicsAnchoredOpacity(timing, bounds, props.elapsedMs);
	}
	else if (timing.mode === 'once' || (timing.mode === 'periodic' && timing.clock === 'content')) {
		const elapsed = props.elapsedMs - timing.phase;
		const phase = timing.mode === 'periodic' && elapsed >= 0 ? elapsed % timing.frequency : elapsed;
		const cycleStart = props.elapsedMs - phase;
		const cutoff = timing.mode === 'periodic' ? timing.cutoff ?? Infinity : Infinity;
		alpha *= cycleStart >= cutoff ? 0 : graphicsAppearanceOpacity(timing, phase);
	}
	const resolved = geometry.value.get(layer.id);
	if (!resolved) {
		return { opacity: 0, pointerEvents: 'none' } as const;
	}
	const { bounds, size, matrix } = resolved;
	return {
		left: unit(bounds.x + (bounds.width - size.width) / 2),
		top: unit(bounds.y + (bounds.height - size.height) / 2),
		width: unit(size.width),
		height: unit(size.height),
		transform: `matrix(${matrix.join(',')},0,0)`,
		'--graphics-layer-opacity': alpha,
		pointerEvents: alpha === 0 && layer.id !== props.selected ? 'none' as const : undefined,
	};
}

/** Draw sample weather in the selected box while its bounds change. */
function weatherMarkup(layer: Extract<GraphicsLayer, { kind: 'weather' }>): string {
	const size = geometry.value.get(layer.id)?.size;
	if (!size) {
		return '';
	}
	const sample = sampleWeatherView(layer.weather, graphicsSampleStart + props.elapsedMs, false, channelsStore.timeZone);
	return weatherGraphicSvg(layer.weather, sample, size.width, size.height, name => {
		const asset = '../../../../server/assets/weather/' + name;
		return (props.animateWeather ? weatherArt[asset + '.webp'] : undefined) ?? weatherArt[asset + '-poster.png'] ?? weatherArt[asset + '.png'];
	});
}

/** Place text at its measured font size before scaling it proportionally. */
function textScale(layer: GraphicsLayer) {
	const width = sizes.value.get(layer.id)?.width;
	const target = geometry.value.get(layer.id)?.size.width;
	return width && target ? { transform: `scale(${target / width})` } : {};
}

/** Keep a handle or an expanded handle guide inside the canvas. */
function clampHandle(position: number, extent: number, inset: number): number {
	return Math.min(Math.max(position, inset), extent - inset);
}

/** Spread controls on small layers while keeping their arrangement and resize axes. */
function handleGuide(value: GraphicsGeometry, inset: number, minimumSize: number): GraphicsGeometry {
	const { size, bounds, matrix: [a, b, c, d] } = value;
	const width = Math.max(size.width, minimumSize);
	const height = Math.max(size.height, minimumSize);
	if (width === size.width && height === size.height) {
		return value;
	}

	const guideWidth = Math.abs(a) * width + Math.abs(c) * height;
	const guideHeight = Math.abs(b) * width + Math.abs(d) * height;
	const halfWidth = guideWidth / 2;
	const halfHeight = guideHeight / 2;
	const centerX = bounds.x + bounds.width / 2;
	const centerY = bounds.y + bounds.height / 2;
	return { size: { width, height }, matrix: value.matrix, bounds: {
		x: (guideWidth > bounds.width && guideWidth + inset * 2 <= frameSize.width ? clampHandle(centerX, frameSize.width, inset + halfWidth) : centerX) - halfWidth,
		y: (guideHeight > bounds.height && guideHeight + inset * 2 <= frameSize.height ? clampHandle(centerY, frameSize.height, inset + halfHeight) : centerY) - halfHeight,
		width: guideWidth,
		height: guideHeight,
	} };
}

/** Project an editing handle through the same affine transform as the layer. */
function handlePosition(handle: typeof handles[number], value: GraphicsGeometry, offset = 0) {
	const { size, bounds, matrix: [a, b, c, d] } = value;
	const x = handle.x * size.width / 2;
	const y = handle.y * size.height / 2 - offset;
	const left = bounds.x + bounds.width / 2 + a * x + c * y;
	const top = bounds.y + bounds.height / 2 + b * x + d * y;
	return { left, top };
}

/** Convert a pointer to the sample frame's coordinate system. */
function point(event: PointerEvent): [number, number] {
	const rect = stage.value!.getBoundingClientRect();
	return [(event.clientX - rect.left) * frameSize.width / rect.width, (event.clientY - rect.top) * frameSize.height / rect.height];
}

/** Freeze the geometry used to measure all changes from the start of the gesture. */
function begin(layer: GraphicsLayer, resolved: GraphicsGeometry, handle: GraphicsHandle, x: number, y: number): GraphicsGesture {
	return { layer, geometry: resolved, x, y, handle, source: intrinsicSize(layer),
		target: layer.attachment ? geometry.value.get(layer.attachment.layerId)?.bounds : undefined, changes: {} };
}

/** Capture one editing gesture without changing the saved draft. */
function start(event: PointerEvent, layer: GraphicsLayer, handle: GraphicsHandle = 'move'): void {
	if (props.thumbnail || layer.hidden || gesture.value || event.button !== 0) {
		return;
	}
	emit('select', layer.id);
	const resolved = geometry.value.get(layer.id);
	if (props.disabled || !resolved) {
		return;
	}
	(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	const [x, y] = point(event);
	gesture.value = { ...begin(layer, resolved, handle, x, y), pointerId: event.pointerId };
}

/** Update only the transient geometry while the pointer moves. */
function updateGesture(x: number, y: number): void {
	const active = gesture.value;
	if (!active) {
		return;
	}
	const { layer, handle, geometry: resolved, source, target } = active;
	const { bounds } = resolved;
	const dx = x - active.x;
	const dy = y - active.y;
	if (handle === 'move') {
		active.changes = moveGraphicsLayer(layer, source, target, bounds, dx, dy);
	}
	else if (handle === 'rotate') {
		const cx = bounds.x + bounds.width / 2;
		const cy = bounds.y + bounds.height / 2;
		const delta = (Math.atan2(y - cy, x - cx) - Math.atan2(active.y - cy, active.x - cx)) * 180 / Math.PI;
		active.changes = { rotation: limitGraphicsTransform((((layer.rotation ?? 0) + delta + 540) % 360) - 180, -180, 180) };
	}
	else {
		const axis = handles.find(candidate => candidate.id === handle)!;
		active.changes = resizeGraphicsLayer(layer, source, target, resolved, axis, dx, dy);
	}
}

/** Move the active handle with a captured pointer. */
function move(event: PointerEvent): void {
	if (gesture.value?.pointerId === event.pointerId) {
		updateGesture(...point(event));
	}
}

/** Nudge a resize handle or angle with the arrow keys. */
function nudge(event: KeyboardEvent, layer: GraphicsLayer, handle: GraphicsHandle): void {
	const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
	const direction = arrows[event.key];
	const resolved = geometry.value.get(layer.id);
	if (!direction || !resolved || gesture.value) {
		return;
	}
	event.preventDefault();
	const step = event.shiftKey ? 10 : 1;
	if (handle === 'rotate') {
		emit('patch', layer.id, { rotation: limitGraphicsTransform((layer.rotation ?? 0) + (direction[0] || -direction[1]) * step, -180, 180) });
		return;
	}
	gesture.value = begin(layer, resolved, handle, 0, 0);
	updateGesture(direction[0] * step * 2, direction[1] * step * 2);
	finish();
}

/** Commit one YAML edit after a completed gesture. */
function finish(event?: PointerEvent): void {
	const active = gesture.value;
	if (!active || (event && active.pointerId !== event.pointerId)) {
		return;
	}
	gesture.value = undefined;
	if (Object.keys(active.changes).length) {
		emit('patch', active.layer.id, active.changes);
	}
}

/** Discard changes if the active pointer is cancelled or loses capture. */
function cancelPointer(event: PointerEvent): void {
	if (gesture.value?.pointerId === event.pointerId) {
		gesture.value = undefined;
	}
}

/** Cancel the gesture before Escape can close the editor. */
function cancel(event: KeyboardEvent): void {
	if (event.key === 'Escape' && gesture.value) {
		gesture.value = undefined;
		event.preventDefault();
		event.stopImmediatePropagation();
	}
}

onMounted(() => {
	observer = new ResizeObserver(measure);
	if (stage.value) {
		observer.observe(stage.value);
	}
	window.addEventListener('keydown', cancel, true);
	syncFonts();
});
watch(() => [props.layers, props.context, props.frame], measure, { flush: 'post' });
watch([fontIds, () => props.assets], syncFonts, { flush: 'post' });
onBeforeUnmount(() => {
	observer?.disconnect();
	window.removeEventListener('keydown', cancel, true);
	for (const face of fontFaces.values()) {
		document.fonts.delete(face);
	}
	fontFaces.clear();
});

/** Substitute committed or sample fields and styles in the immediate placement preview. */
function sampleRuns(layer: Extract<GraphicsLayer, { kind: 'text' }>) {
	try {
		const context = props.context ?? sampleGraphicsContext;
		const scope = new Context(context, sampleLiquid.options, {}, { liquid: sampleLiquid });
		useProgramMetadataLookup(scope, context);
		const text = sampleLiquid.renderSync(sampleLiquid.parse(layer.text), scope);
		return graphicsTextRuns(text, layer.style, layer.styles).map(run => ({ ...run, text: unescapeGraphicsTextValue(run.text) }));
	}
	catch {
		return graphicsTextRuns(layer.text, layer.style, layer.styles);
	}
}

/** Show a still image for animated overlays when the canvas is a gallery fallback. */
function mediaImageUrl(assetId: string): string {
	const format = props.assets.find(asset => asset.id === assetId)?.format;
	const poster = props.thumbnail && (format === 'gif' || format === 'apng');
	return `/api/v1/graphics/assets/${assetId}${poster ? '/poster' : ''}`;
}

/** Match the authoring frame scale when showing immediate text edits. */
function textStyle(style: GraphicsTextStyle) {
	return {
		color: style.color, fontSize: `${style.size / 19.2}cqw`, fontWeight: style.bold ? 700 : 400,
		fontStyle: style.italic ? 'italic' : 'normal',
		...(style.fontId ? { fontFamily: `"${graphicsFontAlias(style.fontId)}", var(--font-sans, sans-serif)` } : {}),
	} as const;
}
</script>

<template>
	<div ref="stage" class="graphics-canvas" :class="{ 'graphics-canvas-thumbnail': thumbnail }" :aria-hidden="thumbnail || undefined" :aria-label="thumbnail ? undefined : 'Graphics preview'" @pointermove="move" @pointerup="finish" @pointercancel="cancelPointer" @lostpointercapture="cancelPointer">
		<img v-if="!frame" class="graphics-monitor-still" :src="sampleStill" alt="" draggable="false" :loading="thumbnail ? 'lazy' : undefined" />
		<div v-if="!frame && !thumbnail" class="graphics-safe-area" aria-hidden="true"></div>
		<img v-if="frame" class="graphics-rendered-frame" :src="frame" alt="Frame rendered by Next" />
		<component
			:is="thumbnail || layer.hidden ? 'div' : 'button'" v-for="layer in canvasLayers" v-show="!frame" :key="layer.id" :type="thumbnail || layer.hidden ? undefined : 'button'"
			class="graphics-canvas-layer" :class="{ selected: layer.id === selected && !layer.hidden, moving: gesture?.handle === 'move' && gesture.layer.id === layer.id, 'scaled-media': layer.kind === 'media', 'is-hidden': layer.hidden }" :style="layout(layer)"
			:aria-hidden="layer.hidden || undefined" :aria-label="thumbnail || layer.hidden ? undefined : `Select layer ${displayed.length - displayed.indexOf(layer)}${layer.name ? `: ${layer.name}` : ''}`" @click="!thumbnail && !layer.hidden && emit('select', layer.id)"
			@pointerdown="start($event, layer)"
		>
			<template v-if="layer.kind === 'media'">
				<video v-if="assets.find(asset => asset.id === layer.assetId)?.kind === 'video'" :data-graphics-source="layer.id" :src="`/api/v1/graphics/assets/${layer.assetId}`" muted :autoplay="!thumbnail && !layer.hidden" :loop="!thumbnail && !layer.hidden" :preload="thumbnail || layer.hidden ? 'metadata' : undefined" playsinline @loadedmetadata="measure" />
				<img v-else :data-graphics-source="layer.id" :src="mediaImageUrl(layer.assetId)" alt="" draggable="false" :loading="thumbnail ? 'lazy' : undefined" @load="measure" />
			</template>
			<img v-else-if="layer.kind === 'shape'" :src="`data:image/svg+xml,${encodeURIComponent(graphicsShapeSvg(layer.shape, layer.height === undefined ? undefined : geometry.get(layer.id)?.size))}`" alt="" draggable="false" style="width: 100%" />
			<img v-else-if="layer.kind === 'clock'" :src="`data:image/svg+xml,${encodeURIComponent(graphicsClockSvg(layer.badge, sampleClock))}`" :alt="sampleClock" draggable="false" style="width: 100%" />
			<!-- eslint-disable-next-line vue/no-v-html -- Shared markup escapes all weather text and uses only bundled image URLs. -->
			<span v-else-if="layer.kind === 'weather'" class="graphics-weather-preview" aria-hidden="true" v-html="weatherMarkup(layer)" />
			<template v-else-if="layer.kind === 'custom'">
				<img
					v-if="customPreviews?.has(layer.id)" :key="customPreviews.get(layer.id)" :src="customPreviews.get(layer.id)"
					class="graphics-custom-preview" alt="" draggable="false" :loading="thumbnail ? 'lazy' : undefined"
					@error="emit('customPreviewError', ($event.currentTarget as HTMLImageElement).getAttribute('src')!)"
				/>
				<span v-else-if="!thumbnail" class="graphics-custom-placeholder" aria-hidden="true">Custom Layer</span>
			</template>
			<span v-else :data-graphics-source="layer.id" class="graphics-layer-text" :style="{ ...textScale(layer), fontSize: unit(layer.style.size), lineHeight: 1.15 }"><span v-for="(run, part) in sampleRuns(layer)" :key="part" :style="textStyle(run.style)">{{ run.text }}</span></span>
		</component>
		<template v-if="!frame && !thumbnail && !disabled && selectedLayer && selectedGeometry">
			<button
				v-for="handle in visibleHandles" :key="handle.id" type="button" class="graphics-transform-handle"
				:class="{ rotation: handle.id === 'rotate' }" :style="handle.style"
				:aria-label="handle.id === 'rotate' ? 'Rotate layer' : `Resize layer ${handle.id}`"
				@pointerdown.stop="start($event, selectedLayer, handle.id)" @keydown="nudge($event, selectedLayer, handle.id)" />
			<output v-if="gesture?.handle === 'rotate'" class="graphics-transform-angle">{{ selectedLayer.rotation ?? 0 }}°</output>
		</template>
		<slot />
	</div>
</template>
