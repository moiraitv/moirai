import type { WeatherField } from './weather.js';

/** A compact drop and snowflake distinguish independently reported amounts. */
export const precipitationIcons = {
	rain: 'M12 2C9 7 5 11 5 15a7 7 0 0 0 14 0c0-4-4-8-7-13Z',
	snow: 'M12 2v20M3.34 7l17.32 10M3.34 17 20.66 7M9 4l3 3 3-3M9 20l3-3 3 3M3 11l4-1-1-4M21 13l-4 1 1 4M3 13l4 1-1 4M21 11l-4-1 1-4',
};

/** Give each supported Broadcast secondary reading a matching line icon. */
export const broadcastMetricIcons: Partial<Record<WeatherField, string>> = {
	wind: 'M2 8h14a3 3 0 1 0-3-3M2 12h19a2 2 0 1 1-2 2M2 16h10a3 3 0 1 1-3-3',
	gust: 'M2 6h10a3 3 0 1 1 0 6H6M2 16h16a3 3 0 1 1-3 3M17 6l3 2-3 2',
	precipitation: precipitationIcons.rain,
	precipitationType: 'M3 4h10l8 8-9 9-9-9ZM8 9h.01',
	sunrise: 'M2 19h20M7 16a5 5 0 0 1 10 0M12 9V2m-3 3 3-3 3 3M4 11l2 2m14-2-2 2',
	sunset: 'M2 19h20M7 16a5 5 0 0 1 10 0M12 2v7M9 6l3 3 3-3M4 11l2 2m14-2-2 2',
	feelsLike: 'M9 4a3 3 0 0 1 6 0v10a5 5 0 1 1-6 0ZM12 10v8m0 .01h.01M18 6h3m-3 4h2',
	humidity: 'M11 2C8 7 4 11 4 15a7 7 0 0 0 12 5M10 19l8-8M10 11h.01M18 19h.01',
	pressure: 'M4 19a10 10 0 1 1 16 0M12 14l4-5M12 14h.01',
	visibility: 'M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
};

/** Keep small icons visible at the same baseline in browser and native SVG renderers. */
export function weatherIcon(path: string, x: number, baseline: number, size: number): string {
	return `<path aria-hidden="true" d="${path}" transform="translate(${x} ${baseline - size + 1}) scale(${size / 24})" fill="none" stroke="#CBDDE6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
}
