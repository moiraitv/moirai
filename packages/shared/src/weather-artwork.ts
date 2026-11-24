import { weatherArtworkMeasurementRevision, weatherArtworkMeasurements } from './weather-artwork-measurements.js';

/** The subject anchor and full visible extent in normalized source coordinates. */
interface ArtworkGeometry {
	center: readonly [x: number, y: number];
	bounds: readonly [left: number, top: number, right: number, bottom: number];
}

/** A square artwork slot with lower limits for the main artwork and any faint effects. */
interface ArtworkSlot {
	left: number;
	top: number;
	size: number;
	bottom: number;
	effectBottom: number;
}

/** A fitted source square and its shared subject anchor, in the layout's coordinate space. */
interface FittedArtwork {
	left: number;
	top: number;
	size: number;
	anchorX: number;
	anchorY: number;
}

/** Allow lookup by the existing weather artwork filename convention. */
const measurements: Readonly<Partial<Record<string, readonly [number, number, number, number, number, number]>>> = weatherArtworkMeasurements;
/** Share a geometric fallback for a filename that lacks bundled measurements. */
const defaultGeometry: ArtworkGeometry = { center: [0.5, 0.5], bounds: [0, 0, 1, 1] };

/** Enumerate the cutouts whose complete loops must fit inside a common slot. */
export const weatherArtworkNames = Object.keys(weatherArtworkMeasurements);

/** Version persisted weather previews when placement rules or measured geometry change. */
export const weatherArtworkGeometryRevision = `weighted-center-1:${weatherArtworkMeasurementRevision}`;

/** Return the poster's anchor and the whole animation's safe bounds. */
export function weatherArtworkGeometry(name: string): ArtworkGeometry {
	const row = measurements[name];
	return row ? { center: [row[0], row[1]], bounds: [row[2], row[3], row[4], row[5]] } : defaultGeometry;
}

/** Reserve the widest reaches on each side so the shared anchor stays fixed as conditions change. */
const reference = Object.values(weatherArtworkMeasurements).reduce<[number, number, number, number]>(([left, up, right, down], [x, y, l, t, r, b]) => [
	Math.max(left, x - l), Math.max(up, y - t), Math.max(right, r - x), Math.max(down, b - y),
], [0, 0, 0, 0]);

/** Keep the existing slot center whenever it can accommodate the full set of illustrations. */
function fitAnchor(preferred: number, start: number, end: number, before: number, after: number, size: number): number {
	return Math.max(start + before * size, Math.min(preferred, end - after * size));
}

/** Set a common anchor, then fit the full visible cutout around its weighted center. */
export function fitWeatherArtwork(name: string, { left, top, size, bottom, effectBottom }: ArtworkSlot): FittedArtwork {
	const right = left + size;
	const [maxLeft, maxUp, maxRight, maxDown] = reference;
	const referenceSize = Math.min(size, size / (maxLeft + maxRight), (bottom - top) / (maxUp + maxDown));
	const anchorX = fitAnchor(left + size / 2, left, right, maxLeft, maxRight, referenceSize);
	const anchorY = fitAnchor(top + size / 2, top, bottom, maxUp, maxDown, referenceSize);
	const { center: [x, y], bounds: [l, t, r, b] } = weatherArtworkGeometry(name);
	const fittedSize = Math.min(
		size,
		(anchorX - left) / (x - l),
		(anchorY - top) / (y - t),
		(right - anchorX) / (r - x),
		(effectBottom - anchorY) / (b - y),
	);
	return { left: anchorX - x * fittedSize, top: anchorY - y * fittedSize, size: fittedSize, anchorX, anchorY };
}
