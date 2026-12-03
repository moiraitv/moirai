import type { MarkerDemand } from './marker-spans.js';
import type { MaterializationWrite } from './materialization-writes.js';

/** Requests sent by one worker pass to the application owner. */
type MaterializationRequest = { id: number; writeId: number; write: MaterializationWrite }
	| { id: number; requestId: number; demand: MarkerDemand[]; waitMs: number };

/** Settle one request from either the application reply or the end of its pass. */
interface PendingReply<T> {
	resolve: (result: T) => void;
	reject: (error: Error) => void;
}

/**
 * Own the callbacks for one worker materialization pass. Closing releases detached channel
 * preparation and prevents it from issuing more requests after the worker is available again.
 */
export class MaterializationWorkerRequests {
	private nextId = 0;
	private closed = false;
	private readonly markers = new Map<number, PendingReply<boolean>>();
	private readonly writes = new Map<number, PendingReply<void>>();

	constructor(readonly id: number, private readonly send: (request: MaterializationRequest) => void) {}

	/** Request optional marker preparation while this pass is active. */
	async requestMarkers(demand: MarkerDemand[], waitMs: number): Promise<boolean> {
		if (this.closed) {
			throw new Error('Scheduling materialization pass ended');
		}

		const requestId = this.nextId++;
		return new Promise((resolve, reject) => {
			this.markers.set(requestId, { resolve, reject });
			this.send({ id: this.id, requestId, demand, waitMs });
		});
	}

	/** Send a durable write and wait for the application owner's acknowledgement. */
	async write(write: MaterializationWrite): Promise<void> {
		if (this.closed) {
			throw new Error('Scheduling materialization pass ended');
		}

		const writeId = this.nextId++;
		return new Promise((resolve, reject) => {
			this.writes.set(writeId, { resolve, reject });
			this.send({ id: this.id, writeId, write });
		});
	}

	/** Apply a marker reply only to the pass that requested it. */
	markerResult(id: number, requestId: number, changed: boolean): void {
		if (id === this.id) {
			this.markers.get(requestId)?.resolve(changed);
			this.markers.delete(requestId);
		}
	}

	/** Apply a write acknowledgement only to the pass that sent the write. */
	writeResult(id: number, writeId: number, error?: Error): void {
		if (id !== this.id) {
			return;
		}

		const pending = this.writes.get(writeId);
		this.writes.delete(writeId);
		if (error) {
			pending?.reject(error);
		}
		else {
			pending?.resolve();
		}
	}

	/** Stop issuing requests and settle any detached preparation as the pass ends. */
	close(): void {
		this.closed = true;
		const ended = new Error('Scheduling materialization pass ended');
		for (const { reject } of this.markers.values()) {
			reject(ended);
		}
		this.markers.clear();
		for (const { reject } of this.writes.values()) {
			reject(ended);
		}
		this.writes.clear();
	}
}
