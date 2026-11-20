import { lookup } from 'node:dns/promises';
import { request } from 'node:http';
import { EXTERNAL_MEDIA_NETWORK_TIMEOUT_MS, openExternalMedia } from '@server/media/external-media-http.js';
import { expect, it, vi } from 'vitest';

vi.mock('node:dns/promises', { spy: true });
vi.mock('node:http', { spy: true });

it.each(['caller', 'connection budget'] as const)('stops waiting for HLS DNS when cancelled by the %s', async source => {
	vi.useFakeTimers();
	const controller = new AbortController();
	let failLookup!: (reason: Error) => void;
	const pendingLookup = new Promise<never>((_resolve, reject) => {
		failLookup = reject;
	});
	const dns = vi.mocked(lookup).mockReturnValue(pendingLookup);
	const transport = vi.mocked(request);
	transport.mockClear();
	try {
		const url = new URL('http://broadcast.example/live.m3u8');
		const pending = openExternalMedia(url, null, controller.signal);
		expect(dns).toHaveBeenCalledWith(url.hostname, { all: true });
		const aborted = new Error('Fixture request cancelled');
		const outcome = source === 'caller' ? expect(pending).rejects.toBe(aborted)
			: expect(pending).rejects.toThrow('Source connection timed out');
		if (source === 'caller') {
			controller.abort(aborted);
		}
		else {
			await vi.advanceTimersByTimeAsync(EXTERNAL_MEDIA_NETWORK_TIMEOUT_MS);
		}
		await outcome;

		// A late DNS failure is handled after the request has already finished.
		failLookup(new Error('Fixture lookup failed'));
		await Promise.resolve();
		expect(transport).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	}
	finally {
		controller.abort();
		dns.mockRestore();
		vi.useRealTimers();
	}
});
