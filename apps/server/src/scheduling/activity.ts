/** Channel work observed across the scheduling worker boundary. */
export interface ScheduleChannelActivity {
	channelId: string;
	phase: 'generating' | 'complete' | 'failed' | 'cancelled';
}

/** Observe admitted schedule passes and channel operations without directing execution. */
export type ScheduleActivity = (update: ScheduleChannelActivity
	| { phase: 'waiting' | 'checking' | 'failed' | 'ended' }) => void;
