import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDirectory } from '../operations/private-storage.js';
import { EMPTY_RTSP_GRAPHICS_REVISION, EXTERNAL_MEDIA_WORKER_PREFIX, rtspGraphicsPublicationKey } from './external-media-reference.js';
import { PLAYOUT_READER_GRACE_MS, PLAYOUT_REFILL_MS } from './playout-window.js';

/** Daily windows that Next can select from a channel's private directory. */
export const PLAYOUT_FILENAME = /^\d{8}T\d{6}\.\d{9}[+-]\d{4}_\d{8}T\d{6}\.\d{9}[+-]\d{4}\.json$/;
/** Only publisher-owned generation names may be read through current or garbage collected. */
const generationName = /^generation-\d{13}-[\da-f-]{36}$/u;
/** Errors that can indicate a volume without directory symlink support. */
const unsupportedLink = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EACCES', 'EEXIST', 'ENOTEMPTY', 'EINVAL']);

/** A daily file and the items a worker can still select from it. */
interface PublicationFile {
	content: string;
	hash: string;
	start: number;
	finish: number;
	live: boolean;
	rtspGraphics: string[];
}

/** Cheap proof that the on-disk documents still match the last completed publication. */
export interface PlayoutPublication {
	directory: string;
	files: Map<string, string>;
	start: number;
	finish: number;
	retainsPast: boolean;
	rtspGraphics: ReadonlySet<string>;
}

/** Serialize activation and the corresponding worker configuration with session startup. */
type CommitPublication = (activate: () => Promise<PlayoutPublication | undefined>) => Promise<PlayoutPublication | undefined>;

/** Preserve current and upcoming items in the comparison even if elapsed items were trimmed. */
function describeFile(content: string, keepFrom: number): PublicationFile {
	const document = JSON.parse(content) as { version?: string; items?: Array<{
		id: string; start: string; finish: string; source?: { source_type?: string; uri?: string };
	}> };
	const items = document.items ?? [];
	const live = items.filter(item => Date.parse(item.finish) > keepFrom);
	const rtspGraphics = live.flatMap(({ id, source }) => {
		if (source?.source_type !== 'dynamic' || !source.uri) {
			return [];
		}
		const url = new URL(source.uri);
		const revision = url.searchParams.get('rev');
		return url.pathname === `${EXTERNAL_MEDIA_WORKER_PREFIX}/resolve` && revision && revision !== EMPTY_RTSP_GRAPHICS_REVISION
			? [rtspGraphicsPublicationKey(id, revision)] : [];
	});
	const comparison = document.version && items.length ? JSON.stringify([document.version, live]) : content;
	return { content, hash: createHash('sha256').update(comparison).digest('hex'),
		start: items.length ? Date.parse(items[0]!.start) : Infinity,
		finish: items.length ? Date.parse(items.at(-1)!.finish) : -Infinity, live: live.length > 0, rtspGraphics };
}

/** Compare inode and times as well as permissions, without reading document contents. */
async function fileIdentity(file: string): Promise<string> {
	const details = await lstat(file, { bigint: true });
	const ownerReadable = (details.mode & 0o400n) !== 0n;
	const ownerOnly = (details.mode & 0o077n) === 0n;
	if (!details.isFile() || (process.platform !== 'win32' && !(ownerReadable && ownerOnly))) {
		throw new Error('Expected a private regular playout document');
	}
	return [details.dev, details.ino, details.size, details.mtimeNs, details.ctimeNs].join(':');
}

/** Record the committed files and available coverage for the next tune or reconciliation. */
async function publicationReceipt(directory: string, desired: Map<string, PublicationFile>, retainsPast: boolean): Promise<PlayoutPublication> {
	const files = new Map(await Promise.all([...desired.keys()].map(async name =>
		[name, await fileIdentity(path.join(directory, name))] as const)));
	return { directory, files, retainsPast, start: Math.min(...[...desired.values()].map(file => file.start)),
		finish: Math.max(...[...desired.values()].map(file => file.finish)),
		rtspGraphics: new Set([...desired.values()].flatMap(file => file.rtspGraphics)) };
}

/** Publish complete sets for near-term changes and keep Next's selected path stable across swaps. */
export class PlayoutPublisher {
	/** Resolve an owned generation and treat unexpected targets as damaged output. */
	private async activeDirectory(owner: string): Promise<string | undefined> {
		const current = path.join(owner, 'current');
		const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') {
				return undefined;
			}
			throw error;
		});
		if (!info || info.isDirectory()) {
			return info ? current : undefined;
		}
		const name = info.isSymbolicLink() ? await readlink(current) : '';
		if (!generationName.test(name)) {
			return undefined;
		}
		const target = path.join(owner, name);
		const targetInfo = await lstat(target).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') {
				return undefined;
			}
			throw error;
		});
		return targetInfo?.isDirectory() ? target : undefined;
	}

	/** Avoid replaying preparation when all files and the generation link are still intact. */
	async matches(owner: string, previous: PlayoutPublication): Promise<boolean> {
		try {
			const directory = await this.activeDirectory(owner);
			if (directory !== previous.directory) {
				return false;
			}
			const names = (await readdir(directory)).filter(name => PLAYOUT_FILENAME.test(name));
			return names.length === previous.files.size && (await Promise.all(names.map(async name =>
				previous.files.get(name) === await fileIdentity(path.join(directory, name))))).every(Boolean);
		}
		catch {
			return false;
		}
	}

	/** Decide whether to preserve, update, or replace the generation while the input revision is valid. */
	async publish(owner: string, files: Map<string, string>, keepFrom: number, now: number, current: () => boolean, commit: CommitPublication): Promise<PlayoutPublication | undefined> {
		const priorDirectory = await this.activeDirectory(owner);
		const old = new Map<string, PublicationFile>();
		let damaged = false;
		if (priorDirectory) {
			for (const name of (await readdir(priorDirectory)).filter(name => PLAYOUT_FILENAME.test(name))) {
				const file = path.join(priorDirectory, name);
				try {
					await fileIdentity(file);
					old.set(name, describeFile(await readFile(file, 'utf8'), keepFrom));
				}
				catch {
					damaged = true;
				}
			}
		}

		// Carry a previous local day while a reader may still be selecting from it at rollover.
		const desired = new Map([...files].map(([name, content]) => [name, describeFile(content, keepFrom)]));
		const first = [...desired.keys()].sort()[0];
		for (const [name, file] of old) {
			if (first && name < first && file.live) {
				desired.set(name, file);
			}
		}

		// Keep the existing bytes when only items behind the worker's cursor differ.
		const changed = new Set([...old.keys(), ...desired.keys()]);
		for (const [name, value] of desired) {
			const previous = old.get(name);
			if (previous?.hash === value.hash) {
				desired.set(name, previous);
				changed.delete(name);
			}
		}
		const horizon = now + PLAYOUT_REFILL_MS;
		const swap = !priorDirectory || damaged || [...changed].some(name =>
			(old.get(name)?.live && old.get(name)!.start <= horizon) || (desired.get(name)?.start ?? Infinity) <= horizon);
		const stable = path.join(owner, 'current');
		const retainsPast = desired.size > files.size;
		/** Capture file identities and schedule coverage for this exact set of documents. */
		const receipt = (directory: string) => publicationReceipt(directory, desired, retainsPast);
		if (swap && priorDirectory !== stable && process.platform !== 'win32') {
			const replacement = await this.switchGeneration(owner, desired, current, commit, receipt, priorDirectory);
			if (replacement !== false) {
				return replacement;
			}
		}
		const directory = priorDirectory ?? stable;
		if (!priorDirectory || changed.size || damaged) {
			return this.updateFiles(directory, desired, changed, current, commit, receipt, damaged);
		}
		return commit(async () => current() ? receipt(directory) : undefined);
	}

	/** Link a fully staged set in one rename, leaving the old generation available to readers. */
	private async switchGeneration(
		owner: string,
		desired: Map<string, PublicationFile>,
		current: () => boolean,
		commit: CommitPublication,
		receipt: (directory: string) => Promise<PlayoutPublication>,
		priorDirectory: string | undefined,
	): Promise<PlayoutPublication | false | undefined> {
		const name = `generation-${String(Date.now()).padStart(13, '0')}-${randomUUID()}`;
		const directory = path.join(owner, name);
		const temporary = path.join(owner, `.current-${randomUUID()}`);
		const probe = priorDirectory ? undefined : path.join(owner, `.replace-${randomUUID()}`);
		let stagedLink = temporary;
		let published = false;
		await mkdir(directory, { mode: 0o700 });
		try {
			for (const [file, value] of desired) {
				await writeFile(path.join(directory, file), value.content, { mode: 0o600, flag: 'wx' });
			}
			try {
				await symlink(name, temporary, 'dir');
				if (probe) {
					// Some volumes can create a link but cannot replace another link atomically.
					await symlink(name, probe, 'dir');
					await rename(temporary, probe);
					stagedLink = probe;
				}
			}
			catch (error) {
				if (!priorDirectory && unsupportedLink.has((error as NodeJS.ErrnoException).code ?? '')) {
					return false;
				}
				throw error;
			}
			const staged = await receipt(directory);
			const result = await commit(async () => {
				if (!current()) {
					return undefined;
				}
				await rename(stagedLink, path.join(owner, 'current'));
				published = true;
				return staged;
			});
			if (published && priorDirectory) {
				const retiredAt = new Date(Date.now());
				await utimes(priorDirectory, retiredAt, retiredAt).catch(() => undefined);
			}
			return result;
		}
		finally {
			await rm(temporary, { force: true });
			if (probe) {
				await rm(probe, { force: true });
			}
			if (!published) {
				await rm(directory, { force: true, recursive: true });
			}
		}
	}

	/** Stage replacements before serializing the renames, including on volumes without links. */
	private async updateFiles(
		directory: string,
		desired: Map<string, PublicationFile>,
		changed: Set<string>,
		current: () => boolean,
		commit: CommitPublication,
		receipt: (directory: string) => Promise<PlayoutPublication>,
		damaged: boolean,
	): Promise<PlayoutPublication | undefined> {
		const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') {
				return undefined;
			}
			throw error;
		});
		if (info && !info.isDirectory()) {
			throw new Error('Expected a private playout directory for per-file replacement');
		}
		ensurePrivateDirectory(directory);
		const replacements = new Map<string, string>();
		try {
			for (const [name, file] of desired) {
				if (damaged || changed.has(name)) {
					const temporary = path.join(directory, `${name}.${randomUUID()}.tmp`);
					replacements.set(name, temporary);
					await writeFile(temporary, file.content, { mode: 0o600, flag: 'wx' });
				}
			}
			const expired = (await readdir(directory)).filter(name => PLAYOUT_FILENAME.test(name) && !desired.has(name));
			return await commit(async () => {
				for (const [name, temporary] of replacements) {
					if (!current()) {
						return undefined;
					}
					await rename(temporary, path.join(directory, name));
				}
				if (!current()) {
					return undefined;
				}
				for (const name of expired) {
					await rm(path.join(directory, name), { force: true });
				}
				return receipt(directory);
			});
		}
		finally {
			await Promise.all([...replacements.values()].map(temporary => rm(temporary, { force: true })));
		}
	}

	/** Collect retired private files after a reader grace period, retaining a previous generation. */
	async prune(owner: string, active: string, now: number): Promise<boolean> {
		const generations = (await readdir(owner, { withFileTypes: true }))
			.filter(entry => entry.isDirectory() && generationName.test(entry.name))
			.map(entry => entry.name).sort().reverse();
		let readersRetained = false;
		const retired = generations.filter(name => path.join(owner, name) !== active);
		for (const [index, name] of retired.entries()) {
			const directory = path.join(owner, name);
			const state = await lstat(directory);
			if (now - state.mtimeMs < PLAYOUT_READER_GRACE_MS) {
				readersRetained = true;
			}
			else if (index > 0) {
				await rm(directory, { recursive: true, force: true });
			}
		}
		return readersRetained;
	}
}
