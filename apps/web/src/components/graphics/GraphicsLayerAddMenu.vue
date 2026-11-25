<script setup lang="ts">
import { Braces, ChevronLeft, ChevronRight, Clock3, CloudSun, Image, Plus, Shapes, Type } from '@lucide/vue';
import type { CustomGraphicsSummary, GraphicsLayer } from '@moirai/shared';
import { nextTick, onBeforeUnmount, ref, useId } from 'vue';
import LoadingState from '../LoadingState.vue';

defineProps<{ disabled: boolean; customLayers?: CustomGraphicsSummary[] | undefined; customError?: string }>();
const emit = defineEmits<{ add: [kind: GraphicsLayer['kind'], customId?: string]; retry: [] }>();
const id = useId();
const trigger = ref<HTMLButtonElement>();
const menu = ref<HTMLElement>();
const menuPage = ref<HTMLElement>();
const customOption = ref<HTMLButtonElement>();
const customBack = ref<HTMLButtonElement>();
const choosingCustom = ref(false);
let pageAnimations: Animation[] = [];

/** Layer types that can be added without selecting a saved definition. */
const types = [
	{ kind: 'media', label: 'Add media', icon: Image },
	{ kind: 'text', label: 'Add text', icon: Type },
	{ kind: 'shape', label: 'Add shape', icon: Shapes },
	{ kind: 'clock', label: 'Add clock', icon: Clock3 },
	{ kind: 'weather', label: 'Add weather', icon: CloudSun },
] as const;

/** Release sizing and content effects when changing pages or closing the popover. */
function cancelPageMotion(): void {
	for (const animation of pageAnimations) {
		animation.cancel();
	}
	pageAnimations = [];
}

/** Anchor the menu to its trigger in viewport coordinates. */
function position(event: ToggleEvent): void {
	if (event.newState !== 'open' || !menu.value || !trigger.value) {
		cancelPageMotion();
		choosingCustom.value = false;
		return;
	}
	const bounds = trigger.value.getBoundingClientRect();
	menu.value.style.setProperty('--layer-menu-anchor-left', `${bounds.left}px`);
	menu.value.style.setProperty('--layer-menu-anchor-top', `${bounds.top}px`);
}

/** Restore focus to the plus button when closing an open menu. */
function close(event?: KeyboardEvent): void {
	if (menu.value?.matches(':popover-open')) {
		event?.stopPropagation();
		event?.preventDefault();
		menu.value.hidePopover();
		trigger.value?.focus({ preventScroll: true });
	}
}

/** Resize the fixed popover as the next page enters and transfer keyboard focus. */
async function showPage(custom: boolean): Promise<void> {
	const popup = menu.value;
	if (!popup) {
		return;
	}
	const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	const from = reduced ? 0 : popup.getBoundingClientRect().height;
	cancelPageMotion();
	choosingCustom.value = custom;
	await nextTick();
	if (!popup.matches(':popover-open')) {
		return;
	}

	popup.scrollTop = 0;
	if (!reduced && menuPage.value) {
		const to = popup.getBoundingClientRect().height;
		const styles = getComputedStyle(popup);
		const duration = styles.getPropertyValue('--motion-panel').trim();
		const timing = {
			duration: parseFloat(duration) * (duration.endsWith('ms') ? 1 : 1_000),
			easing: styles.getPropertyValue('--motion-system-ease').trim(),
		};
		if (from !== to) {
			pageAnimations.push(popup.animate([{ height: `${from}px` }, { height: `${to}px` }], timing));
		}
		pageAnimations.push(menuPage.value.animate([
			{ opacity: .65, transform: `translateX(${custom ? 8 : -8}px)` },
			{ opacity: 1, transform: 'translateX(0)' },
		], timing));
	}
	(custom ? customBack.value : customOption.value)?.focus();
}

/** Close before adding so focus has a stable target while the stack updates. */
function add(kind: GraphicsLayer['kind']): void {
	close();
	emit('add', kind);
}

/** Insert a reference only after selecting a saved definition. */
function choose(id: string): void {
	close();
	emit('add', 'custom', id);
}

onBeforeUnmount(cancelPageMotion);
</script>

<template>
	<div @keydown.esc="close">
		<button ref="trigger" type="button" class="button graphics-layer-tool" aria-label="Add layer" title="Add layer" :popovertarget="id" :disabled="disabled"><Plus :size="17" aria-hidden="true" /></button>
		<div :id="id" ref="menu" class="graphics-layer-add-menu" role="group" :aria-label="choosingCustom ? undefined : 'Add layer'" :aria-labelledby="choosingCustom ? `${id}-custom-title` : undefined" popover="auto" @beforetoggle="position">
			<div ref="menuPage">
				<template v-if="choosingCustom">
					<header class="graphics-layer-menu-header">
						<button ref="customBack" type="button" class="icon-button" aria-label="Back to layer types" title="Back to layer types" @click="showPage(false)"><ChevronLeft :size="18" aria-hidden="true" /></button>
						<span :id="`${id}-custom-title`">Custom Layers</span>
					</header>
					<LoadingState v-if="!customLayers && !customError" label="Loading Custom Layers…" />
					<p v-if="customError" class="notice error" role="alert">{{ customError }} <button type="button" @click="emit('retry')">Retry</button></p>
					<p v-else-if="customLayers?.length === 0">Create a layer in the Custom Layers tab first.</p>
					<button v-for="layer in customLayers" :key="layer.id" type="button" class="graphics-layer-menu-item" @click="choose(layer.id)">
						<Braces :size="16" aria-hidden="true" />
						<span>{{ layer.name }}{{ layer.status === 'needs-credentials' ? ' · Needs credentials' : '' }}</span>
					</button>
				</template>
				<template v-else>
					<button v-for="type in types" :key="type.kind" type="button" class="graphics-layer-menu-item" @click="add(type.kind)"><component :is="type.icon" :size="16" aria-hidden="true" />{{ type.label }}</button>
					<button ref="customOption" type="button" class="graphics-layer-menu-item" @click="showPage(true)">
						<Braces :size="16" aria-hidden="true" />Add Custom<ChevronRight class="graphics-layer-menu-disclosure" :size="14" aria-hidden="true" />
					</button>
				</template>
			</div>
		</div>
	</div>
</template>
