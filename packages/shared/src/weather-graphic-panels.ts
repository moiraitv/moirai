import { formatWeatherReading, type WeatherLayout, type WeatherPresentation, type WeatherView } from './weather.js';
import { joinWeatherBlocks, weatherArtBlock, weatherLineHeight, weatherTextBlock, weatherTextWidth, type WeatherArtworkDraw, type WeatherBlock, type WeatherReadingSpace } from './weather-graphic-blocks.js';
import { weatherMetricGrid, weatherMetrics } from './weather-graphic-metrics.js';
import { forecastTemperatureSvg, weatherDivider, weatherTemperatureWidth, weatherText, wrapWeatherText } from './weather-graphic-text.js';

/** Leave room for a shared separator between neighboring day faces. */
const dayGap = 12;

/** Typography and artwork slots for the built-in forecast faces. */
const forecastStyles = {
	adaptive: { artwork: 116, mainArtwork: 87, heading: 18, temperature: 22, description: 15, conditionWidth: 154 },
	broadcast: { artwork: 120, mainArtwork: 120, heading: 24, temperature: 46, description: 14, conditionWidth: 132 },
	'lower-third': { artwork: 65, mainArtwork: 65, heading: 18, temperature: 20, description: 15, conditionWidth: 146 },
	'side-rail': { artwork: 58, mainArtwork: 58, heading: 18, temperature: 23, description: 15, conditionWidth: 198 },
	'today-focus': { artwork: 76, mainArtwork: 76, heading: 18, temperature: 20, description: 15, conditionWidth: 146 },
	'corner-card': { artwork: 76, mainArtwork: 76, heading: 18, temperature: 20, description: 15, conditionWidth: 146 },
} satisfies Record<WeatherLayout, { artwork: number; mainArtwork: number; heading: number; temperature: number; description: number; conditionWidth: number }>;

/** Give the lead day the larger artwork and numerals of the Today Focus style. */
const leadStyle = { artwork: 113, mainArtwork: 113, heading: 29, temperature: 52, description: 15, conditionWidth: 186 };

/** Each style fixes its forecast arrangement except Adaptive, which compares possible row widths. */
export function forecastColumnChoices(settings: WeatherPresentation, tileCount: number): number[] {
	const count = Math.max(1, tileCount);
	switch (settings.layout ?? 'adaptive') {
		case 'adaptive': return Array.from({ length: count }, (_, index) => index + 1);
		case 'side-rail': return [1];
		case 'corner-card': return [Math.min(4, count)];
		case 'today-focus': return [1 + (count > 4 ? Math.ceil((count - 1) / 2) : count - 1)];
		default: return [count];
	}
}

/** Fit a day face with only its configured labels and a stable, shared reading grid. */
function forecastFace(view: WeatherView, settings: WeatherPresentation, space?: WeatherReadingSpace, lead = false) {
	const layout = settings.layout ?? 'adaptive';
	const style = lead ? leadStyle : forecastStyles[layout];
	const rail = layout === 'side-rail';
	const broadcast = layout === 'broadcast';
	const unit = settings.units === 'imperial' ? '°F' : '°C';
	const hasTemperature = settings.fields.includes('temperature');
	const hasDescription = settings.fields.includes('conditions');
	const fields = weatherMetrics(view, settings);
	const anchor = rail ? 'start' : 'middle';

	// Every day in a face group shares a heading, artwork, and optional reading geometry.
	const headingWidth = weatherTextWidth(layout === 'adaptive' ? 'Today' : 'TODAY', style.heading);
	const heading = weatherTextBlock(headingWidth, style.heading, 1, (tile, _, x, y) =>
		weatherText(
			layout === 'adaptive' ? tile.heading ?? '' : tile.heading?.toUpperCase() ?? '',
			x + (rail ? 1 : headingWidth / 2),
			y + style.heading,
			style.heading,
			anchor,
		));
	const art = weatherArtBlock(style.artwork, style.mainArtwork, layout === 'adaptive' || broadcast);
	const stacked = broadcast || lead;
	const lowSize = Math.round(style.temperature * .85);
	const highWidth = weatherTemperatureWidth(style.temperature, broadcast || !lead ? '°' : unit);
	const lowWidth = weatherTemperatureWidth(lowSize, broadcast ? '°' : unit);
	const temperatureWidth = (stacked ? Math.max(highWidth, lowWidth) : highWidth + 10 + lowWidth) + 12;
	const temperature: WeatherBlock | undefined = hasTemperature ? {
		width: temperatureWidth,
		height: weatherLineHeight(style.temperature) + (stacked ? weatherLineHeight(lowSize) : 0),
		draw: (tile, _, x, y) => forecastTemperatureSvg(tile, settings.units, {
			x: x + (rail ? 1 : temperatureWidth / 2), y: y + style.temperature, size: style.temperature, align: anchor,
			width: temperatureWidth, units: broadcast ? 'degree' : lead ? 'both' : 'last',
			...(stacked && { lowY: y + weatherLineHeight(style.temperature) + lowSize }),
		}),
	} : undefined;
	const description = hasDescription ? weatherTextBlock(style.conditionWidth, style.description, 2, (tile, _, x, y) => {
		const value = formatWeatherReading('conditions', tile.readings, settings.units, view.zone ?? 'UTC');
		return weatherText(
			wrapWeatherText(value, style.conditionWidth - 2, style.description, 2),
			x + (rail ? 1 : style.conditionWidth / 2),
			y + style.description,
			style.description,
			anchor,
			true,
		);
	}) : undefined;
	const summary = rail ? joinWeatherBlocks('row', 8, 'center', art, joinWeatherBlocks('column', 2, 'start', temperature, description))
		: broadcast ? joinWeatherBlocks('column', 4, 'center', description, art, temperature)
			: joinWeatherBlocks('column', 4, 'center', art, temperature, description);
	const hero = joinWeatherBlocks('column', 4, rail ? 'start' : 'center', heading, summary);
	const metricX = rail && (hasTemperature || hasDescription) ? art.width + 8 : 0;
	const primarySize = hasTemperature || !hasDescription ? style.temperature : style.description;
	const grid = weatherMetricGrid(fields, settings, view, {
		columns: broadcast || rail ? 2 : 1, layout: rail ? 'split' : broadcast ? 'centered-stack' : 'aligned',
		broadcast, spanPrecipitation: layout === 'today-focus', ...(rail && { columnGap: 18 }),
	}, primarySize, space && { width: space.width - metricX, height: space.height - hero.height - 5 });
	const metrics: WeatherBlock = { ...grid, width: grid.width ? grid.width + metricX : 0, draw: (tile, _, x, y) => grid.svg(tile, x + metricX, y) };

	return { ...joinWeatherBlocks('column', 5, rail ? 'start' : 'center', hero, metrics), metricSize: grid.fontSize };
}

/** Preserve the style's day arrangement and reserve only internal spacing between the faces. */
export function weatherForecastPanel(view: WeatherView, settings: WeatherPresentation, columns: number, space?: WeatherReadingSpace) {
	const focus = settings.layout === 'today-focus';
	const lead = focus ? forecastFace(view, settings, space && { ...space, width: (space.width - (columns - 1) * dayGap) / columns }, true) : undefined;
	const trailing = focus ? view.tiles.slice(1) : view.tiles;
	const perRow = Math.max(1, columns - (focus ? 1 : 0));
	const rows = Math.ceil(trailing.length / perRow);
	const offset = lead && rows ? lead.width + dayGap : 0;
	const face = rows ? forecastFace(view, settings, space && {
		width: (space.width - offset - (perRow - 1) * dayGap) / perRow,
		height: (space.height - (rows - 1) * dayGap) / rows,
	}) : undefined;
	const rightWidth = face ? perRow * face.width + (perRow - 1) * dayGap : 0;
	const width = Math.max(lead?.width ?? 0, offset + rightWidth);
	const height = Math.max(lead?.height ?? 0, face ? rows * face.height + (rows - 1) * dayGap : 0);
	const sizes = [lead?.metricSize, face?.metricSize].filter((value): value is number => value !== undefined);
	const metricSize = sizes.length ? Math.min(...sizes) : undefined;
	const vertical = settings.layout !== 'side-rail' && settings.layout !== 'corner-card' && !focus;
	const horizontal = (settings.layout === undefined || settings.layout === 'adaptive' || settings.layout === 'side-rail');

	return { width, height, metricSize, draw: (art: WeatherArtworkDraw, x: number, y: number) => {
		const firstDay = lead?.draw(view.tiles[0]!, art, x, y) ?? '';
		if (!face) {
			return firstDay;
		}
		return firstDay + trailing.map((tile, index) => {
			const column = index % perRow;
			const row = Math.floor(index / perRow);
			const left = x + offset + column * (face.width + dayGap);
			const top = y + row * (face.height + dayGap);
			const edgeX = left - dayGap / 2;
			const edgeY = top - dayGap / 2;
			const side = vertical && column ? `M${edgeX} ${top + 2}v${face.height - 4}` : '';
			const above = horizontal && row ? `M${left + 2} ${edgeY}h${face.width - 4}` : '';
			return weatherDivider(side + above) + face.draw(tile, art, left, top);
		}).join('');
	} };
}
