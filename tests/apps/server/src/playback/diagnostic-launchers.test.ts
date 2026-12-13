import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDiagnosticLaunchers, supportsDiagnosticLaunchers } from '@server/playback/diagnostic-launchers.js';
import { externalMediaWorkerUrl } from '@server/playback/external-media-reference.js';
import { expect, it } from 'vitest';

const run = promisify(execFile);

it.skipIf(!supportsDiagnosticLaunchers)('bounds live HLS sync buffering without changing other worker commands', { timeout: 20_000 }, async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-live-hls-launcher-'));
	try {
		const binaries = { ffmpegPath: process.execPath, ffprobePath: process.execPath };
		const launcher = await createDiagnosticLaunchers(binaries, root, root, false, false);
		expect(launcher.ffprobePath).toBe(binaries.ffprobePath);
		const command = async (args: string[]) => {
			const { stdout } = await run(launcher.ffmpegPath!, [
				'-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...args,
			]);
			return JSON.parse(stdout);
		};

		const uri = externalMediaWorkerUrl('http://127.0.0.1:32100', 'fixture', 'program', 'hls-live', 'item', Date.now() + 60_000);
		const input = ['-i', uri, '-i', 'overlay.png'];
		const output = ['-f', 'hls', 'out.m3u8'];
		expect(await command([...input, '-shortest', ...output])).toEqual([
			...input, '-shortest', '-shortest_buf_duration', '1', ...output,
		]);

		for (const args of [
			[...input, '-shortest', '-shortest_buf_duration', '0.5', ...output],
			[...input, ...output],
			['-i', 'program.mp4', '-i', uri, '-shortest', ...output],
			['-i', 'https://example.org/index.m3u8', '-shortest', ...output],
		]) {
			expect(await command(args)).toEqual(args);
		}
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});

it.skipIf(!supportsDiagnosticLaunchers)('retains reports for ordinary inputs and sanitizes a fallback card before rendering', { timeout: 20_000 }, async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-diagnostic-launchers-'));
	try {
		const output = path.join(root, 'output');
		await mkdir(output);
		const binaries = { ffmpegPath: process.execPath, ffprobePath: process.execPath };
		const { ffmpegPath, ffprobePath } = await createDiagnosticLaunchers(binaries, root, output, true);
		const fallback = path.join(output, 'fallback.ass');
		const address = 'rtsp://camera.example/live';
		const queryUrl = 'rtsps://camera.example/harbor?token=synthetic-camera-token&name=front';
		const protectedUrl = 'rtsp://fixture:synthetic@camera.example/live?name=front';
		const signedUrl = 'http://127.0.0.1:32100/api/v1/internal/external-media/index.m3u8?sig=synthetic-capability';
		await writeFile(fallback, `Dialogue: ${protectedUrl}\\N${queryUrl}\\N${signedUrl}\n`);
		const report = 'file=report.log';
		const env = { ...process.env, FFREPORT: report };
		const script = 'process.stdout.write(JSON.stringify([process.env.FFREPORT ?? null, process.argv[1]]))';
		const probe = async (binary: string, arg: string) => {
			const { stdout } = await run(binary, ['-e', script, '--', arg], { env, timeout: 8_000 });
			return JSON.parse(stdout);
		};
		expect(await probe(ffmpegPath!, address)).toEqual([report, address]);
		expect(await readFile(fallback, 'utf8')).toContain(protectedUrl);
		expect(await probe(ffmpegPath!, queryUrl)).toEqual([null, queryUrl]);
		expect(await probe(ffprobePath!, protectedUrl)).toEqual([null, protectedUrl]);
		expect(await probe(ffmpegPath!, signedUrl)).toEqual([null, signedUrl]);

		const card = `subtitles=${fallback}`;
		expect(await probe(ffmpegPath!, card)).toEqual([report, card]);
		expect(await readFile(fallback, 'utf8')).toBe(
			'Dialogue: rtsp://[redacted]@camera.example/live?[redacted]\\Nrtsps://camera.example/harbor?[redacted]\\Nhttp://127.0.0.1:32100/api/v1/internal/external-media/index.m3u8?sig=[Redacted]\n',
		);
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});
