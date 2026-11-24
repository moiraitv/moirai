<script setup lang="ts">
import { computed } from 'vue';
import { MOCK_WEATHER_SOURCE, SAMPLE_WEATHER_NAME, availableWeatherFields, graphicsSampleStart, sampleWeatherView, weatherFieldLabels, weatherFields, weatherGraphicLayout, weatherLayoutLabels, weatherLayouts, type GraphicsLayer, type WeatherField, type WeatherPresentation, type WeatherSourceSummary } from '@moirai/shared';

import { weatherSourceTypes } from '../../weather-sources';

const { layer, sources, sourcesError } = defineProps<{
	layer: Extract<GraphicsLayer, { kind: 'weather' }>; sources: WeatherSourceSummary[] | undefined; sourcesError: string | undefined;
}>();
const selectedSource = computed(() => sources?.find(entry => entry.id === layer.weather.source));
const emit = defineEmits<{ retry: []; patch: [changes: Record<string, unknown>] }>();
const days = Array.from({ length: 8 }, (_, index) => index);
const small = computed(() => {
	const fitted = weatherGraphicLayout(sampleWeatherView(layer.weather, graphicsSampleStart), layer.weather, layer.width * 19.2, layer.height * 10.8);
	return (fitted.metricSize ?? fitted.scale * 15) < 15;
});

/** Change one presentation setting without losing other weather selections. */
function patch<K extends keyof WeatherPresentation>(key: K, value: WeatherPresentation[K]): void {
	emit('patch', { weather: { ...layer.weather, [key]: value } });
}

/** Clamp an edited coordinate to its geographic range. */
function coordinate(key: 'latitude' | 'longitude', event: Event): void {
	const input = event.target as HTMLInputElement;
	const value = input.valueAsNumber;
	if (!Number.isFinite(value)) {
		input.value = String(layer.weather.location[key]);
		return;
	}
	const maximum = key === 'latitude' ? 90 : 180;
	const bounded = Math.max(-maximum, Math.min(maximum, value));
	input.value = String(bounded);
	patch('location', { ...layer.weather.location, [key]: bounded });
}

/** Adjust the forecast boundaries without creating an inverted date range. */
function forecast(key: 'start' | 'end', value: number): void {
	const current = layer.weather.presentation;
	if (current.mode === 'forecast') {
		patch('presentation', { mode: 'forecast',
			start: key === 'start' ? value : Math.min(current.start, value),
			end: key === 'end' ? value : Math.max(current.end, value) });
	}
}

/** Keep the selected readings in the shared display order. */
function reading(field: WeatherField, checked: boolean): void {
	const selected = new Set(layer.weather.fields);
	if (checked) {
		selected.add(field);
	}
	else {
		selected.delete(field);
	}
	patch('fields', weatherFields.filter(item => selected.has(item)));
}
</script>

<template>
	<fieldset class="graphics-settings-group form-grid graphics-full-row">
		<legend>Source and Location</legend>
		<label class="graphics-inspector-inline"><span>Data source</span>
			<select :value="layer.weather.source" :disabled="!sources" @change="patch('source', ($event.target as HTMLSelectElement).value)">
				<option :value="MOCK_WEATHER_SOURCE">{{ SAMPLE_WEATHER_NAME }}</option>
				<option v-if="layer.weather.source !== MOCK_WEATHER_SOURCE && !selectedSource" :value="layer.weather.source" disabled>{{ sources ? 'Missing weather source' : 'Saved weather source' }}</option>
				<option v-for="entry in sources" :key="entry.id" :value="entry.id">{{ entry.name }} · {{ weatherSourceTypes[entry.type].title }}{{ entry.status === 'needs-credentials' ? ' · Needs credentials' : '' }}</option>
			</select>
		</label>
		<p v-if="sourcesError" class="notice error" role="alert">{{ sourcesError }} <button type="button" class="button secondary" @click="emit('retry')">Retry</button></p>
		<p v-else-if="!sources" role="status">Loading weather sources…</p>
		<p v-else-if="layer.weather.source !== MOCK_WEATHER_SOURCE && selectedSource?.status !== 'available'" class="notice warning">
			This source cannot supply live weather. Check Settings → Data Sources.
		</p>
		<div class="graphics-property-row">
			<label><span>Latitude</span><input type="number" min="-90" max="90" step="any" :value="layer.weather.location.latitude" @change="coordinate('latitude', $event)" /></label>
			<label><span>Longitude</span><input type="number" min="-180" max="180" step="any" :value="layer.weather.location.longitude" @change="coordinate('longitude', $event)" /></label>
		</div>
	</fieldset>
	<fieldset class="graphics-settings-group form-grid graphics-full-row">
		<legend>Presentation</legend>
		<div class="graphics-property-row">
			<label><span>Weather display</span><select :value="layer.weather.presentation.mode" @change="patch('presentation', ($event.target as HTMLSelectElement).value === 'current' ? { mode: 'current' } : { mode: 'forecast', start: 0, end: 6 })"><option value="current">Current Conditions</option><option value="forecast">Daily Forecast</option></select></label>
			<label><span>Units</span><select :value="layer.weather.units" @change="patch('units', ($event.target as HTMLSelectElement).value as WeatherPresentation['units'])"><option value="imperial">Imperial</option><option value="metric">Metric</option></select></label>
		</div>
		<label class="graphics-inspector-inline"><span>Layout style</span><select :value="layer.weather.layout ?? 'adaptive'" @change="patch('layout', ($event.target as HTMLSelectElement).value as WeatherPresentation['layout'])">
			<option v-for="layout in weatherLayouts" :key="layout" :value="layout">{{ weatherLayoutLabels[layout] }}</option>
		</select></label>
		<div v-if="layer.weather.presentation.mode === 'forecast'" class="graphics-property-row">
			<label v-for="key in ['start', 'end'] as const" :key="key"><span>{{ key === 'start' ? 'First day' : 'Last day' }}</span>
				<select :value="layer.weather.presentation[key]" @change="forecast(key, Number(($event.target as HTMLSelectElement).value))">
					<option v-for="day in days" :key="day" :value="day">{{ day === 0 ? 'Today' : day === 1 ? 'Tomorrow' : day + ' days from today' }}</option>
				</select>
			</label>
		</div>
		<fieldset class="graphics-weather-fields">
			<legend>Readings</legend>
			<label v-for="field in availableWeatherFields(layer.weather.presentation.mode)" :key="field" class="graphics-checkbox"><input type="checkbox" :checked="layer.weather.fields.includes(field)" @change="reading(field, ($event.target as HTMLInputElement).checked)" /> {{ weatherFieldLabels[field] }}</label>
		</fieldset>
		<fieldset class="graphics-weather-fields">
			<legend>Attribution</legend>
			<label class="graphics-checkbox"><input type="checkbox" :checked="layer.weather.showAttributionLogo !== false" @change="patch('showAttributionLogo', ($event.target as HTMLInputElement).checked)" /> Show attribution logo</label>
			<label class="graphics-checkbox"><input type="checkbox" :checked="layer.weather.showAttributionLink !== false" @change="patch('showAttributionLink', ($event.target as HTMLInputElement).checked)" /> Show attribution link</label>
		</fieldset>
		<p v-if="small" class="notice warning">Weather readings may be hard to read at this size.</p>
	</fieldset>
	<fieldset class="graphics-settings-group form-grid graphics-full-row">
		<legend>When Data Is Unavailable</legend>
		<label class="graphics-inspector-inline"><span>Fallback</span><select :value="layer.weather.unavailable" @change="patch('unavailable', ($event.target as HTMLSelectElement).value as WeatherPresentation['unavailable'])">
			<option value="hide">Hide</option><option value="message">Weather Unavailable</option><option value="last-known">Show Last Known</option>
		</select></label>
	</fieldset>
</template>
