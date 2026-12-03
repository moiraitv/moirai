<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import type { IntroCreditMarkerRefresh, MediaIntroCreditMarkers } from '@moirai/shared';
import { api } from '../api';
import { errorMessage } from '../error-message';
import LoadingState from './LoadingState.vue';
import MediaMarkerTimeline from './MediaMarkerTimeline.vue';
import TransientToast from './TransientToast.vue';

const props = defineProps<{ mediaId: string }>();
const open = ref(false);
const markers = ref<MediaIntroCreditMarkers | null>(null);
const clearing = ref(false);
const starting = ref(false);
const readError = ref('');
const error = ref('');
const message = ref('');
const refresh = computed(() => markers.value?.refresh);
const refreshing = computed(() => refresh.value?.status === 'queued' || refresh.value?.status === 'running');
let pendingId: string | undefined;
let acknowledgedId: string | undefined;
let read: AbortController | undefined;
let poll: ReturnType<typeof setTimeout> | undefined;

/** Stop reads when hidden, cleared, or superseded by another read. */
function stopReading(): void {
	clearTimeout(poll);
	read?.abort();
	read = undefined;
}

/** Show a terminal outcome once per observed refresh and keep failures in context. */
function showOutcome(result: IntroCreditMarkerRefresh): void {
	if (result.id === acknowledgedId) {
		return;
	}
	acknowledgedId = result.id;
	if (result.status === 'complete' && result.id === pendingId) {
		message.value = 'Intro and credit markers refreshed.';
	}
	else if (result.status === 'partial' || result.status === 'failed') {
		error.value = result.status === 'partial' ? 'Some markers could not be refreshed.' : 'Markers could not be refreshed.';
	}
	else if (result.status === 'cancelled' && result.id === pendingId) {
		error.value = 'Marker refresh was cancelled.';
	}
}

/** Refresh the cache snapshot and poll only while this disclosure is open and work is active. */
async function load(): Promise<void> {
	stopReading();
	const request = new AbortController();
	read = request;
	readError.value = '';
	try {
		const snapshot = await api.mediaIntroCreditMarkers(props.mediaId, request.signal);
		if (request.signal.aborted) {
			return;
		}

		markers.value = snapshot;
		if (refreshing.value && snapshot.refresh) {
			pendingId = snapshot.refresh.id;
			poll = setTimeout(() => void load(), 2_000);
			return;
		}
		if (snapshot.refresh) {
			showOutcome(snapshot.refresh);
		}
		else if (pendingId) {
			error.value = 'Marker refresh status is no longer available.';
		}
		pendingId = undefined;
	}
	catch (cause) {
		if (!request.signal.aborted) {
			readError.value = errorMessage(cause);
		}
	}
}

/** Reload each time Advanced opens and halt polling when it closes. */
function toggle(event: Event): void {
	open.value = (event.currentTarget as HTMLDetailsElement).open;
	if (open.value && !starting.value && !clearing.value) {
		void load();
	}
	else {
		stopReading();
	}
}

/** Queue a forced refresh without removing the currently displayed ranges. */
async function startRefresh(): Promise<void> {
	const previous = markers.value;
	if (!previous?.canRefresh || starting.value || clearing.value || refreshing.value) {
		return;
	}
	stopReading();
	starting.value = true;
	error.value = '';
	message.value = '';
	try {
		const { id } = await api.refreshMediaIntroCreditMarkers(props.mediaId);
		pendingId = id;
		markers.value = { ...previous, refresh: { id, status: 'queued' } };
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
	finally {
		starting.value = false;
		if (open.value && pendingId) {
			void load();
		}
	}
}

/** Clear generated markers and let a later schedule generation resolve them again. */
async function clear(): Promise<void> {
	stopReading();
	clearing.value = true;
	error.value = '';
	message.value = '';
	try {
		await api.clearMediaIntroCreditMarkers(props.mediaId);
		readError.value = '';
		acknowledgedId = refresh.value?.id;
		pendingId = undefined;
		if (markers.value) {
			markers.value = { ...markers.value, intro: null, credits: null, introSource: null, creditsSource: null, refresh: null };
		}
		message.value = 'Cached intro and credit markers cleared.';
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
	finally {
		clearing.value = false;
		if (open.value && (!markers.value || refreshing.value)) {
			void load();
		}
	}
}

onBeforeUnmount(() => {
	open.value = false;
	stopReading();
});
</script>

<template>
	<details class="media-marker-cache" @toggle="toggle">
		<summary>Advanced</summary>
		<LoadingState v-if="open && !markers && !readError" label="Loading cached markers…" />
		<p v-if="readError" class="notice error" role="alert">{{ readError }} <button class="button secondary" type="button" @click="load">Retry</button></p>
		<MediaMarkerTimeline v-if="markers?.durationSeconds" :markers="markers" :duration="markers.durationSeconds" />
		<p v-else-if="markers" class="field-hint">Duration unavailable for the marker timeline.</p>
		<p v-if="markers?.durationSeconds && !markers.canRefresh" class="field-hint">Marker refresh is unavailable for this item.</p>
		<div class="media-marker-actions">
			<button class="button secondary" type="button" :disabled="!markers?.canRefresh || starting || clearing || refreshing" @click="startRefresh">Refresh markers</button>
			<button class="button secondary" type="button" :disabled="clearing || starting" @click="clear">Clear cached intro and credit markers</button>
		</div>
		<p v-if="starting || refreshing" role="status" class="field-hint media-marker-feedback media-marker-progress">
			<span class="loading-spinner" aria-hidden="true"></span>
			<span>{{ starting || refresh?.status === 'queued' ? 'Marker refresh queued…' : 'Refreshing markers…' }}</span>
		</p>
		<p v-if="error" class="notice error media-marker-feedback" role="alert">{{ error }}</p>
		<TransientToast v-if="message" :message="message" @close="message = ''" />
	</details>
</template>
