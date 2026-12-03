<script setup lang="ts">
import { ref, watch } from 'vue';
import { segmentFadePresetIds, type GraphicsPreset, type SegmentTransitions } from '@moirai/shared';
import { api } from '../../api';

const props = withDefaults(defineProps<{ active?: boolean; inherit?: boolean }>(), { active: true });
const model = defineModel<SegmentTransitions | undefined>();
const presets = ref<GraphicsPreset[] | null>(null);
const loading = ref(false);
const failed = ref(false);

/** Keep leave first to match the order of a cut. */
const labels = { leave: 'Segment Leave', enter: 'Segment Enter' } as const;

/** Load choices when the containing controls become available. */
async function load(): Promise<void> {
	if (presets.value || loading.value) {
		return;
	}
	loading.value = true;
	failed.value = false;
	try {
		presets.value = await api.graphicsPresets();
	}
	catch {
		failed.value = true;
	}
	finally {
		loading.value = false;
	}
}

/** Send an empty pair when both sides return to inheritance. */
function change(edge: keyof typeof labels, event: Event): void {
	const value = (event.target as HTMLSelectElement).value;
	const next = { ...model.value };
	if (value === 'inherit') {
		delete next[edge];
	}
	else {
		next[edge] = value || null;
	}
	model.value = next;
}

/** Keep the opposite-direction bundled fade out of this selector. */
function choices(edge: keyof typeof labels): GraphicsPreset[] {
	const opposite = edge === 'leave' ? segmentFadePresetIds.enter : segmentFadePresetIds.leave;
	return (presets.value ?? []).filter(preset => preset.id !== opposite);
}

watch(() => props.active, active => {
	if (active) {
		void load();
	}
}, { immediate: true });
</script>

<template>
	<div class="segment-transition-selectors">
		<div class="intro-credit-skipping-fields">
			<label v-for="(label, edge) in labels" :key="edge">
				<span>{{ label }}</span>
				<select :value="loading ? 'loading' : failed ? 'failed' : model?.[edge] === undefined && inherit ? 'inherit' : model?.[edge] ?? ''" :disabled="!presets" @change="change(edge, $event)">
					<option v-if="loading" value="loading">Loading graphics presets…</option>
					<option v-if="failed" value="failed">Graphics presets unavailable</option>
					<option v-if="inherit" value="inherit">Inherit</option>
					<option value="">None</option>
					<option v-if="presets && model?.[edge] && !choices(edge).some(preset => preset.id === model?.[edge])" :value="model?.[edge]">Selected preset unavailable</option>
					<option v-for="preset in choices(edge)" :key="preset.id" :value="preset.id">{{ preset.name }}</option>
				</select>
			</label>
		</div>
		<p v-if="loading" class="sr-only" role="status">Loading graphics presets…</p>
		<p v-else-if="failed" class="notice error" role="alert">Could not load graphics presets. <button class="button secondary" type="button" @click="load">Retry</button></p>
	</div>
</template>
