import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { expect, test, type Locator } from '@playwright/test';
import { availableWeatherFields, DEFAULT_WEATHER_REFRESH_MINUTES, formatWeatherReading, graphicsExampleIds, graphicsSampleStart, sampleWeatherView, weatherArtwork, weatherArtworkGeometry, weatherConditions, weatherFieldLabels, weatherGraphicLayout, weatherGraphicSvg, weatherLayouts, type WeatherPresentation } from '@moirai/shared';
import { authenticateAdministrator } from './authentication';

async function weatherArtworkAnchors(images: Locator): Promise<number[]> {
	const boxes = await images.evaluateAll(nodes => nodes.map(image => {
		const { top, height } = image.getBoundingClientRect();
		return { top, height, file: image.getAttribute('href')!.split('/').at(-1)! };
	}));
	const names = weatherConditions.flatMap(condition => [weatherArtwork(condition, true), weatherArtwork(condition, false)]);
	return boxes.map(({ top, height, file }) => {
		const name = names.find(candidate => file.startsWith(candidate + '.') || file.startsWith(candidate + '-'));
		expect(name).toBeDefined();
		return top + height * weatherArtworkGeometry(name!).center[1];
	});
}

test('previews the bundled readings and displays forecast days on one row', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics');
	const current = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Current Conditions', exact: true }) });
	const forecast = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Seven-Day Forecast', exact: true }) });
	const currentWeather = current.locator('.graphics-weather-preview');
	const forecastWeather = forecast.locator('.graphics-weather-preview');
	await expect(currentWeather).toContainText('Feels Like');
	await expect(currentWeather).toContainText('Visibility');
	await expect(currentWeather).toContainText('Sample Weather');
	await expect(current.locator('.graphics-layer-text')).toHaveText([/NOW\s*Mountain Resort/, 'CURRENT CONDITIONS']);
	await expect(forecast.locator('.graphics-layer-text')).toHaveText([/7 DAY FORECAST\s*Mountain Resort/]);
	await expect(currentWeather).not.toContainText('Mountain Resort');
	await expect(forecastWeather).not.toContainText('Mountain Resort');
	await expect(forecastWeather.locator('svg image')).toHaveCount(7);
	const anchors = await weatherArtworkAnchors(forecastWeather.locator('svg image'));
	expect(Math.max(...anchors) - Math.min(...anchors)).toBeLessThan(1);
});

test('autoplays the bundled weather samples with motion enabled', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await authenticateAdministrator(page);
	await page.route('**/api/v1/graphics/presets/*/sample-clip', route => route.fulfill({
		path: 'apps/server/assets/dead-air.mp4', contentType: 'video/mp4',
	}));
	await page.goto('/graphics');
	for (const name of ['Current Conditions', 'Seven-Day Forecast']) {
		const card = page.locator('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
		await card.scrollIntoViewIfNeeded();
		await expect(card.locator('video.graphics-sample-video')).toHaveAttribute('loop', '');
		await expect(card.getByRole('button', { name: 'Pause sample' })).toBeVisible();
	}
});

test('animates weather in the editor and switches to a poster for reduced motion', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await authenticateAdministrator(page);
	await page.goto(`/graphics/${graphicsExampleIds[6]}`);
	const editor = page.getByRole('dialog');
	const artwork = editor.locator('.graphics-weather-preview svg image');
	await expect(artwork).toHaveAttribute('href', /rain-day[^/]*\.webp$/u);
	let previous = await artwork.screenshot();
	let changes = 0;
	await expect.poll(async () => {
		const pixels = await artwork.screenshot();
		if (!pixels.equals(previous)) {
			changes++;
		}
		previous = pixels;
		return changes;
	}).toBeGreaterThan(1);
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await expect(artwork).toHaveAttribute('href', /rain-day-poster[^/]*\.png$/u);
});

for (const [name, layers] of [
	['Current Conditions', ['Conditions Banner Text', 'Conditions Banner']],
	['Seven-Day Forecast', []],
] as const) {
	test(`edits and saves the separate layers in a ${name} duplicate`, async ({ page }) => {
		await authenticateAdministrator(page);
		await page.goto('/graphics');
		const preset = page.locator('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
		await preset.getByRole('button', { name: 'Duplicate' }).click();
		const editor = page.getByRole('dialog');
		const list = editor.getByRole('region', { name: 'Layer list' });
		const weather = list.getByRole('button', { name: new RegExp(`${name}$`) });
		const caption = list.getByRole('button', { name: /Location Badge Text$/ });
		const bezel = list.getByRole('button', { name: /Weather Bezel$/ });
		await expect(list.getByRole('button', { name: /^\d+\./ })).toHaveText([name, ...layers, 'Location Badge Text', 'Location Badge Accent', 'Location Badge', 'Weather Bezel']
			.map(layer => new RegExp(`\\. ${layer}`)));
		await expect(editor.getByLabel('Layout style')).toHaveValue('broadcast');
		const height = editor.getByLabel('Height (%)', { exact: true });
		const weatherHeight = await height.inputValue();
		await editor.getByLabel('Units').selectOption('metric');
		await caption.click();
		const text = editor.getByLabel('Text or Liquid template');
		await text.fill((await text.inputValue()).replace('Mountain Resort', 'Summit Station'));
		await expect(editor.locator('.graphics-layer-text').filter({ hasText: 'Summit Station' })).toBeVisible();
		await expect(editor.locator('.graphics-weather-preview')).not.toContainText('Summit Station');
		await bezel.click();
		await expect(editor.getByRole('combobox', { name: /^Type/ })).toHaveValue('roundedRectangle');
		const originalBezelHeight = Number(await height.inputValue());
		expect(originalBezelHeight).toBeGreaterThan(Number(weatherHeight));
		await editor.getByRole('button', { name: 'Resize layer s', exact: true }).press('Shift+ArrowDown');
		const bezelHeight = await height.inputValue();
		expect(Number(bezelHeight)).toBeGreaterThan(originalBezelHeight);
		await editor.getByLabel('Opacity (%)').fill('55');
		await editor.getByLabel('Opacity (%)').press('Tab');

		await editor.getByRole('textbox', { name: 'Name', exact: true }).fill(`${name} ${randomUUID().slice(0, 8)}`);
		await editor.getByRole('button', { name: 'Add', exact: true }).click();
		await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);
		await page.reload();
		await weather.click();
		await expect(editor.getByLabel('Units')).toHaveValue('metric');
		await expect(height).toHaveValue(weatherHeight);
		await expect(editor.getByLabel('Opacity (%)')).toHaveValue('100');
		await caption.click();
		await expect(text).toHaveValue(/Summit Station/);
		await bezel.click();
		await expect(height).toHaveValue(bezelHeight);
		await expect(editor.getByLabel('Opacity (%)')).toHaveValue('55');
	});
}

test('creates, edits, tests, and deletes a named WeatherKit source while keeping its key write-only', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const endpoint = '/api/v1/data-sources/weather';
	const name = 'Test Weather ' + randomUUID().slice(0, 8);
	const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
	const replacement = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
	await page.goto('/settings/data-sources');
	const panel = page.getByRole('region', { name: 'Weather Sources' });
	await panel.getByRole('button', { name: 'New Weather Source' }).click();
	const editor = page.getByRole('dialog', { name: 'New Weather Source' });
	const refresh = editor.getByLabel('Refresh interval (minutes)');
	await expect(refresh).toHaveValue(String(DEFAULT_WEATHER_REFRESH_MINUTES));
	await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
	const key = editor.getByRole('textbox', { name: 'Private key', exact: true });
	for (const width of [320, 390, 1440]) {
		await page.setViewportSize({ width, height: 900 });
		await key.scrollIntoViewIfNeeded();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
	}

	await editor.getByLabel('Name', { exact: true }).fill(name);
	await editor.getByLabel('Team ID').fill('ABCDE12345');
	await editor.getByLabel('Service ID').fill('com.moirai.weather');
	await editor.getByLabel('Key ID').fill('ABCDE67890');
	await key.fill(pem);
	await page.route(`**${endpoint}/test`, route => route.fulfill({ json: { zone: 'UTC', current: { temperature: 12 } } }));
	await editor.getByRole('button', { name: 'Test Connection' }).click();
	await expect(editor.getByRole('status')).toContainText('Current conditions received.');
	await editor.getByRole('button', { name: 'Add', exact: true }).click();

	const saved = page.getByRole('dialog', { name: 'Edit Weather Source' });
	const replace = saved.getByRole('textbox', { name: 'Replace private key' });
	await expect(replace).toHaveValue('');
	await expect(saved.getByText('Key saved', { exact: true })).toBeVisible();
	const entries = await (await page.request.get(endpoint)).json();
	const id = entries.find((entry: { name: string }) => entry.name === name)?.id;
	expect(id).toBeTruthy();
	try {
		const detail = await (await page.request.get(endpoint + '/' + id)).json();
		expect(detail).toMatchObject({ status: 'available', hasCredentials: true });
		expect(JSON.stringify(detail)).not.toContain('PRIVATE KEY');

		const chooser = page.waitForEvent('filechooser');
		await saved.getByRole('button', { name: 'Upload .p8 file' }).click();
		await (await chooser).setFiles({ name: 'replacement.p8', mimeType: 'application/x-pem-file', buffer: Buffer.from(replacement) });
		await expect(saved.getByText('replacement.p8', { exact: true })).toBeVisible();
		await saved.getByRole('button', { name: 'Reset', exact: true }).click();
		await saved.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
		await expect(replace).toHaveValue('');
		await saved.getByRole('button', { name: 'Close weather source', exact: true }).click();

		await page.reload();
		await panel.getByRole('button', { name: 'Edit ' + name }).click();
		await expect(saved.getByRole('radiogroup')).toHaveCount(0);
		await saved.getByRole('button', { name: 'Delete Weather Source', exact: true }).click();
		await page.getByRole('alertdialog', { name: 'Delete Weather Source?' }).getByRole('button', { name: 'Delete Weather Source' }).click();
		await expect(saved).toBeHidden();
		await expect(panel.getByRole('button', { name: 'Edit ' + name })).toHaveCount(0);
	}
	finally {
		await page.request.delete(endpoint + '/' + id, { headers: { 'x-moirai-csrf': csrf } });
	}
});

test('aligns the Weather Source group labels and keeps the LAN control on one line', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/settings/data-sources');
	await page.getByRole('button', { name: 'New Weather Source' }).click();
	const editor = page.getByRole('dialog', { name: 'New Weather Source' });
	await editor.getByRole('radio', { name: /^Custom/ }).check();
	const checkbox = editor.getByRole('checkbox', { name: 'Allow this exact LAN origin' });
	const label = editor.getByText('Allow this exact LAN origin', { exact: true });

	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: 900 });
		for (const [name, field] of [['Source type', 'Name'], ['Test location', 'Latitude']] as const) {
			const legend = editor.locator('legend').filter({ hasText: new RegExp('^' + name + '$') });
			const left = await legend.evaluate(element => {
				const range = document.createRange();
				range.selectNodeContents(element);
				return range.getBoundingClientRect().left;
			});
			expect(Math.abs(left - (await editor.getByLabel(field, { exact: true }).boundingBox())!.x)).toBeLessThanOrEqual(1);
		}
		const [box, text] = await Promise.all([checkbox.boundingBox(), label.boundingBox()]);
		expect(box!.x + box!.width).toBeLessThan(text!.x);
		expect(Math.abs(box!.y + box!.height / 2 - text!.y - text!.height / 2)).toBeLessThanOrEqual(1);
	}
});

test('shows validation only after leaving the relevant field in a new weather source', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/settings/data-sources');
	await page.getByRole('button', { name: 'New Weather Source' }).click();
	const editor = page.getByRole('dialog', { name: 'New Weather Source' });
	await editor.getByRole('radio', { name: /^Custom/ }).check();
	const endpoint = editor.getByLabel('GET endpoint');
	const headers = editor.getByLabel('Private request headers (JSON)');
	const validation = editor.locator('.resource-editor-validation');
	const add = editor.getByRole('button', { name: 'Add', exact: true });
	const testConnection = editor.getByRole('button', { name: 'Test Connection' });

	await editor.getByLabel('Name', { exact: true }).fill('Local Station');
	await expect(validation).toBeHidden();
	await expect(add).toBeDisabled();
	await expect(testConnection).toBeDisabled();

	await headers.fill('{');
	await expect(validation).toBeHidden();
	await headers.press('Tab');
	await expect(validation).toBeVisible();
	await expect(validation).not.toContainText('Enter an HTTPS endpoint');
	await headers.fill('{}');
	await expect(validation).toBeHidden();

	await endpoint.focus();
	await expect(validation).toBeHidden();
	await endpoint.press('Tab');
	await expect(validation).toContainText('Enter an HTTPS endpoint');
	await endpoint.fill('https://weather.example/current?lat={latitude}&lon={longitude}');
	await expect(validation).toBeHidden();
	await expect(add).toBeEnabled();
	await expect(testConnection).toBeEnabled();
});

test('shows loading and failure separately from the empty weather source list', async ({ page }) => {
	await authenticateAdministrator(page);
	let finishLoading!: () => void;
	const loading = new Promise<void>(resolve => {
		finishLoading = resolve;
	});
	let fail = true;
	await page.route('**/api/v1/data-sources/weather', async route => {
		await loading;
		await route.fulfill(fail ? { status: 503, json: { message: 'Weather sources unavailable' } } : { json: [] });
	});
	await page.goto('/settings/data-sources');
	const panel = page.getByRole('region', { name: 'Weather Sources' });
	await expect(panel.getByText('Loading weather sources…')).toBeVisible();
	await expect(panel.getByText('No weather sources')).toBeHidden();
	finishLoading();
	await expect(panel.getByRole('alert')).toContainText('Weather sources unavailable');
	await expect(panel.getByText('No weather sources')).toBeHidden();
	fail = false;
	await panel.getByRole('button', { name: 'Retry', exact: true }).click();
	await expect(panel.getByText('No weather sources')).toBeVisible();
});

for (const type of ['noaa', 'open-meteo', 'openweathermap'] as const) {
	test(`selects a named ${type} source in Graphics and persists its stable ID`, async ({ page }) => {
		const csrf = await authenticateAdministrator(page);
		const endpoint = '/api/v1/data-sources/weather';
		const name = type + ' ' + randomUUID().slice(0, 8);
		const config = type === 'noaa' ? { type, name, contact: 'weather@example.com' } : { type, name };
		const credentials = type === 'openweathermap' ? { apiKey: 'example-weather-key' } : undefined;
		const response = await page.request.post(endpoint, { headers: { 'x-moirai-csrf': csrf }, data: { config, credentials } });
		expect(response.ok()).toBe(true);
		const source = await response.json();
		let presetId: string | undefined;
		try {
			await page.goto('/graphics/new');
			const editor = page.getByRole('dialog');
			await editor.getByRole('button', { name: 'Add layer', exact: true }).click();
			await editor.getByRole('button', { name: 'Add weather', exact: true }).click();
			const picker = editor.getByLabel('Data source');
			await expect(picker).toHaveValue('mock');
			await expect(picker.getByRole('option', { name: 'Sample Weather', exact: true })).toHaveCount(1);
			await picker.selectOption(source.id);
			await expect(editor.locator('.graphics-weather-preview')).toContainText('Sample Weather');
			await editor.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
			await editor.getByRole('button', { name: 'Add', exact: true }).click();
			await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);
			presetId = new URL(page.url()).pathname.split('/').at(-1);
			await page.reload();
			await expect(picker).toHaveValue(source.id);
		}
		finally {
			if (presetId) {
				await page.request.delete('/api/v1/graphics/presets/' + presetId, { headers: { 'x-moirai-csrf': csrf } });
			}
			await page.request.delete(endpoint + '/' + source.id, { headers: { 'x-moirai-csrf': csrf } });
		}
	});
}

test('shows Open-Meteo access options and requires an OpenWeatherMap key after the field is visited', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/settings/data-sources');
	await page.getByRole('button', { name: 'New Weather Source' }).click();
	const editor = page.getByRole('dialog', { name: 'New Weather Source' });
	const name = editor.getByLabel('Name', { exact: true });
	const add = editor.getByRole('button', { name: 'Add', exact: true });
	const key = editor.getByLabel('API key', { exact: true });
	await editor.getByRole('radio', { name: /^Open-Meteo/u }).check();
	await name.fill('Example forecast source');
	await expect(editor.getByLabel('API access')).toHaveValue('public');
	await expect(key).toHaveCount(0);
	await expect(add).toBeEnabled();
	await editor.getByLabel('API access').selectOption('commercial');
	await expect(key).toBeVisible();
	await expect(add).toBeDisabled();
	await key.fill('example-meteo-key');
	await editor.getByRole('radio', { name: /^OpenWeatherMap/u }).check();
	await expect(key).toHaveValue('');
	await expect(editor.getByText(/One Call 4.0 subscription/u)).toBeVisible();
	await expect(editor.getByText('Enter the required credentials.')).toBeHidden();
	await key.focus();
	await name.focus();
	await expect(editor.getByText('Enter the required credentials.')).toBeVisible();
	await key.fill('example-weather-key');
	await expect(add).toBeEnabled();
});

test('edits and saves the two weather attribution controls independently', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await editor.getByRole('button', { name: 'Add layer', exact: true }).click();
	await editor.getByRole('button', { name: 'Add weather', exact: true }).click();
	const attribution = editor.getByRole('group', { name: 'Attribution', exact: true });
	const logo = attribution.getByRole('checkbox', { name: 'Show attribution logo' });
	const link = attribution.getByRole('checkbox', { name: 'Show attribution link' });
	const add = editor.getByRole('button', { name: 'Add', exact: true });
	let presetId: string | undefined;
	try {
		await expect(logo).toBeChecked();
		await expect(link).toBeChecked();
		await logo.press('Space');
		await expect(logo).not.toBeChecked();
		await expect(link).toBeChecked();

		await editor.getByLabel('Name', { exact: true }).fill('Weather attribution ' + randomUUID().slice(0, 8));
		await add.click();
		await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);
		presetId = new URL(page.url()).pathname.split('/').at(-1);
		await page.reload();
		await expect(logo).not.toBeChecked();
		await expect(link).toBeChecked();

		await logo.press('Space');
		await link.press('Space');
		await expect(logo).toBeChecked();
		await expect(link).not.toBeChecked();
		const saved = page.waitForResponse(response =>
			response.url().endsWith('/api/v1/graphics/presets/' + presetId) && response.request().method() === 'PUT');
		await editor.getByRole('button', { name: 'Save', exact: true }).click();
		expect((await saved).ok()).toBe(true);
		await page.reload();
		await expect(logo).toBeChecked();
		await expect(link).not.toBeChecked();
	}
	finally {
		if (presetId) {
			await page.request.delete('/api/v1/graphics/presets/' + presetId, { headers: { 'x-moirai-csrf': csrf } });
		}
	}
});

test('fits a daily forecast with time zone labels and resizes its weather box independently', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.route('**/api/v1/capabilities', async route => {
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...await response.json(), timeZone: 'America/Phoenix' } });
	});
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await editor.getByRole('button', { name: 'Add layer', exact: true }).click();
	await editor.getByRole('button', { name: 'Add weather', exact: true }).click();
	await editor.getByLabel('Weather display').selectOption('forecast');
	await editor.getByLabel('Last day').selectOption('7');
	await editor.getByLabel('Sunrise', { exact: true }).check();
	await editor.getByLabel('Sunset', { exact: true }).check();

	const preview = editor.locator('.graphics-weather-preview');
	await expect(preview.locator('svg image')).toHaveCount(8);
	await expect(preview).toContainText('Sunrise');
	await expect(preview).toContainText('Sunset');
	await expect(preview).toContainText('6:41 AM UTC');
	await expect(preview).toContainText('5:52 PM UTC');
	const initialHeight = await editor.getByLabel('Height (%)', { exact: true }).inputValue();
	const initialWidth = await editor.getByLabel('Width (%)', { exact: true }).inputValue();
	await editor.getByRole('button', { name: 'Resize layer e', exact: true }).press('Shift+ArrowRight');
	await expect(editor.getByLabel('Height (%)', { exact: true })).toHaveValue(initialHeight);
	await expect(editor.getByLabel('Width (%)', { exact: true })).not.toHaveValue(initialWidth);

	for (const width of [390, 320]) {
		await page.setViewportSize({ width, height: 844 });
		await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
	}
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addStyleTag({ content: 'html { font-size: 200%; }' });
	await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
});

test('switches weather-only layouts and reloads the saved choice', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await editor.getByRole('button', { name: 'Add layer', exact: true }).click();
	await editor.getByRole('button', { name: 'Add weather', exact: true }).click();
	await editor.getByLabel('Weather display').selectOption('forecast');

	const picker = editor.getByLabel('Layout style');
	const preview = editor.locator('.graphics-weather-preview');
	const icons = preview.locator('svg image');
	const styles = [
		{ label: 'Lower Third', rows: [7] },
		{ label: 'Side Rail', rows: [1, 1, 1, 1, 1, 1, 1] },
		{ label: 'Today Focus', rows: [3, 3] },
		{ label: 'Corner Card', rows: [4, 3] },
	];
	for (const { label, rows } of styles) {
		await picker.selectOption({ label });
		await expect(icons).toHaveCount(7);
		await expect(preview.locator('svg rect')).toHaveCount(0);
		await expect.poll(async () => {
			const artwork = await weatherArtworkAnchors(icons);
			const days = label === 'Today Focus' ? artwork.slice(1) : artwork;
			const rows: { top: number; count: number }[] = [];
			for (const top of days) {
				const row = rows.find(entry => Math.abs(entry.top - top) < 1);
				if (row) {
					row.count += 1;
				}
				else {
					rows.push({ top, count: 1 });
				}
			}
			return rows.map(row => row.count);
		}).toEqual(rows);
	}

	let presetId: string | undefined;
	try {
		await editor.getByLabel('Name', { exact: true }).fill('Weather layout ' + randomUUID().slice(0, 8));
		await editor.getByRole('button', { name: 'Add', exact: true }).click();
		await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);
		presetId = new URL(page.url()).pathname.split('/').at(-1);
		await page.reload();
		await expect(picker.locator('option:checked')).toHaveText('Corner Card');
		await expect(icons).toHaveCount(7);
	}
	finally {
		if (presetId) {
			await page.request.delete('/api/v1/graphics/presets/' + presetId, { headers: { 'x-moirai-csrf': csrf } });
		}
	}
});

test('updates the weather legibility warning when the reading area is resized', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics');
	const preset = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Current Conditions', exact: true }) });
	await preset.getByRole('button', { name: 'Duplicate' }).click();
	const editor = page.getByRole('dialog');
	const width = editor.getByLabel('Width (%)', { exact: true });
	const height = editor.getByLabel('Height (%)', { exact: true });
	const warning = editor.getByText('Weather readings may be hard to read at this size.');
	await height.fill('50');
	await height.press('Tab');
	await width.fill('90');
	await width.press('Tab');
	await expect(warning).toBeHidden();
	await width.fill('12');
	await width.press('Tab');
	await expect(warning).toBeVisible();
});

test('fits forecast secondary rows around the fixed primary typography', async ({ page }) => {
	for (const layout of weatherLayouts) {
		const settings: WeatherPresentation = {
			source: 'mock', location: { latitude: 0, longitude: 0 }, layout, unavailable: 'hide', units: 'imperial',
			presentation: { mode: 'forecast', start: 0, end: 1 }, fields: [...availableWeatherFields('forecast')],
		};
		const view = sampleWeatherView(settings, graphicsSampleStart);
		Object.assign(view.tiles[0]!.readings!, {
			conditionLabel: 'Rain', precipitationType: 'None', rainAmount: 5.08, snowAmount: 76.2, chance: 0.75,
		});
		Object.assign(view.tiles[1]!.readings!, {
			conditionLabel: 'Thunderstorms with heavy rain and damaging wind', wind: 182, windDirection: 225, chance: .86, amount: 5.08,
		});
		const [first, ...rest] = view.tiles;
		const singlePrecipitation = { ...view, tiles: [
			{ ...first!, readings: { ...first!.readings!, snowAmount: undefined } }, ...rest,
		] };
		const width = 1800;
		const height = 720;
		const size = weatherGraphicLayout(view, settings, width, height);
		expect(size.columns).toBe(weatherGraphicLayout(singlePrecipitation, settings, width, height).columns);
		await page.setContent(weatherGraphicSvg(settings, view, width, height, () => undefined));
		const labels = page.locator('svg');
		const rain = labels.getByText('Rain', { exact: true }).first();
		const longCondition = labels.locator('text').filter({ hasText: /^Thunderstorms/u });
		await expect(longCondition.locator('tspan')).toHaveCount(2);
		expect(await longCondition.evaluate(node => getComputedStyle(node).fontSize)).toBe(await rain.evaluate(node => getComputedStyle(node).fontSize));
		const high = labels.locator('[aria-label^="High "]');
		const low = labels.locator('[aria-label^="Low "]');
		await expect(high).toHaveCount(2);
		await expect(low).toHaveCount(2);
		const typography = (nodes: Element[]) => nodes.map(node => {
			const style = getComputedStyle(node);
			return { size: Number.parseFloat(style.fontSize), weight: style.fontWeight, opacity: style.opacity };
		});
		const highs = await high.evaluateAll(typography);
		const lows = await low.evaluateAll(typography);
		for (const [index, high] of highs.entries()) {
			expect(high).toMatchObject({ weight: '700', opacity: '1' });
			expect(lows[index]).toMatchObject({ weight: '400', opacity: '0.85' });
			expect(high.size).toBeGreaterThan(lows[index]!.size);
		}
		expect((await high.first().locator('tspan').evaluateAll(typography))[0]!.size).toBeLessThan(highs[0]!.size);
		expect((await low.first().locator('tspan').evaluateAll(typography))[0]!.size).toBeLessThan(lows[0]!.size);
		await expect(labels.getByText('Type', { exact: true })).toHaveCount(2);
		await expect(labels.getByText('None', { exact: true })).toHaveCount(0);
		const chance = labels.getByText('75%', { exact: true });
		const rainAmount = labels.locator('g[aria-label^="Rain "]');
		const snowAmount = labels.locator('g[aria-label^="Snow "]');
		await expect(chance).toBeVisible();
		await expect(snowAmount.locator('text')).toHaveText('3"');
		await expect(rainAmount.locator('path')).toBeVisible();
		await expect(snowAmount.locator('path')).toBeVisible();
		expect(await rainAmount.locator('path').getAttribute('d')).not.toBe(await snowAmount.locator('path').getAttribute('d'));
		const chanceBaseline = await chance.getAttribute('y');
		expect(await rainAmount.locator('text').getAttribute('y')).toBe(chanceBaseline);
		expect(await snowAmount.locator('text').getAttribute('y')).toBe(chanceBaseline);
		const amountSize = (await snowAmount.locator('text').evaluateAll(typography))[0]!.size;
		expect(amountSize).toBeLessThan((await chance.evaluateAll(typography))[0]!.size);
		expect((await snowAmount.locator('tspan').evaluateAll(typography))[0]!.size).toBeLessThan(amountSize);
		const singleAmount = labels.locator('g[aria-label^="Precipitation "] text');
		const singleChance = labels.getByText('86%', { exact: true });
		expect(await singleAmount.getAttribute('y')).toBe(await singleChance.getAttribute('y'));

		const strongWind = labels.getByText('SW 113 mph', { exact: true });
		await expect(strongWind).toBeVisible();
		await expect(strongWind.locator('tspan[dy]')).toHaveCount(0);
		const mainWindSize = (await strongWind.evaluateAll(typography))[0]!.size;
		expect((await strongWind.locator('tspan').evaluateAll(typography))[0]!.size).toBeLessThan(mainWindSize);

		const wind = labels.getByText('Wind', { exact: true }).first();
		const gusts = labels.getByText('Gusts', { exact: true }).first();
		const value = formatWeatherReading('wind', view.tiles[0]!.readings, 'imperial', view.zone ?? 'UTC');
		const windValue = labels.getByText(value, { exact: true }).first();
		expect(await wind.evaluate(node => getComputedStyle(node).fontSize)).toBe(await gusts.evaluate(node => getComputedStyle(node).fontSize));
		if (layout === 'broadcast') {
			expect((await rain.boundingBox())!.y).toBeGreaterThan((await labels.getByText('TODAY', { exact: true }).boundingBox())!.y);
			for (const label of ['Wind', 'Gusts', /^Precip(?:itation)?$/u, 'Type', 'Sunrise', 'Sunset']) {
				const heading = labels.getByText(label, { exact: true }).first();
				expect(await heading.evaluate(node => node.previousElementSibling?.localName)).toBe('path');
			}
		}
		else if (layout === 'side-rail') {
			const valueBox = (await windValue.boundingBox())!;
			const gustBox = (await gusts.boundingBox())!;
			if (Math.abs(valueBox.y - gustBox.y) < valueBox.height / 2) {
				expect(gustBox.x).toBeGreaterThan(valueBox.x + valueBox.width);
			}
		}
		else {
			const labelBox = (await wind.boundingBox())!;
			expect((await windValue.boundingBox())!.x).toBeGreaterThan(labelBox.x + labelBox.width);
			const west = Number(await wind.getAttribute('x'));
			const east = Number(await windValue.getAttribute('x'));
			expect(east - west).toBeCloseTo(8);
		}
		const overflowing = await labels.locator('text').evaluateAll(nodes => nodes.flatMap(node => {
			const box = node.getBoundingClientRect();
			const viewport = node.closest('svg')!.getBoundingClientRect();
			return box.left < viewport.left || box.right > viewport.right || box.top < viewport.top || box.bottom > viewport.bottom ? [node.textContent] : [];
		}));
		expect(overflowing, layout).toEqual([]);
	}
});

test('keeps the Broadcast hero left-aligned and the divider steady as readings change', async ({ page }) => {
	const settings: WeatherPresentation = {
		source: 'mock', location: { latitude: 0, longitude: 0 }, layout: 'broadcast', unavailable: 'hide', units: 'imperial',
		presentation: { mode: 'current' }, fields: ['conditions', 'temperature', 'feelsLike', 'wind', 'humidity'],
	};
	const view = sampleWeatherView(settings, graphicsSampleStart);
	const readings = view.tiles[0]!.readings!;
	for (const [width, height] of [[960, 450], [500, 225], [800, 800]] as const) {
		let previousDivider: number | undefined;
		for (const temperature of [11.1, -24, 40] as const) {
			readings.temperature = temperature;
			readings.feelsLike = temperature;
			await page.setContent(weatherGraphicSvg(settings, view, width, height, () => undefined));
			const svg = page.locator('svg');
			const marks = await svg.evaluate(node => {
				const divider = node.querySelector('path[stroke="#A6B9CA"]')!.getBoundingClientRect().x;
				const words = [...node.querySelectorAll('text')];
				const temperature = words.find(word => /^-?\d+°$/u.test(word.textContent ?? ''))!;
				const feels = words.find(word => word.textContent?.startsWith('Feels Like '))!;
				const wind = words.find(word => word.textContent === 'Wind')!;
				const number = temperature.getBoundingClientRect();
				const feelsIcon = feels.previousElementSibling!.getBoundingClientRect();
				return { divider, anchor: temperature.getAttribute('text-anchor'), numberStart: number.left,
					height: number.height, feelsStart: feelsIcon.left, heroEnd: Math.max(number.right, feels.getBoundingClientRect().right),
					readingStart: wind.previousElementSibling!.getBoundingClientRect().left };
			});
			expect(marks.anchor).toBe('start');
			expect(Math.abs(marks.numberStart - marks.feelsStart)).toBeLessThan(marks.height * .15);
			expect(marks.heroEnd).toBeLessThan(marks.divider);
			expect(marks.readingStart - marks.divider).toBeGreaterThan(marks.height * .35);
			if (previousDivider !== undefined) {
				expect(marks.divider).toBeCloseTo(previousDivider);
			}
			previousDivider = marks.divider;
		}
	}
});

test('fits the selected readings and lower-left credit at all three current conditions densities', async ({ page }) => {
	const boxes = {
		adaptive: [1056, 388], broadcast: [1056, 388], 'lower-third': [1056, 300],
		'side-rail': [368, 674], 'today-focus': [1056, 426], 'corner-card': [420, 442],
	} as const;
	const primary = ['conditions', 'temperature'] as const;
	const all = availableWeatherFields('current');
	const secondary = all.filter(field => field !== 'conditions' && field !== 'temperature');
	const selections: WeatherPresentation['fields'][] = [[...primary], [...primary, 'feelsLike', 'wind', 'humidity'], [...all]];
	for (const layout of weatherLayouts) {
		await test.step(layout, async () => {
			const [width, height] = boxes[layout];
			for (const fields of selections) {
				const settings: WeatherPresentation = {
					source: 'mock', location: { latitude: 0, longitude: 0 }, layout, unavailable: 'hide', units: 'imperial',
					presentation: { mode: 'current' }, fields,
				};
				const view = sampleWeatherView(settings, graphicsSampleStart);
				await page.setContent(weatherGraphicSvg(settings, view, width, height, () => undefined));
				const words = await page.locator('svg text').allTextContents();
				for (const field of secondary) {
					const label = field === 'precipitationType' ? 'Type' : weatherFieldLabels[field];
					expect(words.filter(word => word === label || word.startsWith(label + ' ')), field).toHaveLength(fields.includes(field) ? 1 : 0);
				}
				const box = await page.locator('svg').evaluate(node => {
					const frame = node.getBoundingClientRect();
					const words = [...node.querySelectorAll('text')];
					const credit = words.find(word => word.textContent === 'Sample Weather')!.getBoundingClientRect();
					const overflowing = words.filter(word => {
						const rect = word.getBoundingClientRect();
						return rect.left < frame.left || rect.right > frame.right || rect.top < frame.top || rect.bottom > frame.bottom;
					}).map(word => word.textContent);
					return { left: credit.left - frame.left, bottom: frame.bottom - credit.bottom, overflowing };
				});
				expect(box.overflowing).toEqual([]);
				expect(box.left).toBeLessThan(width * .08);
				expect(box.bottom).toBeLessThan(height * .08);
			}
		});
	}
});

test('keeps current-condition readings aligned as columns reflow', async ({ page }) => {
	for (const layout of weatherLayouts) {
		const settings: WeatherPresentation = {
			source: 'mock', location: { latitude: 0, longitude: 0 }, layout, unavailable: 'hide', units: 'imperial',
			presentation: { mode: 'current' }, fields: [...availableWeatherFields('current')],
		};
		const view = sampleWeatherView(settings, graphicsSampleStart);
		if (layout === 'lower-third') {
			view.tiles[0]!.readings!.conditionLabel = 'Freezing Rain';
		}
		const width = 800;
		const height = 800;
		await page.setContent(weatherGraphicSvg(settings, view, width, height, () => undefined));

		const labels = page.locator('svg text');
		const wind = labels.filter({ hasText: /^Wind\b/u });
		const gusts = labels.filter({ hasText: /^Gusts\b/u });
		const precipitation = labels.filter({ hasText: /^Precip(?:itation)?\b/u });
		const temperature = labels.filter({ hasText: /^\d+°F?$/u }).first();
		const temperatureUnit = temperature.locator('tspan');
		expect(await temperatureUnit.evaluate(node => parseFloat(getComputedStyle(node).fontSize)))
			.toBeLessThan(await temperature.evaluate(node => parseFloat(getComputedStyle(node).fontSize)));
		const first = (await wind.boundingBox())!;
		const second = (await gusts.boundingBox())!;
		const third = (await precipitation.boundingBox())!;
		if (layout === 'broadcast' || layout === 'today-focus') {
			for (const [previous, next] of [[first, second], [second, third]] as const) {
				if (Math.abs(next.y - previous.y) < 1) {
					expect(next.x).toBeGreaterThan(previous.x + previous.width);
				}
				else {
					expect(next.y).toBeGreaterThan(previous.y + previous.height);
					expect(next.x).toBeCloseTo(first.x);
				}
			}
			if (layout === 'broadcast') {
				for (const label of ['Wind', 'Gusts', 'Precipitation', 'Type', 'Sunrise', 'Sunset', 'Humidity', 'Pressure', 'Visibility']) {
					const heading = page.locator('svg').getByText(label, { exact: true });
					expect(await heading.evaluate(node => node.previousElementSibling?.localName)).toBe('path');
				}
				const windIcon = wind.locator('xpath=preceding-sibling::*[1]');
				const reading = formatWeatherReading('wind', view.tiles[0]!.readings, 'imperial', view.zone ?? 'UTC');
				const windValue = page.locator('svg').getByText(reading, { exact: true });
				const iconBox = (await windIcon.boundingBox())!;
				const valueBox = (await windValue.boundingBox())!;
				expect(await windValue.getAttribute('x')).toBe(await wind.getAttribute('x'));
				expect(iconBox.x + iconBox.width).toBeLessThan(valueBox.x);
				expect(iconBox.y + iconBox.height / 2).toBeGreaterThan(first.y + first.height / 2);
				expect(iconBox.y + iconBox.height / 2).toBeLessThan(valueBox.y + valueBox.height / 2);
				const feelsLike = labels.filter({ hasText: /^Feels Like /u });
				const temperatureBox = (await temperature.boundingBox())!;
				const feelsLikeBox = (await feelsLike.boundingBox())!;
				expect(feelsLikeBox.y).toBeGreaterThan(temperatureBox.y + temperatureBox.height);
				expect(feelsLikeBox.x).toBeLessThan(first.x);
				expect(await feelsLike.evaluate(node => node.previousElementSibling?.localName)).toBe('path');
			}
		}
		else if (layout === 'lower-third') {
			const condition = labels.filter({ hasText: /^Freezing Rain$/u });
			const feelsLike = labels.filter({ hasText: /^Feels Like /u });
			await expect(condition.locator('tspan')).toHaveCount(2);
			const conditionBox = (await condition.boundingBox())!;
			expect((await feelsLike.boundingBox())!.y).toBeGreaterThan(conditionBox.y + conditionBox.height);
			expect(await feelsLike.getAttribute('x')).toBe(await condition.getAttribute('x'));
		}
		else if (layout === 'adaptive') {
			expect(Math.abs(first.x - (await temperature.boundingBox())!.x)).toBeLessThan(3);
			if (Math.abs(second.y - first.y) < 1) {
				expect(second.x).toBeGreaterThan(first.x + first.width);
			}
			else {
				expect(second.x).toBeCloseTo(first.x);
			}
			await expect(wind).toContainText(/^Wind \S/u);
		}
		else if (layout === 'side-rail') {
			const center = (await temperature.boundingBox())!;
			const windCenter = first.x + first.width / 2;
			const gustCenter = second.x + second.width / 2;
			if (Math.abs(second.y - first.y) < 1) {
				expect(windCenter).toBeLessThan(center.x + center.width / 2);
				expect(gustCenter).toBeGreaterThan(windCenter);
			}
			else {
				expect(windCenter).toBeCloseTo(gustCenter);
			}
			await expect(wind).toContainText(/^Wind \S/u);
		}
		else if (layout === 'corner-card') {
			const value = formatWeatherReading('wind', view.tiles[0]!.readings, 'imperial', view.zone ?? 'UTC');
			const valueBox = (await page.locator('svg').getByText(value, { exact: true }).boundingBox())!;
			expect(first.x).toBeCloseTo(valueBox.x);
		}
		if (layout === 'broadcast' || layout === 'lower-third') {
			const hidden = { ...settings, fields: settings.fields.filter(field => field !== 'feelsLike') };
			await page.setContent(weatherGraphicSvg(hidden, view, width, height, () => undefined));
			await expect(page.getByText(/^Feels Like /u)).toHaveCount(0);
		}
	}
});

test('packs Side Rail readings next to their labels and aligns Today Focus headings', async ({ page }) => {
	const settings: WeatherPresentation = {
		source: 'mock', layout: 'side-rail', location: { latitude: 0, longitude: 0 }, units: 'imperial', unavailable: 'hide',
		presentation: { mode: 'forecast', start: 0, end: 3 }, fields: ['temperature', 'wind', 'precipitation'],
	};
	const view = sampleWeatherView(settings, graphicsSampleStart);
	Object.assign(view.tiles[0]!.readings!, { chance: .85, rainAmount: 5.08, snowAmount: 76.2 });
	const width = 1440;
	const height = 500;
	await page.setContent(weatherGraphicSvg(settings, view, width, height, () => undefined));

	const svg = page.locator('svg');
	const wind = svg.getByText('Wind', { exact: true }).first();
	const reading = formatWeatherReading('wind', view.tiles[0]!.readings, settings.units, view.zone ?? 'UTC');
	const value = svg.getByText(reading, { exact: true }).first();
	const label = (await wind.boundingBox())!;
	const windValue = (await value.boundingBox())!;
	const high = (await svg.locator('[aria-label^="High "]').first().boundingBox())!;
	expect(Math.abs(label.x - high.x)).toBeLessThan(3);
	const gap = windValue.x - label.x - label.width;
	expect(gap).toBeGreaterThan(0);
	expect(gap).toBeLessThan(label.height * 3);

	await page.setContent(weatherGraphicSvg({ ...settings, layout: 'today-focus' }, view, width, height, () => undefined));
	const today = (await svg.getByText('TODAY', { exact: true }).boundingBox())!;
	const tomorrow = (await svg.getByText(view.tiles[1]!.heading!.toUpperCase(), { exact: true }).boundingBox())!;
	expect(Math.abs(today.y - tomorrow.y)).toBeLessThan(tomorrow.height / 2);
	const precipitation = svg.getByText('Precipitation', { exact: true });
	await expect(precipitation).toHaveCount(view.tiles.length);
	for (const [index, readingLabel] of (await precipitation.all()).entries()) {
		const probability = Math.round(view.tiles[index]!.readings!.chance! * 100) + '%';
		const position = (await readingLabel.boundingBox())!;
		const amount = (await svg.getByText(probability, { exact: true }).first().boundingBox())!;
		expect(position.y).toBeLessThan(amount.y);
	}
});
