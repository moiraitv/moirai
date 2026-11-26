import { resourceEditor } from '../resource-editor';
import { expect } from '@playwright/test';
import { authenticateAdministrator } from '../authentication';
import { test } from './fixture';
import { capture } from './capture';

test('manages reusable external resolvers and assigns one to an HLS Program', { tag: '@docs-screenshot' }, async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/playback/external-resolvers');
	await expect(page.getByRole('heading', { name: 'Direct URL' })).toBeVisible();
	await page.getByRole('button', { name: 'New Resolver' }).click();
	const editor = resourceEditor(page, 'external resolver');
	await editor.getByLabel('Name', { exact: true }).fill('Harbor Camera');
	await editor.getByLabel('Allowed public origins').fill('https://*.example.com');
	await editor.getByLabel('JavaScript').fill('async function resolve(inputUrl) {\n\tconst response = await http.get(inputUrl);\n\treturn JSON.parse(response.text);\n}');
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	const saved = resourceEditor(page, 'external resolver');
	await expect(saved.getByRole('status').getByText('External Resolver saved.')).toBeVisible();
	await page.getByRole('button', { name: 'Close external resolver' }).click();
	await expect(page.getByRole('heading', { name: 'Harbor Camera' })).toBeVisible();
	await capture(page, 'external-resolvers.png');

	await page.goto('/schedules/programs/new');
	await page.getByRole('radiogroup', { name: 'Program type' }).getByText('External Media', { exact: true }).click();
	await page.getByRole('textbox', { name: /^Name\b/u }).fill('Harbor Camera Live');
	await page.getByRole('combobox', { name: 'Source type', exact: true }).selectOption('hls-live');
	const resolver = page.getByRole('combobox', { name: 'Resolver', exact: true });
	await expect(resolver).toHaveValue('');
	await resolver.selectOption({ label: 'Harbor Camera' });
	await page.getByLabel('Source URL', { exact: true }).fill('https://harbor.example.com/player');
	await capture(page, 'program-external-hls-resolver.png');
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await page.getByRole('button', { name: 'Close program editor' }).click();
	await page.getByText('Harbor Camera Live', { exact: true }).first().click();
	await expect(page.locator('.program-inspector')).toContainText('Harbor Camera');
	await expect(page.locator('.program-inspector')).toContainText('https://harbor.example.com/player');
});
