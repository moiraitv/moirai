import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { MediaSubtitleTrack } from '@moirai/shared';
import { decodeMediaText, MAX_SUBTITLE_TEXT_BYTES } from '../media/media-text.js';
import { openSourceFile, type OpenedSourceFile } from '../media/source-file.js';
import { probeSidecarStreams } from './sidecar-streams.js';
import { isImageSubtitle } from './subtitle-selection.js';
import type { SubtitleAssetPreparation } from './subtitle-asset-queue.js';

/** A VobSub selection also needs the payload paired with its index. */
export function subtitleSnapshotFiles(file: string): string[] {
	return file.endsWith('.idx') ? [file, file.slice(0, -4) + '.sub'] : [file];
}

/** Reject missing files, directories, and links at a permanent snapshot path. */
export async function isSubtitleSnapshot(file: string): Promise<boolean> {
	return (await lstat(file).catch(() => undefined))?.isFile() ?? false;
}

/** Return the immutable filename shared by lookup, preparation, and publication. */
function snapshotPath(root: string, channelId: string, key: string, extension: string): string {
	return path.join(root, channelId, 'subtitles', createHash('sha256').update(key).digest('hex') + extension);
}

/** Publish immutable per-channel snapshots while retaining source descriptors through copying. */
export class SubtitleSnapshotStore {
	constructor(private readonly root: string) {}

	/** Validate all pair members and copy their opened descriptors with queue cancellation. */
	async sidecar(
		channelId: string,
		track: MediaSubtitleTrack,
		file: string,
		root: string | undefined,
		ffprobePath: string,
		prepare?: SubtitleAssetPreparation,
		signal?: AbortSignal,
	): Promise<string> {
		if (!root) {
			throw new Error('Selected subtitle library root is unavailable');
		}
		const files = track.format === 'vobsub'
			? [file, track.playbackPaths.find((entry) => entry.toLowerCase().endsWith('.sub'))]
			: [file];
		const sources: OpenedSourceFile[] = [];
		try {
			// Open every member before copying any bytes, retaining ownership through publication.
			for (const source of files) {
				signal?.throwIfAborted();
				if (!source) {
					throw new Error('Selected VobSub pair is incomplete');
				}
				sources.push(await openSourceFile(root, source));
			}
			const key = JSON.stringify({ sidecarVersion: 3, sidecar: sources.map((source) => ({
				path: source.path, size: source.stat.size, modified: source.stat.mtimeMs,
			})) });
			if (prepare) {
				const paths = sources.map(source => snapshotPath(this.root, channelId, key, path.extname(source.path).toLowerCase()));
				const complete = await Promise.all(paths.map(isSubtitleSnapshot));
				if (complete.every(Boolean)) {
					return paths[0]!;
				}
				// A queued copy opens its own validated descriptors when it starts.
				const queued = prepare(paths[0]!, signal => this.sidecar(channelId, track, file, root, ffprobePath, undefined, signal));
				// Observe immediate deferral while the validation descriptors close in finally.
				void queued.catch(() => undefined);
				return queued;
			}
			const snapshots = [];
			for (const source of sources) {
				signal?.throwIfAborted();
				snapshots.push(await this.asset(channelId, key, path.extname(source.path).toLowerCase(), async (destination) => {
					const knownText = ['srt', 'ass', 'ssa', 'vtt'].includes(track.format ?? '');
					if (knownText && source.stat.size > MAX_SUBTITLE_TEXT_BYTES) {
						throw new Error('Text subtitle exceeds the 16 MiB normalization limit');
					}
					await pipeline(
						source.handle.createReadStream({ autoClose: false, ...(knownText ? { end: MAX_SUBTITLE_TEXT_BYTES } : {}) }),
						createWriteStream(destination, { flags: 'wx' }),
						{ signal },
					);

					if (track.format === 'vobsub' || track.format === 'sup') {
						return;
					}
					if (track.format === 'sub') {
						// Some text demuxers cannot recognize UTF-16 until it has been normalized.
						const streams = await probeSidecarStreams(destination, track, ffprobePath, signal).catch(() => {
							signal?.throwIfAborted();
							return null;
						});
						if (streams && streams.length !== 1) {
							throw new Error('Selected sidecar has no unambiguous subtitle stream');
						}
						if (streams && isImageSubtitle(streams[0]!)) {
							return;
						}
					}
					if ((await stat(destination)).size > MAX_SUBTITLE_TEXT_BYTES) {
						throw new Error('Text subtitle exceeds the 16 MiB normalization limit');
					}
					const normalized = decodeMediaText(await readFile(destination, { signal }));
					await writeFile(destination, normalized, { encoding: 'utf8', signal });
				}));
			}
			return snapshots[0]!;
		}
		finally {
			await Promise.all(sources.map((source) => source.handle.close()));
		}
	}

	/** Atomically publish content-addressed assets, reusing existing complete files. */
	async asset(
		channelId: string,
		key: string,
		extension: string,
		create: (file: string, signal?: AbortSignal) => Promise<void>,
		prepare?: SubtitleAssetPreparation,
	): Promise<string> {
		const destination = snapshotPath(this.root, channelId, key, extension);
		if (await isSubtitleSnapshot(destination)) {
			return destination;
		}
		if (prepare) {
			return prepare(destination, signal => this.asset(channelId, key, extension, file => create(file, signal)));
		}
		await mkdir(path.dirname(destination), { recursive: true });
		const temporary = destination + '.' + randomUUID();
		try {
			await create(temporary);
			await rename(temporary, destination);
		}
		finally {
			await rm(temporary, { force: true });
		}
		return destination;
	}
}
