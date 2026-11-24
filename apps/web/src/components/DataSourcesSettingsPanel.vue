<script setup lang="ts">
import { CloudSun, Plus } from '@lucide/vue';
import { nextTick, onMounted, ref } from 'vue';
import type { WeatherSourceDetail, WeatherSourceSummary } from '@moirai/shared';
import { errorMessage } from '../error-message';
import { getWeatherSource, listWeatherSources, weatherSourceTypes } from '../weather-sources';
import LoadingState from './LoadingState.vue';
import PageHelpButton from './PageHelpButton.vue';
import ResourceEmptyState from './ResourceEmptyState.vue';
import WeatherSourceEditor from './WeatherSourceEditor.vue';

const emit = defineEmits<{ dirty: [boolean]; saving: [boolean]; attention: [boolean]; saved: [string] }>();
const entries = ref<WeatherSourceSummary[]>();
const selected = ref<WeatherSourceDetail>();
const editing = ref(false);
const opening = ref(false);
const loadError = ref('');
const add = ref<HTMLButtonElement>();
let opener: HTMLElement | null = null;

/** Read the source list before showing an empty state. */
async function load(): Promise<void> {
	loadError.value = '';
	try {
		const loaded = await listWeatherSources();
		entries.value = loaded;
		emit('attention', loaded.some(source => source.status === 'needs-credentials'));
	}
	catch (error) {
		loadError.value = errorMessage(error);
		emit('attention', true);
	}
}

/** Fetch the selected source's configuration or open a new draft. */
async function edit(entry?: WeatherSourceSummary): Promise<void> {
	opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	opening.value = true;
	loadError.value = '';
	try {
		selected.value = entry ? await getWeatherSource(entry.id) : undefined;
		editing.value = true;
	}
	catch (error) {
		loadError.value = errorMessage(error);
	}
	finally {
		opening.value = false;
	}
}

/** Return focus to the action that opened the editor, or New Source after deletion. */
async function close(): Promise<void> {
	editing.value = false;
	selected.value = undefined;
	emit('dirty', false);
	emit('saving', false);
	await nextTick();
	(opener?.isConnected ? opener : add.value)?.focus();
}

/** Refresh status indicators after an acknowledged mutation. */
function changed(message: string): void {
	emit('saved', message);
	void load();
}

onMounted(load);
</script>

<template>
	<section class="panel weather-source-panel" aria-labelledby="weather-settings-heading">
		<header class="settings-card-heading weather-list-heading">
			<span class="settings-card-icon"><CloudSun :size="24" aria-hidden="true" /></span>
			<div class="settings-card-title">
				<h2 id="weather-settings-heading">Weather Sources</h2>
				<PageHelpButton label="Weather Sources" topic-id="settings.data-sources#weather-sources" />
			</div>
			<button ref="add" type="button" class="button" :disabled="opening" @click="edit()"><Plus :size="18" aria-hidden="true" />New Weather Source</button>
		</header>
		<p v-if="loadError" class="notice error" role="alert">{{ loadError }} <button type="button" class="button secondary" @click="load">Retry</button></p>
		<LoadingState v-if="!entries && !loadError" label="Loading weather sources…" />
		<ResourceEmptyState v-else-if="entries?.length === 0 && !loadError" compact :heading-level="3" title="No weather sources" description="Add a source to use its weather in Graphics.">
			<template #icon><CloudSun :size="24" /></template>
		</ResourceEmptyState>
		<ul v-if="entries?.length" class="weather-source-list">
			<li v-for="entry in entries" :key="entry.id">
				<div>
					<h3>{{ entry.name }}</h3>
					<p>{{ weatherSourceTypes[entry.type].title }}<span v-if="entry.status === 'needs-credentials'" class="weather-source-attention"> · Needs credentials</span></p>
				</div>
				<button type="button" class="button secondary" :aria-label="'Edit ' + entry.name" :disabled="opening" @click="edit(entry)">Edit</button>
			</li>
		</ul>
		<LoadingState v-if="opening" label="Opening weather source…" />
		<WeatherSourceEditor v-if="editing" :source="selected" @close="close" @changed="changed" @busy="emit('saving', $event)" @dirty="emit('dirty', $event)" />
	</section>
</template>
