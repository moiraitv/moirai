import { onMounted, onUnmounted, ref, shallowRef } from 'vue';
import type { BackgroundActivitySnapshot } from '@moirai/shared/api-contracts';
import { api } from '../api';
import { liveEvents } from '../live-events';

/** Recover missed notifications and refresh the rolling history even when work is idle. */
const FALLBACK_REFRESH_MS = 15_000;

/** Load the Status panel while it is mounted, preserving the last snapshot through failures. */
export function useBackgroundActivity() {
	const snapshot = shallowRef<BackgroundActivitySnapshot>();
	const failed = ref(false);
	const refreshing = ref(false);
	const controller = new AbortController();
	let needsRefresh = false;
	let stopEvents: (() => void) | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;

	/** Allow only one read at a time and follow up when an event arrived during that read. */
	async function refresh(): Promise<void> {
		if (refreshing.value) {
			needsRefresh = true;
			return;
		}
		refreshing.value = true;
		try {
			snapshot.value = await api.backgroundActivity(controller.signal);
			failed.value = false;
		}
		catch {
			failed.value = !controller.signal.aborted;
		}
		finally {
			refreshing.value = false;
			if (needsRefresh && !controller.signal.aborted) {
				needsRefresh = false;
				void refresh();
			}
		}
	}

	onMounted(() => {
		stopEvents = liveEvents.subscribe((event) => {
			if (event.type === 'system.ready' || event.type === 'background-activity.changed') {
				void refresh();
			}
		});
		void refresh();
		timer = setInterval(() => void refresh(), FALLBACK_REFRESH_MS);
	});
	onUnmounted(() => {
		stopEvents?.();
		clearInterval(timer);
		controller.abort();
	});

	return { snapshot, failed, refreshing, refresh };
}
