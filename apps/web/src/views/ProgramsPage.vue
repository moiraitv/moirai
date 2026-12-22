<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { Plus, ListOrdered } from '@lucide/vue';
import { catalogPageSlice, type SchedulingProgram } from '@moirai/shared';
import { programCatalogQuerySchema } from '@moirai/shared/api-contracts';
import { useRoute, useRouter } from 'vue-router';
import { catalogPageRequest, defaultCatalogPageSize } from '../catalog-pagination';
import CatalogPagination from '../components/CatalogPagination.vue';
import PageHeader from '../components/PageHeader.vue';
import LoadingState from '../components/LoadingState.vue';
import ResourceEmptyState from '../components/ResourceEmptyState.vue';
import ProgramEditor from '../components/programs/ProgramEditor.vue';
import ProgramCatalogToolbar from '../components/programs/ProgramCatalogToolbar.vue';
import ProgramCatalogList from '../components/programs/ProgramCatalogList.vue';
import ProgramInspector from '../components/programs/ProgramInspector.vue';
import { confirmProgramDeletion } from '../components/programs/program-resource-actions';
import { useExternalHealth } from '../composables/useExternalHealth';
import { useProgramCatalog } from '../components/programs/use-program-catalog';
import { useCatalogWorkspaceStyle } from '../composables/useCatalogWorkspaceStyle';
import { errorMessage } from '../error-message';

const props = withDefaults(defineProps<{ embedded?: boolean; programId?: string | null }>(), { embedded: false, programId: null });
const emit = defineEmits<{ close: []; saved: [programId: string] }>();
const route = useRoute();
const router = useRouter();
const error = ref('');
const deleting = ref(false);
const workspace = ref<HTMLElement>();
const workspaceStyle = useCatalogWorkspaceStyle(workspace);
const list = ref<InstanceType<typeof ProgramCatalogList>>();
const editorOpen = computed(() => props.embedded ? Boolean(props.programId) : route.params.id !== undefined);
const modal = ref(window.matchMedia('(max-width: 1220px)').matches);
const media = window.matchMedia('(max-width: 1220px)');
const filters = computed(() => ({
	q: queryText('q'), type: programCatalogQuerySchema.shape.type.safeParse(queryText('type')).data,
	subtype: programCatalogQuerySchema.shape.subtype.safeParse(queryText('subtype')).data,
	usage: programCatalogQuerySchema.shape.usage.safeParse(queryText('usage')).data,
	sort: programCatalogQuerySchema.shape.sort.safeParse(queryText('sort')).data,
}));
const selectedId = computed(() => queryText('selected'));
const inspectionId = computed(() => !props.embedded && !editorOpen.value ? selectedId.value : '');
const { page, pageLoading, pageMatchesQuery, queryLoading, pageError, inspection, inspectionLoading, inspectionError, loadPage, loadInspection, refresh } = useProgramCatalog({
	enabled: () => !props.embedded,
	query: () => ({ ...filters.value, ...catalogPageRequest(queryText('page'), queryText('pageSize')) }),
	inspectionId: () => inspectionId.value,
	onMissingInspection: id => {
		if (selectedId.value === id) {
			updateQuery({ selected: null }, true);
		}
	},
});
const { byId: sourceHealth, error: healthError, sources } = useExternalHealth(() => !props.embedded && !editorOpen.value
	&& (Boolean(page.value?.entries.some(entry => entry.type === 'external-media')) || inspection.value?.program.config.type === 'external-media'));
const healthLoading = computed(() => !sources.value && !healthError.value);
const pagination = computed(() => {
	const info = page.value?.pagination;
	return info && catalogPageSlice(info.totalEntries, info.page, info.pageSize);
});
/** Read only scalar query values from shared router state. */
function queryText(key: string): string {
	const value = route.query[key];
	return typeof value === 'string' ? value : '';
}
/** Merge catalog controls and inspector selection into the current route. */
function updateQuery(update: Record<string, string | null>, replace = false): void {
	const query = { ...route.query, ...update };
	for (const key of Object.keys(update)) {
		if (!query[key] || (['type', 'subtype', 'usage'].includes(key) && query[key] === 'all')) {
			delete query[key];
		}
	}
	void router[replace ? 'replace' : 'push']({ query });
}
/** Apply search, filters, or sorting from the first page of the matching catalog. */
function updateFilters(update: Record<string, string | null>, replace = false): void {
	updateQuery({ ...update, page: null }, replace);
}
/** Select a Program without changing the full-editor route contract. */
function selectProgram(id: string): void {
	updateQuery({ selected: id });
}
/** Dismiss inspection and restore a virtualized selection's keyboard target. */
async function closeInspector(): Promise<void> {
	const id = selectedId.value;
	await router.push({ query: { ...route.query, selected: undefined } });
	await nextTick();
	if (list.value) {
		await list.value.focusProgram(id);
	}
	else {
		document.querySelector<HTMLInputElement>('.program-management-toolbar input')?.focus();
	}
}
/** Keep modal semantics aligned with the CSS presentation breakpoint. */
function updateViewport(): void {
	modal.value = media.matches;
}
/** Confirm permanent program deletion from either catalog or inspection. */
async function deleteProgram(program: Pick<SchedulingProgram, 'id' | 'name'>): Promise<void> {
	if (deleting.value) {
		return;
	}
	deleting.value = true;
	error.value = '';
	try {
		if (await confirmProgramDeletion(program)) {
			await loadPage();
			if (selectedId.value === program.id) {
				await closeInspector();
			}
		}
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
	finally {
		deleting.value = false;
	}
}
onMounted(() => {
	media.addEventListener('change', updateViewport);
});
onUnmounted(() => {
	media.removeEventListener('change', updateViewport);
});
</script>

<template>
	<section class="programs-page">
		<PageHeader v-if="!embedded" eyebrow="Reusable content rules" title="Programs" description="Programs define how eligible media is selected and arranged. Reuse them across multiple schedules and channels.">
			<RouterLink class="button programs-primary-button" :to="{ path: '/schedules/programs/new', query: route.query }"><Plus :size="18" />New Program</RouterLink>
		</PageHeader>
		<p v-if="!embedded && error" class="notice error" role="alert">{{ error }}</p>
		<div v-if="!embedded" ref="workspace" class="program-management catalog-workspace" :style="workspaceStyle">
			<section class="program-management-catalog" aria-label="Programs catalog">
				<p v-if="healthError" class="notice error" role="alert">Could not refresh external source health. {{ healthError }}</p>
				<ProgramCatalogToolbar :filters="filters" @change="updateFilters" />
				<p v-if="pageError" class="notice error" role="alert">{{ pageError }} <span v-if="page?.entries.length && !pageMatchesQuery">Showing previous results.</span> <button type="button" class="button secondary" @click="loadPage">Retry</button></p>
				<div v-if="page?.entries.length && pagination" class="program-management-panel catalog-list-panel" :class="{ 'program-management-updating': queryLoading }">
					<ProgramCatalogList ref="list" :health="sourceHealth" :health-loading="healthLoading" :programs="page.entries" :selected="selectedId" :aria-busy="queryLoading" @select="selectProgram" @delete="deleteProgram" />
					<LoadingState v-if="queryLoading" class="program-management-progress" label="Updating programs…" />
					<CatalogPagination
						:pagination="pagination"
						:disabled="!pageMatchesQuery"
						singular="program"
						label="Programs"
						@page="page => updateQuery({ page: String(page) })"
						@size="size => updateQuery({ pageSize: size === defaultCatalogPageSize ? null : String(size), page: null })"
					/>
				</div>
				<LoadingState v-else-if="pageLoading" :label="page ? 'Updating programs…' : 'Loading programs…'" />
				<ResourceEmptyState v-else-if="page && !pageError" :title="page.totalPrograms ? 'No matching programs' : 'No programs yet'" :description="page.totalPrograms ? 'Adjust the search or filters to see more programs.' : 'Create a Program to define how media should be selected and arranged.'" :heading-level="3" :compact="page.totalPrograms > 0"><template #icon><ListOrdered :size="37" /></template><button v-if="page.totalPrograms" type="button" class="button" @click="updateFilters({ q: null, type: null, subtype: null, usage: null })">Clear Filters</button><RouterLink v-else class="button" :to="{ path: '/schedules/programs/new', query: route.query }"><Plus :size="18" aria-hidden="true" />Create Your First Program</RouterLink></ResourceEmptyState>
			</section>
			<Teleport to="body" :disabled="!modal">
				<Transition name="program-inspection">
					<div v-if="inspectionId" :class="modal ? 'program-inspector-backdrop moirai-dialog-backdrop' : 'program-inspector-inline'" @click.self="modal && closeInspector()">
						<ProgramInspector :health-loading="healthLoading" :source-health="sourceHealth.get(inspectionId)" :health-error="healthError" :inspection="inspection?.program.id === inspectionId ? inspection : undefined" :loading="inspectionLoading" :load-error="inspectionError" :modal="modal" :action-error="error" :deleting="deleting" @close="closeInspector" @select="selectProgram" @delete="deleteProgram" @refresh="refresh" @retry="loadInspection" />
					</div>
				</Transition>
			</Teleport>
		</div>
		<ProgramEditor v-if="editorOpen" :embedded="embedded" :program-id="programId" @close="emit('close')" @saved="id => { refresh(); emit('saved', id); }" @deleted="refresh" />
	</section>
</template>
