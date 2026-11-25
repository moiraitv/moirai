<script setup lang="ts">
import { Braces, Plus } from '@lucide/vue';
import { nextTick, onMounted, ref } from 'vue';
import type { CustomGraphicsDetail, CustomGraphicsSummary } from '@moirai/shared';
import { getCustomGraphics, listCustomGraphics } from '../../custom-graphics';
import { errorMessage } from '../../error-message';
import LoadingState from '../LoadingState.vue';
import ResourceEmptyState from '../ResourceEmptyState.vue';
import TransientToast from '../TransientToast.vue';
import CustomGraphicsEditor from './CustomGraphicsEditor.vue';

const layers = ref<CustomGraphicsSummary[]>();
const record = ref<CustomGraphicsDetail>();
const loadingError = ref('');
const editorError = ref('');
const opening = ref(false);
const editing = ref(false);
const toast = ref('');
const add = ref<HTMLButtonElement>();
let opener: HTMLElement | null = null;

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

/** Open a new draft or fetch the redacted details for an existing layer. */
async function open(layer?: CustomGraphicsSummary): Promise<void> {
	opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	opening.value = true;
	editorError.value = '';
	try {
		record.value = layer ? await getCustomGraphics(layer.id) : undefined;
		editing.value = true;
	}
	catch (error) {
		editorError.value = errorMessage(error);
	}
	finally {
		opening.value = false;
	}
}

/** Restore focus to the original action or the new-layer button after removal. */
async function close(): Promise<void> {
	editing.value = false;
	await nextTick();
	(opener?.isConnected ? opener : add.value)?.focus();
}

/** Refresh the collection after a mutation and announce the confirmation. */
function changed(message: string): void {
	toast.value = message;
	void load();
}
onMounted(load);
</script>

<template>
	<section class="panel custom-graphics-library" aria-label="Custom Layers">
		<div class="custom-graphics-library-actions">
			<button ref="add" type="button" class="button" :disabled="opening" @click="open()"><Plus :size="18" aria-hidden="true" /> New Custom Layer</button>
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
				<button type="button" class="button secondary" :aria-label="'Edit ' + layer.name" :disabled="opening" @click="open(layer)">Edit</button>
			</li>
		</ul>
		<LoadingState v-if="opening" label="Opening Custom Layer…" />
		<p v-if="editorError" class="notice error" role="alert">{{ editorError }}</p>
		<CustomGraphicsEditor v-if="editing" :record="record" @close="close" @changed="changed" />
		<TransientToast v-if="toast" :message="toast" @close="toast = ''" />
	</section>
</template>
