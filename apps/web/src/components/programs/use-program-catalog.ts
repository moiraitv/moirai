import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import type { ProgramCatalogQuery, ProgramCatalogResult, ProgramInspection } from '@moirai/shared/api-contracts';
import { api, ApiError } from '../../api';
import { errorMessage } from '../../error-message';
import { liveEvents } from '../../live-events';

/** Wait briefly for typing to settle before submitting another catalog search. */
const searchDelay = 200;
/** Coalesce related database and embedding progress into one current-page refresh. */
const refreshDelay = 1_000;

/** Catalog and inspection scopes supplied by the Programs route. */
interface ProgramCatalogOptions {
	enabled: () => boolean;
	query: () => ProgramCatalogQuery;
	inspectionId: () => string;
	onMissingInspection: (id: string) => void;
}

/** Own independent, cancellable catalog and inspection requests for the Programs view. */
export function useProgramCatalog(options: ProgramCatalogOptions) {
	const page = shallowRef<ProgramCatalogResult>();
	const inspection = shallowRef<ProgramInspection>();
	const pageLoading = ref(false);
	const inspectionLoading = ref(false);
	const pageError = ref('');
	const inspectionError = ref('');
	const queryKey = computed(() => options.enabled() ? JSON.stringify(options.query()) : '');
	const loadedKey = ref('');
	const pageMatchesQuery = computed(() => Boolean(page.value) && queryKey.value === loadedKey.value);
	const queryLoading = computed(() => pageLoading.value && !pageMatchesQuery.value);
	let pageController: AbortController | undefined;
	let inspectionController: AbortController | undefined;
	let searchTimer: ReturnType<typeof setTimeout> | undefined;
	let refreshTimer: ReturnType<typeof setTimeout> | undefined;
	let refreshing = false;
	let refreshPending = false;
	let disposed = false;

	/** Load the current query without allowing results from an older route to replace it. */
	async function loadPage(): Promise<void> {
		clearTimeout(searchTimer);
		pageController?.abort();
		const key = queryKey.value;
		if (!key || disposed) {
			return;
		}
		const controller = new AbortController();
		/** Check that the catalog request still belongs to the active query. */
		const current = () => !controller.signal.aborted && queryKey.value === key;
		pageController = controller;
		pageError.value = '';
		pageLoading.value = true;
		try {
			const result = await api.programCatalog(options.query(), controller.signal);
			if (current()) {
				page.value = result;
				loadedKey.value = key;
			}
		}
		catch (cause) {
			if (current()) {
				pageError.value = errorMessage(cause);
			}
		}
		finally {
			if (current()) {
				pageLoading.value = false;
			}
		}
	}

	/** Keep inspection independent of the page and clear selection only on a confirmed 404. */
	async function loadInspection(): Promise<void> {
		inspectionController?.abort();
		const id = options.inspectionId();
		if (!id || disposed) {
			return;
		}
		const controller = new AbortController();
		/** Check that this request still owns the active inspector selection. */
		const current = () => !controller.signal.aborted && options.inspectionId() === id;
		inspectionController = controller;
		inspectionError.value = '';
		inspectionLoading.value = true;
		try {
			const result = await api.programInspection(id, controller.signal);
			if (current()) {
				inspection.value = result;
			}
		}
		catch (cause) {
			if (current()) {
				if (cause instanceof ApiError && cause.status === 404) {
					options.onMissingInspection(id);
				}
				else {
					inspectionError.value = errorMessage(cause);
				}
			}
		}
		finally {
			if (current()) {
				inspectionLoading.value = false;
			}
		}
	}

	/** Refresh visible data after authored changes or progress without interrupting navigation. */
	function refresh(): void {
		if (disposed || !options.enabled()) {
			return;
		}
		refreshPending = true;
		if (refreshTimer || refreshing) {
			return;
		}
		refreshTimer = setTimeout(async () => {
			refreshTimer = undefined;
			if (pageLoading.value || inspectionLoading.value) {
				refresh();
				return;
			}
			refreshPending = false;
			refreshing = true;
			try {
				await Promise.all([loadPage(), loadInspection()]);
			}
			finally {
				refreshing = false;
				if (refreshPending) {
					refresh();
				}
			}
		}, refreshDelay);
	}

	let search = options.query().q;
	watch(queryKey, (key, previousKey) => {
		pageController?.abort();
		clearTimeout(searchTimer);
		pageError.value = '';
		pageLoading.value = Boolean(key);
		const nextSearch = options.query().q;
		if (key) {
			if (previousKey && nextSearch !== search) {
				searchTimer = setTimeout(() => void loadPage(), searchDelay);
			}
			else {
				void loadPage();
			}
		}
		search = nextSearch;
	}, { immediate: true });
	watch(options.inspectionId, id => {
		inspectionController?.abort();
		inspectionError.value = '';
		inspectionLoading.value = false;
		if (id && inspection.value?.program.id !== id) {
			inspection.value = undefined;
		}
		if (id) {
			void loadInspection();
		}
	}, { immediate: true });
	const unsubscribe = liveEvents.subscribe(event => {
		if (event.type === 'embeddings.changed' || event.type === 'timeline.changed'
			|| (event.type === 'scheduling.changed' && ['program', 'template', 'assignment'].includes(event.data.entity))) {
			refresh();
		}
	});
	onScopeDispose(() => {
		disposed = true;
		clearTimeout(searchTimer);
		clearTimeout(refreshTimer);
		pageController?.abort();
		inspectionController?.abort();
		unsubscribe();
	});
	return { page, pageLoading, pageMatchesQuery, queryLoading, pageError, inspection, inspectionLoading, inspectionError, loadPage, loadInspection, refresh };
}
