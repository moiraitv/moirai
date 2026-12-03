<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter, onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router';
import { ArrowDown, ArrowUp, Braces, Clock3, CloudSun, Copy, Eye, EyeOff, Image, Layers, Minus, Pencil, Plus, Shapes, Tv, Type, Upload } from '@lucide/vue';
import { emptyGraphicsContext, GRAPHICS_SAMPLE_SLOT_MS, graphicsDraftSchema, graphicsExampleIds, graphicsLayerMarkerAnchor, graphicsSampleFrame, MAX_GRAPHICS_LAYERS, MAX_GRAPHICS_LAYER_NAME_LENGTH, MAX_GRAPHICS_PREVIEW_ELAPSED_MS, segmentFadePresetIds, type Channel, type GraphicsAsset, type GraphicsLayer, type GraphicsPreset, type GraphicsPreviewContext } from '@moirai/shared';
import { isMap, isSeq } from 'yaml';
import { ApiError, api, request } from '../api';
import { randomUuid } from '../random-uuid';
import { errorMessage } from '../error-message';
import { requestConfirmation } from '../confirmation';
import { useDraftProtection } from '../draft-protection';
import { duplicateResourceName } from '../duplicate-resource-name';
import { confirmDraftNavigation } from '../unsaved-editor';
import { patchGraphicsYaml, readGraphicsDraft } from '../graphics-draft';
import { channelLogoUrl } from '../channel-logo';
import GraphicsPicker from '../components/graphics/GraphicsPicker.vue';
import GraphicsSample from '../components/graphics/GraphicsSample.vue';
import GraphicsCanvas from '../components/graphics/GraphicsCanvas.vue';
import GraphicsLayerAddMenu from '../components/graphics/GraphicsLayerAddMenu.vue';
import { listWeatherSources } from '../weather-sources';
import { listCustomGraphics } from '../custom-graphics';
import { useCustomLayoutPreviews } from '../composables/useCustomLayoutPreviews';
import { useGraphicsGalleryThumbnails } from '../composables/useGraphicsGalleryThumbnails';
import { useResourceDraft } from '../composables/useResourceDraft';
import type { CustomGraphicsSummary, WeatherSourceSummary } from '@moirai/shared';
import CustomGraphicsPanel from '../components/graphics/CustomGraphicsPanel.vue';
import GraphicsLayerInspector from '../components/graphics/GraphicsLayerInspector.vue';
import GraphicsLayerSettings from '../components/graphics/GraphicsLayerSettings.vue';
import GraphicsValuesInspector from '../components/graphics/GraphicsValuesInspector.vue';
import LoadingState from '../components/LoadingState.vue';
import PageHelpButton from '../components/PageHelpButton.vue';
import PageHeader from '../components/PageHeader.vue';
import SettingsTabs from '../components/SettingsTabs.vue';
import ResourceEditorHeader from '../components/ResourceEditorHeader.vue';
import ResourceEditorTitle from '../components/ResourceEditorTitle.vue';
import ResourceEditorActionBar from '../components/ResourceEditorActionBar.vue';
import TwoStepActionButton from '../components/TwoStepActionButton.vue';

/** Summaries of the techniques illustrated by the protected presets. */
const exampleDescriptions = new Map<string, string>([
	[graphicsExampleIds[0], 'A translucent logo anchored in a corner.'],
	[graphicsExampleIds[1], 'A styled lower third with programme titles and a timed fade.'],
	[graphicsExampleIds[2], 'The channel name appears periodically on the broadcast clock.'],
	[graphicsExampleIds[3], 'A looping animation over the picture.'],
	[graphicsExampleIds[4], 'A live clock in the broadcast time zone.'],
	[graphicsExampleIds[5], 'Start times and titles for the next two programmes.'],
	[graphicsExampleIds[6], 'A current conditions bulletin with a large temperature and four key readings.'],
	[graphicsExampleIds[7], 'A single row of seven days with condition artwork and high and low temperatures.'],
	[segmentFadePresetIds.leave, 'Fades the picture to black before a cut. Use for Segment Leave.'],
	[segmentFadePresetIds.enter, 'Fades the picture up from black after a cut. Use for Segment Enter.'],
]);

const route = useRoute();
const router = useRouter();
/** Keep existing preset routes and expose the library at a distinct URL. */
const tabs = [
	{ id: 'presets', label: 'Graphics Presets', icon: Layers, to: '/graphics' },
	{ id: 'custom', label: 'Custom Layers', icon: Braces, to: '/graphics/custom-layers' },
];
const activeTab = computed({
	get: () => route.meta.customGraphics ? 'custom' : 'presets',
	set: (tab: string) => {
		void router.push(tab === 'custom' ? '/graphics/custom-layers' : '/graphics');
	},
});
const presets = ref<GraphicsPreset[]>([]);
const cards = computed(() => presets.value.map(preset => {
	const layers = readGraphicsDraft(preset.yaml).data?.layers ?? [];
	const elapsedMs = layers.map(layer => layer.hidden ? undefined : graphicsSampleFrame(layer.timing))
		.find(position => position !== undefined) ?? 5000;
	return { preset, layers, elapsedMs };
}));
const galleryThumbnails = useGraphicsGalleryThumbnails(() => activeTab.value === 'presets'
	? [...new Set(cards.value.flatMap(({ layers }) => layers.flatMap(layer => !layer.hidden && layer.kind === 'custom' ? [layer.customLayerId] : [])))].sort().join(',')
	: '');
const assets = ref<GraphicsAsset[]>([]);
const weatherSources = ref<WeatherSourceSummary[]>();
const weatherSourcesError = ref('');
const customLayers = ref<CustomGraphicsSummary[]>();
const customError = ref('');
const channels = ref<Channel[]>([]);
const loaded = ref(false);
const loadingError = ref('');
const error = ref('');
const busy = ref(false);
const saving = ref(false);
const name = ref('');
const source = ref('');
const draft = computed(() => readGraphicsDraft(source.value));
const layers = computed(() => draft.value.data?.layers ?? []);
const visibleLayers = computed(() => layers.value.filter(layer => !layer.hidden));
const hasAnchoredTiming = computed(() => visibleLayers.value.some(layer => layer.timing.mode === 'once' && layer.timing.anchor));
const hasMarkerTiming = computed(() => visibleLayers.value.some(graphicsLayerMarkerAnchor));
const mode = ref<'visual' | 'yaml'>('visual');
const baseline = ref({ name: '', source: '' });
const selected = ref('');
const layerList = ref<HTMLElement>();
const previewChannel = ref('');
const assetInput = ref<HTMLInputElement>();
const previewChannels = computed(() => [{ id: '', name: 'Sample channel', number: '', logo: null },
	...channels.value.map(channel => ({ id: channel.id, name: channel.name, number: channel.number, logo: channelLogoUrl(channel) }))]);
const showWallClockLayers = ref(true);
const selectedChannel = computed(() => channels.value.find(channel => channel.id === previewChannel.value));
const previewMetadata = ref<GraphicsPreviewContext>();
const previewMetadataLoading = ref(false);
const previewMetadataFailed = ref(false);
const valuesInspector = ref<InstanceType<typeof GraphicsValuesInspector>>();
const canvasContext = computed(() => previewMetadata.value?.context
	?? (selectedChannel.value ? emptyGraphicsContext(selectedChannel.value) : undefined));
const elapsed = ref(5000);
const frame = ref('');
/** Keep the editable weather canvas consistent with the browser motion preference. */
const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
const animateWeather = ref(!motionPreference.matches);
const previewButton = ref<HTMLButtonElement>();
const previewProgress = ref<'generating' | 'retrying'>();
const previewError = ref('');
const previewWarning = ref('');
const previewSeekThrough = ref<{ channelId: string; elapsedMs: number }>();
const active = computed(() => activeTab.value === 'presets' ? presets.value.find(preset => preset.id === route.params.id) : undefined);
const editing = computed(() => activeTab.value === 'presets' && Boolean(route.params.id) && loaded.value);
/** Fetch labels immediately for a new channel and after a pause when scrubbing. */
watch(
	() => [editing.value && mode.value === 'visual' ? previewChannel.value : '', elapsed.value, hasAnchoredTiming.value, hasMarkerTiming.value] as const,
	([channelId, elapsedMs, anchored, markers], previous, onCleanup) => {
		previewMetadata.value = undefined;
		previewMetadataLoading.value = Boolean(channelId);
		previewMetadataFailed.value = false;
		if (!channelId) {
			return;
		}

		const controller = new AbortController();
		const query = new URLSearchParams({ channelId, elapsedMs: String(elapsedMs) });
		if (anchored) {
			query.set('timing', 'true');
		}
		if (markers) {
			query.set('markers', 'true');
		}
		const load = async (): Promise<void> => {
			try {
				const response = await request<GraphicsPreviewContext>(`/api/v1/graphics/preview-context?${query}`, { signal: controller.signal });
				if (!controller.signal.aborted) {
					previewMetadata.value = response;
					previewSeekThrough.value = response.timing && { channelId, elapsedMs: response.timing.seekThroughMs };
				}
			}
			catch {
				if (!controller.signal.aborted) {
					previewMetadataFailed.value = true;
				}
			}
			finally {
				if (!controller.signal.aborted) {
					previewMetadataLoading.value = false;
				}
			}
		};
		const timer = previous?.[0] === channelId ? window.setTimeout(() => void load(), 150) : undefined;
		onCleanup(() => {
			window.clearTimeout(timer);
			controller.abort();
		});
		if (timer === undefined) {
			void load();
		}
	},
);

const monitorStatus = computed(() => {
	if (frame.value) {
		return 'Rendered frame';
	}
	if (!previewChannel.value) {
		return 'Sample layout';
	}
	if (previewMetadataLoading.value) {
		return 'Loading schedule';
	}
	switch (previewMetadata.value?.availability) {
		case 'available': return 'Channel layout';
		case 'gap': return 'Schedule gap';
		default: return 'Schedule data unavailable';
	}
});
const newPreset = computed(() => route.params.id === 'new');
const protectedPreset = computed(() => Boolean(active.value?.protected));
const dirty = computed(() => !protectedPreset.value && (name.value !== baseline.value.name || source.value !== baseline.value.source));
const saveLabel = computed(() => newPreset.value ? 'Add' : 'Save');
const retained = useResourceDraft({
	kind: 'graphics-preset',
	identity: () => active.value?.id ?? `new:${String(route.query.duplicate ?? '')}`,
	capture: () => ({ name: name.value, source: source.value }),
	restore: fields => {
		name.value = fields.name;
		source.value = fields.source;
	},
	restoreNewBaseline: version => {
		const fields = JSON.parse(version);
		if (typeof fields?.name === 'string' && typeof fields.source === 'string') {
			baseline.value = { name: fields.name, source: fields.source };
		}
	},
	dirty: () => dirty.value,
});
useDraftProtection(() => editing.value && dirty.value && retained.unsafe.value);
const { images: customLayoutImages, errorFor: customLayoutError } = useCustomLayoutPreviews(
	() => editing.value && mode.value === 'visual' ? visibleLayers.value : [],
	() => ({ elapsedMs: elapsed.value, context: canvasContext.value, at: previewMetadata.value?.position?.at }),
	() => Boolean(frame.value || previewProgress.value || previewMetadataLoading.value),
);
/** Present the layer stack front to back while the draft stays in draw order. */
const layerStack = computed(() => layers.value.slice().reverse());
const hasWallClockLayers = computed(() => visibleLayers.value.some(layer => layer.timing.mode === 'periodic' && layer.timing.clock === 'wall'));
const previewLimit = computed(() => {
	const seekThrough = previewSeekThrough.value;
	const minimum = hasAnchoredTiming.value && seekThrough?.channelId === previewChannel.value
		? Math.max(GRAPHICS_SAMPLE_SLOT_MS, seekThrough.elapsedMs) : GRAPHICS_SAMPLE_SLOT_MS;
	return Math.min(MAX_GRAPHICS_PREVIEW_ELAPSED_MS, visibleLayers.value.reduce((limit, layer) => {
		const timing = layer.timing;
		if (timing.mode === 'always' || (timing.mode === 'once' && timing.anchor)) {
			return limit;
		}
		return Math.max(limit, timing.mode === 'once' ? timing.phase + timing.hold + 2 * timing.fade : timing.phase + timing.frequency);
	}, minimum));
});
const currentLayer = computed(() => layers.value.find(layer => layer.id === selected.value) ?? layerStack.value[0]);
const customLayoutNotice = computed(() => customLayoutError(currentLayer.value?.id));
const currentLayerIndex = computed(() => layers.value.findIndex(layer => layer.id === currentLayer.value?.id));
const currentStackIndex = computed(() => layerStack.value.findIndex(layer => layer.id === currentLayer.value?.id));
const layerLimitReached = computed(() => layers.value.length >= MAX_GRAPHICS_LAYERS);
const canRemoveLayer = computed(() => Boolean(currentLayer.value) && !layers.value.some(layer => layer.attachment?.layerId === currentLayer.value?.id));
const valid = computed(() => Boolean(draft.value.data) && graphicsDraftSchema.safeParse({ name: name.value, yaml: source.value }).success
	&& layers.value.every(layer => layer.kind === 'media' ? assets.value.some(asset => asset.id === layer.assetId && asset.kind !== 'font')
		: layer.kind === 'custom' ? customLayers.value?.some(item => item.id === layer.customLayerId)
			: layer.kind !== 'text' || [layer.style, ...Object.values(layer.styles ?? {})].every(style => !style.fontId || assets.value.some(asset => asset.id === style.fontId && asset.kind === 'font'))));
let previewRequest: AbortController | undefined;
let opener: HTMLElement | null = null;

/** Use the authored name or the layer's default display name in both row controls. */
function layerLabel(layer: GraphicsLayer): string {
	if (layer.name) {
		return layer.name;
	}
	if (layer.kind === 'custom') {
		return customLayers.value?.find(item => item.id === layer.customLayerId)?.name ?? 'Custom Layer';
	}
	if (layer.kind === 'media') {
		return assets.value.find(asset => asset.id === layer.assetId)?.name ?? 'Missing media';
	}
	return { text: 'Text', shape: 'Shape', clock: 'Clock', weather: 'Weather' }[layer.kind];
}

/** Let Escape close the nonmodal values inspector before the preset editor. */
function dismissValues(event: KeyboardEvent): void {
	if (!event.defaultPrevented && valuesInspector.value?.close()) {
		event.preventDefault();
	}
}

/** Load collections before resolving the route or claiming that the workspace is empty. */
async function load(): Promise<void> {
	loadingError.value = '';
	try {
		[presets.value, assets.value, channels.value] = await Promise.all([
			api.graphicsPresets(), request<GraphicsAsset[]>('/api/v1/graphics/assets'), api.channels(),
		]);
		loaded.value = true;
		openRoute();
	}
	catch (cause) {
		loadingError.value = errorMessage(cause);
	}
}

/** Refresh source choices independently so a failure leaves the rest of Graphics usable. */
async function loadWeatherSources(): Promise<void> {
	weatherSourcesError.value = '';
	try {
		weatherSources.value = await listWeatherSources();
	}
	catch (cause) {
		weatherSourcesError.value = errorMessage(cause);
	}
}

/** Refresh named references after returning from the library tab. */
async function loadCustomLayers(): Promise<void> {
	customError.value = '';
	try {
		customLayers.value = await listCustomGraphics();
	}
	catch (cause) {
		customError.value = errorMessage(cause);
	}
}

/** Adopt the saved preset or initialize a new or duplicated draft. */
function openRoute(): void {
	retained.pause();
	if (activeTab.value !== 'presets' || !loaded.value) {
		return;
	}
	clearFrame();
	error.value = '';
	mode.value = 'visual';
	elapsed.value = 5000;
	showWallClockLayers.value = true;
	selected.value = '';
	const duplicate = presets.value.find(preset => preset.id === route.query.duplicate);
	name.value = active.value?.name ?? (duplicate ? duplicateResourceName(duplicate.name, presets.value, graphicsDraftSchema.shape.name.maxLength!) : '');
	source.value = active.value?.yaml ?? duplicate?.yaml ?? 'version: 1\nlayers: []\n';
	baseline.value = { name: name.value, source: source.value };
	if (protectedPreset.value) {
		void renderFrame();
	}
	else if (editing.value) {
		void retained.open(JSON.stringify(baseline.value));
	}
}

/** Use the same save/discard prompt for close, Escape, backdrop, and navigation. */
function confirmClose(): boolean | Promise<boolean> {
	return !editing.value || confirmDraftNavigation({
		blocked: busy.value, dirty: dirty.value, isDirty: () => dirty.value, retainedDraft: retained,
		key: 'graphics-preset', message: 'Save changes to this graphics preset?', saveLabel: saveLabel.value, save: () => save(false),
	});
}

/** Close the route-backed editor and restore focus to the opening control. */
async function close(): Promise<void> {
	await router.push('/graphics');
	if (!route.params.id) {
		await nextTick();
		opener?.focus();
	}
}

/** Open an editor from a collection control. */
function openEditor(id: string, duplicate?: string): void {
	opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	void router.push({ path: `/graphics/${id}`, query: duplicate ? { duplicate } : {} });
}

/** Save the exact YAML draft and adopt the persisted identity. */
async function save(adopt = true): Promise<boolean> {
	if (!valid.value || busy.value || protectedPreset.value) {
		return false;
	}
	busy.value = true;
	saving.value = true;
	error.value = '';
	try {
		const id = active.value?.id;
		const saved = await request<GraphicsPreset>(`/api/v1/graphics/presets${id ? `/${id}` : ''}`, {
			method: id ? 'PUT' : 'POST', body: JSON.stringify({ name: name.value, yaml: source.value }),
		});
		retained.clear();
		presets.value = [...presets.value.filter(preset => preset.id !== saved.id), saved]
			.sort((left, right) => Number(right.protected) - Number(left.protected) || (!left.protected ? left.name.localeCompare(right.name) : 0));
		name.value = saved.name;
		source.value = saved.yaml;
		baseline.value = { name: saved.name, source: saved.yaml };
		busy.value = false;
		if (adopt && !id) {
			await router.replace(`/graphics/${saved.id}`);
		}
		else if (adopt) {
			void retained.open(JSON.stringify(baseline.value), false);
		}
		return true;
	}
	catch (cause) {
		error.value = errorMessage(cause);
		return false;
	}
	finally {
		saving.value = false;
		busy.value = false;
	}
}

/** Confirm permanent deletion and let the server enforce references. */
async function remove(): Promise<void> {
	const preset = active.value;
	if (!preset || !(await requestConfirmation({
		title: 'Delete graphics preset?', message: `Delete ${preset.name} and discard unsaved changes?`,
		confirmLabel: 'Delete Graphics Preset', destructive: true,
	}))) {
		return;
	}
	busy.value = true;
	try {
		await request(`/api/v1/graphics/presets/${preset.id}`, { method: 'DELETE' });
		retained.clear();
		presets.value = presets.value.filter(item => item.id !== preset.id);
		baseline.value = { name: name.value, source: source.value };
		busy.value = false;
		await close();
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
	finally {
		busy.value = false;
	}
}

/** Restore the captured preset after the action bar's two-step reset. */
function reset(): void {
	retained.clear();
	name.value = baseline.value.name;
	source.value = baseline.value.source;
	clearFrame();
	void retained.open(JSON.stringify(baseline.value), false);
}

/** Release the current image before replacing it or returning to the editable canvas. */
function releaseFrame(): void {
	if (frame.value) {
		URL.revokeObjectURL(frame.value);
		frame.value = '';
	}
}

/** Cancel pending work when the draft or preview position changes. */
function clearFrame(): void {
	previewRequest?.abort();
	previewRequest = undefined;
	previewProgress.value = undefined;
	previewError.value = '';
	previewWarning.value = '';
	releaseFrame();
}

/** Return keyboard focus to the preview action when the Edit button becomes hidden. */
async function editFrame(): Promise<void> {
	clearFrame();
	await nextTick();
	previewButton.value?.focus({ preventScroll: true });
}

/** Wait briefly for the isolated render slot, ending the wait on a draft change. */
function waitForPreviewRetry(signal: AbortSignal): Promise<void> {
	return new Promise(resolve => {
		const timer = window.setTimeout(resolve, 1000);
		signal.addEventListener('abort', () => {
			window.clearTimeout(timer);
			resolve();
		}, { once: true });
	});
}

/** Render the same draft once more if the isolated preview slot was occupied. */
async function renderFrame(): Promise<void> {
	if (!draft.value.data || previewRequest) {
		return;
	}
	const controller = new AbortController();
	previewRequest = controller;
	previewProgress.value = 'generating';
	previewError.value = '';
	previewWarning.value = '';
	const body = JSON.stringify({
		yaml: source.value, channelId: previewChannel.value || undefined, elapsedMs: elapsed.value,
		...(hasWallClockLayers.value ? { showWallClockLayers: showWallClockLayers.value } : {}),
	});
	const render = () => request('/api/v1/graphics/preview', {
		method: 'POST', body, signal: controller.signal,
	}, async response => ({ image: await response.blob(), warning: response.headers.get('X-Moirai-Graphics-Warning') }));
	try {
		const { image, warning } = await render().catch(async cause => {
			if (controller.signal.aborted || !(cause instanceof ApiError) || cause.body.code !== 'graphics_preview_busy') {
				throw cause;
			}

			previewProgress.value = 'retrying';
			await waitForPreviewRetry(controller.signal);
			controller.signal.throwIfAborted();
			return render();
		});
		if (previewRequest === controller) {
			releaseFrame();
			frame.value = URL.createObjectURL(image);
			previewWarning.value = warning ?? '';
		}
	}
	catch (cause) {
		if (previewRequest === controller) {
			previewError.value = cause instanceof ApiError
				? errorMessage(cause)
				: 'Could not load the preview. Check your connection and retry.';
		}
	}
	finally {
		if (previewRequest === controller) {
			previewRequest = undefined;
			previewProgress.value = undefined;
		}
	}
}

/** Apply a YAML tree change while preserving unaffected nodes and comments. */
function updateSource(value: string): void {
	source.value = value;
	clearFrame();
}

/** Update layer properties in place so neighboring YAML comments survive visual edits. */
function patchLayer(changes: Record<string, unknown>, id = currentLayer.value?.id): void {
	const yaml = draft.value.yaml;
	const index = layers.value.findIndex(layer => layer.id === id);
	if (!yaml || index < 0) {
		return;
	}
	for (const [key, value] of Object.entries(changes)) {
		patchGraphicsYaml(yaml, ['layers', index, key], value);
	}
	updateSource(yaml.toString());
}

/** Insert a valid starter layer and select it for editing. */
function addLayer(kind: GraphicsLayer['kind'], customId?: string): void {
	const yaml = draft.value.yaml;
	const asset = assets.value.find(item => item.kind !== 'font');
	if (!yaml || layerLimitReached.value || (kind === 'media' && !asset) || (kind === 'custom' && !customId)) {
		return;
	}
	const id = randomUuid();
	const defaults = { id, anchor: 'bottom_left', horizontalMargin: 5, verticalMargin: 5, opacity: 100, withinSource: false, timing: { mode: 'always' } };
	yaml.addIn(['layers'], kind === 'custom' ? { ...defaults, kind, customLayerId: customId, width: 30, height: 15 }
		: kind === 'text' ? { ...defaults, kind, text: 'Now Playing: {{ now.title }}', style: { size: 48, color: '#FFFFFF' } }
			: kind === 'shape' ? { ...defaults, kind, width: 30, shape: { primitive: 'roundedRectangle', width: 576, height: 120, fill: '#103C36', stroke: '#FFFFFF', strokeWidth: 0, radius: 16 } }
				: kind === 'clock' ? { ...defaults, kind, anchor: 'top_right', width: 20, badge: { color: '#FFFFFF', background: '#0B1F35', backgroundOpacity: 90 } }
					: kind === 'weather' ? { ...defaults, kind, anchor: 'center', horizontalMargin: 0, verticalMargin: 0, width: 40, height: 36,
						weather: { source: 'mock', location: { latitude: 37.323, longitude: -122.032 }, units: 'imperial',
							presentation: { mode: 'current' }, fields: ['conditions', 'temperature', 'wind'], unavailable: 'hide' } }
						: { ...defaults, kind, assetId: asset!.id, width: 15 });
	updateSource(yaml.toString());
	selected.value = id;
}

/** Copy the selected layer directly above the original, with its own stable identity. */
function duplicateLayer(): void {
	const yaml = draft.value.yaml?.clone();
	const sequence = yaml?.get('layers', true);
	const index = currentLayerIndex.value;
	const original = isSeq(sequence) ? sequence.items[index] : undefined;
	if (!yaml || !isSeq(sequence) || !isMap(original) || layerLimitReached.value) {
		return;
	}

	const copy = original.clone();
	const id = randomUuid();
	const name = currentLayer.value?.name;
	copy.set('id', id);
	if (name) {
		copy.set('name', `${name.slice(0, MAX_GRAPHICS_LAYER_NAME_LENGTH - 5).trimEnd()} copy`);
	}
	sequence.items.splice(index + 1, 0, copy);
	const source = yaml.toString();
	const duplicated = readGraphicsDraft(source);
	if (!duplicated.data) {
		error.value = duplicated.error;
		return;
	}
	error.value = '';
	updateSource(source);
	selected.value = id;
}

/** Move a YAML sequence node without recreating it, or remove the selected node. */
function rearrange(offset?: number): void {
	const yaml = draft.value.yaml;
	const sequence = yaml?.get('layers', true);
	const index = currentLayerIndex.value;
	if (!yaml || !isSeq(sequence) || index < 0 || (offset !== undefined && !layers.value[index + offset])
		|| (offset === undefined && !canRemoveLayer.value)) {
		return;
	}
	const [node] = sequence.items.splice(index, 1);
	if (offset !== undefined) {
		sequence.items.splice(index + offset, 0, node);
	}
	updateSource(yaml.toString());
}

/** Store a validated asset and apply inline media uploads to the originating layer. */
async function upload(event: Event, layerId?: string): Promise<void> {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	if (!file) {
		return;
	}
	busy.value = true;
	error.value = '';
	try {
		const body = new FormData();
		body.append('file', file);
		const asset = await request<GraphicsAsset>('/api/v1/graphics/assets', { method: 'POST', body });
		assets.value.push(asset);
		if (layerId && asset.kind !== 'font') {
			patchLayer({ assetId: asset.id }, layerId);
		}
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
	finally {
		input.value = '';
		busy.value = false;
	}
}

/** Confirm retirement and retain any reference conflict in the editor. */
async function removeAsset(asset: GraphicsAsset): Promise<void> {
	if (!(await requestConfirmation({ title: 'Delete graphics asset?', message: `Remove ${asset.name} from the asset library?`, confirmLabel: 'Delete Asset', destructive: true }))) {
		return;
	}
	try {
		await request(`/api/v1/graphics/assets/${asset.id}`, { method: 'DELETE' });
		assets.value = assets.value.filter(item => item.id !== asset.id);
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
}

/** Switch the editable canvas between looping weather artwork and posters. */
function updateWeatherMotion(event: MediaQueryListEvent): void {
	animateWeather.value = !event.matches;
}

onMounted(() => {
	motionPreference.addEventListener('change', updateWeatherMotion);
});
watch(activeTab, tab => {
	if (tab === 'presets') {
		if (!loaded.value) {
			void load();
			void loadWeatherSources();
		}
		void loadCustomLayers();
	}
}, { immediate: true });
onBeforeUnmount(() => {
	motionPreference.removeEventListener('change', updateWeatherMotion);
	clearFrame();
});
onBeforeRouteLeave(confirmClose);
onBeforeRouteUpdate((to, from) => (to.path === from.path && to.query.duplicate === from.query.duplicate) || confirmClose());
watch([activeTab, () => route.params.id, () => route.query.duplicate], openRoute);
watch(mode, value => {
	if (value === 'yaml') {
		clearFrame();
	}
}, { flush: 'sync' });
watch(name, () => {
	if (previewRequest) {
		clearFrame();
	}
}, { flush: 'sync' });
watch(previewLimit, limit => {
	if (elapsed.value > limit) {
		elapsed.value = limit;
	}
});
watch([layerList, currentStackIndex, () => currentLayer.value?.id], ([list, index]) => {
	const row = list?.children[index];
	if (list && row) {
		const viewport = list.getBoundingClientRect();
		const bounds = row.getBoundingClientRect();
		if (bounds.top < viewport.top) {
			list.scrollTop += bounds.top - viewport.top;
		}
		else if (bounds.bottom > viewport.bottom) {
			list.scrollTop += bounds.bottom - viewport.bottom;
		}
	}
}, { flush: 'post' });
</script>

<template>
	<div>
		<PageHeader title="Graphics" description="Design reusable channel watermarks, animated overlays, and programme graphics. Each preset is shown on the sample channel.">
			<button v-if="activeTab === 'presets'" type="button" class="button" :disabled="!loaded" @click="openEditor('new')"><Plus :size="20" /> New Graphics Preset</button>
			<div v-else id="custom-graphics-header-actions"></div>
		</PageHeader>
		<SettingsTabs v-model="activeTab" :sections="tabs" label="Graphics sections">
			<template #presets>
				<LoadingState v-if="!loaded && !loadingError" label="Loading graphics presets…" />
				<p v-if="loadingError" class="notice error" role="alert">{{ loadingError }} <button type="button" @click="load">Retry</button></p>
				<div v-if="loaded" class="graphics-gallery">
					<article v-for="{ preset, layers: cardLayers, elapsedMs } in cards" :key="preset.id" class="panel graphics-preset-card">
						<GraphicsSample
							:key="preset.yaml" :preset-id="preset.id" :layers="cardLayers" :assets="assets" :elapsed-ms="elapsedMs"
							:custom-thumbnails="galleryThumbnails" :enabled="!editing && activeTab === 'presets'"
						/>
						<div class="graphics-preset-copy">
							<header><h2>{{ preset.name }}</h2><span v-if="preset.protected" class="encoding-profile-badge builtin-badge">Example</span></header>
							<p>{{ exampleDescriptions.get(preset.id) ?? (cardLayers.length === 1 ? '1 layer' : `${cardLayers.length} layers`) }}</p>
						</div>
						<div class="form-actions">
							<button type="button" class="button" @click="openEditor(preset.id)"><component :is="preset.protected ? Eye : Pencil" :size="18" aria-hidden="true" />{{ preset.protected ? 'Preview' : 'Edit' }}</button>
							<button type="button" class="button secondary" @click="openEditor('new', preset.id)"><Copy :size="18" aria-hidden="true" />Duplicate</button>
						</div>
					</article>
				</div>
			</template>
			<template #custom><CustomGraphicsPanel v-if="activeTab === 'custom'" /></template>
		</SettingsTabs>
		<div v-if="editing && activeTab === 'presets'" class="moirai-dialog-backdrop" @click.self="close">
			<form v-modal-focus="{ escape: close }" class="moirai-dialog resource-editor-modal graphics-editor" role="dialog" aria-modal="true" aria-labelledby="graphics-editor-title" @submit.prevent="save()" @keydown.esc="dismissValues">
				<ResourceEditorHeader close-label="Close graphics preset" :disabled="busy" @close="close">
					<ResourceEditorTitle
						v-model="name" heading-id="graphics-editor-title" fallback="New Graphics Preset"
						:editable="!protectedPreset && Boolean(active || route.params.id === 'new')" :focus-on-create="route.params.id === 'new'" :disabled="busy" maxlength="120" required
					/>
					<template v-if="active || route.params.id === 'new'" #actions>
						<div class="graphics-mode" role="group" aria-label="Editing mode">
							<button type="button" :aria-pressed="mode === 'visual'" :disabled="busy || !draft.data" @click="mode = 'visual'">Visual</button>
							<button type="button" :aria-pressed="mode === 'yaml'" :disabled="busy" @click="mode = 'yaml'">YAML</button>
						</div>
					</template>
				</ResourceEditorHeader>
				<div class="resource-editor-scroll graphics-editor-body" :class="{ 'graphics-visual': mode === 'visual' && (active || route.params.id === 'new') }" :inert="busy">
					<p v-if="!active && route.params.id !== 'new'" class="notice error" role="alert">Graphics preset not found.</p>
					<template v-else>
						<section v-if="mode === 'visual'" class="graphics-preview-panel" aria-labelledby="graphics-preview-heading">
							<div class="graphics-panel-heading">
								<h3 id="graphics-preview-heading">Preview</h3>
								<span class="graphics-monitor-status" role="status">{{ monitorStatus }}</span>
								<span class="graphics-monitor-ratio">16:9</span>
							</div>
							<div class="graphics-monitor">
								<GraphicsCanvas
									:layers="layers" :assets="assets" :selected="currentLayer?.id ?? ''" :disabled="protectedPreset" :elapsed-ms="elapsed" :frame="frame" :context="canvasContext"
									:timing-bounds="previewChannel ? (previewMetadata?.timing ?? null) : undefined"
									:animate-weather="animateWeather && !frame" :custom-previews="customLayoutImages"
									@select="selected = $event" @patch="(id, changes) => patchLayer(changes, id)">
									<div class="graphics-preview-progress" role="status">
										<span v-if="previewProgress" class="graphics-preview-progress-badge">
											<span class="loading-spinner" aria-hidden="true"></span>
											{{ previewProgress === 'retrying' ? 'Retrying preview…' : 'Generating preview…' }}
										</span>
									</div>
									<div
										v-if="previewError || previewWarning" class="graphics-preview-feedback"
										:class="{ 'graphics-preview-feedback-error': previewError }" tabindex="0"
										:role="previewError ? 'alert' : 'status'">{{ previewError || previewWarning }}</div>
								</GraphicsCanvas>
							</div>
							<div class="graphics-preview-controls">
								<div class="graphics-preview-fields">
									<label class="graphics-scrubber"><span>Elapsed time ({{ (elapsed / 1000).toFixed(1) }} s)</span><input v-model.number="elapsed" type="range" min="0" :max="previewLimit" step="100" @input="clearFrame" /></label>
									<GraphicsValuesInspector
										ref="valuesInspector" :channel-name="previewChannel ? selectedChannel?.name ?? 'Selected channel' : undefined"
										:elapsed="elapsed" :preview="previewMetadata" :loading="previewMetadataLoading" :failed="previewMetadataFailed" />
									<GraphicsPicker v-model="previewChannel" label="Preview channel" :options="previewChannels" @update:model-value="clearFrame">
										<template #default="{ option }">
											<span class="graphics-picker-thumbnail" aria-hidden="true">
												<img v-if="option.logo" :src="option.logo" alt="" loading="lazy" />
												<Tv v-else :size="17" />
											</span>
											<span v-if="option.number" class="graphics-picker-number">{{ option.number }}</span>
											<span class="graphics-picker-name">{{ option.name }}</span>
										</template>
									</GraphicsPicker>
								</div>
								<div class="graphics-preview-actions">
									<button ref="previewButton" type="button" class="button secondary graphics-preview-trigger" :disabled="Boolean(previewProgress) || !draft.data" @click="renderFrame">{{ previewError ? 'Retry' : 'Preview' }}</button>
									<button
										type="button" class="button secondary" :class="{ 'graphics-preview-edit-hidden': !frame }"
										:disabled="!frame" @click="editFrame">Edit</button>
								</div>
							</div>
							<label v-if="hasWallClockLayers" class="graphics-preview-timing">
								<input v-model="showWallClockLayers" type="checkbox" @change="clearFrame" />
								<span>Show wall-clock layers outside their scheduled times</span>
							</label>
						</section>
						<div class="graphics-parameters" role="region" aria-label="Preset parameters" tabindex="0">
							<label v-if="mode === 'yaml'"><span>Graphics YAML</span><textarea class="graphics-yaml" :value="source" maxlength="32768" rows="16" spellcheck="false" :readonly="protectedPreset" @input="updateSource(($event.target as HTMLTextAreaElement).value)" /></label>
							<section v-else class="graphics-layer-panel" aria-labelledby="graphics-layers-heading">
								<h3 id="graphics-layers-heading">Layers</h3>
								<div class="graphics-layer-stack">
									<div ref="layerList" class="graphics-layer-list" role="region" aria-label="Layer list">
										<p v-if="!layers.length" class="graphics-empty-layers">Use + to add your first layer.</p>
										<div v-for="(layer, index) in layerStack" :key="layer.id" class="graphics-layer-row" :class="{ 'is-selected': layer.id === currentLayer?.id }">
											<button type="button" class="graphics-layer-select" :aria-pressed="layer.id === currentLayer?.id" @click="selected = layer.id">
												<span class="graphics-layer-icon" :data-kind="layer.kind"><component :is="layer.kind === 'text' ? Type : layer.kind === 'shape' ? Shapes : layer.kind === 'clock' ? Clock3 : layer.kind === 'weather' ? CloudSun : layer.kind === 'custom' ? Braces : Image" :size="18" aria-hidden="true" /></span>
												<span class="graphics-layer-copy">
													<strong>{{ index + 1 }}. {{ layerLabel(layer) }}</strong>
													<small aria-hidden="true">{{ layer.kind === 'text' ? (layer.text.includes('{{') ? 'Liquid template' : 'Styled text') : layer.kind === 'shape' ? 'Vector shape' : layer.kind === 'clock' ? 'Broadcast time' : layer.kind === 'weather' ? (layer.weather.presentation.mode === 'current' ? 'Current conditions' : 'Daily forecast') : layer.kind === 'custom' ? 'Custom Layer' : 'Managed media' }}</small>
												</span>
											</button>
											<button
												type="button" class="graphics-layer-visibility" :disabled="protectedPreset || busy" :aria-label="`Visibility of layer ${index + 1} (${layerLabel(layer)})`" :aria-pressed="!layer.hidden" :title="layer.hidden ? 'Show layer' : 'Hide layer'"
												@click="patchLayer({ hidden: layer.hidden ? undefined : true }, layer.id)">
												<component :is="layer.hidden ? EyeOff : Eye" :size="18" aria-hidden="true" />
											</button>
										</div>
									</div>
									<div class="graphics-layer-tools" role="group" aria-label="Layer actions">
										<GraphicsLayerAddMenu :disabled="protectedPreset || layerLimitReached" :custom-layers="customLayers" :custom-error="customError" @add="addLayer" @retry="loadCustomLayers" />
										<TwoStepActionButton :key="currentLayer?.id ?? ''" class="button graphics-layer-tool" label="Remove layer" confirm-label="Confirm remove layer" :disabled="protectedPreset || !canRemoveLayer" @confirm="rearrange()"><Minus :size="17" aria-hidden="true" /></TwoStepActionButton>
										<button type="button" class="button graphics-layer-tool" aria-label="Duplicate layer" title="Duplicate layer" :disabled="protectedPreset || !currentLayer || layerLimitReached" @click="duplicateLayer"><Copy :size="16" aria-hidden="true" /></button>
										<div v-if="!protectedPreset" class="graphics-layer-reorder" role="group" aria-label="Reorder layers">
											<button type="button" class="button graphics-layer-tool" aria-label="Move higher" title="Move higher" :disabled="!currentLayer || currentLayer === layers.at(-1)" @click="rearrange(1)"><ArrowUp :size="17" aria-hidden="true" /></button>
											<button type="button" class="button graphics-layer-tool" aria-label="Move lower" title="Move lower" :disabled="!currentLayer || currentLayer === layers[0]" @click="rearrange(-1)"><ArrowDown :size="17" aria-hidden="true" /></button>
										</div>
									</div>
								</div>
								<GraphicsLayerSettings v-if="currentLayer" :key="currentLayer.id">
									<p v-if="customLayoutNotice" class="notice warning" role="status">{{ customLayoutNotice }}</p>
									<GraphicsLayerInspector :layer="currentLayer" :layers="layerStack" :assets="assets" :disabled="protectedPreset" :weather-sources="weatherSources" :weather-sources-error="weatherSourcesError" :custom-layers="customLayers" @retry-weather-sources="loadWeatherSources" @patch="patchLayer($event)" @upload-media="upload" />
								</GraphicsLayerSettings>
							</section>
							<p v-if="draft.error" class="notice error" role="alert">{{ draft.error }}</p>
							<p v-else-if="!valid && name.trim()" class="notice error" role="alert">Check the referenced media and fonts.</p>
							<details v-if="!protectedPreset" class="graphics-assets">
								<summary>Manage assets</summary>
								<div class="channel-logo-picker graphics-asset-upload">
									<span class="channel-logo-current" aria-hidden="true"><Image :size="30" /></span>
									<div>
										<input ref="assetInput" type="file" accept=".png,.apng,.jpeg,.jpg,.gif,.webp,.webm,.mp4,.ttf,.otf" hidden @change="upload" />
										<button type="button" class="button secondary" @click="assetInput?.click()"><Upload :size="16" aria-hidden="true" /> Choose File</button>
										<p>Upload an image, looping video, or font for use in graphics presets.</p>
									</div>
								</div>
								<ul><li v-for="asset in assets" :key="asset.id">{{ asset.name }} <button v-if="!asset.protected" type="button" class="button secondary" @click="removeAsset(asset)">Delete</button></li></ul>
							</details>
							<p v-if="error" class="notice error" role="alert">{{ error }}</p>
						</div>
					</template>
				</div>
				<ResourceEditorActionBar
					v-if="!protectedPreset && (active || newPreset)" :pending="dirty || newPreset" :save-label="saveLabel"
					:draft-warning="retained.warning.value" :draft-restored="retained.recovered.value" resource-type="Graphics Preset"
					:show-delete="Boolean(active)" :busy="busy" :saving="saving" :reset-disabled="!dirty" :save-disabled="!valid || (!newPreset && !dirty)"
					save-submits @close="close" @reset="reset" @delete="remove"
				>
					<template #help><PageHelpButton label="Graphics Presets" topic-id="playback.graphics" /></template>
				</ResourceEditorActionBar>
				<footer v-else-if="active" class="resource-editor-action-bar">
					<button class="button secondary" type="button" @click="close">Close</button>
					<div class="resource-editor-save-actions">
						<PageHelpButton label="Graphics Presets" topic-id="playback.graphics" />
						<button type="button" class="button secondary" @click="openEditor('new', active.id)"><Copy :size="18" aria-hidden="true" />Duplicate</button>
					</div>
				</footer>
			</form>
		</div>
	</div>
</template>
