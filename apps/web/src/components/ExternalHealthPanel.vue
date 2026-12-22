<script setup lang="ts">
import { computed } from 'vue';
import { ArrowRight, RadioTower } from '@lucide/vue';
import { useExternalHealth } from '../composables/useExternalHealth';
import LoadingState from './LoadingState.vue';
import ExternalSourceDetails from './ExternalSourceDetails.vue';

const { sources, visible, error } = useExternalHealth();
const priority = { unavailable: 0, degraded: 1, unknown: 2, disabled: 3, available: 4 };
const ordered = computed(() => visible.value?.toSorted((a, b) => priority[a.state] - priority[b.state]));
const catalog = { path: '/schedules/programs', query: { type: 'external-media' } };
</script>
<template>
	<div class="section-heading">
		<div>
			<p class="eyebrow">Last known status</p>
			<h2>External source health</h2>
		</div>
		<RouterLink class="button secondary" :to="catalog">View Programs<ArrowRight :size="17" /></RouterLink>
	</div>
	<p v-if="error" class="notice error" role="alert">Could not refresh external sources. {{ error }}</p>
	<LoadingState v-if="!ordered && !error" label="Loading external sources…" />
	<div v-else-if="ordered?.length" class="list-panel">
		<RouterLink
			v-for="source in ordered" :key="source.programId" class="list-row"
			:to="{ path: catalog.path, query: { ...catalog.query, selected: source.programId } }">
			<span class="media-glyph"><RadioTower :size="18" /></span>
			<span class="grow"><strong>{{ source.name }}</strong><ExternalSourceDetails :source="source" /></span>
		</RouterLink>
	</div>
	<div v-else-if="!error" class="empty-state compact">
		<RadioTower :size="22" />
		<template v-if="sources?.length">
			<h3>No recent source health</h3>
			<p>Tune to a channel playing an External Media Program to see its status here.</p>
		</template>
		<template v-else>
			<h3>No external sources</h3>
			<p>Add an External Media Program to see its playback status here.</p>
		</template>
	</div>
</template>
