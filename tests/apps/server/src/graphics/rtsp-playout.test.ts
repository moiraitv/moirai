import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { ETV_PLAYOUT_VERSION, toEtvChannelConfig, validateEtvDocument, type EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import { channelCreateSchema } from '@moirai/shared';
import { runGraphicsProcess } from '@server/graphics/assets.js';
import { graphicsPreviewExecutable } from '@server/graphics/preview.js';
import { resumeRtspGraphics } from '@server/graphics/rtsp-playout.js';
import { graphicsTiming } from '@server/graphics/render.js';
import { expect, it } from 'vitest';

const engine = process.env.MOIRAI_TEST_GRAPHICS_ENGINE;
const ffmpeg = process.env.MOIRAI_TEST_FFMPEG ?? 'ffmpeg';

function mediaLayer(file: string, timing: NonNullable<EtvMediaGraphicsLayer['timing']>): EtvMediaGraphicsLayer {
	return { kind: 'media', source: { source_type: 'local', path: file }, location: 'top_left',
		horizontal_margin_percent: 0, vertical_margin_percent: 0, opacity_percent: 100, within_source_content: false, timing };
}

it('keeps a once-per-item overlay during its original appearance and omits it after that', () => {
	const start = Date.parse('2026-01-15T12:00:00Z');
	const phase = 3000;
	const fade = 500;
	const hold = 3000;
	const timing = graphicsTiming({ mode: 'once', phase, fade, hold }, 30_000)!;
	const layer = mediaLayer('fixture.png', timing);
	const published = { start, layers: [layer] };
	expect(resumeRtspGraphics(published, start + phase - 500)).toMatchObject([
		{ timing: { clock: 'content', phase_offset_ms: 500 } },
	]);
	expect(resumeRtspGraphics(published, start + phase + fade)).toMatchObject([
		{ timing: { clock: 'wall', phase_offset_ms: (start + phase) % timing.frequency_ms } },
	]);
	expect(resumeRtspGraphics(published, start + phase + hold + 2 * fade)).toEqual([]);
	expect(layer.timing).toEqual(timing);
});

it.skipIf(!engine || !existsSync(engine)).each(['in', 'out'] as const)('renders a partially elapsed RTSP fade-%s through Next', async direction => {
	const folder = await mkdtemp(path.join(os.tmpdir(), 'moirai-rtsp-fade-'));
	try {
		const playout = path.join(folder, 'playout');
		const output = path.join(folder, 'output');
		const configFile = path.join(folder, 'channel.json');
		const overlay = path.join(folder, "overlay's [alpha], test.png");
		const background = path.join(folder, 'background.png');
		await Promise.all([
			mkdir(playout),
			sharp({ create: { width: 320, height: 180, channels: 3, background: '#000000' } }).png().toFile(background),
			sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0.5 } } }).png().toFile(overlay),
		]);

		const original = Date.parse('2026-01-15T12:00:00Z');
		const phase = 3000;
		const fade = 1000;
		const hold = 1500;
		const join = original + phase + fade / 2 + (direction === 'out' ? hold + fade : 0);
		const start = new Date(join).toISOString();
		const finish = new Date(join + 4000).toISOString();
		const layers = [mediaLayer(overlay, graphicsTiming({ mode: 'once', phase, fade, hold }, 30_000)!)];
		const sizes = new Map([[overlay, { width: 32, height: 32 }]]);
		const graphics = resumeRtspGraphics({ start: original, layers, sizes }, join);
		const normalization = channelCreateSchema.parse({ number: '26', name: 'RTSP graphics test' });
		const config = toEtvChannelConfig({ ...normalization, id: '2cd52ff4-16dc-4349-9000-166b643d1001', createdAt: start, updatedAt: start,
			video: { ...normalization.video, width: 320, height: 180, accel: null }, audio: { ...normalization.audio, normalizeLoudness: false },
			ffmpegPath: await graphicsPreviewExecutable(ffmpeg, 'ffmpeg'),
		}, playout);
		(config.playout as { virtual_start: string }).virtual_start = start;
		const document = { version: ETV_PLAYOUT_VERSION, items: [{ id: 'resumed', start, finish,
			source: { source_type: 'local', path: background }, tracks: { audio: { source: { source_type: 'lavfi', params: 'anullsrc' } } }, graphics,
		}] };
		validateEtvDocument('playout', document);
		await Promise.all([
			writeFile(configFile, JSON.stringify(config)),
			writeFile(path.join(playout, `${join}_${join + 4000}.json`), JSON.stringify(document)),
		]);
		await runGraphicsProcess(engine!, ['run', configFile, '--output-folder', output, '--number', '26', '--troubleshoot'], {
			timeout: 12_000, maxBuffer: 512 * 1024,
		});

		const first = (await readdir(output)).filter(file => /^live\d+\.ts$/.test(file)).sort()[0]!;
		const { stdout } = await runGraphicsProcess(ffmpeg, ['-v', 'error', '-i', path.join(output, first),
			'-vf', 'fps=20,crop=2:2:8:8,format=gray', '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 5000 });
		const intensity = (seconds: number) => stdout[Math.round(seconds * 20) * 4]!;
		expect(intensity(0)).toBeGreaterThan(52);
		expect(intensity(0)).toBeLessThan(76);
		if (direction === 'in') {
			expect(intensity(0.25)).toBeGreaterThan(85);
			expect(intensity(0.75)).toBeGreaterThan(110);
		}
		else {
			expect(intensity(0.25)).toBeGreaterThan(18);
			expect(intensity(0.25)).toBeLessThan(46);
			expect(intensity(0.75)).toBeLessThan(8);
		}
		expect(intensity(3.75)).toBeLessThan(8);
	}
	finally {
		await rm(folder, { recursive: true, force: true });
	}
}, 25_000);

it.each(['mkv', 'apng'] as const)('keeps %s animation and later periodic fades until the original cutoff', async format => {
	const folder = await mkdtemp(path.join(os.tmpdir(), 'moirai-rtsp-periodic-'));
	try {
		const overlay = path.join(folder, `animation.${format}`);
		await runGraphicsProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
			"color=c=red@0.5:s=4x4:r=10,format=rgba,drawbox=color=blue@0.5:t=fill:replace=1:enable='gte(t,0.2)'",
			'-frames:v', '4', ...(format === 'mkv' ? ['-c:v', 'ffv1', '-pix_fmt', 'bgra'] : ['-plays', '0', '-f', 'apng']), overlay]);
		const start = Date.parse('2026-01-15T12:00:00Z');
		const phase = 1000;
		const fade = 300;
		const frequency = 1500;
		const [layer] = resumeRtspGraphics({ start, layers: [mediaLayer(overlay, graphicsTiming({
			mode: 'periodic', clock: 'wall', phase: (start + phase) % frequency, fade, hold: 500, frequency, cutoff: phase + frequency + 100,
		}, 30_000)!)] }, start + phase + fade / 2);
		if (layer?.source.source_type !== 'lavfi') {
			throw new Error('Expected a phased alpha source');
		}
		const { stdout } = await runGraphicsProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', layer.source.params, '-t', '3.1',
			'-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { encoding: 'buffer', timeout: 5000 });
		const pixel = (seconds: number) => {
			const offset = Math.round(seconds * 60) * 4 * 4 * 4;
			return [...stdout.subarray(offset, offset + 4)];
		};
		expect(pixel(0)).toEqual([255, 0, 0, 64]);
		expect(pixel(0.25)).toEqual([0, 0, 255, 127]);
		expect(pixel(0.45)).toEqual([255, 0, 0, 127]);
		expect(pixel(1)[3]).toBe(0);
		expect(pixel(1.5)[3]).toBe(64);
		expect(pixel(3)[3]).toBe(0);
	}
	finally {
		await rm(folder, { recursive: true, force: true });
	}
});
