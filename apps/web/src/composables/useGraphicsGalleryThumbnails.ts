import { shallowRef, watch } from 'vue';
import type { CustomGraphicsCatalogEntry } from '@moirai/shared';
import { customGraphicsThumbnailPollMs, listCustomGraphicsCatalog } from '../custom-graphics';

/** Read cached artwork metadata for referenced layers and poll only while they are preparing. */
export function useGraphicsGalleryThumbnails(references: () => string) {
	const thumbnails = shallowRef<ReadonlyMap<string, CustomGraphicsCatalogEntry['thumbnail']>>();
	watch(references, (ids, _previous, onCleanup) => {
		thumbnails.value = undefined;
		if (!ids) {
			return;
		}
		const idsInUse = new Set(ids.split(','));
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		onCleanup(() => {
			controller.abort();
			clearTimeout(timer);
		});

		/** Keep usable cached images when a later metadata request fails. */
		async function load(): Promise<void> {
			try {
				const result = await listCustomGraphicsCatalog(controller.signal);
				if (controller.signal.aborted) {
					return;
				}
				const visible = result.filter(layer => idsInUse.has(layer.id));
				thumbnails.value = new Map(visible.map(layer => [layer.id, layer.thumbnail]));
				if (visible.some(layer => layer.thumbnail.state === 'pending')) {
					timer = setTimeout(load, customGraphicsThumbnailPollMs);
				}
			}
			catch {
				if (!controller.signal.aborted) {
					thumbnails.value = new Map([...(thumbnails.value ?? [])].filter(([, thumbnail]) => thumbnail.state === 'ready'));
				}
			}
		}
		void load();
	}, { immediate: true });
	return thumbnails;
}
