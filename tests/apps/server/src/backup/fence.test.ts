import { request } from 'node:http';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import { expect, it } from 'vitest';
import { BackupFence } from '@server/backup/fence.js';

it('drains admitted mutations, rejects new writes, and keeps delivery reads available during capture', async () => {
	const app = Fastify();
	await app.register(sensible);
	const fence = new BackupFence();
	fence.register(app);
	let release!: () => void;
	let started!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve; 
	});
	const admission = new Promise<void>(resolve => {
		started = resolve; 
	});
	app.post('/write', async () => {
		started();
		await gate;
		return {};
	});
	app.get('/segment.ts', async () => Buffer.from('delivered media'));
	await app.ready();
	const writing = app.inject({ method: 'POST', url: '/write' }).then(response => response);
	try {
		await admission;
		let captured = false;
		const capturing = fence.capture().then(unlock => {
			captured = true;
			return unlock; 
		});
		expect((await app.inject({ method: 'POST', url: '/write' })).statusCode).toBe(503);
		expect((await app.inject('/segment.ts')).body).toBe('delivered media');
		expect(captured).toBe(false);
		release();
		await writing;
		(await capturing)();
		expect(captured).toBe(true);
	}
	finally {
		release();
		await writing;
		await app.close();
	}
});

it('captures while a read-only preview POST is pending and admits previews during capture', async () => {
	const app = Fastify();
	await app.register(sensible);
	const fence = new BackupFence();
	fence.register(app);
	let signalStarted!: () => void;
	let finishPreview!: () => void;
	const started = new Promise<void>(resolve => {
		signalStarted = resolve;
	});
	const pending = new Promise<void>(resolve => {
		finishPreview = resolve;
	});
	app.post('/preview', { config: { backupReadOnly: true } }, async () => {
		signalStarted();
		await pending;
		return {};
	});
	app.post('/write', async () => ({}));
	const preview = app.inject({ method: 'POST', url: '/preview' }).then(response => response);
	await started;
	const capture = fence.capture();
	try {
		await expect(Promise.race([capture, Promise.resolve(null)])).resolves.toBeTypeOf('function');
		expect((await app.inject({ method: 'POST', url: '/write' })).statusCode).toBe(503);
		finishPreview();
		expect((await preview).statusCode).toBe(200);
		expect((await app.inject({ method: 'POST', url: '/preview' })).statusCode).toBe(200);
	}
	finally {
		finishPreview();
		await preview;
		(await capture)();
		await app.close();
	}
});

it('matches encoded backup routes by their registered template and rejects delivery during maintenance', async () => {
	const app = Fastify();
	await app.register(sensible);
	const fence = new BackupFence();
	fence.register(app);
	app.post('/api/v1/backups', async () => {
		const release = await fence.capture();
		release();
		return {};
	});
	app.get('/segment.ts', async () => Buffer.from('media'));
	app.get('/api/v1/health/live', async () => ({ status: 'ok' }));
	try {
		expect((await app.inject({ method: 'POST', url: '/api/v1/%62ackups' })).statusCode).toBe(200);
		fence.enterMaintenance();
		expect((await app.inject('/segment.ts')).statusCode).toBe(503);
		expect((await app.inject('/api/v1/health/live')).statusCode).toBe(200);
		fence.leaveMaintenance();
		expect((await app.inject('/segment.ts')).statusCode).toBe(200);
	}
	finally {
		await app.close();
	}
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => {
		resolve = done;
	});
	return { promise, resolve };
}

it.each([false, true])('drains a disconnected write only after its handler finishes (explicit reply %s)', async explicit => {
	const app = Fastify();
	await app.register(sensible);
	const fence = new BackupFence();
	fence.register(app);
	const started = deferred();
	const closed = deferred();
	const finish = deferred();
	app.post('/write', async (_request, reply) => {
		reply.raw.once('close', () => closed.resolve());
		started.resolve();
		await finish.promise;
		return explicit ? reply.send({}) : {};
	});
	const address = await app.listen({ host: '127.0.0.1', port: 0 });
	const client = request(address + '/write', { method: 'POST', headers: { 'content-type': 'application/json' } });
	client.on('error', () => {});
	try {
		client.end('{}');
		await started.promise;
		client.destroy();
		await closed.promise;
		const capture = fence.capture();
		await expect(Promise.race([capture, Promise.resolve(null)])).resolves.toBeNull();
		finish.resolve();
		const unlock = await capture;
		unlock();
		expect((await app.inject({ method: 'POST', url: '/write' })).statusCode).toBe(200);
	}
	finally {
		client.destroy();
		finish.resolve();
		await app.close();
	}
});
