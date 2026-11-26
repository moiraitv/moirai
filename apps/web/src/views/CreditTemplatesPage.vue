<script setup lang="ts">
import { duplicateResourceName } from '../duplicate-resource-name';
import FormDisclosure from '../components/FormDisclosure.vue';
import { useResourceDraft } from '../composables/useResourceDraft';
import { useRoute } from 'vue-router';
import { readWithRetry } from '../read-recovery';
import ResourceUsage from '../components/ResourceUsage.vue';
import { useDraftProtection } from '../draft-protection';
import PageHelpButton from '../components/PageHelpButton.vue';
import { useDisclosureState } from '../disclosure-state';
import { computed, nextTick, onMounted, reactive, ref } from 'vue';
import { Copy, Eye, FileCode, Info, Pencil, Plus } from '@lucide/vue';
import { useResourceEditorRoute } from '../composables/useResourceEditorRoute';
import { creditTemplateCreateSchema, MAX_CREDIT_TEMPLATE_LENGTH, MUSIC_VIDEO_CREDIT_TEMPLATE, type CreditTemplate } from '@moirai/shared';
import { api } from '../api';
import { errorMessage } from '../error-message';
import { requestConfirmation } from '../confirmation';
import { closeUnsavedEditor } from '../unsaved-editor';
import ManagementPageHeader from '../components/ManagementPageHeader.vue';
import LoadingState from '../components/LoadingState.vue';
import ResourceEditorHeader from '../components/ResourceEditorHeader.vue';
import ResourceEditorTitle from '../components/ResourceEditorTitle.vue';
import ResourceEditorActionBar from '../components/ResourceEditorActionBar.vue';
import CreditTemplatePreview from '../components/CreditTemplatePreview.vue';

const metadataOpen = useDisclosureState('credit-template-metadata');

const templates = ref<CreditTemplate[]>([]);
const loaded = ref(false);
const error = ref('');
const editorError = ref('');
const open = ref(false);
const id = ref<string>();
const readonlyTemplate = ref(false);
const busy = ref(false);
const previewBusy = ref(false);
const form = reactive({ name: '', description: '', source: '' });
const baseline = ref('');
const dirty = computed(() => JSON.stringify(form) !== baseline.value);
const valid = computed(() => creditTemplateCreateSchema.safeParse(form).success);
const route = useRoute();
const retained = useResourceDraft({
	kind: 'credit-template', identity: () => id.value ?? `new:${String(route.query.duplicate ?? '')}`,
	capture: () => form, restore: fields => {
		Object.assign(form, fields);
	}, dirty: () => dirty.value,
});
const { warning: draftWarning } = retained;

let opener: HTMLElement | null = null;

/** Load templates without displaying an empty state before successful retrieval. */
async function load(): Promise<void> {
	try {
		templates.value = await api.creditTemplates();
		loaded.value = true;
		error.value = '';
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
}

/** Open a saved template or a new editable copy of the converted starter. */
async function openDraft(template?: CreditTemplate, duplicate = false): Promise<void> {
	retained.pause();
	opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	id.value = duplicate ? undefined : template?.id;
	readonlyTemplate.value = Boolean(template?.isBuiltin && !duplicate);
	form.description = template?.description ?? '';
	form.name = template ? (duplicate ? duplicateResourceName(template.name, templates.value, creditTemplateCreateSchema.shape.name.maxLength!) : template.name) : 'New credit template';
	form.source = template?.source ?? MUSIC_VIDEO_CREDIT_TEMPLATE;
	baseline.value = JSON.stringify(form);
	if (!readonlyTemplate.value) {
		await retained.open(baseline.value);
	}
	editorError.value = '';
	open.value = true;
	if (readonlyTemplate.value) {
		await nextTick();
		document.querySelector<HTMLButtonElement>('.credit-template-editor .resource-editor-close')?.focus();
	}
}

/** Open an independent copy and retain the collection opener for focus restoration. */
async function duplicateViewedTemplate(): Promise<void> {
	const template = templates.value.find((entry) => entry.id === id.value);
	if (!template) {
		return;
	}
	const collectionOpener = opener;
	await editorRoute.navigate(template, true);
	opener = collectionOpener;
}

/** Close and restore focus after a completed save or confirmed discard. */
function dismiss(): void {
	retained.pause();
	open.value = false;
	opener?.focus();
	editorRoute.finish();
}

/** Commit the validated draft and retain the editor at its saved identity. */
async function save(): Promise<void> {
	if (busy.value || previewBusy.value || readonlyTemplate.value || !valid.value || (id.value && !dirty.value)) {
		return;
	}
	busy.value = true;
	editorError.value = '';
	try {
		const saved = id.value
			? await api.updateCreditTemplate(id.value, form)
			: await api.createCreditTemplate(form);
		const index = templates.value.findIndex(entry => entry.id === saved.id);
		if (index < 0) {
			templates.value.push(saved);
		}
		else {
			templates.value[index] = saved;
		}
		retained.clear();
		Object.assign(form, { name: saved.name, description: saved.description, source: saved.source });
		id.value = saved.id;
		baseline.value = JSON.stringify(form);
		await editorRoute.adopt(saved.id);
		await retained.open(baseline.value, false);
		try {
			templates.value = await readWithRetry(() => api.creditTemplates());
			loaded.value = true;
			error.value = '';
		}
		catch (cause) {
			error.value = `Saved, but the list could not be refreshed. ${errorMessage(cause)}`;
		}
	}
	catch (cause) {
		editorError.value = errorMessage(cause);
	}
	finally {
		busy.value = false;
	}
}

/** Retain pending work on dismissal, protecting it with a prompt only if retention fails. */
async function close(): Promise<void> {
	await closeUnsavedEditor({ retainedDraft: retained, isDirty: () => dirty.value, blocked: busy.value || previewBusy.value, dirty: dirty.value, key: 'credit-template',
		message: 'Save changes to this credit template?', save, discard: dismiss });
}

/** Discard pending changes and retain the latest committed baseline. */
function resetDraft(): void {
	retained.clear();
	Object.assign(form, JSON.parse(baseline.value));
	void retained.open(baseline.value, false);
}

/** Confirm permanent removal; referenced templates remain intact on a conflict. */
async function remove(): Promise<void> {
	if (!id.value || !(await requestConfirmation({ title: 'Delete Credit Template?', message: `Delete ${form.name} and discard unsaved changes?`, confirmLabel: 'Delete Credit Template', destructive: true }))) {
		return;
	}
	busy.value = true;
	try {
		await api.deleteCreditTemplate(id.value);
		retained.clear();
		dismiss();
		await load();
	}
	catch (cause) {
		editorError.value = errorMessage(cause);
	}
	finally {
		busy.value = false;
	}
}

onMounted(() => {
	void load();
});
const editorRoute = useResourceEditorRoute({
	basePath: () => '/playback/credit-templates', resources: () => templates.value, ready: () => loaded.value,
	isOpen: () => open.value, open: openDraft, close,
	onMissing: () => {
		error.value = 'Resource not found. It may have been deleted.';
	},
});

/** Open a resource through its canonical editor path. */
function edit(template?: CreditTemplate, duplicate = false): void {
	void editorRoute.navigate(template, duplicate);
}
useDraftProtection(() => open.value && !readonlyTemplate.value && dirty.value && retained.unsafe.value);
</script>

<template>
	<div>
		<ManagementPageHeader section="Playback" title="Credit Templates" description="Create styled artist, song, and album credits for music videos."><button class="button" type="button" :disabled="busy" @click="edit()"><Plus :size="20" aria-hidden="true" />New template</button></ManagementPageHeader>
		<p v-if="error" class="notice error">{{ error }} <button type="button" class="button secondary" @click="load">Retry</button></p>
		<LoadingState v-if="!loaded && !error" />
		<div v-if="loaded" class="credit-template-list">
			<p v-if="!templates.length">No credit templates yet. Create one from the included music video design.</p>
			<article v-for="template in templates" :key="template.id" class="panel credit-template-card">
				<header><span class="credit-template-icon" aria-hidden="true"><FileCode :size="28" /></span><h2>{{ template.name }}</h2><span v-if="template.isBuiltin" class="credit-template-badge">Built-in</span></header>
				<p class="credit-template-description">{{ template.description }}</p>
				<div class="form-actions"><button class="button" type="button" :disabled="busy" @click="edit(template)"><component :is="template.isBuiltin ? Eye : Pencil" :size="19" aria-hidden="true" />{{ template.isBuiltin ? 'View' : 'Edit' }}</button><button class="button secondary" type="button" :disabled="busy" @click="edit(template, true)"><Copy :size="19" aria-hidden="true" />Duplicate</button></div>
			</article>
		</div>
		<div v-if="open" class="moirai-dialog-backdrop" @click.self="close">
			<form v-modal-focus="{ escape: close }" class="moirai-dialog resource-editor-modal credit-template-editor" role="dialog" aria-modal="true" aria-labelledby="credit-editor-title" @submit.prevent="save">
				<ResourceEditorHeader close-label="Close credit template" :disabled="busy || previewBusy" @close="close">
					<div class="credit-template-title">
						<ResourceEditorTitle
							v-model="form.name" heading-id="credit-editor-title" :fallback="id ? 'Edit Credit Template' : 'New Credit Template'"
							:editable="!readonlyTemplate" :focus-on-create="!id" :disabled="busy || previewBusy" maxlength="120" required
						/>
						<span v-if="readonlyTemplate" class="credit-template-badge">Built-in</span>
					</div>
				</ResourceEditorHeader>
				<div :inert="busy" class="resource-editor-scroll">
					<ResourceUsage kind="credit-template" :resource-id="id ?? undefined">
						<div class="credit-template-metadata"><label><span>Description</span><input v-model="form.description" type="text" :disabled="busy || readonlyTemplate" maxlength="500" placeholder="Describe when to use this template" /></label></div>
						<p v-if="readonlyTemplate" class="credit-template-info"><Info :size="22" aria-hidden="true" /><span>Built-in templates are read-only. Duplicate this template to customize its credits.</span></p>
						<label><span class="credit-template-source-label"><FileCode :size="20" aria-hidden="true" />Credit template (Liquid)</span><textarea v-model="form.source" :readonly="readonlyTemplate" :disabled="busy" class="credit-template-source" :maxlength="MAX_CREDIT_TEMPLATE_LENGTH" spellcheck="false" required /></label>
						<p class="credit-template-syntax-help">Use <a href="https://liquidjs.com/tutorials/intro-to-liquid.html" target="_blank" rel="noopener noreferrer">Liquid expressions and tags</a> to generate subtitles in <a href="https://aegisub.org/docs/latest/ass_tags/" target="_blank" rel="noopener noreferrer">Advanced SubStation Alpha (ASS) format</a>. Text values are escaped automatically. Use <code>ass_time</code> to format seconds. Credits use fixed source time and require Burn mode.</p>
						<FormDisclosure v-model:open="metadataOpen" plain><template #summary>Available metadata and fonts</template><p><code>resolution.width</code>, <code>resolution.height</code>, <code>title</code>, <code>artist</code>, <code>all_artists</code>, <code>album</code>, <code>track</code>, <code>plot</code>, <code>release_date.year</code>, <code>studios</code>, <code>directors</code>, <code>duration.total_seconds</code>. Guard missing release dates with an if condition. Font names must match fonts installed on the server or in the channel’s subtitle fonts folder.</p></FormDisclosure>
						<CreditTemplatePreview :source="form.source" @busy="previewBusy = $event" />
						<p v-if="editorError" class="notice error">{{ editorError }}</p>
					</ResourceUsage>
				</div>
				<ResourceEditorActionBar v-if="!readonlyTemplate" :pending="!id || dirty" :draft-warning="draftWarning" :draft-restored="retained.recovered.value" :save-label="id ? 'Save' : 'Add'" resource-type="Credit Template" :show-delete="Boolean(id)" :busy="busy || previewBusy" :saving="busy" :reset-disabled="!dirty" :save-disabled="!valid || (Boolean(id) && !dirty)" save-submits @close="close" @reset="resetDraft" @delete="remove">
					<template #help><PageHelpButton label="Credit templates" topic-id="playback.credit-templates" /></template>
				</ResourceEditorActionBar>
				<footer v-if="readonlyTemplate" class="resource-editor-action-bar credit-template-view-actions">
					<button class="button secondary" type="button" :disabled="previewBusy" @click="close">Close</button>
					<div class="resource-editor-save-actions">
						<PageHelpButton label="Credit templates" topic-id="playback.credit-templates" />
						<button class="button secondary" type="button" :disabled="previewBusy" @click="duplicateViewedTemplate"><Copy :size="20" aria-hidden="true" />Duplicate</button>
					</div>
				</footer>
			</form>
		</div>
	</div>
</template>
