import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Temporal } from '@js-temporal/polyfill';
import { channelCreateSchema, channelScheduleConfigSchema, libraryCreateSchema, programCreateSchema, type TimelineSegment } from '@moirai/shared';
import { buildApp } from '@server/app.js';
import { loadConfig } from '@server/config.js';
import { createDatabase } from '@server/db/index.js';
import * as credits from '@server/playback/credit-renderer.js';
import { discoverOnDisk } from '@server/scanner/on-disk.js';
import { expect, it, vi } from 'vitest';

const run = promisify(execFile);
const ffmpeg = process.env.MOIRAI_TEST_FFMPEG;
const engine = process.env.MOIRAI_TEST_PLAYBACK_ENGINE;

it.skipIf(!ffmpeg || !engine)('decodes the scheduled video while its opening credit asset is blocked', { timeout: 60_000 }, async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'moirai-deferred-credit-tune-'));
	const ffprobe = path.join(path.dirname(ffmpeg!), 'ffprobe');
	const config = loadConfig({ dataDir: root, logLevel: 'silent', timeZone: 'UTC', guideDays: 1,
		schedulingWorkerCount: 1, playbackEnginePath: engine!, ffprobePath: ffprobe, migrationsDir: path.resolve('drizzle') });
	const database = createDatabase(config.databasePath, config.migrationsDir);
	let release!: () => void;
	const blocked = new Promise<void>(resolve => {
		release = resolve;
	});
	try {
		const { app, services } = await buildApp(config, database.db);
		try {
			await app.ready();
			await services.timelineMaterializer.runNow();
			const source = path.join(root, 'video', 'Artist - Song.mp4');
			await mkdir(path.dirname(source));
			await run(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=24', '-t', '120',
				'-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', source], { timeout: 10_000 });

			const repository = services.repository;
			const library = await repository.createLibrary(libraryCreateSchema.parse({ name: 'Video', typeKey: 'music-videos',
				sourceType: 'on-disk', sourceConfig: { scanRoot: path.dirname(source) }, watcherEnabled: false }));
			const discovery = await discoverOnDisk(library, { probeMedia: (folder, file) => services.mediaProbe.probe(folder, file) });
			await repository.reconcileScan(await repository.beginScan(library.id, 'initial'), discovery.groups, discovery.items, [], true);
			const media = discovery.items[0]!;
			const program = await repository.createProgram(programCreateSchema.parse({ name: 'Music', config: { type: 'content',
				source: { type: 'collection', libraryId: library.id, itemIds: [media.id] }, strategy: { type: 'sequential' } } }));
			const template = (await repository.creditTemplates.list())[0]!;
			const channel = await repository.createChannel(channelCreateSchema.parse({
				number: '1', name: 'Music', video: { width: 160, height: 90, accel: null },
				ffmpegPath: ffmpeg, ffprobePath: ffprobe, subtitlePreferences: { creditsTemplateId: template.id },
			}));
			await repository.setChannelSchedule(channel.id, channelScheduleConfigSchema.parse({ defaultProgramId: program.id }));
			const day = Temporal.Now.plainDateISO('UTC');
			const start = day.toZonedDateTime('UTC').toInstant().toString();
			const horizon = day.add({ days: 2 }).toZonedDateTime('UTC').toInstant().toString();
			const begin = new Date(Math.max(Date.parse(start) + 1, Date.now() - 1_000)).toISOString();
			const end = new Date(Date.parse(begin) + 118_000).toISOString();
			const common = { channelId: channel.id, scheduleLayerId: null, templateId: randomUUID(), slotId: randomUUID(),
				programId: program.id, sourceStartSeconds: 0, title: 'Fixture', truncated: false };
			const parts: TimelineSegment[] = [
				{ ...common, id: randomUUID(), role: 'dead-air', start, finish: begin, mediaItemId: null, playbackPath: null, sourceFinishSeconds: null },
				{ ...common, id: randomUUID(), role: 'primary', start: begin, finish: end, mediaItemId: media.id, playbackPath: source, sourceFinishSeconds: 118 },
				{ ...common, id: randomUUID(), role: 'dead-air', start: end, finish: horizon, mediaItemId: null, playbackPath: null, sourceFinishSeconds: null },
			];
			await repository.commitMaterializedTimeline({
				channelId: channel.id, windowStart: start, windowEnd: horizon, replaceFrom: start, continuationAt: horizon,
				inputFingerprint: 'fixture', committedAt: begin, baseState: [], finalState: [], issues: [],
				segments: parts.map(segment => ({ segment, mediaSnapshot: null, stateDelta: [], continuation: null })),
			});

			const render = credits.renderCreditTemplate;
			let finished = false;
			const gate = vi.spyOn(credits, 'renderCreditTemplate').mockImplementation(async (...args) => {
				await blocked;
				const ass = await render(...args);
				finished = true;
				return ass;
			});
			try {
				const tune = app.inject({ url: '/iptv/channel/1.m3u8', signal: AbortSignal.timeout(40_000) }).then(response => response);
				void tune.catch(() => undefined);
				await vi.waitFor(() => expect(gate).toHaveBeenCalledOnce(), { timeout: 10_000 });
				expect((await tune).statusCode).toBe(200);
				const playlist = await app.inject(`/iptv/session/${channel.id}/live.m3u8`);
				expect(playlist.statusCode).toBe(200);
				const member = playlist.body.split('\n').find(line => line.trim() && !line.startsWith('#'));
				expect(member).toBeTruthy();
				const segment = await app.inject(`/iptv/session/${channel.id}/${member}`);
				expect(segment.statusCode).toBe(200);
				const file = path.join(root, 'delivered.ts');
				await writeFile(file, segment.rawPayload);
				const { stdout } = await run(ffmpeg!, ['-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-frames:v', '1',
					'-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer', timeout: 5_000 });
				expect(stdout[0]).toBeGreaterThan(170);
				expect(stdout[2]).toBeLessThan(100);
				expect(finished).toBe(false);
			}
			finally {
				release();
				gate.mockRestore();
			}
		}
		finally {
			await app.close();
		}
	}
	finally {
		database.close();
		await rm(root, { recursive: true, force: true });
	}
});
