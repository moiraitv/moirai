import { createServer } from 'node:http';
import { once } from 'node:events';
import { networkInterfaces } from 'node:os';
import { expect, it } from 'vitest';
import { externalResolverCreateSchema } from '@moirai/shared';
import { ExternalResolverRuntime } from '@server/media/external-resolver-runtime.js';

const publicOrigin = 'https://media.example.com';

function resolver(script: string, origins: { publicOrigins?: string[]; lanOrigins?: string[] } = {}) {
	return externalResolverCreateSchema.parse({ name: 'Fixture', enabled: true, script, publicOrigins: [publicOrigin], lanOrigins: [], ...origins });
}

it('returns only bounded JSON values from the sandbox and denies host APIs', async () => {
	const runtime = new ExternalResolverRuntime();
	try {
		const result = await runtime.run(resolver(`async function resolve(inputUrl) {
			if (typeof process !== 'undefined' || typeof require !== 'undefined'
				|| typeof fetch !== 'undefined' || typeof Deno !== 'undefined') {
				throw Error('unexpected host API');
			}
			return { url: inputUrl, expiresAt: Date.now() + 60000 };
		}`), new URL(`${publicOrigin}/index.m3u8`));
		expect(result.url.origin).toBe(publicOrigin);
		expect(result.expiresAt).toBeGreaterThan(Date.now());
	}
	finally {
		runtime.close();
	}
});

it.each([
	['loop', 'while (true) {}'],
	['memory', 'const buffers = []; for (;;) { buffers.push(new Uint8Array(1024 * 1024)); }'],
	['module', 'await import("node:fs");'],
])('fails closed when a resolver exceeds its %s limits', async (_name, body) => {
	const runtime = new ExternalResolverRuntime();
	try {
		await expect(runtime.run(resolver(`async function resolve() { ${body} }`), new URL(publicOrigin))).rejects.toThrow('External resolver');
		await expect(runtime.run(resolver('function resolve(inputUrl) { return { url: inputUrl }; }'), new URL(publicOrigin))).resolves.toMatchObject({ expiresAt: null });
	}
	finally {
		runtime.close();
	}
}, 9_000);

const host = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))?.address;

it.skipIf(!host)('uses brokered HTTP for exact LAN origins and rejects unapproved and reserved requests', async () => {
	let calls = 0;
	const server = createServer((_request, response) => {
		calls += 1;
		response.end(JSON.stringify({ suffix: '/index.m3u8' }));
	});
	server.listen(0, host);
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Missing fixture port');
	}
	const origin = `http://${host}:${address.port}`;
	const input = new URL(`${origin}/metadata`);
	const runtime = new ExternalResolverRuntime();
	try {
		const script = `async function resolve(inputUrl) {
			const reply = await http.get(inputUrl);
			return { url: ${JSON.stringify(origin)} + JSON.parse(reply.text).suffix };
		}`;
		await expect(runtime.run(resolver(script), input)).rejects.toThrow();
		expect(calls).toBe(0);
		await expect(runtime.run(resolver(script, { lanOrigins: [origin] }), input)).resolves.toMatchObject({ expiresAt: null, url: { pathname: '/index.m3u8' } });
		expect(calls).toBe(1);
		await expect(runtime.run(resolver(script, { lanOrigins: ['http://127.0.0.1'] }), new URL('http://127.0.0.1'))).rejects.toThrow();
	}
	finally {
		runtime.close();
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
});

it('invokes only the optional availability hook and accepts strict boolean results', async () => {
	const runtime = new ExternalResolverRuntime();
	const input = new URL(publicOrigin);
	const resolve = 'function resolve() { throw Error("unexpected resolution"); }';
	const check = (body: string) => runtime.availability(resolver(resolve + body), input, new AbortController().signal);
	try {
		await expect(check('')).resolves.toBeUndefined();
		await expect(check('/* checkAvailability */')).resolves.toBeUndefined();
		await expect(check('async function checkAvailability(url) { return url === "https://media.example.com/"; }')).resolves.toBe(true);
		await expect(check('function checkAvailability() { return false; }')).resolves.toBe(false);
		await expect(check('function checkAvailability() { return "0"; }')).resolves.toBeNull();
		await expect(check('function checkAvailability() { return null; }')).resolves.toBeNull();
	}
	finally {
		runtime.close();
	}
}, 12_000);
