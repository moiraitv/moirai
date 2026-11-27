import { resourceEditor } from './resource-editor';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { authenticateAdministrator } from './authentication';
import { catalogPageSizes } from '../../apps/web/src/catalog-pagination';

test('preserves catalog page, scroll, filters and selection when closing a Program editor', async ({ page }) => {
	const [pageSize] = catalogPageSizes;
	const lastIndex = 2 * pageSize - 1;
	const lastName = `Scroll fixture ${String(lastIndex).padStart(2, '0')}`;
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const ids: string[] = [];
	try {
		for (let index = 0; index <= lastIndex; index += 1) {
			const response = await page.request.post('/api/v1/programs', { headers, data: {
				name: `Scroll fixture ${String(index).padStart(2, '0')}`, config: { type: 'content',
					source: { type: 'library-query', libraryId: randomUUID() }, strategy: { type: 'sequential' } },
			} });
			expect(response.ok()).toBe(true);
			ids.push((await response.json()).id);
		}
		await page.goto(`/schedules/programs?q=Scroll&page=2&pageSize=${pageSize}`);
		const list = page.locator('.program-management-list');
		await expect(list).toBeVisible();
		await list.evaluate(element => {
			element.scrollTop = element.scrollHeight;
		});
		const opener = page.getByRole('button', { name: lastName, exact: true });
		await expect(opener).toBeVisible();
		const position = await list.evaluate(element => element.scrollTop);
		expect(position).toBeGreaterThan(0);
		await opener.click();
		await page.getByRole('link', { name: 'Edit Program', exact: true }).click();
		await expect(resourceEditor(page, 'program')).toBeVisible();
		await page.getByRole('button', { name: 'Close program editor' }).click();
		await expect(resourceEditor(page, 'program')).toBeHidden();
		await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(position);
		const query = new URL(page.url()).searchParams;
		expect(query.get('page')).toBe('2');
		expect(query.get('pageSize')).toBe(String(pageSize));
		expect(query.get('q')).toBe('Scroll');
		expect(query.get('selected')).toBe(ids[lastIndex]);
		await page.getByRole('button', { name: 'Close program inspector' }).click();
		await expect(opener).toBeFocused();
	}
	finally {
		for (const id of ids) {
			await page.request.delete(`/api/v1/programs/${id}`, { headers });
		}
	}
});
