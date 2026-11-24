<script setup lang="ts">
import { Plus, Trash2 } from '@lucide/vue';
import { computed, nextTick, ref, useId } from 'vue';
import { graphicsGradientStops, MAX_GRAPHICS_GRADIENT_STOPS, type GraphicsGradientStop, type GraphicsShapeGradient } from '@moirai/shared';
import TwoStepActionButton from '../TwoStepActionButton.vue';

/** Pointer origin and legal range for one stop drag. */
interface StopDrag {
	pointerId: number;
	index: number;
	x: number;
	width: number;
	origin: number;
	position: number;
}

const props = defineProps<{ gradient: GraphicsShapeGradient; disabled: boolean }>();
const emit = defineEmits<{ update: [gradient: GraphicsShapeGradient] }>();

const rampId = useId();
const rail = ref<HTMLElement>();
const markers = ref<HTMLElement>();
const selected = ref(0);
const drag = ref<StopDrag>();
const stops = computed(() => graphicsGradientStops(props.gradient));
const previewStops = computed(() => {
	const active = drag.value;
	return active ? stops.value.with(active.index, { ...stops.value[active.index]!, position: active.position }) : stops.value;
});
const selectedIndex = computed(() => Math.min(selected.value, stops.value.length - 1));
const selectedStop = computed(() => previewStops.value[selectedIndex.value]!);
const canAdd = computed(() => !props.disabled && stops.value.length - 2 < MAX_GRAPHICS_GRADIENT_STOPS);
const canRemove = computed(() => !props.disabled && isIntermediate(selectedIndex.value));
const positionBounds = computed(() => stopBounds(selectedIndex.value));

/** Endpoints stay at 0% and 100% while interior stops can move. */
function isIntermediate(index: number): boolean {
	return index > 0 && index < stops.value.length - 1;
}

/** Leave a distinct position for each stop as it moves between its neighbors. */
function stopBounds(index: number): [number, number] {
	if (isIntermediate(index)) {
		return [stops.value[index - 1]!.position + 1, stops.value[index + 1]!.position - 1];
	}
	const position = stops.value[index]!.position;
	return [position, position];
}

/** Name endpoints for the shape's direction, with a generic label for other stops. */
function stopLabel(index: number): string {
	if (index === 0) {
		return props.gradient.mode === 'radial' ? 'Center' : 'Start';
	}
	if (index === stops.value.length - 1) {
		return props.gradient.mode === 'radial' ? 'Edge' : 'End';
	}
	return 'Stop';
}

/** Move focus to the selected marker, including after insertion or removal. */
function focusStop(index: number): void {
	selected.value = index;
	void nextTick(() => markers.value?.querySelectorAll('button')[index]?.focus({ preventScroll: true }));
}

/** Store positions for intermediate stops and keep the endpoints in their existing fields. */
function commit(next: GraphicsGradientStop[]): void {
	const { color: startColor, opacity: startOpacity } = next[0]!;
	const { color: endColor, opacity: endOpacity } = next[next.length - 1]!;
	emit('update', {
		...props.gradient,
		start: { color: startColor, opacity: startOpacity },
		end: { color: endColor, opacity: endOpacity },
		stops: next.length > 2 ? next.slice(1, -1) : undefined,
	});
}

/** Place the Add stop button's new stop in the widest available interval. */
function middleOfWidestGap(): number {
	let widest = 0;
	let midpoint = 50;
	for (let index = 1; index < stops.value.length; index++) {
		const left = stops.value[index - 1]!.position;
		const right = stops.value[index]!.position;
		if (right - left > widest) {
			widest = right - left;
			midpoint = Math.round((right + left) / 2);
		}
	}
	return midpoint;
}

/** Sample the adjacent SVG stop colors and alpha so inserting a stop preserves the fade. */
function sampleStop(left: GraphicsGradientStop, right: GraphicsGradientStop, position: number): GraphicsGradientStop {
	const fraction = (position - left.position) / (right.position - left.position);
	const channels = [1, 3, 5].map(offset => {
		const start = Number.parseInt(left.color.slice(offset, offset + 2), 16);
		const end = Number.parseInt(right.color.slice(offset, offset + 2), 16);
		return Math.round(start + (end - start) * fraction).toString(16).padStart(2, '0');
	});
	const opacity = Math.round((left.opacity + (right.opacity - left.opacity) * fraction) * 100) / 100;
	return { position, color: `#${channels.join('')}`, opacity };
}

/** Insert a stop at the clicked position or in the widest gap. */
function addStop(position = middleOfWidestGap()): void {
	if (!canAdd.value) {
		return;
	}
	const index = stops.value.findIndex(stop => stop.position >= position);
	if (stops.value[index]!.position !== position) {
		const stop = sampleStop(stops.value[index - 1]!, stops.value[index]!, position);
		commit(stops.value.toSpliced(index, 0, stop));
	}
	focusStop(index);
}

/** Turn a click on the ramp into a stop position. */
function addAtPointer(event: MouseEvent): void {
	const { left, width } = rail.value!.getBoundingClientRect();
	if (width > 0) {
		addStop(Math.max(0, Math.min(100, Math.round((event.clientX - left) * 100 / width))));
	}
}

/** Remove a confirmed intermediate stop and return focus to its left neighbor. */
function removeStop(): void {
	const index = selectedIndex.value;
	if (canRemove.value) {
		commit(stops.value.toSpliced(index, 1));
		focusStop(index - 1);
	}
}

/** Update a selected stop's paint while preserving the other stop values. */
function updatePaint(change: { color: string } | { opacity: number }): void {
	const index = selectedIndex.value;
	commit(stops.value.with(index, { ...stops.value[index]!, ...change }));
}

/** Clamp typed and keyboard positions to the range between adjacent stops. */
function boundedPosition(index: number, position: number): number {
	const [min, max] = stopBounds(index);
	return Math.max(min, Math.min(max, Math.round(position)));
}

/** Apply a stop position once after a drag or keyboard edit. */
function moveStop(index: number, position: number): void {
	const stop = stops.value[index]!;
	if (position !== stop.position) {
		commit(stops.value.with(index, { ...stop, position }));
	}
}

/** Clamp a typed position and restore the current value when the field is empty. */
function changePosition(event: Event): void {
	const input = event.target as HTMLInputElement;
	const index = selectedIndex.value;
	const position = Number.isFinite(input.valueAsNumber) ? boundedPosition(index, input.valueAsNumber) : selectedStop.value.position;
	input.value = String(position);
	moveStop(index, position);
}

/** Keep typed stop opacity in the validated percentage range. */
function changeOpacity(event: Event): void {
	const input = event.target as HTMLInputElement;
	const opacity = Number.isFinite(input.valueAsNumber) ? Math.max(0, Math.min(100, input.valueAsNumber)) : selectedStop.value.opacity;
	input.value = String(opacity);
	updatePaint({ opacity });
}

/** Capture a movable marker and measure its track once for the entire drag. */
function startDrag(event: PointerEvent, index: number): void {
	if (props.disabled || event.button !== 0 || !event.isPrimary || !isIntermediate(index) || drag.value) {
		return;
	}
	const width = rail.value!.getBoundingClientRect().width;
	if (!width) {
		return;
	}
	const marker = event.currentTarget as HTMLButtonElement;
	marker.focus({ preventScroll: true });
	marker.setPointerCapture(event.pointerId);
	const position = stops.value[index]!.position;
	drag.value = { pointerId: event.pointerId, index, x: event.clientX, width, origin: position, position };
}

/** Move only the strip preview until the pointer is released. */
function previewDrag(event: PointerEvent): void {
	const active = drag.value;
	if (active?.pointerId === event.pointerId) {
		active.position = boundedPosition(active.index, active.origin + (event.clientX - active.x) * 100 / active.width);
	}
}

/** Commit the final position and discard the transient drag. */
function finishDrag(event: PointerEvent): void {
	const active = drag.value;
	if (active?.pointerId === event.pointerId) {
		previewDrag(event);
		drag.value = undefined;
		moveStop(active.index, active.position);
	}
}

/** Restore the authored position if the browser cancels a pointer gesture. */
function cancelDrag(event: PointerEvent): void {
	if (drag.value?.pointerId === event.pointerId) {
		drag.value = undefined;
	}
}

/** Nudge a focused marker with the arrow keys and cancel drags with Escape. */
function handleMarkerKey(event: KeyboardEvent, index: number): void {
	if (event.key === 'Escape' && drag.value) {
		event.stopPropagation();
		drag.value = undefined;
		return;
	}
	if (!isIntermediate(index) || drag.value || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) {
		return;
	}
	event.preventDefault();
	const step = (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 10 : 1);
	moveStop(index, boundedPosition(index, stops.value[index]!.position + step));
}
</script>

<template>
	<div class="graphics-gradient-editor">
		<div class="graphics-gradient-track" role="group" aria-label="Gradient stops">
			<div ref="rail" class="graphics-gradient-rail" :class="{ 'can-add-stop': canAdd }" aria-hidden="true" @click="addAtPointer">
				<svg width="100%" height="100%" focusable="false">
					<defs>
						<linearGradient :id="rampId">
							<stop v-for="(stop, index) in previewStops" :key="index" :offset="`${stop.position}%`" :stop-color="stop.color" :stop-opacity="stop.opacity / 100" />
						</linearGradient>
					</defs>
					<rect width="100%" height="100%" :fill="`url(#${rampId})`" />
				</svg>
			</div>
			<div ref="markers" class="graphics-gradient-markers" @pointermove="previewDrag" @pointerup="finishDrag" @pointercancel="cancelDrag" @lostpointercapture="cancelDrag">
				<button v-for="(stop, index) in previewStops" :key="index" class="graphics-gradient-marker" type="button"
					:class="{ 'is-movable': isIntermediate(index), 'is-dragging': drag?.index === index }"
					:style="{ left: `${stop.position}%`, '--stop-color': stop.color }" :disabled="disabled"
					:aria-label="`${isIntermediate(index) ? 'Stop' : `${stopLabel(index)} stop`} at ${stop.position}%`"
					:aria-pressed="selectedIndex === index" @focus="selected = index" @click="selected = index"
					@pointerdown="startDrag($event, index)" @keydown="handleMarkerKey($event, index)">
					<span aria-hidden="true"></span>
				</button>
			</div>
		</div>
		<div class="graphics-property-row">
			<label><span>{{ stopLabel(selectedIndex) }} color</span><input type="color" :value="selectedStop.color" @change="updatePaint({ color: ($event.target as HTMLInputElement).value })" /></label>
			<label><span>{{ stopLabel(selectedIndex) }} opacity (%)</span><input type="number" min="0" max="100" step="any" :value="selectedStop.opacity" @change="changeOpacity" /></label>
			<label><span>Position (%)</span><input type="number" :min="positionBounds[0]" :max="positionBounds[1]" :disabled="!canRemove" :value="selectedStop.position" @change="changePosition" /></label>
		</div>
		<div class="graphics-gradient-actions">
			<button type="button" class="button secondary" :disabled="!canAdd" @click="addStop()"><Plus :size="15" aria-hidden="true" /> Add stop</button>
			<TwoStepActionButton :key="selectedIndex" class="button secondary" label="Remove stop" confirm-label="Confirm remove stop" confirm-text="Remove stop" :disabled="!canRemove" @confirm="removeStop">
				<Trash2 :size="15" aria-hidden="true" /> Remove stop
			</TwoStepActionButton>
		</div>
	</div>
</template>
