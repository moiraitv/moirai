<script setup lang="ts">
import { computed } from 'vue';
import { FileText } from '@lucide/vue';
import type { SchedulingProgram } from '@moirai/shared';
import type { ProgramInspection } from '@moirai/shared/api-contracts';
import SequenceGuidePreview from './SequenceGuidePreview.vue';
import SequenceSourcePreview from './SequenceSourcePreview.vue';
const props = defineProps<{ program: SchedulingProgram; programs: Map<string, Pick<SchedulingProgram, 'id' | 'name'>>; statuses: Map<string, ProgramInspection['status']> }>();
const emit = defineEmits<{ select: [id: string] }>();
const programNames = computed(() => new Map([...props.programs].map(([id, program]) => [id, program.name])));
const entries = computed(() => props.program.config.type === 'sequence' ? props.program.config.entries : []);
const orderingLabel = computed(() => props.program.config.type === 'sequence' ? ({ ordered: 'Ordered', 'shuffled-blocks': 'Shuffled blocks', 'shuffled-allocations': 'Shuffled allocations', 'balanced-rotation': 'Balanced rotation', chance: 'Chance' }[props.program.config.ordering?.type ?? 'ordered']) : 'Ordered');
const chance = computed(() => props.program.config.type === 'sequence' && props.program.config.ordering?.type === 'chance');
const cycleCount = computed(() => entries.value.reduce((sum, entry) => sum + (chance.value ? Number(entry.count > 0) : entry.count), 0));
/** Describe a step’s probability or item count without simulating playback. */
function itemCountLabel(count: number): string {
	return chance.value ? `${count}% chance` : `${count} ${count === 1 ? 'Item' : 'Items'}`;
}
</script>
<template>
	<section v-if="program.config.type === 'sequence'" class="program-inspector-section program-sequence-configuration">
		<h3 class="eyebrow">Sequence Configuration</h3>
		<p class="program-sequence-total">{{ chance ? 'Up to ' : '' }}{{ cycleCount }} {{ cycleCount === 1 ? 'item' : 'items' }} per cycle</p>
		<p>{{ orderingLabel }} · Steps shown in authored order</p>
		<ol class="program-source-list">
			<li v-for="(entry, index) in entries" :key="entry.id">
				<button type="button" class="program-source-block" :disabled="!programs.has(entry.programId)" :aria-label="`${index + 1}. ${programs.get(entry.programId)?.name ?? 'Missing Program'}, ${itemCountLabel(entry.count)}`" @click="emit('select', entry.programId)">
					<span class="program-source-index" aria-hidden="true">{{ index + 1 }}</span>
					<SequenceSourcePreview v-if="programs.has(entry.programId) && statuses.get(entry.programId)?.previewItems.length" :items="statuses.get(entry.programId)!.previewItems" :indexed-count="statuses.get(entry.programId)!.indexedItemCount" />
					<span v-else class="program-source-placeholder" aria-hidden="true"><FileText :size="16" /></span>
					<span class="program-source-copy"><strong :title="programs.get(entry.programId)?.name ?? 'Missing Program'">{{ programs.get(entry.programId)?.name ?? 'Missing Program' }}</strong><small>{{ itemCountLabel(entry.count) }}</small></span>
				</button>
			</li>
		</ol>
		<p>{{ program.config.repeat ? 'Repeats after each cycle.' : 'Plays the sequence once.' }}</p>
		<SequenceGuidePreview :config="program.config" :program-id="program.id" :program-names="programNames" />
	</section>
</template>
