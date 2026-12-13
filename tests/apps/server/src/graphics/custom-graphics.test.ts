import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { customGraphicsConfigSchema, customGraphicsInterval, sampleGraphicsContext, type CustomGraphicsConfig } from '@moirai/shared';
import { applyNextMigration, applyPendingMigrations, readMigrationJournal } from '@server/db/migrations.js';
import type { MoiraiDatabase } from '@server/db/index.js';
import { CustomGraphicsRefreshes, customGraphicsHorizon, type CustomGraphicsTarget } from '@server/graphics/custom-refresh.js';
import { renderCustomGraphics } from '@server/graphics/custom-runtime.js';
import { CustomGraphicsError } from '@server/repository/custom-graphics.js';
import { Repository } from '@server/repository/index.js';
import { weatherAppearance } from '@server/weather/demand.js';

const config: CustomGraphicsConfig = {
	name: 'Scoreboard', endpoint: null, refresh: { mode: 'interval', seconds: customGraphicsInterval.min }, onFailure: 'hide',
	script: `function render(context, response) {
		const color = context.channel.number === '12' && JSON.parse(response.text).value === 2 ? 'red' : 'green';
		return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 8">'
			+ '<rect x="4" width="8" height="8" fill="' + color + '"/></svg>';
	}`,
};

it('renders from sandbox context and response text and retains transparent pixels', async () => {
	const png = await renderCustomGraphics({ ...config }, {
		...sampleGraphicsContext, channel: { name: 'Sample', number: '12' },
	}, { status: 200, text: '{"value":2}' }, 0, 'UTC', AbortSignal.timeout(5_000));
	const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
	expect(info).toMatchObject({ width: 16, height: 8, channels: 4 });
	expect([...data.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
	expect([...data.subarray(4 * 4, 4 * 5)]).toEqual([255, 0, 0, 255]);
});

it.each([
	['2026-03-08T09:59:00Z', '01:59 PST'],
	['2026-03-08T10:00:00Z', '03:00 PDT'],
])('provides the broadcast refresh time across a daylight-saving change at %s', async (instant, label) => {
	const timeZone = 'America/Los_Angeles';
	const refreshAt = Date.parse(instant);
	const script = `function render(context) {
		const color = context.refreshAt === ${refreshAt} && context.timeZone === ${JSON.stringify(timeZone)}
			&& context.refreshLocalTime === ${JSON.stringify(label)} ? 'green' : 'red';
		return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1" fill="' + color + '"/></svg>';
	}`;
	const png = await renderCustomGraphics({ ...config, script }, sampleGraphicsContext, null, refreshAt, timeZone, AbortSignal.timeout(5_000));
	expect([...await sharp(png).raw().toBuffer()]).toEqual([0, 128, 0, 255]);
});

it.each([
	'<script>void 0</script>',
	'<image href="https://example.com/snapshot"/>',
	'<rect width="10" height="10" fill="url(https://example.com/paint)"/>',
	'<rect width="10" height="10" onclick="void 0"/>',
	'<foreignObject width="10" height="10"/>',
	'<style>rect { fill: red }</style>',
	'<animate attributeName="width" from="1" to="10"/>',
])('rejects active or nonlocal SVG markup %s before rasterization', async markup => {
	const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">' + markup + '</svg>';
	await expect(renderCustomGraphics(
		{ ...config, script: 'function render() { return ' + JSON.stringify(svg) + '; }' },
		sampleGraphicsContext,
		null,
		0,
		'UTC',
		AbortSignal.timeout(5_000),
	)).rejects.toThrow(/static SVG/);
});

it('interrupts runaway JavaScript and enforces endpoint admission on drafts', async () => {
	await expect(renderCustomGraphics(
		{ ...config, script: 'function render() { while (true) {} }' },
		sampleGraphicsContext,
		null,
		0,
		'UTC',
		AbortSignal.timeout(5_000),
	)).rejects.toBeInstanceOf(CustomGraphicsError);
	for (const url of ['http://example.com', 'https://user:secret@example.com', 'https://127.0.0.1/data']) {
		expect(customGraphicsConfigSchema.safeParse({ ...config, endpoint: { url, allowLan: false, requiresHeaders: false } }).success).toBe(false);
	}
	expect(customGraphicsConfigSchema.safeParse({ ...config, endpoint: {
		url: 'http://192.168.1.10/data', allowLan: true, requiresHeaders: false,
	} }).success).toBe(true);
});

function target(channelId: string, customLayerId: string, start: number, timing: CustomGraphicsTarget['layer']['timing'] = { mode: 'always' }): CustomGraphicsTarget {
	return {
		channelId, contextKey: channelId, start, finish: start + 15 * 60_000, cursor: start,
		context: { ...sampleGraphicsContext, channel: { name: channelId, number: '12' } },
		layer: { id: randomUUID(), kind: 'custom', customLayerId, timing, anchor: 'top_left',
			width: 30, height: 15, opacity: 100, horizontalMargin: 0, verticalMargin: 0, withinSource: false },
	};
}

async function tick(refreshes: CustomGraphicsRefreshes): Promise<void> {
	refreshes.update();
	await new Promise<void>(resolve => setImmediate(resolve));
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => {
		resolve = done;
	});
	return { promise, resolve };
}

it('parks Custom Layer refreshes and wakes at the prewarm horizon and authored interval', async () => {
	const start = 1_000_000;
	const horizon = customGraphicsHorizon();
	const period = customGraphicsInterval.min * 1_000;
	const id = randomUUID();
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config, credentials: null } };
	vi.useFakeTimers();
	vi.setSystemTime(start);
	const render = vi.fn(async () => Buffer.from('image'));
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, undefined, Date.now, undefined, render);
	try {
		expect(vi.getTimerCount()).toBe(0);
		const placement = target('idle', id, start + 2 * horizon);
		const release = refreshes.watch(placement);
		await vi.advanceTimersByTimeAsync(horizon - 1);
		expect(render).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(render).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(period - 1);
		expect(render).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(render).toHaveBeenCalledTimes(2);
		release();
		expect(vi.getTimerCount()).toBe(0);
	}
	finally {
		refreshes.close();
		vi.useRealTimers();
	}
});

it('resumes Custom Layer prewarming after a tune and admits another idle job when a slot frees', async () => {
	const start = 1_000_000;
	const id = randomUUID();
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config, credentials: null } };
	const firstImage = deferred<Buffer>();
	const render = vi.fn<typeof renderCustomGraphics>(async () => Buffer.from('image')).mockImplementationOnce(() => firstImage.promise);
	let canStart = false;
	vi.useFakeTimers();
	vi.setSystemTime(start);
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => canStart, Date.now, undefined, render);
	try {
		refreshes.watch({ ...target('first', id, start), idle: true });
		refreshes.watch({ ...target('second', id, start), idle: true });
		await vi.advanceTimersByTimeAsync(customGraphicsHorizon());
		expect(render).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		canStart = true;
		refreshes.wake();
		await vi.advanceTimersByTimeAsync(1);
		expect(render).toHaveBeenCalledTimes(1);
		firstImage.resolve(Buffer.from('first'));
		await vi.advanceTimersByTimeAsync(2);
		expect(render).toHaveBeenCalledTimes(2);
	}
	finally {
		refreshes.close();
		vi.useRealTimers();
	}
});

it.each(['hide', 'last-known'] as const)('shares endpoint reads across distinct contexts and recovers after interval failure with %s', async onFailure => {
	const id = randomUUID();
	const start = 1_000_000;
	let now = start;
	const period = customGraphicsInterval.min * 1_000;
	let failing = false;
	const endpoint = { url: 'https://example.com/data', allowLan: false, requiresHeaders: false };
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, endpoint, onFailure }, credentials: null } };
	const fetch = vi.fn(async () => {
		if (failing) {
			throw new CustomGraphicsError('The endpoint was unavailable.');
		}
		return { status: 200, text: String(now) };
	});
	const render = vi.fn<typeof renderCustomGraphics>(async (_draft, context, response) => Buffer.from(context.channel.name + ':' + response?.text));
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => now, fetch, render);
	const first = target('First', id, start);
	const second = target('Second', id, start);
	try {
		refreshes.watch(first);
		refreshes.watch({ ...first });
		refreshes.watch(second);
		const firstImage = () => refreshes.image(first, weatherAppearance(first, now)!)?.png.toString();
		await tick(refreshes);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(render).toHaveBeenCalledTimes(2);
		expect(firstImage()).toBe('First:' + start);
		expect(refreshes.image(second, weatherAppearance(second, now)!)?.png.toString()).toBe('Second:' + start);

		failing = true;
		now += period;
		await tick(refreshes);
		expect(firstImage()).toBe(onFailure === 'last-known' ? 'First:' + start : undefined);
		expect(refreshes.issue('First')).toContain('could not refresh');
		now = start + period + 121_000;
		await tick(refreshes);
		expect(firstImage()).toBeUndefined();

		failing = false;
		now += period;
		await tick(refreshes);
		expect(firstImage()).toBe('First:' + now);
		expect(refreshes.issue('First')).toBeUndefined();
	}
	finally {
		refreshes.close();
	}
});

it.each(['endpoint', 'render'] as const)('keeps the idle image available to a tune during a delayed %s refresh', async delayed => {
	const id = randomUUID();
	const start = 1_000_000;
	let now = start;
	const endpoint = { url: 'https://example.com/data', allowLan: false, requiresHeaders: false };
	let definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, endpoint }, credentials: null } };
	const response = { status: 200, text: 'report' };
	const provider = deferred<typeof response>();
	const pixels = deferred<Buffer>();
	const fetch = vi.fn(async () => now > start && delayed === 'endpoint' ? provider.promise : response);
	const render = vi.fn<typeof renderCustomGraphics>(async (_draft, _context, _response, at) =>
		at === start ? Buffer.from('first') : delayed === 'render' ? pixels.promise : Buffer.from('replacement'));
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => now, fetch, render);
	const idle = { ...target('One', id, start), idle: true as const };
	const live = target('One', id, start);
	try {
		const unwatch = refreshes.watch(idle);
		await tick(refreshes);
		const first = refreshes.image(idle, weatherAppearance(idle, now)!);
		expect(first?.png.toString()).toBe('first');

		now += customGraphicsInterval.min * 1_000;
		await tick(refreshes);
		expect(fetch).toHaveBeenCalledTimes(2);
		refreshes.watch(live);
		const appearance = weatherAppearance(live, now)!;
		const pending = refreshes.prepareOpening(live, appearance);
		expect(pending).toBeDefined();
		expect(refreshes.image(live, appearance)).toBe(first);
		unwatch();

		provider.resolve(response);
		pixels.resolve(Buffer.from('replacement'));
		await pending;
		const replacement = refreshes.image(live, appearance)!;
		expect(replacement.png.toString()).toBe('replacement');
		expect(refreshes.fallback(live, appearance, replacement)).toBe(first);
		expect(refreshes.fallback(live, appearance, replacement, true)).toBeUndefined();
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(render).toHaveBeenCalledTimes(2);
		expect(refreshes.image({ ...live, contextKey: 'next program' }, appearance)).toBeUndefined();
		definition.controller.abort();
		definition = { ...definition, version: 2, controller: new AbortController() };
		expect(refreshes.image(live, appearance)).toBeUndefined();
	}
	finally {
		provider.resolve(response);
		pixels.resolve(Buffer.from('replacement'));
		refreshes.close();
	}
});

it('holds a prior appearance that opened during a refresh and gives the next slot its own image', async () => {
	const id = randomUUID();
	const start = 1_000_000;
	let now = start;
	const frequency = 60_000;
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, refresh: { mode: 'appearance' as const } }, credentials: null } };
	const second = deferred<Buffer>();
	const render = vi.fn<typeof renderCustomGraphics>(async (_draft, _context, _response, at) =>
		at === start + frequency ? second.promise : Buffer.from(String(at)));
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => now, async () => null, render);
	const placement = target('One', id, start, { mode: 'periodic', clock: 'content', frequency, phase: 0, fade: 0, hold: 20_000 });
	try {
		const idle = { ...placement, idle: true as const };
		refreshes.watch(idle);
		await tick(refreshes);
		const first = refreshes.image(placement, weatherAppearance(placement, now)!)!;
		now += frequency;
		placement.cursor = now;
		refreshes.watch(placement);
		const appearance = weatherAppearance(placement, now)!;
		const pending = refreshes.prepareOpening(placement, appearance);
		expect(pending).toBeDefined();
		expect(refreshes.image(placement, appearance)).toBe(first);
		refreshes.hold(placement, appearance, first);
		second.resolve(Buffer.from('second'));
		await pending;
		expect(refreshes.image({ ...placement }, appearance)).toBe(first);
		now += frequency;
		placement.cursor = now;
		await tick(refreshes);
		const next = weatherAppearance(placement, now)!;
		const current = refreshes.image(placement, next)!;
		expect(current.png.toString()).toBe(String(now));
		expect(refreshes.hold(placement, next, current)).toBe(current);
		expect(refreshes.hold(placement, next, first)).toBe(current);
		expect(render.mock.calls.filter(([, , , at]) => at === start + frequency)).toHaveLength(1);
	}
	finally {
		second.resolve(Buffer.from('second'));
		refreshes.close();
	}
});

it('keeps both live generations under cache pressure by reclaiming idle results', async () => {
	const id = randomUUID();
	const start = 1_000_000;
	let now = start;
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config, credentials: null } };
	const pixels = Buffer.alloc(8 * 1024 * 1024);
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => now, async () => null, async () => pixels);
	const live = target('Live', id, start);
	const beforeTune = { ...live, idle: true as const };
	const idle = Array.from({ length: 6 }, (_, index) => ({ ...target('Idle ' + index, id, start), idle: true as const }));
	try {
		refreshes.watch(beforeTune);
		await tick(refreshes);
		const appearance = weatherAppearance(live, now)!;
		const first = refreshes.image(live, appearance);
		expect(first).toBeDefined();
		for (const placement of idle) {
			refreshes.watch(placement);
			await tick(refreshes);
		}
		const warmed = idle.filter(placement => refreshes.image(placement, appearance));
		expect(warmed.length).toBeGreaterThan(0);
		expect(warmed.length).toBeLessThan(idle.length);

		now += customGraphicsInterval.min * 1_000;
		const pending = refreshes.prepareOpening(beforeTune, appearance);
		expect(pending).toBeDefined();
		refreshes.watch(live);
		expect(refreshes.prepareOpening(live, appearance)).toBe(pending);
		await pending;
		const replacement = refreshes.image(live, appearance)!;
		expect(replacement).not.toBe(first);
		expect(refreshes.fallback(live, appearance, replacement)).toBe(first);
		expect(warmed.some(placement => !refreshes.image(placement, appearance))).toBe(true);
	}
	finally {
		refreshes.close();
	}
});

it('renders once per original visible appearance and reuses the image across a mid-appearance join', async () => {
	const id = randomUUID();
	const start = 1_000_000;
	let now = start;
	const interval = 90_000;
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, refresh: { mode: 'appearance' as const } }, credentials: null } };
	const fetch = vi.fn(async () => null);
	const render = vi.fn<typeof renderCustomGraphics>(async (_config, _context, _response, at) => Buffer.from(String(at)));
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => now, fetch, render);
	const placement = target('One', id, start, { mode: 'periodic', clock: 'content', frequency: interval, phase: 0, fade: 1_000, hold: 12_000 });
	try {
		refreshes.watch(placement);
		await tick(refreshes);
		now += 6_000;
		const resumed = { ...placement, cursor: now };
		refreshes.watch(resumed);
		await tick(refreshes);
		expect(refreshes.image(resumed, weatherAppearance(resumed, now)!)?.png.toString()).toBe(String(start));
		expect(render).toHaveBeenCalledTimes(1);
		now = start + interval;
		await tick(refreshes);
		expect(refreshes.image(placement, weatherAppearance(placement, now)!)?.png.toString()).toBe(String(now));
		expect(render).toHaveBeenCalledTimes(2);
		expect(fetch).not.toHaveBeenCalled();
	}
	finally {
		refreshes.close();
	}
});

it('prepares intermediate periodic appearances in order while the encoder is ahead', async () => {
	const id = randomUUID();
	const start = 1_000_000;
	const frequency = 10_000;
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, refresh: { mode: 'appearance' as const } }, credentials: null } };
	const render = vi.fn<typeof renderCustomGraphics>(async (_config, _context, _response, at) => Buffer.from(String(at)));
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => start, async () => null, render);
	const placement = target('One', id, start, { mode: 'periodic', clock: 'content', frequency, phase: 0, fade: 500, hold: 2_000 });
	placement.cursor = start + 3 * frequency;
	try {
		refreshes.watch(placement);
		await tick(refreshes);
		await tick(refreshes);
		expect(render.mock.calls.map(([, , , at]) => at - start)).toEqual([0, frequency, 2 * frequency, 3 * frequency]);
	}
	finally {
		refreshes.close();
	}
});

it.each([false, true])('settles dense Custom Layer demand and admits later appearances as time advances (idle %s)', async idle => {
	const id = randomUUID();
	const start = 1_000_000;
	let now = start;
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, refresh: { mode: 'appearance' as const } }, credentials: null } };
	const renders: string[] = [];
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => now, async () => null, async (_, context, response, at) => {
		renders.push(context.channel.name + ':' + at);
		return Buffer.from(String(at));
	});
	const placements = ['One', 'Two', 'Three'].map(name => target(
		name,
		id,
		start,
		{ mode: 'periodic', clock: 'content', frequency: 1000, phase: 0, fade: 100, hold: 300 },
	));
	try {
		for (const placement of placements) {
			delete placement.cursor;
			if (idle) {
				placement.idle = true;
			}
			refreshes.watch(placement);
		}
		for (let i = 0; i < 150; i++) {
			await tick(refreshes);
		}
		expect(renders).toHaveLength(128);
		expect(new Set(renders).size).toBe(renders.length);
		for (const placement of placements) {
			const near = weatherAppearance(placement, start + 30_000)!;
			expect(refreshes.image(placement, near)?.png.toString()).toBe(String(near.start));
		}

		now += 45_000;
		for (let i = 0; i < 6; i++) {
			await tick(refreshes);
		}
		for (const placement of placements) {
			expect(refreshes.image(placement, weatherAppearance(placement, now)!)?.png.toString()).toBe(String(now));
		}
	}
	finally {
		refreshes.close();
	}
});

it('defers large upcoming images until their bytes fit without rerendering nearer appearances', async () => {
	const id = randomUUID();
	const start = 1_000_000;
	let now = start;
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, refresh: { mode: 'appearance' as const } }, credentials: null } };
	const pixels = Buffer.alloc(8 * 1024 * 1024);
	const render = vi.fn<typeof renderCustomGraphics>(async () => pixels);
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => now, async () => null, render);
	const placement = target('One', id, start, { mode: 'periodic', clock: 'content', frequency: 1000, phase: 0, fade: 100, hold: 300 });
	delete placement.cursor;
	try {
		refreshes.watch(placement);
		for (let i = 0; i < 10; i++) {
			await tick(refreshes);
		}
		const attempts = render.mock.calls.map(([, , , at]) => at);
		expect(new Set(attempts).size).toBe(attempts.length);
		const near = weatherAppearance(placement, start + 3000)!;
		const deferred = weatherAppearance(placement, start + 4000)!;
		expect(refreshes.image(placement, near)?.at).toBe(start);
		expect(refreshes.image(placement, deferred)).toBe(refreshes.image(placement, near));

		now += 2000;
		await tick(refreshes);
		expect(refreshes.image(placement, deferred)?.at).toBe(now);
		expect(refreshes.image(placement, near)?.at).toBe(start);
	}
	finally {
		refreshes.close();
	}
});

it('holds the first successful image while other appearances churn the cache', async () => {
	const id = randomUUID();
	const start = 1_000_000;
	const frequency = 2_000;
	let now = start;
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, refresh: { mode: 'appearance' as const } }, credentials: null } };
	const render = vi.fn<typeof renderCustomGraphics>(async () => Buffer.from('image'));
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => now, async () => null, render);
	const held = target('Held', id, start);
	const periodic = target('Periodic', id, start, { mode: 'periodic', clock: 'content', frequency, phase: 0, fade: 500, hold: 1_000 });
	try {
		delete held.cursor;
		delete periodic.cursor;
		refreshes.watch(held);
		refreshes.watch(periodic);
		await tick(refreshes);
		const initial = refreshes.image(held, weatherAppearance(held, now)!)?.id;
		for (let index = 1; index <= 150; index++) {
			now = start + index * frequency;
			await tick(refreshes);
		}
		expect(initial).toBeDefined();
		expect(refreshes.image(held, weatherAppearance(held, now)!)?.id).toBe(initial);
		expect(render.mock.calls.filter(([, context]) => context === held.context)).toHaveLength(1);
		expect(render.mock.calls.filter(([, context]) => context === periodic.context).length).toBeGreaterThanOrEqual(150);
	}
	finally {
		refreshes.close();
	}
});

it('keeps a matching prior image using the placement’s own appearance timing', async () => {
	const id = randomUUID();
	const start = 1_000_000;
	const frequency = 10_000;
	const definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, refresh: { mode: 'appearance' as const }, onFailure: 'last-known' as const }, credentials: null } };
	const render = vi.fn<typeof renderCustomGraphics>(async (_config, _context, _response, at) => {
		if (at > start) {
			throw new CustomGraphicsError('Image unavailable');
		}
		return Buffer.from('first image');
	});
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => start, async () => null, render);
	const held = target('Shared', id, start);
	const periodic = target('Shared', id, start, { mode: 'periodic', clock: 'content', frequency, phase: 0, fade: 500, hold: 2_000 });
	try {
		refreshes.watch(held);
		refreshes.watch(periodic);
		await tick(refreshes);
		expect(refreshes.image(periodic, weatherAppearance(periodic, start + frequency)!)?.png.toString()).toBe('first image');
		expect(render.mock.calls.map(([, , , at]) => at)).toContain(start + frequency);
	}
	finally {
		refreshes.close();
	}
});

it('releases cached endpoint responses when their definition is superseded', async () => {
	const id = randomUUID();
	const start = 1_000_000;
	const endpoint = { url: 'https://example.com/data', allowLan: false, requiresHeaders: false };
	let definition = { version: 1, controller: new AbortController(),
		record: { id, nameKey: 'scoreboard', config: { ...config, endpoint }, credentials: null } };
	const fetch = vi.fn(async () => ({ status: 200, text: 'image' }));
	const render = vi.fn<typeof renderCustomGraphics>(async (_config, _context, response) => Buffer.from(response!.text));
	const refreshes = new CustomGraphicsRefreshes({ get: () => definition, timeZone: 'UTC' }, () => true, () => start, fetch, render);
	const placement = target('One', id, start);
	try {
		refreshes.watch(placement);
		for (let version = 1; version <= 65; version++) {
			definition.controller.abort();
			definition = { ...definition, version, controller: new AbortController() };
			await tick(refreshes);
		}
		expect(fetch).toHaveBeenCalledTimes(65);
		expect(refreshes.image(placement, weatherAppearance(placement, start)!)?.png.toString()).toBe('image');
	}
	finally {
		refreshes.close();
	}
});

it('migrates a real previous schema, preserves its presets, and validates reusable references', () => {
	const sqlite = new Database(':memory:');
	try {
		const migrations = path.resolve('drizzle');
		const journal = readMigrationJournal(migrations);
		const customGraphics = journal.findIndex(entry => entry.tag === '0053_custom_graphics_layers');
		for (let index = 0; index < customGraphics; index++) {
			applyNextMigration(sqlite, migrations);
		}
		const original = randomUUID();
		sqlite.prepare('INSERT INTO graphics_presets (id, name, name_key, yaml) VALUES (?, ?, ?, ?)').run(original, 'Existing', 'existing', 'version: 1\nlayers: []');
		expect(applyPendingMigrations(sqlite, migrations).currentTag).toBeUndefined();
		const repository = new Repository(drizzle(sqlite) as MoiraiDatabase);
		expect(repository.graphics.get(original)?.yaml).toBe('version: 1\nlayers: []');

		const custom = repository.customGraphics.save({ config });
		expect(() => repository.customGraphics.save({ config: { ...config, name: config.name.toUpperCase() } })).toThrow(/name already exists/);
		const layer = target('One', custom, 0).layer;
		const first = repository.graphics.save({ name: 'First', yaml: 'version: 1\nlayers: ' + JSON.stringify([layer]) });
		const second = repository.graphics.save({ name: 'Second', yaml: 'version: 1\nlayers: ' + JSON.stringify([{ ...layer, width: 50 }]) });
		expect(() => repository.customGraphics.delete(custom)).toThrow(/First, Second/);
		expect(() => repository.graphics.save({ name: 'Missing', yaml: 'version: 1\nlayers: ' + JSON.stringify([{ ...layer, customLayerId: randomUUID() }]) })).toThrow(/missing Custom Layer/);
		repository.graphics.delete(first.id);
		repository.graphics.delete(second.id);
		repository.customGraphics.delete(custom);
		expect(repository.customGraphics.all()).toEqual([]);
	}
	finally {
		sqlite.close();
	}
});
