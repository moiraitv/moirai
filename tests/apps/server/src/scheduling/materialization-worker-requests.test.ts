import { expect, it, vi } from 'vitest';
import { MaterializationWorkerRequests } from '@server/scheduling/materialization-worker-requests.js';
import type { MarkerDemand } from '@server/scheduling/marker-spans.js';
import type { MaterializationWrite } from '@server/scheduling/materialization-writes.js';

const demand: MarkerDemand[] = [{ id: 'media', kind: 'credits' }];
const write: MaterializationWrite = { kind: 'failed', channelId: 'channel', message: 'Failed', failedAt: '2026-11-29T00:00:00Z' };

it('rejects pending and new requests after their pass closes', async () => {
	const send = vi.fn();
	const requests = new MaterializationWorkerRequests(1, send);
	const markers = expect(requests.requestMarkers(demand, 100)).rejects.toThrow('Scheduling materialization pass ended');
	const failedWrite = expect(requests.write(write)).rejects.toThrow('Scheduling materialization pass ended');
	requests.close();

	await markers;
	await failedWrite;
	await expect(requests.requestMarkers(demand, 100)).rejects.toThrow('Scheduling materialization pass ended');
	await expect(requests.write(write)).rejects.toThrow('Scheduling materialization pass ended');
	expect(send).toHaveBeenCalledTimes(2);
});

it('matches marker and write replies to the pass that sent the request', async () => {
	const send = vi.fn();
	const requests = new MaterializationWorkerRequests(2, send);
	const markers = requests.requestMarkers(demand, 100);
	const pendingWrite = requests.write(write);
	try {
		const [{ requestId }] = send.mock.calls[0]!;
		const [{ writeId }] = send.mock.calls[1]!;
		requests.markerResult(1, requestId, false);
		requests.writeResult(1, writeId, new Error('Previous pass failed'));
		requests.markerResult(2, requestId, true);
		requests.writeResult(2, writeId);
		await expect(markers).resolves.toBe(true);
		await expect(pendingWrite).resolves.toBeUndefined();
	}
	finally {
		requests.close();
	}
});
