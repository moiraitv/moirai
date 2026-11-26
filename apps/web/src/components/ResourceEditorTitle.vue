<script setup lang="ts">
import { Pencil } from '@lucide/vue';
import { ref, watch } from 'vue';

defineOptions({ inheritAttrs: false });
const props = defineProps<{
	headingId: string;
	fallback: string;
	label?: string;
	editable?: boolean;
	disabled?: boolean;
	focusOnCreate?: boolean;
}>();

const name = defineModel<string>({ required: true });
const input = ref<HTMLInputElement>();
let attemptedInitialFocus = false;

watch([input, () => props.focusOnCreate, () => props.disabled], ([field, creating, disabled]) => {
	if (!creating) {
		attemptedInitialFocus = false;
		return;
	}
	if (!field || disabled || attemptedInitialFocus) {
		return;
	}

	// When a draft finishes loading, leave focus alone if the user has already moved it.
	attemptedInitialFocus = true;
	const active = document.activeElement;
	const editor = field.closest('[role="dialog"]');
	if (editor && !field.closest('[inert]') && (active === editor || active === document.body)) {
		field.focus({ preventScroll: true });
	}
}, { flush: 'post' });
</script>

<template>
	<h2 :id="headingId" :class="{ 'sr-only': editable }">{{ name?.trim() || fallback }}</h2>
	<label v-if="editable" class="resource-editor-title-field">
		<Pencil :size="16" aria-hidden="true" />
		<input
			ref="input" v-model="name" v-bind="$attrs"
			class="resource-editor-title-input" type="text" :aria-label="label ?? 'Name'" :placeholder="fallback" :disabled="disabled"
		/>
	</label>
</template>
