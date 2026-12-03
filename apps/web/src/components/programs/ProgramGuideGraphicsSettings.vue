<script setup lang="ts">
import { ChevronDown, Plus, Trash2 } from '@lucide/vue';
import { MAX_PROGRAM_METADATA_FIELDS, MAX_PROGRAM_METADATA_KEY_LENGTH, MAX_PROGRAM_METADATA_VALUE_LENGTH, programMetadataKeySchema, type GraphicsAssignment, type IntroCreditSkipping } from '@moirai/shared';
import { computed, ref, useId } from 'vue';
import FormDisclosure from '../FormDisclosure.vue';
import GraphicsAssignmentEditor from '../graphics/GraphicsAssignmentEditor.vue';
import IntroCreditSkippingEditor from '../IntroCreditSkippingEditor.vue';
import ProgramMarkerActions from './ProgramMarkerActions.vue';
import TwoStepActionButton from '../TwoStepActionButton.vue';
import { randomUuid } from '../../random-uuid';

defineProps<{ disabled: boolean; step: number; externalMedia: boolean; programId: string | null }>();
const graphics = defineModel<GraphicsAssignment | undefined>('graphics');
const skipping = defineModel<IntroCreditSkipping | undefined>('skipping');
const rows = defineModel<Array<{ id: string; key: string; value: string }>>('metadataRows', { required: true });
const open = ref(false);
const metadataHeadingId = useId();
const duplicateKeys = computed(() => {
	const seen = new Set<string>();
	return new Set(rows.value.flatMap(({ key }) => {
		if (seen.has(key)) {
			return [key];
		}
		seen.add(key);
		return [];
	}));
});
</script>

<template>
	<FormDisclosure v-model:open="open" class="program-guide-graphics">
		<template #summary>
			<div class="program-section-heading">
				<span>{{ step }}</span>
				<div class="program-section-heading-copy">
					<strong>Guide and Graphics — optional</strong>
					<p class="program-section-description">{{ externalMedia ? 'Set on-screen graphics and add custom metadata.' : 'Set on-screen graphics, intro and credits behavior, and custom metadata.' }}</p>
				</div>
			</div>
			<ChevronDown class="form-disclosure-chevron" :size="22" aria-hidden="true" />
		</template>
		<div class="program-guide-graphics-settings">
			<GraphicsAssignmentEditor v-model="graphics" unframed :active="open" description="These graphics follow this Program wherever it plays." />
			<IntroCreditSkippingEditor v-if="!externalMedia" v-model="skipping" unframed :active="open" description="Applies when this Program is selected, including within a Sequence.">
				<template v-if="programId" #actions>
					<ProgramMarkerActions :key="programId" :program-id="programId" :disabled="disabled" :active="open" />
				</template>
			</IntroCreditSkippingEditor>
			<section class="program-metadata-fields" :aria-labelledby="metadataHeadingId">
				<h3 :id="metadataHeadingId">Metadata</h3>
				<p>Use <code v-pre>{{ program.metadata.showcase_actor }}</code> to display a field named <code>showcase_actor</code>. A blank value clears any inherited value for that key.</p>
				<div v-for="(row, index) in rows" :key="row.id" class="program-metadata-row">
					<label>
						<span>Key</span>
						<input
							v-model="row.key" :disabled="disabled" :maxlength="MAX_PROGRAM_METADATA_KEY_LENGTH" spellcheck="false" placeholder="showcase_actor"
							:aria-invalid="!programMetadataKeySchema.safeParse(row.key).success || duplicateKeys.has(row.key)" :aria-describedby="`${row.id}-metadata-error`" />
						<small :id="`${row.id}-metadata-error`">
							{{ duplicateKeys.has(row.key) ? 'Each key must be unique.' : !programMetadataKeySchema.safeParse(row.key).success ? 'Use a valid name with letters, digits, or underscores. Start with a letter or underscore.' : '' }}
						</small>
					</label>
					<label><span>Value</span><input v-model="row.value" :disabled="disabled" :maxlength="MAX_PROGRAM_METADATA_VALUE_LENGTH" placeholder="Sigourney Weaver" /></label>
					<TwoStepActionButton
						class="icon-button danger-icon" :disabled="disabled" :label="`Remove metadata field ${row.key || index + 1}`"
						:confirm-label="`Confirm remove metadata field ${row.key || index + 1}`" @confirm="rows.splice(index, 1)">
						<Trash2 :size="16" aria-hidden="true" />
					</TwoStepActionButton>
				</div>
				<button
					type="button" class="button secondary" :disabled="disabled || rows.length >= MAX_PROGRAM_METADATA_FIELDS"
					@click="rows.push({ id: randomUuid(), key: '', value: '' })"><Plus :size="16" aria-hidden="true" />Add field</button>
			</section>
		</div>
	</FormDisclosure>
</template>
