<script setup lang="ts">
import { CircleAlert, CircleCheck, RefreshCw, Save } from '@lucide/vue';
import type { ChannelTimelineMaterializationStatus } from '@moirai/shared';
import DisabledActionHint from '../DisabledActionHint.vue';

const props = defineProps<{
	needsSave: boolean;
	saving: boolean;
	busy: boolean;
	applyingTimeline: boolean;
	materialization: ChannelTimelineMaterializationStatus | undefined;
	timeZone: string;
}>();
const emit = defineEmits<{ apply: [] }>();

/** Format the planned programming update in the scheduling time zone. */
function materializationTime(value: string | null | undefined): string {
	if (!value) {
		return '';
	}

	return new Intl.DateTimeFormat(undefined, {
		dateStyle: 'medium',
		timeStyle: 'short',
		timeZone: props.timeZone,
	}).format(new Date(value));
}
</script>

<template>
	<div class="channel-schedule-toolbar editor-surface">
		<span class="channel-schedule-save-state" :class="{ dirty: needsSave && !saving }" role="status">
			<Save v-if="saving" :size="22" aria-hidden="true" />
			<CircleAlert v-else-if="needsSave" :size="22" aria-hidden="true" />
			<CircleCheck v-else :size="22" aria-hidden="true" />
			<span>
				<strong>{{ saving ? 'Saving schedule…' : needsSave ? 'Unsaved changes' : 'All changes saved' }}</strong>
				<template v-if="!saving && !needsSave">
					<small v-if="materialization?.health === 'pending'">
						Programming update scheduled for {{ materializationTime(materialization.applyAfter) }}
					</small>
					<small v-else-if="materialization?.health === 'failed'">
						The last timeline update failed; the prior committed guide remains active.
					</small>
				</template>
			</span>
		</span>
		<div class="channel-schedule-toolbar-actions" :inert="busy">
			<DisabledActionHint
				v-if="needsSave"
				label="Apply After Current Item"
				message="Save the schedule before applying it after the current item."
			>
				<button type="button" class="button secondary" disabled>
					<RefreshCw :size="17" />Apply After Current Item
				</button>
			</DisabledActionHint>
			<button
				v-else-if="materialization?.health === 'pending'"
				type="button"
				class="button secondary"
				:disabled="applyingTimeline"
				@click="emit('apply')"
			>
				<RefreshCw :size="17" :class="{ spinning: applyingTimeline }" />
				{{ applyingTimeline ? 'Applying…' : 'Apply After Current Item' }}
			</button>
		</div>
	</div>
</template>
