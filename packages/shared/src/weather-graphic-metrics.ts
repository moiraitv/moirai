import { availableWeatherFields, formatWeatherReading, type WeatherField, type WeatherPresentation, type WeatherTile, type WeatherView } from './weather.js';
import { broadcastMetricIcons, precipitationIcons, weatherIcon } from './weather-graphic-icons.js';
import { escapeWeatherText, estimateBoldWidth, weatherFieldLabels, weatherTemperatureParts, weatherText, weatherUnitSize, weatherValueText } from './weather-graphic-text.js';
import { weatherPrecipitation } from './weather-precipitation.js';
import type { WeatherReadingSpace } from './weather-graphic-blocks.js';

/** Draw labels at a fixed size across weather styles. */
const labelSize = 14;
/** Keep label/value pairs, columns, and separate measurements consistently spaced. */
const readingGap = 8;
/** Reserve a leading icon beside the complete Current Conditions reading. */
const broadcastIconIndent = 21;

/** Measure and paint the same metric cells on every day face. */
interface MetricGrid {
	width: number;
	height: number;
	fontSize?: number | undefined;
	svg: (tile: WeatherTile, x: number, y: number) => string;
}

/** Describe how a layout places labels and readings within its metric cells. */
interface MetricStyle {
	columns: number;
	maxColumns?: number;
	layout: 'aligned' | 'split' | 'inline' | 'centered-inline' | 'stacked' | 'centered-stack';
	columnGap?: number;
	rowGap?: number;
	fontRatio?: number;
	broadcast?: boolean;
	spanPrecipitation?: boolean;
}

/** Keep each value and any associated icon together on one baseline. */
interface ReadingPart {
	value: string;
	unit: string;
	size: number;
	icon?: 'rain' | 'snow';
	label?: 'Rain' | 'Snow' | 'Precipitation';
	scaleX?: number;
}

/** Natural text and icon measurements used by every column candidate. */
interface ReadingCell {
	label: string;
	value: ReadingPart;
	icon: string | undefined;
	precip: readonly ReadingPart[] | undefined;
	prefixWidth: number;
}

/** Select the supported secondary fields in display order. */
export function weatherMetrics(view: WeatherView, settings: WeatherPresentation, heroMetric?: WeatherField): WeatherField[] {
	return availableWeatherFields(view.mode).filter(field => field !== 'conditions' && field !== 'temperature'
		&& field !== heroMetric && settings.fields.includes(field));
}

/** Account for smaller units and the precipitation icon when fitting one reading. */
function readingWidth({ value, unit, size, icon, scaleX }: ReadingPart): number {
	return textWidth(value, unit, size) * (scaleX ?? 1) + (icon ? 15 : 0);
}

/** Measure one baseline of variable-sized text. */
function textWidth(value: string, unit: string, size: number): number {
	return estimateBoldWidth(value) * size + estimateBoldWidth(unit) * weatherUnitSize(size);
}

/** Keep a wide numeric reading intact with a horizontal fit inside its allotted width. */
function drawReading(part: ReadingPart, x: number, y: number, anchor: 'start' | 'middle' | 'end', muted: boolean): string {
	const { value, unit, size, scaleX } = part;
	if (!scaleX) {
		return weatherValueText(value, unit, x, y, size, anchor, muted);
	}
	return `<g transform="translate(${x} 0) scale(${scaleX} 1)">${weatherValueText(value, unit, 0, y, size, anchor, muted)}</g>`;
}

/** Shrink the units and solar clock suffix while retaining their complete content. */
function readingParts(field: WeatherField, reading: string, size: number): ReadingPart {
	if (field === 'feelsLike') {
		const [value, unit] = weatherTemperatureParts(reading);
		return { value, unit, size };
	}

	const match = field === 'sunrise' || field === 'sunset'
		? /^(\d{1,2}:\d{2})( .+)$/u.exec(reading)
		: /^(.*?)(%| (?:mph|km\/h|hPa|inHg|km|mi))$/u.exec(reading);
	return match ? { value: match[1]!, unit: match[2]!, size } : { value: reading, unit: '', size };
}

/** Keep probability and each independently reported amount on a shared baseline. */
function precipitationParts(
	tile: WeatherTile,
	settings: WeatherPresentation,
	view: WeatherView,
	size: number,
): ReadingPart[] {
	if (!tile.readings) {
		return [];
	}
	const { chance, amounts } = weatherPrecipitation(tile.readings, settings.units, view.mode);
	const probability = chance ? [{ value: chance, unit: '', size }] : [];
	const genericIcon = tile.readings.condition === 'snow' || tile.readings.precipitationType?.toLowerCase() === 'snow' ? 'snow' : 'rain';
	const measurements = amounts.map(({ value, unit, kind }): ReadingPart => ({
		value, unit, size: Math.round(size * .9), icon: kind ?? genericIcon,
		label: kind === 'rain' ? 'Rain' : kind === 'snow' || genericIcon === 'snow' ? 'Snow' : 'Precipitation',
	}));
	return [...probability, ...measurements];
}

/** Size a line of complete readings with a fixed gap between them. */
function lineWidth(parts: readonly ReadingPart[]): number {
	return parts.reduce((width, part) => width + readingWidth(part), 0) + Math.max(0, parts.length - 1) * readingGap;
}

/** Fit exceptional amounts into a full tile while preserving icons, gaps, and chance typography. */
function fitPrecipitation(parts: readonly ReadingPart[], available: number): readonly ReadingPart[] {
	const excess = lineWidth(parts) - available;
	if (excess <= 0) {
		return parts;
	}
	const amountWidth = parts.reduce((width, part) => width + (part.icon ? textWidth(part.value, part.unit, part.size) : 0), 0);
	const scaleX = amountWidth ? Math.min(1, Math.max(1, amountWidth - excess) / amountWidth) : 1;
	return parts.map(part => part.icon ? { ...part, scaleX } : part);
}

/** Paint each precipitation measurement and its icon together without splitting its text. */
function precipitationLine(parts: readonly ReadingPart[], x: number, y: number, anchor: 'start' | 'middle' | 'end', muted: boolean): string {
	const width = lineWidth(parts);
	let left = x - (anchor === 'end' ? width : anchor === 'middle' ? width / 2 : 0);
	return parts.map(part => {
		const { value, unit, icon, label } = part;
		const reading = drawReading(part, left + (icon ? 15 : 0), y, 'start', muted);
		const markup = icon ? `<g aria-label="${label} ${escapeWeatherText(value + unit)}">${weatherIcon(precipitationIcons[icon], left, y, 12)}${reading}</g>`
			: reading;
		left += readingWidth(part) + readingGap;
		return markup;
	}).join('');
}

/** Lay out equal columns, optionally reserving the whole precipitation row. */
function metricPositions(fields: readonly WeatherField[], columns: number, fullPrecipitationRow: boolean, rowHeight: number, stacked: boolean) {
	let nextColumn = 0;
	let top = 0;
	const positions = fields.map(field => {
		const full = field === 'precipitation' && fullPrecipitationRow;
		if (full && nextColumn) {
			top += rowHeight;
			nextColumn = 0;
		}
		const position = { full, column: nextColumn, top };
		nextColumn += full ? columns : 1;
		if (nextColumn === columns) {
			top += rowHeight + (full && !stacked ? 18 : 0);
			nextColumn = 0;
		}
		return position;
	});
	return { positions, height: top + (nextColumn ? rowHeight : 0) - 2 };
}

/** Keep complete labels and values inside each cell, including centered heading icons. */
function measureCell(cell: ReadingCell, layout: MetricStyle['layout']) {
	const { label, value, icon, precip, prefixWidth } = cell;
	const heading = estimateBoldWidth(label) * labelSize;
	const amount = precip?.length ? lineWidth(precip) : readingWidth(value);
	if (layout === 'stacked') {
		return { label: 0, value: Math.max(heading, amount) + (icon ? broadcastIconIndent : 0) };
	}
	if (layout === 'centered-stack') {
		return { label: 0, value: Math.max(heading + (icon ? 18 : 0), amount) };
	}
	if (layout === 'inline' || layout === 'centered-inline') {
		return { label: 0, value: amount + (precip?.length ? prefixWidth : 0) };
	}
	return { label: heading, value: amount };
}

/** Align labels and values within compact column tracks shared across rows and days. */
function metricTracks(
	measurements: readonly { label: number; value: number }[],
	positions: ReturnType<typeof metricPositions>['positions'],
	columns: number,
	gap: number,
) {
	const tracks = Array.from({ length: columns }, () => ({ left: 0, label: 0, value: 0, width: 0 }));
	for (const [index, position] of positions.entries()) {
		if (!position.full) {
			const track = tracks[position.column]!;
			track.label = Math.max(track.label, measurements[index]!.label);
			track.value = Math.max(track.value, measurements[index]!.value);
		}
	}

	let width = 0;
	for (const track of tracks) {
		track.left = width;
		track.width = Math.ceil(track.label + (track.label ? readingGap : 0) + track.value + 2);
		width += track.width + gap;
	}
	return { tracks, width: width - gap };
}

/** Reserve space for readings with the usual digit counts and longest common unit forms. */
const referenceValues: Partial<Record<WeatherField, readonly [string, string]>> = {
	wind: ['NW 999 mph', 'NW 999 km/h'],
	gust: ['999 mph', '999 km/h'],
	precipitationType: ['Freezing Rain', 'Freezing Rain'],
	sunrise: ['12:59 PM GMT+12:45', '23:59 GMT+12:45'],
	sunset: ['12:59 PM GMT+12:45', '23:59 GMT+12:45'],
	feelsLike: ['-99°F', '-99°C'],
	humidity: ['100%', '100%'],
	pressure: ['99.99 inHg', '9999 hPa'],
	visibility: ['999 mi', '999 km'],
};

/** Make track positions depend on the configured reading rather than the latest observation. */
function referenceCell(field: WeatherField, units: WeatherPresentation['units'], size: number, inline: boolean, broadcast: boolean): ReadingCell {
	const label = field === 'precipitationType' ? 'Type' : weatherFieldLabels[field];
	const prefix = inline ? label + ' ' : '';
	const reference = referenceValues[field]?.[units === 'imperial' ? 0 : 1] ?? '—';
	const value = readingParts(field, reference, size);
	value.value = prefix + value.value;
	const precip: ReadingPart[] | undefined = field === 'precipitation' ? [
		{ value: '100%', unit: '', size },
		{ value: '99.9', unit: units === 'imperial' ? '"/h' : ' cm/h', size: Math.round(size * .9), icon: 'rain' },
		{ value: '99.9', unit: units === 'imperial' ? '"/h' : ' cm/h', size: Math.round(size * .9), icon: 'snow' },
	] : undefined;
	return { label, value, icon: broadcast ? broadcastMetricIcons[field] : undefined, precip, prefixWidth: estimateBoldWidth(prefix) * size };
}

/** Try each column count against the remaining space using the same slots across days. */
function fitMetricColumns(
	cells: readonly ReadingCell[],
	fields: readonly WeatherField[],
	style: MetricStyle,
	rowHeight: number,
	cap: number,
	space?: WeatherReadingSpace,
) {
	const { layout, columnGap = readingGap } = style;
	const stacked = layout === 'stacked' || layout === 'centered-stack';
	const measurements = cells.map(cell => measureCell(cell, layout));
	const precipitation = cells.find(cell => cell.precip);
	const spanWidth = precipitation ? Math.ceil(measureCell(precipitation, 'centered-stack').value + 2) : 0;
	const spanChoices = !precipitation ? [false] : style.spanPrecipitation ? [true] : space && !stacked && !layout.endsWith('inline') ? [false, true] : [false];
	const columnLimit = Math.min(style.maxColumns ?? fields.length, fields.length);
	const columnChoices = space ? Array.from({ length: columnLimit }, (_, index) => index + 1) : [Math.min(style.columns, columnLimit)];
	let best: (ReturnType<typeof metricTracks> & ReturnType<typeof metricPositions> & { columns: number; scale: number }) | undefined;

	for (const columns of columnChoices) {
		for (const fullPrecipitationRow of spanChoices) {
			const rows = metricPositions(fields, columns, fullPrecipitationRow, rowHeight, stacked);
			const grid = metricTracks(measurements, rows.positions, columns, columnGap);
			const width = Math.max(grid.width, fullPrecipitationRow ? spanWidth : 0);
			const scale = space ? Math.min(space.width / width, space.height / rows.height, cap) : Math.min(1, cap);
			if (!best || scale > best.scale + 1e-9 || (Math.abs(scale - best.scale) <= 1e-9 && columns === style.columns && columns !== best.columns)) {
				const centered = layout === 'aligned' || layout.startsWith('centered');
				const offset = centered ? (width - grid.width) / 2 : 0;
				best = { ...rows, width, columns, scale, tracks: grid.tracks.map(track => ({ ...track, left: track.left + offset })) };
			}
		}
	}
	return best!;
}

/** Draw readings in fixed slots, fitting unusually long values without moving adjacent readings. */
export function weatherMetricGrid(
	fields: readonly WeatherField[],
	settings: WeatherPresentation,
	view: WeatherView,
	style: MetricStyle,
	primarySize: number,
	space?: WeatherReadingSpace,
): MetricGrid {
	if (!fields.length) {
		return { width: 0, height: 0, svg: () => '' };
	}

	const { layout } = style;
	const stacked = layout === 'stacked' || layout === 'centered-stack';
	const inline = layout === 'inline' || layout === 'centered-inline';
	const centered = layout.startsWith('centered');
	const valueSize = stacked ? 16 : labelSize;
	const rowHeight = Math.ceil(valueSize * 1.18) + (stacked ? 18 : 0) + (style.rowGap ?? 6);
	const cells = fields.map(field => referenceCell(field, settings.units, valueSize, inline, style.broadcast ?? false));
	const cap = primarySize * (style.fontRatio ?? .9) / Math.max(labelSize, valueSize);
	const available = space && space.width > 0 && space.height > 0 ? space : undefined;
	const { width, height, scale, positions, tracks } = fitMetricColumns(cells, fields, style, rowHeight, cap, available);

	return {
		width: width * scale,
		height: height * scale,
		fontSize: labelSize * scale,
		svg: (tile, x, y) => {
			const body = cells.map(({ label, icon, prefixWidth }, index) => {
				const field = fields[index]!;
				const position = positions[index]!;
				const track = tracks[position.column]!;
				const { left } = track;
				const top = position.top + labelSize + 1;
				const middle = left + track.width / 2;
				const indent = icon && layout === 'stacked' ? broadcastIconIndent : 0;
				const available = position.full ? width : track.value - indent;
				const reading = field === 'precipitation' ? '—' : formatWeatherReading(field, tile.readings, settings.units, view.zone ?? 'UTC', view.showSolarTimeZone);
				const part = readingParts(field, reading, valueSize);
				if (inline) {
					part.value = label + ' ' + part.value;
				}
				const natural = readingWidth(part);
				const value = natural > available ? { ...part, scaleX: available / natural } : part;
				const amounts = field === 'precipitation' ? fitPrecipitation(precipitationParts(tile, settings, view, valueSize), available - prefixWidth) : [];
				const draw = (valueX: number, valueY: number, anchor: 'start' | 'middle' | 'end') => amounts.length
					? precipitationLine(amounts, valueX, valueY, anchor, inline)
					: drawReading(value, valueX, valueY, anchor, inline);

				if (inline) {
					const anchor = centered ? 'middle' : 'start';
					if (!amounts.length) {
						return draw(centered ? middle : left, top, anchor);
					}
					const groupLeft = centered ? middle - (prefixWidth + lineWidth(amounts)) / 2 : left;
					return weatherText(label, groupLeft, top, labelSize, 'start', true) + draw(groupLeft + prefixWidth, top, 'start');
				}
				if (stacked || position.full) {
					if (icon && indent && !position.full) {
						const textX = left + indent;
						return weatherIcon(icon, left, top + 10, 16) + weatherText(label, textX, top, labelSize, 'start', true)
							+ draw(textX, top + 18, 'start');
					}
					const anchor = centered || position.full ? 'middle' : 'start';
					const textX = position.full ? width / 2 : centered ? middle : left;
					const labelLeft = textX - (estimateBoldWidth(label) * labelSize + 18) / 2;
					const heading = icon ? weatherIcon(icon, labelLeft, top, 14) + weatherText(label, labelLeft + 18, top, labelSize, 'start', true)
						: weatherText(label, textX, top, labelSize, anchor, true);
					return heading + draw(textX, top + 18, anchor);
				}
				const edge = left + track.label;
				return weatherText(label, layout === 'aligned' ? edge : left, top, labelSize, layout === 'aligned' ? 'end' : 'start', true)
					+ draw(edge + readingGap, top, 'start');
			}).join('');
			return `<g transform="translate(${x} ${y}) scale(${scale})">${body}</g>`;
		},
	};
}
