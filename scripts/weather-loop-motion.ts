import type { WeatherCondition } from '@moirai/shared';

/** The angle of one complete artwork loop. */
export const turn = 2 * Math.PI;

/** The measured eye around which both hurricane cutouts rotate. */
export const hurricaneEye = [0.495, 0.514] as const;

/** A visible cloud lobe's center and feathered influence radii, in source-frame coordinates. */
type Puff = readonly [x: number, y: number, width: number, height: number];

/** Place the deformation around the texture and contours of each original cutout. */
const cloudPuffs: Partial<Record<string, readonly Puff[]>> = {
	'partly-cloudy-day': [[0.24, 0.66, 0.16, 0.17], [0.39, 0.59, 0.17, 0.17], [0.45, 0.73, 0.20, 0.15], [0.72, 0.72, 0.18, 0.15]],
	'partly-cloudy-night': [[0.24, 0.71, 0.17, 0.16], [0.43, 0.60, 0.18, 0.18], [0.47, 0.76, 0.18, 0.13], [0.70, 0.72, 0.18, 0.14]],
	'overcast-day': [[0.24, 0.52, 0.19, 0.21], [0.48, 0.40, 0.21, 0.23], [0.70, 0.47, 0.19, 0.21], [0.54, 0.64, 0.21, 0.17]],
	'overcast-night': [[0.26, 0.54, 0.19, 0.22], [0.43, 0.40, 0.20, 0.21], [0.63, 0.40, 0.21, 0.22], [0.75, 0.59, 0.18, 0.19]],
	'rain-day': [[0.23, 0.41, 0.20, 0.18], [0.42, 0.32, 0.19, 0.20], [0.58, 0.27, 0.19, 0.20], [0.77, 0.39, 0.21, 0.18]],
	'rain-night': [[0.23, 0.41, 0.19, 0.18], [0.39, 0.33, 0.18, 0.20], [0.56, 0.28, 0.18, 0.19], [0.76, 0.38, 0.22, 0.19]],
	'snow-day': [[0.23, 0.40, 0.20, 0.18], [0.43, 0.31, 0.20, 0.21], [0.61, 0.29, 0.20, 0.20], [0.78, 0.39, 0.19, 0.18]],
	'snow-night': [[0.23, 0.41, 0.19, 0.19], [0.45, 0.30, 0.20, 0.20], [0.61, 0.29, 0.20, 0.20], [0.76, 0.40, 0.21, 0.19]],
	'mixed-day': [[0.22, 0.39, 0.19, 0.19], [0.42, 0.29, 0.20, 0.20], [0.59, 0.27, 0.20, 0.20], [0.78, 0.37, 0.20, 0.18]],
	'mixed-night': [[0.22, 0.42, 0.19, 0.19], [0.39, 0.31, 0.20, 0.20], [0.58, 0.28, 0.20, 0.20], [0.76, 0.38, 0.21, 0.19]],
	'thunderstorms-day': [[0.21, 0.35, 0.19, 0.18], [0.39, 0.27, 0.19, 0.19], [0.56, 0.24, 0.20, 0.19], [0.77, 0.34, 0.21, 0.18]],
	'thunderstorms-night': [[0.22, 0.36, 0.19, 0.18], [0.40, 0.28, 0.19, 0.19], [0.59, 0.25, 0.20, 0.19], [0.77, 0.35, 0.21, 0.18]],
	'hail-day': [[0.24, 0.45, 0.20, 0.20], [0.42, 0.36, 0.20, 0.20], [0.55, 0.28, 0.21, 0.22], [0.76, 0.44, 0.21, 0.19]],
	'hail-night': [[0.24, 0.45, 0.20, 0.20], [0.42, 0.36, 0.20, 0.20], [0.55, 0.28, 0.21, 0.22], [0.76, 0.44, 0.21, 0.19]],
};

/** Positions of curls along the smoke plume, from the base to the upper tip. */
const smokePuffs: readonly Puff[] = [[0.29, 0.70, 0.25, 0.23], [0.46, 0.53, 0.24, 0.24], [0.66, 0.28, 0.24, 0.25], [0.69, 0.53, 0.23, 0.21]];

/** Broad banks let fog drift without subdividing its texture into smaller puffs. */
const fogBanks: readonly Puff[] = [[0.36, 0.42, 0.40, 0.27], [0.65, 0.55, 0.37, 0.26], [0.42, 0.69, 0.42, 0.21]];

/** Directions of brighter spokes in the clear-day corona, measured clockwise from the right. */
const sunRays = [0, 38, 90, 150, 198, 228, 270, 315];

/** Reverse displacement and opacity gain for the pixel currently being sampled. */
interface PhotoMotion {
	x: number;
	y: number;
	opacity: number;
}

/** Evaluate an art-specific pose without allocating a result for each pixel. */
type MotionField = (x: number, y: number, motion: PhotoMotion) => void;

/** Smoothly enter and leave a visibility range without a hard edge. */
export function ease(start: number, end: number, value: number): number {
	const unit = Math.max(0, Math.min(1, (value - start) / (end - start)));
	return unit * unit * (3 - 2 * unit);
}

/** Sample photo texture and alpha together so deformation preserves feathered edges. */
export function samplePhoto(source: Buffer, size: number, x: number, y: number, photo: Float64Array): void {
	const column = Math.max(0, Math.min(size - 2, Math.floor(x)));
	const row = Math.max(0, Math.min(size - 2, Math.floor(y)));
	const dx = Math.max(0, Math.min(1, x - column));
	const dy = Math.max(0, Math.min(1, y - row));
	photo.fill(0);
	for (let j = 0; j < 2; j++) {
		for (let i = 0; i < 2; i++) {
			const index = ((row + j) * size + column + i) * 4;
			const weight = (i ? dx : 1 - dx) * (j ? dy : 1 - dy) * source[index + 3]!;
			photo[0] = photo[0]! + source[index]! * weight;
			photo[1] = photo[1]! + source[index + 1]! * weight;
			photo[2] = photo[2]! + source[index + 2]! * weight;
			photo[3] = photo[3]! + weight;
		}
	}
}

/** Keep deformation below the exposed sun or moon along the edge of the foreground cloud. */
function foregroundCloud(daylight: boolean, x: number, y: number): number {
	const left = daylight ? 0.38 : 0.50;
	const right = daylight ? 0.73 : 0.76;
	const overlap = ease(left - 0.05, left, x) * (1 - ease(right, right + 0.05, x));
	const top = daylight ? 0.53 + 0.40 * (x - left) : 0.58 + 0.26 * (x - left);
	return 1 - overlap * (1 - ease(top, top + 0.07, y));
}

/** Expand and lift nearby lobes independently, blending into the stationary base. */
function cloudMotion(name: string, puffs: readonly Puff[], angle: number, base: number, drift = 0): MotionField {
	const partlyCloudy = name.startsWith('partly-cloudy-');
	const daylight = name.endsWith('-day');
	const poses = puffs.map(([x, y, width, height], index) => {
		const offset = angle + index * turn * 0.38;
		const swell = 0.82 * Math.sin(offset) + 0.18 * Math.sin(2 * offset - 0.5);
		return { x, y, width, height, swell };
	});
	return (x, y, motion) => {
		let sum = 0;
		let dx = 0;
		let dy = 0;
		for (const pose of poses) {
			const horizontal = x - pose.x;
			const vertical = y - pose.y;
			const distance = (horizontal / pose.width) ** 2 + (vertical / pose.height) ** 2;
			if (distance >= 1) {
				continue;
			}
			const weight = 1 - ease(0.20, 1, distance);
			const amount = weight * pose.swell;
			sum += weight;
			dx += amount * (drift || horizontal * 0.26);
			dy += drift ? 0 : amount * (vertical * 0.23 - 0.018);
		}

		const anchor = 1 - ease(base - 0.10, base, y);
		const foreground = partlyCloudy ? foregroundCloud(daylight, x, y) : 1;
		const influence = anchor * foreground / Math.max(1, sum);
		motion.x = dx * influence;
		motion.y = dy * influence;
	};
}

/** Stretch and brighten the existing rays independently without affecting the sun disc. */
function sunMotion(angle: number): MotionField {
	const rays = sunRays.map((degrees, index) => {
		const direction = degrees / 360 * turn;
		const phase = angle + index * turn * 0.38;
		return { x: Math.cos(direction), y: Math.sin(direction), length: Math.sin(phase), brightness: Math.sin(phase - 0.6) };
	});
	return (x, y, motion) => {
		const dx = x - 0.527;
		const dy = y - 0.589;
		const radius = Math.hypot(dx, dy);
		if (radius <= 0.215 || radius >= 0.41) {
			return;
		}
		const unitX = dx / radius;
		const unitY = dy / radius;
		let stretch = 0;
		let brightness = 0;
		for (const ray of rays) {
			const weight = ease(0.91, 0.99, ray.x * unitX + ray.y * unitY);
			stretch += weight * ray.length;
			brightness += weight * ray.brightness;
		}

		const corona = ease(0.215, 0.29, radius) * (1 - ease(0.36, 0.41, radius));
		motion.x = unitX * stretch * corona * 0.029;
		motion.y = unitY * stretch * corona * 0.029;
		motion.opacity = 1 + brightness * corona * 0.38;
	};
}

/** Advect the photographed bands around the eye with a small, radius-dependent shear. */
function hurricaneMotion(revolution: number): MotionField {
	return (x, y, motion) => {
		const dx = x - hurricaneEye[0];
		const dy = y - hurricaneEye[1];
		const radius = Math.hypot(dx, dy);
		const heading = Math.atan2(dy, dx);
		const band = ease(0.045, 0.18, radius);
		const shearPhase = radius * 16;
		// Reverse-sampling uses a positive angle to carry visible features counterclockwise.
		const advance = revolution + 0.20 * band * (Math.sin(revolution - shearPhase) + Math.sin(shearPhase));
		const sourceAngle = heading + advance;
		const curl = heading - radius * 14;
		const sourceRadius = radius + 0.008 * band * (Math.sin(curl + advance) - Math.sin(curl));
		motion.x = dx - sourceRadius * Math.cos(sourceAngle);
		motion.y = dy - sourceRadius * Math.sin(sourceAngle);
	};
}

/** Shimmer the air around the hot thermometer or catch light on the outer frost. */
function temperatureMotion(heat: boolean, angle: number): MotionField {
	return (x, y, motion) => {
		const outsideGlass = ease(0.055, 0.13, Math.abs(x - 0.5));
		const shimmer = Math.sin(angle + y * 11);
		if (heat) {
			motion.x = 0.017 * outsideGlass * (1 - ease(0.58, 0.72, y)) * shimmer;
		}
		else {
			motion.opacity = 1 - 0.19 * outsideGlass * ease(0.38, 0.73, y) * (0.5 + 0.5 * shimmer);
		}
	};
}

/** Prepare the deformation for one pose of an original weather cutout. */
export function weatherLoopMotion(name: string, condition: WeatherCondition, phase: number, precipitationEdge: number | undefined): MotionField | undefined {
	const angle = phase * turn;
	if (name === 'clear-day') {
		return sunMotion(angle);
	}
	if (condition === 'smoky') {
		return cloudMotion(name, smokePuffs, angle, 0.89);
	}
	if (condition === 'fog') {
		return cloudMotion(name, fogBanks, angle, 1, 0.052);
	}
	if (condition === 'hurricane') {
		return hurricaneMotion(angle);
	}
	if (condition === 'extreme-heat' || condition === 'extreme-cold') {
		return temperatureMotion(condition === 'extreme-heat', angle);
	}
	const puffs = cloudPuffs[name];
	if (puffs) {
		const partlyCloudy = name.startsWith('partly-cloudy-');
		const base = precipitationEdge === undefined ? (partlyCloudy ? 0.86 : 0.77) : precipitationEdge + 0.025;
		return cloudMotion(name, puffs, angle, base);
	}
	return undefined;
}
