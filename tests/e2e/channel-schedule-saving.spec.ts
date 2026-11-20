import { randomUUID } from 'node:crypto';
import { expect, type Locator, test as base } from '@playwright/test';
import { SECONDS_PER_SCHEDULING_DAY } from '@moirai/shared';
import { authenticateAdministrator } from './authentication';

interface AssignmentFixture {
	card: Locator;
	editor: Locator;
	schedulePath: string;
	templateId: string;
	templateName: string;
}

const test = base.extend<{ assignment: AssignmentFixture }>({
	assignment: async ({ page }, use) => {
		const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
		const channelName = 'Channel schedule save fixture';
		const templateName = 'Schedule saving test template';
		const channelResponse = await page.request.post('/api/v1/channels', {
			headers, data: { name: channelName, number: '984' },
		});
		expect(channelResponse.ok()).toBe(true);
		const { id: channelId } = await channelResponse.json() as { id: string };
		let templateId: string | undefined;
		try {
			const slotId = randomUUID();
			const templateResponse = await page.request.post('/api/v1/schedule-templates', {
				headers, data: {
					name: templateName,
					slots: [{ id: slotId, startSeconds: 0, programId: null, filler: { mode: 'disabled' } }],
					boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId,
						targetSeconds: SECONDS_PER_SCHEDULING_DAY, policy: 'hard' }],
				},
			});
			expect(templateResponse.ok()).toBe(true);
			({ id: templateId } = await templateResponse.json() as { id: string });

			await page.goto('/schedules/channels');
			const card = page.locator('article').filter({ hasText: channelName });
			await card.getByRole('link', { name: 'Add Template', exact: true }).click();
			const editor = page.getByRole('dialog', { name: 'Channel schedule editor' });
			await editor.getByLabel('Base template', { exact: true }).selectOption(templateId);
			await use({ card, editor, schedulePath: `/api/v1/channels/${channelId}/schedule`, templateId, templateName });
		}
		finally {
			await page.unrouteAll({ behavior: 'wait' });
			await page.request.delete(`/api/v1/channels/${channelId}`, { headers });
			if (templateId) {
				await page.request.delete(`/api/v1/schedule-templates/${templateId}`, { headers });
			}
		}
	},
});

test('shows the confirmed template on Close while the overview is still refreshing', async ({ page, assignment }) => {
	const { card, editor, schedulePath, templateName } = assignment;
	let releaseSave!: () => void;
	const saveGate = new Promise<void>(resolve => {
		releaseSave = resolve;
	});
	let releaseOverview!: () => void;
	const overviewGate = new Promise<void>(resolve => {
		releaseOverview = resolve;
	});
	let overviewRequested = false;
	await page.route(`**${schedulePath}`, async route => {
		await saveGate;
		await route.continue();
	});
	await page.route('**/api/v1/scheduling/overview', async route => {
		overviewRequested = true;
		await overviewGate;
		await route.continue();
	});
	await page.route('**/api/v1/scheduling/materializations', route =>
		route.fulfill({ status: 503, json: { message: 'Timeline status temporarily unavailable' } }));

	try {
		const savingStatus = editor.getByRole('status').filter({ hasText: 'Saving schedule…' });
		const closeButton = editor.getByRole('button', { name: 'Close channel schedule editor' });
		await editor.getByRole('button', { name: 'Add', exact: true }).click();
		await expect(savingStatus).toBeInViewport();
		await expect(closeButton).toBeDisabled();

		releaseSave();
		await expect.poll(() => overviewRequested).toBe(true);
		await expect(savingStatus).toBeHidden();
		await expect(closeButton).toBeEnabled();
		await closeButton.click();

		await expect(editor).toBeHidden();
		await expect(card.getByText(templateName, { exact: true })).toBeVisible();
		await expect(card.getByRole('link', { name: 'Edit Schedule' })).toBeVisible();
		await expect(card.getByText('No schedule configured')).toBeHidden();
		await expect(page.getByRole('status').filter({ hasText: /timeline status could not be refreshed/ })).toBeVisible();
	}
	finally {
		releaseSave();
		releaseOverview();
	}
});

test('keeps a failed save visible through preview refresh and lets the user retry', async ({ page, assignment }) => {
	const { card, editor, schedulePath, templateId, templateName } = assignment;
	const saveRoute = `**${schedulePath}`;
	await page.route(saveRoute, route =>
		route.fulfill({ status: 503, json: { message: 'Schedule save temporarily unavailable' } }));

	const addButton = editor.getByRole('button', { name: 'Add', exact: true });
	await addButton.click();
	const alert = editor.getByRole('alert').filter({ hasText: 'Schedule save temporarily unavailable' });
	await expect(alert).toBeVisible();
	await expect(editor.getByLabel('Base template', { exact: true })).toHaveValue(templateId);
	expect((await page.request.get(schedulePath)).status()).toBe(404);

	const previewResponse = page.waitForResponse(response =>
		response.url().endsWith('/api/v1/channel-schedule-preview') && response.ok());
	await editor.getByRole('button', { name: 'Refresh Now' }).click();
	await previewResponse;
	await expect(editor.getByRole('button', { name: 'Refresh Now' })).toBeEnabled();
	await expect(alert).toBeVisible();

	await page.unroute(saveRoute);
	await addButton.click();
	await editor.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(card.getByText(templateName, { exact: true })).toBeVisible();
});
