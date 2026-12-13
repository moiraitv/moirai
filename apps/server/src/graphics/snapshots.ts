import { constants } from 'node:fs';
import { copyFile, link, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

/** Maximum retained graphics files per channel, including snapshots pinned by an active session. */
export const GRAPHICS_SNAPSHOT_LIMIT = 512;

/** Bound native snapshot creation across channels and previews. */
const MAX_ACTIVE_SNAPSHOT_CREATIONS = 2;
/** Retain recent unpublished work while leaving most channel capacity for playout leases. */
const MAX_WARMED_SNAPSHOTS = 16;
let activeCreations = 0;

/** Share immutable output only while its producer owns the file and a native work slot. */
const creations = new Map<string, { source: string; ready: Promise<void>; copies: Promise<void>[] }>();

/** A cache miss could not start while other snapshots were being created. */
export class GraphicsSnapshotBusyError extends Error {}

/** Snapshot filenames are derived only from validated asset IDs or rendered text hashes. */
const snapshotName = /^(?:[a-f0-9]{64}\.(?:png|mkv)|[a-f0-9-]{36}\.(?:png|apng|jpeg|gif|webp|mp4|webm))$/;

/** Keep a channel-local link, falling back to an atomic copy across filesystems. */
async function retainFile(source: string, destination: string): Promise<void> {
	await mkdir(path.dirname(destination), { recursive: true });
	try {
		await link(source, destination);
	}
	catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'EEXIST') {
			return;
		}
		if (code !== 'EXDEV' && code !== 'ENOTSUP' && code !== 'EPERM') {
			throw error;
		}
		const temporary = destination + '.' + randomUUID();
		try {
			await copyFile(source, temporary, constants.COPYFILE_EXCL);
			await rename(temporary, destination);
		}
		finally {
			await rm(temporary, { force: true });
		}
	}
}

/** Channel-local state shared by preparation passes while native work completes. */
export interface GraphicsSnapshotRetries {
	pending: Map<string, Promise<void>>;
	warmed: Set<string>;
}

/** Own immutable graphics files published to one channel or disposable preview. */
export class GraphicsSnapshots {
	private constructor(readonly directory: string, private readonly names: Set<string>, private readonly retries?: GraphicsSnapshotRetries) {}

	/** Count retained snapshots before allowing a new preparation pass. */
	static async open(directory: string, retries?: GraphicsSnapshotRetries): Promise<GraphicsSnapshots> {
		const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') {
				return [];
			}
			throw error;
		});
		return new GraphicsSnapshots(directory, new Set(entries.filter(name => snapshotName.test(name))), retries);
	}

	/** Share matching builds within one asset library and validation scope, reserving each path. */
	async use(name: string, create: (destination: string) => Promise<void>, scope?: string): Promise<string> {
		const destination = path.join(this.directory, name);
		const pending = this.retries?.pending.get(name);
		if (pending) {
			await pending;
			return destination;
		}
		if (this.names.has(name) || this.retries?.warmed.has(name)) {
			this.names.add(name);
			return destination;
		}
		const key = scope === undefined ? undefined : JSON.stringify([scope, name]);
		const shared = key === undefined ? undefined : creations.get(key);
		if (!shared && activeCreations >= MAX_ACTIVE_SNAPSHOT_CREATIONS) {
			throw new GraphicsSnapshotBusyError('Graphics snapshot creation is busy');
		}
		const reserved = new Set([...this.retries?.pending.keys() ?? [], ...this.retries?.warmed ?? []]);
		for (const key of this.names) {
			reserved.delete(key);
		}
		if (this.names.size + reserved.size >= GRAPHICS_SNAPSHOT_LIMIT) {
			throw new Error('Graphics snapshot capacity reached');
		}
		this.names.add(name);

		let publication: Promise<void>;
		if (shared) {
			publication = shared.ready.then(() => retainFile(shared.source, destination));
			shared.copies.push(publication);
		}
		else {
			activeCreations++;
			const ready = Promise.resolve().then(() => create(destination));
			const copies: Promise<void>[] = [];
			if (key !== undefined) {
				creations.set(key, { source: destination, ready, copies });
			}
			publication = ready.finally(async () => {
				if (key !== undefined) {
					creations.delete(key);
				}
				// Keep the source leased until every joining channel has its own file.
				await Promise.allSettled(copies);
				activeCreations--;
			});
		}

		const work = publication.then(() => {
			const warmed = this.retries?.warmed;
			if (warmed) {
				warmed.add(name);
				if (warmed.size > MAX_WARMED_SNAPSHOTS) {
					warmed.delete(warmed.values().next().value!);
				}
			}
		}).finally(() => {
			this.retries?.pending.delete(name);
		});
		this.retries?.pending.set(name, work);
		try {
			await work;
			return destination;
		}
		catch (error) {
			this.names.delete(name);
			throw error;
		}
	}

	/** Retain managed media independently of its asset-library entry. */
	async media(source: string): Promise<string> {
		return await this.use(path.basename(source), destination => retainFile(source, destination), path.dirname(source));
	}

	/** Remove unreferenced files after publishing, once no engine can hold an older document. */
	async prune(used: ReadonlySet<string>): Promise<void> {
		const retained = new Set([...used].map(file => path.basename(file)));
		for (const name of this.names) {
			const file = path.join(this.directory, name);
			if (!retained.has(name)) {
				await rm(file, { force: true });
				this.names.delete(name);
			}
		}
	}
}
