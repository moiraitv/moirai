import type { WeatherCondition } from '@moirai/shared';
import { ease, samplePhoto, turn } from './weather-loop-motion.js';

/** A position in the artwork or a displacement across its flow. */
type Point = readonly [x: number, y: number];

/** An authored streamline with a transit rate in passes per loop. */
interface Streamline {
	knots: readonly Point[];
	passes: number;
}

/** Trace the three silver wisps, including the inward turn at each rolled tip. */
const wind: readonly Streamline[] = [
	{ passes: 1, knots: [[0.09, 0.51], [0.23, 0.453], [0.36, 0.455], [0.54, 0.487], [0.69, 0.504], [0.83, 0.472], [0.862, 0.41], [0.831, 0.355], [0.775, 0.35], [0.727, 0.382], [0.716, 0.424], [0.756, 0.43]] },
	{ passes: 1, knots: [[0.125, 0.577], [0.245, 0.544], [0.36, 0.566], [0.46, 0.583], [0.576, 0.556], [0.68, 0.536], [0.76, 0.521]] },
	{ passes: 1, knots: [[0.25, 0.637], [0.375, 0.614], [0.51, 0.628], [0.659, 0.665], [0.757, 0.646], [0.793, 0.604], [0.758, 0.576], [0.704, 0.594], [0.692, 0.614], [0.734, 0.623]] },
];

/** Carry dust from the thin trailing edge through the dense base and upward at the curled head. */
const dust: readonly Streamline[] = [
	{ passes: 1, knots: [[0.91, 0.545], [0.76, 0.558], [0.62, 0.578], [0.47, 0.579], [0.33, 0.584], [0.22, 0.579], [0.12, 0.554]] },
	{ passes: 1, knots: [[0.90, 0.531], [0.75, 0.541], [0.59, 0.551], [0.43, 0.552], [0.29, 0.539], [0.20, 0.515], [0.145, 0.529]] },
	{ passes: 2, knots: [[0.90, 0.518], [0.72, 0.519], [0.57, 0.534], [0.44, 0.507], [0.32, 0.49], [0.24, 0.453], [0.291, 0.42], [0.352, 0.416]] },
];

/** Bounds of the leaves in the 256-pixel wind illustration. */
const leafBounds = [[102, 103, 128, 122], [141, 134, 164, 148], [79, 150, 97, 162]] as const;

/** An equally spaced curve with enough samples to follow the ends of the curls. */
interface FlowPath {
	points: Point[];
	length: number;
}

/** Displacements of the photographed silhouette, accumulated only near active eddies. */
interface Contour {
	x: Float32Array;
	y: Float32Array;
}

/** A seeded packet of visible density that follows the same air stream through its lifetime. */
interface Tracer {
	phase: number;
	offset: number;
	turbulence: number;
	radius: number;
	strength: number;
	wake: number;
}

/** A leaf recovered from the source image so its texture can travel with the wind. */
interface Leaf {
	width: number;
	height: number;
	pixels: Buffer;
}

/** Sample a smooth curve between the reference points without changing their shape. */
function spline(knots: readonly Point[], segment: number, t: number, axis: 0 | 1): number {
	const a = knots[Math.max(0, segment - 1)]![axis];
	const b = knots[segment]![axis];
	const c = knots[segment + 1]![axis];
	const d = knots[Math.min(knots.length - 1, segment + 2)]![axis];
	return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * b - a - 3 * c + d)));
}

/** Resample by distance so particles retain their speed on tightly spaced curves. */
function flowPath(knots: readonly Point[], size: number): FlowPath {
	const points: Point[] = [[knots[0]![0] * size, knots[0]![1] * size]];
	const distance = [0];
	for (let segment = 0; segment < knots.length - 1; segment++) {
		for (let step = 1; step <= 12; step++) {
			const point = [spline(knots, segment, step / 12, 0) * size, spline(knots, segment, step / 12, 1) * size] as const;
			const last = points.at(-1)!;
			distance.push(distance.at(-1)! + Math.hypot(point[0] - last[0], point[1] - last[1]));
			points.push(point);
		}
	}

	const length = distance.at(-1)!;
	let right = 1;
	const uniform = Array.from({ length: Math.ceil(length) + 1 }, (_, index): Point => {
		const at = index * length / Math.ceil(length);
		while (at > distance[right]! && right < points.length - 1) {
			right++;
		}
		const weight = (at - distance[right - 1]!) / (distance[right]! - distance[right - 1]!);
		const [x, y] = points[right - 1]!;
		const [nextX, nextY] = points[right]!;
		return [x + (nextX - x) * weight, y + (nextY - y) * weight];
	});
	return { points: uniform, length };
}

/** Offset a particle across its current tangent with small downstream turbulent variation. */
function location(path: FlowPath, progress: number, offset: number): Point {
	const at = progress * (path.points.length - 1);
	const index = Math.min(path.points.length - 2, Math.floor(at));
	const [x, y] = path.points[index]!;
	const [nextX, nextY] = path.points[index + 1]!;
	const length = Math.hypot(nextX - x, nextY - y);
	return [x + (nextX - x) * (at - index) - (nextY - y) / length * offset,
		y + (nextY - y) * (at - index) + (nextX - x) / length * offset];
}

/** Add a feathered patch of local density inside the fixed photo silhouette. */
function deposit(field: Float32Array, size: number, x: number, y: number, radius: number, strength: number): void {
	for (let row = Math.max(0, Math.floor(y - radius)); row < Math.min(size, Math.ceil(y + radius)); row++) {
		for (let column = Math.max(0, Math.floor(x - radius)); column < Math.min(size, Math.ceil(x + radius)); column++) {
			const falloff = 1 - ((column - x) ** 2 + (row - y) ** 2) / radius ** 2;
			if (falloff > 0) {
				const pixel = row * size + column;
				field[pixel] = field[pixel]! + strength * falloff ** 2;
			}
		}
	}
}

/** Paint a tapered density trail by sampling behind a tracer along the same curved path. */
function advect(field: Float32Array, size: number, path: FlowPath, tracer: Tracer, progress: number): void {
	const wake = tracer.wake / path.length;
	for (let tap = 0; tap <= 10; tap++) {
		const position = progress - wake * tap / 10;
		if (position > 0) {
			const visibility = ease(0, 0.10, position) * (1 - ease(0.84, 1, progress));
			const offset = tracer.offset + tracer.turbulence * Math.sin(position * 21 + tracer.phase * turn);
			const [x, y] = location(path, position, offset);
			deposit(field, size, x, y, tracer.radius, tracer.strength * visibility * (1 - tap / 11) ** 1.5 * 0.21);
		}
	}
}

/** Expand and lift a small region of the contour as an eddy passes through it. */
function billow(contour: Contour, size: number, [x, y]: Point, radius: number, strength: number): void {
	const width = radius * 1.35;
	for (let row = Math.max(0, Math.floor(y - radius)); row < Math.min(size, Math.ceil(y + radius)); row++) {
		for (let column = Math.max(0, Math.floor(x - width)); column < Math.min(size, Math.ceil(x + width)); column++) {
			const dx = column - x;
			const dy = row - y;
			const falloff = 1 - (dx / width) ** 2 - (dy / radius) ** 2;
			if (falloff > 0) {
				const pixel = row * size + column;
				const weight = strength * falloff ** 2;
				contour.x[pixel] = contour.x[pixel]! + 0.09 * dx * weight;
				contour.y[pixel] = contour.y[pixel]! + (0.16 * dy - 0.85) * weight;
			}
		}
	}
}

/** Recover the leaves by color and fill their painted positions from the adjacent silver wisp. */
function separateLeaves(source: Buffer, size: number, surface: Buffer): Leaf[] {
	return leafBounds.map(bounds => {
		const left = Math.round(bounds[0] * size / 256);
		const top = Math.round(bounds[1] * size / 256);
		const right = Math.round(bounds[2] * size / 256);
		const bottom = Math.round(bounds[3] * size / 256);
		const width = right - left;
		const height = bottom - top;
		const pixels = Buffer.alloc(width * height * 4);
		for (let y = top; y < bottom; y++) {
			for (let x = left; x < right; x++) {
				const from = (y * size + x) * 4;
				const chroma = Math.min(source[from]!, source[from + 1]!) - source[from + 2]!;
				const leaf = ease(2, 20, chroma);
				const to = ((y - top) * width + x - left) * 4;
				source.copy(pixels, to, from, from + 3);
				pixels[to + 3] = Math.round(source[from + 3]! * leaf);
				const weight = (x - left) / width;
				for (let channel = 0; channel < 4; channel++) {
					const background = source[(y * size + left - 1) * 4 + channel]! * (1 - weight) + source[(y * size + right) * 4 + channel]! * weight;
					surface[from + channel] = Math.round(source[from + channel]! * (1 - leaf) + background * leaf);
				}
			}
		}
		return { width, height, pixels };
	});
}

/** Carry a leaf forward with its streamline and tumble it edge-on as it goes. */
function carryLeaf(frame: Buffer, size: number, path: FlowPath, leaf: Leaf, progress: number): void {
	const [x, y] = location(path, progress, 6 * Math.sin(-progress * 12));
	const visibility = ease(0.03, 0.18, progress) * (1 - ease(0.76, 0.98, progress));
	const angle = progress * 2.5 * turn;
	const width = 0.69;
	const height = width * (0.31 + 0.69 * Math.abs(Math.cos(angle)));
	const radius = Math.ceil(Math.max(leaf.width, leaf.height) * width / 2 + 1);
	const cos = Math.cos(angle * 0.56);
	const sin = Math.sin(angle * 0.56);
	for (let row = Math.max(0, Math.floor(y - radius)); row < Math.min(size, Math.ceil(y + radius)); row++) {
		for (let column = Math.max(0, Math.floor(x - radius)); column < Math.min(size, Math.ceil(x + radius)); column++) {
			const dx = column - x;
			const dy = row - y;
			const sx = Math.floor(leaf.width / 2 + (dx * cos + dy * sin) / width);
			const sy = Math.floor(leaf.height / 2 + (dy * cos - dx * sin) / height);
			if (sx < 0 || sx >= leaf.width || sy < 0 || sy >= leaf.height) {
				continue;
			}
			const source = (sy * leaf.width + sx) * 4;
			const opacity = visibility * leaf.pixels[source + 3]! / 255;
			if (!opacity) {
				continue;
			}
			const to = (row * size + column) * 4;
			const previous = frame[to + 3]! / 255 * (1 - opacity);
			const alpha = previous + opacity;
			for (let channel = 0; channel < 3; channel++) {
				frame[to + channel] = Math.round((frame[to + channel]! * previous + leaf.pixels[source + channel]! * opacity) / alpha);
			}
			frame[to + 3] = Math.round(alpha * 255);
		}
	}
}

/** Set up a looping flow of density and debris through the original wind or dust illustration. */
export function createAirflow(condition: WeatherCondition, source: Buffer, size: number, random: () => number): ((phase: number) => Buffer) | undefined {
	if (condition !== 'windy' && condition !== 'blowing-dust') {
		return undefined;
	}

	const dusty = condition === 'blowing-dust';
	const surface = Buffer.from(source);
	const leaves = dusty ? [] : separateLeaves(source, size, surface);
	const field = new Float32Array(size * size);
	const contour = { x: new Float32Array(field.length), y: new Float32Array(field.length) };
	const photo = new Float64Array(4);
	const streams = (dusty ? dust : wind).map(({ knots, passes }, index) => ({
		passes, path: flowPath(knots, size), eddyPhase: 0.14 + 0.31 * index, tracers: Array.from({ length: dusty ? 48 : 24 }, (_, index): Tracer => {
			const grain = dusty && index % 3 === 0;
			return {
				phase: random(), offset: (random() - 0.5) * (dusty ? 16 : 8), turbulence: (dusty ? 3.5 : 1.2) * random(),
				radius: grain ? 0.8 + 1.2 * random() : dusty ? 2.5 + 5 * random() : 1.3 + 1.8 * random(),
				strength: (random() < 0.44 ? -1 : 1) * (0.55 + 0.9 * random()), wake: grain ? 4 + 6 * random() : 15 + 17 * random(),
			};
		}),
	}));

	return phase => {
		field.fill(0);
		contour.x.fill(0);
		contour.y.fill(0);
		for (const { path, tracers, passes, eddyPhase } of streams) {
			for (const tracer of tracers) {
				const progress = (phase * passes + tracer.phase) % 1;
				advect(field, size, path, tracer, progress);
			}
			const progress = (phase * passes + eddyPhase) % 1;
			const strength = ease(0.04, 0.24, progress) * (1 - ease(0.76, 0.96, progress));
			billow(contour, size, location(path, progress, 0), dusty ? 28 : 19, strength);
		}

		const frame = Buffer.from(surface);
		for (let pixel = 0; pixel < field.length; pixel++) {
			const offset = pixel * 4;
			const dx = contour.x[pixel]!;
			const dy = contour.y[pixel]!;
			const displaced = dx !== 0 || dy !== 0;
			if (displaced) {
				samplePhoto(surface, size, pixel % size - dx, Math.floor(pixel / size) - dy, photo);
				frame[offset + 3] = Math.round(photo[3]!);
			}
			if (!frame[offset + 3]) {
				continue;
			}
			const gain = (dusty ? 0.88 : 0.74) + (dusty ? 0.45 : 0.56) * Math.tanh(field[pixel]!);
			for (let channel = 0; channel < 3; channel++) {
				const value = displaced ? photo[channel]! / photo[3]! : surface[offset + channel]!;
				frame[offset + channel] = Math.min(255, Math.round(value * gain));
			}
		}
		for (const [index, leaf] of leaves.entries()) {
			carryLeaf(frame, size, streams[index]!.path, leaf, (phase + 0.15 + index * 0.37) % 1);
		}
		return frame;
	};
}
