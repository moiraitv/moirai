<script setup lang="ts">
import { DIRECT_EXTERNAL_RESOLVER_ID, type SchedulingProgram } from '@moirai/shared';
import { ref, watch } from 'vue';
import { api } from '../../api';
import { errorMessage } from '../../error-message';
import { externalMediaTypes } from './program-catalog';

const props = defineProps<{ program: SchedulingProgram }>();
const sourceUrl = ref<string | null>();
const sourceError = ref('');
const resolverName = ref<string>();
watch(() => props.program.config.type === 'external-media' && props.program.config.sourceType === 'hls-live'
	? props.program.config.resolverId ?? DIRECT_EXTERNAL_RESOLVER_ID : '', async (id, _previous, onCleanup) => {
	resolverName.value = id === DIRECT_EXTERNAL_RESOLVER_ID ? 'Direct URL' : undefined;
	if (!id || id === DIRECT_EXTERNAL_RESOLVER_ID) {
		return;
	}
	let active = true;
	onCleanup(() => {
		active = false; 
	});
	try {
		const record = (await api.externalResolvers()).find(entry => entry.id === id);
		if (active) {
			resolverName.value = record ? record.name + (record.enabled ? '' : ' (disabled)') : 'Resolver unavailable';
		}
	}
	catch {
		if (active) {
			resolverName.value = 'Could not load resolver';
		}
	}
}, { immediate: true });

watch(() => [props.program.id, props.program.hasSourceUrl, props.program.updatedAt] as const, async ([id, configured], _previous, onCleanup) => {
	sourceError.value = '';
	sourceUrl.value = configured ? undefined : null;
	if (!configured) {
		return;
	}

	const controller = new AbortController();
	onCleanup(() => controller.abort());
	try {
		const source = await api.program(id, controller.signal);
		if (!controller.signal.aborted) {
			sourceUrl.value = source.sourceUrl ?? null;
		}
	}
	catch (cause) {
		if (!controller.signal.aborted) {
			sourceError.value = errorMessage(cause);
		}
	}
}, { immediate: true });
</script>

<template>
	<section v-if="program.config.type === 'external-media'" class="program-inspector-section">
		<h3>External source</h3>
		<p>{{ externalMediaTypes[program.config.sourceType] }}<template v-if="program.config.durationMs"> · {{ program.config.durationMs / 1000 }} seconds</template></p>
		<p v-if="resolverName">{{ resolverName }}</p>
		<p v-if="sourceUrl" class="program-inspector-source-url">{{ sourceUrl }}</p>
		<p v-else-if="sourceError" role="alert">{{ sourceError }}</p>
		<p v-else-if="sourceUrl === undefined" role="status">Loading source URL…</p>
		<p v-else role="status">Enter the source URL to restore playback.</p>
	</section>
</template>
