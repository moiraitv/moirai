import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { Repository } from '@server/repository/index.js';
import type { MoiraiDatabase } from '@server/db/index.js';
import type { PlayoutReadRequest } from '@server/playback/playout-preparation.js';

type WorkerMessage = { id: number; kind: string; input?: { request?: PlayoutReadRequest } };

const workers = vi.hoisted(() => [] as Array<EventEmitter & { messages: Array<WorkerMessage>; postMessage: (message: WorkerMessage) => void; terminate: () => Promise<number> }>);
vi.mock('node:worker_threads', () => ({ Worker: class extends EventEmitter {
	messages: Array<WorkerMessage> = [];
	constructor() {
		super();
		workers.push(this);
	}
	postMessage(message: WorkerMessage) {
		this.messages.push(message);
	}
	async terminate() {
		return 0;
	}
} }));
import { SchedulingWorkerPool } from '@server/scheduling/worker-pool.js';

afterEach(() => {
	workers.length = 0;
});

function pool(count: number, limit = 8) {
	return new SchedulingWorkerPool(count, limit, {
		db: { $client: { name: '/fixture.sqlite' } } as unknown as MoiraiDatabase,
		repository: { schedulingCatalogRevision: 1 } as unknown as Repository,
	});
}

it('uses the reserved idle worker for playback while materialization is awaiting a commit', async () => {
	const owner = pool(2);
	const materialization = owner.materialize('UTC', async () => {}, () => {});
	const playback = owner.playoutRead({ kind: 'playout-preparation', channelId: 'channel', timeZone: 'UTC', startDate: '2026-10-02', days: 3 }, true);
	const settled = Promise.allSettled([materialization, playback]);
	try {
		expect(workers[0]!.messages[0]?.kind).toBe('materialize');
		expect(workers[1]!.messages[0]?.kind).toBe('playout-read');
	}
	finally {
		await owner.close();
		await settled;
	}
});

it('holds the last worker for a live tune while prewarming the guide', async () => {
	const owner = pool(2);
	const window = { timeZone: 'UTC', startDate: '2026-10-02', days: 1 };
	const warm = owner.warmGuide({ ...window, kind: 'guide', publicUrl: 'http://localhost', snapshot: true });
	const overview = owner.read({ kind: 'overview' });
	const playback = owner.playoutRead({ ...window, kind: 'playout-preparation', channelId: 'channel' }, true);
	const settled = Promise.allSettled([warm, overview, playback]);
	try {
		const warmJob = workers[0]!.messages[0]!;
		expect(warmJob).toMatchObject({ kind: 'read', input: { request: { kind: 'guide' } } });
		expect(workers[1]!.messages).toMatchObject([{ kind: 'playout-read' }]);

		workers[0]!.emit('message', { id: warmJob.id, result: { body: '{}' } });
		expect(workers[0]!.messages[1]).toMatchObject({ kind: 'read', input: { request: { kind: 'overview' } } });
	}
	finally {
		await owner.close();
		await settled;
	}
});

it('dispatches queued playback ahead of guide work when the only worker becomes available', async () => {
	const owner = pool(1);
	const materialization = owner.materialize('UTC', async () => {}, () => {});
	const guide = owner.read({ kind: 'guide', startDate: '2026-10-02', days: 3, timeZone: 'UTC', publicUrl: 'http://localhost' });
	const playback = owner.playoutRead({ kind: 'playout-preparation', channelId: 'channel', timeZone: 'UTC', startDate: '2026-10-02', days: 3 }, true);
	const settled = Promise.allSettled([materialization, guide, playback]);
	try {
		workers[0]!.emit('message', { id: workers[0]!.messages[0]!.id, result: false });
		expect(workers[0]!.messages[1]?.kind).toBe('playout-read');
	}
	finally {
		await owner.close();
		await settled;
	}
});

it('runs a live tune ahead of an earlier periodic preparation', async () => {
	const owner = pool(1);
	const request = { kind: 'playout-preparation' as const, channelId: 'periodic', timeZone: 'UTC', startDate: '2026-10-02', days: 3 };
	const background = owner.materialize('UTC', async () => {}, () => {});
	const periodic = owner.playoutRead(request);
	const live = owner.playoutRead({ ...request, channelId: 'live' }, true);
	const settled = Promise.allSettled([background, periodic, live]);
	try {
		workers[0]!.emit('message', { id: workers[0]!.messages[0]!.id, result: false });
		expect(workers[0]!.messages[1]).toMatchObject({ kind: 'playout-read', input: { request: { channelId: 'live' } } });
	}
	finally {
		await owner.close();
		await settled;
	}
});

it('promotes existing queued periodic work onto the reserved worker without duplicating it', async () => {
	const owner = pool(2);
	const background = owner.materialize('UTC', async () => {}, () => {});
	const periodic = owner.playoutRead({ kind: 'playout-preparation', channelId: 'channel', timeZone: 'UTC', startDate: '2026-10-02', days: 3 });
	const settled = Promise.allSettled([background, periodic]);
	try {
		expect(workers[1]!.messages).toHaveLength(0);
		owner.promotePlayout('channel');
		owner.promotePlayout('channel');
		expect(workers[1]!.messages).toHaveLength(1);
		expect(workers[1]!.messages[0]?.kind).toBe('playout-read');
	}
	finally {
		await owner.close();
		await settled;
	}
});

it('updates the priority seen by a running preparation without issuing another job', async () => {
	const owner = pool(1);
	const request = { kind: 'playout-preparation' as const, channelId: 'channel', timeZone: 'UTC', startDate: '2026-10-02', days: 3 };
	const periodic = owner.playoutRead(request);
	const settled = Promise.allSettled([periodic]);
	try {
		const message = structuredClone(workers[0]!.messages[0]!);
		const priority = message.input?.request?.priority;
		expect(priority).toBeDefined();
		expect(Atomics.load(priority!, 0)).toBe(0);
		owner.promotePlayout('another channel');
		expect(Atomics.load(priority!, 0)).toBe(0);
		owner.promotePlayout(request.channelId);
		expect(Atomics.load(priority!, 0)).toBe(1);
		expect(workers[0]!.messages).toHaveLength(1);
	}
	finally {
		await owner.close();
		await settled;
	}
});

it('reserves bounded live capacity when ordinary admission is full, including a one-entry queue', async () => {
	const owner = pool(1, 1);
	const request = { kind: 'playout-preparation' as const, channelId: 'channel', timeZone: 'UTC', startDate: '2026-10-02', days: 3 };
	const background = owner.materialize('UTC', async () => {}, () => {});
	const live = owner.playoutRead(request, true);
	const settled = Promise.allSettled([background, live]);
	try {
		await expect(owner.playoutRead({ ...request, channelId: 'periodic' })).rejects.toMatchObject({ statusCode: 503 });
		await expect(owner.playoutRead({ ...request, channelId: 'excess' }, true)).rejects.toMatchObject({ statusCode: 503 });
		workers[0]!.emit('message', { id: workers[0]!.messages[0]!.id, result: false });
		expect(workers[0]!.messages[1]?.kind).toBe('playout-read');
	}
	finally {
		await owner.close();
		await settled;
	}
});

it('releases an in-flight marker wait when live preparation is admitted', async () => {
	const owner = pool(2);
	const lookup = vi.fn(async (_demand, waitMs: number, signal?: AbortSignal) => {
		expect(waitMs).toBeGreaterThan(0);
		await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
		return false;
	});
	const materialization = owner.materialize('UTC', async () => {}, () => {}, 1, [], lookup);
	const worker = workers[0]!;
	const job = worker.messages[0]!;
	worker.emit('message', { id: job.id, requestId: 7, waitMs: 1_000, demand: [{ id: 'media', kind: 'intro' }] });
	const live = owner.playoutRead({ kind: 'playout-preparation', channelId: 'channel', timeZone: 'UTC', startDate: '2026-10-02', days: 3 }, true);
	const settled = Promise.allSettled([materialization, live]);
	try {
		await vi.waitFor(() => expect(worker.messages.at(-1)).toMatchObject({ kind: 'marker-result', requestId: 7, changed: false }));
		expect(workers[1]!.messages[0]?.kind).toBe('playout-read');
	}
	finally {
		await owner.close();
		await settled;
	}
});
