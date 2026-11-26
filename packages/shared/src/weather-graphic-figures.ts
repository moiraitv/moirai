import { formatWeatherReading, type WeatherLayout, type WeatherPresentation, type WeatherView } from './weather.js';
import { joinWeatherBlocks, weatherArtBlock, weatherLineHeight, weatherTextBlock, weatherTextWidth, type WeatherBlock, type WeatherReadingSpace } from './weather-graphic-blocks.js';
import { broadcastMetricIcons, weatherIcon } from './weather-graphic-icons.js';
import { weatherMetricGrid, weatherMetrics } from './weather-graphic-metrics.js';
import { currentTemperatureSvg, feelsLikeSvg, weatherTemperatureWidth, weatherText, wrapWeatherText } from './weather-graphic-text.js';

/** Compose the current-conditions hero using the arrangement and type scale of each style. */
const currentStyles = {
	adaptive: { artwork: 137, temperature: 68, description: 25, conditionWidth: 202, feels: 0, heroGap: 16, readingGap: 8, readingRatio: .54, rowGap: 5 },
	broadcast: { artwork: 184, temperature: 75, description: 20, conditionWidth: 170, feels: 19, heroGap: 18, readingGap: 0, readingRatio: .48, rowGap: 8 },
	'lower-third': { artwork: 104, temperature: 52, description: 29, conditionWidth: 170, feels: 17, heroGap: 12, readingGap: 14, readingRatio: .56, rowGap: 5 },
	'side-rail': { artwork: 162, temperature: 73, description: 26, conditionWidth: 188, feels: 0, heroGap: 10, readingGap: 12, readingRatio: .36, rowGap: 7 },
	'today-focus': { artwork: 154, temperature: 72, description: 26, conditionWidth: 188, feels: 0, heroGap: 10, readingGap: 20, readingRatio: .54, rowGap: 7 },
	'corner-card': { artwork: 144, temperature: 64, description: 24, conditionWidth: 178, feels: 17, heroGap: 10, readingGap: 12, readingRatio: .49, rowGap: 5 },
} satisfies Record<WeatherLayout, {
	artwork: number; temperature: number; description: number; conditionWidth: number; feels: number;
	heroGap: number; readingGap: number; readingRatio: number; rowGap: number;
}>;

/** Allow extra room for the reading icons without pulling the hero toward the divider. */
const broadcastDivider = { before: 18, after: 44 };

/** Lay out only the configured hero fields and size secondary readings within the remaining area. */
export function currentWeatherFigure(view: WeatherView, settings: WeatherPresentation, space?: WeatherReadingSpace) {
	const layout = settings.layout ?? 'adaptive';
	const style = currentStyles[layout];
	const broadcast = layout === 'broadcast';
	const unit = broadcast ? '°' : settings.units === 'imperial' ? '°F' : '°C';
	const art = weatherArtBlock(style.artwork, broadcast ? 163 : style.artwork, layout === 'adaptive' || broadcast);
	const centered = layout === 'side-rail' || layout === 'today-focus';
	const align = centered ? 'center' : 'start';
	const hasTemperature = settings.fields.includes('temperature');
	const hasDescription = settings.fields.includes('conditions');
	const hasFeels = style.feels > 0 && settings.fields.includes('feelsLike');
	const fields = weatherMetrics(view, settings, hasFeels ? 'feelsLike' : undefined);
	const hasDivider = broadcast && fields.length > 0;
	const bodyGap = hasDivider ? broadcastDivider.before + broadcastDivider.after : style.readingGap;

	// Allocate each selected primary reading a slot independent of its current text.
	const tempWidth = weatherTemperatureWidth(style.temperature, unit);
	const temperature = hasTemperature ? weatherTextBlock(tempWidth, style.temperature, 1, (tile, _, x, y) => {
		const value = formatWeatherReading('temperature', tile.readings, settings.units, view.zone ?? 'UTC');
		return currentTemperatureSvg(
			broadcast ? value.replace(/[FC]$/u, '') : value,
			x + (centered ? tempWidth / 2 : 1),
			y + style.temperature,
			style.temperature,
			tempWidth - 2,
			centered ? 'middle' : 'start',
		);
	}) : undefined;
	const centeredDescription = broadcast || centered;
	const description = hasDescription ? weatherTextBlock(style.conditionWidth, style.description, 2, (tile, _, x, y) => {
		const value = formatWeatherReading('conditions', tile.readings, settings.units, view.zone ?? 'UTC');
		const lines = wrapWeatherText(value, style.conditionWidth - 2, style.description, 2);
		// Keep the shallow strip's caption next to Feels Like while reserving two lines.
		const inset = layout === 'lower-third' && hasFeels && lines.length === 1 ? weatherLineHeight(style.description) : 0;
		return weatherText(
			lines,
			x + (centeredDescription ? style.conditionWidth / 2 : 1),
			y + inset + style.description,
			style.description,
			centeredDescription ? 'middle' : 'start',
			true,
		);
	}) : undefined;
	const feelsIndent = broadcast ? 21 : 0;
	const feelsWidth = weatherTextWidth('Feels Like ', style.feels) + weatherTemperatureWidth(style.feels, unit) + feelsIndent;
	const feelsLike = hasFeels ? weatherTextBlock(feelsWidth, style.feels, 1, (tile, _, x, y) => {
		const value = formatWeatherReading('feelsLike', tile.readings, settings.units, view.zone ?? 'UTC');
		const baseline = y + style.feels;
		const icon = broadcast ? weatherIcon(broadcastMetricIcons.feelsLike!, x, baseline, 16) : '';
		return icon + feelsLikeSvg(value, x + feelsIndent + 1, baseline, style.feels, feelsWidth - feelsIndent - 2);
	}) : undefined;

	// Keep each style's rows, columns, and reading alignment while removing unused slots.
	const readingStack = joinWeatherBlocks('column', 2, align, temperature, description, feelsLike);
	let hero = joinWeatherBlocks(centered ? 'column' : 'row', style.heroGap, 'center', art, readingStack);
	if (broadcast) {
		hero = joinWeatherBlocks(
			'row',
			style.heroGap,
			'center',
			joinWeatherBlocks('column', 3, 'center', art, description),
			joinWeatherBlocks('column', 2, 'start', temperature, feelsLike),
		);
	}
	else if (layout === 'lower-third') {
		hero = joinWeatherBlocks('row', style.heroGap, 'center', art, temperature, joinWeatherBlocks('column', 2, 'start', description, feelsLike));
	}

	const primarySize = hasTemperature || !hasDescription ? style.temperature : style.description;
	const beside = broadcast || layout === 'lower-third' || layout === 'today-focus';
	const columns = layout === 'side-rail' || (fields.length <= 2 && (broadcast || layout === 'lower-third' || layout === 'corner-card')) ? 1 : 2;
	const metricLayout = beside || (layout === 'corner-card' && columns > 1) ? 'stacked'
		: layout === 'corner-card' ? 'centered-stack' : layout === 'side-rail' ? 'centered-inline' : 'inline';
	const remaining = space && (layout === 'adaptive' ? {
		width: space.width - art.width - style.heroGap,
		height: space.height - readingStack.height - (readingStack.height ? bodyGap : 0),
	} : {
		width: space.width - (beside ? hero.width + bodyGap : 0),
		height: space.height - (beside ? 0 : hero.height + bodyGap),
	});
	const grid = weatherMetricGrid(fields, settings, view, {
		columns, maxColumns: columns, layout: metricLayout, broadcast, fontRatio: style.readingRatio, rowGap: style.rowGap,
	}, primarySize, remaining);
	const metrics: WeatherBlock = { ...grid, draw: (tile, _art, x, y) => grid.svg(tile, x, y) };

	let body = joinWeatherBlocks(beside ? 'row' : 'column', bodyGap, 'center', hero, metrics);
	if (layout === 'adaptive' && grid.width) {
		const stack = joinWeatherBlocks('column', bodyGap, 'start', readingStack, metrics);
		body = joinWeatherBlocks('row', style.heroGap, 'center', art, stack);
	}
	if (hasDivider) {
		const { draw, height } = body;
		body = { ...body, draw: (tile, drawArt, x, y) => {
			const divider = x + hero.width + broadcastDivider.before;
			const inset = Math.min(8, height / 8);
			return draw(tile, drawArt, x, y)
				+ `<path d="M${divider} ${y + inset}v${height - inset * 2}" stroke="#A6B9CA" stroke-opacity=".55"/>`;
		} };
	}

	return { ...body, metricSize: grid.fontSize };
}
