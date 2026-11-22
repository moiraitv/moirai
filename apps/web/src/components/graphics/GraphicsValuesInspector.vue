<script setup lang="ts">
import { Copy, List, Search, X } from '@lucide/vue';
import { graphicsSampleStart, graphicsTimeFormatter, sampleGraphicsContext, type GraphicsPreviewContext } from '@moirai/shared';
import { computed, nextTick, onBeforeUnmount, ref, useId } from 'vue';
import { useClipboardFeedback } from '../../composables/useClipboardFeedback';
import TransientToast from '../TransientToast.vue';

/** One copyable Liquid path, with absent and blank values shown separately. */
interface ValueRow {
	path: string;
	value: string;
	empty: boolean;
}

const props = defineProps<{
	channelName: string | undefined;
	elapsed: number;
	preview: GraphicsPreviewContext | undefined;
	loading: boolean;
	failed: boolean;
}>();

const id = useId();
const trigger = ref<HTMLButtonElement>();
const popover = ref<HTMLElement>();
const search = ref<HTMLInputElement>();
const open = ref(false);
const query = ref('');
let previewResize: ResizeObserver | undefined;
const { message: copyMessage, error: copyError, copy } = useClipboardFeedback();
const context = computed(() => props.channelName === undefined ? sampleGraphicsContext : props.preview?.context);
const channel = computed(() => props.channelName ?? `${sampleGraphicsContext.channel.name} (sample)`);
const position = computed(() => props.channelName === undefined
	? { at: new Date(graphicsSampleStart + props.elapsed).toISOString(), timeZone: 'UTC' }
	: props.preview?.position);
const time = computed(() => position.value && graphicsTimeFormatter(position.value.timeZone, true).format(new Date(position.value.at)));
const status = computed(() => {
	if (props.channelName === undefined) {
		return '';
	}
	if (props.loading) {
		return 'Loading schedule…';
	}
	if (props.failed) {
		return 'Could not load schedule values.';
	}
	if (props.preview?.availability === 'gap') {
		return 'Schedule gap';
	}
	return props.preview?.availability === 'available' ? '' : 'Schedule data unavailable';
});

/** Walk the resolved data using Liquid's dotted properties and indexed lists. */
function collectRows(path: string, value: unknown, rows: ValueRow[]): void {
	if (Array.isArray(value) && value.length) {
		value.forEach((item, index) => collectRows(`${path}[${index}]`, item, rows));
		return;
	}
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		const entries = Object.entries(value);
		if (entries.length) {
			entries.forEach(([key, item]) => collectRows(`${path}.${key}`, item, rows));
			return;
		}
	}

	const empty = value == null || value === '';
	const display = value == null ? 'Missing' : value === '' ? 'Blank' : typeof value === 'object' ? JSON.stringify(value) : String(value);
	rows.push({ path, value: display, empty });
}

/** Collect a section's paths in the same order as its context namespaces. */
function section(title: string, values: Record<string, unknown>) {
	const rows: ValueRow[] = [];
	for (const [path, value] of Object.entries(values)) {
		collectRows(path, value, rows);
	}
	return { title, rows };
}

const groups = computed(() => {
	const values = context.value;
	if (!values) {
		return [];
	}

	return [
		section('Playing clip', { media: values.media, program: values.program }),
		section('Guide listings', { now: values.now, next: values.next, upcoming: values.upcoming }),
		section('Individual airings', { airings: values.airings }),
		section('Channel', { channel: values.channel }),
	];
});
const term = computed(() => query.value.trim().toLowerCase());
const matches = computed(() => {
	const filter = term.value;
	return filter ? groups.value.map(group => ({
		title: group.title,
		rows: group.rows.filter(row => `${row.path} ${row.value}`.toLowerCase().includes(filter)),
	})).filter(group => group.rows.length) : groups.value;
});

/** Anchor over the preview where possible, leaving the editor controls accessible. */
function place(event?: Event): void {
	const button = trigger.value;
	const panel = popover.value;
	if (!open.value || !button || !panel || (event?.type === 'scroll' && event.target instanceof Element && !event.target.contains(button))) {
		return;
	}

	const anchor = button.getBoundingClientRect();
	const preview = button.closest('.graphics-preview-panel')?.getBoundingClientRect();
	const toolbar = button.closest('.graphics-preview-controls')?.getBoundingClientRect() ?? anchor;
	const { clientWidth, clientHeight } = document.documentElement;
	const edge = 8;
	const leftEdge = Math.max(edge, preview?.left ?? edge);
	const rightEdge = Math.min(clientWidth - edge, preview?.right ?? clientWidth);
	const above = toolbar.top - 2 * edge;
	const below = clientHeight - toolbar.bottom - 2 * edge;
	const openAbove = above >= 260 || above >= below;
	panel.style.maxWidth = `${rightEdge - leftEdge}px`;
	const width = panel.getBoundingClientRect().width;
	Object.assign(panel.style, {
		left: `${Math.max(leftEdge, Math.min(anchor.left, rightEdge - width))}px`,
		top: openAbove ? 'auto' : `${toolbar.bottom + edge}px`,
		bottom: openAbove ? `${clientHeight - toolbar.top + edge}px` : 'auto',
		maxHeight: `min(42rem, ${Math.max(0, openAbove ? above : below)}px)`,
	});
}

/** Open a nonmodal panel and focus the field search. */
async function show(): Promise<void> {
	query.value = '';
	copyError.value = '';
	copyMessage.value = '';
	open.value = true;
	await nextTick();
	place();

	const preview = trigger.value?.closest('.graphics-preview-panel');
	if (preview) {
		// The preview grid can reflow after the window resize event.
		previewResize = new ResizeObserver(() => place());
		previewResize.observe(preview);
	}
	window.addEventListener('resize', place);
	window.addEventListener('scroll', place, true);
	search.value?.focus({ preventScroll: true });
}

/** Dismiss the inspector and report whether it handled the editor's Escape. */
function close(): boolean {
	if (!open.value) {
		return false;
	}
	open.value = false;
	previewResize?.disconnect();
	window.removeEventListener('resize', place);
	window.removeEventListener('scroll', place, true);
	trigger.value?.focus({ preventScroll: true });
	return true;
}

onBeforeUnmount(() => {
	previewResize?.disconnect();
	window.removeEventListener('resize', place);
	window.removeEventListener('scroll', place, true);
});
defineExpose({ close });
</script>

<template>
	<button
		ref="trigger" type="button" class="button secondary graphics-values-trigger" aria-haspopup="dialog"
		:aria-expanded="open" :aria-controls="id" @click="open ? close() : show()">
		<List :size="17" aria-hidden="true" />Inspect values
	</button>
	<section v-if="open" :id="id" ref="popover" class="graphics-values-popover" role="dialog" :aria-labelledby="`${id}-title`" @keydown.esc.stop.prevent="close">
		<header>
			<div>
				<h4 :id="`${id}-title`">Inspect values</h4>
				<p>{{ channel }}<template v-if="position && time"> · <time :datetime="position.at" :title="`${position.at} · ${position.timeZone}`">{{ time }}</time></template></p>
			</div>
			<button type="button" class="icon-button" aria-label="Close values" @click="close">
				<X :size="18" aria-hidden="true" />
			</button>
		</header>
		<label class="graphics-values-search">
			<Search :size="16" aria-hidden="true" />
			<input ref="search" v-model="query" type="search" aria-label="Search fields or values" placeholder="Search fields or values" @keydown.enter.prevent />
		</label>
		<p v-if="copyError" class="notice error" role="alert">{{ copyError }}</p>
		<div class="graphics-values-results">
			<p v-if="status" class="graphics-values-status" role="status">{{ status }}</p>
			<p v-if="context && term && !matches.length" class="graphics-values-status" role="status">No matching fields.</p>
			<section v-for="group in matches" :key="group.title">
				<h5>{{ group.title }}</h5>
				<dl>
					<div v-for="row in group.rows" :key="row.path">
						<dt><code>{{ row.path }}</code></dt>
						<dd>
							<span :class="{ 'graphics-value-empty': row.empty }">{{ row.value }}</span>
							<button type="button" class="icon-button" :aria-label="`Copy ${row.path}`" :title="`Copy {{ ${row.path} }}`" @click="copy(`{{ ${row.path} }}`, 'Liquid expression')">
								<Copy :size="14" aria-hidden="true" />
							</button>
						</dd>
					</div>
				</dl>
			</section>
		</div>
		<TransientToast v-if="copyMessage" inline :message="copyMessage" @close="copyMessage = ''" />
	</section>
</template>
