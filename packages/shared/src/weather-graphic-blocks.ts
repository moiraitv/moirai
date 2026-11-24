import { fitWeatherArtwork, weatherArtworkGeometry, weatherArtworkNames } from './weather-artwork.js';
import { estimateBoldWidth } from './weather-graphic-text.js';
import type { WeatherTile } from './weather.js';

/** Size available to the selected readings after laying out the primary blocks. */
export interface WeatherReadingSpace {
	width: number;
	height: number;
}

/** Place a condition illustration in its shared slot in layout coordinates. */
export type WeatherArtworkDraw = (tile: WeatherTile, x: number, y: number, size: number, mainHeight: number, fallback: boolean) => string;

/** A rectangular group whose bounds include the room reserved for its changing content. */
export interface WeatherBlock extends WeatherReadingSpace {
	draw: (tile: WeatherTile, art: WeatherArtworkDraw, x: number, y: number) => string;
}

/** Leave enough height for the ascenders and descenders of a single text line. */
export function weatherLineHeight(size: number): number {
	return Math.ceil(size * 1.23);
}

/** Allow matching room on either side of a conservatively measured line. */
export function weatherTextWidth(value: string, size: number): number {
	return Math.ceil(estimateBoldWidth(value) * size + 2);
}

/** Place text inside a measured slot with a baseline one font size below its top. */
export function weatherTextBlock(width: number, size: number, lines: number, draw: WeatherBlock['draw']): WeatherBlock {
	return { width, height: weatherLineHeight(size) * lines, draw };
}

/** Cache the measured union for the finite set of artwork slots used by the built-in layouts. */
const artworkExtents = new Map<string, { left: number; top: number; width: number; height: number }>();

/** Fit artwork to a shared anchor and exclude transparent source margins from its layout box. */
export function weatherArtBlock(size: number, mainHeight = size, fallback = false): WeatherBlock {
	const key = [size, mainHeight, fallback].join(':');
	let bounds = artworkExtents.get(key);
	if (!bounds) {
		const edge = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
		for (const name of weatherArtworkNames) {
			const effect = /^(?:rain|snow|mixed)-/u.test(name);
			const placed = fitWeatherArtwork(name, { left: 0, top: 0, size, bottom: mainHeight, effectBottom: effect ? Math.min(size, mainHeight + 8) : mainHeight });
			const [l, t, r, b] = weatherArtworkGeometry(name).bounds;
			edge.left = Math.min(edge.left, placed.left + l * placed.size);
			edge.top = Math.min(edge.top, placed.top + t * placed.size);
			edge.right = Math.max(edge.right, placed.left + r * placed.size);
			edge.bottom = Math.max(edge.bottom, placed.top + b * placed.size);
		}
		if (fallback) {
			const { anchorX, anchorY } = fitWeatherArtwork('', { left: 0, top: 0, size, bottom: mainHeight, effectBottom: mainHeight });
			edge.left = Math.min(edge.left, anchorX - 25);
			edge.top = Math.min(edge.top, anchorY - 15);
			edge.right = Math.max(edge.right, anchorX + 25);
			edge.bottom = Math.max(edge.bottom, anchorY + 15);
		}
		bounds = { left: edge.left, top: edge.top, width: edge.right - edge.left, height: edge.bottom - edge.top };
		artworkExtents.set(key, bounds);
	}

	const { left, top, width, height } = bounds;
	return { width, height, draw: (tile, art, x, y) => art(tile, x - left, y - top, size, mainHeight, fallback) };
}

/** Join occupied blocks while adding gaps only between elements that are shown. */
export function joinWeatherBlocks(
	direction: 'row' | 'column',
	gap: number,
	align: 'start' | 'center',
	...items: (WeatherBlock | undefined)[]
): WeatherBlock {
	const blocks = items.filter((block): block is WeatherBlock => Boolean(block?.width && block.height));
	const horizontal = direction === 'row';
	const main = horizontal ? 'width' : 'height';
	const cross = horizontal ? 'height' : 'width';
	const length = blocks.reduce((total, block) => total + block[main], Math.max(0, blocks.length - 1) * gap);
	const breadth = Math.max(0, ...blocks.map(block => block[cross]));

	return {
		width: horizontal ? length : breadth,
		height: horizontal ? breadth : length,
		draw: (tile, art, x, y) => {
			let along = 0;
			return blocks.map(block => {
				const across = align === 'center' ? (breadth - block[cross]) / 2 : 0;
				const result = block.draw(tile, art, x + (horizontal ? along : across), y + (horizontal ? across : along));
				along += block[main] + gap;
				return result;
			}).join('');
		},
	};
}
