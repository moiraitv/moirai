import { formatWeatherTemperature, type WeatherField, type WeatherPresentation, type WeatherTile } from './weather.js';

/** Names of the readings in the graphics editor. */
export const weatherFieldLabels: Record<WeatherField, string> = {
	conditions: 'Conditions', temperature: 'Temperature', wind: 'Wind', gust: 'Gusts',
	precipitation: 'Precipitation', precipitationType: 'Precipitation Type', sunrise: 'Sunrise', sunset: 'Sunset',
	feelsLike: 'Feels Like', humidity: 'Humidity', pressure: 'Pressure', visibility: 'Visibility',
};

/** Prevent configuration and provider text from becoming SVG markup. */
export function escapeWeatherText(text: string): string {
	return text.replace(/[&<>"']/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!);
}

/** Estimate bold Sans glyph widths conservatively for browser and broadcast renderers. */
export function estimateBoldWidth(text: string): number {
	let width = 0;
	for (const character of text) {
		if (/^[ijlI .,'!:;|°"/-]$/u.test(character)) {
			width += 0.33;
		}
		else if (/^[frt]$/u.test(character)) {
			width += 0.44;
		}
		else if (/^[MWmw@%&]$/u.test(character) || !/^[\x20-\x7e]$/u.test(character)) {
			width += 1.0;
		}
		else if (/^[0-9]$/u.test(character)) {
			width += 0.64;
		}
		else {
			width += /^[a-z]$/u.test(character) ? 0.60 : 0.76;
		}
	}
	return width;
}

/** Wrap at word boundaries when possible and fit the last line with a visible ellipsis. */
export function wrapWeatherText(value: string, width: number, size: number, maxLines: number): string[] {
	const limit = width / size;
	const lines: string[] = [];
	let remaining = value.trim();
	while (remaining && lines.length < maxLines) {
		if (estimateBoldWidth(remaining) <= limit) {
			lines.push(remaining);
			break;
		}

		const last = lines.length === maxLines - 1;
		const suffix = last ? '…' : '';
		let line = '';
		for (const character of remaining) {
			if (estimateBoldWidth(line + character + suffix) > limit) {
				break;
			}
			line += character;
		}
		const boundary = line.lastIndexOf(' ');
		if (boundary > 0 && remaining[line.length] !== ' ' && !last) {
			line = line.slice(0, boundary);
		}
		lines.push(line.trimEnd() + suffix);
		if (!line) {
			break;
		}
		remaining = remaining.slice(line.length).trimStart();
	}
	return lines;
}

/** Position fixed-size SVG text with optional continuation lines on the same anchor. */
export function weatherText(
	lines: string | readonly string[],
	x: number,
	y: number,
	size: number,
	anchor: 'start' | 'middle' | 'end' = 'start',
	muted = false,
): string {
	const text = typeof lines === 'string' ? escapeWeatherText(lines) : lines.length === 1 ? escapeWeatherText(lines[0]!)
		: lines.map((line, index) => `<tspan x="${x}" dy="${index ? Math.ceil(size * 1.18) : 0}">${escapeWeatherText(line)}</tspan>`).join(' ');
	return `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}"${muted ? ' fill="#CBDDE6"' : ' font-weight="700"'}>${text}</text>`;
}

/** Keep unit typography proportional across hero temperatures and secondary readings. */
export function weatherUnitSize(size: number): number {
	return Math.round(size * .72);
}

/** Separate the visible temperature unit, including the degree sign, from its reading. */
export function weatherTemperatureParts(value: string): [value: string, unit: string] {
	const match = /^(.*?)(°[FC]?)$/u.exec(value);
	return match ? [match[1]!, match[2]!] : [value, ''];
}

/** Leave room for a signed temperature and its smaller unit across data updates. */
export function weatherTemperatureWidth(size: number, unit = '°F'): number {
	return Math.ceil(estimateBoldWidth('999') * size + estimateBoldWidth(unit) * weatherUnitSize(size) + 2);
}

/** Draw a single reading with a smaller unit on the same baseline. */
export function weatherValueMarkup(value: string, unit: string, size: number): string {
	return escapeWeatherText(value) + (unit ? `<tspan font-size="${weatherUnitSize(size)}">${escapeWeatherText(unit)}</tspan>` : '');
}

/** Draw a single-line value, preserving the space before units such as mph. */
export function weatherValueText(
	value: string,
	unit: string,
	x: number,
	y: number,
	size: number,
	anchor: 'start' | 'middle' | 'end' = 'start',
	muted = false,
): string {
	const style = muted ? ' fill="#CBDDE6"' : ' font-weight="700"';
	return `<text xml:space="preserve" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}"${style}>${weatherValueMarkup(value, unit, size)}</text>`;
}

/** Keep the full temperature and reduce its type only when the selected slot is too narrow. */
export function currentTemperatureSvg(
	reading: string,
	x: number,
	y: number,
	size: number,
	width: number,
	anchor: 'start' | 'middle' = 'start',
): string {
	const [value, unit] = weatherTemperatureParts(reading);
	const required = estimateBoldWidth(value) * size + estimateBoldWidth(unit) * weatherUnitSize(size);
	return weatherValueText(value, unit, x, y, size * Math.min(1, width / required), anchor);
}

/** Draw the optional apparent-temperature caption with the standard smaller unit. */
export function feelsLikeSvg(reading: string, x: number, y: number, size: number, width: number): string {
	const [value, unit] = weatherTemperatureParts(reading);
	const label = weatherFieldLabels.feelsLike + ' ' + value;
	const natural = estimateBoldWidth(label) * size + estimateBoldWidth(unit) * weatherUnitSize(size);
	return weatherValueText(label, unit, x, y, Math.min(size, size * width / natural), 'start', true);
}

/** Draw an inset separator between neighboring forecast days. */
export function weatherDivider(path: string): string {
	return path ? `<path d="${path}" fill="none" stroke="#A6B9CA" stroke-opacity=".35" stroke-width="1.5"/>` : '';
}

/** Placement and existing unit treatment of one forecast temperature pair. */
interface ForecastTemperatureSlot {
	x: number;
	y: number;
	size: number;
	align?: 'start' | 'middle';
	units?: 'both' | 'last' | 'degree';
	lowY?: number;
	width: number;
}

/** Distinguish the high and low by weight, size, and opacity and retain a single-value fallback. */
export function forecastTemperatureSvg(tile: WeatherTile, units: WeatherPresentation['units'], slot: ForecastTemperatureSlot): string {
	const reading = tile.readings;
	if (reading?.high === undefined && reading?.low === undefined) {
		const value = formatWeatherTemperature(reading?.temperature, units);
		return currentTemperatureSvg(
			slot.units === 'degree' ? value.replace(/[FC]$/u, '') : value,
			slot.x,
			slot.y,
			slot.size,
			slot.width,
			slot.align,
		);
	}

	const high = formatWeatherTemperature(reading?.high, units);
	const low = formatWeatherTemperature(reading?.low, units);
	const first = slot.units === 'degree' || slot.units === 'last' && low !== '—' ? high.replace(/[FC]$/u, '') : high;
	const second = slot.units === 'degree' ? low.replace(/[FC]$/u, '') : low;
	const nominalLow = Math.round(slot.size * .85);
	const [highValue, highUnit] = weatherTemperatureParts(first);
	const [lowValue, lowUnit] = weatherTemperatureParts(second);
	const highWidth = estimateBoldWidth(highValue) * slot.size + estimateBoldWidth(highUnit) * weatherUnitSize(slot.size);
	const lowWidth = estimateBoldWidth(lowValue) * nominalLow + estimateBoldWidth(lowUnit) * weatherUnitSize(nominalLow);
	const required = slot.lowY === undefined ? highWidth + 10 + lowWidth : Math.max(highWidth, lowWidth);
	const ratio = Math.min(1, (slot.width - 12) / required);
	const highSize = slot.size * ratio;
	const lowSize = nominalLow * ratio;
	const highText = weatherValueMarkup(highValue, highUnit, highSize);
	const lowText = weatherValueMarkup(lowValue, lowUnit, lowSize);
	const highStyle = `aria-label="High ${escapeWeatherText(first)}" font-size="${highSize}" font-weight="700"`;
	const lowStyle = `aria-label="Low ${escapeWeatherText(second)}" font-size="${lowSize}" font-weight="400" opacity=".85"`;
	const position = `x="${slot.x}" text-anchor="${slot.align ?? 'middle'}"`;
	if (slot.lowY !== undefined) {
		return `<text ${position} y="${slot.y}" ${highStyle}>${highText}</text><text ${position} y="${slot.lowY}" ${lowStyle}>${lowText}</text>`;
	}

	return `<text ${position} y="${slot.y}"><tspan ${highStyle}>${highText}</tspan><tspan dx="10" ${lowStyle}>${lowText}</tspan></text>`;
}
