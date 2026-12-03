<script setup lang="ts">
import type { IntroCreditMarkerRange, IntroCreditMarkerSource, MediaIntroCreditMarkers } from '@moirai/shared';

defineProps<{ markers: MediaIntroCreditMarkers; duration: number }>();

/** Marker groups share the track and have distinct labels and color swatches. */
const rows = [{ kind: 'intro', label: 'Intro', source: 'introSource' }, { kind: 'credits', label: 'Credits', source: 'creditsSource' }] as const;

/** Display the resolver or evidence that produced the cached result. */
const sourceLabels: Record<IntroCreditMarkerSource, string> = {
	'introdb.app': 'IntroDB.app',
	'theintrodb.org': 'TheIntroDB.org',
	local: 'Local detection',
	'local-chapter': 'Embedded chapters',
	'local-audio': 'Audio fingerprint',
	'local-visual': 'Visual credits detection',
	'local-visual-audio': 'Visual credits detection and audio fingerprint',
};

/** Format source time to milliseconds where a boundary is between whole seconds. */
function clock(value: number): string {
	const milliseconds = Math.round(value * 1_000);
	const seconds = Math.floor(milliseconds / 1_000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	const fraction = milliseconds % 1_000;
	const prefix = hours ? `${hours}:${String(minutes % 60).padStart(2, '0')}` : String(minutes);
	return `${prefix}:${String(seconds % 60).padStart(2, '0')}${fraction ? '.' + String(fraction).padStart(3, '0') : ''}`;
}

/** Position each block in proportion to the indexed duration. */
function blockStyle(range: IntroCreditMarkerRange, duration: number) {
	const start = Math.min(range.start, duration);
	const end = Math.min(range.end, duration);
	return { insetInlineStart: `${100 * start / duration}%`, width: `${100 * (end - start) / duration}%` };
}
</script>

<template>
	<section class="media-marker-timeline" aria-label="Intro and credits timeline">
		<div class="media-marker-scale">
			<span>{{ clock(0) }}</span><span>{{ clock(duration) }}</span>
		</div>
		<div class="media-marker-track" aria-hidden="true">
			<template v-for="row in rows" :key="row.kind">
				<span
					v-for="(range, index) in markers[row.kind]" :key="index" class="media-marker-block"
					:class="`is-${row.kind}`" :style="blockStyle(range, duration)" />
			</template>
		</div>
		<section v-for="row in rows" :key="row.kind" class="media-marker-row" :aria-label="row.label">
			<div class="media-marker-label">
				<span class="media-marker-swatch" :class="`is-${row.kind}`" aria-hidden="true"></span>
				<strong>{{ row.label }}</strong>
				<span v-if="markers[row.source]" class="media-marker-source">{{ sourceLabels[markers[row.source]!] }}</span>
			</div>
			<ul v-if="markers[row.kind]?.length" class="media-marker-ranges" :aria-label="`${row.label} ranges`">
				<li v-for="(range, index) in markers[row.kind]" :key="index">{{ clock(range.start) }}–{{ clock(range.end) }}</li>
			</ul>
			<p v-else class="field-hint">{{ markers[row.kind] === null ? 'Not cached' : 'No range found' }}</p>
		</section>
	</section>
</template>
