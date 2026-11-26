import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import sharp from 'sharp';
import { afterEach, expect, it, vi } from 'vitest';
import { customGraphicsInterval, type CustomGraphicsCatalogEntry, type CustomGraphicsSave } from '@moirai/shared';
import { createDatabase, type MoiraiDatabase } from '@server/db/index.js';
import { applyNextMigration, applyPendingMigrations, readMigrationJournal } from '@server/db/migrations.js';
import { CustomGraphicsRuntime } from '@server/graphics/custom-runtime.js';
import { CustomGraphicsThumbnails } from '@server/graphics/custom-thumbnails.js';
import * as externalHttp from '@server/media/external-media-http.js';
import { Repository } from '@server/repository/index.js';

const script = `function render(context, response) {
	const color = response ? response.text : 'green';
	return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><rect x="160" width="160" height="320" fill="' + color + '"/></svg>';
}`;
const draft: CustomGraphicsSave = { config: {
	name: 'Scoreboard', script, endpoint: null, onFailure: 'hide',
	refresh: { mode: 'interval', seconds: customGraphicsInterval.initial },
} };
const providerDraft: CustomGraphicsSave = { config: {
	...draft.config, endpoint: { url: 'https://scores.example/round', allowLan: false, requiresHeaders: false },
}, headers: { Authorization: 'example-request-secret' } };

afterEach(() => {
	vi.restoreAllMocks();
});

function fixture() {
	const sqlite = new Database(':memory:');
	sqlite.pragma('foreign_keys = ON');
	applyPendingMigrations(sqlite, path.resolve('drizzle'));
	const repository = new Repository(drizzle(sqlite) as MoiraiDatabase);
	const runtime = new CustomGraphicsRuntime(repository.customGraphics, 'UTC');
	return {
		repository, runtime,
		close: () => {
			runtime.close();
			sqlite.close();
		},
	};
}

function providerResponse(url: URL, color: string) {
	const response = Object.assign(Readable.from([Buffer.from(color)]), { statusCode: 200 }) as unknown as IncomingMessage;
	return { url, response, privateOrigin: null };
}

function placement(id: string) {
	return {
		kind: 'custom', id: randomUUID(), customLayerId: id, anchor: 'top_left', width: 24, height: 10,
		horizontalMargin: 0, verticalMargin: 0, opacity: 100, withinSource: false, timing: { mode: 'always' },
	};
}

async function readyThumbnail(runtime: CustomGraphicsRuntime, id: string) {
	const thumbnail = () => runtime.catalog().find(row => row.id === id)?.thumbnail;
	await vi.waitFor(() => expect(thumbnail()?.state).toBe('ready'));
	const { revision } = thumbnail() as Extract<CustomGraphicsCatalogEntry['thumbnail'], { state: 'ready' }>;
	return { revision, png: runtime.thumbnail(id, revision) };
}

it('commits the save while a provider is pending and catalog reads never request the provider', async () => {
	const { runtime, close } = fixture();
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	const open = vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => {
		await gate;
		return providerResponse(url, 'red');
	});
	try {
		const saved = await runtime.save(providerDraft);
		await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
		for (let read = 0; read < 3; read++) {
			expect(runtime.catalog()).toEqual([{
				id: saved.id, name: draft.config.name, refresh: draft.config.refresh, onFailure: 'hide', status: 'available',
				hasHttpEndpoint: true, usedByPresetCount: 0, thumbnail: { state: 'pending' },
			}]);
		}
		expect(open).toHaveBeenCalledOnce();
		release();
		const { png } = await readyThumbnail(runtime, saved.id);
		const image = await sharp(png).raw().toBuffer({ resolveWithObject: true });
		expect(image.info).toMatchObject({ width: 180, height: 180, channels: 4 });
		expect([...image.data.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
		expect([...image.data.subarray(179 * 4, 180 * 4)]).toEqual([255, 0, 0, 255]);
	}
	finally {
		release();
		close();
	}
});

it('reuses the tested image for the same draft and effective headers, and refetches on a header change', async () => {
	const { runtime, close } = fixture();
	const open = vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => providerResponse(url, 'blue'));
	const scope = { session: 'session-a', draftId: randomUUID() };
	try {
		await runtime.test(providerDraft, new AbortController().signal, scope);
		const created = await runtime.save({
			...providerDraft, config: { ...providerDraft.config, name: 'Scores' }, headers: { authorization: 'example-request-secret' },
		}, undefined, scope);
		await readyThumbnail(runtime, created.id);
		expect(open).toHaveBeenCalledOnce();

		await runtime.test({ config: created.config, id: created.id }, new AbortController().signal, scope);
		await runtime.save({ config: created.config }, created.id, scope);
		const matched = await readyThumbnail(runtime, created.id);
		expect(open).toHaveBeenCalledTimes(2);

		await runtime.save({ config: created.config, headers: { Authorization: 'replacement-secret' } }, created.id, scope);
		const changed = await readyThumbnail(runtime, created.id);
		expect(open).toHaveBeenCalledTimes(3);
		expect(changed.revision).not.toBe(matched.revision);
		expect(() => runtime.thumbnail(created.id, matched.revision)).toThrow(/not found/);

		const latest = runtime.detail(created.id).config;
		await runtime.test({ config: latest, id: created.id }, new AbortController().signal, scope);
		await runtime.save({ config: { ...latest, script: latest.script.replace('green', 'yellow') } }, created.id, scope);
		await readyThumbnail(runtime, created.id);
		expect(open).toHaveBeenCalledTimes(5);

		await runtime.save({ config: { ...latest, endpoint: { ...latest.endpoint!, url: 'https://scores.example/next' } } }, created.id, scope);
		await readyThumbnail(runtime, created.id);
		expect(open).toHaveBeenCalledTimes(6);
	}
	finally {
		close();
	}
});

it('separates successful tests by editor and session and expires them after five minutes', async () => {
	const { runtime, close } = fixture();
	const open = vi.spyOn(externalHttp, 'openExternalMedia').mockImplementation(async url => providerResponse(url, 'blue'));
	const scope = { session: 'session-a', draftId: randomUUID() };
	try {
		await runtime.test(providerDraft, new AbortController().signal, scope);
		for (const [name, separateScope] of [
			['Different draft', { ...scope, draftId: randomUUID() }],
			['Different session', { ...scope, session: 'session-b' }],
		] as const) {
			const saved = await runtime.save({ ...providerDraft, config: { ...providerDraft.config, name } }, undefined, separateScope);
			await readyThumbnail(runtime, saved.id);
		}
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000 + 1);
		const expired = await runtime.save(providerDraft, undefined, scope);
		await readyThumbnail(runtime, expired.id);
		expect(open).toHaveBeenCalledTimes(4);
	}
	finally {
		close();
	}
});

it('counts each saved preset once and keeps a generated thumbnail when the database reopens', async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'moirai-custom-thumb-'));
	const migrations = path.resolve('drizzle');
	const file = path.join(directory, 'moirai.sqlite');
	try {
		const database = createDatabase(file, migrations);
		const repository = new Repository(database.db);
		const runtime = new CustomGraphicsRuntime(repository.customGraphics, 'UTC');
		let id: string;
		let saved: Awaited<ReturnType<typeof readyThumbnail>>;
		try {
			({ id } = await runtime.save(draft));
			saved = await readyThumbnail(runtime, id);
			for (const [name, layers] of [['Double placement', [placement(id), placement(id)]], ['Single placement', [placement(id)]]] as const) {
				repository.graphics.save({ name, yaml: 'version: 1\nlayers: ' + JSON.stringify(layers) });
			}
			expect(runtime.catalog()[0]?.usedByPresetCount).toBe(2);
		}
		finally {
			runtime.close();
			database.close();
		}

		const reopened = createDatabase(file, migrations);
		const reopenedRepository = new Repository(reopened.db);
		const restarted = new CustomGraphicsRuntime(reopenedRepository.customGraphics, 'UTC');
		try {
			const { revision, png } = saved;
			expect(restarted.catalog()[0]?.thumbnail).toEqual({ state: 'ready', revision });
			expect(restarted.thumbnail(id, revision)).toEqual(png);
			const presets = reopenedRepository.graphics.list().filter(row => ['Double placement', 'Single placement'].includes(row.name));
			for (const preset of presets) {
				reopenedRepository.graphics.delete(preset.id);
			}
			await restarted.delete(id);
			expect(reopenedRepository.customGraphics.thumbnailMetadata()).toEqual([]);
		}
		finally {
			restarted.close();
			reopened.close();
		}
	}
	finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it('replaces queued revisions, bounds waiting work, and rejects stale writes', async () => {
	const { repository, close } = fixture();
	const store = repository.customGraphics;
	const image = await sharp({ create: { width: 1, height: 1, channels: 4, background: 'red' } }).png().toBuffer();
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	const rendered: string[] = [];
	const thumbnails = new CustomGraphicsThumbnails(store, async record => {
		rendered.push(record.config.name);
		await gate;
		return image;
	});
	function save(name: string, id?: string) {
		const revision = randomUUID();
		const layerId = store.save({ config: { ...draft.config, name } }, id, revision);
		thumbnails.schedule(store.all().find(record => record.id === layerId)!, revision, id);
		return { id: layerId, revision };
	}
	try {
		save('Active');
		const obsolete = save('Obsolete');
		for (let index = 1; index < 16; index++) {
			save('Waiting ' + index);
		}
		const overflow = save('Overflow');
		const latest = save('Latest', obsolete.id);
		store.storeThumbnail(obsolete.id, obsolete.revision, image);
		expect(store.thumbnail(obsolete.id, obsolete.revision)).toBeUndefined();
		const catalog = thumbnails.catalog(store.all());
		expect(catalog.filter(row => row.thumbnail.state === 'pending')).toHaveLength(17);
		expect(catalog.find(row => row.id === overflow.id)?.thumbnail.state).toBe('unavailable');
		release();
		await vi.waitFor(() => expect(store.thumbnailMetadata().filter(row => row.ready)).toHaveLength(17));
		expect(rendered).toHaveLength(17);
		expect(rendered).not.toContain('Obsolete');
		expect(rendered).not.toContain('Overflow');
		expect(store.thumbnail(latest.id, latest.revision)).toBeDefined();
	}
	finally {
		release();
		thumbnails.close();
		close();
	}
});

it('migrates a previous installation with a saved Custom Layer and leaves its cache empty', () => {
	const sqlite = new Database(':memory:');
	sqlite.pragma('foreign_keys = ON');
	try {
		const migrations = path.resolve('drizzle');
		const journal = readMigrationJournal(migrations);
		const thumbnails = journal.findIndex(entry => entry.tag === '0054_custom_graphics_thumbnails');
		for (let index = 0; index < thumbnails; index++) {
			applyNextMigration(sqlite, migrations);
		}
		const id = randomUUID();
		const preset = randomUUID();
		sqlite.prepare('INSERT INTO custom_graphics_layers (id, name_key, config, credentials) VALUES (?, ?, ?, ?)')
			.run(id, 'scoreboard', JSON.stringify(providerDraft.config), JSON.stringify(providerDraft.headers));
		sqlite.prepare('INSERT INTO graphics_presets (id, name, name_key, yaml) VALUES (?, ?, ?, ?)')
			.run(preset, 'Existing', 'existing', 'version: 1\nlayers: ' + JSON.stringify([placement(id)]));

		applyPendingMigrations(sqlite, migrations);
		const repository = new Repository(drizzle(sqlite) as MoiraiDatabase);
		const runtime = new CustomGraphicsRuntime(repository.customGraphics, 'UTC');
		try {
			expect(repository.customGraphics.all()[0]).toMatchObject({ id, config: providerDraft.config, credentials: providerDraft.headers });
			expect(runtime.catalog()[0]).toMatchObject({ id, usedByPresetCount: 1, thumbnail: { state: 'missing' } });
		}
		finally {
			runtime.close();
		}
	}
	finally {
		sqlite.close();
	}
});
