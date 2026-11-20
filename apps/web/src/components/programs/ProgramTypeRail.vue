<script setup lang="ts">
import type { ProgramConfig } from '@moirai/shared';

/** Program configuration modes supported by the editor. */
type ProgramType = ProgramConfig['type'];

/** Descriptions for the available editor modes. */
const options = {
	content: { title: 'Content', detail: 'Choose what can play' },
	similarity: { title: 'Similar Items', detail: 'Find related media' },
	theme: { title: 'Theme', detail: 'Find media matching a theme' },
	sequence: { title: 'Sequence', detail: 'Arrange programs in a custom order' },
	'external-media': { title: 'External Media', detail: 'Play a video file or live feed from a URL' },
};

const props = withDefaults(defineProps<{ modelValue: ProgramType; disabled?: boolean }>(), {
	disabled: false,
});
const emit = defineEmits<{ 'update:modelValue': [value: ProgramType] }>();

/** Select the editor mode represented by the clicked radio option. */
function select(value: ProgramType): void {
	if (props.disabled) {
		return;
	}

	emit('update:modelValue', value);
}
</script>

<template>
	<aside class="program-editor-rail">
		<h3 id="program-type-heading">Program type</h3>
		<p v-if="!disabled" id="program-type-description">Choose the kind of reusable rule you want to create.</p>
		<div v-if="disabled" class="program-type-fixed">
			<span class="program-type-radio" aria-hidden="true"></span>
			<span class="program-type-copy">
				<strong>{{ options[modelValue].title }}</strong>
				<small>{{ options[modelValue].detail }}</small>
			</span>
		</div>
		<div v-else class="program-type-options" role="radiogroup" aria-labelledby="program-type-heading" aria-describedby="program-type-description">
			<label v-for="(option, value) in options" :key="value" :class="{ active: modelValue === value }">
				<input :checked="modelValue === value" type="radio" :value="value" @change="select(value)" />
				<span class="program-type-radio" aria-hidden="true"></span>
				<span class="program-type-copy"><strong>{{ option.title }}</strong><small>{{ option.detail }}</small></span>
			</label>
		</div>
	</aside>
</template>
