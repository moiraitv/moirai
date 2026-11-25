<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, useId, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { customGraphicsInterval, customGraphicsSaveSchema, type CustomGraphicsDetail } from '@moirai/shared';
import { customGraphicsStarter, deleteCustomGraphics, saveCustomGraphics, testCustomGraphics } from '../../custom-graphics';
import { requestConfirmation } from '../../confirmation';
import { useDraftProtection } from '../../draft-protection';
import { errorMessage } from '../../error-message';
import { closeUnsavedEditor, confirmDraftNavigation } from '../../unsaved-editor';
import ResourceEditorActionBar from '../ResourceEditorActionBar.vue';
import ResourceEditorHeader from '../ResourceEditorHeader.vue';

const props = defineProps<{ record?: CustomGraphicsDetail | undefined }>();
const emit = defineEmits<{ close: []; changed: [message: string] }>();
const fieldId = useId();
const saved = ref(props.record);
const draft = reactive({
	name: '', script: customGraphicsStarter, mode: 'interval' as 'interval' | 'appearance', seconds: Number(customGraphicsInterval.initial),
	onFailure: 'hide' as 'hide' | 'last-known', endpoint: '', allowLan: false, headers: '',
});
const baseline = ref('');
const operation = ref<'save' | 'delete'>();
const failure = ref('');
const testFailure = ref('');
const testing = ref(false);
const image = ref('');
const resultRegion = ref<HTMLElement>();
let testRequest: AbortController | undefined;

const dirty = computed(() => JSON.stringify(draft) !== baseline.value);
const busy = computed(() => Boolean(operation.value));
const form = computed(() => {
	let headers: unknown;
	try {
		headers = draft.endpoint.trim() && draft.headers.trim() ? JSON.parse(draft.headers) : undefined;
	}
	catch {
		headers = null;
	}
	const previous = saved.value?.config.endpoint;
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

/** Restore the last saved values and clear write-only draft fields. */
function reset(): void {
	const config = saved.value?.config;
	Object.assign(draft, {
		name: config?.name ?? '', script: config?.script ?? customGraphicsStarter,
		mode: config?.refresh.mode ?? 'interval', seconds: config?.refresh.mode === 'interval' ? config.refresh.seconds : customGraphicsInterval.initial,
		onFailure: config?.onFailure ?? 'hide', endpoint: config?.endpoint?.url ?? '', allowLan: config?.endpoint?.allowLan ?? false, headers: '',
	});
	baseline.value = JSON.stringify(draft);
	failure.value = '';
	clearTest();
}
reset();
watch(draft, clearTest, { flush: 'sync' });
onBeforeUnmount(clearTest);
useDraftProtection(() => dirty.value);

/** Test the current draft without saving or putting a result on air. */
async function test(): Promise<void> {
	if (!form.value.success || busy.value || testing.value) {
		return;
	}
	clearTest();
	const controller = new AbortController();
	testRequest = controller;
	testing.value = true;
	try {
		const png = await testCustomGraphics(form.value.data, saved.value?.id, controller.signal);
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
	if (!form.value.success || !dirty.value || busy.value || testing.value) {
		return;
	}
	operation.value = 'save';
	failure.value = '';
	try {
		saved.value = await saveCustomGraphics(form.value.data, saved.value?.id);
		reset();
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
	return { blocked: busy.value, dirty: dirty.value, isDirty: () => dirty.value, key: 'custom-graphics',
		message: 'Save your changes to this Custom Layer?', save };
}

/** Close the dialog through the same draft flow for all dismissal controls. */
function close(): Promise<void> {
	// Cancel testing before a user selects Save in the discard dialog.
	clearTest();
	return closeUnsavedEditor({ ...closeOptions(), discard: () => emit('close') });
}
onBeforeRouteLeave(() => {
	clearTest();
	return confirmDraftNavigation(closeOptions());
});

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
				<h2 id="custom-graphics-title">{{ saved ? 'Edit Custom Layer' : 'New Custom Layer' }}</h2>
			</ResourceEditorHeader>
			<div class="resource-editor-scroll custom-graphics-fields" :inert="busy">
				<label><span>Name</span><input v-model="draft.name" maxlength="120" required /></label>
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
					<label class="graphics-full-row"><span>Endpoint URL (optional)</span><input v-model="draft.endpoint" type="url" maxlength="4096" placeholder="https://" /></label>
					<template v-if="draft.endpoint.trim()">
						<label class="checkbox"><input v-model="draft.allowLan" type="checkbox" /><span>Allow LAN access</span></label>
						<label class="graphics-full-row"><span>Request headers (JSON)</span><textarea v-model="draft.headers" rows="2" autocomplete="off" spellcheck="false" placeholder="{ &quot;Authorization&quot;: &quot;Bearer …&quot; }" /></label>
						<p v-if="saved?.hasHeaders" class="graphics-full-row field-hint">Headers are saved for this origin. Enter new values to replace them or <code>{}</code> to clear them.</p>
						<p v-else-if="saved?.status === 'needs-credentials'" class="notice warning graphics-full-row" role="status">Enter the request headers to use this layer.</p>
					</template>
				</fieldset>
				<p v-if="validation" class="notice error" role="alert">{{ validation }}</p>
				<p v-if="failure" class="notice error" role="alert">{{ failure }}</p>
				<div ref="resultRegion" class="custom-graphics-test">
					<button type="button" class="button secondary" :disabled="!form.success || busy || testing" @click="test">Test Layer</button>
					<p v-if="testing" role="status">Rendering sample…</p>
					<p v-if="testFailure" class="notice error" role="alert">{{ testFailure }}</p>
					<img v-if="image" :src="image" alt="Rendered sample of the Custom Layer" />
				</div>
			</div>
			<ResourceEditorActionBar
				:pending="dirty" resource-type="Custom Layer" :show-delete="Boolean(saved)" :busy="busy"
				:saving="operation === 'save'" :reset-disabled="!dirty || testing" :save-disabled="!form.success || !dirty || testing"
				save-submits @close="close" @reset="reset" @delete="remove" />
		</form>
	</div>
</template>
