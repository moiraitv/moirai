<script setup lang="ts">
import { Scissors } from '@lucide/vue';
import { computed, onMounted, ref, watch } from 'vue';
import type { IntroCreditMarkerSettings } from '@moirai/shared';
import { api } from '../api';
import { errorMessage } from '../error-message';
import LoadingState from './LoadingState.vue';
import PageHelpButton from './PageHelpButton.vue';

const emit = defineEmits<{ dirty: [boolean]; saving: [boolean]; saved: [string] }>();
const saved = ref<IntroCreditMarkerSettings>();
const enabled = ref(true);
const key = ref('');
const remove = ref(false);
const busy = ref(false);
const loadError = ref('');
const saveError = ref('');
const dirty = computed(() => Boolean(saved.value && (enabled.value !== saved.value.theIntroDbEnabled || key.value.trim() || remove.value)));
watch(dirty, value => emit('dirty', value));
watch(busy, value => emit('saving', value));

/** Synchronize the draft with the acknowledged server state without reading back its credential. */
function reset(value = saved.value): void {
	saved.value = value;
	enabled.value = value?.theIntroDbEnabled ?? true;
	key.value = '';
	remove.value = false;
	saveError.value = '';
}

/** Read the current source settings before rendering editable fields. */
async function load(): Promise<void> {
	loadError.value = '';
	try {
		reset(await api.introCreditMarkerSettings());
	}
	catch (error) {
		loadError.value = errorMessage(error);
	}
}

/** Save the draft with an explicit credential removal when requested. */
async function save(): Promise<void> {
	if (!dirty.value || busy.value) {
		return;
	}
	busy.value = true;
	saveError.value = '';
	try {
		reset(await api.saveIntroCreditMarkerSettings({
			theIntroDbEnabled: enabled.value,
			...(remove.value ? { apiKey: null } : key.value.trim() ? { apiKey: key.value.trim() } : {}),
		}));
		emit('saved', 'Intro and credit marker settings saved.');
	}
	catch (error) {
		saveError.value = errorMessage(error);
	}
	finally {
		busy.value = false;
	}
}

onMounted(load);
</script>

<template>
	<section class="panel intro-credit-marker-panel" aria-labelledby="intro-credit-marker-heading">
		<header class="settings-card-heading">
			<span class="settings-card-icon"><Scissors :size="24" aria-hidden="true" /></span>
			<div>
				<div class="settings-card-title">
					<h2 id="intro-credit-marker-heading">Intro/Credit Markers</h2>
					<PageHelpButton label="Intro/Credit Markers" topic-id="settings.data-sources#intro-credit-markers" />
				</div>
				<p>IntroDB.app is checked first and requires no key.</p>
			</div>
		</header>
		<p v-if="loadError" class="notice error" role="alert">{{ loadError }} <button type="button" class="button secondary" @click="load">Retry</button></p>
		<LoadingState v-else-if="!saved" label="Loading marker sources…" />
		<form v-else class="form-grid marker-settings-form" @submit.prevent="save">
			<div>
				<label class="settings-toggle">
					<input v-model="enabled" type="checkbox" :disabled="busy" />
					<span>Use TheIntroDB.org as a fallback</span>
				</label>
				<p class="field-hint">For eligible private, personal libraries. Commercial and centralized shared use require a separate agreement.</p>
			</div>
			<label>
				<span>TheIntroDB.org API key</span>
				<input
					v-model="key" type="password" autocomplete="new-password" maxlength="512" :disabled="busy || remove"
					:placeholder="saved.hasApiKey ? 'Key saved' : 'Optional for higher lookup limits'" />
			</label>
			<label v-if="saved.hasApiKey" class="settings-toggle">
				<input v-model="remove" type="checkbox" :disabled="busy" />
				<span>Remove saved API key</span>
			</label>
			<p v-if="saveError" class="notice error" role="alert">{{ saveError }}</p>
			<div class="form-actions"><button class="button primary" type="submit" :disabled="!dirty || busy">Save</button></div>
		</form>
	</section>
</template>
