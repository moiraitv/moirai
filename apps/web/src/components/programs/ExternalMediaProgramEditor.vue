<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { DIRECT_EXTERNAL_RESOLVER_ID, MAX_MEDIA_DURATION_MILLISECONDS, parseExternalMediaUrl, type ExternalMediaSourceType, type ExternalResolverSummary } from '@moirai/shared';
import { api } from '../../api';
import { errorMessage } from '../../error-message';
import { externalMediaTypes } from './program-catalog';

const sourceType = defineModel<ExternalMediaSourceType>('sourceType', { required: true });
const resolverId = defineModel<string>('resolverId', { required: true });
const resolvers = ref<ExternalResolverSummary[]>();
const resolverError = ref('');
const sourceUrl = defineModel<string>('sourceUrl', { required: true });
const durationSeconds = defineModel<number>('durationSeconds', { required: true });
const probing = defineModel<boolean>('probing', { required: true });
const props = defineProps<{ programId: string | null; savedSourceUrl: string; savedSourceType: ExternalMediaSourceType | undefined; disabled: boolean }>();
const error = ref('');
const urlError = computed(() => sourceUrl.value.trim() && parseExternalMediaUrl(sourceUrl.value.trim(), sourceType.value).error);
let request: AbortController | undefined;

/** Discard stale results if the source or duration changes while FFprobe runs. */
function cancelProbe(): void {
	request?.abort();
	request = undefined;
	probing.value = false;
	error.value = '';
}
watch([sourceUrl, sourceType, durationSeconds, () => props.programId], cancelProbe);
onBeforeUnmount(cancelProbe);

/** Keep Direct URL usable while the additional choices load. */
async function loadResolvers(): Promise<void> {
	resolverError.value = '';
	try {
		resolvers.value = await api.externalResolvers();
	}
	catch (cause) {
		resolverError.value = errorMessage(cause);
	}
}
watch(sourceType, type => {
	if (type === 'hls-live' && !resolvers.value) {
		void loadResolvers();
	}
}, { immediate: true });

/** Use the detected duration as the editable schedule length. */
async function detect(): Promise<void> {
	cancelProbe();
	const url = sourceUrl.value.trim();
	if (!url) {
		return;
	}
	const input = props.programId && props.savedSourceType === 'http-file' && url === props.savedSourceUrl
		? { programId: props.programId } : { sourceUrl: url };
	const controller = new AbortController();
	request = controller;
	probing.value = true;
	try {
		const result = await api.detectExternalMediaDuration(input, controller.signal);
		if (request === controller) {
			durationSeconds.value = result.durationMs / 1_000;
		}
	}
	catch (cause) {
		if (request === controller) {
			error.value = errorMessage(cause);
		}
	}
	finally {
		if (request === controller) {
			request = undefined;
			probing.value = false;
		}
	}
}
</script>

<template>
	<section class="program-editor-section external-media-editor">
		<div class="program-section-heading">
			<span>1</span>
			<div class="program-section-heading-copy">
				<strong>External source</strong>
				<p class="program-section-description">Choose a source type and enter its URL.</p>
			</div>
		</div>
		<label><span>Source type</span>
			<select v-model="sourceType" :disabled="disabled">
				<option v-for="(label, type) in externalMediaTypes" :key="type" :value="type">{{ label }}</option>
			</select>
		</label>
		<p v-if="savedSourceType && sourceType !== savedSourceType" role="status">
			Saving switches the source on affected channels and applies their saved schedule changes. Playback may briefly stop.
		</p>
		<template v-if="sourceType === 'hls-live'">
			<label><span>Resolver</span>
				<select v-model="resolverId" :disabled="disabled || !resolvers">
					<option value="">Direct URL</option>
					<option v-if="resolverId && resolverId !== DIRECT_EXTERNAL_RESOLVER_ID && !resolvers?.some(entry => entry.id === resolverId)" :value="resolverId">
						{{ resolvers ? 'Selected resolver unavailable' : 'Loading selected resolver…' }}
					</option>
					<option v-for="entry in resolvers?.filter(entry => !entry.isBuiltin)" :key="entry.id" :value="entry.id" :disabled="!entry.enabled && entry.id !== resolverId">
						{{ entry.name }}{{ entry.enabled ? '' : ' (disabled)' }}
					</option>
				</select>
			</label>
			<p v-if="resolverError" class="error" role="alert">{{ resolverError }} <button class="button secondary" type="button" @click="loadResolvers">Retry</button></p>
		</template>
		<label><span>Source URL</span>
			<input
				v-model="sourceUrl" type="text" inputmode="url" maxlength="4096"
				:placeholder="sourceType === 'rtsp-live' ? 'rtsp://camera.example/stream' : 'https://media.example/video'"
				:aria-invalid="Boolean(urlError)" :aria-describedby="urlError ? 'external-source-url-error' : undefined"
				:disabled="disabled" autocomplete="off" autocapitalize="none" spellcheck="false" />
		</label>
		<p v-if="urlError" id="external-source-url-error" class="error">{{ urlError }}</p>
		<p v-if="programId && !savedSourceUrl" role="status">Enter the source URL to restore playback.</p>
		<div v-if="sourceType === 'http-file'" class="external-media-duration">
			<label><span>Duration (seconds)</span>
				<input
					:value="durationSeconds || ''" type="number" min="0.001" step="0.001"
					:max="MAX_MEDIA_DURATION_MILLISECONDS / 1000" :disabled="disabled"
					@input="durationSeconds = ($event.target as HTMLInputElement).valueAsNumber || 0" />
			</label>
			<button type="button" class="button secondary" :disabled="disabled || probing || !sourceUrl.trim() || Boolean(urlError)" @click="detect">
				{{ probing ? 'Detecting…' : 'Detect duration' }}
			</button>
		</div>
		<p v-else>The feed runs until the schedule hands off to the next Program.</p>
		<p v-if="error" class="error" role="alert">{{ error }}</p>
	</section>
</template>
