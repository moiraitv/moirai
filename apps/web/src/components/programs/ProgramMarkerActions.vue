<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue';
import type { ProgramMarkerCounts } from '@moirai/shared';
import { api } from '../../api';
import { requestConfirmation } from '../../confirmation';
import { countLabel } from '../../count-label';
import { errorMessage } from '../../error-message';
import TransientToast from '../TransientToast.vue';

/** Check inexpensive queue status after admission before repeating a catalog count. */
const PROGRESS_CHECK_MS = 5_000;

const props = defineProps<{ programId: string; disabled: boolean; active: boolean }>();
const busy = ref<'refresh' | 'clear' | null>(null);
const counts = ref<ProgramMarkerCounts>();
const workingItems = ref(0);
const countsFailed = ref(false);
const message = ref('');
const error = ref('');
const lifetime = new AbortController();
let countRevision = 0;
let lastProgress = '';
let progressTimer: ReturnType<typeof setTimeout> | undefined;

/** Read the saved scope while the subsection is visible, ignoring superseded results. */
async function loadCounts(): Promise<boolean> {
	const revision = ++countRevision;
	countsFailed.value = false;
	try {
		const { workingItems: activeItems, ...result } = await api.programIntroCreditMarkerCounts(props.programId, lifetime.signal);
		if (revision === countRevision) {
			counts.value = result;
			workingItems.value = activeItems;
			return true;
		}
	}
	catch {
		if (revision === countRevision && !lifetime.signal.aborted) {
			countsFailed.value = true;
		}
	}
	return false;
}

/** Recount when the marker worker advances, avoiding a catalog read during an unchanged lookup. */
function checkProgressLater(): void {
	clearTimeout(progressTimer);
	if (!props.active || !workingItems.value || lifetime.signal.aborted) {
		return;
	}
	progressTimer = setTimeout(async () => {
		const activity = await api.backgroundActivity(lifetime.signal).catch(() => undefined);
		if (activity && props.active && workingItems.value && !busy.value && !lifetime.signal.aborted) {
			const marker = activity.markers;
			const progress = JSON.stringify([marker?.queuedCount, marker?.active?.item.id, marker?.active?.phase]);
			if (progress !== lastProgress && await loadCounts()) {
				lastProgress = progress;
			}
		}
		checkProgressLater();
	}, PROGRESS_CHECK_MS);
}

/** Queue missing markers or clear the saved Program's shared cache. */
async function run(action: 'refresh' | 'clear'): Promise<void> {
	if (busy.value || props.disabled) {
		return;
	}
	busy.value = action;
	message.value = '';
	error.value = '';
	countRevision++;

	try {
		if (action === 'clear') {
			const { clearedItems, ...result } = await api.clearProgramIntroCreditMarkers(props.programId);
			counts.value = result;
			workingItems.value = 0;
			message.value = clearedItems ? `Cleared cached markers for ${countLabel(clearedItems, 'item')}.` : 'Marker cache is clear.';
		}
		else {
			const { queuedItems, alreadyQueuedItems, workingItems: activeItems, ...result } = await api.refreshProgramIntroCreditMarkers(props.programId);
			counts.value = result;
			workingItems.value = activeItems;
			lastProgress = '';
			if (queuedItems) {
				message.value = `Queued marker refresh for ${countLabel(queuedItems, 'item')}.`;
			}
			else if (alreadyQueuedItems) {
				message.value = `Marker work is already queued for ${countLabel(alreadyQueuedItems, 'item')}.`;
			}
			else {
				message.value = result.populatedItems ? 'All eligible items have current marker results.' : 'No eligible items found in this Program.';
			}
		}
		countsFailed.value = false;
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
	finally {
		busy.value = null;
		checkProgressLater();
		if (!counts.value && props.active) {
			void loadCounts();
		}
	}
}

/** Confirm a cache clear that also affects other Programs using the same media. */
async function confirmClear(): Promise<void> {
	if (await requestConfirmation({
		key: `clear-program-markers:${props.programId}`,
		title: 'Clear Marker Cache?',
		message: 'Clear cached intro and credit markers for items in this saved Program? The cache is shared with other Programs that use those items.',
		confirmLabel: 'Clear Cache',
		destructive: true,
	})) {
		await run('clear');
	}
}

watch(() => props.active, (active) => {
	if (active && !busy.value) {
		lastProgress = '';
		void loadCounts();
	}
	checkProgressLater();
}, { immediate: true });
watch(workingItems, checkProgressLater);
onUnmounted(() => {
	lifetime.abort();
	clearTimeout(progressTimer);
});
</script>

<template>
	<div class="program-marker-actions">
		<div class="program-marker-buttons" :aria-busy="Boolean(busy)">
			<small v-if="counts" class="program-marker-counts" aria-live="polite" title="Populated items have current results for both marker types, including confirmed misses.">
				<span v-if="workingItems" class="loading-spinner" aria-hidden="true"></span>
				<span>{{ counts.populatedItems.toLocaleString() }} populated · {{ counts.missingItems.toLocaleString() }} missing</span>
				<span v-if="workingItems" class="sr-only">{{ countLabel(workingItems, 'item') }} queued or running.</span>
			</small>
			<small v-else-if="countsFailed" role="alert">Marker counts unavailable.</small>
			<small v-else role="status">Loading marker counts…</small>
			<button type="button" class="button secondary compact" :disabled="disabled || Boolean(busy)" title="Queue missing markers for the saved Program" @click="run('refresh')">
				{{ busy === 'refresh' ? 'Queuing…' : 'Update Missing' }}
			</button>
			<button type="button" class="button secondary compact" :disabled="disabled || Boolean(busy)" @click="confirmClear">
				{{ busy === 'clear' ? 'Clearing…' : 'Clear Cache' }}
			</button>
		</div>
		<p v-if="error" class="notice error" role="alert">{{ error }}</p>
		<TransientToast v-if="message" :message="message" @close="message = ''" />
	</div>
</template>
