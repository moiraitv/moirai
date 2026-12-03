<script setup lang="ts">
import { computed, ref } from 'vue';
import { CalendarClock, Library, Scissors } from '@lucide/vue';
import { countLabel, type Channel, type Library as LibraryRecord } from '@moirai/shared';
import type { MarkerActivityItem, RecentActivity } from '@moirai/shared/api-contracts';
import { useBackgroundActivity } from '../composables/useBackgroundActivity';
import { instantLabel } from '../time-format';
import LoadingState from './LoadingState.vue';

const props = defineProps<{ libraries: LibraryRecord[]; channels: Channel[] }>();
const { snapshot, failed, refreshing, refresh } = useBackgroundActivity();
const showAll = ref(false);

/** Keep the dashboard compact while allowing operators to inspect all retained outcomes. */
const VISIBLE_RECENT_ROWS = 5;

/** Labels aligned with the phases emitted by the corresponding worker. */
const phaseLabels = {
	discovering: 'Discovering media',
	processing: 'Processing media',
	finalizing: 'Finalizing sync',
	waiting: 'Waiting for a worker',
	checking: 'Checking schedules',
	generating: 'Generating schedule',
	lookup: 'Looking up markers',
	'detect-intro': 'Detecting intro',
	'detect-credits': 'Detecting credits',
};

/** Labels for terminal operations that used the shared outcome contract. */
const outcomeLabels = {
	complete: 'Completed', partial: 'Partially completed', failed: 'Failed', cancelled: 'Cancelled',
};

const libraryNames = computed(() => new Map(props.libraries.map(library => [library.id, library.name])));
const channelNames = computed(() => new Map(props.channels.map(channel => [channel.id, channel.name])));
const hasActive = computed(() => Boolean(snapshot.value
	&& (snapshot.value.scans.length || snapshot.value.schedules.length || snapshot.value.markers)));
const recentRows = computed(() => showAll.value
	? snapshot.value?.recent ?? []
	: snapshot.value?.recent.slice(0, VISIBLE_RECENT_ROWS) ?? []);

/** Open the existing library or schedule page for an observed resource. */
function activityLink(kind: 'scan' | 'schedule', id: string): string {
	return kind === 'scan' ? `/libraries/${encodeURIComponent(id)}` : `/schedules/channels/${encodeURIComponent(id)}`;
}

/** Open the media item's existing detail page. */
function markerLink(item: MarkerActivityItem): string {
	return `/libraries/${encodeURIComponent(item.libraryId)}/items/${encodeURIComponent(item.id)}`;
}

/** Give each recent row a resource label, available link, and concise result. */
function recentDetails(activity: RecentActivity): { name: string; link?: string; detail: string } {
	if (activity.kind === 'marker-checks') {
		const { complete, failed, cancelled } = activity.counts;
		const detail = [
			complete ? `${complete.toLocaleString()} completed` : '',
			failed ? `${failed.toLocaleString()} failed` : '',
			cancelled ? `${cancelled.toLocaleString()} cancelled` : '',
		].filter(Boolean).join(' · ');
		return { name: 'Automatic marker checks', detail };
	}

	const outcome = outcomeLabels[activity.outcome];
	if (activity.kind === 'marker-refresh') {
		return { name: activity.item.title, link: markerLink(activity.item), detail: `Marker refresh · ${outcome}` };
	}
	if (activity.kind === 'scan') {
		const name = libraryNames.value.get(activity.libraryId);
		return { name: name ?? 'Library', ...(name ? { link: activityLink('scan', activity.libraryId) } : {}), detail: `Library sync · ${outcome}` };
	}

	const name = activity.channelId ? channelNames.value.get(activity.channelId) : undefined;
	return {
		name: name ?? 'Schedules',
		...(name && activity.channelId ? { link: activityLink('schedule', activity.channelId) } : {}),
		detail: `Schedule generation · ${outcome}`,
	};
}

const presentedRecent = computed(() => recentRows.value.map(activity => ({ activity, ...recentDetails(activity) })));
</script>

<template>
	<section class="background-activity" aria-labelledby="background-activity-heading">
		<div class="section-heading">
			<div>
				<p class="eyebrow">System jobs</p>
				<h2 id="background-activity-heading">Background activity</h2>
			</div>
		</div>
		<div v-if="failed" class="notice" :class="snapshot ? 'warning' : 'error'" role="status">
			{{ snapshot ? 'Activity could not be refreshed. Showing the last update.' : 'Activity could not be loaded.' }}
			<button class="button secondary" type="button" :disabled="refreshing" @click="refresh">Retry activity</button>
		</div>
		<LoadingState v-if="!snapshot && !failed" label="Loading background activity…" />
		<template v-if="snapshot">
			<ul v-if="hasActive" class="list-panel background-activity-list">
				<li v-for="scan in snapshot.scans" :key="scan.id" class="list-row background-activity-row">
					<span class="media-glyph"><Library :size="18" aria-hidden="true" /></span>
					<div class="grow">
						<RouterLink v-if="libraryNames.has(scan.libraryId)" :to="activityLink('scan', scan.libraryId)">
							<strong>{{ libraryNames.get(scan.libraryId) }}</strong>
						</RouterLink>
						<strong v-else>Library sync</strong>
						<small>
							{{ phaseLabels[scan.progress.phase] }}
							<template v-if="scan.progress.totalCount !== null">
								· {{ scan.progress.processedCount.toLocaleString() }} of {{ countLabel(scan.progress.totalCount, 'item') }}
							</template>
						</small>
						<progress
							v-if="scan.progress.totalCount"
							:aria-label="`Sync progress for ${libraryNames.get(scan.libraryId) ?? 'library'}`"
							:max="scan.progress.totalCount"
							:value="scan.progress.processedCount"
						/>
					</div>
				</li>
				<li v-for="schedule in snapshot.schedules" :key="schedule.id" class="list-row background-activity-row">
					<span class="media-glyph"><CalendarClock :size="18" aria-hidden="true" /></span>
					<div class="grow">
						<RouterLink v-if="schedule.channelId && channelNames.has(schedule.channelId)" :to="activityLink('schedule', schedule.channelId)">
							<strong>{{ channelNames.get(schedule.channelId) }}</strong>
						</RouterLink>
						<strong v-else>Schedules</strong>
						<small>{{ phaseLabels[schedule.phase] }}</small>
					</div>
				</li>
				<li v-if="snapshot.markers" class="list-row background-activity-row">
					<span class="media-glyph"><Scissors :size="18" aria-hidden="true" /></span>
					<div class="grow">
						<strong>Intro and credit markers</strong>
						<small v-if="snapshot.markers.active">
							{{ phaseLabels[snapshot.markers.active.phase] }} for
							<RouterLink :to="markerLink(snapshot.markers.active.item)">{{ snapshot.markers.active.item.title }}</RouterLink>
						</small>
					</div>
					<small>{{ countLabel(snapshot.markers.queuedCount, 'item') }} queued</small>
				</li>
			</ul>
			<p v-else class="background-activity-idle">No background work in progress.</p>
			<h3>Last 10 minutes</h3>
			<ul v-if="presentedRecent.length" class="list-panel background-activity-list">
				<li
					v-for="{ activity, name, link, detail } in presentedRecent"
					:key="activity.kind === 'marker-checks' ? activity.kind : activity.id"
					class="list-row background-activity-row"
				>
					<div class="grow">
						<RouterLink v-if="link" :to="link"><strong>{{ name }}</strong></RouterLink>
						<strong v-else>{{ name }}</strong>
						<small>{{ detail }}</small>
					</div>
					<time :datetime="activity.finishedAt">{{ instantLabel(activity.finishedAt, { timeStyle: 'short' }) }}</time>
				</li>
			</ul>
			<p v-else class="background-activity-idle">No recent activity.</p>
			<button
				v-if="snapshot.recent.length > VISIBLE_RECENT_ROWS"
				class="button secondary background-activity-more"
				type="button"
				:aria-expanded="showAll"
				@click="showAll = !showAll"
			>{{ showAll ? 'Show less' : 'Show all' }}</button>
		</template>
	</section>
</template>
