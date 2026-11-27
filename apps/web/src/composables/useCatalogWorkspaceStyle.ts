import { computed, ref, watch, type CSSProperties, type Ref } from 'vue';

/** Smallest workspace that leaves room for the toolbar, rows, and pagination. */
const minimumWorkspaceHeight = 320;

/** Fit a catalog below its headers and let the page scroll when the catalog needs more room. */
export function useCatalogWorkspaceStyle(workspace: Ref<HTMLElement | undefined>): Ref<CSSProperties> {
	const availableHeight = ref<number>();
	watch(workspace, (element, _previous, onCleanup) => {
		if (!element) {
			return;
		}

		/** Keep the workspace height stable when the document itself has been scrolled. */
		const measure = (): void => {
			const top = element.getBoundingClientRect().top + window.scrollY;
			availableHeight.value = Math.max(0, window.innerHeight - top - 20);
		};

		const page = element.parentElement;
		const shell = page?.parentElement;
		const sizes = new ResizeObserver(measure);

		/** Observe the headers and notices that can shift the catalog vertically. */
		const observePrecedingContent = (): void => {
			sizes.disconnect();
			for (const anchor of [element, page]) {
				for (let sibling = anchor?.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
					sizes.observe(sibling);
				}
			}
			measure();
		};

		const content = new MutationObserver(observePrecedingContent);
		if (page) {
			content.observe(page, { childList: true });
		}
		if (shell) {
			content.observe(shell, { childList: true });
		}
		observePrecedingContent();
		window.addEventListener('resize', measure);
		onCleanup(() => {
			content.disconnect();
			sizes.disconnect();
			window.removeEventListener('resize', measure);
		});
	});
	return computed(() => ({
		'--catalog-workspace-min-height': `${minimumWorkspaceHeight}px`,
		'--catalog-workspace-height': availableHeight.value === undefined ? undefined : `${availableHeight.value}px`,
		'--catalog-list-overscroll-y': (availableHeight.value ?? minimumWorkspaceHeight) < minimumWorkspaceHeight ? 'auto' : 'contain',
	}));
}
