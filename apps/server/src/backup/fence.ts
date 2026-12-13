import type { FastifyContextConfig, FastifyInstance } from 'fastify';

declare module 'fastify' {
	/** Route metadata consumed by the backup mutation fence. */
	interface FastifyContextConfig {
		/** Allow a request that cannot change backed-up data to run during capture. */
		backupReadOnly?: true;
	}
}

/** Backup operations coordinate their own captures and read-only routes never mutate the snapshot. */
function requiresFence(method: string, url: string, config?: FastifyContextConfig): boolean {
	return !config?.backupReadOnly && !['GET', 'HEAD', 'OPTIONS'].includes(method) && !url.startsWith('/api/v1/backups');
}

/**
 * Drain admitted configuration mutations before capturing assets. Live reads and playback delivery
 * continue during capture; maintenance rejects all new work before services release their resources.
 */
export class BackupFence {
	private capturing = false;
	private maintenance = false;
	private active = 0;
	private drained: (() => void) | null = null;

	/** Register lifecycle accounting before route handlers can mutate managed resources. */
	register(app: FastifyInstance): void {
		app.addHook('onRequest', (request, _reply, done) => {
			const route = request.routeOptions.url ?? request.url;
			if (this.maintenance && !route.startsWith('/api/v1/health/')) {
				done(app.httpErrors.serviceUnavailable('Configuration restore is restarting Moirai'));
				return;
			}
			if (this.capturing && requiresFence(request.method, route, request.routeOptions.config)) {
				done(app.httpErrors.serviceUnavailable('A backup is capturing configuration; try again shortly'));
				return;
			}
			done();
		});

		// Response hooks can be skipped after disconnect. Count writes for the handler lifetime,
		// including any work still in progress after the client disappears.
		app.addHook('onRoute', route => {
			if (![route.method].flat().some(method => requiresFence(method, route.url, route.config))) {
				return;
			}

			const handler = route.handler;
			route.handler = async (request, reply) => {
				// Capture or restore may have started while Fastify was parsing the body.
				if (this.maintenance || this.capturing) {
					throw app.httpErrors.serviceUnavailable('Configuration backup or restore in progress; try again shortly');
				}

				this.active += 1;
				try {
					return await handler.call(request.server, request, reply);
				}
				finally {
					this.active -= 1;
					if (!this.active) {
						this.drained?.();
					}
				}
			};
		});
	}

	/** Wait for admitted writes, then hold managed configuration stable until snapshot capture ends. */
	async capture(): Promise<() => void> {
		this.capturing = true;
		if (this.active) {
			await new Promise<void>(resolve => {
				this.drained = resolve;
			});
		}
		this.drained = null;
		return () => {
			this.capturing = false;
		};
	}

	/** Prevent new requests from starting consumers while the application is being replaced. */
	enterMaintenance(): void {
		this.maintenance = true;
	}

	/** Resume the unchanged application when preparation failed before replacement began. */
	leaveMaintenance(): void {
		this.maintenance = false;
	}
}
