import { randomUUID } from 'node:crypto';
import { expect, type WebSocketRoute } from '@playwright/test';
import { LIVE_EVENT_PROTOCOL_VERSION, type LiveEvent } from '@moirai/shared';
import type { BackgroundActivitySnapshot } from '@moirai/shared/api-contracts';
import { authenticateAdministrator } from '../authentication';
import { documentationNow, test } from './fixture';

test('shows live background work and refreshes recent outcomes after reconnect', async ({ page, documentationServer }) => {
	const csrf = await authenticateAdministrator(page);
	const headers = { 'X-Moirai-CSRF': csrf };
	const library = await page.request.post('/api/v1/libraries', {
		headers,
		data: { name: 'Films', typeKey: 'movies', sourceType: 'on-disk', sourceConfig: { scanRoot: documentationServer.directory }, watcherEnabled: false },
	});
	expect(library.ok()).toBe(true);
	const { id: libraryId } = await library.json();
	const channel = await page.request.post('/api/v1/channels', { headers, data: { name: 'Evening Movies', number: '12' } });
	expect(channel.ok()).toBe(true);
	const { id: channelId } = await channel.json();

	const item = { id: randomUUID(), libraryId, title: 'The Feature' };
	const scanId = randomUUID();
	const scheduleId = randomUUID();
	let snapshot: BackgroundActivitySnapshot = {
		scans: [{ id: scanId, libraryId, progress: { phase: 'processing', processedCount: 4, totalCount: 10 } }],
		schedules: [{ id: scheduleId, channelId, phase: 'generating' }],
		markers: { active: { phase: 'detect-credits', item }, queuedCount: 3 },
		recent: [],
	};
	let allowFirstRead!: () => void;
	const firstRead = new Promise<void>(resolve => {
		allowFirstRead = resolve;
	});
	let unavailable = false;
	await page.route('**/api/v1/system/background-activity', async route => {
		await firstRead;
		await route.fulfill(unavailable ? { status: 503, json: {} } : { json: snapshot });
	});

	const sockets: WebSocketRoute[] = [];
	await page.routeWebSocket('**/api/v1/events', socket => {
		sockets.push(socket);
	});
	const send = (socket: WebSocketRoute, event: Pick<Extract<LiveEvent, { type: 'system.ready' }>, 'type' | 'data'>
		| Pick<Extract<LiveEvent, { type: 'background-activity.changed' }>, 'type' | 'data'>): void => {
		socket.send(JSON.stringify({
			protocolVersion: LIVE_EVENT_PROTOCOL_VERSION, eventId: randomUUID(),
			occurredAt: documentationNow.toISOString(), ...event,
		}));
	};

	await page.goto('/');
	const panel = page.getByRole('region', { name: 'Background activity' });
	try {
		await expect(panel.getByText('Loading background activity…')).toBeVisible();
		await expect(panel.getByText('No background work in progress.')).toHaveCount(0);
	}
	finally {
		allowFirstRead();
	}
	await expect(panel.getByRole('progressbar', { name: 'Sync progress for Films' })).toHaveAttribute('value', '4');
	await expect(panel.getByRole('link', { name: 'Films' })).toHaveAttribute('href', `/libraries/${libraryId}`);
	await expect(panel.getByRole('link', { name: 'Evening Movies' })).toHaveAttribute('href', `/schedules/channels/${channelId}`);
	await expect(panel.getByRole('link', { name: item.title })).toHaveAttribute('href', `/libraries/${libraryId}/items/${item.id}`);
	await expect(panel.getByText('3 items queued')).toBeVisible();
	await expect.poll(() => sockets.length).toBe(1);

	const finishedAt = documentationNow.toISOString();
	snapshot = {
		scans: [], schedules: [], markers: null,
		recent: [
			{ kind: 'marker-checks', finishedAt, counts: { complete: 12, failed: 1, cancelled: 0 } },
			{ kind: 'schedule', id: scheduleId, channelId, finishedAt, outcome: 'failed' },
			{ kind: 'scan', id: scanId, libraryId, finishedAt, outcome: 'complete' },
			...Array.from({ length: 3 }, () => ({
				kind: 'marker-refresh' as const, id: randomUUID(), item, finishedAt, outcome: 'complete' as const,
			})),
		],
	};
	send(sockets[0]!, { type: 'background-activity.changed', data: {} });
	await expect(panel.getByText('No background work in progress.')).toBeVisible();
	await expect(panel.getByText('12 completed · 1 failed')).toBeVisible();
	await expect(panel.getByText('Schedule generation · Failed')).toBeVisible();
	await expect(panel.getByRole('listitem')).toHaveCount(5);
	await panel.getByRole('button', { name: 'Show all' }).click();
	await expect(panel.getByRole('listitem')).toHaveCount(6);

	unavailable = true;
	send(sockets[0]!, { type: 'background-activity.changed', data: {} });
	await expect(panel.getByRole('button', { name: 'Retry activity' })).toBeVisible();
	await expect(panel.getByText('Automatic marker checks')).toBeVisible();

	unavailable = false;
	snapshot = { scans: [], schedules: [], markers: null, recent: [] };
	await sockets[0]!.close({ code: 1013 });
	await expect.poll(() => sockets.length).toBe(2);
	send(sockets[1]!, { type: 'system.ready', data: { connectionId: randomUUID() } });
	await expect(panel.getByText('No recent activity.')).toBeVisible();
	await expect(panel.getByRole('button', { name: 'Retry activity' })).toHaveCount(0);
});
