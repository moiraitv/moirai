<script setup lang="ts">
import { X, Trash2 } from '@lucide/vue';
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import ExternalSourceDetails from '../ExternalSourceDetails.vue';
import { programTypes, type ExternalSourceHealth, type SchedulingProgram } from '@moirai/shared';
import type { ProgramInspection } from '@moirai/shared/api-contracts';
import LoadingState from '../LoadingState.vue';
import ResourceUsage from '../ResourceUsage.vue';
import SimilarItemsPreview from './SimilarItemsPreview.vue';
import { programDetailComponent } from './program-inspector-registry';
import { programValueLabel } from './program-catalog';
const props = defineProps<{ sourceHealth?: ExternalSourceHealth | undefined; healthLoading: boolean; healthError?: string; inspection?: ProgramInspection | undefined; loading: boolean; loadError: string; modal: boolean; actionError?: string; deleting?: boolean }>();
const emit = defineEmits<{ close: []; select: [id: string]; delete: [program: SchedulingProgram]; refresh: []; retry: [] }>();
const route = useRoute();
const program = computed(() => props.inspection?.program);
const status = computed(() => props.inspection?.status);
const programs = computed(() => new Map(props.inspection?.relatedPrograms.map(entry => [entry.id, entry])));
const statuses = computed(() => new Map(props.inspection?.relatedStatuses.map(entry => [entry.programId, entry])));
</script>
<template>
	<aside v-modal-focus="{ active: modal, escape: () => emit('close') }" class="program-inspector" :role="modal ? 'dialog' : 'region'" :aria-modal="modal || undefined" aria-labelledby="program-inspector-title" @keydown.esc="!modal && emit('close')">
		<header><div><h2 id="program-inspector-title">{{ program?.name ?? 'Program details' }}</h2><span v-if="program" class="program-definition-badges"><span class="program-type-badge" :class="`type-${program.config.type}`">{{ programTypes[program.config.type] }}</span><span class="program-subtype-badge" :title="inspection?.definition">{{ inspection?.definition }}</span></span></div><button type="button" class="icon-button" aria-label="Close program inspector" @click="emit('close')"><X :size="20" /></button></header>
		<div class="program-inspector-content">
			<p v-if="actionError" class="notice error" role="alert">{{ actionError }}</p>
			<p v-if="loadError" class="notice error" role="alert">{{ loadError }} <button type="button" class="button secondary" @click="emit('retry')">Retry</button></p>
			<LoadingState v-if="loading && !program" label="Loading Program details…" />
			<template v-if="program">
				<p v-if="status" class="program-inspector-health">
					<span class="status-dot" :class="`health-${status.health}`"></span>
					<template v-if="program.config.type === 'external-media'">{{ status.sourceLabel }}</template>
					<template v-else>{{ programValueLabel(status.health) }} · {{ status.availableItemCount }}/{{ status.indexedItemCount }} available</template>
				</p>
				<template v-if="program.config.type === 'external-media' && (sourceHealth || healthLoading || healthError)">
					<h3>Last known source health</h3>
					<p v-if="healthError" class="notice error" role="alert">{{ healthError }}</p>
					<ExternalSourceDetails v-if="sourceHealth" :source="sourceHealth" />
					<LoadingState v-else-if="healthLoading" label="Loading source health…" />
				</template>
				<SimilarItemsPreview v-if="status && program.config.type !== 'external-media'" :class="{ 'program-sample-compact': ['similarity', 'theme'].includes(program.config.type) }" :items="status.previewItems" :heading="['similarity', 'theme'].includes(program.config.type) ? 'Sample matches' : program.config.type === 'sequence' ? 'Source preview' : 'Media preview'" :matching-count="status.matchingItemCount" :requested-count="status.requestedItemCount" :loading="Boolean(status.previewPending)" :message="status.health !== 'ready' ? status.sourceLabel : undefined" empty-message="No preview items available." />
				<component :is="programDetailComponent(program.config.type)" v-if="programDetailComponent(program.config.type)" :program="program" :programs="programs" :status="status" :statuses="program.config.type === 'sequence' ? statuses : undefined" @select="emit('select', $event)" @refresh="emit('refresh')" />
				<p v-else>{{ status?.sourceLabel ?? 'Open the editor to inspect this Program definition.' }}</p>
				<ResourceUsage kind="program" :resource-id="program.id" :revision="Date.parse(program.updatedAt)" inline />
				<p class="muted">Updated {{ new Date(program.updatedAt).toLocaleString() }}</p>
			</template>
		</div>
		<footer v-if="program"><RouterLink class="button" :to="{ path: `/schedules/programs/${program.id}`, query: route.query }">Edit Program</RouterLink><button type="button" class="icon-button danger-icon" aria-label="Delete Program" :disabled="deleting" @click="emit('delete', program)"><Trash2 :size="18" /></button></footer>
	</aside>
</template>
