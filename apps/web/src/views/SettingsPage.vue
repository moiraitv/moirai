<script setup lang="ts">
import { Database, MonitorPlay, Server, Workflow } from '@lucide/vue';
import { computed, reactive, ref } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { useDraftProtection } from '../draft-protection';
import { requestConfirmation } from '../confirmation';
import MediaServersSettingsPanel from '../components/media-servers/MediaServersSettingsPanel.vue';
import PageHeader from '../components/PageHeader.vue';
import SettingsTabs from '../components/SettingsTabs.vue';
import PlaybackSettingsPanel from '../components/PlaybackSettingsPanel.vue';
import DataSourcesSettingsPanel from '../components/DataSourcesSettingsPanel.vue';
import IntroCreditMarkerSettingsPanel from '../components/IntroCreditMarkerSettingsPanel.vue';
import AiSettingsPanel from '../components/AiSettingsPanel.vue';
import BackupSettingsPanel from '../components/BackupSettingsPanel.vue';
import TransientToast from '../components/TransientToast.vue';

const route = useRoute();
const router = useRouter();
const activeTab = computed({
	get: () => String(route.params.section),
	set: (section: string) => {
		void router.push({ path: `/settings/${section}`, query: route.query, hash: route.hash });
	},
});
const dirty = reactive({ playback: false, dataSources: false, markers: false, ai: false, backups: false });
const saving = reactive({ playback: false, dataSources: false, markers: false, ai: false, backups: false });
const attention = reactive({ playback: false, mediaServers: false, dataSources: false, ai: false, backups: false });
const message = ref('');
const mediaServersDirty = ref(false);
const mediaServersBusy = ref(false);
const restoring = ref(false);
const sections = computed(() => [
	{ id: 'playback', label: 'Playback', icon: MonitorPlay, dirty: dirty.playback, attention: attention.playback, to: { path: '/settings/playback', query: route.query, hash: route.hash } },
	{ id: 'media-servers', label: 'Media Servers', icon: Server, dirty: mediaServersDirty.value, attention: attention.mediaServers, to: { path: '/settings/media-servers', query: route.query, hash: route.hash } },
	{ id: 'data-sources', label: 'Data Sources', icon: Workflow, dirty: dirty.ai || dirty.dataSources || dirty.markers, attention: attention.ai || attention.dataSources, to: { path: '/settings/data-sources', query: route.query, hash: route.hash } },
	{ id: 'backups', label: 'Backups', icon: Database, dirty: dirty.backups, attention: attention.backups, to: { path: '/settings/backups', query: route.query, hash: route.hash } },
]);
const unsavedSections = computed(() => sections.value.filter(section => section.dirty).map(section => section.label));
const busy = computed(() => mediaServersBusy.value || Object.values(saving).some(Boolean));
useDraftProtection(() => !restoring.value && unsavedSections.value.length > 0);
onBeforeRouteLeave(async () => !busy.value && (!unsavedSections.value.length || await requestConfirmation({
	key: 'discard-settings', title: 'Discard Unsaved Changes?',
	message: `Leave without saving changes to ${unsavedSections.value.join(', ')}?`,
	confirmLabel: 'Discard Changes', cancelLabel: 'Keep Editing', destructive: true,
})));

/** Protect drafts in every tab before restoring saved configuration. */
async function beforeRestore(): Promise<boolean> {
	if (saving.playback || saving.dataSources || saving.markers || saving.ai || mediaServersBusy.value) {
		return false;
	}
	return !unsavedSections.value.length || await requestConfirmation({
		title: 'Discard Unsaved Settings?', message: `Restoring will discard changes to ${unsavedSections.value.join(', ')}. Continue with the restore?`,
		confirmLabel: 'Continue', destructive: true,
	});
}
</script>

<template>
	<section class="settings-page">
		<PageHeader hide-help eyebrow="Application settings" title="Settings" description="Manage playback, content selection, and backups." />
		<SettingsTabs v-model="activeTab" :sections="sections">
			<template #playback><PlaybackSettingsPanel @dirty="dirty.playback = $event" @saving="saving.playback = $event" @attention="attention.playback = $event" @saved="message = $event" /></template>
			<template #media-servers><MediaServersSettingsPanel @dirty="mediaServersDirty = $event" @busy="mediaServersBusy = $event" @attention="attention.mediaServers = $event" @saved="message = $event" /></template>
			<template #data-sources>
				<div class="settings-tab-editor" data-disclosure-layout>
					<AiSettingsPanel @dirty="dirty.ai = $event" @saving="saving.ai = $event" @attention="attention.ai = $event" @saved="message = $event" />
					<IntroCreditMarkerSettingsPanel data-disclosure-item @dirty="dirty.markers = $event" @saving="saving.markers = $event" @saved="message = $event" />
					<DataSourcesSettingsPanel data-disclosure-item @dirty="dirty.dataSources = $event" @saving="saving.dataSources = $event" @attention="attention.dataSources = $event" @saved="message = $event" />
				</div>
			</template>
			<template #backups><BackupSettingsPanel :before-restore="beforeRestore" @dirty="dirty.backups = $event" @saving="saving.backups = $event" @attention="attention.backups = $event" @restoring="restoring = true" @saved="message = $event" /></template>
		</SettingsTabs>
		<TransientToast v-if="message" :message="message" @close="message = ''" />
	</section>
</template>
