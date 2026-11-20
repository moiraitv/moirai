import { ref } from 'vue';
import { defineStore } from 'pinia';
import type { ChannelSchedule, SchedulingOverview } from '@moirai/shared';
import { api } from '../api';
import { errorMessage } from '../error-message';

/** Shared authoritative scheduling resources used by editors and channel assignment controls. */
export const useSchedulingStore = defineStore('scheduling', () => {
	const overview = ref<SchedulingOverview | null>(null);
	const loading = ref(true);
	const loaded = ref(false);
	const error = ref('');
	let loadSequence = 0;
	const configuration = ref<SchedulingOverview | null>(null);
	const configurationError = ref('');
	let configurationSequence = 0;

	/** Publish a confirmed assignment and prevent older overview reads from replacing it. */
	function acceptSavedChannelSchedule(schedule: ChannelSchedule): void {
		if (!overview.value) {
			return;
		}

		loadSequence += 1;
		const schedules = overview.value.channelSchedules;
		const index = schedules.findIndex(existing => existing.channelId === schedule.channelId);
		if (index === -1) {
			schedules.push(schedule);
		}
		else {
			schedules[index] = schedule;
		}
	}

	/** Load the scheduling overview while ignoring superseded responses. */
	async function load(): Promise<void> {
		const sequence = ++loadSequence;
		if (!loaded.value) {
			loading.value = true;
		}
		try {
			const result = await api.schedulingOverview();
			if (sequence !== loadSequence) {
				return;
			}

			overview.value = result;
			loaded.value = true;
			error.value = '';
		}
		catch (cause) {
			if (sequence !== loadSequence) {
				return;
			}

			error.value = errorMessage(cause);
		}
		finally {
			if (sequence === loadSequence) {
				loading.value = false;
			}
		}
	}

	/** Read authored scheduling data for views that need assignments and names only. */
	async function loadConfiguration(): Promise<void> {
		const sequence = ++configurationSequence;
		configurationError.value = '';
		try {
			const result = await api.schedulingConfiguration();
			if (sequence === configurationSequence) {
				configuration.value = result;
			}
		}
		catch (cause) {
			if (sequence === configurationSequence) {
				configurationError.value = errorMessage(cause);
			}
		}
	}

	return { overview, loading, loaded, error, load, acceptSavedChannelSchedule, configuration, configurationError, loadConfiguration };
});
