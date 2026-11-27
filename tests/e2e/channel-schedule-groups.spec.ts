import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { channelSchema } from '@moirai/shared/api-contracts';
import { authenticateAdministrator } from './authentication';

test('groups schedule cards by channel number after search filtering', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const family = String(1000 + Math.floor(Math.random() * 8000));
	const marker = randomUUID();
	for (const [suffix, name] of [['10', 'Beta'], ['2', 'Alpha']]) {
		const response = await page.request.post('/api/v1/channels', {
			headers,
			data: { number: `${family}.${suffix}`, name: `${marker} ${name}` },
		});
		expect(response.ok(), await response.text()).toBe(true);
	}

	await page.goto('/schedules/channels');
	const search = page.getByRole('searchbox', { name: 'Search channels' });
	await search.fill(marker);
	await expect(page.getByRole('heading', { name: `${family} channels` })).toBeVisible();
	await expect(page.locator('.schedule-channel-card .schedule-channel-title')).toHaveText([
		`${family}.2·${marker} Alpha`,
		`${family}.10·${marker} Beta`,
	]);

	await search.fill(`${marker} Alpha`);
	await expect(page.getByRole('heading', { name: `${family} channels` })).toHaveCount(0);
	await expect(page.locator('.schedule-channel-card')).toHaveCount(1);
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
	test(`keeps the Channel Schedules header pinned while scrolling all channels at ${viewport.width}px`, async ({ page }) => {
		const channels = Array.from({ length: 53 }, (_, index) => channelSchema.parse({
			id: randomUUID(), name: `Schedule channel ${String(index + 1).padStart(2, '0')}`,
			number: `${200 + Math.floor(index / 10) * 10}.${index % 10 + 1}`,
			createdAt: '2026-09-20T00:00:00Z', updatedAt: '2026-09-20T00:00:00Z',
		}));
		await authenticateAdministrator(page);
		await page.route('**/api/v1/channels', route => route.fulfill({ json: channels }));
		await page.route('**/api/v1/scheduling/overview', route => route.fulfill({ json: {
			programs: [], templates: [], programStatuses: [], channelSchedules: [],
		} }));

		await page.setViewportSize(viewport);
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await page.goto('/schedules/channels');
		const heading = page.getByRole('heading', { name: 'Channel Schedules', exact: true });
		const search = page.getByRole('searchbox', { name: 'Search channels' });
		const list = page.getByRole('region', { name: 'Channel schedule list' });
		const cards = list.getByRole('article');
		await expect(cards).toHaveCount(channels.length);
		await expect(list.getByRole('heading', { name: '200 channels' })).toBeInViewport();
		const firstCard = await cards.first().evaluate(card => ({ content: card.scrollHeight, visible: card.clientHeight }));
		expect(firstCard.content).toBeLessThanOrEqual(firstCard.visible);
		await expect(heading).toBeInViewport();
		await expect(search).toBeInViewport();
		const headingTop = (await heading.boundingBox())!.y;
		const searchTop = (await search.boundingBox())!.y;
		const documentTop = await page.evaluate(() => window.scrollY);

		await list.hover();
		await page.mouse.wheel(0, 500);
		await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
		expect((await heading.boundingBox())!.y).toBeCloseTo(headingTop, 0);
		expect((await search.boundingBox())!.y).toBeCloseTo(searchTop, 0);
		expect(await page.evaluate(() => window.scrollY)).toBe(documentTop);

		const lastChannel = channels.at(-1)!.name;
		const lastTitle = cards.last().getByText(lastChannel, { exact: true });
		await lastTitle.scrollIntoViewIfNeeded();
		await expect(lastTitle).toBeInViewport();
		await list.evaluate(element => element.scrollTo({ top: element.scrollHeight }));
		await expect(cards.last().getByRole('link', { name: 'Create Program' })).toBeInViewport({ ratio: 1 });
		await expect(page.locator('.catalog-pagination')).toHaveCount(0);

		await search.fill(lastChannel);
		await expect(cards).toHaveCount(1);
		await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(0);
	});
}
