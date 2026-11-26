import { WeatherRasters } from '@server/graphics/weather-rasters.js';
import { expect, it, vi } from 'vitest';

it('shares a pending poster and keeps posters independent of motion eviction', async () => {
	const rasters = new WeatherRasters();
	const signal = new AbortController().signal;
	const poster = Buffer.alloc(1024);
	const render = vi.fn(async () => poster);
	try {
		const first = rasters.request('poster', 'panel', signal, render);
		expect(rasters.request('poster', 'panel', signal, render)).toBe(first);
		expect(await first).toBe(poster);
		expect(render).toHaveBeenCalledOnce();

		const motion = Buffer.alloc(16 * 1024 * 1024);
		await rasters.request('motion', 'one', signal, async () => motion);
		await rasters.request('motion', 'two', signal, async () => motion);
		expect(rasters.get('motion', 'one')).toBeUndefined();
		expect(rasters.get('motion', 'two')).toBe(motion);
		expect(rasters.get('poster', 'panel')).toBe(poster);

		const oversized = Buffer.alloc(9 * 1024 * 1024);
		expect(await rasters.request('poster', 'large', signal, async () => oversized)).toBe(oversized);
		expect(rasters.get('poster', 'large')).toBeUndefined();
		expect(rasters.get('poster', 'panel')).toBe(poster);
	}
	finally {
		rasters.close();
	}
});

it('reserves poster admission and drops a queued render after its last viewer disconnects', async () => {
	const rasters = new WeatherRasters();
	const signal = new AbortController().signal;
	const viewer = new AbortController();
	const otherViewer = new AbortController();
	let release!: (png: Buffer) => void;
	const gate = new Promise<Buffer>(resolve => {
		release = resolve;
	});
	const active = Array.from({ length: 4 }, (_, index) => rasters.request('motion', String(index), signal, () => gate));
	const render = vi.fn(async () => Buffer.from('poster'));
	try {
		expect(active.every(Boolean)).toBe(true);
		expect(rasters.request('motion', 'overflow', signal, render)).toBeUndefined();
		active.push(rasters.request('poster', 'first', signal, () => gate), rasters.request('poster', 'second', signal, () => gate));
		const disconnected = rasters.request('poster', 'abandoned', viewer.signal, render);
		expect(rasters.request('poster', 'abandoned', otherViewer.signal, render)).toBe(disconnected);
		viewer.abort();
		otherViewer.abort();
		const queued = Array.from({ length: 8 }, (_, index) => rasters.request('poster', 'waiting-' + index, signal, render));
		expect(queued.every(Boolean)).toBe(true);
		expect(rasters.request('poster', 'overflow', signal, render)).toBeUndefined();
		expect(await disconnected).toBeUndefined();
		expect(render).not.toHaveBeenCalled();

		release(Buffer.from('frame'));
		await Promise.all([...active, ...queued]);
		expect(render).toHaveBeenCalledTimes(queued.length);
	}
	finally {
		release(Buffer.from('frame'));
		rasters.close();
	}
});

it('releases a failed render so a later viewer can try again', async () => {
	const rasters = new WeatherRasters();
	const signal = new AbortController().signal;
	const png = Buffer.from('frame');
	try {
		expect(await rasters.request('poster', 'panel', signal, async () => {
			throw new Error('raster failed');
		})).toBeUndefined();
		expect(await rasters.request('poster', 'panel', signal, async () => png)).toBe(png);
	}
	finally {
		rasters.close();
	}
});

it('protects live posters from speculative eviction and shares a speculative job with a tune', async () => {
	const rasters = new WeatherRasters();
	const signal = new AbortController().signal;
	const live = Buffer.alloc(5 * 1024 * 1024);
	const trim = Buffer.alloc(3 * 1024 * 1024);
	try {
		await rasters.request('poster', 'live', signal, async () => live);
		await rasters.prefetch('too large', signal, async () => Buffer.alloc(4 * 1024 * 1024));
		expect(rasters.hasPoster('too large')).toBe(false);
		expect(rasters.get('poster', 'live')).toBe(live);

		const abandoned = new AbortController();
		const warmed = rasters.prefetch('matches tune', abandoned.signal, async () => trim);
		const fallback = vi.fn(async () => trim);
		expect(rasters.request('poster', 'matches tune', signal, fallback)).toBe(warmed);
		abandoned.abort();
		expect(await warmed).toBe(trim);
		rasters.discardPrefetched(new Set());
		expect(rasters.get('poster', 'matches tune')).toBe(trim);
		expect(rasters.get('poster', 'live')).toBe(live);
		expect(fallback).not.toHaveBeenCalled();
	}
	finally {
		rasters.close();
	}
});

it('admits a cold poster while an unrelated background raster is still running', async () => {
	const rasters = new WeatherRasters();
	const signal = new AbortController().signal;
	const png = Buffer.from('poster');
	let release!: (value: Buffer) => void;
	const gate = new Promise<Buffer>(resolve => {
		release = resolve;
	});
	try {
		const previous = rasters.prefetch('background', signal, () => gate);
		expect(previous).toBeDefined();
		expect(rasters.prefetch('extra', signal, async () => png)).toBeUndefined();
		const motion = Array.from({ length: 3 }, (_, index) => rasters.request('motion', String(index), signal, () => gate));
		expect(motion.every(Boolean)).toBe(true);
		expect(rasters.request('motion', 'overflow', signal, async () => png)).toBeUndefined();
		const tuning = ['cold tune', 'another tune'].map(key => rasters.request('poster', key, signal, async () => png));
		expect(await Promise.all(tuning)).toEqual([png, png]);
		expect(rasters.hasPoster('background')).toBe(false);
		release(png);
		expect(await previous).toBe(png);
		await Promise.all(motion);
	}
	finally {
		release(png);
		rasters.close();
	}
});

it('wakes blocked prefetch after artwork releases its slot while admitting cold posters immediately', async () => {
	const available = vi.fn();
	const rasters = new WeatherRasters(available);
	const signal = new AbortController().signal;
	const png = Buffer.from('poster');
	let release!: () => void;
	const decode = new Promise<void>(resolve => {
		release = resolve;
	});
	try {
		const warming = rasters.prefetchArtwork(() => decode);
		expect(warming).toBeDefined();
		expect(rasters.prefetch('speculative', signal, async () => png)).toBeUndefined();
		expect(await rasters.request('poster', 'live', signal, async () => png)).toBe(png);
		expect(available).not.toHaveBeenCalled();

		release();
		await warming;
		expect(available).toHaveBeenCalledOnce();
		expect(await rasters.prefetch('speculative', signal, async () => png)).toBe(png);
		expect(available).toHaveBeenCalledOnce();
	}
	finally {
		release();
		rasters.close();
	}
});
