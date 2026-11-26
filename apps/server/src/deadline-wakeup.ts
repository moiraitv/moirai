/** Run at the next absolute deadline, with no timer when there is no work. */
export class DeadlineWakeup {
	private timer: NodeJS.Timeout | undefined;
	private at = Infinity;

	constructor(private readonly run: () => void, private readonly now = Date.now) {}

	/** Replace the current deadline, or park the timer at infinity. */
	schedule(at: number): void {
		if (this.at === at) {
			return;
		}
		clearTimeout(this.timer);
		this.at = at;
		this.timer = Number.isFinite(at) ? setTimeout(() => {
			this.at = Infinity;
			this.timer = undefined;
			if (this.now() < at) {
				this.schedule(at);
			}
			else {
				this.run();
			}
		}, Math.max(1, Math.min(at - this.now(), 2_147_483_647))).unref() : undefined;
	}

	/** Wake sooner when new work arrives, coalescing events in the same turn. */
	sooner(at = this.now()): void {
		if (at < this.at) {
			this.schedule(at);
		}
	}
}
