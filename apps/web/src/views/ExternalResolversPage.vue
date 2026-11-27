<script setup lang="ts">
import { Copy, Eye, Link, Pencil, Plus } from '@lucide/vue';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { externalResolverCreateSchema, type ExternalResolver, type ExternalResolverSummary, type ExternalResolverTestResult } from '@moirai/shared';
import { api } from '../api';
import { requestConfirmation } from '../confirmation';
import { useDraftProtection } from '../draft-protection';
import { duplicateResourceName } from '../duplicate-resource-name';
import { errorMessage } from '../error-message';
import { closeUnsavedEditor, confirmDraftNavigation } from '../unsaved-editor';
import LoadingState from '../components/LoadingState.vue';
import ManagementPageHeader from '../components/ManagementPageHeader.vue';
import ResourceEditorActionBar from '../components/ResourceEditorActionBar.vue';
import ResourceEditorHeader from '../components/ResourceEditorHeader.vue';
import ResourceEditorTitle from '../components/ResourceEditorTitle.vue';
import TransientToast from '../components/TransientToast.vue';

const list = ref<ExternalResolverSummary[]>();
const listError = ref('');
const editorError = ref('');
const notice = ref('');
const open = ref(false);
const operation = ref<'opening' | 'saving' | 'deleting'>();
const busy = computed(() => operation.value !== undefined);
const id = ref<string>();
const builtin = ref(false);
const sample = ref('');
const testResult = ref<ExternalResolverTestResult>();
const testError = ref('');
const testing = ref(false);
let opener: HTMLElement | null = null;
let probe: AbortController | undefined;

/** Start with the minimal valid JavaScript resolver contract. */
const starter = 'async function resolve(inputUrl) {\n\treturn { url: inputUrl };\n}';
const draft = reactive({ name: '', enabled: true, script: starter, publicOrigins: '', lanOrigins: '' });
const baseline = ref<typeof draft>();
const dirty = computed(() => open.value && !builtin.value && JSON.stringify(draft) !== JSON.stringify(baseline.value));
const parsed = computed(() => externalResolverCreateSchema.safeParse({
	...draft,
	publicOrigins: draft.publicOrigins.split('\n').map(value => value.trim()).filter(Boolean),
	lanOrigins: draft.lanOrigins.split('\n').map(value => value.trim()).filter(Boolean),
}));

/** Load the index before showing its cards. */
async function load(): Promise<void> {
	listError.value = '';
	try {
		list.value = await api.externalResolvers();
	}
	catch (cause) {
		listError.value = errorMessage(cause);
	}
}

/** Set the reset baseline for a saved resolver, a copy, or a blank draft. */
function setForm(record?: ExternalResolver, duplicate = false): void {
	id.value = duplicate ? undefined : record?.id;
	builtin.value = Boolean(record?.isBuiltin && !duplicate);
	const name = record && duplicate
		? duplicateResourceName(record.name, list.value ?? [], externalResolverCreateSchema.shape.name.maxLength!)
		: record?.name ?? '';
	Object.assign(draft, { name, enabled: record?.enabled ?? true, script: record?.script ?? starter,
		publicOrigins: record?.publicOrigins.join('\n') ?? '', lanOrigins: record?.lanOrigins.join('\n') ?? '' });
	baseline.value = { ...draft };
}

/** Load full resolver settings for editing or copying, preserving the collection opener. */
async function edit(resolverId?: string, duplicate = false): Promise<void> {
	if (!open.value) {
		opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	}
	operation.value = 'opening';
	editorError.value = '';
	try {
		setForm(resolverId ? await api.externalResolver(resolverId) : undefined, duplicate);
		sample.value = '';
		open.value = true;
	}
	catch (cause) {
		if (open.value) {
			editorError.value = errorMessage(cause);
		}
		else {
			listError.value = errorMessage(cause);
		}
	}
	finally {
		operation.value = undefined;
	}
}

/** Cancel stale draft-test results when the input or script changes. */
function clearTest(): void {
	probe?.abort();
	probe = undefined;
	testing.value = false;
	testResult.value = undefined;
	testError.value = '';
}
watch([draft, sample], clearTest);
onBeforeUnmount(clearTest);

/** Test the current unsaved settings through the server sandbox. */
async function test(): Promise<void> {
	if (!parsed.value.success || !sample.value.trim() || testing.value) {
		return;
	}
	clearTest();
	const controller = new AbortController();
	probe = controller;
	testing.value = true;
	try {
		const result = await api.testExternalResolver(parsed.value.data, sample.value.trim(), controller.signal);
		if (!controller.signal.aborted) {
			testResult.value = result;
		}
	}
	catch (cause) {
		if (!controller.signal.aborted) {
			testError.value = errorMessage(cause);
		}
	}
	finally {
		if (probe === controller) {
			probe = undefined;
			testing.value = false;
		}
	}
}

/** Persist valid pending changes and refresh the reusable resolver list. */
async function save(): Promise<void> {
	if (busy.value || builtin.value || (id.value && !dirty.value) || !parsed.value.success) {
		return;
	}
	operation.value = 'saving';
	editorError.value = '';
	try {
		const body = parsed.value.data;
		setForm(id.value ? await api.updateExternalResolver(id.value, body) : await api.createExternalResolver(body));
		await load();
	}
	catch (cause) {
		editorError.value = errorMessage(cause);
	}
	finally {
		operation.value = undefined;
	}
}

/** Close the editor and restore focus to its opener. */
function dismiss(): void {
	clearTest();
	open.value = false;
}

/** Restore the editor baseline after the shared two-step reset. */
function reset(): void {
	Object.assign(draft, baseline.value);
	editorError.value = '';
}

/** Keep close, Escape, backdrop dismissal, and leaving Playback on the same unsaved flow. */
function navigationOptions() {
	return { blocked: busy.value, isDirty: () => dirty.value, dirty: dirty.value, key: 'external-resolver',
		message: 'Save your changes to this external resolver?', save };
}

/** Dismiss after saving or discarding the current resolver draft. */
function close(): Promise<void> {
	return closeUnsavedEditor({ ...navigationOptions(), discard: dismiss });
}

/** Confirm permanent deletion and keep reference conflicts visible in the editor. */
async function remove(): Promise<void> {
	const selected = id.value;
	const savedName = baseline.value?.name;
	if (!selected || !savedName || !(await requestConfirmation({ title: 'Delete External Resolver?',
		message: `Delete ${savedName} and discard unsaved changes?`, confirmLabel: 'Delete External Resolver', destructive: true }))) {
		return;
	}
	operation.value = 'deleting';
	editorError.value = '';
	try {
		await api.deleteExternalResolver(selected);
		dismiss();
		notice.value = 'External resolver deleted.';
		await load();
	}
	catch (cause) {
		editorError.value = errorMessage(cause);
	}
	finally {
		operation.value = undefined;
	}
}

onMounted(load);
onBeforeRouteLeave(() => confirmDraftNavigation(navigationOptions()));
useDraftProtection(() => dirty.value);
</script>

<template>
	<div>
		<ManagementPageHeader section="Playback" title="External Resolvers" description="Turn a player page or API URL into a live HLS playlist.">
			<button type="button" class="button" :disabled="busy" @click="edit()"><Plus :size="20" aria-hidden="true" />New Resolver</button>
		</ManagementPageHeader>
		<p v-if="listError" class="notice error" role="alert">{{ listError }} <button type="button" class="button secondary" @click="load">Retry</button></p>
		<LoadingState v-if="!list && !listError" />
		<div v-if="list" class="encoding-profile-list">
			<article v-for="entry in list" :key="entry.id" class="panel encoding-profile-card external-resolver-card">
				<header class="encoding-profile-card-header">
					<span class="encoding-profile-icon" aria-hidden="true"><Link :size="24" /></span>
					<div class="encoding-profile-heading">
						<div class="encoding-profile-title"><h2>{{ entry.name }}</h2></div>
						<p v-if="entry.isBuiltin" class="encoding-profile-specs">Uses the configured source URL directly. Default for live HLS Programs.</p>
						<p v-else class="encoding-profile-specs">{{ entry.enabled ? 'Enabled' : 'Disabled' }}</p>
					</div>
					<span v-if="entry.isBuiltin" class="encoding-profile-badge builtin-badge">Built-in</span>
				</header>
				<div class="form-actions">
					<button type="button" class="button" :disabled="busy" @click="edit(entry.id)"><component :is="entry.isBuiltin ? Eye : Pencil" :size="19" aria-hidden="true" />{{ entry.isBuiltin ? 'View' : 'Edit' }}</button>
					<button type="button" class="button secondary" :disabled="busy" @click="edit(entry.id, true)"><Copy :size="19" aria-hidden="true" />Duplicate</button>
				</div>
			</article>
		</div>
		<TransientToast v-if="notice" :message="notice" @close="notice = ''" />
		<div v-if="open" class="moirai-dialog-backdrop" @click.self="close">
			<form v-modal-focus="{ escape: close, opener }" class="moirai-dialog resource-editor-modal external-resolver-editor" role="dialog" aria-modal="true" aria-labelledby="resolver-editor-title" @submit.prevent="save">
				<ResourceEditorHeader close-label="Close external resolver" :disabled="busy" @close="close">
					<ResourceEditorTitle
						v-model="draft.name" heading-id="resolver-editor-title" :fallback="id ? 'Edit External Resolver' : 'New External Resolver'"
						:editable="!builtin" :focus-on-create="!id" :disabled="busy" maxlength="120" required
					/>
				</ResourceEditorHeader>
				<div class="resource-editor-scroll">
					<template v-if="!builtin">
						<label class="checkbox-label"><input v-model="draft.enabled" :disabled="busy" type="checkbox" />Enabled</label>
						<label><span>Allowed public origins</span><textarea v-model="draft.publicOrigins" :disabled="busy" rows="2" placeholder="https://*.example.com" /></label>
						<label><span>Allowed LAN origins</span><textarea v-model="draft.lanOrigins" :disabled="busy" rows="2" placeholder="http://camera.example:8080" /></label>
						<p>Enter one origin per line. LAN origins require an exact hostname and port.</p>
					</template>
					<label><span>JavaScript</span><textarea v-model="draft.script" class="external-resolver-script" :readonly="builtin" :disabled="busy" rows="10" maxlength="16384" spellcheck="false" /></label>
					<template v-if="!builtin">
						<p>Use <code>http.get(url)</code> to fetch provider data. Return <code>{ url, expiresAt }</code>, with expiry in Unix milliseconds when known.</p>
						<label><span>Test input URL</span><input v-model="sample" :disabled="busy" type="url" maxlength="4096" autocomplete="off" /></label>
						<button type="button" class="button secondary" :disabled="busy || testing || !sample.trim() || !parsed.success" @click="test">{{ testing ? 'Testing…' : 'Test Resolver' }}</button>
						<p v-if="testResult" role="status">Live playlist verified at {{ testResult.origin }}<template v-if="testResult.expiresAt">. Expires {{ new Date(testResult.expiresAt).toLocaleString() }}</template>.</p>
						<p v-if="testError" class="notice error" role="alert">{{ testError }}</p>
					</template>
					<p v-if="editorError" class="notice error" role="alert">{{ editorError }}</p>
				</div>
				<ResourceEditorActionBar
					v-if="!builtin" resource-type="External Resolver" :pending="!id || dirty" :save-label="id ? 'Save' : 'Add'"
					:validation-message="dirty && !parsed.success ? parsed.error.issues[0]?.message ?? '' : ''" :show-delete="Boolean(id)"
					:busy="busy" :saving="operation === 'saving'" :deleting="operation === 'deleting'"
					:reset-disabled="!dirty" :save-disabled="!parsed.success"
					save-submits @close="close" @reset="reset" @delete="remove" />
				<footer v-else class="resource-editor-action-bar">
					<button type="button" class="button secondary" :disabled="busy" @click="close">Close</button>
					<div class="resource-editor-save-actions">
						<button type="button" class="button secondary" :disabled="busy" @click="edit(id, true)"><Copy :size="19" aria-hidden="true" />Duplicate</button>
					</div>
				</footer>
			</form>
		</div>
	</div>
</template>
