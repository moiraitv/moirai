<script setup lang="ts">
import { duplicateResourceName } from '../duplicate-resource-name';
import GraphicsAssignmentEditor from '../components/graphics/GraphicsAssignmentEditor.vue';
import { useResourceDraft } from '../composables/useResourceDraft';
import { useRoute } from 'vue-router';
import { computed, nextTick, onMounted, ref } from 'vue';
import { useResourceEditorRoute } from '../composables/useResourceEditorRoute';
import { Copy, Eye, Pencil, Plus } from '@lucide/vue';
import { BUILTIN_MID_ROLL_PRESETS, BUILTIN_FILLER_PRESETS, anyFillerPresetCreateSchema, midRollPresetCreateSchema, type AnyFillerPreset, type AnyFillerPresetCreate, type FillerKind } from '@moirai/shared';
import { api } from '../api';
import { cloneContractValue } from '../reactive-clone';
import { errorMessage } from '../error-message';
import { requestConfirmation } from '../confirmation';
import { closeUnsavedEditor } from '../unsaved-editor';
import { useDraftProtection } from '../draft-protection';
import PageHelpButton from '../components/PageHelpButton.vue';
import ManagementPageHeader from '../components/ManagementPageHeader.vue';
import LoadingState from '../components/LoadingState.vue';
import ResourceUsage from '../components/ResourceUsage.vue';
import ResourceEditorHeader from '../components/ResourceEditorHeader.vue';
import ResourceEditorTitle from '../components/ResourceEditorTitle.vue';
import ResourceEditorActionBar from '../components/ResourceEditorActionBar.vue';
import { fillerBudgetSummary } from '../filler-budget';
import FillerBudgetEditor from '../components/schedules/FillerBudgetEditor.vue';
import MidRollSettingsEditor from '../components/schedules/MidRollSettingsEditor.vue';

const props = withDefaults(defineProps<{ kind?: FillerKind }>(), { kind: 'mid-roll' });
const label = computed(() => ({ 'mid-roll': 'Mid-Roll', 'pre-roll': 'Pre-Roll', 'post-roll': 'Post-Roll', tail: 'Tail Filler' })[props.kind]);
const defaultPreset = computed<AnyFillerPresetCreate>(() => props.kind === 'mid-roll' ? { ...BUILTIN_MID_ROLL_PRESETS[0]!, kind: 'mid-roll' } : BUILTIN_FILLER_PRESETS.find(preset => preset.kind === props.kind)!);
const presets = ref<AnyFillerPreset[]>([]);
const loaded = ref(false);
const error = ref('');
const editorError = ref('');
const open = ref(false);
const busy = ref(false);
const id = ref<string>();
const readonlyPreset = ref(false);
const form = ref<AnyFillerPresetCreate>(cloneContractValue(defaultPreset.value));
const baseline = ref('');
const dirty = computed(() => JSON.stringify(form.value) !== baseline.value);
const validation = computed(() => anyFillerPresetCreateSchema.safeParse(form.value));
const validationError = computed(() => validation.value.success ? '' : validation.value.error.issues[0]?.message ?? 'Review the Mid-Roll settings');
const route = useRoute();
const retained = useResourceDraft({
	kind: () => `filler:${props.kind}`, identity: () => id.value ?? `new:${String(route.query.duplicate ?? '')}`,
	capture: () => form.value, restore: fields => {
		form.value = fields;
	}, dirty: () => dirty.value,
});
const { warning: draftWarning } = retained;

let opener: HTMLElement | null = null;

/** Retrieve the collection while keeping loading and failures distinct from empty results. */
async function load(): Promise<void> {
	error.value = '';
	try {
		presets.value = await api.fillerPresets(props.kind);
		loaded.value = true;
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
}

/** Capture an independent baseline for a new, existing, or duplicated preset. */
async function openDraft(preset?: AnyFillerPreset, duplicate = false): Promise<void> {
	retained.pause();
	opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	id.value = duplicate ? undefined : preset?.id;
	readonlyPreset.value = Boolean(preset?.isBuiltin && !duplicate);
	const source = preset ?? defaultPreset.value;
	const name = preset ? (duplicate ? duplicateResourceName(preset.name, presets.value, midRollPresetCreateSchema.shape.name.maxLength!) : preset.name) : `New ${label.value}`;
	form.value = cloneContractValue({ ...source, name });
	baseline.value = JSON.stringify(form.value);
	if (!readonlyPreset.value) {
		await retained.open(baseline.value);
	}
	editorError.value = '';
	open.value = true;
	if (readonlyPreset.value) {
		await nextTick();
		document.querySelector<HTMLButtonElement>('.mid-roll-preset-editor .resource-editor-close')?.focus();
	}
}

/** Duplicate the viewed resource while retaining the collection focus destination. */
async function duplicateViewed(): Promise<void> {
	const preset = presets.value.find(entry => entry.id === id.value);
	if (preset) {
		const collectionOpener = opener;
		await editorRoute.navigate(preset, true);
		opener = collectionOpener;
	}
}

/** Dismiss a completed or discarded draft and restore its opener. */
function dismiss(): void {
	retained.pause();
	open.value = false;
	opener?.focus();
	editorRoute.finish();
}

/** Persist a validated custom draft and reconcile the displayed collection. */
async function save(): Promise<void> {
	if (busy.value || readonlyPreset.value || !validation.value.success || (id.value && !dirty.value)) {
		return;
	}
	busy.value = true;
	editorError.value = '';
	try {
		const saved = id.value ? await api.updateFillerPreset(id.value, validation.value.data)
			: await api.createFillerPreset(validation.value.data);
		presets.value = [...presets.value.filter(entry => entry.id !== saved.id), saved]
			.sort((left, right) => Number(right.isBuiltin) - Number(left.isBuiltin) || left.name.localeCompare(right.name));
		retained.clear();
		form.value = cloneContractValue(saved);
		id.value = saved.id;
		baseline.value = JSON.stringify(form.value);
		await editorRoute.adopt(saved.id);
		await retained.open(baseline.value, false);
	}
	catch (cause) {
		editorError.value = errorMessage(cause);
	}
	finally {
		busy.value = false;
	}
}

/** Share draft protection across close, backdrop, Escape, and route navigation. */
async function close(): Promise<void> {
	await closeUnsavedEditor({ retainedDraft: retained, isDirty: () => dirty.value, blocked: busy.value, dirty: !readonlyPreset.value && dirty.value, key: 'mid-roll-preset',
		message: `Save changes to this ${label.value}?`, save, discard: dismiss });
}

/** Discard pending changes and retain the latest committed baseline. */
function resetDraft(): void {
	retained.clear();
	form.value = JSON.parse(baseline.value);
	void retained.open(baseline.value, false);
}

/** Confirm permanent custom-preset deletion and retain reference conflicts in context. */
async function remove(): Promise<void> {
	if (!id.value || !(await requestConfirmation({ title: `Delete ${label.value}?`,
		message: `Delete ${form.value.name} and discard unsaved changes?`, confirmLabel: `Delete ${label.value}`, destructive: true }))) {
		return;
	}
	busy.value = true;
	editorError.value = '';
	try {
		await api.deleteFillerPreset(id.value);
		retained.clear();
		presets.value = presets.value.filter(entry => entry.id !== id.value);
		dismiss();
	}
	catch (cause) {
		editorError.value = errorMessage(cause);
	}
	finally {
		busy.value = false;
	}
}

onMounted(load);
const editorRoute = useResourceEditorRoute({
	basePath: () => `/filler/${props.kind === 'tail' ? 'tail-fillers' : `${props.kind}s`}`, resources: () => presets.value, ready: () => loaded.value,
	isOpen: () => open.value, open: openDraft, close,
	onMissing: () => {
		error.value = 'Resource not found. It may have been deleted.';
	},
});

/** Open a resource through its canonical editor path. */
function edit(preset?: AnyFillerPreset, duplicate = false): void {
	void editorRoute.navigate(preset, duplicate);
}
useDraftProtection(() => open.value && !readonlyPreset.value && dirty.value && retained.unsafe.value);
</script>

<template>
	<div class="mid-roll-presets-page">
		<ManagementPageHeader section="Filler" :title="`${label}s`" description="Reuse filler budgets with different source Programs."><button type="button" class="button" :disabled="busy || !loaded" @click="edit()"><Plus :size="20" />New {{ label }}</button></ManagementPageHeader>
		<LoadingState v-if="!loaded && !error" :label="`Loading ${label}s…`" />
		<p v-if="error" class="notice error">{{ error }} <button type="button" @click="load">Retry</button></p>
		<div v-if="loaded" class="mid-roll-preset-list">
			<p v-if="presets.length === 0">No {{ label }}s yet.</p>
			<article v-for="preset in presets" :key="preset.id" class="panel mid-roll-preset-card">
				<header><h2>{{ preset.name }}</h2><span v-if="preset.isBuiltin" class="encoding-profile-badge builtin-badge">Built-in</span></header>
				<p>{{ preset.description }}</p>
				<p>{{ fillerBudgetSummary(preset.budget) }}<template v-if="preset.kind === 'mid-roll'"> · {{ preset.fallbackIntervalSeconds }}-second timed fallback</template></p>
				<div class="form-actions"><button type="button" class="button" @click="edit(preset)"><component :is="preset.isBuiltin ? Eye : Pencil" :size="19" />{{ preset.isBuiltin ? 'View' : 'Edit' }}</button><button type="button" class="button secondary" @click="edit(preset, true)"><Copy :size="19" />Duplicate</button></div>
			</article>
		</div>
		<div v-if="open" class="moirai-dialog-backdrop" @click.self="close">
			<form v-modal-focus="{ escape: close }" class="moirai-dialog resource-editor-modal mid-roll-preset-editor" role="dialog" aria-modal="true" aria-labelledby="mid-roll-preset-title" @submit.prevent="save">
				<ResourceEditorHeader :close-label="`Close ${label}`" :disabled="busy" @close="close">
					<ResourceEditorTitle
						v-model="form.name" heading-id="mid-roll-preset-title" :fallback="`${id ? 'Edit' : 'New'} ${label}`"
						:editable="!readonlyPreset" :focus-on-create="!id" :disabled="busy" maxlength="120" required
					/>
				</ResourceEditorHeader>
				<div :inert="busy" class="resource-editor-scroll"><ResourceUsage kind="filler-preset" :resource-id="id ?? undefined">
					<p v-if="readonlyPreset">Built-in {{ label }}s are read-only. Duplicate this {{ label }} to customize its settings.</p>
					<div class="form-grid"><label><span>Description</span><input v-model="form.description" :disabled="busy || readonlyPreset" maxlength="500" /></label></div>
					<p v-if="id && !readonlyPreset">Changing break settings affects every assignment using this {{ label }}. Existing airings finish before pending settings apply.</p>
					<MidRollSettingsEditor v-if="form.kind === 'mid-roll'" :model-value="form" :disabled="busy || readonlyPreset" @update:model-value="form = { ...form, ...$event }" />
					<GraphicsAssignmentEditor v-model="form.graphicsAssignment" :disabled="busy || readonlyPreset" description="Applies to clips played with this Filler preset." />
					<fieldset v-if="form.kind !== 'mid-roll'" :disabled="busy || readonlyPreset" class="mid-roll-settings"><legend>Filler Settings</legend><FillerBudgetEditor :model-value="form.budget" :allow-remaining="kind === 'tail'" @update:model-value="form = { ...form, budget: $event }" /></fieldset>
					<p v-if="validationError" class="notice error" role="alert">{{ validationError }}</p><p v-if="editorError" class="notice error">{{ editorError }}</p>
				</ResourceUsage></div>
				<ResourceEditorActionBar v-if="!readonlyPreset" :pending="!id || dirty" :draft-warning="draftWarning" :draft-restored="retained.recovered.value" :save-label="id ? 'Save' : 'Add'" :resource-type="label" :show-delete="Boolean(id)" :busy="busy" :saving="busy" :reset-disabled="!dirty" :save-disabled="!validation.success || (Boolean(id) && !dirty)" save-submits @close="close" @reset="resetDraft" @delete="remove">
					<template #help><PageHelpButton :label="`${label}s`" topic-id="filler.presets" /></template>
				</ResourceEditorActionBar>
				<footer v-else class="resource-editor-action-bar">
					<button type="button" class="button secondary" @click="close">Close</button>
					<div class="resource-editor-save-actions">
						<PageHelpButton :label="`${label}s`" topic-id="filler.presets" />
						<button type="button" class="button secondary" @click="duplicateViewed"><Copy :size="19" />Duplicate</button>
					</div>
				</footer>
			</form>
		</div>
	</div>
</template>
