import { resourceEditor } from './resource-editor';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { authenticateAdministrator } from './authentication';
import { DIRECT_EXTERNAL_RESOLVER, type ExternalResolver } from '@moirai/shared';

test('duplicates a custom resolver as a separate record with its saved settings', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const settings = {
		name: 'Camera resolver ' + randomUUID(), enabled: false,
		script: 'function resolve(inputUrl) {\n\treturn { url: inputUrl };\n}',
		publicOrigins: ['https://camera.example.com'], lanOrigins: ['http://camera.example:8080'],
	};
	const response = await page.request.post('/api/v1/external-resolvers', { headers, data: settings });
	expect(response.ok()).toBe(true);
	const source = await response.json() as ExternalResolver;
	let copy: ExternalResolver | undefined;
	try {
		await page.goto('/playback/external-resolvers');
		const card = page.locator('article').filter({ has: page.getByRole('heading', { name: source.name, exact: true }) });
		await card.getByRole('button', { name: 'Duplicate', exact: true }).click();
		const editor = resourceEditor(page, 'external resolver');
		const copyName = `${source.name} copy`;
		await expect(editor.getByLabel('Name', { exact: true })).toHaveValue(copyName);
		await expect(editor.getByLabel('JavaScript')).toHaveValue(settings.script);
		await expect(editor.getByLabel('Allowed public origins')).toHaveValue(settings.publicOrigins[0]!);
		await expect(editor.getByLabel('Allowed LAN origins')).toHaveValue(settings.lanOrigins[0]!);
		await expect(editor.getByRole('checkbox', { name: 'Enabled' })).not.toBeChecked();
		await expect(editor.getByRole('button', { name: 'Reset' })).toBeDisabled();

		const saved = page.waitForResponse(res => new URL(res.url()).pathname === '/api/v1/external-resolvers' && res.request().method() === 'POST');
		await editor.getByRole('button', { name: 'Add', exact: true }).click();
		const savedResponse = await saved;
		expect(savedResponse.ok()).toBe(true);
		copy = await savedResponse.json() as ExternalResolver;
		expect(copy).toMatchObject({ ...settings, name: copyName, isBuiltin: false });
		expect(copy.id).not.toBe(source.id);
		await editor.getByRole('button', { name: 'Close', exact: true }).click();
		await expect(card).toBeVisible();
		await expect(page.getByRole('heading', { name: copyName, exact: true })).toBeVisible();
	}
	finally {
		if (copy && copy.id !== source.id) {
			await page.request.delete(`/api/v1/external-resolvers/${copy.id}`, { headers });
		}
		await page.request.delete(`/api/v1/external-resolvers/${source.id}`, { headers });
	}
});

test('opens an editable copy from the built-in resolver view and restores collection focus', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/playback/external-resolvers');
	const builtin = page.locator('article').filter({ has: page.getByRole('heading', { name: DIRECT_EXTERNAL_RESOLVER.name, exact: true }) });
	const view = builtin.getByRole('button', { name: 'View', exact: true });
	await view.click();
	const editor = resourceEditor(page, 'external resolver');
	await expect(editor.getByLabel('JavaScript')).not.toBeEditable();
	await editor.getByRole('button', { name: 'Duplicate', exact: true }).click();
	const name = editor.getByLabel('Name', { exact: true });
	await expect(name).toHaveValue(`${DIRECT_EXTERNAL_RESOLVER.name} copy`);
	await expect(name).toBeFocused();
	await expect(editor.getByLabel('JavaScript')).toBeEditable();
	await expect(editor.getByLabel('JavaScript')).toHaveValue(DIRECT_EXTERNAL_RESOLVER.script);
	await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
	await editor.getByRole('button', { name: 'Close external resolver' }).click();
	await expect(editor).toHaveCount(0);
	await expect(view).toBeFocused();
});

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

test('shows disabled resolver health in Status and Programs without exposing the URL in the health response', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const name = 'Offline pier ' + randomUUID();
	const resolver = await page.request.post('/api/v1/external-resolvers', { headers, data: {
		name, enabled: false, script: 'function resolve(url) { return { url }; }',
		publicOrigins: ['https://camera.example.com'], lanOrigins: [],
	} });
	expect(resolver.ok()).toBe(true);
	const { id: resolverId } = await resolver.json();
	let programId: string | undefined;
	try {
		const program = await page.request.post('/api/v1/programs', { headers, data: {
			name, config: { type: 'external-media', sourceType: 'hls-live', resolverId },
			sourceUrl: 'https://camera.example.com/live.m3u8?private=do-not-show',
		} });
		expect(program.ok()).toBe(true);
		programId = (await program.json()).id;
		const health = await page.request.get('/api/v1/programs/external-media/health');
		expect(health.ok()).toBe(true);
		expect(await health.text()).not.toContain('do-not-show');
		await page.goto('/');
		const row = page.getByRole('link').filter({ hasText: name });
		await expect(row).toContainText('disabled');
		await row.click();
		await expect(page.locator('.program-inspector')).toContainText('Resolver disabled');
		await expect(page.locator('.program-management-identity').filter({ hasText: name })).toContainText('disabled');
	}
	finally {
		if (programId) {
			await page.request.delete('/api/v1/programs/' + programId, { headers });
		}
		await page.request.delete('/api/v1/external-resolvers/' + resolverId, { headers });
	}
});

test('hides expired health on Status and in an open Program without hiding the Program', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const name = 'Harbor ' + randomUUID();
	const program = await page.request.post('/api/v1/programs', { headers, data: {
		name, config: { type: 'external-media', sourceType: 'hls-live' }, sourceUrl: 'https://camera.example.com/live.m3u8',
	} });
	expect(program.ok()).toBe(true);
	const programId = (await program.json()).id;
	try {
		const endpoint = '/api/v1/programs/external-media/health';
		const response = await page.request.get(endpoint);
		const unknown = (await response.json()).find((item: { programId: string }) => item.programId === programId);
		expect(unknown).toMatchObject({ state: 'unknown', checkedAt: null });
		const available = { ...unknown, state: 'available', checkedAt: Date.now(), lastAvailableAt: Date.now() };
		let snapshot = [unknown];
		await page.clock.install();
		await page.route('**' + endpoint, route => route.fulfill({ json: snapshot }));
		await page.goto('/');
		const row = page.getByRole('link').filter({ hasText: name });
		await expect(page.getByRole('heading', { name: 'No recent source health' })).toBeVisible();
		await expect(row).toHaveCount(0);
		snapshot = [];
		await page.clock.fastForward(16_000);
		await expect(page.getByRole('heading', { name: 'No external sources' })).toBeVisible();
		snapshot = [available];
		await page.clock.fastForward(16_000);
		await expect(row).toContainText('available');
		await row.click();

		const identity = page.locator('.program-management-identity').filter({ hasText: name });
		const inspector = page.locator('.program-inspector');
		await expect(identity).toHaveAccessibleDescription('available');
		await expect(inspector.getByRole('heading', { name: 'Last known source health' })).toBeVisible();
		snapshot = [unknown];
		await page.clock.fastForward(16_000);
		await expect(identity).toHaveAccessibleDescription('ready');
		await expect(identity.locator('.status-pill')).toHaveCount(0);
		await expect(identity).not.toContainText(/unknown|checking status|no status data/i);
		await expect(inspector).toContainText(name);
		await expect(inspector).not.toContainText(/unknown|last known source health|loading source health|last checked/i);
	}
	finally {
		await page.request.delete('/api/v1/programs/' + programId, { headers });
	}
});
