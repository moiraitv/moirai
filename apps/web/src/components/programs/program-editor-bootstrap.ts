import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue';
import type { SchedulingProgram } from '@moirai/shared';
import type { ProgramInspection } from '@moirai/shared/api-contracts';
import { api } from '../../api';
import { errorMessage } from '../../error-message';
import { liveEvents } from '../../live-events';
import { useChannelsStore } from '../../stores/channels';
import { useLibrariesStore } from '../../stores/libraries';

/** Batch committed timeline updates before reloading a semantic Program's current sets. */
const statusRefreshDelay = 1_000;

/** Draft lifecycle owned by the editor while the saved definitions load. */
interface ProgramEditorBootstrapOptions {
	identity: () => string | null | undefined;
	onStart: () => void;
	restoreDraft: (program?: SchedulingProgram) => Promise<void>;
	onDraftReady: (program?: SchedulingProgram) => void;
}

/** Resolve the current Program and open its draft independently of catalog health. */
export function useProgramEditorBootstrap(options: ProgramEditorBootstrapOptions) {
	const libraries = useLibrariesStore();
	const channels = useChannelsStore();
	const initialLoading = ref(true);
	const initialError = ref('');
	const missingProgram = ref(false);
	const editorReady = computed(() => !initialLoading.value && !initialError.value && !missingProgram.value);
	const editorOpen = computed(() => options.identity() !== undefined);
	const savedIdentity = ref<string | null>(null);
	const editingId = computed(() => savedIdentity.value ?? options.identity() ?? null);
	const programs = shallowRef<SchedulingProgram[]>([]);
	const editorBaseline = computed(() => programs.value.find(program => program.id === editingId.value));
	const savedSourceUrl = computed(() => editorBaseline.value?.sourceUrl ?? '');
	const savedStatus = shallowRef<ProgramInspection['status']>();
	let statusLookup: AbortController | undefined;
	let statusRefreshTimer: ReturnType<typeof setTimeout> | undefined;
	let sequence = 0;

	/** Read persisted display details without delaying restoration of the saved draft. */
	async function loadSavedStatus(id: string): Promise<void> {
		const controller = new AbortController();
		statusLookup?.abort();
		statusLookup = controller;
		try {
			const { status } = await api.programInspection(id, controller.signal);
			if (!controller.signal.aborted && editingId.value === id) {
				savedStatus.value = status;
			}
		}
		catch {
			// Draft editing remains available while the saved status is unavailable.
		}
	}

	/** Restore the latest requested draft only after its saved definitions and libraries arrive. */
	async function loadEditor(): Promise<void> {
		const owner = ++sequence;
		const id = editingId.value;
		clearTimeout(statusRefreshTimer);
		statusRefreshTimer = undefined;
		statusLookup?.abort();
		savedStatus.value = undefined;
		initialLoading.value = true;
		initialError.value = '';
		missingProgram.value = false;
		options.onStart();
		try {
			const [definitions] = await Promise.all([
				api.programs(), libraries.ensureLoaded(),
				channels.capabilitiesLoaded ? Promise.resolve() : channels.loadCapabilities(true),
			]);
			if (owner !== sequence) {
				return;
			}
			if (!libraries.loaded) {
				throw new Error(libraries.error || 'Could not load libraries.');
			}

			programs.value = definitions;
			const baseline = editorBaseline.value;
			if (id && !baseline) {
				missingProgram.value = true;
				return;
			}
			const program = baseline?.config.type === 'external-media' ? await api.program(baseline.id) : baseline;
			if (owner !== sequence) {
				return;
			}
			if (program !== baseline && program) {
				rememberSavedProgram(program);
			}
			await options.restoreDraft(program);
			if (owner === sequence) {
				options.onDraftReady(program);
				const config = program?.config;
				if (program && (config?.type === 'similarity' || config?.type === 'theme'
					|| (config?.type === 'content' && ['item', 'group'].includes(config.source.type)))) {
					void loadSavedStatus(program.id);
				}
			}
		}
		catch (cause) {
			if (owner === sequence) {
				initialError.value = errorMessage(cause);
			}
		}
		finally {
			if (owner === sequence) {
				initialLoading.value = false;
			}
		}
	}

	/** Keep the current Program and its canonical source URL as the editor baseline. */
	function rememberSavedProgram(program: SchedulingProgram): void {
		programs.value = [...programs.value.filter(entry => entry.id !== program.id), program];
	}

	watch(options.identity, id => {
		if (id !== undefined && (id === null || id !== savedIdentity.value)) {
			savedIdentity.value = null;
			void loadEditor();
		}
	});
	onMounted(() => void loadEditor());
	const unsubscribe = liveEvents.subscribe(event => {
		const program = editorBaseline.value;
		if (event.type === 'timeline.changed' && event.data.status === 'ready' && !statusRefreshTimer && editorReady.value && program
			&& (program.config.type === 'similarity' || program.config.type === 'theme')) {
			statusRefreshTimer = setTimeout(() => {
				statusRefreshTimer = undefined;
				void loadSavedStatus(program.id);
			}, statusRefreshDelay);
		}
	});
	onScopeDispose(() => {
		sequence += 1;
		clearTimeout(statusRefreshTimer);
		statusLookup?.abort();
		unsubscribe();
	});
	return { editingId, savedIdentity, editorReady, editorOpen, initialLoading, initialError, missingProgram,
		programs, editorBaseline, loadEditor, savedSourceUrl, savedStatus, rememberSavedProgram };
}
