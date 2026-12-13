import { setTimeout as delay } from 'node:timers/promises';
import { ETV_HLS_SEGMENT_MS } from '@moirai/ersatztv-contract';
import { CHANNEL_STARTUP_SEGMENTS } from '@moirai/shared';

/** Allow Next to work ahead and leave one segment beyond the channel's startup buffer. */
export function canvasReadAheadMs(readySegmentCount: number = CHANNEL_STARTUP_SEGMENTS.default): number {
	return Math.max(30_000, (readySegmentCount + 1) * ETV_HLS_SEGMENT_MS);
}

/** Spend only the lead left after previously buffered items, always allowing the opening frame. */
export function remainingCanvasLeadMs(start: number, readAheadMs = canvasReadAheadMs()): number {
	return Math.max(0, readAheadMs - Math.max(0, start - Date.now()));
}

/** Pace even tiny APNG hold packets against elapsed time, cancelling when the reader leaves. */
export async function waitForCanvasFrame(deadline: number, signal: AbortSignal): Promise<void> {
	for (let remaining = deadline - performance.now(); remaining > 0; remaining = deadline - performance.now()) {
		await delay(remaining, undefined, { signal });
	}
}
