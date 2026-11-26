<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, useId, watch } from 'vue';
import { MAX_CUSTOM_GRAPHICS_NAME_LENGTH, customGraphicsInterval, customGraphicsSaveSchema, type CustomGraphicsConfig, type CustomGraphicsDetail } from '@moirai/shared';
import { useResourceDraft } from '../../composables/useResourceDraft';
import { customGraphicsStarter, deleteCustomGraphics, saveCustomGraphics, testCustomGraphics } from '../../custom-graphics';
import { requestConfirmation } from '../../confirmation';
import { useDraftProtection } from '../../draft-protection';
import { errorMessage } from '../../error-message';
import { randomUuid } from '../../random-uuid';
import { closeUnsavedEditor } from '../../unsaved-editor';
import PageHelpButton from '../PageHelpButton.vue';
import ResourceEditorActionBar from '../ResourceEditorActionBar.vue';
import ResourceEditorHeader from '../ResourceEditorHeader.vue';
import ResourceEditorTitle from '../ResourceEditorTitle.vue';

const props = defineProps<{ record?: CustomGraphicsDetail | undefined; copy?: CustomGraphicsConfig | undefined; draftIdentity: string }>();
const emit = defineEmits<{ close: []; changed: [message: string]; created: [id: string] }>();
const fieldId = useId();
const draftId = randomUuid();
const saved = ref(props.record);
const draft = reactive({
	name: '', script: customGraphicsStarter, mode: 'interval' as 'interval' | 'appearance', seconds: Number(customGraphicsInterval.initial),
	onFailure: 'hide' as 'hide' | 'last-known', endpoint: '', allowLan: false, headers: '',
});
const baseline = ref('');
const baselineEndpoint = ref('');
const reenterUrl = ref(false);
const reenterHeaders = ref(false);
const operation = ref<'save' | 'delete'>();
const failure = ref('');
const testFailure = ref('');
const testing = ref(false);
const image = ref('');
const resultRegion = ref<HTMLElement>();
let testRequest: AbortController | undefined;

const changedUrl = computed(() => reenterUrl.value || draft.endpoint !== baselineEndpoint.value);
const changedHeaders = computed(() => reenterHeaders.value || Boolean(draft.headers.trim()));
const reentryNeeded = computed(() => reenterUrl.value || reenterHeaders.value);
const dirty = computed(() => JSON.stringify(recoveryFields()) !== baseline.value);
const pending = computed(() => dirty.value || Boolean(props.copy && !saved.value));
const busy = computed(() => Boolean(operation.value));
const saveLabel = computed(() => saved.value ? 'Save' : 'Add');
const retained = useResourceDraft({
	kind: 'custom-graphics',
	identity: () => saved.value?.id ?? props.draftIdentity,
	capture: recoveryFields,
	restore: ({ urlChanged, headersChanged, ...fields }) => {
		Object.assign(draft, fields);
		reenterUrl.value = urlChanged;
		reenterHeaders.value = headersChanged;
	},
	dirty: () => dirty.value,
});
const form = computed(() => {
	let headers: unknown;
	try {
		headers = draft.endpoint.trim() && draft.headers.trim() ? JSON.parse(draft.headers) : undefined;
	}
	catch {
		headers = null;
	}
	const previous = (saved.value?.config ?? props.copy)?.endpoint;
	const requiresHeaders = headers === undefined
		? Boolean(previous?.requiresHeaders)
		: Boolean(headers && typeof headers === 'object' && Object.keys(headers).length);
	const refresh = draft.mode === 'interval' ? { mode: draft.mode, seconds: draft.seconds } : { mode: draft.mode };
	return customGraphicsSaveSchema.safeParse({
		config: { name: draft.name, script: draft.script, refresh, onFailure: draft.onFailure,
			endpoint: draft.endpoint.trim() ? { url: draft.endpoint, allowLan: draft.allowLan, requiresHeaders } : null },
		...(headers !== undefined && { headers }),
	});
});
const validation = computed(() => !form.value.success && (draft.name.trim() || saved.value) ? form.value.error.issues[0]?.message : '');

/** Store editable script settings and re-entry flags without writing request values to the browser. */
function recoveryFields() {
	return {
		name: draft.name, script: draft.script, mode: draft.mode, seconds: draft.seconds, onFailure: draft.onFailure,
		allowLan: draft.allowLan, urlChanged: changedUrl.value, headersChanged: changedHeaders.value,
	};
}

/** Resolve dropped request edits using the endpoint and stored headers of the original draft. */
function useOriginalRequest(): void {
	draft.endpoint = baselineEndpoint.value;
	draft.headers = '';
	reenterUrl.value = false;
	reenterHeaders.value = false;
}

/** Treat an explicit URL edit as re-entry, including removal of the endpoint. */
function updateEndpoint(): void {
	reenterUrl.value = false;
	if (!draft.endpoint.trim()) {
		reenterHeaders.value = false;
		draft.headers = '';
	}
}

/** Release the previous preview and cancel a request when its input changes. */
function clearTest(): void {
	testRequest?.abort();
	testRequest = undefined;
	testing.value = false;
	testFailure.value = '';
	if (image.value) {
		URL.revokeObjectURL(image.value);
		image.value = '';
	}
}

/** Seed the form from the current definition before opening or resetting its recovery entry. */
function initialize(restore: boolean): void {
	const config = saved.value?.config ?? props.copy;
	baselineEndpoint.value = config?.endpoint?.url ?? '';
	useOriginalRequest();
	Object.assign(draft, {
		name: config?.name ?? '', script: config?.script ?? customGraphicsStarter,
		mode: config?.refresh.mode ?? 'interval', seconds: config?.refresh.mode === 'interval' ? config.refresh.seconds : customGraphicsInterval.initial,
		onFailure: config?.onFailure ?? 'hide', allowLan: config?.endpoint?.allowLan ?? false,
	});
	baseline.value = JSON.stringify(recoveryFields());
	failure.value = '';
	clearTest();
	void retained.open(baseline.value, restore);
}

/** Clear the recovered draft and restore the saved or copied settings. */
function reset(): void {
	retained.clear();
	initialize(false);
}
initialize(true);
watch(draft, clearTest, { flush: 'sync' });
onBeforeUnmount(clearTest);
useDraftProtection(() => dirty.value && (retained.unsafe.value || changedUrl.value || changedHeaders.value));

/** Test the current draft without saving or putting a result on air. */
async function test(): Promise<void> {
	if (!form.value.success || busy.value || testing.value || reentryNeeded.value) {
		return;
	}
	clearTest();
	const controller = new AbortController();
	testRequest = controller;
	testing.value = true;
	try {
		const png = await testCustomGraphics(form.value.data, saved.value?.id, draftId, controller.signal);
		if (!controller.signal.aborted) {
			image.value = URL.createObjectURL(png);
			await nextTick();
			resultRegion.value?.scrollIntoView({ block: 'nearest' });
		}
	}
	catch (error) {
		if (!controller.signal.aborted) {
			testFailure.value = errorMessage(error);
		}
	}
	finally {
		if (testRequest === controller) {
			testRequest = undefined;
			testing.value = false;
		}
	}
}

/** Commit a valid draft and replace its baseline with the acknowledged record. */
async function save(): Promise<void> {
	if (!form.value.success || !pending.value || busy.value || testing.value || reentryNeeded.value) {
		return;
	}
	operation.value = 'save';
	failure.value = '';
	try {
		const id = saved.value?.id;
		const committed = await saveCustomGraphics(form.value.data, id, draftId);
		retained.clear();
		saved.value = committed;
		initialize(false);
		if (!id) {
			emit('created', committed.id);
		}
		emit('changed', 'Custom Layer saved.');
	}
	catch (error) {
		failure.value = errorMessage(error);
	}
	finally {
		operation.value = undefined;
	}
}

/** Resolve an unsaved draft consistently when closing or navigating away. */
function closeOptions() {
	return {
		blocked: busy.value, dirty: dirty.value, isDirty: () => dirty.value, key: 'custom-graphics', saveLabel: saveLabel.value,
		message: 'Save your changes to this Custom Layer?', save,
		retainedDraft: {
			flush: async () => await retained.flush() && !changedUrl.value && !changedHeaders.value,
			clear: retained.clear,
		},
	};
}

/** Close the dialog through the same draft flow for all dismissal controls. */
function close(): Promise<void> {
	// Cancel testing before a user selects Save in the discard dialog.
	clearTest();
	return closeUnsavedEditor({ ...closeOptions(), discard: () => emit('close') });
}
defineExpose({ close });

/** Confirm removal, leaving reference conflicts visible in the open editor. */
async function remove(): Promise<void> {
	const record = saved.value;
	if (!record || busy.value || !await requestConfirmation({ title: 'Delete Custom Layer?',
		message: `Delete ${record.name} and discard any unsaved changes?`, confirmLabel: 'Delete Custom Layer', destructive: true })) {
		return;
	}
	clearTest();
	operation.value = 'delete';
	failure.value = '';
	try {
		await deleteCustomGraphics(record.id);
		retained.clear();
		emit('changed', 'Custom Layer deleted.');
		emit('close');
	}
	catch (error) {
		failure.value = errorMessage(error);
	}
	finally {
		operation.value = undefined;
	}
}
</script>

<template>
	<div class="moirai-dialog-backdrop" @click.self="close">
		<form v-modal-focus="{ escape: close }" class="moirai-dialog resource-editor-modal custom-graphics-editor" role="dialog" aria-modal="true" aria-labelledby="custom-graphics-title" @submit.prevent="save">
			<ResourceEditorHeader close-label="Close Custom Layer" :disabled="busy" @close="close">
				<ResourceEditorTitle
					v-model="draft.name" heading-id="custom-graphics-title" :fallback="saved ? 'Edit Custom Layer' : 'New Custom Layer'"
					editable :focus-on-create="!saved" :disabled="busy" :maxlength="MAX_CUSTOM_GRAPHICS_NAME_LENGTH" required
				/>
			</ResourceEditorHeader>
			<div class="resource-editor-scroll custom-graphics-fields" :inert="busy">
				<label><span>JavaScript</span><textarea v-model="draft.script" rows="9" maxlength="16384" spellcheck="false" required /></label>
				<div class="form-grid">
					<label><span :id="fieldId + '-refresh'">Refresh</span><select v-model="draft.mode" :aria-labelledby="fieldId + '-refresh'">
						<option value="interval">Interval</option><option value="appearance">On appearance</option>
					</select></label>
					<label v-if="draft.mode === 'interval'"><span>Interval (seconds)</span>
						<input v-model.number="draft.seconds" type="number" :min="customGraphicsInterval.min" :max="customGraphicsInterval.max" required />
					</label>
					<label><span :id="fieldId + '-failure'">When a refresh fails</span><select v-model="draft.onFailure" :aria-labelledby="fieldId + '-failure'">
						<option value="hide">Hide</option><option value="last-known">Keep last image</option>
					</select></label>
				</div>
				<fieldset class="form-grid">
					<legend>HTTP GET</legend>
					<label class="graphics-full-row"><span>Endpoint URL (optional)</span><input v-model="draft.endpoint" type="url" maxlength="4096" placeholder="https://" @input="updateEndpoint" /></label>
					<template v-if="draft.endpoint.trim()">
						<label class="checkbox"><input v-model="draft.allowLan" type="checkbox" /><span>Allow LAN access</span></label>
						<label class="graphics-full-row"><span>Request headers (JSON)</span><textarea v-model="draft.headers" rows="2" autocomplete="off" spellcheck="false" placeholder="{ &quot;Authorization&quot;: &quot;Bearer …&quot; }" @input="reenterHeaders = false" /></label>
						<p v-if="saved?.hasHeaders" class="graphics-full-row field-hint">Headers are saved for this origin. Enter new values to replace them or <code>{}</code> to clear them.</p>
						<p v-else-if="saved?.status === 'needs-credentials'" class="notice warning graphics-full-row" role="status">Enter the request headers to use this layer.</p>
						<p v-else-if="!saved && copy?.endpoint?.requiresHeaders" class="notice warning graphics-full-row" role="status">Enter the request headers for this copy.</p>
					</template>
					<div v-if="reentryNeeded" class="notice warning graphics-full-row" role="status">
						<p>Re-enter {{ reenterUrl && reenterHeaders ? 'the endpoint URL and request headers' : reenterUrl ? 'the endpoint URL' : 'the request headers' }} from your draft before saving or testing.</p>
						<button type="button" class="button secondary" @click="useOriginalRequest">Use original URL and headers</button>
					</div>
				</fieldset>
				<p v-if="validation" class="notice error" role="alert">{{ validation }}</p>
				<p v-if="failure" class="notice error" role="alert">{{ failure }}</p>
				<div ref="resultRegion" class="custom-graphics-test">
					<button type="button" class="button secondary" :disabled="!form.success || busy || testing || reentryNeeded" @click="test">Test Layer</button>
					<p v-if="testing" role="status">Rendering sample…</p>
					<p v-if="testFailure" class="notice error" role="alert">{{ testFailure }}</p>
					<img v-if="image" :src="image" alt="Rendered sample of the Custom Layer" />
				</div>
			</div>
			<ResourceEditorActionBar
				:save-label="saveLabel" :draft-warning="retained.warning.value" :draft-restored="retained.recovered.value"
				:pending="pending" resource-type="Custom Layer" :show-delete="Boolean(saved)" :busy="busy"
				:saving="operation === 'save'" :reset-disabled="!dirty || testing" :save-disabled="!form.success || !pending || testing || reentryNeeded"
				save-submits @close="close" @reset="reset" @delete="remove"
			>
				<template #help><PageHelpButton label="Custom Layers" topic-id="playback.graphics#custom-layers" /></template>
			</ResourceEditorActionBar>
		</form>
	</div>
</template>
