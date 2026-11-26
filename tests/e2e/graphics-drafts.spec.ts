import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { graphicsExampleIds } from '@moirai/shared';
import { authenticateAdministrator } from './authentication';
import { resourceEditor } from './resource-editor';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

const script = 'function render() { return \'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 12"><rect width="20" height="12" fill="lime"/></svg>\'; }';

async function createLayer(page: Page, headers: Record<string, string>, name: string) {
	const response = await page.request.post('/api/v1/graphics/custom-layers', { headers, data: { config: {
		name, script, endpoint: null, refresh: { mode: 'appearance' }, onFailure: 'hide',
	} } });
	expect(response.ok(), await response.text()).toBe(true);
	return await response.json() as { id: string };
}

test('recovers new, duplicated, and saved Graphics Preset drafts and restores footer help focus', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const occupied = await page.request.post('/api/v1/graphics/presets', {
		headers, data: { name: 'Corner Watermark COPY', yaml: 'version: 1\nlayers: []' },
	});
	expect(occupied.ok(), await occupied.text()).toBe(true);
	const editor = resourceEditor(page, 'graphics preset');
	const name = editor.getByRole('textbox', { name: 'Name', exact: true });
	const suffix = randomUUID().slice(0, 8);
	const newName = 'New graphics draft ' + suffix;
	await page.goto('/graphics/new');
	await expect(name).toBeFocused();
	await name.fill(newName);
	await page.reload();
	await expect(name).toHaveValue(newName);

	await editor.getByRole('button', { name: 'Close graphics preset', exact: true }).click();
	await expect(page).toHaveURL('/graphics');
	const example = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Corner Watermark', exact: true }) });
	await example.getByRole('button', { name: 'Preview', exact: true }).click();
	const help = editor.getByRole('button', { name: 'Help with Graphics Presets', exact: true });
	await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
	await help.click();
	await page.getByRole('button', { name: 'Close help', exact: true }).click();
	await expect(help).toBeFocused();
	await editor.getByRole('button', { name: 'Duplicate', exact: true }).click();
	await expect(page).toHaveURL('/graphics/new?duplicate=' + graphicsExampleIds[0]);
	await expect(name).toHaveValue('Corner Watermark copy 2');
	await name.fill('Duplicate graphics draft ' + suffix);
	await page.reload();
	await expect(name).toHaveValue('Duplicate graphics draft ' + suffix);
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/u);
	await page.reload();
	await expect(name).toHaveValue('Duplicate graphics draft ' + suffix);
	await expect(name).not.toBeFocused();
	await name.fill('Revised graphics draft ' + suffix);
	await page.reload();
	await expect(name).toHaveValue('Revised graphics draft ' + suffix);
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
});

test('recovers addressable Custom Layer drafts without retaining request fields', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const suffix = randomUUID().slice(0, 8);
	const sourceName = 'Layer to duplicate ' + suffix;
	const source = await createLayer(page, { 'x-moirai-csrf': csrf }, sourceName);
	const editor = resourceEditor(page, 'custom layer');
	const name = editor.getByRole('textbox', { name: 'Name', exact: true });
	const endpoint = editor.getByRole('textbox', { name: 'Endpoint URL (optional)' });
	const header = editor.getByRole('textbox', { name: 'Request headers (JSON)' });
	await page.goto('/graphics/custom-layers/new');
	await expect(name).toBeFocused();
	await name.fill('New layer draft ' + suffix);
	await page.reload();
	await expect(name).toHaveValue('New layer draft ' + suffix);
	await editor.getByRole('button', { name: 'Close Custom Layer', exact: true }).click();
	await expect(page).toHaveURL('/graphics/custom-layers');
	await page.getByRole('button', { name: 'Duplicate ' + sourceName, exact: true }).click();
	await expect(page).toHaveURL('/graphics/custom-layers/new?duplicate=' + source.id);

	const copy = 'Recovered copy ' + suffix;
	await name.fill(copy);
	await endpoint.fill('https://provider.invalid/endpoint?token=fixture-private-url');
	await header.fill('{"Authorization":"fixture-private-header"}');
	await editor.getByRole('button', { name: 'Close Custom Layer', exact: true }).click();
	const confirm = page.getByRole('alertdialog');
	await expect(confirm.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
	await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(page).toHaveURL('/graphics/custom-layers/new?duplicate=' + source.id);
	const drafts = await page.evaluate(() => Object.entries(localStorage)
		.filter(([key]) => key.includes(':custom-graphics:')));
	expect(JSON.stringify(drafts)).toContain(copy);
	expect(JSON.stringify(drafts)).not.toMatch(/fixture-private-(url|header)/u);
	page.once('dialog', async dialog => {
		expect(dialog.type()).toBe('beforeunload');
		await dialog.accept();
	});
	await page.reload();
	await expect(name).toHaveValue(copy);
	await expect(endpoint).toHaveValue('');
	await expect(editor.getByText(/Re-enter the endpoint URL and request headers/u)).toBeVisible();
	await expect(editor.getByRole('button', { name: 'Test Layer' })).toBeDisabled();
	const add = editor.getByRole('button', { name: 'Add', exact: true });
	await expect(add).toBeDisabled();
	await editor.getByRole('button', { name: 'Use original URL and headers' }).click();
	await add.click();
	await expect(page).toHaveURL(/\/graphics\/custom-layers\/[\da-f-]{36}$/u);
	await page.reload();
	await expect(name).toHaveValue(copy);
	await expect(name).not.toBeFocused();
	await name.fill('Edited layer draft ' + suffix);
	await page.reload();
	await expect(name).toHaveValue('Edited layer draft ' + suffix);
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
});

test('offers Add or Discard when a new graphics draft cannot be retained', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.addInitScript(() => {
		const write = Storage.prototype.setItem;
		Storage.prototype.setItem = function (key, value) {
			if (key.includes(':graphics-preset:')) {
				throw new Error('Fixture: draft storage unavailable');
			}
			write.call(this, key, value);
		};
	});
	await page.goto('/graphics/new');
	const editor = resourceEditor(page, 'graphics preset');
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill('Unretained graphics draft');
	await expect(editor.getByText(/could not be retained/u)).toBeVisible();
	await editor.getByRole('button', { name: 'Close graphics preset' }).click();
	const confirm = page.getByRole('alertdialog');
	await expect(confirm.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
	await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(editor.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Unretained graphics draft');
	await editor.getByRole('button', { name: 'Close graphics preset' }).click();
	await confirm.getByRole('button', { name: 'Discard', exact: true }).click();
	await expect(page).toHaveURL('/graphics');
});

test('ignores a late Custom Layer response and handles missing editor links', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const name = 'Slow layer ' + randomUUID().slice(0, 8);
	const { id } = await createLayer(page, headers, name);
	await page.goto('/graphics/custom-layers');
	let release!: () => void;
	const delayed = new Promise<void>(resolve => {
		release = resolve;
	});
	const detail = '**/api/v1/graphics/custom-layers/' + id;
	await page.route(detail, async route => {
		await delayed;
		await route.continue().catch(() => {});
	}, { times: 1 });
	try {
		const requested = page.waitForRequest(detail);
		await page.getByRole('button', { name: 'Edit ' + name, exact: true }).click();
		await requested;
		await page.getByRole('tab', { name: 'Graphics Presets' }).click();
		await expect(page).toHaveURL('/graphics');
	}
	finally {
		release();
	}
	await expect(resourceEditor(page, 'custom layer')).toBeHidden();
	await page.goto('/graphics/custom-layers/' + randomUUID());
	await expect(page).toHaveURL('/graphics/custom-layers');
	await expect(page.getByRole('alert').filter({ hasText: 'Custom Layer not found.' })).toBeVisible();
});

test('uses cached Custom Layer stills in preset cards and shows thumbnail status', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const suffix = randomUUID().slice(0, 8);
	const cached = await createLayer(page, headers, 'Cached layer ' + suffix);
	const missing = await createLayer(page, headers, 'Unavailable layer ' + suffix);
	const presetName = 'Still sample ' + suffix;
	const created = await page.request.post('/api/v1/graphics/presets', { headers, data: {
		name: presetName,
		yaml: JSON.stringify({ version: 1, layers: [cached.id, missing.id].map(customLayerId => ({
			id: randomUUID(), kind: 'custom', customLayerId, anchor: 'top_right', width: 25, height: 15,
			horizontalMargin: 5, verticalMargin: 5, opacity: 60, withinSource: false, timing: { mode: 'always' },
		})) }),
	} });
	expect(created.ok(), await created.text()).toBe(true);
	await expect.poll(async () => {
		const response = await page.request.get('/api/v1/graphics/custom-layers/catalog');
		return (await response.json()).find((entry: { id: string }) => entry.id === cached.id)?.thumbnail.state;
	}).toBe('ready');

	let catalogReads = 0;
	await page.route('**/api/v1/graphics/custom-layers/catalog', async route => {
		const response = await route.fetch();
		const catalog = await response.json();
		catalogReads++;
		for (const layer of catalog) {
			if (layer.id === missing.id || (layer.id === cached.id && catalogReads === 1)) {
				layer.thumbnail = { state: layer.id === missing.id ? 'unavailable' : 'pending' };
			}
		}
		await route.fulfill({ response, json: catalog });
	});
	const dynamicRequests: string[] = [];
	page.on('request', request => {
		if (/\/layout-preview(?:\?|$)|\/custom-layers\/test(?:\?|$)|\/sample-clip(?:\?|$)/u.test(request.url())) {
			dynamicRequests.push(request.url());
		}
	});
	await page.goto('/graphics');
	const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: presetName, exact: true }) });
	await card.scrollIntoViewIfNeeded();
	await expect(card.getByText('Preparing Custom Layer preview…')).toBeVisible();
	const image = card.locator('img[src*="/thumbnail?"]');
	await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
	await expect(image).toHaveAttribute('src', new RegExp(cached.id, 'u'));
	await expect(image).toHaveCSS('opacity', '0.6');
	const canv = (await card.locator('.graphics-canvas').boundingBox())!;
	const layer = (await image.locator('..').boundingBox())!;
	expect(layer.x).toBeGreaterThan(canv.x + canv.width / 2);
	expect(layer.y).toBeLessThan(canv.y + canv.height / 2);
	await expect(card.getByText('Some Custom Layer artwork is unavailable.')).toBeVisible();
	await expect(card.getByRole('button', { name: 'Play sample' })).toHaveCount(0);
	const example = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Corner Watermark', exact: true }) });
	await expect(example.getByRole('button', { name: 'Play sample' })).toBeVisible();
	expect(dynamicRequests).toEqual([]);
	expect(catalogReads).toBe(2);
});
