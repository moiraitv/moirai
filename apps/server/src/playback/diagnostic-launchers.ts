import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Channel } from '@moirai/shared';

/** The launchers rely on execve to leave FFmpeg's exit, signals, and pipes with its original owners. */
export const supportsDiagnosticLaunchers = typeof process.execve === 'function';

/** Channel executable overrides accepted by Next in place of its PATH defaults. */
type PlaybackBinaries = Pick<Channel, 'ffmpegPath' | 'ffprobePath'>;

/** Keep the launchers in private playout storage because Next empties its output folder on startup. */
export async function createDiagnosticLaunchers(
	binaries: PlaybackBinaries,
	playoutFolder: string,
	outputFolder: string,
	showError: boolean,
	wrapProbe = true,
): Promise<PlaybackBinaries> {
	const compiled = new URL('./diagnostic-process.js', import.meta.url);
	const source = existsSync(compiled) ? compiled : new URL('./diagnostic-process.ts', import.meta.url);
	const folder = path.resolve(playoutFolder, 'diagnostics');
	const ffmpegPath = path.resolve(folder, 'ffmpeg-diagnostics');
	const ffprobePath = path.resolve(folder, 'ffprobe-diagnostics');
	const card = showError ? path.resolve(outputFolder, 'fallback.ass') : undefined;
	// The live HLS buffer adjustment only needs FFmpeg. Keep the startup probe direct.
	const launchers = [[ffmpegPath, binaries.ffmpegPath ?? 'ffmpeg', card] as const];
	if (wrapProbe) {
		launchers.push([ffprobePath, binaries.ffprobePath ?? 'ffprobe', undefined]);
	}
	await mkdir(folder, { recursive: true, mode: 0o700 });
	await Promise.all(launchers.map(([filename, executable, fallbackCard]) => writeFile(
		filename,
		`#!/usr/bin/env node\n(async () => {\n\tconst { runDiagnosticProcess } = await import(${JSON.stringify(source.href)});\n\trunDiagnosticProcess(${JSON.stringify(executable)}, ${JSON.stringify(fallbackCard)});\n})();\n`,
		{ mode: 0o700 },
	)));
	return { ffmpegPath, ffprobePath: wrapProbe ? ffprobePath : binaries.ffprobePath };
}
