import path from 'node:path';
import { expect, it } from 'vitest';
import { programCreateRequestSchema } from '@moirai/shared';
import { validateConfigurationRecords } from '@server/backup/validate-records.js';
import { createDatabase } from '@server/db/index.js';
import { Repository } from '@server/repository/index.js';
import { schedulingProgramSchema } from '@moirai/shared/api-contracts';

it('stores source URLs separately from the Program returned by the repository and its wire schema', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	try {
		const repository = new Repository(database.db);
		const { sourceUrl, ...input } = programCreateRequestSchema.parse({
			name: 'Live camera', config: { type: 'external-media', sourceType: 'rtsp-live' },
			sourceUrl: 'rtsp://camera.example/live?key=fixture',
		});
		const created = await repository.createProgram(input, sourceUrl);
		expect(created.hasSourceUrl).toBe(true);
		expect(JSON.stringify(schedulingProgramSchema.parse(created))).not.toContain('camera.example');
		expect(await repository.externalMediaSource(created.id, 'rtsp-live')).toEqual(sourceUrl);
		expect(await repository.externalMediaSource(created.id, 'hls-live')).toBeNull();
		await repository.updateProgram(created.id, { metadata: { label: 'Camera' } });
		expect(await repository.externalMediaSource(created.id, 'rtsp-live')).toEqual(sourceUrl);
		await expect(repository.updateProgram(created.id, { config: { type: 'external-media', sourceType: 'hls-live' } })).rejects.toThrow();
		await repository.updateProgram(created.id, {}, 'rtsp://camera.example/replacement');
		expect(await repository.externalMediaSource(created.id, 'rtsp-live')).toEqual('rtsp://camera.example/replacement');
		expect(() => validateConfigurationRecords(database.sqlite)).not.toThrow();

		database.sqlite.prepare('UPDATE scheduling_programs SET external_media_url = NULL').run();
		expect(() => validateConfigurationRecords(database.sqlite)).not.toThrow();
		expect(await repository.getProgram(created.id)).toMatchObject({ hasSourceUrl: false, config: input.config });
		await expect(repository.updateProgram(created.id, { config: { type: 'external-media', sourceType: 'hls-live' } }))
			.rejects.toThrow(/source URL is required/i);
	}
	finally {
		database.close();
	}
});

it('preserves a concurrent rename and metadata edit during a URL-only rotation', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	try {
		const repository = new Repository(database.db);
		const config = { type: 'external-media', sourceType: 'http-file', durationMs: 12_000 } as const;
		const created = await repository.createProgram({ name: 'First video', config }, 'https://media.example/first.mp4');
		const sourceUrl = 'https://media.example/replacement.mp4';
		await Promise.all([
			repository.updateProgram(created.id, { name: 'Renamed video', metadata: { label: 'New label' } }),
			repository.updateProgram(created.id, {}, sourceUrl),
		]);
		expect(await repository.getProgram(created.id)).toMatchObject({
			name: 'Renamed video', config, metadata: { label: 'New label' },
		});
		expect(await repository.externalMediaSource(created.id, 'http-file')).toBe(sourceUrl);
	}
	finally {
		database.close();
	}
});

it('defaults legacy HLS Programs to Direct URL and validates assignments and deletion atomically', async () => {
	const database = createDatabase(':memory:', path.resolve('drizzle'));
	try {
		const repository = new Repository(database.db);
		const [builtin] = repository.externalResolvers.list();
		expect(builtin).toMatchObject({ name: 'Direct URL', enabled: true, isBuiltin: true });
		await expect(repository.externalResolvers.delete(builtin!.id)).rejects.toThrow('built-in');
		const input = { name: 'Resolve camera', enabled: true, script: 'function resolve(url) { return { url }; }',
			publicOrigins: ['https://example.com'], lanOrigins: [] };
		const resolver = await repository.externalResolvers.save(input);
		await expect(repository.externalResolvers.save({ ...input, name: 'RESOLVE CAMERA' })).rejects.toThrow('already exists');
		const config = { type: 'external-media', sourceType: 'hls-live' } as const;
		const url = 'https://example.com/index.m3u8';
		const program = await repository.createProgram({ name: 'Camera', config }, url);
		expect(repository.externalResolvers.hlsSource(program.id)).toMatchObject({ resolverId: null, resolver: null });

		await repository.updateProgram(program.id, { config: { ...config, resolverId: resolver.id } });
		expect(repository.externalResolvers.hlsSource(program.id)).toMatchObject({ resolverId: resolver.id, resolver: input });
		await expect(repository.externalResolvers.delete(resolver.id)).rejects.toThrow('used by Program');
		await repository.externalResolvers.save({ ...input, enabled: false }, resolver.id);
		expect(repository.externalResolvers.hlsSource(program.id)).toMatchObject({ resolver: { enabled: false } });

		await repository.updateProgram(program.id, { config });
		await repository.externalResolvers.delete(resolver.id);
		await expect(repository.updateProgram(program.id, { config: { ...config, resolverId: resolver.id } })).rejects.toThrow('does not exist');
	}
	finally {
		database.close();
	}
});
