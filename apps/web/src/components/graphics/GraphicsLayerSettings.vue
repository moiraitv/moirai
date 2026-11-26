<script setup lang="ts">
import { ChevronDown } from '@lucide/vue';
import { onBeforeUnmount, onMounted, ref } from 'vue';

const viewport = ref<HTMLElement>();
const content = ref<HTMLElement>();
const moreBelow = ref(false);
let observer: ResizeObserver | undefined;

/** Show the scroll cue only while settings remain below the viewport. */
function updateScrollCue(): void {
	const node = viewport.value;
	moreBelow.value = Boolean(node && node.scrollHeight - node.scrollTop - node.clientHeight > 1);
}

onMounted(() => {
	observer = new ResizeObserver(updateScrollCue);
	observer.observe(viewport.value!);
	observer.observe(content.value!);
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
	<div class="graphics-layer-settings">
		<div ref="viewport" class="graphics-layer-settings-scroll" role="region" aria-label="Layer settings" tabindex="0" @scroll.passive="updateScrollCue">
			<div ref="content"><slot /></div>
		</div>
		<div v-if="moreBelow" class="graphics-layer-settings-scroll-cue" aria-hidden="true">
			<ChevronDown :size="16" />
		</div>
	</div>
</template>
