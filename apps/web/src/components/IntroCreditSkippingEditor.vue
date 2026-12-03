<script setup lang="ts">
import { ChevronDown } from '@lucide/vue';
import { ref, useId } from 'vue';
import type { IntroCreditSkipping, SegmentTransitions } from '@moirai/shared';
import FormDisclosure from './FormDisclosure.vue';
import SegmentTransitionSelectors from './graphics/SegmentTransitionSelectors.vue';

defineProps<{ description: string; unframed?: boolean; active?: boolean }>();
const model = defineModel<IntroCreditSkipping | undefined>();
const open = ref(false);
const headingId = useId();

/** Present the two independently inherited parts of an airing. */
const markerKinds = { intro: 'Intro', credits: 'Credits' } as const;

/** Change one choice while retaining the other and allowing an explicit reset to inheritance. */
function change(kind: keyof typeof markerKinds, event: Event): void {
	const value = (event.target as HTMLSelectElement).value as NonNullable<IntroCreditSkipping[typeof kind]>;
	model.value = { ...model.value, [kind]: value };
}

/** Send an empty pair when both transitions return to inheritance. */
function changeTransitions(transitions: SegmentTransitions | undefined): void {
	model.value = { ...model.value, transitions: transitions ?? {} };
}
</script>

<template>
	<component
		:is="unframed ? 'section' : FormDisclosure" :open="unframed ? undefined : open" :aria-labelledby="unframed ? headingId : undefined"
		class="intro-credit-skipping" :class="{ 'is-unframed': unframed }" @update:open="open = $event">
		<template #summary>
			<span v-if="$slots.icon" class="form-disclosure-icon" aria-hidden="true"><slot name="icon" /></span>
			<strong class="form-disclosure-copy">Intro and credits</strong><ChevronDown class="form-disclosure-chevron" :size="20" aria-hidden="true" />
		</template>
		<div v-if="unframed" class="intro-credit-skipping-heading">
			<h3 :id="headingId">Intro and credits</h3>
			<slot name="actions" />
		</div>
		<div class="intro-credit-skipping-fields">
			<label v-for="(label, kind) in markerKinds" :key="kind">
				<span>{{ label }}</span>
				<select :value="model?.[kind] ?? 'inherit'" @change="change(kind, $event)">
					<option value="inherit">Inherit</option>
					<option value="skip">Skip</option>
					<option value="play">Play</option>
				</select>
			</label>
		</div>
		<SegmentTransitionSelectors :model-value="model?.transitions" :active="unframed ? active ?? false : open" inherit @update:model-value="changeTransitions" />
		<p class="field-hint">{{ description }}</p>
	</component>
</template>
