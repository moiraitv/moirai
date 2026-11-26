<script setup lang="ts">
import { Braces, Copy, Pencil, Plus } from '@lucide/vue';
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { MAX_CUSTOM_GRAPHICS_NAME_LENGTH, type CustomGraphicsCatalogEntry, type CustomGraphicsConfig, type CustomGraphicsDetail } from '@moirai/shared';
import { useResourceEditorRoute } from '../../composables/useResourceEditorRoute';
import { customGraphicsThumbnailPollMs, customGraphicsThumbnailUrl, getCustomGraphics, listCustomGraphicsCatalog } from '../../custom-graphics';
import { duplicateResourceName } from '../../duplicate-resource-name';
import { errorMessage } from '../../error-message';
import LoadingState from '../LoadingState.vue';
import ResourceEmptyState from '../ResourceEmptyState.vue';
import TransientToast from '../TransientToast.vue';
import CustomGraphicsEditor from './CustomGraphicsEditor.vue';

const layers = ref<CustomGraphicsCatalogEntry[]>();
const route = useRoute();
const record = ref<CustomGraphicsDetail>();
const copy = ref<CustomGraphicsConfig>();
const loadingError = ref('');
const editorError = ref('');
const opening = ref(false);
const editing = ref(false);
const editor = ref<InstanceType<typeof CustomGraphicsEditor>>();
const toast = ref('');
const add = ref<HTMLButtonElement>();
const failedImages = ref(new Map<string, string>());
let opener: HTMLButtonElement | undefined;
let catalogRequest: AbortController | undefined;
let editorRequest: AbortController | undefined;
let poll: ReturnType<typeof setTimeout> | undefined;

/** Keep initial loading, empty results, and failed requests distinct. */
async function load(): Promise<void> {
	clearTimeout(poll);
	catalogRequest?.abort();
	const controller = new AbortController();
	catalogRequest = controller;
	loadingError.value = '';
	try {
		const result = await listCustomGraphicsCatalog(controller.signal);
		if (controller.signal.aborted) {
			return;
		}
		layers.value = result;
		if (result.some(layer => layer.thumbnail.state === 'pending')) {
			poll = setTimeout(load, customGraphicsThumbnailPollMs);
		}
	}
	catch (error) {
		if (!controller.signal.aborted) {
			loadingError.value = errorMessage(error);
		}
	}
}

/** Present the configured refresh interval in whole units without rounding. */
function refreshLabel(refresh: CustomGraphicsCatalogEntry['refresh']): string {
	if (refresh.mode === 'appearance') {
		return 'On appearance';
	}
	const seconds = refresh.seconds;
	if (seconds === 3_600) {
		return 'Every hour';
	}
	if (seconds % 60 === 0) {
		return seconds === 60 ? 'Every minute' : `Every ${seconds / 60} minutes`;
	}
	return `Every ${seconds} seconds`;
}

/** Open a new, saved, or duplicated draft after reading any required definition. */
async function open(layer?: CustomGraphicsCatalogEntry, duplicate = false): Promise<void> {
	editorRequest?.abort();
	const controller = new AbortController();
	editorRequest = controller;
	const path = route.path;
	const source = route.query.duplicate;
	opening.value = true;
	editorError.value = '';
	try {
		const detail = layer ? await getCustomGraphics(layer.id, controller.signal) : undefined;
		if (controller.signal.aborted || path !== route.path || source !== route.query.duplicate) {
			return;
		}
		record.value = duplicate ? undefined : detail;
		copy.value = duplicate && detail ? {
			...detail.config, name: duplicateResourceName(detail.name, layers.value ?? [], MAX_CUSTOM_GRAPHICS_NAME_LENGTH),
		} : undefined;
		// Give the modal a focus return point when the preview or another part of the tile was clicked.
		opener?.focus({ preventScroll: true });
		editing.value = true;
	}
	catch (error) {
		if (!controller.signal.aborted && path === route.path && source === route.query.duplicate) {
			editorError.value = errorMessage(error);
			editorRoute.finish();
		}
	}
	finally {
		if (editorRequest === controller) {
			editorRequest = undefined;
			opening.value = false;
		}
	}
}

/** Open the selected tile action and keep its button as the focus return point. */
function openTile(layer: CustomGraphicsCatalogEntry, event: MouseEvent, duplicate = false): void {
	const target = event.currentTarget as HTMLElement;
	const button = target instanceof HTMLButtonElement ? target : target.querySelector('button');
	opener = button ?? add.value;
	void editorRoute.navigate(layer, duplicate);
}

/** Open a fresh draft from the page header and retain the trigger for dismissal. */
function openNew(): void {
	opener = add.value;
	void editorRoute.navigate();
}

/** Restore focus to the original action or the new-layer button after removal. */
async function close(): Promise<void> {
	editing.value = false;
	editorRoute.finish();
	await nextTick();
	(opener?.isConnected ? opener : add.value)?.focus({ preventScroll: true });
	opener = undefined;
}

watch([() => route.path, () => route.query.duplicate], () => editorRequest?.abort());
const editorRoute = useResourceEditorRoute({
	basePath: () => '/graphics/custom-layers',
	resources: () => layers.value ?? [],
	ready: () => layers.value !== undefined,
	isOpen: () => editing.value,
	open,
	close: async () => {
		await editor.value?.close();
	},
	onMissing: () => {
		editorError.value = 'Custom Layer not found.';
		editorRoute.finish();
	},
});

/** Refresh the collection after a mutation and announce the confirmation. */
function changed(message: string): void {
	toast.value = message;
	void load();
}
onMounted(load);
onBeforeUnmount(() => {
	clearTimeout(poll);
	catalogRequest?.abort();
	editorRequest?.abort();
});
</script>

<template>
	<section class="custom-graphics-library" aria-label="Custom Layers">
		<Teleport defer to="#custom-graphics-header-actions">
			<button ref="add" type="button" class="button" :disabled="opening" @click="openNew"><Plus :size="20" aria-hidden="true" /> New Custom Layer</button>
		</Teleport>
		<LoadingState v-if="!layers && !loadingError" label="Loading Custom Layers…" />
		<p v-if="loadingError" class="notice error" role="alert">{{ loadingError }} <button type="button" class="button secondary" @click="load">Retry</button></p>
		<ResourceEmptyState v-if="layers?.length === 0 && !loadingError" compact title="No Custom Layers" description="Create a script that draws an overlay you can add to graphics presets.">
			<template #icon><Braces :size="24" aria-hidden="true" /></template>
		</ResourceEmptyState>
		<div v-if="layers?.length" class="graphics-gallery">
			<article v-for="layer in layers" :key="layer.id" class="panel graphics-preset-card custom-graphics-card" @click="openTile(layer, $event)">
				<div class="custom-graphics-thumbnail">
					<img
						v-if="layer.thumbnail.state === 'ready' && failedImages.get(layer.id) !== layer.thumbnail.revision"
						:key="layer.thumbnail.revision" :src="customGraphicsThumbnailUrl(layer.id, layer.thumbnail.revision)"
						:alt="'Preview of ' + layer.name" loading="lazy" decoding="async" @error="failedImages.set(layer.id, layer.thumbnail.revision)" />
					<span v-else-if="layer.thumbnail.state === 'pending'">Preparing preview…</span>
					<span v-else-if="layer.thumbnail.state === 'missing'">No preview</span>
					<span v-else>Preview unavailable</span>
				</div>
				<div class="graphics-preset-copy">
					<h2>{{ layer.name }}</h2>
					<div class="custom-graphics-badges">
						<span v-if="layer.hasHttpEndpoint">HTTP request</span>
						<span>{{ refreshLabel(layer.refresh) }}</span>
						<span>{{ layer.onFailure === 'hide' ? 'Hide on failure' : 'Keep last image' }}</span>
						<span v-if="layer.status === 'needs-credentials'" class="weather-source-attention">Needs credentials</span>
					</div>
				</div>
				<div class="form-actions">
					<button type="button" class="button" :aria-label="'Edit ' + layer.name" :aria-disabled="opening" @click.stop="openTile(layer, $event)"><Pencil :size="18" aria-hidden="true" />Edit</button>
					<button type="button" class="button secondary" :aria-label="'Duplicate ' + layer.name" :aria-disabled="opening" @click.stop="openTile(layer, $event, true)"><Copy :size="18" aria-hidden="true" />Duplicate</button>
				</div>
			</article>
		</div>
		<LoadingState v-if="opening" label="Opening Custom Layer…" />
		<p v-if="editorError" class="notice error" role="alert">{{ editorError }}</p>
		<CustomGraphicsEditor
			v-if="editing" ref="editor" :record="record" :copy="copy" :draft-identity="'new:' + String(route.query.duplicate ?? '')"
			@close="close" @changed="changed" @created="editorRoute.adopt"
		/>
		<TransientToast v-if="toast" :message="toast" @close="toast = ''" />
	</section>
</template>
