<script setup lang="ts">
import GraphicsAssignmentEditor from '../graphics/GraphicsAssignmentEditor.vue';
import SegmentTransitionSelectors from '../graphics/SegmentTransitionSelectors.vue';
import IntroCreditSkippingEditor from '../IntroCreditSkippingEditor.vue';
import { z } from 'zod';
import { useResourceDraft } from '../../composables/useResourceDraft';
import TailFillerEditor from '../schedules/TailFillerEditor.vue';
import FillerAssignmentsEditor from '../schedules/FillerAssignmentsEditor.vue';
import SlotTailFillerEditor from './SlotTailFillerEditor.vue';
import FillerAssignmentEditor from '../schedules/FillerAssignmentEditor.vue';
import SlotFillerEditor from './SlotFillerEditor.vue';
import ResourceUsage from '../ResourceUsage.vue';
import { setSlotProgram } from '../../template-slot-program';
import { useDraftProtection } from '../../draft-protection';
import PageHelpButton from '../PageHelpButton.vue';
import { useDisclosureState } from '../../disclosure-state';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router';
import {
	ChevronDown,
	Clock3,
	Monitor,
	Pencil,
	Trash2,
} from '@lucide/vue';
import {
	DEFAULT_TEMPLATE_BOUNDARY_BEHAVIOR,
	DEFAULT_TEMPLATE_START_ELIGIBILITY,
	normalizeIntroCreditSkipping,
	normalizeSegmentTransitions,
	SECONDS_PER_SCHEDULING_DAY,
	scheduleTemplateCreateSchema,
	slotIntroCreditSkipping,
	type ScheduleBoundary,
	type ScheduleSlot,
	type ScheduleTemplateCreate,
	type TimelinePreview,
	timelineDraftPreviewSchema,
} from '@moirai/shared';
import { api } from '../../api';
import { requestConfirmation } from '../../confirmation';
import { errorMessage } from '../../error-message';
import LoadingState from '../LoadingState.vue';
import AnimatedDisclosure from '../AnimatedDisclosure.vue';
import ResourceEditorActionBar from '../ResourceEditorActionBar.vue';
import ResourceEditorHeader from '../ResourceEditorHeader.vue';
import ResourceEditorTitle from '../ResourceEditorTitle.vue';
import TwoStepActionButton from '../TwoStepActionButton.vue';
import ProgramsPage from '../../views/ProgramsPage.vue';
import { cloneContractValue } from '../../reactive-clone';
import { randomUuid } from '../../random-uuid';
import {
	deleteScheduleSlot,
	midpointSlotPlacement,
	moveScheduleBoundary,
	slotPlacementForTime,
	splitScheduleSlot,
	timelineSlotPlacement,
	SLOT_PLACEMENT_STEP_SECONDS,
	type SlotPlacement,
} from '../../schedule-geometry';
import { useChannelsStore } from '../../stores/channels';
import { useSchedulingStore } from '../../stores/scheduling';
import { scheduleClockLabel, scheduleTwelveHourLabel } from '../../time-format';
import { closeUnsavedEditor, confirmDraftNavigation } from '../../unsaved-editor';
import ResolvedSchedulePreview from './ResolvedSchedulePreview.vue';
import TemplateTimelineEditor from './TemplateTimelineEditor.vue';
import SlotGuideFields from './SlotGuideFields.vue';
import { useGuideArtworkDraft } from './guide-artwork-draft';

const PREVIEW_UPDATE_DELAY_MS = 450;

const props = withDefaults(
	defineProps<{
		embedded?: boolean;
		templateId?: string | null;
		channelId?: string | null;
	}>(),
	{ embedded: false, templateId: null, channelId: null },
);
const emit = defineEmits<{
	close: [];
	saved: [templateId: string];
}>();

const playbackProgressHelpId = useId();
const selectedSlotHeadingId = useId();
const templateDefaultsHeadingId = useId();
const route = useRoute();
const router = useRouter();
const scheduling = useSchedulingStore();
const channelsStore = useChannelsStore();
const { capabilitiesLoaded } = storeToRefs(channelsStore);
const initialLoading = ref(
	!(scheduling.loaded && channelsStore.capabilitiesLoaded),
);
const draft = ref<(ScheduleTemplateCreate & { id: string }) | null>(null);
const guideArtwork = useGuideArtworkDraft(computed(() => draft.value?.slots ?? []));
const selectedSlotId = ref('');
const originalSnapshot = ref('');
const saving = ref(false);
const deleting = ref(false);
const error = ref('');
const preview = ref<TimelinePreview | null>(null);
const previewStale = ref(false);
const previewing = ref(false);
const previewQueued = ref(false);
const previewError = ref('');
const quickEditingProgramId = ref<string | null>(null);
const timelineEditor = ref<{ timelineBar?: HTMLElement }>();
const editorView = ref<'timeline' | 'list'>('timeline');
const addingSlot = ref(false);
const slotPlacement = ref<SlotPlacement | null>(null);
const placementAnnouncement = ref('');
const advancedOpen = useDisclosureState('template-advanced', false);
const finiteBoundaryDrift = new Map<string, number>();
const editing = computed(() =>
	props.embedded ? Boolean(props.templateId) : route.params.id !== undefined);
const savedIdentity = ref<string | null>(null);
const editingId = computed(() => savedIdentity.value ?? (
	props.embedded
		? props.templateId
		: route.params.id === 'new'
			? null
			: String(route.params.id ?? '')));
const programs = computed(() => scheduling.overview?.programs ?? []);
const fillerPrograms = computed(() => programs.value.filter(program => program.config.type !== 'external-media'));
const templates = computed(() => scheduling.overview?.templates ?? []);
const selectedSlot = computed(() =>
	draft.value?.slots.find((slot) => slot.id === selectedSlotId.value));
const externalSlot = computed(() => programs.value.find(program => program.id === selectedSlot.value?.programId)?.config.type === 'external-media');
const selectedBoundary = computed(() =>
	draft.value?.boundaries.find((boundary) => boundary.leftSlotId === selectedSlotId.value));
const sortedSlots = computed(() =>
	[...(draft.value?.slots ?? [])].sort((left, right) => left.startSeconds - right.startSeconds));
const splittablePlacements = computed(() => {
	if (!draft.value) {
		return [];
	}

	return sortedSlots.value.flatMap((slot) => {
		const placement = midpointSlotPlacement(draft.value!, slot.id);
		return placement ? [placement] : [];
	});
});
const canAddSlot = computed(() => splittablePlacements.value.length > 0);
const placementStyle = computed(() => {
	const percentage = ((slotPlacement.value?.splitSeconds ?? 0) / SECONDS_PER_SCHEDULING_DAY) * 100;
	return {
		left: `${percentage}%`,
		'--placement-label-shift': percentage < 6 ? '0%' : percentage > 94 ? '-100%' : '-50%',
	};
});
const usedPrograms = computed(() => {
	const seen = new Set<string>();
	return sortedSlots.value.flatMap((slot) => {
		if (slot.programId === null) {
			return [];
		}

		if (seen.has(slot.programId)) {
			return [];
		}

		seen.add(slot.programId);
		return [{ id: slot.programId, name: programName(slot.programId) }];
	});
});
const isDirty = computed(() =>
	draft.value ? guideArtwork.hasPending.value || snapshot() !== originalSnapshot.value : false);
const hasPendingSave = computed(() => Boolean(draft.value) && (!editingId.value || isDirty.value));
const retained = useResourceDraft({
	kind: 'schedule-template', identity: () => editingId.value ?? 'new',
	nullableSchema: z.object({ template: scheduleTemplateCreateSchema }),
	restoreNewBaseline: version => {
		originalSnapshot.value = version;
	},
	capture: () => ({ template: draft.value }),
	restore: fields => {
		if (!fields.template || typeof fields.template.name !== 'string'
			|| !Array.isArray(fields.template.slots) || !Array.isArray(fields.template.boundaries)) {
			throw new Error('Incomplete template recovery');
		}
		draft.value = fields.template;
		selectedSlotId.value = draft.value?.slots[0]?.id ?? '';
	},
	dirty: () => isDirty.value,
	files: guideArtwork.files, restoreFiles: guideArtwork.restore,
});
const { warning: draftWarning, restoring: restoringDraft } = retained;
const previewDraftFingerprint = computed(() => {
	if (!draft.value) {
		return '';
	}

	return JSON.stringify({
		id: draft.value.id,
		period: draft.value.period,
		defaultFiller: draft.value.defaultFiller,
		fillerTransitions: draft.value.fillerTransitions,
		defaultMidRoll: draft.value.defaultMidRoll,
		defaultPreRoll: draft.value.defaultPreRoll,
		defaultPostRoll: draft.value.defaultPostRoll,
		graphicsAssignment: draft.value.graphicsAssignment,
		introCreditSkipping: draft.value.introCreditSkipping,
		slots: draft.value.slots,
		boundaries: draft.value.boundaries,
	});
});

/** Return the display name for program. */
function programName(id: string | null): string {
	if (id === null) {
		return 'No program — fall through';
	}

	return programs.value.find((program) => program.id === id)?.name ?? 'Missing program';
}

/** Return the user-facing label for time. */
function timeLabel(seconds: number): string {
	return scheduleTwelveHourLabel(seconds);
}

/** Return the user-facing label for slot duration. */
function slotDurationLabel(slot: ScheduleSlot): string {
	const seconds = Math.max(0, slotEnd(slot) - slot.startSeconds);
	if (seconds === SECONDS_PER_SCHEDULING_DAY) {
		return 'All day';
	}

	const hours = Math.floor(seconds / 3_600);
	const minutes = Math.floor((seconds % 3_600) / 60);
	if (hours && minutes) {
		return `${hours}h ${minutes}m`;
	}

	return hours ? `${hours}h` : `${minutes}m`;
}

/** Parse a valid nominal-day clock value, including the terminal `24:00` boundary. */
function parseTime(value: string): number | null {
	const match = value.match(/^(\d{1,2}):(\d{2})$/);
	if (!match) {
		return null;
	}

	const hours = Number(match[1]);
	const minutes = Number(match[2]);
	if (hours > 24 || minutes > 59 || (hours === 24 && minutes !== 0)) {
		return null;
	}

	return hours * 3_600 + minutes * 60;
}

/** Resolve the nominal end of a template slot from its outgoing boundary. */
function slotEnd(slot: ScheduleSlot): number {
	return (
		draft.value?.boundaries.find((boundary) => boundary.leftSlotId === slot.id)?.targetSeconds
		?? SECONDS_PER_SCHEDULING_DAY
	);
}

/** Compare effective overrides while retaining explicit inheritance values for saving. */
function snapshot(): string {
	const template = draft.value;
	return JSON.stringify({ template: template && {
		...template,
		fillerTransitions: normalizeSegmentTransitions(template.fillerTransitions),
		introCreditSkipping: normalizeIntroCreditSkipping(template.introCreditSkipping),
		slots: template.slots.map(slot => ({
			...slot,
			fillerTransitions: normalizeSegmentTransitions(slot.fillerTransitions),
			introCreditSkipping: normalizeIntroCreditSkipping(slotIntroCreditSkipping(slot)),
		})),
	} });
}

/** Clone an existing template or initialize a complete one-slot daily draft. */
async function loadDraft(restore = true): Promise<void> {
	retained.pause();
	guideArtwork.reset();
	addingSlot.value = false;
	slotPlacement.value = null;
	finiteBoundaryDrift.clear();
	if (!editing.value) {
		draft.value = null;
		return;
	}

	const existing = templates.value.find((template) => template.id === editingId.value);
	if (existing) {
		draft.value = cloneContractValue(existing);
	}
	else {
		const slotId = randomUuid();
		draft.value = {
			id: randomUuid(),
			name: 'New daily template',
			period: 'day',
			defaultFiller: null,
			slots: [
				{
					id: slotId,
					startSeconds: 0,
					programId: programs.value[0]?.id ?? null,
					stateScope: 'persistent',
					startEligibility: { ...DEFAULT_TEMPLATE_START_ELIGIBILITY },
					filler: programs.value[0] ? { mode: 'inherit' } : { mode: 'disabled' },
				},
			],
			boundaries: [
				{
					id: randomUuid(),
					leftSlotId: slotId,
					rightSlotId: slotId,
					targetSeconds: SECONDS_PER_SCHEDULING_DAY,
					...DEFAULT_TEMPLATE_BOUNDARY_BEHAVIOR,
				},
			],
		};
	}
	selectedSlotId.value = draft.value.slots[0]?.id ?? '';
	for (const boundary of draft.value.boundaries) {
		if (boundary.maxDriftSeconds !== null) {
			finiteBoundaryDrift.set(boundary.id, boundary.maxDriftSeconds);
		}
	}
	preview.value = null;
	previewStale.value = false;
	originalSnapshot.value = snapshot();
	await retained.open(originalSnapshot.value, restore);
}

/** Mark the materialized preview stale after authored settings change. */
function markChanged(): void {
	previewStale.value = preview.value !== null;
}

/** Rename the draft and invalidate any preview prepared for its previous state. */
function renameTemplate(name: string): void {
	if (draft.value) {
		draft.value.name = name;
		markChanged();
	}
}

/** Describe placement for display or diagnostics. */
function placementDescription(placement: SlotPlacement): string {
	const slot = draft.value?.slots.find((entry) => entry.id === placement.slotId);
	return `${slot ? programName(slot.programId) : 'Missing slot'} at ${timeLabel(placement.splitSeconds)}`;
}

/** Leave slot-placement mode and optionally announce the cancellation. */
function cancelSlotPlacement(announce = true): void {
	addingSlot.value = false;
	slotPlacement.value = null;
	if (announce) {
		placementAnnouncement.value = 'Slot addition canceled.';
	}
}

/** Enter keyboard- and pointer-driven slot placement mode. */
async function beginSlotPlacement(): Promise<void> {
	if (!draft.value || !canAddSlot.value) {
		return;
	}

	if (addingSlot.value) {
		cancelSlotPlacement();
		return;
	}

	editorView.value = 'timeline';
	slotPlacement.value
		= midpointSlotPlacement(draft.value, selectedSlotId.value) ?? splittablePlacements.value[0]!;
	addingSlot.value = true;
	placementAnnouncement.value = `Choose where to add a slot. Current position: ${placementDescription(slotPlacement.value)}.`;
	await nextTick();
	timelineEditor.value?.timelineBar?.focus();
}

/** Split the selected slot at the proposed nominal time. */
function confirmSlotPlacement(placement = slotPlacement.value): void {
	if (!draft.value || !placement) {
		return;
	}

	const previousIds = new Set(draft.value.slots.map((slot) => slot.id));
	const updated = splitScheduleSlot(draft.value, placement.slotId, placement.splitSeconds);
	const added = updated.slots.find((slot) => !previousIds.has(slot.id));
	if (!added) {
		return;
	}

	draft.value = { ...updated, id: draft.value.id };
	selectedSlotId.value = added.id;
	addingSlot.value = false;
	slotPlacement.value = null;
	placementAnnouncement.value = `Added a slot starting at ${timeLabel(placement.splitSeconds)}.`;
	markChanged();
}

/** Convert a pointer position into seconds within the nominal day. */
function secondsFromTimelineClientX(clientX: number): number | null {
	if (!timelineEditor.value?.timelineBar) {
		return null;
	}

	const rect = timelineEditor.value?.timelineBar.getBoundingClientRect();
	if (clientX < rect.left || clientX > rect.right || rect.width <= 0) {
		return null;
	}

	return ((clientX - rect.left) / rect.width) * SECONDS_PER_SCHEDULING_DAY;
}

/** Project a pointer position onto the nearest valid slot split. */
function updateSlotPlacementFromPointer(event: PointerEvent | MouseEvent): void {
	if (!addingSlot.value || !draft.value) {
		return;
	}

	const seconds = secondsFromTimelineClientX(event.clientX);
	slotPlacement.value = seconds === null ? null : timelineSlotPlacement(draft.value, seconds);
}

/** Select a slot normally, or confirm the proposed split while placement mode is active. */
function handleSlotClick(event: MouseEvent, slot: ScheduleSlot): void {
	if (!addingSlot.value) {
		selectedSlotId.value = slot.id;
		return;
	}

	updateSlotPlacementFromPointer(event);
	confirmSlotPlacement();
}

/** Move keyboard placement to the previous or next splittable slot. */
function cyclePlacementSlot(direction: -1 | 1): void {
	if (!slotPlacement.value || splittablePlacements.value.length === 0) {
		return;
	}

	const index = splittablePlacements.value.findIndex(
		(placement) => placement.slotId === slotPlacement.value?.slotId,
	);
	const nextIndex
		= (Math.max(0, index) + direction + splittablePlacements.value.length)
			% splittablePlacements.value.length;
	slotPlacement.value = splittablePlacements.value[nextIndex]!;
	placementAnnouncement.value = `Current position: ${placementDescription(slotPlacement.value)}.`;
}

/** Move keyboard placement by one snapped interval within the current slot. */
function moveSlotPlacement(direction: -1 | 1): void {
	if (!draft.value || !slotPlacement.value) {
		return;
	}

	const next = slotPlacementForTime(
		draft.value,
		slotPlacement.value.slotId,
		slotPlacement.value.splitSeconds + direction * SLOT_PLACEMENT_STEP_SECONDS,
	);
	if (next) {
		slotPlacement.value = next;
		placementAnnouncement.value = `Current position: ${placementDescription(next)}.`;
	}
}

/** Support cancel, confirm, time adjustment, and slot cycling during keyboard placement. */
function handlePlacementKeydown(event: KeyboardEvent): void {
	if (!addingSlot.value) {
		return;
	}

	if (event.key === 'Escape') {
		event.preventDefault();
		cancelSlotPlacement();
	}
	else if (event.key === 'Enter' && slotPlacement.value) {
		event.preventDefault();
		confirmSlotPlacement();
	}
	else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
		event.preventDefault();
		moveSlotPlacement(event.key === 'ArrowLeft' ? -1 : 1);
	}
	else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
		event.preventDefault();
		cyclePlacementSlot(event.key === 'ArrowUp' ? -1 : 1);
	}
}

/** Switch between timeline and list views, cancelling placement when necessary. */
function setEditorView(view: 'timeline' | 'list'): void {
	if (view === 'list' && addingSlot.value) {
		cancelSlotPlacement();
	}
	editorView.value = view;
}

/** Remove the selected slot, expand its neighbor, and select the nearest remaining slot. */
function deleteSelected(): void {
	if (!draft.value || draft.value.slots.length <= 1) {
		return;
	}

	cancelSlotPlacement(false);
	const currentIndex = sortedSlots.value.findIndex((slot) => slot.id === selectedSlotId.value);
	const updated = deleteScheduleSlot(draft.value, selectedSlotId.value);
	draft.value = { ...updated, id: draft.value.id };
	selectedSlotId.value = updated.slots[Math.max(0, currentIndex - 1)]?.id ?? updated.slots[0]!.id;
	markChanged();
}

/** Move the boundary before a slot to a valid parsed nominal time. */
function changeStart(slot: ScheduleSlot, value: string): void {
	if (!draft.value) {
		return;
	}

	const seconds = parseTime(value);
	if (seconds === null) {
		return;
	}

	draft.value = { ...moveScheduleBoundary(draft.value, slot.id, seconds), id: draft.value.id };
	markChanged();
}

let draggedRightSlot = '';
/** Capture pointer movement for the boundary immediately before a slot. */
function startBoundaryDrag(event: PointerEvent, rightSlotId: string): void {
	if (addingSlot.value) {
		return;
	}

	draggedRightSlot = rightSlotId;
	(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}

/** Snap the dragged boundary to a 15-minute position within the nominal day. */
function dragBoundary(event: PointerEvent): void {
	if (!draggedRightSlot || !draft.value || !timelineEditor.value?.timelineBar) {
		return;
	}

	const rect = timelineEditor.value?.timelineBar.getBoundingClientRect();
	const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
	const seconds = Math.round((ratio * SECONDS_PER_SCHEDULING_DAY) / 900) * 900;
	draft.value = {
		...moveScheduleBoundary(draft.value, draggedRightSlot, seconds),
		id: draft.value.id,
	};
	markChanged();
}

/** Finish the active template-boundary drag interaction. */
function endBoundaryDrag(): void {
	draggedRightSlot = '';
}

/** Merge authored behavior into the selected boundary and mark the preview stale. */
function updateBoundary(update: Partial<ScheduleBoundary>): void {
	if (!draft.value || !selectedBoundary.value) {
		return;
	}

	draft.value.boundaries = draft.value.boundaries.map((boundary) =>
		boundary.id === selectedBoundary.value?.id ? { ...boundary, ...update } : boundary);
	markChanged();
}

/** Change boundary policy while restoring a finite drift for policies that require one. */
function updateBoundaryPolicy(policy: ScheduleBoundary['policy']): void {
	if (!selectedBoundary.value) {
		return;
	}

	const maxDriftSeconds
		= policy !== 'finish-left' && selectedBoundary.value.maxDriftSeconds === null
			? (finiteBoundaryDrift.get(selectedBoundary.value.id) ?? 0)
			: selectedBoundary.value.maxDriftSeconds;
	const fallback
		= policy !== 'finish-left' && selectedBoundary.value.fallback === 'favor-right'
			? 'reject-start'
			: selectedBoundary.value.fallback;
	updateBoundary({ policy, maxDriftSeconds, fallback });
}

/** Store a finite maximum drift in seconds for the selected boundary. */
function updateBoundaryDrift(minutes: number): void {
	if (!selectedBoundary.value) {
		return;
	}

	const maxDriftSeconds = minutes * 60;
	finiteBoundaryDrift.set(selectedBoundary.value.id, maxDriftSeconds);
	updateBoundary({ maxDriftSeconds });
}

/** Store the independent early-start fallback allowance for the selected boundary. */
function updateBoundaryEarlyStartDrift(minutes: number): void {
	updateBoundary({ earlyStartMaxDriftSeconds: minutes * 60 });
}

/** Switch between unlimited drift and the selected boundary's last finite limit. */
function toggleUnlimitedBoundaryDrift(unlimited: boolean): void {
	if (!selectedBoundary.value) {
		return;
	}

	if (unlimited) {
		if (selectedBoundary.value.maxDriftSeconds !== null) {
			finiteBoundaryDrift.set(selectedBoundary.value.id, selectedBoundary.value.maxDriftSeconds);
		}
		updateBoundary({
			maxDriftSeconds: null,
			fallback: selectedBoundary.value.fallback === 'favor-right'
				? 'reject-start'
				: selectedBoundary.value.fallback,
		});
		return;
	}

	updateBoundary({
		maxDriftSeconds: finiteBoundaryDrift.get(selectedBoundary.value.id) ?? 0,
	});
}

/** Return the selected boundary's current or last finite drift in minutes. */
function finiteBoundaryDriftMinutes(boundary: ScheduleBoundary): number {
	return (boundary.maxDriftSeconds ?? finiteBoundaryDrift.get(boundary.id) ?? 0) / 60;
}

/** Replace start eligibility and supply the default tolerance required by drift mode. */
function updateStartEligibility(type: ScheduleSlot['startEligibility']['type']): void {
	if (!selectedSlot.value) {
		return;
	}

	selectedSlot.value.startEligibility
		= type === 'within-drift' ? { type, maxDriftSeconds: 15 * 60 } : { type };
	markChanged();
}

/** Keep filler configuration valid when a slot changes between programmed and fall-through. */
function updateSlotProgram(programId: string | null): void {
	if (!selectedSlot.value) {
		return;
	}

	setSlotProgram(selectedSlot.value, programId);
	markChanged();
}

/** Build the persisted template contract from the editor's UI-enriched draft. */
function templatePayload(): ScheduleTemplateCreate | null {
	if (!draft.value) {
		return null;
	}

	return {
		name: draft.value.name,
		period: draft.value.period,
		defaultFiller: draft.value.defaultFiller,
		fillerTransitions: draft.value.fillerTransitions,
		defaultMidRoll: draft.value.defaultMidRoll,
		defaultPreRoll: draft.value.defaultPreRoll,
		defaultPostRoll: draft.value.defaultPostRoll,
		graphicsAssignment: draft.value.graphicsAssignment,
		introCreditSkipping: draft.value.introCreditSkipping,
		slots: draft.value.slots,
		boundaries: draft.value.boundaries,
	};
}

const templateFormValid = computed(() =>
	scheduleTemplateCreateSchema.safeParse(templatePayload()).success);
const templateSaveDisabled = computed(() =>
	saving.value || deleting.value || !hasPendingSave.value || !templateFormValid.value);

/** Commit the Template without replacing a destination already owned by a route guard. */
async function save(stayOnPage = false): Promise<boolean> {
	const body = templatePayload();
	if (!body || templateSaveDisabled.value) {
		return false;
	}

	saving.value = true;
	error.value = '';
	try {
		await guideArtwork.upload();
		const saved = editingId.value
			? await api.updateScheduleTemplate(editingId.value, body)
			: await api.createScheduleTemplate(body);
		retained.clear();
		guideArtwork.reset();
		savedIdentity.value = saved.id;
		draft.value = cloneContractValue(saved);
		originalSnapshot.value = snapshot();
		if (!props.embedded && !stayOnPage) {
			allowRouteLeave = true;
			try {
				await router.replace({ path: `/schedules/templates/${saved.id}`, query: route.query });
			}
			finally {
				allowRouteLeave = false;
			}
		}
		await retained.open(originalSnapshot.value, false);
		await scheduling.load();
		emit('saved', saved.id);
		return true;
	}
	catch (cause) {
		error.value = errorMessage(cause);
		return false;
	}
	finally {
		saving.value = false;
	}
}

/** Restore the template and preview state to the baseline captured when it opened. */
async function resetTemplate(): Promise<void> {
	retained.clear();
	await loadDraft(false);
	error.value = '';
	refreshPreviewNow();
}

/** Confirm and delete the standalone template being edited. */
async function deleteTemplate(): Promise<void> {
	const id = editingId.value;
	const template = templates.value.find((candidate) => candidate.id === id);
	if (props.embedded || !id || !template || saving.value || deleting.value || !(await requestConfirmation({
		key: `delete-template:${id}`,
		title: 'Delete Template?',
		message: `Delete ${template.name} and discard any unsaved changes? This cannot be undone.`,
		confirmLabel: 'Delete Template',
		destructive: true,
	}))) {
		return;
	}

	deleting.value = true;
	error.value = '';
	try {
		await api.deleteScheduleTemplate(id);
		retained.clear();
		await scheduling.load();
		await leaveEditor();
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
	finally {
		deleting.value = false;
	}
}

/** Leave the current template route or dismiss its embedded editor. */
async function leaveEditor(): Promise<void> {
	retained.pause();
	if (props.embedded) {
		emit('close');
		return;
	}

	allowRouteLeave = true;
	try {
		await router.push({ path: '/schedules/templates', query: route.query });
	}
	finally {
		allowRouteLeave = false;
	}
}

/** Retain the template on close, protecting pending work if browser recovery fails. */
async function closeEditor(): Promise<void> {
	await closeUnsavedEditor({
		retainedDraft: retained, isDirty: () => isDirty.value,
		blocked: saving.value || deleting.value || restoringDraft.value,
		dirty: hasPendingSave.value,
		key: `unsaved-template:${editingId.value ?? 'new'}`,
		message: 'Save this template before closing?',
		save,
		discard: leaveEditor,
	});
}

let previewTimer: ReturnType<typeof setTimeout> | undefined;
let previewRevision = 0;
let previewController: AbortController | undefined;
let allowRouteLeave = false;

/** Cancel the pending coalesced preview request. */
function clearPreviewTimer(): void {
	if (previewTimer !== undefined) {
		clearTimeout(previewTimer);
		previewTimer = undefined;
	}
}

/** Validate and materialize the current draft unless a newer preview superseded it. */
async function generatePreview(revision: number): Promise<void> {
	if (!draft.value || revision !== previewRevision) {
		return;
	}

	previewQueued.value = false;
	previewing.value = true;
	previewController = new AbortController();
	previewError.value = '';
	try {
		const input = timelineDraftPreviewSchema.parse({
			channelId: props.channelId ?? undefined,
			template: draft.value,
			days: 1,
		});
		const generated = await api.draftTimelinePreview(input, previewController.signal);
		if (revision !== previewRevision) {
			return;
		}

		preview.value = generated;
		previewStale.value = false;
	}
	catch (cause) {
		if (revision === previewRevision) {
			previewError.value = errorMessage(cause);
		}
	}
	finally {
		if (revision === previewRevision) {
			previewing.value = false;
		}
	}
}

/** Coalesce template changes before requesting a new resolved preview. */
function requestPreview(delay = PREVIEW_UPDATE_DELAY_MS): void {
	previewRevision += 1;
	previewController?.abort();
	const revision = previewRevision;
	clearPreviewTimer();
	if (!draft.value) {
		previewQueued.value = false;
		previewing.value = false;
		return;
	}

	previewStale.value = preview.value !== null;
	previewQueued.value = true;
	previewError.value = '';
	previewTimer = setTimeout(() => {
		previewTimer = undefined;
		void generatePreview(revision);
	}, delay);
}

/** Cancel any pending preview debounce and regenerate immediately. */
function refreshPreviewNow(): void {
	previewRevision += 1;
	previewController?.abort();
	const revision = previewRevision;
	clearPreviewTimer();
	if (!draft.value) {
		previewQueued.value = false;
		previewing.value = false;
		return;
	}

	previewStale.value = preview.value !== null;
	previewQueued.value = false;
	void generatePreview(revision);
}

/** Open the selected slot program in the embedded quick editor. */
function editProgram(programId: string | null): void {
	if (programId) {
		quickEditingProgramId.value = programId;
	}
}

/** Refresh the resolved preview after an embedded Program save. */
function finishProgramEdit(): void {
	requestPreview(0);
}



/** Protect the current draft before navigating to another resource or page. */
async function confirmRouteLeave(): Promise<boolean> {
	if (allowRouteLeave) {
		return true;
	}

	return confirmDraftNavigation({
		blocked: saving.value || deleting.value || restoringDraft.value,
		dirty: isDirty.value, retainedDraft: retained, isDirty: () => isDirty.value,
		key: `unsaved-template:${editingId.value ?? 'new'}`, message: 'Save this template before leaving?', save: () => save(true),
	});
}
onBeforeRouteLeave(confirmRouteLeave);
onBeforeRouteUpdate(async (to, from) => to.params.id === from.params.id || await confirmRouteLeave());
watch([() => route.params.id, () => props.templateId], async () => {
	if (String(route.params.id) === savedIdentity.value) {
		return;
	}
	savedIdentity.value = null;
	// Release the previous template's nested editor after navigation is accepted.
	quickEditingProgramId.value = null;
	await loadDraft();
	refreshPreviewNow();
});
watch(previewDraftFingerprint, () => requestPreview(), {
	flush: 'sync',
});
onMounted(async () => {

	try {
		await Promise.all([
			scheduling.load(),
			capabilitiesLoaded.value ? Promise.resolve() : channelsStore.loadCapabilities(),
		]);
		await loadDraft();
		refreshPreviewNow();
	}
	catch (cause) {
		error.value = errorMessage(cause);
	}
	finally {
		initialLoading.value = false;
	}
});
onBeforeUnmount(() => {
	previewRevision += 1;
	previewController?.abort();
	clearPreviewTimer();
});
useDraftProtection(() => editing.value && hasPendingSave.value && retained.unsafe.value);
</script>

<template>
	<section>
		<div
			v-if="editing"
			class="moirai-dialog-backdrop"

			:class="{ 'nested-modal-backdrop': embedded }"
			@click.self="closeEditor"
		>
			<div v-modal-focus="{ escape: closeEditor }" class="moirai-dialog scheduling-workspace-modal template-workspace" role="dialog" aria-modal="true" aria-labelledby="template-editor-title">
				<ResourceEditorHeader close-label="Close template editor" :disabled="saving || deleting || restoringDraft" @close="closeEditor">
					<p class="eyebrow">{{ !draft ? 'Template editor' : editingId ? 'Edit template' : 'New template' }}</p>
					<ResourceEditorTitle
						:model-value="draft?.name ?? ''" heading-id="template-editor-title" label="Template name"
						:fallback="!draft ? 'Loading Template' : editingId ? 'Edit Template' : 'Create Template'" :editable="Boolean(draft)"
						:focus-on-create="!editingId" :disabled="saving || deleting || restoringDraft" autocapitalize="words" @update:model-value="renameTemplate"
					/>
				</ResourceEditorHeader>
				<LoadingState v-if="!draft" label="Loading template editor…" />
				<template v-else>
					<div :inert="saving || deleting || restoringDraft" class="scheduling-workspace-content">


						<div class="scheduling-workspace-scroll">
							<ResourceUsage kind="template" :resource-id="editingId ?? undefined">
								<section v-if="hasPendingSave" class="template-toolbar">
									<span class="draft-badge">Unsaved changes</span>
								</section>
								<TemplateTimelineEditor
									ref="timelineEditor"
									v-model:selected-slot-id="selectedSlotId"
									:draft="draft"
									:sorted-slots="sortedSlots"
									:editor-view="editorView"
									:adding-slot="addingSlot"
									:slot-placement="slotPlacement"
									:placement-style="placementStyle"
									:used-programs="usedPrograms"
									:can-add-slot="canAddSlot"
									:placement-announcement="placementAnnouncement"
									:program-name="programName"
									:time-label="timeLabel"
									:slot-end="slotEnd"
									:slot-duration-label="slotDurationLabel"
									@begin-slot-placement="beginSlotPlacement"
									@set-editor-view="setEditorView"
									@pointer-move="addingSlot ? updateSlotPlacementFromPointer($event) : dragBoundary($event)"
									@pointer-up="endBoundaryDrag"
									@placement-keydown="handlePlacementKeydown"
									@slot-click="handleSlotClick"
									@boundary-pointer-down="startBoundaryDrag"
								/>

								<section v-if="selectedSlot" class="slot-inspector editor-surface" :aria-labelledby="selectedSlotHeadingId">
									<div class="slot-inspector-main">
										<div class="template-panel-heading">
											<div>
												<p :id="selectedSlotHeadingId" class="eyebrow">Selected slot</p>
												<div class="selected-slot-title">
													<h2>
														{{ timeLabel(selectedSlot.startSeconds) }} –
														{{ timeLabel(slotEnd(selectedSlot)) }}
													</h2>
													<span>{{ slotDurationLabel(selectedSlot) }}</span>
												</div>
											</div>
											<div class="card-actions">
												<TwoStepActionButton
													class="template-delete-button"
													:disabled="draft.slots.length <= 1"
													label="Delete selected slot"
													confirm-label="Confirm delete selected slot"
													@confirm="deleteSelected"
												>
													<Trash2 :size="17" />
												</TwoStepActionButton>
											</div>
										</div>
										<div class="template-slot-fields">
											<label>
												<span>Program</span>
												<span class="template-program-control">
													<span class="template-input-with-icon">
														<Monitor :size="17" />
														<select :value="selectedSlot.programId ?? ''" @change="updateSlotProgram(($event.target as HTMLSelectElement).value || null)">
															<option value="">No program — fall through</option>
															<option v-for="program in programs" :key="program.id" :value="program.id">
																{{ program.name }}
															</option>
														</select>
													</span>
													<button
														v-if="selectedSlot.programId"
														type="button"
														class="template-edit-program-button"
														:aria-label="`Edit ${programName(selectedSlot.programId)}`"
														@click="editProgram(selectedSlot.programId)"
													>
														<Pencil :size="16" />Edit
													</button>
												</span>
											</label>
											<label>
												<span>Starts</span>
												<span class="template-input-with-icon compact">
													<Clock3 :size="17" />
													<input
														type="time"
														:value="scheduleClockLabel(selectedSlot.startSeconds)"
														:disabled="selectedSlot.startSeconds === 0"
														@change="
															changeStart(selectedSlot, ($event.target as HTMLInputElement).value)
														"
													/>
												</span>
											</label>
										</div>
									</div>
									<SlotGuideFields :key="selectedSlot.id" :artwork-url="guideArtwork.preview(selectedSlot)" :disabled="saving || deleting" :model-value="selectedSlot" :program-name="selectedSlot.programId ? programName(selectedSlot.programId) : 'No programming'" @artwork="guideArtwork.select(selectedSlot, $event)" @change="markChanged" />
									<AnimatedDisclosure
										v-if="selectedSlot.programId !== null"
										v-model="advancedOpen"
										class="slot-advanced"
									>
										<template #summary>
											<span>Advanced scheduling behavior</span>
											<ChevronDown :size="17" aria-hidden="true" />
										</template>
										<div class="form-grid slot-playback-settings" data-testid="slot-playback-fields">
											<div class="slot-playback-progress">
												<label><span>Playback progress</span>
													<select v-model="selectedSlot.stateScope" :aria-describedby="playbackProgressHelpId" @change="markChanged">
														<option value="persistent">Continue from saved position</option>
														<option value="occurrence">Restart each day</option>
													</select>
												</label>
												<p :id="playbackProgressHelpId" class="field-hint">{{ selectedSlot.stateScope === 'persistent'
													? 'Resume selection where this slot left off, including across days. This does not restart each block at its first episode.'
													: 'Start selection again for each day’s occurrence, including sequence and child program progress.' }}</p>
											</div>
											<label><span>Item start rule</span
											><select
												:value="selectedSlot.startEligibility.type"
												@change="
													updateStartEligibility(
														($event.target as HTMLSelectElement)
															.value as ScheduleSlot['startEligibility']['type'],
													)
												"
											>
												<option value="require-fit">Require complete fit</option>
												<option value="allow-truncate">Allow truncation</option>
												<option value="allow-overrun">Allow overrun</option>
												<option value="within-drift">Within drift</option>
											</select></label
											><label v-if="selectedSlot.startEligibility.type === 'within-drift'"
											><span>Start drift (minutes)</span
											><input
												:value="selectedSlot.startEligibility.maxDriftSeconds / 60"
												type="number" inputmode="numeric"
												min="0"
												max="1440"
												@input="
													selectedSlot.startEligibility.maxDriftSeconds =
														Number(($event.target as HTMLInputElement).value) * 60;
													markChanged();
												"
											/></label>
											<GraphicsAssignmentEditor v-model="selectedSlot.graphicsAssignment" description="Applies only when content plays in this slot." @update:model-value="markChanged" />
											<IntroCreditSkippingEditor
												v-if="!externalSlot"
												:model-value="slotIntroCreditSkipping(selectedSlot)"
												description="Overrides the Program’s intro or credits choice for this slot."
												@update:model-value="selectedSlot.introCreditSkipping = $event; markChanged()" />
										</div>
										<fieldset v-if="selectedBoundary">
											<legend>
												Outgoing boundary at {{ timeLabel(selectedBoundary.targetSeconds) }}
											</legend>
											<div class="form-grid">
												<label
												><span>Policy</span
												><select
													:value="selectedBoundary.policy"
													@change="
														updateBoundaryPolicy(
															($event.target as HTMLSelectElement)
																.value as ScheduleBoundary['policy'],
														)
													"
												>
													<option value="hard">Hard boundary</option>
													<option value="finish-left">Finish left item</option>
													<option value="favor-right">Favor right slot</option>
												</select></label
												><label class="boundary-drift-field"
												><span>Maximum drift</span
												><span class="boundary-drift-toggle">
													<span
														v-if="selectedBoundary.maxDriftSeconds !== null"
														class="boundary-drift-minutes"
													>
														<input
															type="number" inputmode="numeric"
															aria-label="Maximum drift in minutes"
															min="0"
															max="1440"
															:value="selectedBoundary.maxDriftSeconds / 60"
															@input="
																updateBoundaryDrift(Number(($event.target as HTMLInputElement).value))
															"
														/>
														<span aria-hidden="true">min</span>
													</span>
													<button
														v-else
														type="button"
														class="boundary-drift-mode-button boundary-drift-finite-button"
														aria-label="Use a finite maximum drift"
														@click="toggleUnlimitedBoundaryDrift(false)"
													>
														{{ finiteBoundaryDriftMinutes(selectedBoundary) }} min
													</button>
													<button
														type="button"
														class="boundary-drift-mode-button"
														:class="{ active: selectedBoundary.maxDriftSeconds === null }"
														:aria-pressed="selectedBoundary.maxDriftSeconds === null"
														:disabled="selectedBoundary.policy !== 'finish-left'"
														@click="toggleUnlimitedBoundaryDrift(true)"
													>
														No Limit
													</button>
												</span></label
												><label
												><span>Fallback</span
												><select
													:disabled="selectedBoundary.maxDriftSeconds === null"
													:value="selectedBoundary.fallback"
													@change="
														updateBoundary({
															fallback: ($event.target as HTMLSelectElement)
																.value as ScheduleBoundary['fallback'],
														})
													"
												>
													<option value="reject-start">Reject item start</option>
													<option value="truncate-left">Truncate left item</option>
													<option
														value="favor-right"
														:disabled="
															selectedBoundary.policy !== 'finish-left'
																|| selectedBoundary.maxDriftSeconds === null
														"
													>
														Start right slot early
													</option>
												</select></label
												>
												<label v-if="selectedBoundary.fallback === 'favor-right'"
												><span>Maximum early start (minutes)</span
												><input
													type="number" inputmode="numeric"
													min="0"
													max="1440"
													:disabled="
														selectedBoundary.policy !== 'finish-left'
															|| selectedBoundary.maxDriftSeconds === null
													"
													:value="(selectedBoundary.earlyStartMaxDriftSeconds ?? 0) / 60"
													@input="
														updateBoundaryEarlyStartDrift(
															Number(($event.target as HTMLInputElement).value),
														)
													"
												/></label
												>
											</div>
										</fieldset>
										<FillerAssignmentsEditor heading="Slot filler" :tail-only="externalSlot" :assignments="{ 'pre-roll': draft.defaultPreRoll, 'mid-roll': draft.defaultMidRoll, 'post-roll': draft.defaultPostRoll, tail: draft.defaultFiller }" :overrides="{ 'pre-roll': selectedSlot.preRoll, 'mid-roll': selectedSlot.midRoll, 'post-roll': selectedSlot.postRoll, tail: selectedSlot.filler }">
											<template #pre-roll="{ summary }"><SlotFillerEditor v-model="selectedSlot.preRoll" kind="pre-roll" heading="Slot pre-roll" :programs="fillerPrograms" :summary="summary" @update:model-value="markChanged" @edit-program="editProgram" /></template>
											<template #mid-roll="{ summary }"><SlotFillerEditor
												v-model="selectedSlot.midRoll" :programs="fillerPrograms" :summary="summary"
												@update:model-value="markChanged" @edit-program="editProgram" /></template>
											<template #post-roll="{ summary }"><SlotFillerEditor v-model="selectedSlot.postRoll" kind="post-roll" heading="Slot post-roll" :programs="fillerPrograms" :summary="summary" @update:model-value="markChanged" @edit-program="editProgram" /></template>
											<template #tail="{ summary }"><SlotTailFillerEditor v-model="selectedSlot.filler" :programs="fillerPrograms" :summary="summary" @update:model-value="markChanged" @edit-program="editProgram" /></template>
											<template #shared-settings>
												<strong>{{ externalSlot ? 'Tail filler transitions' : 'Transitions for all filler types' }}</strong>
												<SegmentTransitionSelectors v-model="selectedSlot.fillerTransitions" inherit role="group" aria-label="Filler transitions" @update:model-value="markChanged" />
											</template>
										</FillerAssignmentsEditor>
									</AnimatedDisclosure>
								</section>

								<section class="template-defaults" :aria-labelledby="templateDefaultsHeadingId">
									<header class="template-panel-heading"><h2 :id="templateDefaultsHeadingId">Template defaults</h2></header>
									<FillerAssignmentsEditor heading="Template default filler" :assignments="{ 'pre-roll': draft.defaultPreRoll, 'mid-roll': draft.defaultMidRoll, 'post-roll': draft.defaultPostRoll, tail: draft.defaultFiller }">
										<template #pre-roll="{ summary }"><FillerAssignmentEditor v-model="draft.defaultPreRoll" kind="pre-roll" :programs="fillerPrograms" heading="Template default pre-roll" :summary="summary" @update:model-value="markChanged" @edit-program="editProgram" /></template>
										<template #mid-roll="{ summary }"><FillerAssignmentEditor
											v-model="draft.defaultMidRoll" :programs="fillerPrograms" heading="Template default mid-roll" :summary="summary"
											@update:model-value="markChanged" @edit-program="editProgram" /></template>
										<template #post-roll="{ summary }"><FillerAssignmentEditor v-model="draft.defaultPostRoll" kind="post-roll" :programs="fillerPrograms" heading="Template default post-roll" :summary="summary" @update:model-value="markChanged" @edit-program="editProgram" /></template>
										<template #tail="{ summary }"><TailFillerEditor v-model="draft.defaultFiller" :programs="fillerPrograms" heading="Template default tail filler" :summary="summary" @update:model-value="markChanged" @edit-program="editProgram" /></template>
										<template #shared-settings>
											<strong>Transitions for all filler types</strong>
											<SegmentTransitionSelectors v-model="draft.fillerTransitions" inherit role="group" aria-label="Filler transitions" @update:model-value="markChanged" />
										</template>
									</FillerAssignmentsEditor>
									<GraphicsAssignmentEditor v-model="draft.graphicsAssignment" description="Applies when this Template is active." @update:model-value="markChanged" />
									<IntroCreditSkippingEditor v-model="draft.introCreditSkipping" description="Sets the default while this Template is active." @update:model-value="markChanged" />
								</section>
							</ResourceUsage>
						</div>

						<ResolvedSchedulePreview
							:preview="preview"
							:stale="previewStale"
							:updating="previewing"
							:queued="previewQueued"
							:error="previewError"
							@refresh="refreshPreviewNow"
						/>
					</div>
				</template>
				<ResourceEditorActionBar
					:show-draft-actions="Boolean(draft)" :pending="hasPendingSave" :draft-warning="draftWarning" :draft-restored="retained.recovered.value"
					:save-label="editingId ? 'Save' : 'Add'" resource-type="Template"
					:validation-message="error"
					:show-delete="!embedded && Boolean(editingId)"
					:busy="saving || deleting || restoringDraft"
					:deleting="deleting"
					:reset-disabled="!isDirty"
					:save-disabled="templateSaveDisabled"
					:saving="saving"
					@close="closeEditor"
					@delete="deleteTemplate"
					@reset="resetTemplate"
					@save="save"
				>
					<template #help><PageHelpButton label="Templates" topic-id="scheduling.templates" /></template>
				</ResourceEditorActionBar>
			</div>
		</div>
		<Teleport to="body">
			<ProgramsPage
				v-if="quickEditingProgramId"
				embedded
				:program-id="quickEditingProgramId"
				@close="quickEditingProgramId = null"
				@saved="finishProgramEdit"
			/>
		</Teleport>
	</section>
</template>
