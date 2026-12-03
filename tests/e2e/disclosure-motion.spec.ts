import { expect, test } from '@playwright/test';
import { authenticateAdministrator } from './authentication';

test('animates Advanced and surrounding AI controls while preserving its draft and focus', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.goto('/settings/data-sources');
	await expect(page.getByRole('combobox', { name: 'Provider', exact: true })).toBeVisible();
	const advanced = page.getByRole('button', { name: 'AI Providers', exact: true });
	const content = page.locator('.ai-settings-advanced > .form-disclosure-content');
	const model = page.getByRole('textbox', { name: 'Custom model ID', exact: true });
	await expect(model).toBeHidden();
	await advanced.click();
	await expect(advanced).toHaveAttribute('aria-expanded', 'true');
	const surrounding = [
		page.locator('.ai-settings-panel > footer'),
		page.getByRole('region', { name: 'Intro/Credit Markers', exact: true }),
		page.getByRole('region', { name: 'Weather Sources', exact: true }),
	];
	const durations = await Promise.all([content, ...surrounding].map(section => section.evaluate(element => element.getAnimations()
		.filter(animation => animation.playState === 'running')
		.map(animation => animation.effect?.getTiming().duration))));
	for (const duration of durations) {
		expect(duration).toContain(350);
	}
	await model.fill('preserved-motion-draft');
	await advanced.click();
	await expect(model).toBeHidden();
	await expect(advanced).toBeFocused();
	await advanced.click();
	await expect(model).toHaveValue('preserved-motion-draft');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await advanced.click();
	await expect(model).toBeHidden();
	expect(await content.evaluate(element => element.getAnimations().length)).toBe(0);
	await page.keyboard.press('Enter');
	await expect(model).toBeVisible();
	expect(await content.evaluate(element => element.getAnimations().length)).toBe(0);
	for (const width of [1440, 390, 320]) {
		await page.setViewportSize({ width, height: 844 });
		await model.scrollIntoViewIfNeeded();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		const save = page.getByRole('region', { name: 'AI Providers', exact: true }).getByRole('button', { name: 'Save AI Settings', exact: true });
		await save.scrollIntoViewIfNeeded();
		await expect(save).toBeInViewport();
		await expect(model).toHaveValue('preserved-motion-draft');
		await page.screenshot({ path: `test-results/ai-advanced-${width}.png` });
	}
});

test('animates nested warning help and removes collapsed content from focus', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.goto('/settings/playback');
	await page.getByRole('button', { name: /^Break budget warnings/ }).click();
	const help = page.getByRole('button', { name: 'How warnings work', exact: true });
	await help.click();
	const content = page.locator('.settings-help > .form-disclosure-content');
	await expect(content).toBeVisible();
	expect(await content.evaluate(element => element.getAnimations().some(animation => animation.playState === 'running'))).toBe(true);
	await help.click();
	await expect(content).toBeHidden();
	await expect(content).toHaveAttribute('inert', '');
	await expect(help).toBeFocused();
});
