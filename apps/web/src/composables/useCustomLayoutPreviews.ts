import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import { graphicsLayoutSize, resolveGraphicsGeometry, type CustomGraphicsLayoutPreview, type GraphicsLayer } from '@moirai/shared';
import { ApiError } from '../api';
import { previewCustomGraphicsLayout } from '../custom-graphics';
import { errorMessage } from '../error-message';

/** Wait for committed size edits to settle before fetching or rendering. */
const renderDelayMs = 250;

/** Path-free inputs shared by the layers at one preview position. */
type LayoutSample = Omit<CustomGraphicsLayoutPreview, 'width' | 'height'>;

/** Latest settled attempt and the last usable image for its context and definition. */
interface LayoutPreview {
	scope: string;
	definitionId: string;
	key: string;
	url?: string;
	error?: string;
}

/** Give a cancelling request or another editor a moment to release the server slot. */
function waitToRetry(signal: AbortSignal): Promise<void> {
	return new Promise(resolve => {
		const abort = () => {
			window.clearTimeout(timer);
			resolve();
		};
		const timer = window.setTimeout(() => {
			signal.removeEventListener('abort', abort);
			resolve();
		}, 1000);
		signal.addEventListener('abort', abort, { once: true });
	});
}

/** Render committed placements serially and retain their previous images through a resize. */
export function useCustomLayoutPreviews(layers: () => GraphicsLayer[], sample: () => LayoutSample, paused: () => boolean) {
	const previews = shallowRef(new Map<string, LayoutPreview>());
	const scope = computed(() => JSON.stringify(sample()));
	const jobs = computed(() => layers().flatMap(layer => {
		if (layer.kind !== 'custom') {
			return [];
		}
		const box = resolveGraphicsGeometry([layer], new Map(), graphicsLayoutSize).get(layer.id)?.size;
		if (!box) {
			return [];
		}
		const { width, height } = box;
		return [{ id: layer.id, definitionId: layer.customLayerId, width, height, key: JSON.stringify([layer.customLayerId, width, height]) }];
	}).sort((first, second) => first.id.localeCompare(second.id)));
	const fingerprint = computed(() => JSON.stringify(jobs.value.map(({ id, key }) => [id, key])));

	/** Revoke replaced or discarded images before exposing the next map to the canvas. */
	function publish(next: Map<string, LayoutPreview>): void {
		for (const [id, entry] of previews.value) {
			if (entry.url && entry.url !== next.get(id)?.url) {
				URL.revokeObjectURL(entry.url);
			}
		}
		previews.value = next;
	}

	watch([fingerprint, scope, paused], ([, currentScope, isPaused], _previous, onCleanup) => {
		const currentSample = sample();
		const currentJobs = jobs.value;
		const retained = new Map<string, LayoutPreview>();
		for (const { id, definitionId } of currentJobs) {
			const entry = previews.value.get(id);
			if (entry?.scope === currentScope && entry.definitionId === definitionId) {
				retained.set(id, entry);
			}
		}
		publish(retained);
		const pending = currentJobs.filter(job => retained.get(job.id)?.key !== job.key);
		if (isPaused || !pending.length) {
			return;
		}

		// Coalesce rapid edits and stop superseded work before its result can reach the canvas.
		const controller = new AbortController();
		const { signal } = controller;
		const timer = window.setTimeout(async () => {
			for (const { id, definitionId, width, height, key } of pending) {
				const entry: LayoutPreview = { scope: currentScope, definitionId, key };
				const render = () => previewCustomGraphicsLayout(definitionId, { ...currentSample, width, height }, signal);
				try {
					const image = await render().catch(async (cause: unknown) => {
						if (signal.aborted || !(cause instanceof ApiError) || cause.status !== 503) {
							throw cause;
						}
						await waitToRetry(signal);
						signal.throwIfAborted();
						return render();
					});
					if (signal.aborted) {
						return;
					}
					entry.url = URL.createObjectURL(image);
				}
				catch (cause) {
					if (signal.aborted) {
						return;
					}
					const previousUrl = retained.get(id)?.url;
					if (previousUrl) {
						entry.url = previousUrl;
					}
					entry.error = errorMessage(cause);
				}
				publish(new Map(previews.value).set(id, entry));
			}
		}, renderDelayMs);
		onCleanup(() => {
			window.clearTimeout(timer);
			controller.abort();
		});
	}, { immediate: true });
	onScopeDispose(() => publish(new Map()));

	/** Report only the error for the current request, even if an older image is shown. */
	function errorFor(id: string | undefined): string {
		const job = jobs.value.find(job => job.id === id);
		const entry = id ? previews.value.get(id) : undefined;
		return entry && entry.key === job?.key && entry.scope === scope.value ? entry.error ?? '' : '';
	}

	const images = computed(() => new Map([...previews.value].flatMap(([id, entry]) => entry.url ? [[id, entry.url] as const] : [])));
	return { images, errorFor };
}
