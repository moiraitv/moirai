import { resourceEditor } from './resource-editor';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { authenticateAdministrator } from './authentication';

test('names the saved resolver in the delete confirmation after a draft rename', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const savedName = 'Saved resolver ' + randomUUID();
	const response = await page.request.post('/api/v1/external-resolvers', { headers, data: {
		name: savedName, enabled: true, script: 'function resolve(url) { return { url }; }',
		publicOrigins: ['https://camera.example.com'], lanOrigins: [],
	} });
	expect(response.ok()).toBe(true);
	const { id } = await response.json() as { id: string };
	try {
		await page.goto('/playback/external-resolvers');
		await page.locator('article').filter({ has: page.getByRole('heading', { name: savedName, exact: true }) })
			.getByRole('button', { name: 'Edit', exact: true }).click();
		const editor = resourceEditor(page, 'external resolver');
		const name = editor.getByRole('textbox', { name: 'Name', exact: true });
		await name.fill('Unsaved name');
		await editor.getByRole('button', { name: 'Delete External Resolver', exact: true }).click();
		const confirmation = page.getByRole('alertdialog', { name: 'Delete External Resolver?' });
		await expect(confirmation).toContainText(savedName);
		await confirmation.getByRole('button', { name: 'Cancel' }).click();
		await expect(name).toHaveValue('Unsaved name');
	}
	finally {
		await page.request.delete(`/api/v1/external-resolvers/${id}`, { headers });
	}
});

test('confirms resolver saves and keeps a rejected deletion visible without a success toast', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const resolverName = 'Camera resolver ' + randomUUID();
	const renamed = 'Renamed ' + resolverName;
	const response = await page.request.post('/api/v1/external-resolvers', { headers, data: {
		name: resolverName, enabled: true, script: 'function resolve(url) { return { url }; }',
		publicOrigins: ['https://camera.example.com'], lanOrigins: [],
	} });
	expect(response.ok()).toBe(true);
	const { id: resolverId } = await response.json() as { id: string };
	let programId: string | undefined;
	try {
		const program = await page.request.post('/api/v1/programs', { headers, data: {
			name: resolverName, config: { type: 'external-media', sourceType: 'hls-live', resolverId },
			sourceUrl: 'https://camera.example.com/live.m3u8',
		} });
		expect(program.ok()).toBe(true);
		({ id: programId } = await program.json() as { id: string });

		await page.goto('/playback/external-resolvers');
		const card = page.locator('article').filter({ has: page.getByRole('heading', { name: resolverName, exact: true }) });
		await card.getByRole('button', { name: 'Edit', exact: true }).click();
		const editor = resourceEditor(page, 'external resolver');
		const name = editor.getByRole('textbox', { name: 'Name', exact: true });
		const notice = editor.getByRole('status').filter({ hasText: 'External Resolver saved.' });
		await name.fill(renamed);
		await editor.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(notice).toBeVisible();
		await notice.getByRole('button', { name: 'Dismiss notification' }).click();

		const deleteButton = editor.getByRole('button', { name: 'Delete External Resolver', exact: true });
		await deleteButton.click();
		await page.getByRole('alertdialog').getByRole('button', { name: 'Delete External Resolver', exact: true }).click();
		await expect(editor.getByRole('alert')).toContainText(resolverName);
		await expect(deleteButton).toBeEnabled();
		await expect(notice).toHaveCount(0);
		await expect(name).toHaveValue(renamed);
	}
	finally {
		if (programId) {
			await page.request.delete(`/api/v1/programs/${programId}`, { headers });
		}
		await page.request.delete(`/api/v1/external-resolvers/${resolverId}`, { headers });
	}
});
