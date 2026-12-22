import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Channel, PlaybackSessionAcceleration } from '@moirai/shared';
import type { PlaybackClientTracker } from './session-observability.js';

/** Runtime state owned for one child process. */
export interface ActiveSession {
	channel: Channel;
	generation: string;
	sourceDiagnosticsEnabled: boolean;
	liveExternalMedia: boolean;
	recoverAfterStartupTimeout?: boolean;
	subtitleMode: Channel['subtitleMode'];
	child: ChildProcessWithoutNullStreams;
	clients: PlaybackClientTracker;
	acceleration: PlaybackSessionAcceleration;
	completedPlayout?: number;
	lastRtspSegment?: string;
	configDigest: string;
	idleTimeoutSeconds: number;
	lastActivityMs: number;
	startedAt: string;
	state: 'starting' | 'ready' | 'stale' | 'stopping';
	staleOnReady?: boolean;
	ready: Promise<void>;
	resolveReady: () => void;
	rejectReady: (error: Error) => void;
}

/** Last failed start retained for operator diagnostics. */
export interface FailedSession {
	channel: Channel;
	startedAt: string;
	error: string;
	acceleration: PlaybackSessionAcceleration;
}

/** Describe an authored acceleration before an Automatic worker pipeline has been observed. */
export function pendingAcceleration(channel: Channel): PlaybackSessionAcceleration {
	return channel.video.accel === 'automatic'
		? 'pending'
		: channel.video.accel ?? 'none';
}
