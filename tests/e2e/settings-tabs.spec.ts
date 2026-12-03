import { expect, test } from '@playwright/test';
import { authenticateAdministrator } from './authentication';

test('retains independent settings drafts across keyboard tab switches and protects page departure', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/settings');
	const playback = page.getByRole('tab', { name: /^Playback/ });
	const mediaServers = page.getByRole('tab', { name: /^Media Servers/ });
	const dataSources = page.getByRole('tab', { name: /^Data Sources/ });
	const backups = page.getByRole('tab', { name: /^Backups/ });
	const dataSourcesPanel = page.getByRole('tabpanel', { name: /^Data Sources/ });
	const apiKey = dataSourcesPanel.getByRole('region', { name: 'AI Providers' }).getByLabel('API Key');
	const capacity = page.getByRole('spinbutton', { name: /^Maximum active channel sessions/ });
	const saved = await capacity.inputValue();
	await capacity.fill(saved === '6' ? '7' : '6');
	await expect(playback).toHaveAccessibleName(/Unsaved changes/);
	await playback.focus();
	await page.keyboard.press('ArrowRight');
	await expect(mediaServers).toBeFocused();
	await expect(mediaServers).toHaveAttribute('aria-selected', 'true');
	await page.keyboard.press('ArrowRight');
	await expect(dataSources).toBeFocused();
	await expect(dataSources).toHaveAttribute('aria-selected', 'true');
	await expect(dataSourcesPanel.getByRole('heading', { level: 2 })).toHaveText(['AI Providers', 'Intro/Credit Markers', 'Weather Sources']);
	await apiKey.fill('draft-key-for-tab-test');
	await expect(dataSources).toHaveAccessibleName(/Unsaved changes/);
	await dataSources.focus();
	await page.keyboard.press('ArrowRight');
	await expect(backups).toBeFocused();
	await page.getByRole('button', { name: 'Automatic Backup', exact: true }).click();
	const interval = page.getByLabel('Backup interval (days)');
	const savedInterval = await interval.inputValue();
	await interval.fill(savedInterval === '3' ? '4' : '3');
	await expect(backups).toHaveAccessibleName(/Unsaved changes/);
	await backups.focus();
	await page.keyboard.press('ArrowRight');
	await expect(playback).toBeFocused();
	await expect(capacity).toHaveValue(saved === '6' ? '7' : '6');
	await page.getByRole('button', { name: 'Save Playback Settings', exact: true }).click();
	await expect(playback).not.toHaveAccessibleName(/Unsaved changes/);
	await expect(dataSources).toHaveAccessibleName(/Unsaved changes/);
	await expect(backups).toHaveAccessibleName(/Unsaved changes/);
	await page.getByRole('link', { name: 'Quick Setup', exact: true }).click();
	await expect(page.getByRole('alertdialog', { name: 'Discard Unsaved Changes?' })).toContainText('Data Sources, Backups');
	await page.getByRole('button', { name: 'Keep Editing', exact: true }).click();
	await dataSources.click();
	await expect(apiKey).toHaveValue('draft-key-for-tab-test');
	await page.getByRole('button', { name: 'Reset AI settings draft', exact: true }).click();
	await page.getByRole('button', { name: 'Confirm Reset AI settings draft', exact: true }).click();
	await expect(apiKey).toHaveValue('');
	await expect(dataSources).not.toHaveAccessibleName(/Unsaved changes/);
	await expect(backups).toHaveAccessibleName(/Unsaved changes/);
	await backups.click();
	await expect(interval).toHaveValue(savedInterval === '3' ? '4' : '3');
});

test('exposes hidden-tab failures and distinguishes pending playback data from saved summaries', async ({ page }) => {
	await authenticateAdministrator(page);
	let release!: () => void;
	const pending = new Promise<void>(resolve => {
		release = resolve;
	});
	await page.route('**/api/v1/playback/settings', async route => {
		await pending;
		await route.continue();
	});
	await page.route('**/api/v1/ai/settings', route => route.fulfill({ status: 503, json: { message: 'AI temporarily unavailable' } }));
	await page.route('**/api/v1/backups', route => route.fulfill({ status: 503, json: { message: 'Backup volume unavailable' } }));
	await page.goto('/settings');
	const warning = page.getByRole('button', { name: /^Break budget warnings/ });
	await expect(warning).toContainText('Loading…');
	await expect(warning).not.toContainText('80%');
	await expect(page.getByText('Loading audio selection defaults…', { exact: true })).toBeVisible();
	await expect(page.getByRole('textbox', { name: /^Preferred language code/ })).toHaveCount(0);
	const dataSources = page.getByRole('tab', { name: /^Data Sources/ });
	const backups = page.getByRole('tab', { name: /^Backups/ });
	await expect(dataSources).toHaveAccessibleName(/Needs attention/);
	await expect(backups).toHaveAccessibleName(/Needs attention/);
	release();
	await expect(warning).toContainText('Below');
	await dataSources.click();
	await expect(page.getByRole('region', { name: 'AI Providers' }).getByRole('alert')).toContainText('AI temporarily unavailable');
	await backups.click();
	await expect(page.getByRole('tabpanel', { name: /^Backups/ }).getByRole('alert')).toContainText('Backup volume unavailable');
	await expect(page.getByText('No saved backups yet.')).toBeHidden();
});

test('keeps collapsed playback drafts, keeps disclosure focus and fits narrow viewports with reduced motion', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.goto('/settings');
	const warning = page.getByRole('button', { name: /^Break budget warnings/ });
	await expect(warning).toHaveAttribute('aria-expanded', 'false');
	const slider = page.getByRole('slider', { name: 'Warn when filler supplies less than (%)' });
	await expect(slider).toBeHidden();
	await warning.click();
	await slider.fill('45');
	await warning.click();
	await expect(slider).toBeHidden();
	await expect(warning).toBeFocused();
	await expect(warning).toContainText('Unsaved');
	await warning.click();
	await expect(slider).toHaveValue('45');
	await slider.focus();
	await page.getByRole('tab', { name: /^Data Sources/ }).click();
	await page.getByRole('tab', { name: /^Playback/ }).click();
	await expect(slider).toHaveValue('45');
	await page.getByRole('button', { name: /^Global fallback filler/ }).click();
	await page.getByRole('button', { name: 'Engine details', exact: true }).click();
	for (const width of [320, 390, 1440]) {
		await page.setViewportSize({ width, height: 900 });
		await expect(page.getByRole('button', { name: 'Save Playback Settings' })).toBeInViewport();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	}
	await page.screenshot({ path: 'test-results/settings-tabs-desktop.png', fullPage: true });
	await page.getByRole('tab', { name: /^Backups/ }).click();
	await page.getByRole('button', { name: 'Automatic Backup', exact: true }).click();
	for (const width of [320, 390]) {
		await page.setViewportSize({ width, height: 844 });
		await expect(page.getByRole('button', { name: 'Save Backup Settings' })).toBeInViewport();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	}
	await page.screenshot({ path: 'test-results/settings-backups-mobile.png', fullPage: true });
});


test('keeps the automatic backup switch independent while one disclosure reveals all policy details', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/settings');
	await page.getByRole('tab', { name: /^Backups/ }).click();
	const tab = page.getByRole('tabpanel', { name: /^Backups/ });
	const disclosure = tab.getByRole('button', { name: 'Automatic Backup', exact: true });
	const enabled = tab.getByRole('switch', { name: 'Enable automatic backups' });
	await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
	await expect(tab.getByLabel('Backup interval (days)')).toBeHidden();
	const baselineEnabled = await enabled.isChecked();
	await enabled.setChecked(!baselineEnabled);
	await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
	await expect(tab.getByRole('button', { name: 'Save Backup Settings' })).toBeEnabled();
	await disclosure.click();
	await expect(tab.getByLabel('Backup interval (days)')).toBeVisible();
	await expect(tab.getByLabel('Automatic backups to retain')).toBeVisible();
	await expect(tab.locator('.backup-details code')).toBeVisible();
	await tab.getByRole('button', { name: 'Reset Backup settings draft', exact: true }).click();
	await tab.getByRole('button', { name: 'Confirm Reset Backup settings draft', exact: true }).click();
	await expect(enabled).toBeChecked({ checked: baselineEnabled });
	await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
	await disclosure.click();
	await expect(tab.getByLabel('Backup interval (days)')).toBeHidden();
	await expect(tab.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible();
});

test('links Settings tabs and preserves drafts through tab history navigation', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/settings?tab=media-servers&example=kept#details');
	await expect(page).toHaveURL(/\/settings\/media-servers\?example=kept#details$/);
	await expect(page.getByRole('tab', { name: /^Media Servers/ })).toHaveAttribute('aria-selected', 'true');
	await page.getByRole('tab', { name: /^Data Sources/ }).click();
	await expect(page).toHaveURL(/\/settings\/data-sources\?example=kept#details$/);
	await expect(page.getByRole('tab', { name: /^Data Sources/ })).toHaveAttribute('aria-selected', 'true');
	await page.getByRole('tab', { name: /^Backups/ }).click();
	await expect(page).toHaveURL(/\/settings\/backups\?example=kept#details$/);
	expect(new URL(page.url()).searchParams.get('example')).toBe('kept');
	expect(new URL(page.url()).hash).toBe('#details');
	await page.reload();
	await expect(page.getByRole('tab', { name: /^Backups/ })).toHaveAttribute('aria-selected', 'true');
	await page.goto('/settings?tab=unknown&example=kept');
	await expect(page).toHaveURL(/\/settings\/playback\?example=kept$/);
	await expect(page.getByRole('tab', { name: /^Playback/ })).toHaveAttribute('aria-selected', 'true');
	const capacity = page.getByRole('spinbutton', { name: /^Maximum active channel sessions/ });
	const saved = await capacity.inputValue();
	const changed = saved === '6' ? '7' : '6';
	await capacity.fill(changed);
	await page.getByRole('tab', { name: /^Data Sources/ }).click();
	await expect(page).toHaveURL(/\/settings\/data-sources\?example=kept$/);
	await page.goBack();
	await expect(page.getByRole('tab', { name: /^Playback/ })).toHaveAttribute('aria-selected', 'true');
	await expect(capacity).toHaveValue(changed);
	await page.goForward();
	await expect(page.getByRole('tab', { name: /^Data Sources/ })).toHaveAttribute('aria-selected', 'true');
	await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('opens Settings section permalinks and supports native new-tab links', async ({ page, context }) => {
	await authenticateAdministrator(page);
	for (const [section, label] of [['playback', 'Playback'], ['media-servers', 'Media Servers'], ['data-sources', 'Data Sources'], ['backups', 'Backups']]) {
		await page.goto(`/settings/${section}`);
		const tab = page.getByRole('tab', { name: new RegExp(`^${label}`) });
		await expect(tab).toHaveAttribute('aria-selected', 'true');
		await expect(tab).toHaveAttribute('href', `/settings/${section}`);
		await expect(page.locator('.primary-nav').getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('aria-current', 'page');
		await page.reload();
		await expect(tab).toHaveAttribute('aria-selected', 'true');
	}

	const dataSources = page.getByRole('tab', { name: /^Data Sources/ });
	const opened = context.waitForEvent('page');
	await dataSources.click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
	const other = await opened;
	await expect(other).toHaveURL(/\/settings\/data-sources$/);
	await expect(other.getByRole('tab', { name: /^Data Sources/ })).toHaveAttribute('aria-selected', 'true');
	await expect(page).toHaveURL(/\/settings\/backups$/);
	await other.close();
});

test('shows the 404 page at either retired AI Settings URL', async ({ page }) => {
	await authenticateAdministrator(page);
	for (const url of ['/settings/ai', '/settings?tab=ai&example=kept#details']) {
		await page.goto(url);
		await expect(page.getByRole('heading', { name: 'Page Not Found' })).toBeVisible();
		await expect(page).toHaveURL(url);
		await page.getByRole('link', { name: 'Settings', exact: true }).click();
		await expect(page).toHaveURL('/settings/playback');
	}
});

test('links XMLTV source tabs without reopening or clearing the editor draft', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/playback/guide-templates');
	await page.getByRole('button', { name: 'Duplicate', exact: true }).first().click();
	const dialog = page.getByRole('dialog');
	await expect(dialog).toBeVisible();
	await expect(page).toHaveURL(/tab=channel/);
	await dialog.getByRole('tab', { name: 'Movie', exact: true }).click();
	await expect(page).toHaveURL(/tab=movie/);
	await page.reload();
	await expect(dialog.getByRole('tab', { name: 'Movie', exact: true })).toHaveAttribute('aria-selected', 'true');
	const source = dialog.getByRole('textbox', { name: 'Movie template (Liquid)', exact: true });
	await source.fill('<!-- retained movie draft -->');
	await dialog.getByRole('tab', { name: 'Episode', exact: true }).click();
	await expect(page).toHaveURL(/tab=episode/);
	await page.goBack();
	await expect(dialog.getByRole('tab', { name: 'Movie', exact: true })).toHaveAttribute('aria-selected', 'true');
	await expect(source).toHaveValue('<!-- retained movie draft -->');
	await page.goForward();
	await expect(dialog.getByRole('tab', { name: 'Episode', exact: true })).toHaveAttribute('aria-selected', 'true');
	await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('sizes Engine details to its quick-look content and preserves dismissal', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.route('**/api/v1/playback/status', async route => {
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...await response.json(), engineVersion: 'ErsatzTV 26.10', contractRevision: '0123456789abcdef' } });
	});
	await page.goto('/settings/playback');
	const trigger = page.getByRole('button', { name: 'Engine details', exact: true });
	const popup = page.getByRole('tooltip');
	await expect(page.locator('.settings-status-title')).toBeVisible();
	for (const width of [1440, 390, 320]) {
		await page.setViewportSize({ width, height: 844 });
		const before = await page.locator('.settings-status').boundingBox();
		await trigger.click();
		await expect(popup).toBeVisible();
		await expect(popup).toContainText('ErsatzTV 26.10');
		await expect(popup).toContainText('0123456789ab');
		const bounds = await popup.boundingBox();
		expect(bounds!.height).toBeLessThan(160);
		expect(bounds!.x).toBeGreaterThanOrEqual(0);
		expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
		expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(844);
		expect(await page.locator('.settings-status').boundingBox()).toEqual(before);
		await page.screenshot({ path: `test-results/engine-details-${width}.png` });
		await page.keyboard.press('Escape');
		await expect(popup).toBeHidden();
		await expect(trigger).toBeFocused();
		await trigger.click();
		await page.getByRole('heading', { name: 'Settings', exact: true }).click();
		await expect(popup).toBeHidden();
	}

	// An already-open popup must not retain coordinates from the larger viewport.
	await page.setViewportSize({ width: 1440, height: 844 });
	await trigger.click();
	await expect(popup).toBeVisible();
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(popup).toBeHidden();
	await expect(trigger).toHaveAttribute('aria-expanded', 'false');
	await trigger.click();
	await expect(popup).toBeInViewport();
	await page.setViewportSize({ width: 844, height: 390 });
	await expect(popup).toBeHidden();
	await expect(trigger).toHaveAttribute('aria-expanded', 'false');
	await trigger.click();
	await expect(popup).toBeInViewport();
	await page.keyboard.press('Escape');
	await expect(trigger).toBeFocused();
});


test('dismisses Engine details when the page or a nested container scrolls', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.setViewportSize({ width: 1440, height: 600 });
	await page.goto('/settings/playback');
	await page.getByRole('button', { name: /^Global fallback filler/ }).click();
	const trigger = page.getByRole('button', { name: 'Engine details', exact: true });
	const popup = page.getByRole('tooltip');
	await trigger.click();
	await expect(popup).toBeVisible();
	const initialScroll = await page.evaluate(() => window.scrollY);
	await page.mouse.move(1000, 450);
	await page.mouse.wheel(0, 250);
	await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(initialScroll);
	await expect(popup).toBeHidden();
	await expect(trigger).toHaveAttribute('aria-expanded', 'false');
	await trigger.click();
	await expect(popup).toBeInViewport();

	// A nested scrolling ancestor emits non-bubbling events too.
	await page.keyboard.press('Escape');
	await page.addStyleTag({ content: '.app-content { height: 500px; overflow-y: auto; }' });
	await trigger.click();
	await expect(popup).toBeVisible();
	const scroller = page.locator('.app-content');
	const initialNestedScroll = await scroller.evaluate(element => element.scrollTop);
	await scroller.evaluate(element => {
		element.scrollTop += 200;
	});
	await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(initialNestedScroll);
	await expect(popup).toBeHidden();
	await expect(trigger).toHaveAttribute('aria-expanded', 'false');
	await trigger.click();
	await expect(popup).toBeInViewport();
	await page.keyboard.press('Escape');
	await expect(popup).toBeHidden();
	await expect(trigger).toBeFocused();
});

test('saves global audio defaults, validates fields and retains the draft after a failed save', async ({ page }) => {
	const csrfToken = await authenticateAdministrator(page);
	const baseline = await (await page.request.get('/api/v1/playback/settings')).json();
	await page.goto('/settings/playback');
	const card = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Audio selection defaults', exact: true }) });
	const language = card.getByRole('textbox', { name: /^Preferred language code/ });
	const title = card.getByRole('textbox', { name: /^Preferred audio title/ });
	const save = page.getByRole('button', { name: 'Save Playback Settings', exact: true });
	try {
		await expect(language).toBeVisible();
		await expect(language).toHaveAttribute('placeholder', 'Any language');
		await language.fill('EN');
		await title.fill('Original Surround');
		await save.click();
		await expect(save).toBeDisabled();
		await page.reload();
		await expect(language).toHaveValue('en');
		await expect(title).toHaveValue('Original Surround');
		expect((await (await page.request.get('/api/v1/playback/settings')).json()).audioPreferences)
			.toEqual({ language: 'en', title: 'Original Surround' });

		await language.fill('x');
		await title.focus();
		await expect(language).toHaveAttribute('aria-invalid', 'true');
		await expect(card.locator('.field-error')).toBeVisible();
		await expect(save).toBeDisabled();
		await page.getByRole('button', { name: 'Reset Playback settings draft', exact: true }).click();
		await page.getByRole('button', { name: 'Confirm Reset Playback settings draft', exact: true }).click();
		await expect(language).toHaveValue('en');
		await expect(language).not.toHaveAttribute('aria-invalid', 'true');
		await expect(save).toBeDisabled();

		await language.fill('fr');
		await title.fill('Commentary');
		await page.getByRole('button', { name: 'Reset Playback settings draft', exact: true }).click();
		await page.getByRole('button', { name: 'Confirm Reset Playback settings draft', exact: true }).click();
		await expect(title).toHaveValue('Original Surround');
		await expect(language).toHaveValue('en');
		await language.fill('fr');
		await page.route('**/api/v1/playback/settings', async route => {
			if (route.request().method() === 'PUT') {
				await route.fulfill({ status: 503, json: { message: 'Settings temporarily unavailable' } });
			}
			else {
				await route.continue();
			}
		});
		await save.click();
		await expect(page.getByRole('alert').filter({ hasText: 'Settings temporarily unavailable' })).toBeVisible();
		await expect(language).toHaveValue('fr');
		await expect(save).toBeEnabled();
		await page.unroute('**/api/v1/playback/settings');
		let releaseSave!: () => void;
		const pendingSave = new Promise<void>(resolve => {
			releaseSave = resolve;
		});
		await page.route('**/api/v1/playback/settings', async route => {
			await pendingSave;
			await route.continue();
		});
		const saved = page.waitForResponse(response => response.url().endsWith('/api/v1/playback/settings') && response.request().method() === 'PUT');
		try {
			await save.click();
			await expect(language).toBeDisabled();
			await expect(title).toBeDisabled();
		}
		finally {
			releaseSave();
		}
		await saved;
		await expect(language).toBeEnabled();
		await expect(save).toBeDisabled();
		await page.unroute('**/api/v1/playback/settings');
		await page.reload();
		await expect(language).toHaveValue('fr');
		await language.fill('');
		await title.fill('');
		await save.click();
		await expect(save).toBeDisabled();
		expect((await (await page.request.get('/api/v1/playback/settings')).json()).audioPreferences).toEqual({});
	}
	finally {
		await page.unroute('**/api/v1/playback/settings');
		const restored = await page.request.put('/api/v1/playback/settings', { headers: { 'x-moirai-csrf': csrfToken }, data: baseline });
		expect(restored.ok()).toBe(true);
	}
});
