<script setup lang="ts">
import { Braces, Copy, Plus } from '@lucide/vue';
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { MAX_CUSTOM_GRAPHICS_NAME_LENGTH, type CustomGraphicsConfig, type CustomGraphicsDetail, type CustomGraphicsSummary } from '@moirai/shared';
import { useResourceEditorRoute } from '../../composables/useResourceEditorRoute';
import { getCustomGraphics, listCustomGraphics } from '../../custom-graphics';
import { duplicateResourceName } from '../../duplicate-resource-name';
import { errorMessage } from '../../error-message';
import LoadingState from '../LoadingState.vue';
import ResourceEmptyState from '../ResourceEmptyState.vue';
import TransientToast from '../TransientToast.vue';
import CustomGraphicsEditor from './CustomGraphicsEditor.vue';

const layers = ref<CustomGraphicsSummary[]>();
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
let opener: HTMLButtonElement | undefined;
let editorRequest: AbortController | undefined;

/** Keep initial loading, empty results, and failed requests distinct. */
async function load(): Promise<void> {
	loadingError.value = '';
	try {
		layers.value = await listCustomGraphics();
	}
	catch (error) {
		loadingError.value = errorMessage(error);
	}
}

/** Open a new, saved, or duplicated draft after reading any required definition. */
async function open(layer?: CustomGraphicsSummary, duplicate = false): Promise<void> {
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
		// Give the modal the action that opened it as a focus return point.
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

/** Open the selected layer action and keep its button as the focus return point. */
function openAction(layer: CustomGraphicsSummary, event: MouseEvent, duplicate = false): void {
	opener = event.currentTarget as HTMLButtonElement;
	void editorRoute.navigate(layer, duplicate);
}

/** Open a fresh draft from the collection and retain the trigger for dismissal. */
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
	editorRequest?.abort();
});
</script>

<template>
	<section class="panel custom-graphics-library" aria-label="Custom Layers">
		<div class="custom-graphics-library-actions">
			<button ref="add" type="button" class="button" :disabled="opening" @click="openNew"><Plus :size="18" aria-hidden="true" /> New Custom Layer</button>
		</div>
		<LoadingState v-if="!layers && !loadingError" label="Loading Custom Layers…" />
		<p v-if="loadingError" class="notice error" role="alert">{{ loadingError }} <button type="button" class="button secondary" @click="load">Retry</button></p>
		<ResourceEmptyState v-if="layers?.length === 0 && !loadingError" compact title="No Custom Layers" description="Create a script that draws an overlay you can add to graphics presets.">
			<template #icon><Braces :size="24" aria-hidden="true" /></template>
		</ResourceEmptyState>
		<ul v-if="layers?.length" class="weather-source-list">
			<li v-for="layer in layers" :key="layer.id">
				<div>
					<h3>{{ layer.name }}</h3>
					<p v-if="layer.status === 'needs-credentials'" class="weather-source-attention">Needs credentials</p>
				</div>
				<div class="form-actions">
					<button type="button" class="button secondary" :aria-label="'Edit ' + layer.name" :disabled="opening" @click="openAction(layer, $event)">Edit</button>
					<button type="button" class="button secondary" :aria-label="'Duplicate ' + layer.name" :disabled="opening" @click="openAction(layer, $event, true)"><Copy :size="18" aria-hidden="true" />Duplicate</button>
				</div>
			</li>
		</ul>
		<LoadingState v-if="opening" label="Opening Custom Layer…" />
		<p v-if="editorError" class="notice error" role="alert">{{ editorError }}</p>
		<CustomGraphicsEditor
			v-if="editing" ref="editor" :record="record" :copy="copy" :draft-identity="'new:' + String(route.query.duplicate ?? '')"
			@close="close" @changed="changed" @created="editorRoute.adopt"
		/>
		<TransientToast v-if="toast" :message="toast" @close="toast = ''" />
	</section>
</template>
