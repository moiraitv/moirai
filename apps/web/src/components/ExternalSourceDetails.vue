<script setup lang="ts">
import type { ExternalSourceHealth } from '@moirai/shared';
import { playbackClientDurationLabel } from '../playback-session-format';
import { instantLabel } from '../time-format';
import StatusPill from './StatusPill.vue';

defineProps<{ source: ExternalSourceHealth }>();

/** Keep old observations distinguishable from a current check across day boundaries. */
function observedAt(at: number): string {
	return instantLabel(new Date(at).toISOString(), { dateStyle: 'short', timeStyle: 'short' });
}
</script>
<template>
	<span class="external-source-details">
		<StatusPill :value="source.state" />
		<small v-if="source.outageSince">Outage for {{ playbackClientDurationLabel(new Date(source.outageSince).toISOString()) }}</small>
		<small v-if="source.checkedAt">Last checked {{ observedAt(source.checkedAt) }}</small>
		<small v-else-if="source.state !== 'disabled'">No checks recorded</small>
		<small v-if="source.lastAvailableAt && source.lastAvailableAt !== source.checkedAt">Last available {{ observedAt(source.lastAvailableAt) }}</small>
		<small v-if="source.reason">{{ source.reason }}</small>
		<small v-if="source.providerCheck === false && source.state !== 'disabled'">Playback only · No provider check</small>
	</span>
</template>
