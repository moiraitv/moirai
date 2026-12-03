<script setup lang="ts">
import { Upload } from '@lucide/vue';
import { computed, nextTick, ref, useId } from 'vue';
import { graphicsAnchors, graphicsMarkerAnchors, graphicsShapes, isGraphicsMarkerAnchor, MAX_GRAPHICS_LAYER_NAME_LENGTH, MAX_GRAPHICS_MARGIN_PERCENT, MAX_GRAPHICS_TEXT_LENGTH, MIN_GRAPHICS_FADE_MS, type GraphicsAsset, type GraphicsLayer, type GraphicsMarkerAnchor, type GraphicsMedia, type GraphicsShapeGradient, type GuideTemplatePreviewValue } from '@moirai/shared';
import type { CustomGraphicsSummary, WeatherSourceSummary } from '@moirai/shared';
import GraphicsGradientEditor from './GraphicsGradientEditor.vue';
import GraphicsWeatherInspector from './GraphicsWeatherInspector.vue';
import GraphicsPicker from './GraphicsPicker.vue';
import GraphicsMediaThumbnail from './GraphicsMediaThumbnail.vue';
import GuideTemplateValuesPopover from '../GuideTemplateValuesPopover.vue';
import TwoStepActionButton from '../TwoStepActionButton.vue';

const props = defineProps<{ layer: GraphicsLayer; layers: GraphicsLayer[]; assets: GraphicsAsset[]; disabled: boolean; weatherSources?: WeatherSourceSummary[] | undefined; weatherSourcesError?: string; customLayers?: CustomGraphicsSummary[] | undefined }>();
const emit = defineEmits<{
	'retry-weather-sources': []; patch: [changes: Record<string, unknown>]; uploadMedia: [event: Event, layerId: string] }>();
const shapeGradient = computed(() => props.layer.kind === 'shape' ? props.layer.shape.gradient : undefined);
const canvasPosition = computed(() => ['clock', 'weather', 'custom'].includes(props.layer.kind));
const timingAnchor = computed(() => props.layer.timing.mode === 'once' ? props.layer.timing.anchor : undefined);
const isSlotTiming = computed(() => timingAnchor.value === 'slot-start' || timingAnchor.value === 'slot-end');
const isEndTiming = computed(() => timingAnchor.value?.endsWith('-end') ?? false);
const timingReference = computed(() => isGraphicsMarkerAnchor(timingAnchor.value) ? timingAnchor.value : isEndTiming.value ? 'end' : 'start');
/** Labels for the marker references supported by the shared timing schema. */
const markerLabels: Record<GraphicsMarkerAnchor, string> = {
	'intro-start': 'Intro Start', 'intro-end': 'Intro End', 'credits-start': 'Credits Start', 'credits-end': 'Credits End',
};
const fillMode = computed(() => {
	if (!shapeGradient.value) {
		return 'solid';
	}
	return shapeGradient.value.mode === 'radial' ? 'radial' : 'gradient';
});
const mediaAssets = computed(() => props.assets.filter(asset => asset.kind !== 'font'));
const styleName = ref('');
const anchorGroup = useId();
const mediaInput = ref<HTMLInputElement>();
const textInput = ref<HTMLTextAreaElement>();
const fieldPicker = ref<InstanceType<typeof GuideTemplateValuesPopover>>();
/** Guide labels and airing times are separate from raw catalog fields. */
const airingFields = {
	title: 'Guide title', subtitle: 'Guide subtitle', start: 'Programme start (ISO)', finish: 'Programme finish (ISO)',
	startTime: '14:30 (broadcast time)',
};

/** Describe the raw catalog fields available for the clip or an airing. */
const rawFields = {
	title: 'Raw item title', subtitle: 'Raw subtitle (usually blank)', kind: 'episode', seriesTitle: 'The Alpine Expedition',
	seasonNumber: '1', episodeNumber: '3', episodeEndNumber: '4', year: '2026', releaseDate: '2026-01-01',
	description: 'Catalog synopsis', durationSeconds: '1800',
	originalTitle: 'Original title', edition: 'Movie edition', certification: 'Content certification',
	rating: 'Catalog rating', userRating: 'User rating', genres: 'Genre names', primaryGenre: 'Primary genre name',
	tags: 'Catalog tags', cast: 'Cast names', 'cast[0].name': 'First credited cast member', 'cast[0].role': 'First cast member’s role',
	directors: 'Director names', writers: 'Writer names', studios: 'Production studios', countries: 'Production countries',
	artist: 'First credited song artist', artists: 'All credited song artists', album: 'Song album',
	trackNumber: 'Song track number', discNumber: 'Song disc number',
} satisfies Record<keyof GraphicsMedia | 'cast[0].name' | 'cast[0].role', string>;

/** String lists insert a comma-separated caption. */
const listFields = new Set(['genres', 'tags', 'directors', 'writers', 'studios', 'countries', 'artists']);

/** Show the same fields for Guide listings and individual airings. */
const scheduleFields = ['now', 'next', 'upcoming[0]', 'airings.now', 'airings.next', 'airings.upcoming[0]'];

/** Liquid fields shown in the insertion picker. */
const fields: Array<GuideTemplatePreviewValue & { expression?: string }> = [
	...['program', ...scheduleFields.map(scope => `${scope}.program`)].map(scope => ({
		name: `${scope}.metadata.showcase_actor`, value: 'Example Program field. Replace showcase_actor with your field key.',
	})),
	{ name: 'channel.name', value: 'Moirai TV' }, { name: 'channel.number', value: '12' },
	...scheduleFields.flatMap(scope => Object.entries(airingFields).map(([field, value]) => ({ name: `${scope}.${field}`, value }))),
	...['media', ...scheduleFields.map(scope => `${scope}.media`)].flatMap(scope => Object.entries(rawFields)
		.map(([field, value]) => {
			const name = `${scope}.${field}`;
			const filter = field === 'cast' ? " | map: 'name' | join: ', '" : listFields.has(field) ? " | join: ', '" : '';
			return { name, value, expression: `${name}${filter}` };
		})),
];

const hasDependents = computed(() => props.layers.some(layer => layer.attachment?.layerId === props.layer.id));
const targets = computed(() => props.layers.filter(candidate => {
	let target: GraphicsLayer | undefined = candidate;
	while (target) {
		if (target.id === props.layer.id || target.kind === 'clock' || target.kind === 'weather' || target.kind === 'custom') {
			return false;
		}
		const parent: string | undefined = target.attachment?.layerId;
		target = parent ? props.layers.find(layer => layer.id === parent) : undefined;
	}
	return true;
}));

/** Store a nonempty name or remove the optional YAML field. */
function renameLayer(event: Event): void {
	const input = event.target as HTMLInputElement;
	const name = input.value.trim();
	input.value = name;
	emit('patch', { name: name || undefined });
}

/** Attach to a new target using the layer's current anchor for both points. */
function setTarget(id: string): void {
	emit('patch', { attachment: id ? { layerId: id, anchor: props.layer.anchor, offsetX: 0, offsetY: 0 } : undefined });
}

/** Read bounded numeric geometry from a form control. */
function boundedNumber(event: Event, min: number, max: number): number {
	return Math.max(min, Math.min(max, Number((event.target as HTMLInputElement).value)));
}

/** Set one timing value while keeping the authored appearance valid. */
function timingValue(key: string, value: number | string | undefined): void {
	const timing = props.layer.timing;
	if (timing.mode === 'always') {
		return;
	}

	const next = { ...timing, [key]: value };
	if (next.mode === 'periodic') {
		const maximum = 86_400_000;
		next.phase = Math.min(next.phase, maximum - 1);
		next.fade = Math.min(next.fade, Math.floor(maximum / 3));
		next.hold = Math.min(next.hold, maximum - 2 * next.fade);
	}
	next.hold = Math.max(next.hold, next.fade, 1);
	if (next.mode === 'periodic') {
		next.frequency = Math.max(next.frequency, next.hold + 2 * next.fade, next.phase + 1);
	}
	emit('patch', { timing: next });
}

/** Supply immediately valid defaults when choosing another visibility mode. */
function setMode(mode: string): void {
	const timing = props.layer.timing;
	if (mode === 'once' || mode === 'slot') {
		const anchor = mode === 'slot' ? (isEndTiming.value ? 'slot-end' : 'slot-start') : isEndTiming.value ? 'item-end' : undefined;
		const { phase, fade, hold } = timing.mode === 'once' ? timing : { phase: 0, fade: 1000, hold: 6000 };
		emit('patch', { timing: { mode: 'once', phase, fade, hold, ...(anchor && { anchor }) } });
		return;
	}
	const appearance = { phase: 0, fade: 1000, hold: 6000 };
	emit('patch', { timing: mode === 'always' ? { mode }
		: { mode, ...appearance, frequency: 60_000, clock: 'content' } });
}

/** Switch the timing reference while retaining the authored appearance settings. */
function setTimingReference(reference: string): void {
	const timing = props.layer.timing;
	if (timing.mode !== 'once') {
		return;
	}
	const marker = !isSlotTiming.value && isGraphicsMarkerAnchor(reference);
	const anchor = marker ? reference : isSlotTiming.value ? (reference === 'end' ? 'slot-end' : 'slot-start')
		: reference === 'end' ? 'item-end' : undefined;
	const phase = timing.phase === 0 && anchor?.endsWith('-end') ? (marker ? 1_000 : 10_000) : timing.phase;
	emit('patch', { timing: { mode: 'once', phase, fade: timing.fade, hold: timing.hold, ...(anchor && { anchor }) } });
}

/** Insert a supported Liquid field in the text layer. */
function insertField(field: string): void {
	if (props.layer.kind === 'text') {
		const expression = fields.find(({ name }) => name === field)?.expression ?? field;
		const text = `${props.layer.text} {{ ${expression} }}`;
		if (text.length <= MAX_GRAPHICS_TEXT_LENGTH) {
			emit('patch', { text });
		}
	}
}

/** Add a named inline style inheriting the current base values. */
function addStyle(): void {
	const name = styleName.value.trim();
	if (props.layer.kind === 'text' && /^[a-z][a-z0-9_-]{0,31}$/.test(name) && !Object.hasOwn(props.layer.styles ?? {}, name)
		&& Object.keys(props.layer.styles ?? {}).length < 12) {
		emit('patch', { styles: { ...props.layer.styles, [name]: { ...props.layer.style } } });
		styleName.value = '';
	}
}

/** Update one text style, retaining the rest of the style map. */
function patchStyle(name: string, key: string, value: unknown): void {
	if (props.layer.kind !== 'text') {
		return;
	}
	const prior = name ? props.layer.styles?.[name] : props.layer.style;
	if (prior) {
		const updated = { ...prior, [key]: value };
		emit('patch', name ? { styles: { ...props.layer.styles, [name]: updated } } : { style: updated });
	}
}

/** Wrap the selected text in the named style and return focus to the text editor. */
async function applyStyle(name: string): Promise<void> {
	const input = textInput.value;
	if (!input || props.layer.kind !== 'text') {
		return;
	}
	const { selectionStart: start, selectionEnd: end } = input;
	const text = props.layer.text;
	const opening = `[${name}]`;
	const styled = text.slice(0, start) + opening + text.slice(start, end) + `[/${name}]` + text.slice(end);
	if (styled.length > MAX_GRAPHICS_TEXT_LENGTH) {
		return;
	}
	emit('patch', { text: styled });
	await nextTick();
	input.focus();
	input.setSelectionRange(start + opening.length, end + opening.length);
}

/** Remove a draft-local style after confirmation. */
function removeStyle(name: string): void {
	if (props.layer.kind === 'text') {
		const styles = { ...props.layer.styles };
		delete styles[name];
		emit('patch', { styles });
	}
}
/** Normalize a numeric shape property to its editable pixel range. */
function patchShapeNumber(key: 'width' | 'height' | 'radius' | 'strokeWidth', event: Event): void {
	if (props.layer.kind !== 'shape') {
		return;
	}
	const input = event.target as HTMLInputElement;
	const value = Math.max(Number(input.min), Math.min(Number(input.max), Math.round(Number(input.value))));
	emit('patch', { shape: { ...props.layer.shape, [key]: value } });
}

/** Keep the paint stops when switching between gradient modes. */
function setFillMode(event: Event): void {
	if (props.layer.kind !== 'shape') {
		return;
	}
	const shape = props.layer.shape;
	const mode = (event.target as HTMLSelectElement).value;
	if (mode === 'solid') {
		emit('patch', { shape: { ...shape, gradient: undefined } });
		return;
	}

	const paint = {
		start: shape.gradient?.start ?? { color: shape.fill, opacity: 100 },
		end: shape.gradient?.end ?? { color: shape.fill, opacity: 0 },
		stops: shape.gradient?.stops,
	};
	patchGradient(mode === 'radial' ? { mode: 'radial', ...paint } : { angle: 90, ...paint });
}

/** Save the authored ramp while retaining the rest of the shape. */
function patchGradient(gradient: GraphicsShapeGradient): void {
	if (props.layer.kind === 'shape') {
		emit('patch', { shape: { ...props.layer.shape, gradient } });
	}
}
</script>

<template>
	<fieldset class="graphics-inspector form-grid" :disabled="disabled">
		<legend>{{ { media: 'Media', text: 'Text', shape: 'Shape', clock: 'Clock', weather: 'Weather', custom: 'Custom' }[layer.kind] }} layer settings</legend>
		<label class="graphics-full-row graphics-inspector-inline">
			<span>Layer name</span>
			<input type="text" :value="layer.name ?? ''" :maxlength="MAX_GRAPHICS_LAYER_NAME_LENGTH" placeholder="Optional" @change="renameLayer" />
		</label>
		<div v-if="layer.kind === 'media'" class="graphics-media-picker">
			<div class="graphics-media-picker-row">
				<GraphicsPicker :model-value="layer.assetId" label="Media" :options="mediaAssets" :disabled="disabled" @update:model-value="emit('patch', { assetId: $event })">
					<template #default="{ option, animated }">
						<GraphicsMediaThumbnail :key="option.id" :asset="option" :animated="animated" />
						<span class="graphics-picker-name">{{ option.name }}</span>
					</template>
				</GraphicsPicker>
				<template v-if="!disabled">
					<input ref="mediaInput" type="file" accept=".png,.apng,.jpeg,.jpg,.gif,.webp,.webm,.mp4" hidden @change="emit('uploadMedia', $event, layer.id)" />
					<button type="button" class="button secondary graphics-media-upload" aria-label="Upload media" title="Upload media" @click="mediaInput?.click()"><Upload :size="16" aria-hidden="true" /></button>
				</template>
			</div>
		</div>
		<fieldset v-if="layer.kind === 'shape'" class="graphics-settings-group form-grid graphics-full-row">
			<legend>Shape</legend>
			<label class="graphics-inspector-inline"><span>Type</span><select :value="layer.shape.primitive" @change="emit('patch', { shape: { ...layer.shape, primitive: ($event.target as HTMLSelectElement).value } })">
				<option v-for="primitive in graphicsShapes" :key="primitive" :value="primitive">{{ { rectangle: 'Rectangle', roundedRectangle: 'Rounded rectangle', ellipse: 'Ellipse', line: 'Line' }[primitive] }}</option>
			</select></label>
			<div class="graphics-property-row">
				<label v-for="[key, label, min, max] in [['width', 'Width', 1, 1920], ['height', 'Height', 1, 1080], ['radius', 'Radius', 0, 540]] as const" v-show="key !== 'radius' || layer.shape.primitive === 'roundedRectangle'" :key="key">
					<span>{{ label }} (px)</span><input type="number" :min="min" :max="max" :value="layer.shape[key]" @change="patchShapeNumber(key, $event)" />
				</label>
			</div>
			<template v-if="layer.shape.primitive !== 'line'">
				<label class="graphics-inspector-inline"><span>Fill mode</span><select :value="fillMode" @change="setFillMode">
					<option value="solid">Solid</option>
					<option value="gradient">Linear gradient</option>
					<option value="radial">Radial gradient</option>
				</select></label>
				<template v-if="layer.shape.gradient">
					<GraphicsGradientEditor :key="layer.id" :gradient="layer.shape.gradient" :disabled="disabled" @update="patchGradient" />
					<label v-if="layer.shape.gradient.mode !== 'radial'"><span>Angle (°)</span><input type="number" min="0" max="360" step="any" :value="layer.shape.gradient.angle" @change="patchGradient({ ...layer.shape.gradient, angle: boundedNumber($event, 0, 360) })" /></label>
				</template>
				<label v-else><span>Fill</span><input type="color" :value="layer.shape.fill" @change="emit('patch', { shape: { ...layer.shape, fill: ($event.target as HTMLInputElement).value } })" /></label>
			</template>
			<div class="graphics-property-row">
				<label><span>Stroke</span><input type="color" :value="layer.shape.stroke" @change="emit('patch', { shape: { ...layer.shape, stroke: ($event.target as HTMLInputElement).value } })" /></label>
				<label><span>Stroke (px)</span><input type="number" min="0" max="64" :value="layer.shape.strokeWidth" @change="patchShapeNumber('strokeWidth', $event)" /></label>
			</div>
		</fieldset>
		<GraphicsWeatherInspector v-if="layer.kind === 'weather'" :layer="layer" :sources="weatherSources" :sources-error="weatherSourcesError" @retry="emit('retry-weather-sources')" @patch="emit('patch', $event)" />
		<div v-if="layer.kind === 'custom'" class="graphics-full-row">
			<GraphicsPicker
				label="Custom Layer" :model-value="layer.customLayerId" :disabled="disabled || !customLayers?.length"
				:options="customLayers ?? []" @update:model-value="emit('patch', { customLayerId: $event })" />
		</div>
		<fieldset v-if="layer.kind === 'clock'" class="graphics-settings-group form-grid graphics-full-row">
			<legend>Clock badge</legend>
			<div class="graphics-property-row">
				<label v-for="[key, label] in [['color', 'Digit color'], ['background', 'Background color']] as const" :key="key">
					<span>{{ label }}</span><input type="color" :value="layer.badge[key]" @change="emit('patch', { badge: { ...layer.badge, [key]: ($event.target as HTMLInputElement).value } })" />
				</label>
				<label><span>Background opacity (%)</span><input type="number" min="0" max="100" step="any" :value="layer.badge.backgroundOpacity" @change="emit('patch', { badge: { ...layer.badge, backgroundOpacity: boundedNumber($event, 0, 100) } })" /></label>
			</div>
		</fieldset>
		<template v-if="layer.kind === 'text'">
			<fieldset class="graphics-settings-group form-grid graphics-full-row">
				<legend>Text</legend>
				<label class="graphics-full-row"><span>Text or Liquid template</span><textarea ref="textInput" :value="layer.text" :maxlength="MAX_GRAPHICS_TEXT_LENGTH" rows="2" @input="emit('patch', { text: ($event.target as HTMLTextAreaElement).value })" /></label>
				<div class="form-actions graphics-full-row">
					<button type="button" class="button secondary" @click="fieldPicker?.show($event.currentTarget as HTMLElement)">Insert Liquid field</button>
					<GuideTemplateValuesPopover ref="fieldPicker" title="Graphics template fields" :values="fields" insertable searchable @insert="insertField" />
				</div>
			</fieldset>
			<fieldset class="graphics-settings-group form-grid graphics-full-row">
				<legend>Styles</legend>
				<component :is="name ? 'details' : 'div'" v-for="(style, name) in { '': layer.style, ...layer.styles }" :key="name" class="graphics-style">
					<summary v-if="name">{{ `[${name}]…[/${name}]` }}</summary>
					<div class="graphics-property-row graphics-font-fields">
						<label><span>Font</span><select :value="style.fontId ?? ''" @change="patchStyle(name, 'fontId', ($event.target as HTMLSelectElement).value || undefined)">
							<option value="">System Sans</option><option v-for="asset in assets.filter(item => item.kind === 'font')" :key="asset.id" :value="asset.id">{{ asset.name }}</option>
						</select></label>
						<label><span>Size</span><input type="number" min="8" max="192" :value="style.size" @change="patchStyle(name, 'size', Math.max(8, Math.min(192, Math.round(Number(($event.target as HTMLInputElement).value)))))" /></label>
						<label><span>Color</span><input type="color" :value="style.color" @change="patchStyle(name, 'color', ($event.target as HTMLInputElement).value)" /></label>
					</div>
					<div class="graphics-style-flags">
						<label class="graphics-checkbox"><input type="checkbox" :checked="style.bold" @change="patchStyle(name, 'bold', ($event.target as HTMLInputElement).checked)" /> Bold</label>
						<label class="graphics-checkbox"><input type="checkbox" :checked="style.italic" @change="patchStyle(name, 'italic', ($event.target as HTMLInputElement).checked)" /> Italic</label>
					</div>
					<button v-if="name" type="button" class="button secondary" @click="applyStyle(name)">Apply to selected text</button>
					<TwoStepActionButton v-if="name" class="button secondary" label="Remove style" confirm-label="Confirm remove style" @confirm="removeStyle(name)">Remove style</TwoStepActionButton>
				</component>
				<div class="form-actions graphics-full-row"><input v-model="styleName" aria-label="New style name" placeholder="Style name" maxlength="32" /><button type="button" class="button secondary" @click="addStyle">Add style</button></div>
			</fieldset>
		</template>
		<fieldset class="graphics-settings-group form-grid graphics-full-row">
			<legend>Layout</legend>
			<label v-if="!canvasPosition" class="graphics-inspector-inline"><span>Anchor to</span>
				<select :value="layer.attachment?.layerId ?? ''" @change="setTarget(($event.target as HTMLSelectElement).value)">
					<option value="">Frame or source</option>
					<option v-for="target in targets" :key="target.id" :value="target.id">Layer {{ layers.indexOf(target) + 1 }} · {{ target.name ?? target.kind }}</option>
				</select>
			</label>
			<div class="graphics-placement">
				<fieldset class="graphics-anchors">
					<legend>Anchor</legend>
					<div class="graphics-anchor-grid">
						<label v-for="anchor in graphicsAnchors" :key="anchor" :title="anchor.replaceAll('_', ' ')">
							<input type="radio" :name="anchorGroup" :value="anchor" :checked="layer.anchor === anchor" :aria-label="anchor.replaceAll('_', ' ')" @change="emit('patch', { anchor })" />
							<span aria-hidden="true"></span>
						</label>
					</div>
				</fieldset>
				<fieldset v-if="layer.attachment" class="graphics-placement-margins graphics-attachment-fields">
					<legend>Attachment</legend>
					<label><span>Target anchor</span>
						<select :value="layer.attachment.anchor" @change="emit('patch', { attachment: { ...layer.attachment, anchor: ($event.target as HTMLSelectElement).value } })">
							<option v-for="anchor in graphicsAnchors" :key="anchor" :value="anchor">{{ anchor.replaceAll('_', ' ') }}</option>
						</select>
					</label>
					<div class="graphics-property-row">
						<label v-for="[key, label] in [['offsetX', 'Horizontal offset (%)'], ['offsetY', 'Vertical offset (%)']] as const" :key="key">
							<span>{{ label }}</span><input type="number" min="-100" max="100" step="any" :value="layer.attachment[key]" @change="emit('patch', { attachment: { ...layer.attachment, [key]: boundedNumber($event, -100, 100) } })" />
						</label>
					</div>
				</fieldset>
				<fieldset v-if="!layer.attachment" class="graphics-placement-margins">
					<legend>Margins (%)</legend>
					<div class="graphics-property-row">
						<label v-for="[key, label] in [['horizontalMargin', 'Horizontal'], ['verticalMargin', 'Vertical']] as const" :key="key">
							<span>{{ label }}</span><input type="number" :aria-label="`${label} margin (%)`" :min="-MAX_GRAPHICS_MARGIN_PERCENT" :max="MAX_GRAPHICS_MARGIN_PERCENT" step="any" :value="layer[key]" @change="emit('patch', { [key]: boundedNumber($event, -MAX_GRAPHICS_MARGIN_PERCENT, MAX_GRAPHICS_MARGIN_PERCENT) })" />
						</label>
					</div>
				</fieldset>
			</div>
			<div class="graphics-size-controls">
				<label v-for="[key, label] in [['width', 'Width (%)'], ['opacity', 'Opacity (%)']] as const" :key="key">
					<span>{{ label }}</span><input type="number" :min="key === 'width' ? (layer.kind === 'clock' ? 4 : 1) : 0" :max="key === 'width' && layer.kind === 'clock' ? 25 : 100" step="any" :placeholder="key === 'width' && !canvasPosition ? 'Original size' : undefined" :value="layer[key]" @change="emit('patch', { [key]: ($event.target as HTMLInputElement).value === '' && key === 'width' && !canvasPosition ? undefined : boundedNumber($event, Number(($event.target as HTMLInputElement).min), Number(($event.target as HTMLInputElement).max)) })" />
				</label>
				<label v-if="layer.kind === 'weather' || layer.kind === 'shape' || layer.kind === 'custom'"><span>Height (%)</span><input type="number" min="1" max="100" step="any" :placeholder="layer.kind === 'shape' ? 'Keep proportions' : undefined" :value="layer.height" @change="emit('patch', { height: layer.kind === 'shape' && ($event.target as HTMLInputElement).value === '' ? undefined : boundedNumber($event, 1, 100) })" /></label>
				<label v-if="!layer.attachment" class="graphics-checkbox" title="Align within source picture"><input type="checkbox" aria-label="Align within source picture" :checked="layer.withinSource" @change="emit('patch', { withinSource: ($event.target as HTMLInputElement).checked })" /> <span aria-hidden="true">Align</span></label>
			</div>
			<div v-if="!canvasPosition" class="graphics-property-row">
				<label><span>Rotation (°)</span><input type="number" min="-180" max="180" step="any" :value="layer.rotation ?? 0" @change="emit('patch', { rotation: boundedNumber($event, -180, 180) })" /></label>
				<template v-if="layer.kind === 'shape'">
					<label v-for="[key, label] in [['skewX', 'Skew X (°)'], ['skewY', 'Skew Y (°)']] as const" :key="key">
						<span>{{ label }}</span><input type="number" min="-40" max="40" step="any" :value="layer.shape[key] ?? 0" @change="emit('patch', { shape: { ...layer.shape, [key]: boundedNumber($event, -40, 40) } })" />
					</label>
				</template>
			</div>
		</fieldset>
		<fieldset v-if="layer.kind !== 'clock'" class="graphics-settings-group form-grid graphics-full-row">
			<legend>Visibility and timing</legend>
			<label class="graphics-inspector-inline"><span>Visibility</span><select :value="isSlotTiming ? 'slot' : layer.timing.mode" @change="setMode(($event.target as HTMLSelectElement).value)">
				<option value="always">Always</option><option value="once">Once per playout item</option><option value="slot">Once per slot</option><option value="periodic">Periodic</option>
			</select></label>
			<label v-if="layer.timing.mode === 'once'" class="graphics-inspector-inline">
				<span>Reference point</span><select :value="timingReference" @change="setTimingReference(($event.target as HTMLSelectElement).value)">
					<option value="start">{{ isSlotTiming ? 'Start' : 'Media Start' }}</option><option value="end">{{ isSlotTiming ? 'End' : 'Media End' }}</option>
					<template v-if="!isSlotTiming">
						<option v-for="anchor in graphicsMarkerAnchors" :key="anchor" :value="anchor">{{ markerLabels[anchor] }}</option>
					</template>
				</select>
			</label>
			<div v-if="layer.timing.mode !== 'always'" class="graphics-property-row">
				<label v-for="[key, label] in [['phase', layer.timing.mode === 'periodic' ? 'Delay or phase (ms)' : isEndTiming ? 'Start before end (ms)' : 'Delay (ms)'], ['fade', 'Each fade (ms)'], ['hold', 'Hold (ms)']] as const" :key="key">
					<span>{{ label }}</span><input type="number" :min="key === 'fade' ? MIN_GRAPHICS_FADE_MS : 0" max="86400000" :value="layer.timing[key]" @change="timingValue(key, Math.max(key === 'fade' ? MIN_GRAPHICS_FADE_MS : 0, Math.min(86_400_000, Math.round(Number(($event.target as HTMLInputElement).value)))))" />
				</label>
			</div>
			<div v-if="layer.timing.mode === 'periodic'" class="graphics-property-row">
				<label><span>Clock</span><select :value="layer.timing.clock" @change="timingValue('clock', ($event.target as HTMLSelectElement).value)"><option value="content">Content</option><option value="wall">Wall clock</option></select></label>
				<label><span>Cycle length (ms)</span><input type="number" min="1" max="86400000" :value="layer.timing.frequency" @change="timingValue('frequency', Math.max(1, Math.min(86_400_000, Math.round(Number(($event.target as HTMLInputElement).value)))))" /></label>
				<label><span>Stop starting appearances after (ms)</span><input type="number" min="1" max="86400000" :value="layer.timing.cutoff" @change="timingValue('cutoff', ($event.target as HTMLInputElement).value ? Math.max(1, Math.min(86_400_000, Math.round(Number(($event.target as HTMLInputElement).value)))) : undefined)" /></label>
			</div>
		</fieldset>

		<p v-if="hasDependents" class="graphics-full-row">Reassign attached layers before removing this layer.</p>
	</fieldset>
</template>
