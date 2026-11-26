import { resourceEditor } from './resource-editor';
import { randomUUID } from 'node:crypto';
import { expect, test, type Locator } from '@playwright/test';
import { parse } from 'yaml';
import { authenticateAdministrator } from './authentication';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

async function expectAdjacentCardActions(primary: Locator, duplicate: Locator, primaryColor: string): Promise<void> {
	await expect(primary).toHaveCSS('background-color', primaryColor);
	await expect(duplicate).not.toHaveCSS('background-color', primaryColor);
	const alignment = await primary.evaluate(button => {
		const group = button.parentElement!;
		const first = button.getBoundingClientRect();
		const second = button.nextElementSibling!.getBoundingClientRect();
		return {
			start: first.left - group.getBoundingClientRect().left,
			line: first.top - second.top,
			gap: second.left - first.right,
			groupGap: parseFloat(getComputedStyle(group).columnGap),
		};
	});
	expect(alignment.start).toBeCloseTo(0, 0);
	expect(alignment.line).toBeCloseTo(0, 0);
	expect(alignment.gap).toBeCloseTo(alignment.groupGap, 0);
	await primary.press('Tab');
	await expect(duplicate).toBeFocused();
}

test('groups primary Graphics card actions next to Duplicate on desktop and phones', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const headers = { 'x-moirai-csrf': csrf };
	const suffix = randomUUID().slice(0, 8);
	const presetName = 'Card action preset ' + suffix;
	const layerName = 'Card action layer ' + suffix;
	const [preset, layer] = await Promise.all([
		page.request.post('/api/v1/graphics/presets', { headers, data: { name: presetName, yaml: 'version: 1\nlayers: []' } }),
		page.request.post('/api/v1/graphics/custom-layers', { headers, data: { config: {
			name: layerName, script: 'function render() { return \'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>\'; }',
			endpoint: null, refresh: { mode: 'appearance' }, onFailure: 'hide',
		} } }),
	]);
	expect(preset.ok()).toBe(true);
	expect(layer.ok()).toBe(true);
	const desktop = { width: 1280, height: 900 };
	const phone = { width: 320, height: 800 };

	await page.goto('/graphics');
	const presetCard = page.getByRole('article').filter({ has: page.getByRole('heading', { name: presetName, exact: true }) });
	const exampleCard = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Corner Watermark', exact: true }) });
	await expect(presetCard).toBeVisible();
	const primaryColor = await page.getByRole('button', { name: 'New Graphics Preset' }).evaluate(button => getComputedStyle(button).backgroundColor);
	const editPreset = presetCard.getByRole('button', { name: 'Edit', exact: true });
	for (const viewport of [desktop, phone]) {
		await page.setViewportSize(viewport);
		await expectAdjacentCardActions(editPreset, presetCard.getByRole('button', { name: 'Duplicate', exact: true }), primaryColor);
		await expectAdjacentCardActions(
			exampleCard.getByRole('button', { name: 'Preview', exact: true }),
			exampleCard.getByRole('button', { name: 'Duplicate', exact: true }),
			primaryColor,
		);
	}
	await editPreset.click();
	const editor = resourceEditor(page, 'graphics preset');
	await expect(editor.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(presetName);
	await editor.getByRole('button', { name: 'Close graphics preset' }).click();

	await page.getByRole('tab', { name: 'Custom Layers' }).click();
	const editLayer = page.getByRole('button', { name: 'Edit ' + layerName, exact: true });
	const duplicateLayer = page.getByRole('button', { name: 'Duplicate ' + layerName, exact: true });
	for (const viewport of [desktop, phone]) {
		await page.setViewportSize(viewport);
		await expectAdjacentCardActions(editLayer, duplicateLayer, primaryColor);
	}
});

test('keeps every layer type in a compact Add layer menu in a saved preset', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics');
	await page.getByRole('button', { name: 'New Graphics Preset' }).click();

	const preset = page.getByRole('dialog');
	const addLayer = preset.getByRole('button', { name: 'Add layer', exact: true });
	const menu = preset.getByRole('group', { name: 'Add layer', exact: true });
	const options = menu.getByRole('button');
	await preset.getByRole('textbox', { name: 'Name', exact: true }).fill('Weather layout ' + randomUUID().slice(0, 8));
	await addLayer.click();
	await menu.getByRole('button', { name: 'Add weather', exact: true }).click();
	await preset.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);

	for (const viewport of [{ width: 1280, height: 770 }, { width: 1440, height: 540 }, { width: 390, height: 600 }]) {
		await page.setViewportSize(viewport);
		await addLayer.press('Enter');
		await expect(options).toHaveText(['Add media', 'Add text', 'Add shape', 'Add clock', 'Add weather', 'Add Custom']);
		const triggerHeight = (await addLayer.boundingBox())!.height;
		expect((await menu.boundingBox())!.height).toBeLessThan(triggerHeight * (await options.count() + 1));
		for (const option of await options.all()) {
			await expect(option).toBeInViewport({ ratio: 1 });
			expect((await option.boundingBox())!.height).toBeLessThan(triggerHeight * 1.5);
		}
		await options.first().press('Escape');
		await expect(menu).toBeHidden();
	}
});

test('animates the submenu in both directions and honors reduced motion', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await authenticateAdministrator(page);
	await page.route('**/api/v1/graphics/custom-layers', route => route.fulfill({
		json: [{ id: randomUUID(), name: 'Scoreboard', status: 'available' }],
	}));
	await page.goto('/graphics');
	await page.getByRole('button', { name: 'New Graphics Preset' }).click();

	const preset = page.getByRole('dialog');
	await preset.getByRole('button', { name: 'Add layer', exact: true }).click();
	const forward = preset.getByRole('button', { name: 'Add Custom', exact: true });
	const back = preset.getByRole('button', { name: 'Back to layer types', exact: true });
	const measureTransition = (control: Locator) => control.evaluate(async button => {
		const popup = button.closest<HTMLElement>('[popover]')!;
		const start = popup.getBoundingClientRect().height;
		(button as HTMLButtonElement).click();
		await new Promise(requestAnimationFrame);

		const animations = popup.getAnimations({ subtree: true });
		for (const animation of animations) {
			animation.pause();
			animation.currentTime = Number(animation.effect!.getTiming().duration) / 2;
		}
		const middle = popup.getBoundingClientRect().height;
		for (const animation of animations) {
			animation.finish();
		}
		return { start, middle, end: popup.getBoundingClientRect().height, animated: animations.length > 0 };
	});

	const entering = await measureTransition(forward);
	expect(entering.start).toBeGreaterThan(entering.middle);
	expect(entering.middle).toBeGreaterThan(entering.end);
	await expect(back).toBeFocused();
	const returning = await measureTransition(back);
	expect(returning.start).toBeLessThan(returning.middle);
	expect(returning.middle).toBeLessThan(returning.end);
	await expect(forward).toBeFocused();

	await page.emulateMedia({ reducedMotion: 'reduce' });
	const reduced = await measureTransition(forward);
	expect(reduced.animated).toBe(false);
	expect(reduced.middle).toBe(reduced.end);
	await expect(back).toBeFocused();
});

test('shows Custom Layer previews and actions, places artwork, and protects the saved reference', async ({ page, request }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics');
	const presetsTab = page.getByRole('tab', { name: 'Graphics Presets', exact: true });
	const customLayersTab = page.getByRole('tab', { name: 'Custom Layers', exact: true });
	await expect(presetsTab).toHaveAttribute('aria-selected', 'true');
	await expect(presetsTab.locator('svg[aria-hidden="true"]')).toBeVisible();
	await expect(customLayersTab.locator('svg[aria-hidden="true"]')).toBeVisible();
	await customLayersTab.click();
	await expect(page).toHaveURL(/\/graphics\/custom-layers$/);
	await page.getByRole('button', { name: 'New Custom Layer' }).click();

	const name = 'Scoreboard for the afternoon broadcast ' + randomUUID().slice(0, 8);
	const layer = resourceEditor(page, 'custom layer');
	await layer.getByRole('textbox', { name: 'Name' }).fill(name);
	await layer.getByRole('textbox', { name: 'JavaScript' }).fill(`function render() {
		return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 96"><rect width="480" height="96" fill="#103C36"/></svg>';
	}`);
	await layer.getByLabel('Refresh', { exact: true }).selectOption('appearance');
	await expect(layer.getByLabel('Interval (seconds)')).toHaveCount(0);
	await layer.getByLabel('When a refresh fails').selectOption('last-known');
	await layer.getByRole('button', { name: 'Test Layer' }).click();
	await expect(layer.getByRole('img', { name: 'Rendered sample of the Custom Layer' })).toBeVisible();
	await expect(layer.getByRole('img', { name: 'Rendered sample of the Custom Layer' })).toBeInViewport();
	await layer.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).toHaveURL(/\/graphics\/custom-layers\/[\da-f-]{36}$/);
	await expect(resourceEditor(page, 'custom layer')).toBeVisible();
	await page.getByRole('button', { name: 'Close Custom Layer' }).click();
	const editLayer = page.getByRole('button', { name: 'Edit ' + name });
	const tile = page.getByRole('article').filter({ has: editLayer });
	await expect(tile.getByText('On appearance')).toBeVisible();
	await expect(tile.getByText('Keep last image')).toBeVisible();
	const duplicate = tile.getByRole('button', { name: 'Duplicate ' + name });
	await expect(duplicate).toBeVisible();
	const thumbnail = tile.getByRole('img', { name: 'Preview of ' + name });
	await expect.poll(() => thumbnail.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(320);
	const thumbnailUrl = (await thumbnail.getAttribute('src'))!;
	expect((await request.get(thumbnailUrl)).status()).toBe(401);
	expect((await request.get('/api/v1/graphics/custom-layers/catalog')).status()).toBe(401);
	const desktop = page.viewportSize()!;
	await page.setViewportSize({ width: 390, height: 770 });
	await tile.scrollIntoViewIfNeeded();
	await expect(thumbnail).toBeInViewport({ ratio: 1 });
	await expect(duplicate).toBeInViewport({ ratio: 1 });
	await thumbnail.click();
	await expect(resourceEditor(page, 'custom layer').getByRole('textbox', { name: 'Name' })).toHaveValue(name);
	await page.getByRole('button', { name: 'Close Custom Layer' }).click();
	await expect(editLayer).toBeFocused();
	await page.setViewportSize(desktop);

	await page.getByRole('tab', { name: 'Graphics Presets' }).click();
	await page.getByRole('button', { name: 'New Graphics Preset' }).click();
	const preset = page.getByRole('dialog');
	await preset.getByRole('textbox', { name: 'Name', exact: true }).fill(name + ' preset');
	await preset.getByRole('button', { name: 'Add layer', exact: true }).click();
	const layerMenu = preset.getByRole('group', { name: 'Add layer', exact: true });
	const addCustom = preset.getByRole('button', { name: 'Add Custom', exact: true });
	const customMenu = preset.getByRole('group', { name: 'Custom Layers', exact: true });
	const back = customMenu.getByRole('button', { name: 'Back to layer types' });
	const menuWidth = (await layerMenu.boundingBox())?.width;
	await addCustom.click();
	await expect(customMenu.getByText('Custom Layers', { exact: true })).toBeVisible();
	expect((await customMenu.boundingBox())?.width).toBe(menuWidth);
	await expect(customMenu.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
	await expect(back).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(addCustom).toBeFocused();
	await page.keyboard.press('Enter');
	const initialRender = page.waitForRequest('**/custom-layers/*/layout-preview');
	await customMenu.getByRole('button', { name, exact: true }).click();
	const initialSize = (await initialRender).postDataJSON() as { width: number; height: number };
	const artwork = preset.locator('.graphics-custom-preview');
	await expect(artwork).toBeInViewport();
	await expect.poll(() => artwork.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(initialSize.width);
	const initialImage = (await artwork.getAttribute('src'))!;

	// Keep the second request pending while checking the old artwork during the resize.
	let releaseResize!: () => void;
	const resizeGate = new Promise<void>(resolve => {
		releaseResize = resolve;
	});
	await page.route('**/custom-layers/*/layout-preview', async route => {
		await resizeGate;
		await route.continue();
	}, { times: 1 });
	try {
		const resizeRender = page.waitForRequest('**/custom-layers/*/layout-preview');
		const handle = (await preset.getByRole('button', { name: 'Resize layer e', exact: true }).boundingBox())!;
		const x = handle.x + handle.width / 2;
		const y = handle.y + handle.height / 2;
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + 36, y, { steps: 8 });
		await expect(preset.getByLabel('Width (%)')).toHaveValue('30');
		await page.mouse.up();
		const resized = (await resizeRender).postDataJSON() as typeof initialSize;
		expect(resized.width).toBeGreaterThan(initialSize.width);
		expect(resized.height).toBe(initialSize.height);
		await expect(artwork).toHaveAttribute('src', initialImage);
	}
	finally {
		releaseResize();
	}
	await expect(artwork).not.toHaveAttribute('src', initialImage);
	await expect.poll(() => artwork.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(initialSize.width);
	await expect(preset.getByLabel('Height (%)')).toHaveValue('15');
	await preset.getByRole('button', { name: 'YAML' }).click();
	const { layers } = parse(await preset.getByRole('textbox', { name: 'Graphics YAML' }).inputValue());
	expect(layers[0]).toMatchObject({ kind: 'custom', customLayerId: expect.any(String) });
	expect(layers[0]).not.toHaveProperty('script');
	await preset.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);
	await preset.getByRole('button', { name: 'Close graphics preset' }).click();

	await page.getByRole('tab', { name: 'Custom Layers' }).click();
	await editLayer.press('Enter');
	const saved = resourceEditor(page, 'custom layer');
	await expect(saved.getByLabel('Refresh', { exact: true })).toHaveValue('appearance');
	await saved.getByRole('button', { name: 'Delete Custom Layer' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Custom Layer', exact: true }).click();
	await expect(saved.getByRole('alert')).toContainText(name + ' preset');
});

test('duplicates a Custom Layer into a new draft with its settings and credential requirement', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const collection = '/api/v1/graphics/custom-layers';
	const name = 'Local weather ' + randomUUID().slice(0, 8);
	const config = {
		name,
		script: 'function render() { return \'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>\'; }',
		endpoint: { url: 'https://weather.example/data', allowLan: false, requiresHeaders: true },
		refresh: { mode: 'appearance' }, onFailure: 'last-known',
	};
	const source = await page.request.post(collection, { headers: { 'x-moirai-csrf': csrf }, data: { config } });
	expect(source.ok()).toBe(true);
	await page.goto('/graphics/custom-layers');
	const duplicate = page.getByRole('button', { name: 'Duplicate ' + name, exact: true });
	await duplicate.click();

	const editor = resourceEditor(page, 'custom layer');
	const nameInput = editor.getByRole('textbox', { name: 'Name' });
	await expect(nameInput).toHaveValue(name + ' copy');
	await expect(nameInput).toBeFocused();
	await expect(editor.getByRole('textbox', { name: 'JavaScript' })).toHaveValue(config.script);
	await expect(editor.getByRole('textbox', { name: 'Endpoint URL (optional)' })).toHaveValue(config.endpoint.url);
	await expect(editor.getByRole('textbox', { name: 'Request headers (JSON)' })).toHaveValue('');
	await expect(editor.getByLabel('Refresh', { exact: true })).toHaveValue(config.refresh.mode);
	await expect(editor.getByLabel('When a refresh fails')).toHaveValue(config.onFailure);
	await expect(editor.getByRole('button', { name: 'Delete Custom Layer' })).toHaveCount(0);
	const saved = page.waitForResponse(response => response.url().includes(collection) && response.request().method() === 'POST');
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	const response = await saved;
	expect(response.status()).toBe(201);
	expect(await response.json()).toMatchObject({ config: { ...config, name: name + ' copy' }, hasHeaders: false, status: 'needs-credentials' });
	await page.getByRole('button', { name: 'Close Custom Layer' }).click();
	await expect(duplicate).toBeFocused();
	await expect(page.getByRole('button', { name: 'Edit ' + name, exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Edit ' + name + ' copy', exact: true })).toBeVisible();

	await duplicate.click();
	await expect(nameInput).toHaveValue(name + ' copy 2');
	await page.getByRole('button', { name: 'Close Custom Layer' }).click();
	await expect(editor).toBeHidden();
});
