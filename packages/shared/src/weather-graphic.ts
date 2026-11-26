import { SAMPLE_WEATHER_NAME, type WeatherPresentation, type WeatherView } from './weather.js';
import { fitWeatherArtwork, weatherArtworkGeometryRevision } from './weather-artwork.js';
import { weatherLineHeight, weatherTextWidth, type WeatherArtworkDraw, type WeatherReadingSpace } from './weather-graphic-blocks.js';
import { currentWeatherFigure } from './weather-graphic-figures.js';
import { forecastColumnChoices, weatherForecastPanel } from './weather-graphic-panels.js';
import { escapeWeatherText, weatherText, wrapWeatherText } from './weather-graphic-text.js';

export { weatherFieldLabels } from './weather-graphic-text.js';
export { weatherArtworkGeometry, weatherArtworkGeometryRevision } from './weather-artwork.js';

/** Invalidate saved weather previews when the shared rendering or artwork geometry changes. */
export const weatherGraphicRevision = `weather-layouts-13:${weatherArtworkGeometryRevision}`;

/** A file stem for one condition's daylight or night illustration. */
export function weatherArtwork(condition: string, daylight: boolean): string {
	return condition + (daylight ? '-day' : '-night');
}

/** Fitted weather readings and their uniform scale inside the authored box. */
export interface WeatherGraphicLayout {
	columns: number;
	width: number;
	height: number;
	scale: number;
	metricSize?: number | undefined;
}

/** Keep provider credit small while leaving room for the mark and wrapped address. */
const credit = { markWidth: 72, markHeight: 15, fontSize: 10.5, characterWidth: 6.6, rowHeight: 13, gap: 6 };

/** Separate the footer from the weather, and the notice from any credit that follows it. */
const footerGap = 6;

/** Keep a proportional clear edge inside every current-conditions box. */
export const WEATHER_CURRENT_INSET_RATIO = .035;

/** Fit visible credit and status text to the body's width and omit empty footer rows. */
function weatherFooter(view: WeatherView, settings: WeatherPresentation, bodyWidth: number) {
	const logo = settings.showAttributionLogo === false ? undefined : view.logo;
	const url = settings.showAttributionLink === false ? undefined : view.attribution;
	const { markWidth, markHeight, characterWidth, rowHeight, fontSize, gap } = credit;
	const available = Math.max(1, bodyWidth, logo ? markWidth : 0);
	const address = url ? view.attributionLabel ?? url.replace(/^https:\/\//iu, '') : '';
	const stacked = Boolean(logo && address && address.length * characterWidth + markWidth + gap > available);
	const textX = logo && !stacked ? markWidth + gap : 0;
	const characters = Math.max(1, Math.floor((available - textX) / characterWidth));
	const lines = address.match(new RegExp('.{1,' + characters + '}', 'gu')) ?? [];
	const markOffset = stacked ? markHeight + 2 : 0;
	const creditHeight = Math.max(logo ? markHeight : 0, markOffset + lines.length * rowHeight);
	const notice = view.sample ? SAMPLE_WEATHER_NAME : view.asOf;
	const noticeSize = view.mode === 'current' ? 11 : 14;
	const noticeLines = notice ? wrapWeatherText(notice, available, noticeSize, 2) : [];
	const noticeHeight = noticeLines.length * weatherLineHeight(noticeSize);
	const between = noticeHeight && creditHeight ? footerGap : 0;
	const width = Math.max(
		logo ? markWidth : 0, 
		...lines.map(line => textX + line.length * characterWidth),
		...noticeLines.map(line => weatherTextWidth(line, noticeSize)),
	);
	const height = noticeHeight + between + creditHeight;

	return { width, height, draw: (x: number, y: number) => {
		if (!height) {
			return '';
		}
		const status = noticeLines.length ? weatherText(noticeLines, x, y + noticeSize, noticeSize, 'start', true) : '';
		const top = y + noticeHeight + between;
		const mark = logo ? `<image x="${x}" y="${top}" width="${markWidth}" height="${markHeight}" href="${escapeWeatherText(logo)}"/>` : '';
		const text = lines.map((line, index) =>
			`<text x="${x + textX}" y="${top + markOffset + fontSize + index * rowHeight}" font-family="monospace" font-size="${fontSize}" fill="#C5D9E4">${escapeWeatherText(line)}</text>`).join('');
		const link = url?.startsWith('https://') ? `<a href="${escapeWeatherText(url)}">${text}</a>` : text;
		return status + mark + link;
	} };
}

/** Measure the body and footer, then fit their combined occupied area proportionally. */
function measureWeatherGraphic(view: WeatherView, settings: WeatherPresentation, width: number, height: number) {
	const message = 'Weather Unavailable';
	const messageSize = 25;
	const current = view.mode === 'current';
	const inset = current ? Math.max(0, Math.min(width, height)) * WEATHER_CURRENT_INSET_RATIO : 0;
	const innerWidth = width - 2 * inset;
	const innerHeight = height - 2 * inset;
	const candidates = current || view.unavailable ? [1] : forecastColumnChoices(settings, view.tiles.length);

	/** Keep the candidate score and the painter based on the same content dimensions. */
	function measure(columns: number, space?: WeatherReadingSpace) {
		const figure = !view.unavailable && current ? currentWeatherFigure(view, settings, space) : undefined;
		const forecast = !view.unavailable && !current ? weatherForecastPanel(view, settings, columns, space) : undefined;
		const body = figure ?? forecast ?? { width: weatherTextWidth(message, messageSize), height: weatherLineHeight(messageSize), metricSize: undefined };
		const footer = weatherFooter(view.unavailable ? { mode: view.mode, tiles: [] } : view, settings, body.width);
		const footerTop = body.height + (footer.height ? footerGap : 0);
		const contentWidth = Math.max(1, body.width, footer.width);
		const contentHeight = Math.max(1, footerTop + footer.height);
		const scale = Math.max(0, Math.min(innerWidth / contentWidth, innerHeight / contentHeight));
		const layout: WeatherGraphicLayout = { columns, width: contentWidth, height: contentHeight, scale,
			metricSize: body.metricSize === undefined ? undefined : body.metricSize * scale };

		return { layout, footerSpace: contentHeight - body.height, draw: (art: WeatherArtworkDraw) => {
			const bodyLeft = (contentWidth - body.width) / 2;
			const readings = figure ? figure.draw(view.tiles[0] ?? { readings: null }, art, bodyLeft, 0)
				: forecast ? forecast.draw(art, bodyLeft, 0) : weatherText(message, contentWidth / 2, messageSize, messageSize, 'middle');
			const footerLeft = current && scale ? (contentWidth - innerWidth / scale) / 2 : 0;
			const footerOffset = current && scale ? (innerHeight / scale - contentHeight) / 2 : 0;
			return readings + footer.draw(footerLeft, footerTop + footerOffset);
		} };
	}

	const preferred = candidates.map(columns => measure(columns)).reduce((best, next) => next.layout.scale > best.layout.scale ? next : best);
	const { scale, columns, metricSize } = preferred.layout;
	if (scale === 0 || metricSize === undefined) {
		return preferred;
	}

	// Reflow secondary readings at the initial primary scale, then fit the resulting composition.
	return measure(columns, { width: innerWidth / scale, height: innerHeight / scale - preferred.footerSpace });
}

/** Report the fitted primary scale and the secondary text size in output pixels. */
export function weatherGraphicLayout(view: WeatherView, settings: WeatherPresentation, width: number, height: number): WeatherGraphicLayout {
	return measureWeatherGraphic(view, settings, width, height).layout;
}

/** Position an artwork cutout relative to the complete raster box. */
export interface WeatherArtworkPlacement {
	name: string;
	left: number;
	top: number;
	size: number;
}

/** Draw the same fitted, transparent weather layer in the editor and on the worker's canvas. */
export function weatherGraphicSvg(
	settings: WeatherPresentation,
	view: WeatherView,
	width: number,
	height: number,
	artwork: (name: string) => string | undefined,
	opacity = 1,
	placeArtwork?: (placement: WeatherArtworkPlacement) => boolean,
): string {
	const { draw, layout } = measureWeatherGraphic(view, settings, width, height);
	const { scale } = layout;
	const x = (width - layout.width * scale) / 2;
	const y = (height - layout.height * scale) / 2;

	const drawArtwork: WeatherArtworkDraw = (tile, left, top, size, mainHeight, fallback) => {
		const condition = tile.readings?.condition;
		const name = condition ? weatherArtwork(condition, tile.readings!.daylight) : '';
		const faint = condition === 'rain' || condition === 'snow' || condition === 'mixed';
		const fit = fitWeatherArtwork(name, { left, top, size, bottom: top + mainHeight, effectBottom: top + (faint ? Math.min(size, mainHeight + 8) : mainHeight) });

		if (name) {
			if (placeArtwork?.({ name, left: x + fit.left * scale, top: y + fit.top * scale, size: fit.size * scale })) {
				return '';
			}
			const image = artwork(name);
			if (image) {
				return `<image x="${fit.left}" y="${fit.top}" width="${fit.size}" height="${fit.size}" href="${escapeWeatherText(image)}"/>`;
			}
		}
		return fallback ? `<path transform="translate(${fit.anchorX - 25},${fit.anchorY - 15})" d="M10 30a10 10 0 0 1 0-20 14 14 0 0 1 25-3 12 12 0 0 1 1 23H10" fill="#91ACBD"/>` : '';
	};

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><g opacity="${opacity}" transform="translate(${x} ${y}) scale(${scale})" fill="#F3F9FC" font-family="Inter, Sans, sans-serif">${draw(drawArtwork)}</g></svg>`;
}
