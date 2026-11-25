import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { weatherArtwork, weatherConditions, type WeatherCondition } from '@moirai/shared';
import { weatherArtworkFrames, weatherLoopFrames, weatherLoopFrameMs } from '../apps/server/src/graphics/weather-art.js';
import { createAirflow } from './weather-airflow.js';
import { ease, samplePhoto, turn, weatherLoopMotion } from './weather-loop-motion.js';

/** Keep authored cutouts, encoded loops, and their extracted stills together. */
const artworkFolder = new URL('../apps/server/assets/weather/', import.meta.url);
/** Keep each source frame close to the native size of the supplied photo cutouts. */
const size = 256;
/** Start fading the unlit storm cloud just below its main body. */
const stormCloudBase = 0.46;
/** Anchor each actively precipitating cloud above the weather drawn beneath it. */
const cloudEdge: Partial<Record<WeatherCondition, number>> = { rain: 0.47, snow: 0.49, mixed: 0.47, hail: 0.53, thunderstorms: stormCloudBase };

/** Generate repeatable particle positions without repeating a pattern across conditions. */
function weatherSeed(name: string): () => number {
	let state = createHash('sha256').update(name).digest().readUInt32LE() || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 2 ** 32;
	};
}

/** A droplet, flake, or star persists across the complete motion cycle. */
interface Particle {
	x: number;
	y: number;
	phase: number;
	speed: number;
	size: number;
	brightness: number;
}

/** Blend premultiplied samples so their transparent edges keep their color. */
function blendSample(photo: Float64Array, other: Float64Array, weight: number): void {
	for (let channel = 0; channel < 4; channel++) {
		photo[channel] = photo[channel]! * (1 - weight) + other[channel]! * weight;
	}
}

/** Rebuild the discharge area with unlit texture from higher in the same storm cloud. */
function stormCloud(source: Buffer, daylight: boolean): Buffer {
	const frame = Buffer.from(source);
	const texture = new Float64Array(4);
	const boltX = daylight ? 0.54 : 0.50;
	for (let y = 0; y < size; y++) {
		const vertical = y / size;
		const cloud = 1 - ease(stormCloudBase, stormCloudBase + 0.13, vertical);
		const belowTop = ease(0.29, 0.40, vertical);
		const textureY = (0.16 + (vertical - 0.29) * 0.58) * size;
		const shade = 1 - 0.27 * ease(0.29, 0.48, vertical);
		for (let x = 0; x < size; x++) {
			const index = (y * size + x) * 4;
			frame[index + 3] = Math.round(source[index + 3]! * cloud);
			const patch = belowTop * (1 - ease(0.23, 0.33, Math.abs(x / size - boltX)));
			if (!patch || !frame[index + 3]) {
				continue;
			}
			samplePhoto(source, size, x, textureY, texture);
			if (texture[3]! < 1) {
				continue;
			}
			for (let channel = 0; channel < 3; channel++) {
				frame[index + channel] = Math.round(source[index + channel]! * (1 - patch) + texture[channel]! / texture[3]! * shade * patch);
			}
		}
	}
	return frame;
}

/** Warp the cutout and blend from the unlit storm to the original full discharge. */
function weatherPhoto(source: Buffer, name: string, condition: WeatherCondition, phase: number, effectPhase: number, unlitStorm?: Buffer): Buffer {
	const frame = Buffer.alloc(source.length);
	const photo = new Float64Array(4);
	const other = new Float64Array(4);
	const motion = { x: 0, y: 0, opacity: 1 };
	const edge = cloudEdge[condition];
	const deform = weatherLoopMotion(name, condition, phase, edge);

	// Both sampling cadences can catch the flashes, even when tuning mid-item.
	const lightning = 1 - ease(0.015, 0.08, Math.abs(effectPhase - 5 / 12));
	const afterflash = 0.48 * (1 - ease(0.015, 0.08, Math.abs(effectPhase - 0.625)));
	const flash = unlitStorm ? Math.max(lightning, afterflash) : 0;
	const surface = unlitStorm && flash < 1 ? unlitStorm : source;
	const blendStorm = unlitStorm && flash > 0 && flash < 1;
	for (let y = 0; y < size; y++) {
		const vertical = y / size;
		const cloud = edge === undefined ? 1 : 1 - ease(edge, edge + 0.13, vertical);
		for (let x = 0; x < size; x++) {
			const horizontal = x / size;
			motion.x = 0;
			motion.y = 0;
			motion.opacity = 1;
			deform?.(horizontal, vertical, motion);
			const sampleX = x - motion.x * size;
			const sampleY = y - motion.y * size;
			samplePhoto(surface, size, sampleX, sampleY, photo);
			if (blendStorm) {
				samplePhoto(source, size, sampleX, sampleY, other);
				blendSample(photo, other, flash);
			}
			if (photo[3]! < 0.5) {
				continue;
			}
			const lit = flash * cloud * (1 - ease(0.02, 0.46, Math.hypot(horizontal - 0.50, vertical - 0.58)));
			const index = (y * size + x) * 4;
			frame[index] = Math.min(255, Math.round(photo[0]! / photo[3]! + 28 * lit));
			frame[index + 1] = Math.min(255, Math.round(photo[1]! / photo[3]! + 36 * lit));
			frame[index + 2] = Math.min(255, Math.round(photo[2]! / photo[3]! + 55 * lit));
			frame[index + 3] = Math.min(255, Math.round(photo[3]! * motion.opacity * (unlitStorm ? 1 : cloud)));
		}
	}
	return frame;
}

/** Alpha-blend a feathered light or particle into the photograph. */
function paint(frame: Buffer, x: number, y: number, radius: number, color: readonly number[], strength: number): void {
	for (let row = Math.max(0, Math.floor(y - radius)); row < Math.min(size, Math.ceil(y + radius)); row++) {
		for (let column = Math.max(0, Math.floor(x - radius)); column < Math.min(size, Math.ceil(x + radius)); column++) {
			const opacity = strength * Math.max(0, 1 - Math.hypot(x - column, y - row) / radius);
			if (opacity < 0.005) {
				continue;
			}
			const index = (row * size + column) * 4;
			const previous = frame[index + 3]! / 255 * (1 - opacity);
			const alpha = previous + opacity;
			for (let channel = 0; channel < 3; channel++) {
				frame[index + channel] = Math.round((frame[index + channel]! * previous + color[channel]! * opacity) / alpha);
			}
			frame[index + 3] = Math.round(alpha * 255);
		}
	}
}

/** Paint falling rain, snow and hail, or subtle starlight, with soft entry and exit. */
function weatherParticles(frame: Buffer, condition: WeatherCondition, daylight: boolean, phase: number, particles: Particle[]): void {
	const rainColor = daylight ? [198, 220, 234] : [155, 195, 231];
	const snowColor = daylight ? [245, 250, 255] : [210, 234, 252];
	const hailColor = daylight ? [160, 190, 214] : [128, 167, 208];
	for (const [index, particle] of particles.entries()) {
		if (condition === 'clear') {
			const twinkle = 0.15 + 0.20 * (1 + Math.sin((phase * 2 + particle.phase) * turn));
			paint(frame, particle.x, particle.y, particle.size, snowColor, twinkle);
			continue;
		}
		const snow = condition === 'snow' || (condition === 'mixed' && index % 2 === 1);
		const distance = (particle.phase + phase * particle.speed) % 1;
		const strength = particle.brightness * ease(0, 0.16, distance) * (1 - ease(0.76, 1, distance));
		const y = particle.y + size * distance * 0.34;
		if (condition === 'hail') {
			const x = particle.x - 14 * distance;
			const radius = particle.size;
			paint(frame, x, y, radius, hailColor, strength);
			paint(frame, x - 0.16 * radius, y - 0.21 * radius, 0.72 * radius, snowColor, strength);
			continue;
		}
		if (snow) {
			const x = particle.x + size * 0.035 * Math.sin((distance + particle.phase) * turn) - 7 * distance;
			paint(frame, x, y, particle.size, snowColor, strength);
			paint(frame, x, y, particle.size * 1.8, snowColor, 0.16 * strength);
			continue;
		}
		const x = particle.x - 31 * distance;
		const length = (5 + 7 * particle.size) * (0.7 + 0.3 * distance);
		for (let tail = 0; tail < length; tail++) {
			paint(frame, x + 0.31 * tail, y - tail, 1.20 * particle.size, rainColor, strength * (1 - tail / length) ** 1.5);
		}
	}
}

/** Extract the displayed still after WebP compression so its decoded pixels match pose zero. */
async function writePoster(name: string, webp: Buffer): Promise<void> {
	const png = await sharp(webp, { page: 0 }).ensureAlpha().png().toBuffer();
	await writeFile(new URL(name + '-poster.png', artworkFolder), png);
}

/** Bundle a transparent loop and its still from one original day or night cutout. */
async function generateLoop(condition: WeatherCondition, daylight: boolean): Promise<void> {
	const name = weatherArtwork(condition, daylight);
	const filename = new URL(name + '.png', artworkFolder);
	const source = await sharp(await readFile(filename)).resize(size, size).ensureAlpha().raw().toBuffer();
	const unlitStorm = condition === 'thunderstorms' ? stormCloud(source, daylight) : undefined;
	const airflow = createAirflow(condition, source, size, weatherSeed(condition));
	const random = weatherSeed(name);
	const hail = condition === 'hail';
	const count = condition === 'clear' ? (daylight ? 0 : 9) : hail ? 14 : condition in cloudEdge && condition !== 'thunderstorms' ? 52 : 0;
	const particles = Array.from({ length: count }, (_, index) => {
		const star = condition === 'clear';
		const snow = condition === 'snow' || (condition === 'mixed' && index % 2 === 1);
		return {
			x: size * ((star ? 0.22 : 0.28) + random() * (star ? 0.33 : 0.56)),
			y: size * ((star ? 0.25 : hail ? 0.56 : 0.47) + random() * (star ? 0.24 : hail ? 0.045 : 0.095)),
			phase: random(),
			speed: snow ? 1 + Math.floor(random() * 2) : 3 + Math.floor(random() * 3),
			size: star ? 0.9 + random() * 0.8 : snow ? 1.25 + random() * 2.15 : hail ? 5.5 + random() * 3.5 : 0.65 + random() * 0.65,
			brightness: 0.30 + random() * 0.60,
		};
	});
	const frameCount = weatherArtworkFrames(condition);
	const frames = Array.from({ length: frameCount }, (_, index) => {
		const effectPhase = (index % weatherLoopFrames) / weatherLoopFrames;
		const phase = index / frameCount;
		const frame = airflow?.(phase) ?? weatherPhoto(source, name, condition, phase, effectPhase, unlitStorm);
		weatherParticles(frame, condition, daylight, effectPhase, particles);
		return frame;
	});
	const webp = await sharp(Buffer.concat(frames), {
		raw: { width: size, height: size * frames.length, channels: 4, pageHeight: size },
	}).webp({ quality: 88, alphaQuality: 95, loop: 0, delay: frames.map(() => weatherLoopFrameMs) }).toBuffer();
	await writeFile(new URL(name + '.webp', artworkFolder), webp);
	await writePoster(name, webp);
	process.stdout.write(`Built ${name}.webp (${Math.round(webp.length / 1024)} KiB)\n`);
}

/** Extract stills from existing loops without re-encoding their motion. */
const postersOnly = process.argv.includes('--posters-only');
/** Optional family names let artwork edits rebuild only their day and night cutouts. */
const requested = process.argv.slice(2).filter(argument => argument !== '--posters-only');
/** Generate every family when the command has no arguments. */
const selected = weatherConditions.filter(condition => !requested.length || requested.includes(condition));
if (requested.some(condition => !selected.some(candidate => candidate === condition))) {
	throw new Error(`Use one or more bundled conditions: ${weatherConditions.join(', ')}`);
}
for (const condition of selected) {
	for (const daylight of [true, false]) {
		if (postersOnly) {
			const name = weatherArtwork(condition, daylight);
			await writePoster(name, await readFile(new URL(name + '.webp', artworkFolder)));
		}
		else {
			await generateLoop(condition, daylight);
		}
	}
}
