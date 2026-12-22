import { computed, ref, watch } from 'vue';
import type { ExternalSourceHealth } from '@moirai/shared';
import { api } from '../api';
import { errorMessage } from '../error-message';

/** Refresh server observations only while the page needs them. No call probes a source. */
export function useExternalHealth(enabled: () => boolean = () => true) {
	const sources = ref<ExternalSourceHealth[]>();
	const error = ref('');
	const visible = computed(() => sources.value?.filter(source => source.state !== 'unknown'));
	const byId = computed(() => new Map(visible.value?.map(source => [source.programId, source])));

	watch(enabled, (visible, _, onCleanup) => {
		if (!visible) {
			return;
		}
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		const load = async () => {
			try {
				const result = await api.externalSourceHealth();
				if (!stopped) {
					sources.value = result;
					error.value = '';
				}
			}
			catch (cause) {
				if (!stopped) {
					error.value = errorMessage(cause);
				}
			}
			if (!stopped) {
				timer = setTimeout(load, 15_000);
			}
		};
		void load();
		onCleanup(() => {
			stopped = true;
			clearTimeout(timer);
		});
	}, { immediate: true });
	return { sources, visible, byId, error };
}
