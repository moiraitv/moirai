import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { SECONDS_PER_SCHEDULING_DAY } from '@moirai/shared';
import { scheduleTemplateSchema } from '@moirai/shared/api-contracts';
import { defaultCatalogPageSize } from '../../apps/web/src/catalog-pagination';
import { authenticateAdministrator } from './authentication';
import { resourceEditor } from './resource-editor';

const slotId = randomUUID();
const templates = Array.from({ length: 3 * defaultCatalogPageSize + 1 }, (_, index) => scheduleTemplateSchema.parse({
	id: randomUUID(), name: `Template ${String(index).padStart(3, '0')}`,
	slots: [{ id: slotId, startSeconds: 0, programId: null, filler: { mode: 'disabled' } }],
	boundaries: [{ id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId, targetSeconds: SECONDS_PER_SCHEDULING_DAY, policy: 'hard' }],
	createdAt: '2026-09-20T00:00:00Z', updatedAt: '2026-09-20T00:00:00Z',
}));

test.beforeEach(async ({ page }) => {
	await authenticateAdministrator(page);
	await page.route('**/api/v1/scheduling/overview', route => route.fulfill({ json: {
		programs: [], templates, programStatuses: [], channelSchedules: [],
	} }));
});

test('reaches Template pagination by scrolling on a short screen and jumps to a numbered page', async ({ page }) => {
	await page.route('**/api/v1/capabilities', async route => {
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...await response.json(), publicUrlStatus: 'unreachable-default' } });
	});
	await page.setViewportSize({ width: 320, height: 568 });
	await page.goto('/schedules/templates');
	const list = page.getByRole('region', { name: 'Templates list' });
	const footer = page.locator('.catalog-pagination');
	const navigation = footer.getByRole('navigation', { name: 'Templates pagination' });
	await expect(page.locator('.public-url-warning')).toBeVisible();

	await list.evaluate(element => {
		window.scrollBy(0, Math.max(0, element.getBoundingClientRect().top - window.innerHeight + 60));
		element.scrollTop = element.scrollHeight;
	});
	await expect(list).toBeInViewport();
	await expect(footer).not.toBeInViewport();
	const listPosition = (await list.boundingBox())!;
	await page.mouse.move(listPosition.x + 50, listPosition.y + 20);
	await page.mouse.wheel(0, 500);
	await expect(footer).toBeInViewport({ ratio: 1 });
	await expect(navigation.getByRole('button', { name: /^Page \d+$/u })).toHaveText(['1', '2', '3', '4']);
	expect(await footer.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);

	const lastPage = navigation.getByRole('button', { name: 'Page 4', exact: true });
	await lastPage.click();
	await expect(lastPage).toHaveAttribute('aria-current', 'page');
	await expect(navigation.getByRole('button', { name: 'Next template page' })).toBeDisabled();
	await expect(page.locator('.template-row-identity > a')).toHaveText([templates.at(-1)!.name]);
	await page.reload();
	await expect(lastPage).toHaveAttribute('aria-current', 'page');

	await page.getByRole('searchbox', { name: 'Search templates' }).fill(templates[0]!.name);
	await expect(page.locator('.template-row-identity > a')).toHaveText([templates[0]!.name]);
	await expect(navigation.locator('[aria-current="page"]')).toHaveText('1');
	expect(new URL(page.url()).searchParams.has('page')).toBe(false);
});

test('pins the Template controls while rows scroll and restores the list when the editor closes', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`/schedules/templates?q=Template&page=2&pageSize=${defaultCatalogPageSize}`);
	const search = page.getByRole('searchbox', { name: 'Search templates' });
	const list = page.getByRole('region', { name: 'Templates list' });
	const pagination = page.getByRole('navigation', { name: 'Templates pagination' });
	await expect(search).toBeInViewport();
	await expect(pagination).toBeInViewport();
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	const searchTop = (await search.boundingBox())!.y;
	const paginationTop = (await pagination.boundingBox())!.y;
	const documentTop = await page.evaluate(() => window.scrollY);

	await list.hover();
	await page.mouse.wheel(0, 500);
	await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
	expect((await search.boundingBox())!.y).toBeCloseTo(searchTop, 0);
	expect((await pagination.boundingBox())!.y).toBeCloseTo(paginationTop, 0);
	expect(await page.evaluate(() => window.scrollY)).toBe(documentTop);

	await list.evaluate(element => element.scrollTo({ top: element.scrollHeight }));
	const lastOnPage = templates[2 * defaultCatalogPageSize - 1]!.name;
	const opener = list.getByRole('link', { name: lastOnPage, exact: true });
	await expect(opener).toBeInViewport();
	const position = await list.evaluate(element => element.scrollTop);
	await opener.click();
	await expect(resourceEditor(page, 'template')).toHaveAccessibleName(lastOnPage);
	await page.getByRole('button', { name: 'Close template editor' }).click();
	await expect(resourceEditor(page, 'template')).toBeHidden();
	await expect(opener).toBeFocused();
	await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(position);
	await expect(search).toHaveValue('Template');
	await expect(pagination.locator('[aria-current="page"]')).toHaveText('2');
	await expect(page.getByRole('combobox', { name: 'Templates per page' })).toHaveValue(String(defaultCatalogPageSize));

	await pagination.getByRole('button', { name: 'Page 3', exact: true }).click();
	await expect(pagination.locator('[aria-current="page"]')).toHaveText('3');
	await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(0);
});
