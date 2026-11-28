<script setup lang="ts">
import { RotateCw } from '@lucide/vue';
import { computed, onMounted } from 'vue';
import { useLibrariesStore } from '../../stores/libraries';

const props = defineProps<{ libraryId: string | undefined }>();
const libraries = useLibrariesStore();
const name = computed(() => libraries.libraries.find(library => library.id === props.libraryId)?.name);

onMounted(() => void libraries.ensureLoaded());
</script>

<template>
	<span v-if="name">{{ name }}</span>
	<span v-else-if="libraries.loading" role="status">Loading source library…</span>
	<span v-else-if="libraries.error" class="program-source-library-error">
		<span role="alert">Could not load source library.</span>
		<button type="button" class="icon-button" aria-label="Retry loading source library" title="Retry loading source library" @click="libraries.load()">
			<RotateCw :size="18" aria-hidden="true" />
		</button>
	</span>
	<span v-else-if="libraries.loaded">Unavailable library</span>
</template>
