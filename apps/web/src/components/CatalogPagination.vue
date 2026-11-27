<script setup lang="ts">
import { ChevronLeft, ChevronRight } from '@lucide/vue';
import { computed } from 'vue';
import { catalogPageNumbers, catalogPageSizes, type CatalogPage } from '../catalog-pagination';
import { countLabel } from '../count-label';

const props = defineProps<{ pagination: CatalogPage; singular: string; label: string; disabled?: boolean }>();
const emit = defineEmits<{ page: [page: number]; size: [size: number] }>();
const pageNumbers = computed(() => catalogPageNumbers(props.pagination));

/** Reject page-size changes from stale controls while keeping their keyboard focus. */
function changePageSize(event: Event): void {
	const select = event.target as HTMLSelectElement;
	if (props.disabled) {
		select.value = String(props.pagination.pageSize);
		return;
	}
	emit('size', Number(select.value));
}

/** Leave keyboard navigation out of the stale select available. */
function handleSizeKey(event: KeyboardEvent): void {
	if (props.disabled && event.key !== 'Tab' && event.key !== 'Escape') {
		event.preventDefault();
	}
}
</script>

<template>
	<footer class="catalog-pagination">
		<span aria-live="polite">
			Showing {{ pagination.start + 1 }}–{{ pagination.end }} of {{ countLabel(pagination.total, singular) }}
		</span>
		<nav class="catalog-page-buttons" :aria-label="`${label} pagination`">
			<button
				type="button"
				:aria-label="`Previous ${singular} page`"
				:disabled="pagination.page <= 1"
				:aria-disabled="disabled || undefined"
				@click="!disabled && emit('page', pagination.page - 1)"
			>
				<ChevronLeft :size="18" />
			</button>
			<template v-for="(page, index) in pageNumbers" :key="page">
				<span v-if="index > 0 && page - pageNumbers[index - 1]! > 1" class="catalog-page-gap" aria-hidden="true">…</span>
				<button
					v-if="pagination.pageCount > 1"
					type="button"
					:aria-label="`Page ${page}`"
					:aria-current="page === pagination.page ? 'page' : undefined"
					:aria-disabled="disabled || undefined"
					@click="!disabled && page !== pagination.page && emit('page', page)"
				>{{ page }}</button>
				<span v-else aria-current="page">{{ page }}</span>
			</template>
			<button
				type="button"
				:aria-label="`Next ${singular} page`"
				:disabled="pagination.page >= pagination.pageCount"
				:aria-disabled="disabled || undefined"
				@click="!disabled && emit('page', pagination.page + 1)"
			>
				<ChevronRight :size="18" />
			</button>
		</nav>
		<select :aria-label="`${label} per page`" :value="pagination.pageSize" :aria-disabled="disabled || undefined" @pointerdown="disabled && $event.preventDefault()" @keydown="handleSizeKey" @change="changePageSize">
			<option v-for="size in catalogPageSizes" :key="size" :value="size">{{ size }} per page</option>
		</select>
	</footer>
</template>
