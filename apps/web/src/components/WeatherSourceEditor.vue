<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import {
	DEFAULT_WEATHER_REFRESH_MINUTES, WEATHER_API_KEY_LIMIT, WEATHER_KEY_INPUT_LIMIT, weatherEndpoint, weatherLocationSchema,
	weatherSourceRequiresApiKey, weatherSourceSaveSchema,
	type WeatherSourceDetail, type WeatherSourceKind, type WeatherSourceTestResult,
} from '@moirai/shared';
import { requestConfirmation } from '../confirmation';
import { errorMessage } from '../error-message';
import { closeUnsavedEditor } from '../unsaved-editor';
import { customWeatherStarterScript, deleteWeatherSource, saveWeatherSource, testWeatherSource, weatherSourceTypes } from '../weather-sources';
import ResourceEditorActionBar from './ResourceEditorActionBar.vue';
import ResourceEditorHeader from './ResourceEditorHeader.vue';
import ResourceEditorTitle from './ResourceEditorTitle.vue';

const { source } = defineProps<{ source: WeatherSourceDetail | undefined }>();
const emit = defineEmits<{ close: []; changed: [message: string]; busy: [boolean]; dirty: [boolean] }>();
const saved = ref(source);
const operation = ref<'reading' | 'saving' | 'deleting'>();
const failure = ref('');
const file = ref<HTMLInputElement>();
const filename = ref('');
const draft = reactive({
	type: 'weatherkit' as WeatherSourceKind, name: '', refreshMinutes: DEFAULT_WEATHER_REFRESH_MINUTES,
	teamId: '', serviceId: '', keyId: '', privateKey: '',
	contact: '', station: '', grid: '',
	access: 'public' as 'public' | 'commercial', apiKey: '',
	endpoint: '', allowLan: false, script: customWeatherStarterScript, headers: '',
});
const location = reactive({ latitude: 37.323, longitude: -122.032 });
const visited = reactive(new Set<string>());
const baseline = ref('');
const busy = computed(() => Boolean(operation.value));
const dirty = computed(() => JSON.stringify(draft) !== baseline.value);
const testing = ref(false);
const testFailure = ref('');
const result = ref<WeatherSourceTestResult>();
let probe: AbortController | undefined;

/** Restore editable fields and clear all credential replacements. */
function setForm(record?: WeatherSourceDetail): void {
	const config = record?.config;
	Object.assign(draft, {
		type: config?.type ?? 'weatherkit', name: config?.name ?? '', refreshMinutes: config?.refreshMinutes ?? DEFAULT_WEATHER_REFRESH_MINUTES,
		teamId: config?.type === 'weatherkit' ? config.teamId : '', serviceId: config?.type === 'weatherkit' ? config.serviceId : '',
		keyId: config?.type === 'weatherkit' ? config.keyId : '', privateKey: '',
		contact: config?.type === 'noaa' ? config.contact : '', station: config?.type === 'noaa' ? config.station ?? '' : '',
		grid: config?.type === 'noaa' ? config.grid ?? '' : '',
		access: config?.type === 'open-meteo' ? config.access : 'public', apiKey: '',
		endpoint: config?.type === 'custom' ? config.endpoint : '', allowLan: config?.type === 'custom' && config.allowLan,
		script: config?.type === 'custom' ? config.script : customWeatherStarterScript, headers: '',
	});
	filename.value = '';
	visited.clear();
	baseline.value = JSON.stringify(draft);
	failure.value = '';
	clearTest();
}
setForm(source);

/** Detect changes that would send saved custom credentials to a different host. */
const sameOrigin = computed(() => {
	const config = saved.value?.config;
	if (config?.type !== 'custom') {
		return false;
	}
	try {
		return weatherEndpoint(draft.endpoint, 0, 0).origin === weatherEndpoint(config.endpoint, 0, 0).origin;
	}
	catch {
		return false;
	}
});

const apiKeyRequired = computed(() => draft.type === 'openweathermap' || draft.type === 'open-meteo' && draft.access === 'commercial');

/** Validate only the fields belonging to the selected provider. */
const parsed = computed(() => {
	const { type, name, refreshMinutes } = draft;
	const common = { name, refreshMinutes };
	if (type === 'weatherkit') {
		return weatherSourceSaveSchema.safeParse({ config: { ...common, type, teamId: draft.teamId, serviceId: draft.serviceId, keyId: draft.keyId },
			...(draft.privateKey.trim() && { credentials: { privateKey: draft.privateKey } }) });
	}
	if (type === 'noaa') {
		return weatherSourceSaveSchema.safeParse({ config: { ...common, type, contact: draft.contact,
			grid: draft.grid.trim() || undefined, station: draft.station.trim() || undefined } });
	}
	if (type === 'open-meteo' || type === 'openweathermap') {
		return weatherSourceSaveSchema.safeParse({ config: { ...common, type, ...(type === 'open-meteo' && { access: draft.access }) },
			...(apiKeyRequired.value && draft.apiKey.trim() && { credentials: { apiKey: draft.apiKey } }) });
	}

	let headers: unknown;
	try {
		headers = draft.headers.trim() ? JSON.parse(draft.headers) : undefined;
	}
	catch {
		headers = null;
	}
	const requiresHeaders = headers === undefined ? saved.value?.config.type === 'custom' && saved.value.config.requiresHeaders
		: Boolean(headers && typeof headers === 'object' && Object.keys(headers).length);
	return weatherSourceSaveSchema.safeParse({ config: { ...common, type, endpoint: draft.endpoint, allowLan: draft.allowLan, script: draft.script, requiresHeaders },
		...(headers !== undefined && { credentials: { headers } }) });
});
const valid = computed(() => {
	if (!parsed.value.success) {
		return false;
	}
	const { config, credentials } = parsed.value.data;
	if (config.type === 'weatherkit') {
		return Boolean(credentials?.privateKey || saved.value?.hasCredentials);
	}
	if (weatherSourceRequiresApiKey(config)) {
		return Boolean(credentials?.apiKey || saved.value?.hasCredentials);
	}
	return config.type !== 'custom' || !config.requiresHeaders
		|| Boolean(credentials?.headers || sameOrigin.value && saved.value?.hasCredentials);
});
const validLocation = computed(() => weatherLocationSchema.safeParse(location).success);
const validationMessage = computed(() => {
	if (valid.value || (saved.value && !dirty.value)) {
		return '';
	}
	const issues = parsed.value.success ? [] : parsed.value.error.issues;
	if (saved.value) {
		return issues[0]?.message ?? 'Enter the required credentials.';
	}
	const issue = issues.find(({ path }) => typeof path[1] === 'string' && visited.has(path[1]));
	const missingKey = draft.type === 'weatherkit' && visited.has('privateKey') && !draft.privateKey.trim()
		|| apiKeyRequired.value && visited.has('apiKey') && !draft.apiKey.trim();
	return issue?.message ?? (missingKey ? 'Enter the required credentials.' : '');
});

watch(busy, value => emit('busy', value));
watch(dirty, value => emit('dirty', value));
watch(() => draft.type, () => {
	draft.apiKey = '';
	visited.delete('apiKey');
});
watch([draft, location], clearTest);
onBeforeUnmount(clearTest);

/** Reveal a draft field's validation only after the user leaves it. */
function visitField(event: FocusEvent): void {
	const field = event.target;
	if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.name) {
		visited.add(field.name);
	}
}

/** Cancel a test when its draft or input coordinates change. */
function clearTest(): void {
	probe?.abort();
	probe = undefined;
	testing.value = false;
	testFailure.value = '';
	result.value = undefined;
}

/** Stage a bounded .p8 file without sending its name or contents until Save or Test. */
async function uploadKey(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const key = input.files?.[0];
	input.value = '';
	if (!key) {
		return;
	}
	if (!key.name.toLowerCase().endsWith('.p8') || key.size > WEATHER_KEY_INPUT_LIMIT || !key.size) {
		failure.value = 'Choose a WeatherKit .p8 file of 4 KB or less.';
		return;
	}

	operation.value = 'reading';
	try {
		draft.privateKey = await key.text();
		filename.value = key.name;
		failure.value = '';
	}
	catch {
		failure.value = 'The key file could not be read.';
	}
	finally {
		operation.value = undefined;
	}
}

/** Fetch available products at the selected coordinates using the unsaved draft. */
async function test(): Promise<void> {
	if (!parsed.value.success || !valid.value || !validLocation.value || busy.value || testing.value) {
		return;
	}
	clearTest();
	const controller = new AbortController();
	probe = controller;
	testing.value = true;
	try {
		const data = await testWeatherSource(parsed.value.data, { ...location }, saved.value?.id, controller.signal);
		if (!controller.signal.aborted) {
			result.value = data;
		}
	}
	catch (error) {
		if (!controller.signal.aborted) {
			testFailure.value = errorMessage(error);
		}
	}
	finally {
		if (probe === controller) {
			probe = undefined;
			testing.value = false;
		}
	}
}

/** Save a valid pending source and reset write-only fields from the safe response. */
async function save(): Promise<void> {
	if (!parsed.value.success || !valid.value || !dirty.value || busy.value) {
		return;
	}
	clearTest();
	operation.value = 'saving';
	failure.value = '';
	try {
		saved.value = await saveWeatherSource(parsed.value.data, saved.value?.id);
		setForm(saved.value);
		emit('changed', 'Weather source saved.');
	}
	catch (error) {
		failure.value = errorMessage(error);
	}
	finally {
		operation.value = undefined;
	}
}

/** Route the close button, Escape, and backdrop through the same draft flow. */
function close(): Promise<void> {
	return closeUnsavedEditor({ blocked: busy.value, dirty: dirty.value, isDirty: () => dirty.value, key: 'weather-source',
		message: 'Save your changes to this weather source?', save, discard: () => emit('close') });
}

/** Confirm deleting a saved source and retain any reference conflict in context. */
async function remove(): Promise<void> {
	const record = saved.value;
	if (!record || busy.value || !await requestConfirmation({ title: 'Delete Weather Source?',
		message: `Delete ${record.name} and discard any unsaved changes?`, confirmLabel: 'Delete Weather Source', destructive: true })) {
		return;
	}
	clearTest();
	operation.value = 'deleting';
	failure.value = '';
	try {
		await deleteWeatherSource(record.id);
		emit('changed', 'Weather source deleted.');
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
		<form v-modal-focus="{ escape: close }" class="moirai-dialog resource-editor-modal external-resolver-editor weather-source-editor" role="dialog" aria-modal="true" aria-labelledby="weather-editor-title" novalidate @submit.prevent="save">
			<ResourceEditorHeader close-label="Close weather source" :disabled="busy" @close="close">
				<ResourceEditorTitle
					v-model="draft.name" heading-id="weather-editor-title" :fallback="saved ? 'Edit Weather Source' : 'New Weather Source'"
					editable :focus-on-create="!saved" :disabled="busy" maxlength="120" name="name" required @focusout="visitField"
				/>
			</ResourceEditorHeader>
			<div class="resource-editor-scroll">
				<fieldset v-if="!saved" class="program-type-options weather-type-options" :disabled="busy">
					<legend>Source type</legend>
					<label v-for="(option, type) in weatherSourceTypes" :key="type" :class="{ active: draft.type === type }">
						<input v-model="draft.type" type="radio" name="weather-type" :value="type" />
						<span class="program-type-radio" aria-hidden="true" />
						<span class="program-type-copy"><strong>{{ option.title }}</strong><small>{{ option.detail }}</small></span>
					</label>
				</fieldset>
				<p v-else class="program-type-fixed">{{ weatherSourceTypes[draft.type].title }}</p>

				<fieldset class="form-grid weather-source-form" :disabled="busy" @focusout="visitField">
					<label><span>Refresh interval (minutes)</span><input v-model.number="draft.refreshMinutes" name="refreshMinutes" type="number" min="2" max="60" required /></label>
					<template v-if="draft.type === 'weatherkit'">
						<label><span>Team ID</span><input v-model.trim="draft.teamId" name="teamId" maxlength="10" autocomplete="off" spellcheck="false" /></label>
						<label><span>Service ID</span><input v-model.trim="draft.serviceId" name="serviceId" maxlength="256" autocomplete="off" spellcheck="false" /></label>
						<label><span>Key ID</span><input v-model.trim="draft.keyId" name="keyId" maxlength="10" autocomplete="off" spellcheck="false" /></label>
						<label class="span-2"><span>{{ saved?.hasCredentials ? 'Replace private key' : 'Private key' }}</span>
							<textarea v-model="draft.privateKey" name="privateKey" :maxlength="WEATHER_KEY_INPUT_LIMIT" autocomplete="off" spellcheck="false" rows="3" @input="filename = ''" />
						</label>
						<input ref="file" type="file" accept=".p8" hidden @change="uploadKey" />
						<div class="weather-source-key-actions span-2">
							<button type="button" class="button secondary" @click="file?.click()">Upload .p8 file</button>
							<span v-if="filename" role="status">{{ filename }}</span>
							<span v-else-if="saved?.hasCredentials && !draft.privateKey" role="status">Key saved</span>
						</div>
					</template>
					<template v-else-if="draft.type === 'noaa'">
						<label class="span-2"><span>Contact email</span><input v-model.trim="draft.contact" name="contact" type="email" maxlength="254" autocomplete="email" /></label>
						<label><span>Forecast grid override</span><input v-model.trim="draft.grid" name="grid" maxlength="16" placeholder="Automatic · e.g. OTX/194,72" spellcheck="false" /></label>
						<label><span>Station override</span><input v-model.trim="draft.station" name="station" maxlength="12" placeholder="Automatic · e.g. MTLPS" spellcheck="false" /></label>
					</template>
					<template v-else-if="draft.type === 'open-meteo' || draft.type === 'openweathermap'">
						<label v-if="draft.type === 'open-meteo'" class="span-2"><span>API access</span>
							<select v-model="draft.access" name="access"><option value="public">Public (non-commercial)</option><option value="commercial">Commercial</option></select>
						</label>
						<p v-else class="span-2">Requires an API key with an OpenWeather One Call 4.0 subscription.</p>
						<label v-if="apiKeyRequired" class="span-2"><span>{{ saved?.hasCredentials ? 'Replace API key' : 'API key' }}</span>
							<input v-model="draft.apiKey" name="apiKey" type="password" :maxlength="WEATHER_API_KEY_LIMIT" autocomplete="new-password" spellcheck="false" />
						</label>
						<p v-if="apiKeyRequired && saved?.hasCredentials && !draft.apiKey" class="span-2">Leave blank to keep the saved API key.</p>
					</template>
					<template v-else>
						<label class="span-2"><span>GET endpoint</span><input v-model.trim="draft.endpoint" name="endpoint" maxlength="4096" placeholder="https://weather.example/current?lat={latitude}&amp;lon={longitude}" autocomplete="off" spellcheck="false" /></label>
						<label class="check span-2"><input v-model="draft.allowLan" type="checkbox" /><span>Allow this exact LAN origin</span></label>
						<label class="span-2"><span>Private request headers (JSON)</span><textarea v-model="draft.headers" name="headers" rows="2" maxlength="26000" spellcheck="false" autocomplete="off" /></label>
						<p v-if="saved?.hasCredentials" class="span-2">{{ sameOrigin ? 'Leave blank to keep saved headers or enter {} to clear them.' : 'Enter new headers for the changed origin, or enter {} to clear them.' }}</p>
						<label class="span-2"><span>JavaScript parser</span><textarea v-model="draft.script" name="script" class="external-resolver-script" rows="8" maxlength="16384" spellcheck="false" /></label>
						<p class="span-2">Define <code>parseCurrent(text, context)</code>, <code>parseDaily(text, context)</code>, or both. Return <code>{ readings }</code> or <code>{ days }</code> in metric units.</p>
					</template>
				</fieldset>

				<fieldset class="form-grid weather-source-form" :disabled="busy">
					<legend>Test location</legend>
					<label><span>Latitude</span><input v-model.number="location.latitude" type="number" min="-90" max="90" step="any" /></label>
					<label><span>Longitude</span><input v-model.number="location.longitude" type="number" min="-180" max="180" step="any" /></label>
					<div class="form-actions span-2">
						<button type="button" class="button secondary" :disabled="!valid || !validLocation || testing" @click="test">{{ testing ? 'Testing…' : 'Test Connection' }}</button>
					</div>
					<p v-if="testFailure" class="notice error span-2" role="alert">{{ testFailure }}</p>
					<div v-if="result" class="span-2" role="status">
						<p>{{ result.current ? 'Current conditions received.' : 'Current conditions unavailable.' }} {{ result.daily ? result.daily.length + ' forecast days received.' : 'Daily forecast unavailable.' }}</p>
						<p v-for="warning in result.warnings" :key="warning" class="notice warning">{{ warning }}</p>
						<details><summary>View normalized readings</summary><pre class="weather-test-result">{{ JSON.stringify(result, null, 2) }}</pre></details>
					</div>
				</fieldset>
				<p v-if="failure" class="notice error" role="alert">{{ failure }}</p>
			</div>
			<ResourceEditorActionBar
				resource-type="Weather Source" :pending="!saved || dirty" :save-label="saved ? 'Save' : 'Add'"
				:show-delete="Boolean(saved)" :busy="busy" :saving="operation === 'saving'" :deleting="operation === 'deleting'"
				:reset-disabled="!dirty" :save-disabled="!valid || !dirty" :validation-message="validationMessage" save-submits
				@close="close" @reset="setForm(saved)" @delete="remove" />
		</form>
	</div>
</template>
