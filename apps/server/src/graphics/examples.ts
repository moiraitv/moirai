import { graphicsExampleIds, SEGMENT_TRANSITION_MS, type GraphicsAsset, type GraphicsLayer, type GraphicsPreset } from '@moirai/shared';
import { stringify } from 'yaml';

/** Packaged media available independently of managed uploads. */
export const exampleGraphicsAssets: GraphicsAsset[] = [
	{ id: '2cd52ff4-16dc-4349-9000-166b643d1011', name: 'Moirai sample logo', kind: 'image', format: 'png', protected: true },
	{ id: '2cd52ff4-16dc-4349-9000-166b643d1012', name: 'Animated sample logo', kind: 'image', format: 'gif', protected: true },
];

/** Construct an immutable example with a stable layer identity. */
function example(index: number, name: string, ...layers: GraphicsLayer[]): GraphicsPreset {
	return { id: graphicsExampleIds[index]!, name, protected: true, yaml: stringify({ version: 1, layers }, { aliasDuplicateObjects: false }) };
}

/** A starting placement shared by the bundled examples. */
const corner = {
	id: '2cd52ff4-16dc-4349-9000-166b643d1021',
	anchor: 'bottom_right', horizontalMargin: 4, verticalMargin: 5, opacity: 70, withinSource: true,
	timing: { mode: 'always' },
} as const;

/** Shared timed appearance for the two programme cards. */
const programmeTiming = { mode: 'once', phase: 3000, fade: 1500, hold: 8500 } as const;

/** Create a broadcast panel with stable layer identity and editable paint. */
function panel(id: string, width: number, height: number, fill: string, placement: Partial<Extract<GraphicsLayer, { kind: 'shape' }>> = {}): Extract<GraphicsLayer, { kind: 'shape' }> {
	return {
		...corner, id: `2cd52ff4-16dc-4349-9000-166b643d${id}`, kind: 'shape', opacity: 100,
		...placement,
		shape: { primitive: 'rectangle', width, height, fill, stroke: fill, strokeWidth: 0, radius: 0, ...placement.shape },
	};
}

/** Position text or a tab relative to its panel so it stays aligned when moved. */
function attached(layer: GraphicsLayer, anchor: GraphicsLayer['anchor'], offsetX: number, offsetY: number): NonNullable<GraphicsLayer['attachment']> {
	return { layerId: layer.id, anchor, offsetX, offsetY };
}

/** Styled text anchored to an editable background panel. */
function caption(id: string, text: string, size: number, placement: Partial<Extract<GraphicsLayer, { kind: 'text' }>>): Extract<GraphicsLayer, { kind: 'text' }> {
	return {
		...corner, id: `2cd52ff4-16dc-4349-9000-166b643d${id}`, kind: 'text',
		anchor: 'top_left', opacity: 100, text, style: { size, color: '#FFFFFF', bold: true }, ...placement,
	};
}

/** Shared navy and mint palette for the programme examples. */
const navy = '#0B1F35';
/** Accent used for labels and dividers. */
const mint = '#13E8CB';
/** Navy paint fading to transparent across the width of the card. */
const fade = { angle: 90, start: { color: navy, opacity: 96 }, end: { color: navy, opacity: 0 } };

/** Main programme banner and its mint accents. */
const lower = panel('1031', 1710, 180, navy, { name: 'Now Playing Background', anchor: 'bottom_left', horizontalMargin: 3, verticalMargin: 6, width: 89, timing: programmeTiming });
lower.shape.gradient = fade;
lower.shape.skewX = -16;
const accent = panel('1032', 26, 180, mint, { name: 'Mint Accent', anchor: 'center_left', width: 26 / 1920 * 100, attachment: attached(lower, 'center_left', 0, 0), timing: programmeTiming });
accent.shape.skewX = -16;
/** Join the tab to the accent’s upper-right corner through their matching corners. */
const nowTab = panel('1033', 440, 64, mint, { name: 'Now Playing Tab', anchor: 'bottom_left', width: 23, attachment: attached(accent, 'top_right', 0, 0), timing: programmeTiming });
nowTab.shape.skewX = -16;

/** Compact next-programme card. */
const nextCard = panel('1036', 480, 110, navy, { name: 'Up Next Background', anchor: 'top_right', horizontalMargin: 3, verticalMargin: 9, width: 25, timing: programmeTiming });
nextCard.shape.gradient = fade;
nextCard.shape.skewX = -16;

/** Stationary two-programme schedule strip. */
const strip = panel('1041', 1770, 112, navy, { name: 'Ticker Background', anchor: 'bottom_left', horizontalMargin: 4, verticalMargin: 5, width: 92, opacity: 92 });
strip.shape.primitive = 'roundedRectangle';
strip.shape.radius = 22;
strip.shape.skewX = -14;
strip.shape.gradient = { angle: 90, start: { color: navy, opacity: 100 }, end: { color: navy, opacity: 88 } };
const stripTab = panel('1042', 280, 112, mint, { name: 'Up Next Tab', anchor: 'center_left', width: 14.6, attachment: attached(strip, 'center_left', 0, 0) });
stripTab.shape.skewX = -14;

/** Share the resort coordinates and readings format between the weather presets. */
const resortWeather = {
	source: 'mock', layout: 'broadcast', location: { latitude: 39.1911, longitude: -106.8175 },
	units: 'imperial', unavailable: 'hide',
} as const;

/** Dark translucent backing for the weather presets. */
const weatherNavy = '#0B1B2A';

/** Convert weather preset measurements from the 1920 × 1080 sample frame to percentages. */
function weatherPlacement(horizontal: number, top: number, width: number) {
	return { anchor: 'top_left', horizontalMargin: horizontal / 1920 * 100, verticalMargin: top / 1080 * 100,
		width: width / 1920 * 100, withinSource: false } as const;
}

/** Compose a slanted location badge with independently editable paint, accent, and text. */
function weatherBadge(ids: [string, string, string], heading: string, geometry: {
	width: number; height: number; top: number; right: number; textWidth: number;
}, headingColor: string): GraphicsLayer[] {
	const { width, height, top, right, textWidth } = geometry;
	const background = panel(ids[0], width, height, weatherNavy, {
		...weatherPlacement(right, top, width), name: 'Location Badge', anchor: 'top_right', opacity: 91,
	});
	background.shape.skewX = -17;
	const stripe = panel(ids[1], 20, height, mint, {
		name: 'Location Badge Accent', anchor: 'center_left', width: 20 / 1920 * 100, attachment: attached(background, 'center_left', 0, 0),
	});
	stripe.shape.skewX = background.shape.skewX;
	return [background, stripe, caption(ids[2], `[label]${heading}[/label]\nMountain Resort`, 44, {
		name: 'Location Badge Text', anchor: 'center_left', attachment: attached(background, 'center_left', 12, 0),
		width: textWidth / 1920 * 100, styles: { label: { size: 37, color: headingColor, bold: true } },
	})];
}

/** Author the weather layer's inset inside a separately editable rounded backing. */
function weatherBox(id: string, x: number, y: number, width: number, height: number, inset: { x: number; y: number }) {
	const bezel = panel(id, width, height, weatherNavy, {
		...weatherPlacement(x, y, width), height: height / 1080 * 100, name: 'Weather Bezel', opacity: 82,
	});
	bezel.shape = { ...bezel.shape, primitive: 'roundedRectangle', radius: 26, stroke: '#798EA0', strokeWidth: 2 };
	const placement = {
		...weatherPlacement(x + inset.x, y + inset.y, width - 2 * inset.x), height: (height - 2 * inset.y) / 1080 * 100,
	};
	return { bezel, placement };
}

/** Recreate the former renderer inset at the current-conditions sample's original scale. */
const currentWeatherBox = weatherBox('1063', 192, 314, 1536, 504, { x: 30, y: 22 });
/** Align the forecast bezel and eyebrow to the same right edge in the reference frame. */
const forecastSideMargin = 322;
/** Keep the fitted forecast row with roughly equal spacing around its visible content. */
const forecastWeatherBox = weatherBox('1073', forecastSideMargin, 294, 1920 - 2 * forecastSideMargin, 492, { x: 51, y: 60 });

/** Keep the lower caption centered on its mint banner. */
const conditionsBanner = panel('1067', 622, 72, mint, { ...weatherPlacement(192, 870, 622), name: 'Conditions Banner' });
conditionsBanner.shape.skewX = -18;

/** Protected presets available on every installation. */
export const graphicsExamples = [
	example(0, 'Corner Watermark', { ...corner, kind: 'media', name: 'Watermark', width: 12, assetId: exampleGraphicsAssets[0]!.id }),
	example(
		1,
		'Now Playing & Up Next',
		lower,
		accent,
		nowTab,
		caption('1034', 'NOW PLAYING', 38, { name: 'Now Playing Label', anchor: 'center', attachment: attached(nowTab, 'center', 0, 0), style: { size: 38, color: navy, bold: true }, timing: programmeTiming }),
		caption('1035', '{{ now.title | default: "Now playing" | truncate: 38 }}', 64, {
			name: 'Programme Title', anchor: 'center_left', attachment: attached(lower, 'center_left', 5.8, -17), timing: programmeTiming,
		}),
		caption('1039', '{{ now.subtitle | upcase | truncate: 60 }}', 36, {
			name: 'Programme Subtitle', anchor: 'center_left', attachment: attached(lower, 'center_left', 5.8, 22),
			style: { size: 36, color: '#FFFFFF' }, timing: programmeTiming,
		}),
		nextCard,
		caption('1038', '[label]UP NEXT[/label]\n{{ next.title | default: "To be announced" | truncate: 22 }}', 34, {
			name: 'Up Next Text', anchor: 'center_left', attachment: attached(nextCard, 'center_left', 9, 0),
			styles: { label: { size: 26, color: mint, bold: true } }, timing: programmeTiming,
		}),
	),
	example(2, 'Channel ID', {
		...corner, anchor: 'top_right', kind: 'text', name: 'Channel Name', text: '{{ channel.name }}',
		style: { size: 48, color: '#FFFFFF', bold: true },
		timing: { mode: 'periodic', clock: 'wall', frequency: 60_000, phase: 0, fade: 1000, hold: 6000 },
	}),
	example(3, 'Animated Corner Bug', { ...corner, kind: 'media', name: 'Animated Logo', width: 12, assetId: exampleGraphicsAssets[1]!.id }),
	example(4, 'Live Clock', {
		...corner, id: '2cd52ff4-16dc-4349-9000-166b643d1051', anchor: 'top_right', kind: 'clock', name: 'Clock', width: 20, horizontalMargin: 3, verticalMargin: 4, opacity: 100, withinSource: false,
		badge: { color: '#FFFFFF', background: navy, backgroundOpacity: 90 },
	}),
	example(
		5,
		'Upcoming Ticker',
		strip,
		stripTab,
		caption('1043', 'UP NEXT', 39, { name: 'Up Next Label', anchor: 'center', attachment: attached(stripTab, 'center', 0, 0), style: { size: 39, color: navy, bold: true } }),
		caption('1044', '{% if upcoming[0] %}{{ upcoming[0].startTime }}   {{ upcoming[0].title | truncate: 20 }}{% if upcoming[1] %}   [divider]│[/divider]   {{ upcoming[1].startTime }}   {{ upcoming[1].title | truncate: 20 }}{% endif %}{% else %}Schedule to be announced{% endif %}', 36, {
			name: 'Programme Times and Titles', anchor: 'center_left', attachment: attached(stripTab, 'center_right', 13, 0), styles: { divider: { size: 36, color: mint } },
		}),
	),
	example(
		6,
		'Current Conditions',
		currentWeatherBox.bezel,
		...weatherBadge(['1064', '1065', '1066'], 'NOW', { width: 498, height: 132, top: 138, right: 192, textWidth: 350 }, mint),
		conditionsBanner,
		caption('1068', 'CURRENT CONDITIONS', 46, {
			name: 'Conditions Banner Text', anchor: 'center', width: 530 / 1920 * 100, attachment: attached(conditionsBanner, 'center', 0, 0),
			style: { size: 46, color: weatherNavy, bold: true },
		}),
		{
			...corner, ...currentWeatherBox.placement, id: '2cd52ff4-16dc-4349-9000-166b643d1061', kind: 'weather',
			name: 'Current Conditions', opacity: 100,
			weather: { ...resortWeather, presentation: { mode: 'current' },
				fields: ['conditions', 'temperature', 'feelsLike', 'wind', 'humidity', 'pressure', 'visibility'] },
		},
	),
	example(
		7,
		'Seven-Day Forecast',
		forecastWeatherBox.bezel,
		...weatherBadge(['1074', '1075', '1076'], '7 DAY FORECAST', { width: 570, height: 112, top: 146, right: forecastSideMargin, textWidth: 322 }, '#FFFFFF'),
		{
			...corner, ...forecastWeatherBox.placement, id: '2cd52ff4-16dc-4349-9000-166b643d1062', kind: 'weather',
			name: 'Seven-Day Forecast', opacity: 100,
			weather: { ...resortWeather, presentation: { mode: 'forecast', start: 0, end: 6 }, fields: ['temperature'] },
		},
	),
	example(8, 'Fade out to black', panel('1081', 1920, 1080, '#000000', {
		anchor: 'top_left', width: 100, height: 100, horizontalMargin: 0, verticalMargin: 0, withinSource: false,
		timing: { mode: 'once', anchor: 'item-end', phase: SEGMENT_TRANSITION_MS, fade: SEGMENT_TRANSITION_MS, hold: SEGMENT_TRANSITION_MS },
	})),
	example(9, 'Fade in from black', panel('1082', 1920, 1080, '#000000', {
		anchor: 'top_left', width: 100, height: 100, horizontalMargin: 0, verticalMargin: 0, withinSource: false,
		timing: { mode: 'once', phase: 0, fade: SEGMENT_TRANSITION_MS, hold: SEGMENT_TRANSITION_MS },
	})),
];
