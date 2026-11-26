import { expect } from '@playwright/test';
import { PLAYBACK_IDLE_TIMEOUT, type PlaybackSettings } from '@moirai/shared';
import { test } from './fixture';
import { authenticateAdministrator } from '../authentication';

// Exercise the real bundled manifest and guide anchors, including focus restoration.
test('opens Settings card help at the matching tab guide section', async ({ page, documentationServer }) => {
	await page.goto(documentationServer.url);
	await authenticateAdministrator(page);
	await page.goto('/settings');
	await expect(page.getByRole('button', { name: 'Help with Settings', exact: true })).toHaveCount(0);
	const sections = [
		['Playback', 'Playback capacity', 'settings/playback', 'playback-capacity', 'Maximum active channel sessions'],
		['Playback', 'Audio selection defaults', 'settings/playback', 'audio-selection-defaults', 'Preferred language code'],
		['Playback', 'Filler', 'settings/playback', 'filler', 'Warn when filler supplies less than'],
		['Playback', 'Viewing preferences', 'settings/playback', 'viewing-preferences', 'View Current Scores'],
		['Playback', 'Playback status', 'settings/playback', 'playback-status', 'Refresh Status'],
		['Media Servers', 'Media library servers', 'playback/settings', 'media-library-servers', 'Add Media Server'],
		['Data Sources', 'AI Providers', 'settings/ai', 'ai-provider', 'Custom'],
		['Data Sources', 'Weather Sources', 'settings/data-sources', 'weather-sources', 'Test Connection'],
		['Backups', 'Backup & Restore', 'settings/backups', 'backup-and-restore', 'exclude'],
		['Backups', 'Automatic Backup', 'settings/backups', 'automatic-backup', 'Backup interval'],
		['Backups', 'Backups', 'settings/backups', 'backups', 'Create Backup'],
	] as const;
	for (const [tab, title, guide, anchor, content] of sections) {
		await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
		const button = page.getByRole('button', { name: `Help with ${title}`, exact: true });
		await button.click();
		const drawer = page.getByRole('dialog');
		await expect(drawer).toBeFocused();
		await expect(drawer.getByRole('heading', { name: title, exact: true })).toBeVisible();
		await expect(drawer.locator('.help-markdown')).toContainText(content);
		const fullGuide = drawer.getByRole('link', { name: 'Open full guide' });
		await expect(fullGuide).toHaveAttribute('href', `/help/${guide}.html#${anchor}`);
		const popup = page.waitForEvent('popup');
		await fullGuide.click();
		const guidePage = await popup;
		await expect(guidePage.locator(`h2#${anchor}`)).toBeVisible();
		await expect(guidePage.locator('.VPSidebar').getByText('Settings', { exact: true })).toBeVisible();
		await guidePage.close();
		await page.keyboard.press('Escape');
		await expect(drawer).toBeHidden();
		await expect(button).toBeFocused();
	}
	// The adjacent help control must not expand the automatic policy or change its switch.
	await expect(page.getByRole('button', { name: 'Automatic Backup', exact: true })).toHaveAttribute('aria-expanded', 'false');
	await expect(page.getByRole('switch', { name: 'Enable automatic backups' })).toBeChecked();
});

test('saves and resets the channel idle timeout with keyboard steps', async ({ page }) => {
	const csrfToken = await authenticateAdministrator(page);
	const url = '/api/v1/playback/settings';
	const baseline: PlaybackSettings = await (await page.request.get(url)).json();
	const { min, max, step } = PLAYBACK_IDLE_TIMEOUT;
	try {
		await page.goto('/settings/playback');
		const slider = page.getByRole('slider', { name: 'Channel idle timeout' });
		const save = page.getByRole('button', { name: 'Save Playback Settings' });
		await expect(slider).toHaveValue(String(baseline.idleTimeoutSeconds));
		await slider.press('Home');
		await expect(slider).toHaveValue(String(min));
		await slider.press('End');
		await expect(slider).toHaveValue(String(max));
		await slider.press('ArrowLeft');
		const selected = baseline.idleTimeoutSeconds === max - step ? max - 2 * step : max - step;
		if (selected === max - 2 * step) {
			await slider.press('ArrowLeft');
		}
		await expect(slider).toHaveAttribute('aria-valuetext', `${selected} seconds`);
		await save.click();
		await expect(save).toBeDisabled();
		await expect.poll(async () => (await (await page.request.get(url)).json()).idleTimeoutSeconds).toBe(selected);
		await page.reload();
		await expect(slider).toHaveValue(String(selected));
		await slider.press('Home');
		await page.getByRole('button', { name: 'Reset Playback settings draft', exact: true }).click();
		await page.getByRole('button', { name: 'Confirm Reset Playback settings draft', exact: true }).click();
		await expect(slider).toHaveValue(String(selected));
		await expect(save).toBeDisabled();
	}
	finally {
		const restored = await page.request.put(url, { headers: { 'x-moirai-csrf': csrfToken }, data: baseline });
		expect(restored.ok()).toBe(true);
	}
});
