import { resourceEditor } from './resource-editor';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Locator } from '@playwright/test';
import { emptyGraphicsContext, emptyGraphicsMedia, graphicsExampleIds, graphicsSampleFrame, MAX_GRAPHICS_TEXT_LENGTH, sampleGraphicsContext } from '@moirai/shared';
import { parse } from 'yaml';
import { authenticateAdministrator } from './authentication';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

async function addLayer(editor: Locator, kind: 'media' | 'text' | 'shape' | 'clock'): Promise<void> {
	await editor.getByRole('button', { name: 'Add layer', exact: true }).click();
	await editor.getByRole('button', { name: `Add ${kind}`, exact: true }).click();
}

test('opens Graphics below Filler and edits a protected example through visual and YAML modes', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics');

	const graphics = page.getByRole('link', { name: 'Graphics', exact: true });
	await expect(graphics).toBeVisible();
	expect(await graphics.evaluate(link => link.previousElementSibling?.textContent?.trim())).toBe('Filler');
	const examples = page.locator('article').filter({ hasText: 'Example' });
	await expect(examples).toHaveCount(graphicsExampleIds.length);
	await expect(examples.getByRole('heading')).toHaveText([
		'Corner Watermark', 'Now Playing & Up Next', 'Channel ID', 'Animated Corner Bug', 'Live Clock', 'Upcoming Ticker',
		'Current Conditions', 'Seven-Day Forecast', 'Fade out to black', 'Fade in from black',
	]);
	await expect(examples.locator('.graphics-monitor-still')).toHaveCount(graphicsExampleIds.length);
	await expect(examples.filter({ hasText: 'Channel ID' }).locator('.graphics-canvas')).toContainText('Moirai TV');
	await expect(examples.filter({ hasText: 'Now Playing & Up Next' }).locator('.graphics-canvas')).toContainText('Mountain Rescue');

	await expect(examples.filter({ hasText: 'Upcoming Ticker' }).locator('.graphics-canvas')).toContainText('Alpine Wildlife');
	await expect(examples.filter({ hasText: 'Live Clock' }).locator('.graphics-canvas img[alt="14:27:41"]')).toBeVisible();
	const animated = examples.filter({ hasText: 'Animated Corner Bug' });
	const poster = animated.locator('.graphics-canvas-layer img');
	await expect(poster).toHaveAttribute('src', /\/poster$/);
	const still = await page.request.get((await poster.getAttribute('src'))!);
	expect(still.headers()['content-type']).toContain('image/png');
	expect(still.ok()).toBe(true);

	const clock = examples.filter({ hasText: 'Live Clock' });
	await clock.getByRole('button', { name: 'Duplicate' }).click();
	const clockEditor = page.getByRole('dialog');
	await expect(clockEditor.getByLabel('Digit color')).toHaveValue('#ffffff');
	await expect(clockEditor.getByLabel('Background opacity (%)')).toHaveValue('90');
	await clockEditor.getByRole('button', { name: 'Close graphics preset' }).click();

	const card = examples.filter({ hasText: 'Corner Watermark' });
	const editor = page.getByRole('dialog');
	await card.getByRole('button', { name: 'Preview', exact: true }).click();
	const tools = editor.getByRole('group', { name: 'Layer actions' });
	for (const label of ['Add layer', 'Remove layer', 'Duplicate layer']) {
		const control = tools.getByRole('button', { name: label, exact: true });
		await expect(control).toBeVisible();
		await expect(control).toBeDisabled();
	}
	await expect(editor.getByRole('button', { name: 'Visibility of layer 1 (Watermark)', exact: true })).toBeDisabled();
	await editor.getByRole('button', { name: 'Duplicate', exact: true }).click();
	await expect(editor.getByRole('button', { name: 'Visual' })).toHaveAttribute('aria-pressed', 'true');
	await expect(editor.getByLabel('Layer name')).toHaveValue('Watermark');
	await editor.getByLabel('Width (%)').fill('50');
	await editor.getByLabel('Width (%)').press('Tab');
	const image = editor.locator('.graphics-canvas-layer img');
	await expect.poll(async () => image.evaluate(element => {
		const bounds = element.getBoundingClientRect();
		return Math.abs(bounds.width - element.parentElement!.getBoundingClientRect().width);
	})).toBeLessThan(1);
	const assetUrl = (await image.getAttribute('src'))!;
	const partial = await page.request.get(assetUrl, { headers: { Range: 'bytes=0-1' } });
	expect(partial.status()).toBe(206);
	expect(partial.headers()['content-range']).toMatch(/^bytes 0-1\/\d+$/);
	expect(await partial.body()).toHaveLength(2);
	const invalid = await page.request.get(assetUrl, { headers: { Range: 'bytes=99999999-' } });
	expect(invalid.status()).toBe(416);
	expect(invalid.headers()['content-range']).toMatch(/^bytes \*\/\d+$/);

	await editor.getByLabel('Horizontal margin (%)').fill('99');
	await editor.getByLabel('Vertical margin (%)').fill('99');
	await editor.getByLabel('Vertical margin (%)').press('Tab');
	const layer = editor.getByRole('button', { name: 'Select layer 1' });
	await expect.poll(async () => {
		const [frame, graphic] = await Promise.all([editor.locator('.graphics-canvas').boundingBox(), layer.boundingBox()]);
		return frame && graphic ? Math.abs(graphic.x - frame.x) + Math.abs(graphic.y - frame.y) : Infinity;
	}).toBeLessThan(1);
	await editor.getByLabel('Vertical margin (%)').fill('5');
	await editor.getByLabel('Horizontal margin (%)').fill('12');
	await editor.getByLabel('Horizontal margin (%)').press('Tab');
	await editor.getByRole('button', { name: 'YAML' }).click();
	const yaml = editor.getByRole('textbox', { name: 'Graphics YAML' });
	const source = await yaml.inputValue();
	expect(source).toContain('horizontalMargin: 12');
	await yaml.fill('version: 1\nlayers: [');
	await expect(editor.getByRole('alert')).toBeVisible();
	await expect(editor.getByRole('button', { name: 'Visual' })).toBeDisabled();
	await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();

	await yaml.fill(`# Operator note\n${source}`);
	await editor.getByRole('button', { name: 'Visual' }).click();
	await editor.getByLabel('Vertical margin (%)').fill('9');
	await editor.getByLabel('Vertical margin (%)').press('Tab');
	await editor.getByRole('button', { name: 'YAML' }).click();
	await expect(yaml).toHaveValue(/# Operator note/);
	await expect(yaml).toHaveValue(/verticalMargin: 9/);
	const name = `Watermark ${randomUUID().slice(0, 8)}`;
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);
	await editor.getByRole('button', { name: 'Close graphics preset' }).click();
	await expect(page.getByRole('heading', { name })).toBeVisible();
	await expect(page.locator('article').filter({ has: page.getByRole('heading', { name }) }).locator('.graphics-canvas-layer img')).toHaveAttribute('src', assetUrl);
});

test('saves and reopens an on-screen graphics assignment on a filler preset', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/filler/pre-rolls/new');
	const editor = page.getByRole('dialog');
	const name = `Branded break ${randomUUID().slice(0, 8)}`;
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
	await editor.getByRole('button', { name: 'On-screen graphics', exact: true }).click();
	const mode = editor.getByRole('combobox', { name: 'Graphics assignment' });
	await expect(mode.getByRole('option', { name: 'Replace inherited graphics' })).toBeEnabled();
	await mode.selectOption('replace');
	await editor.getByRole('combobox', { name: 'Graphics preset' }).selectOption(graphicsExampleIds[3]!);
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).toHaveURL(/\/filler\/pre-rolls\/[a-f0-9-]{36}$/);
	await editor.getByRole('button', { name: 'Close Pre-Roll' }).click();
	await expect(editor).toBeHidden();
	await page.locator('article').filter({ hasText: name }).getByRole('button', { name: 'Edit' }).click();
	await editor.getByRole('button', { name: 'On-screen graphics', exact: true }).click();
	await expect(mode).toHaveValue('replace');
	await expect(editor.getByRole('combobox', { name: 'Graphics preset' })).toHaveValue(graphicsExampleIds[3]!);
});

test('loops gallery samples only while their card is visible', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.setViewportSize({ width: 390, height: 844 });
	await authenticateAdministrator(page);
	await page.route('**/api/v1/graphics/presets/*/sample-clip', route => route.fulfill({
		path: 'apps/server/assets/dead-air.mp4', contentType: 'video/mp4',
	}));
	await page.goto('/graphics');
	const card = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Animated Corner Bug' }) });
	const video = card.locator('video.graphics-sample-video');
	await expect(card.locator('.graphics-monitor-still')).toHaveCount(1);
	await expect(video).toHaveCount(0);
	await card.scrollIntoViewIfNeeded();
	await expect(video).toHaveAttribute('loop', '');
	await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
	await page.getByRole('heading', { name: 'Graphics', exact: true }).scrollIntoViewIfNeeded();
	await expect(video).toHaveCount(0);
});

test('plays a saved sample in its gallery card and stops it when opening the editor', async ({ page }) => {
	await authenticateAdministrator(page);
	const sample = `**/api/v1/graphics/presets/${graphicsExampleIds[3]}/sample-clip`;
	await page.route(sample, route => route.fulfill({
		status: 503, json: { message: 'The graphics preview engine is unavailable or busy' },
	}), { times: 1 });
	await page.goto('/graphics');
	const card = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Animated Corner Bug' }) });
	await card.getByRole('button', { name: 'Play sample' }).click();
	await expect(card.getByRole('alert')).toBeVisible();
	await expect(card.locator('.graphics-monitor-still')).toBeVisible();

	await page.route(sample, route => route.fulfill({ path: 'apps/server/assets/dead-air.mp4', contentType: 'video/mp4' }));
	await card.getByRole('button', { name: 'Play sample' }).click();
	const video = card.locator('video.graphics-sample-video');
	await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
	await expect(card.getByRole('alert')).toHaveCount(0);
	await card.getByRole('button', { name: 'Duplicate' }).click();
	await expect(page.getByRole('dialog')).toBeVisible();
	await expect(video).toHaveCount(0);
});

test('keeps the visual editor usable when a Liquid field would exceed the text limit', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await addLayer(editor, 'text');
	const text = editor.getByRole('textbox', { name: 'Text or Liquid template' });
	const full = 'x'.repeat(MAX_GRAPHICS_TEXT_LENGTH);
	await text.fill(full);
	await editor.getByRole('button', { name: 'Insert Liquid field' }).click();
	await editor.getByRole('button', { name: 'Insert now.title' }).click();
	await expect(text).toHaveValue(full);
	await expect(editor.getByRole('button', { name: 'Visual' })).toBeEnabled();
});

test('finds and inserts music video fields and renders them in the channel preview', async ({ page }) => {
	await authenticateAdministrator(page);
	const channel = { id: randomUUID(), number: '48', name: 'Music TV', logo: null };
	const artists = ['Indigo [credit]Coast[/credit]', 'Ava Reed'];
	const album = 'Night Signals';
	await page.route('**/api/v1/channels', route => route.fulfill({ json: [channel] }));
	await page.route('**/api/v1/graphics/preview-context?**', route => route.fulfill({ json: {
		availability: 'available', context: { ...emptyGraphicsContext(channel),
			media: { ...emptyGraphicsMedia, kind: 'music-video', artists, album } },
	} }));

	await page.goto('/graphics/new');
	const editor = resourceEditor(page, 'graphics preset');
	await addLayer(editor, 'text');
	const openFields = editor.getByRole('button', { name: 'Insert Liquid field' });
	const fields = page.getByRole('dialog', { name: 'Liquid values' });
	const search = fields.getByRole('searchbox', { name: 'Search Liquid fields' });
	await openFields.click();
	await expect(search).toBeFocused();
	await search.fill('credited song artists');
	await expect(fields.getByRole('button', { name: 'Insert now.title' })).toHaveCount(0);
	await fields.getByRole('button', { name: 'Insert media.artists', exact: true }).click();
	await openFields.click();
	await search.fill('media.album');
	await fields.getByRole('button', { name: 'Insert media.album', exact: true }).click();
	await expect(editor.getByRole('textbox', { name: 'Text or Liquid template' })).toHaveValue(/{{ media.artists \| join: ', ' }} {{ media.album }}/);

	await editor.getByRole('combobox', { name: 'Preview channel' }).click();
	await editor.getByRole('option', { name: /Music TV/ }).click();
	await expect(editor.locator('.graphics-canvas')).toContainText(`${artists.join(', ')} ${album}`);
});

test('inspects, searches, and copies the same Liquid values that the canvas receives while scrubbing', async ({ page, context }) => {
	await authenticateAdministrator(page);
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	const channel = { id: randomUUID(), number: '23', name: 'Alpine TV', logo: null };
	const playing = { ...sampleGraphicsContext.now!, title: 'Ridge Crossing' };
	const nextAiring = { ...sampleGraphicsContext.next!, title: 'Base Camp' };
	const channelContext = {
		...sampleGraphicsContext, channel, media: { ...emptyGraphicsMedia, title: playing.title, cast: [{ name: 'Dana Summers', role: null }] },
		program: { metadata: { showcase_actor: 'Sigourney Weaver', empty_credit: '' } },
		airings: { now: playing, next: nextAiring, upcoming: [nextAiring] },
	};
	await page.route('**/api/v1/channels', route => route.fulfill({ json: [channel] }));
	let releaseGap!: () => void;
	const gapResponse = new Promise<void>(resolve => {
		releaseGap = resolve;
	});
	await page.route('**/api/v1/graphics/preview-context?**', async route => {
		const elapsed = Number(new URL(route.request().url()).searchParams.get('elapsedMs'));
		if (elapsed === 5200) {
			await route.abort();
			return;
		}
		const gap = elapsed === 5100;
		if (gap) {
			await gapResponse;
		}
		await route.fulfill({ json: {
			availability: gap ? 'gap' : 'available',
			context: gap ? { ...emptyGraphicsContext(channel), now: { ...sampleGraphicsContext.now!, title: 'No programming' } } : channelContext,
			position: { at: gap ? '2026-11-20T22:32:07Z' : '2026-11-20T22:32:06Z', timeZone: 'America/Los_Angeles' },
		} });
	});

	await page.goto('/graphics/new');
	const editor = resourceEditor(page, 'graphics preset');
	await addLayer(editor, 'text');
	await editor.getByRole('textbox', { name: 'Text or Liquid template' }).fill('{{ media.title }}');
	const trigger = editor.getByRole('button', { name: 'Inspect values' });
	const panel = editor.getByRole('dialog', { name: 'Inspect values' });
	const search = panel.getByRole('searchbox', { name: 'Search fields or values' });
	await trigger.click();
	await expect(search).toBeFocused();
	await expect(panel).toContainText('Moirai TV (sample) · 14:27:41');
	const picker = editor.getByRole('combobox', { name: 'Preview channel' });
	await picker.click();
	await editor.getByRole('option', { name: /Alpine TV/ }).click();
	await expect(panel).toContainText('Alpine TV · 14:32:06');
	await expect(panel.locator('time')).toHaveAttribute('datetime', '2026-11-20T22:32:06Z');
	const row = (path: string) => panel.locator('dl > div').filter({ has: page.getByRole('button', { name: `Copy ${path}`, exact: true }) });
	await expect(editor.locator('.graphics-canvas')).toContainText(playing.title);
	await expect(row('media.title')).toContainText(playing.title);
	await expect(row('now.title')).toContainText(sampleGraphicsContext.now!.title);
	await expect(row('airings.next.title')).toContainText(nextAiring.title);
	await expect(row('channel.number')).toContainText(channel.number);
	await expect(row('program.metadata.empty_credit')).toContainText('Blank');
	await search.fill('dana summers');
	await expect(row('media.cast[0].name')).toContainText('Dana Summers');
	await expect(row('media.title')).toHaveCount(0);
	await panel.getByRole('button', { name: 'Copy media.cast[0].name', exact: true }).click();
	await expect(panel.getByRole('status').getByText('Liquid expression copied', { exact: true })).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('{{ media.cast[0].name }}');
	await search.fill('empty_credit');
	await expect(row('program.metadata.empty_credit')).toContainText('Blank');
	await search.fill('media.subtitle');
	await expect(row('media.subtitle')).toContainText('Missing');
	await search.fill('a value that is absent');
	await expect(panel.getByText('No matching fields.')).toBeVisible();
	await search.clear();
	await expect(row('channel.number')).toContainText(channel.number);
	await expect(row('media.title')).toContainText(playing.title);

	const slider = editor.getByRole('slider', { name: /Elapsed time/ });
	try {
		await slider.press('ArrowRight');
		await expect(panel.getByText('Loading schedule…')).toBeVisible();
		await expect(row('media.title')).toHaveCount(0);
	}
	finally {
		releaseGap();
	}
	await expect(panel.getByText('Schedule gap')).toBeVisible();
	await expect(panel.locator('time')).toHaveText('14:32:07');
	await expect(row('now.title')).toContainText('No programming');
	await expect(row('media')).toContainText('Missing');
	await slider.press('ArrowRight');
	await expect(panel.getByText('Could not load schedule values.')).toBeVisible();
	await expect(panel.getByText('No programming')).toHaveCount(0);
	await slider.press('Escape');
	await expect(panel).toBeHidden();
	await expect(trigger).toBeFocused();
	await expect(editor).toBeVisible();
});

test('expands the values inspector on large screens and fits above the controls on narrow screens', async ({ page }) => {
	await page.setViewportSize({ width: 1600, height: 1150 });
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = resourceEditor(page, 'graphics preset');
	const trigger = editor.getByRole('button', { name: 'Inspect values' });
	const slider = editor.getByRole('slider', { name: /Elapsed time/ });
	const panel = editor.getByRole('dialog', { name: 'Inspect values' });
	await trigger.click();
	const wideBounds = (await panel.boundingBox())!;
	const rem = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).fontSize));
	expect(wideBounds.width).toBeCloseTo(48 * rem, 0);
	expect(wideBounds.height).toBeCloseTo(42 * rem, 0);
	await page.setViewportSize({ width: 390, height: 844 });
	await expect.poll(async () => {
		const [bounds, anchor] = await Promise.all([panel.boundingBox(), slider.boundingBox()]);
		return bounds!.y + bounds!.height - anchor!.y;
	}).toBeLessThanOrEqual(0);
	await expect(panel).toBeInViewport({ ratio: 1 });
	const picker = editor.getByRole('combobox', { name: 'Preview channel' });
	await picker.click();
	await editor.getByRole('option', { name: 'Sample channel' }).click();
	await expect(panel).toBeVisible();
	await panel.getByRole('button', { name: 'Close values' }).click();
	await expect(panel).toBeHidden();
	await expect(trigger).toBeFocused();
});

test('distinguishes preset loading failure from a preparation warning failure', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const preset = graphicsExampleIds[0]!;
	const created = await page.request.post('/api/v1/channels', {
		headers: { 'x-moirai-csrf': csrf },
		data: { number: `graphics-${randomUUID().slice(0, 8)}`, name: 'Graphics test station', graphicsPresetId: preset },
	});
	expect(created.ok()).toBe(true);
	const { id, number } = await created.json();
	try {
		await page.route('**/api/v1/graphics/presets', route => route.abort());
		await page.goto(`/channels/${id}`);
		const editor = page.getByRole('dialog');
		await editor.getByRole('button', { name: /On-screen graphics Show watermarks/ }).click();
		const selector = editor.getByRole('combobox', { name: 'Graphics preset' });
		await expect(selector).toBeDisabled();
		await expect(selector.locator('option:checked')).toHaveText('Graphics presets unavailable');

		await page.unroute('**/api/v1/graphics/presets');
		await page.route(`**/api/v1/channels/${id}/graphics-issue`, route => route.abort());
		await editor.getByRole('button', { name: 'Retry', exact: true }).click();
		await expect(editor.getByText('Graphics preparation status is unavailable.')).toBeVisible();
		await expect(selector).toBeEnabled();
		await expect(selector).toHaveValue(preset);

		const context = await page.request.get(`/api/v1/graphics/preview-context?channelId=${id}&elapsedMs=5000`);
		expect(context.ok()).toBe(true);
		expect(await context.json()).toEqual({
			availability: 'unavailable',
			context: emptyGraphicsContext({ name: 'Graphics test station', number }),
		});

		await page.goto('/graphics/new');
		const channelPicker = editor.getByRole('combobox', { name: 'Preview channel' });
		await channelPicker.press('ArrowDown');
		const option = editor.getByRole('option', { name: /Graphics test station/ });
		await expect(option).toContainText(number);
		await expect(option.locator('svg')).toBeVisible();
		await channelPicker.press('g');
		await channelPicker.press('Enter');
		await expect(channelPicker).toContainText('Graphics test station');
	}
	finally {
		await page.request.delete(`/api/v1/channels/${id}`, { headers: { 'x-moirai-csrf': csrf } });
	}
});

test('selects a preview channel where its dropdown overlaps the editor footer', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 600 });
	await authenticateAdministrator(page);
	await page.route('**/api/v1/channels', route => route.fulfill({
		json: [{ id: randomUUID(), number: '42', name: 'Graphics test station', logo: null }],
	}));
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	const picker = editor.getByRole('combobox', { name: 'Preview channel' });
	await picker.click();
	await picker.press('Escape');
	await expect(picker).toHaveAttribute('aria-expanded', 'false');
	await expect(editor).toBeVisible();
	await picker.click();

	const option = editor.getByRole('option', { name: /Graphics test station/ });
	const footer = await editor.locator('.resource-editor-action-bar').boundingBox();
	const bounds = await option.boundingBox();
	const clickY = Math.max(footer!.y, bounds!.y) + 2;
	expect(clickY).toBeLessThan(Math.min(footer!.y + footer!.height, bounds!.y + bounds!.height));
	await option.click({ position: { x: bounds!.width / 2, y: clickY - bounds!.y } });
	await expect(picker).toContainText('Graphics test station');
});

test('keeps wall-clock layers visible in layout and directs timing checks to the rendered frame', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics');
	await page.locator('article').filter({ has: page.getByRole('heading', { name: 'Channel ID', exact: true }) })
		.getByRole('button', { name: 'Duplicate' }).click();
	const editor = page.getByRole('dialog');
	await expect(editor.getByRole('checkbox', { name: 'Show wall-clock layers outside their scheduled times' })).toBeChecked();
	const layer = editor.getByRole('button', { name: 'Select layer 1' });
	await expect(layer).toContainText('Moirai TV');
	const artwork = layer.locator('.graphics-layer-text');
	const opacity = await artwork.evaluate(element => getComputedStyle(element).opacity);
	expect(Number(opacity)).toBeGreaterThan(0.25);
	await editor.getByRole('slider', { name: /Elapsed time/ }).press('End');
	await expect(artwork).toHaveCSS('opacity', opacity);
	await expect(editor.getByRole('button', { name: 'Preview', exact: true })).toBeEnabled();
});

test('hides selected artwork after its fade and keeps the editing controls active', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await addLayer(editor, 'shape');
	await editor.getByRole('combobox', { name: /^Visibility\b/ }).selectOption('once');
	const slider = editor.getByRole('slider', { name: /Elapsed time/ });
	const layer = editor.getByRole('button', { name: 'Select layer 1' });
	const artwork = layer.locator('img');
	const phase = Number(await editor.getByLabel('Delay (ms)', { exact: true }).inputValue());
	const fade = Number(await editor.getByLabel('Each fade (ms)').inputValue());
	await slider.evaluate((input: HTMLInputElement, time) => {
		input.value = String(time);
		input.dispatchEvent(new Event('input', { bubbles: true }));
	}, phase + fade + 100);
	await expect(artwork).toHaveCSS('opacity', '1');
	await slider.press('End');
	await expect(artwork).toHaveCSS('opacity', '0');
	await expect(layer).toHaveCSS('outline-style', 'solid');
	const width = editor.getByLabel('Width (px)', { exact: true });
	const previous = Number(await width.inputValue());
	await editor.getByRole('button', { name: 'Resize layer e' }).press('Shift+ArrowRight');
	await expect.poll(async () => Number(await width.inputValue())).toBeGreaterThan(previous);
});

test('round trips slot and media end timing and shows their distinct sample appearances', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await addLayer(editor, 'shape');
	const visibility = editor.getByRole('combobox', { name: /^Visibility\b/ });
	const reference = editor.getByRole('combobox', { name: 'Reference point' });
	await visibility.selectOption('slot');
	await reference.selectOption('end');
	const beforeEnd = editor.getByLabel('Start before end (ms)');
	await beforeEnd.fill('5000');
	await beforeEnd.press('Tab');

	const slider = editor.getByRole('slider', { name: /Elapsed time/ });
	const artwork = editor.getByRole('button', { name: 'Select layer 1' }).locator('img');
	const scrub = async (elapsed: number) => slider.evaluate((input: HTMLInputElement, value) => {
		input.value = String(value);
		input.dispatchEvent(new Event('input', { bubbles: true }));
	}, elapsed);
	await scrub(26_000);
	await expect(artwork).toHaveCSS('opacity', '0');
	await scrub(56_000);
	await expect(artwork).toHaveCSS('opacity', '1');
	await slider.press('End');
	await expect(artwork).toHaveCSS('opacity', '0');

	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	const yaml = editor.getByRole('textbox', { name: 'Graphics YAML' });
	expect(parse(await yaml.inputValue()).layers[0].timing).toMatchObject({ mode: 'once', anchor: 'slot-end', phase: 5000 });
	await editor.getByRole('button', { name: 'Visual', exact: true }).click();
	await expect(visibility).toHaveValue('slot');
	await expect(reference).toHaveValue('end');
	await visibility.selectOption('once');
	await scrub(26_000);
	await expect(artwork).toHaveCSS('opacity', '1');
	await reference.selectOption('start');
	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	expect(parse(await yaml.inputValue()).layers[0].timing).toEqual({ mode: 'once', phase: 5000, fade: 1000, hold: 6000 });
});

test('edits and previews all four detected timing references', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await addLayer(editor, 'shape');
	const visibility = editor.getByRole('combobox', { name: /^Visibility\b/ });
	const reference = editor.getByRole('combobox', { name: 'Reference point' });
	await visibility.selectOption('slot');
	await expect(reference.locator('option')).toHaveText(['Start', 'End']);
	await visibility.selectOption('once');
	await expect(reference.locator('option')).toHaveText(['Media Start', 'Media End', 'Intro Start', 'Intro End', 'Credits Start', 'Credits End']);

	const slider = editor.getByRole('slider', { name: /Elapsed time/ });
	const artwork = editor.getByRole('button', { name: 'Select layer 1' }).locator('img');
	const options = [['Intro Start', 'intro-start'], ['Intro End', 'intro-end'], ['Credits Start', 'credits-start'], ['Credits End', 'credits-end']] as const;
	for (const [label, anchor] of options) {
		await reference.selectOption({ label });
		const offset = editor.getByLabel(anchor.endsWith('-end') ? 'Start before end (ms)' : 'Delay (ms)', { exact: true });
		if (anchor === 'intro-end') {
			await expect(offset).toHaveValue('1000');
		}
		const phase = Number(await offset.inputValue());
		const fade = Number(await editor.getByLabel('Each fade (ms)').inputValue());
		const hold = Number(await editor.getByLabel('Hold (ms)').inputValue());
		const timing = { mode: 'once', anchor, phase, fade, hold } as const;
		await slider.press('Home');
		await expect(artwork).toHaveCSS('opacity', '0');
		await slider.evaluate((input: HTMLInputElement, at) => {
			input.value = String(at);
			input.dispatchEvent(new Event('input', { bubbles: true }));
		}, graphicsSampleFrame(timing)!);
		await expect(artwork).toHaveCSS('opacity', '1');

		await editor.getByRole('button', { name: 'YAML', exact: true }).click();
		const yaml = editor.getByRole('textbox', { name: 'Graphics YAML' });
		expect(parse(await yaml.inputValue()).layers[0].timing).toEqual(timing);
		await editor.getByRole('button', { name: 'Visual', exact: true }).click();
		await expect(reference).toHaveValue(anchor);
	}
});

test('repositions attached artwork when an uploaded font loads or is deleted', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const font = await readFile('vendor/ersatztv-next/crates/ffpipeline/tests/fixtures/fonts/etv_box.ttf');
	const response = await page.request.post('/api/v1/graphics/assets', { headers, multipart: {
		file: { name: 'ETV Box.ttf', mimeType: 'font/ttf', buffer: font },
	} });
	expect(response.ok()).toBe(true);
	const { id: fontId } = await response.json();
	let release!: () => void;
	const hold = new Promise<void>(resolve => {
		release = resolve;
	});
	await page.route(`**/api/v1/graphics/assets/${fontId}`, async route => {
		await hold;
		await route.continue();
	});
	try {
		await page.goto('/graphics/new');
		const editor = page.getByRole('dialog');
		const textId = randomUUID();
		const common = {
			anchor: 'top_left', horizontalMargin: 5, verticalMargin: 5, opacity: 100, withinSource: false, timing: { mode: 'always' },
		};
		await editor.getByRole('button', { name: 'YAML', exact: true }).click();
		await editor.getByRole('textbox', { name: 'Graphics YAML' }).fill(JSON.stringify({ version: 1, layers: [
			{ ...common, id: textId, kind: 'text', text: 'AAAA[box]AAAA[/box]', style: { color: '#FFFFFF', size: 100, fontId },
				styles: { box: { color: '#FFFFFF', size: 100, fontId } } },
			{ ...common, id: randomUUID(), kind: 'shape', shape: { primitive: 'rectangle', width: 100, height: 100, fill: '#FF0000', stroke: '#000000', strokeWidth: 0, radius: 0 },
				attachment: { layerId: textId, anchor: 'top_right', offsetX: 0, offsetY: 0 } },
		] }));
		await editor.getByRole('button', { name: 'Visual', exact: true }).click();
		const text = editor.locator(`[data-graphics-source="${textId}"]`);
		const shape = editor.getByRole('button', { name: 'Select layer 1' });
		await editor.getByText('Manage assets', { exact: true }).click();
		await expect(text.locator('span')).toHaveCount(2);
		await expect(shape.locator('img')).toBeVisible();
		const before = (await shape.boundingBox())!.x;
		const width = (await text.boundingBox())!.width;
		release();
		await expect.poll(() => page.evaluate(id =>
			[...document.fonts].some(face => face.family.includes(id) && face.status === 'loaded'), fontId)).toBe(true);
		for (const run of await text.locator('span').all()) {
			await expect(run).toHaveCSS('font-family', new RegExp(fontId));
		}
		await expect.poll(async () => Math.abs((await text.boundingBox())!.width - width)).toBeGreaterThan(1);
		await expect.poll(async () => Math.abs((await shape.boundingBox())!.x - before)).toBeGreaterThan(1);

		await editor.getByRole('listitem').filter({ hasText: 'ETV Box.ttf' }).getByRole('button', { name: 'Delete', exact: true }).click();
		await page.getByRole('button', { name: 'Delete Asset', exact: true }).click();
		await expect.poll(async () => (await text.boundingBox())!.width).toBeCloseTo(width, 0);
		await expect.poll(async () => (await shape.boundingBox())!.x).toBeCloseTo(before, 0);
	}
	finally {
		release();
		await page.request.delete(`/api/v1/graphics/assets/${fontId}`, { headers });
	}
});

test('selects, positions, and reorders layers and previews the resulting draft', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	const layers = editor.getByRole('region', { name: 'Layers' });
	await addLayer(layers, 'media');
	await addLayer(layers, 'text');
	await layers.getByRole('textbox', { name: 'Text or Liquid template' }).fill('Station identification');
	await layers.getByRole('button', { name: /^2\. / }).click();
	await expect(layers.getByRole('textbox', { name: 'Text or Liquid template' })).toBeHidden();
	await layers.getByRole('button', { name: '1. Text', exact: true }).click();
	const bottomLeft = layers.getByRole('radio', { name: 'bottom left', exact: true });
	await bottomLeft.check();
	await bottomLeft.press('ArrowRight');
	const bottomCenter = layers.getByRole('radio', { name: 'bottom center', exact: true });
	await expect(bottomCenter).toBeChecked();
	await expect(bottomCenter).toBeFocused();
	await expect(bottomCenter.locator('..')).toHaveCSS('outline-style', 'solid');
	const tools = layers.getByRole('group', { name: 'Layer actions' });
	const moveLower = tools.getByRole('button', { name: 'Move lower' });
	const moveHigher = tools.getByRole('button', { name: 'Move higher' });
	await expect(moveLower).toHaveText('');
	await expect(moveHigher).toHaveText('');
	await expect(moveHigher).toBeDisabled();
	await moveLower.click();
	await expect(layers.getByRole('button', { name: '2. Text', exact: true })).toHaveAttribute('aria-pressed', 'true');
	await expect(moveLower).toBeDisabled();
	await moveHigher.click();
	await expect(layers.getByRole('button', { name: '1. Text', exact: true })).toHaveAttribute('aria-pressed', 'true');

	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	const yaml = editor.getByRole('textbox', { name: 'Graphics YAML' });
	await expect(yaml).toHaveValue(/anchor: bottom_center/);
	const source = await yaml.inputValue();
	expect(parse(source).layers.map((layer: { kind: string }) => layer.kind)).toEqual(['media', 'text']);
	await editor.getByRole('button', { name: 'Visual', exact: true }).click();

	await page.route('**/api/v1/graphics/preview', route => route.fulfill({
		path: 'apps/server/assets/graphics-watermark.png', contentType: 'image/png',
	}));
	const slider = editor.getByRole('slider', { name: /Elapsed time/ });
	await slider.press('Home');
	await slider.press('ArrowRight');
	const preview = page.waitForRequest('**/api/v1/graphics/preview');
	await editor.getByRole('button', { name: 'Preview', exact: true }).click();
	expect((await preview).postDataJSON()).toMatchObject({ yaml: source, elapsedMs: 100 });
	await expect(editor.getByRole('img', { name: 'Frame rendered by Next' })).toBeVisible();
	await editor.getByRole('button', { name: 'Edit', exact: true }).click();
	await expect(editor.getByRole('img', { name: 'Frame rendered by Next' })).toBeHidden();
	await expect(editor.getByRole('button', { name: 'Preview', exact: true })).toBeFocused();

	await page.evaluate(() => {
		Storage.prototype.setItem = () => {
			throw new Error('Storage unavailable');
		};
	});
	await page.keyboard.press('Escape');
	const confirmation = page.getByRole('alertdialog');
	await expect(confirmation).toBeVisible();
	await page.setViewportSize({ width: 320, height: 700 });
	const footer = confirmation.locator('footer');
	await expect.poll(() => footer.evaluate(element => {
		const { left, right } = element.getBoundingClientRect();
		const buttons = Array.from(element.querySelectorAll('button'));
		const top = buttons[0]?.getBoundingClientRect().top;
		return buttons.length === 3 && buttons.every(button => {
			const bounds = button.getBoundingClientRect();
			return bounds.top === top && bounds.left >= left && bounds.right <= right && button.scrollWidth <= button.clientWidth;
		});
	})).toBe(true);
	await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(layers.getByRole('textbox', { name: 'Text or Liquid template' })).toHaveValue('Station identification');
	await editor.getByRole('button', { name: 'Close graphics preset' }).click();
	await confirmation.getByRole('button', { name: 'Discard', exact: true }).click();
	await expect(editor).toBeHidden();
});

test('uses the available width and keeps the editor inside the viewport', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	const preview = editor.getByRole('region', { name: 'Preview' });
	const layers = editor.getByRole('region', { name: 'Layers' });
	await addLayer(layers, 'text');
	const canvas = preview.locator('.graphics-canvas');
	const slider = preview.getByRole('slider', { name: /Elapsed time/ });
	const channelPicker = preview.getByRole('combobox', { name: 'Preview channel' });
	const parameters = editor.getByRole('region', { name: 'Preset parameters' });
	const title = editor.locator('header').getByRole('textbox', { name: 'Name' });
	await title.fill('Layout test');
	await expect(editor).toHaveAccessibleName('Layout test');
	const assets = editor.getByText('Manage assets', { exact: true });

	for (const [width, height, scale] of [[1440, 1000, 100], [1440, 600, 100], [390, 844, 100], [320, 844, 100], [320, 844, 200]] as const) {
		await page.setViewportSize({ width: width, height: height });
		const textScale = await page.addStyleTag({ content: `html { font-size: ${scale}% !important; }` });
		await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		const [dialog, frame, layerPanel, assetPanel] = await Promise.all([
			editor.boundingBox(), canvas.boundingBox(), layers.boundingBox(), assets.boundingBox(),
		]);
		expect(dialog!.y).toBeGreaterThanOrEqual(0);
		expect(dialog!.y + dialog!.height).toBeLessThanOrEqual(height);
		expect(dialog!.width).toBeGreaterThan(width - 64);
		expect(frame!.x).toBeGreaterThanOrEqual(0);
		expect(frame!.x + frame!.width).toBeLessThanOrEqual(width);
		expect(frame!.width / frame!.height).toBeCloseTo(16 / 9, 2);
		const [sliderBox, pickerBox] = await Promise.all([slider.boundingBox(), channelPicker.boundingBox()]);
		expect(sliderBox!.x + sliderBox!.width).toBeLessThanOrEqual(pickerBox!.x);
		expect(Math.abs(sliderBox!.y + sliderBox!.height - pickerBox!.y - pickerBox!.height)).toBeLessThan(1);
		expect(assetPanel!.y).toBeGreaterThanOrEqual(layerPanel!.y + layerPanel!.height);
		if (width > 900) {
			if (height >= 1000) {
				expect(frame!.width).toBeGreaterThan(width / 2);
			}
			expect(frame!.x + frame!.width).toBeLessThan(layerPanel!.x);
		}
		else {
			expect(frame!.y + frame!.height).toBeLessThan(layerPanel!.y);
		}
		const scrollBody = editor.locator('.resource-editor-scroll');
		expect(await scrollBody.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
		const previewStayedPut = await parameters.evaluate((element, previewPanel) => {
			const before = previewPanel!.getBoundingClientRect();
			element.scrollTop = element.scrollHeight;
			const after = previewPanel!.getBoundingClientRect();
			return before.x === after.x && before.y === after.y && before.width === after.width && before.height === after.height;
		}, await preview.elementHandle());
		expect(previewStayedPut).toBe(true);
		await expect(assets).toBeInViewport({ ratio: 0.9 });
		expect(await scrollBody.evaluate(element => element.scrollTop)).toBe(0);
		expect(await preview.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
		await expect(preview.getByRole('button', { name: 'Preview', exact: true })).toBeInViewport({ ratio: 0.9 });
		await channelPicker.click();
		await preview.getByRole('option', { name: 'Sample channel' }).click();
		await parameters.evaluate(element => {
			element.scrollTop = 0;
		});
		await expect(title).toBeInViewport({ ratio: 0.9 });
		await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeInViewport();
		await textScale.evaluate(element => element.parentNode?.removeChild(element));
	}
});

test('scrolls the layer list and selected layer settings independently', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 600 });
	await authenticateAdministrator(page);
	await page.goto('/graphics');
	const card = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Now Playing & Up Next', exact: true }) });
	await card.getByRole('button', { name: 'Duplicate' }).click();
	const editor = page.getByRole('dialog');
	const list = editor.getByRole('region', { name: 'Layer list' });
	const settings = editor.getByRole('region', { name: 'Layer settings' });
	const scrollCue = editor.locator('.graphics-layer-settings-scroll-cue');
	const parameters = editor.getByRole('region', { name: 'Preset parameters' });
	const last = list.getByRole('button', { name: /Now Playing Background$/ });
	await expect(last).not.toBeInViewport();
	await last.click();
	await expect(settings.getByLabel('Layer name')).toHaveValue('Now Playing Background');
	const listOffset = await list.evaluate(element => element.scrollTop);
	expect(listOffset).toBeGreaterThan(0);
	const columnOffset = await parameters.evaluate(element => element.scrollTop);
	await expect(scrollCue).toBeVisible();

	await settings.focus();
	await settings.press('End');
	await expect(settings.getByText('Reassign attached layers before removing this layer.')).toBeInViewport();
	expect(await settings.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
	expect(await list.evaluate(element => element.scrollTop)).toBe(listOffset);
	expect(await parameters.evaluate(element => element.scrollTop)).toBe(columnOffset);
	await expect(scrollCue).toBeHidden();
	await settings.press('Home');
	await expect(scrollCue).toBeVisible();

	await page.setViewportSize({ width: 390, height: 844 });
	await scrollCue.scrollIntoViewIfNeeded();
	await expect(scrollCue).toBeInViewport();
	await settings.press('End');
	await expect(scrollCue).toBeHidden();
});

test('adds, duplicates, and removes layers from the list footer', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	const tools = editor.getByRole('group', { name: 'Layer actions' });
	const list = editor.getByRole('region', { name: 'Layer list' });
	const duplicate = tools.getByRole('button', { name: 'Duplicate layer' });
	await expect(duplicate).toBeDisabled();
	await addLayer(editor, 'text');
	const name = editor.getByRole('textbox', { name: 'Layer name' });
	await name.fill('Station ID');
	await name.press('Tab');
	await duplicate.click();
	await expect(list.getByRole('button', { name: '1. Station ID copy' })).toHaveAttribute('aria-pressed', 'true');
	await expect(tools.getByRole('button', { name: 'Move higher' })).toBeInViewport({ ratio: 1 });
	await expect(tools.getByRole('button', { name: 'Move lower' })).toBeInViewport({ ratio: 1 });

	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	const source = await editor.getByRole('textbox', { name: 'Graphics YAML' }).inputValue();
	const [original, copy] = parse(source).layers;
	expect(copy.id).not.toBe(original.id);
	expect(copy).toEqual({ ...original, id: copy.id, name: 'Station ID copy' });
	await editor.getByRole('button', { name: 'Visual', exact: true }).click();

	await tools.getByRole('button', { name: 'Remove layer', exact: true }).click();
	await expect(list.getByRole('button', { name: /^\d+\./ })).toHaveCount(2);
	await tools.getByRole('button', { name: 'Confirm remove layer' }).click();
	await expect(list.getByRole('button', { name: /^\d+\./ })).toHaveCount(1);
	await expect(list.getByRole('button', { name: '1. Station ID', exact: true })).toBeVisible();
});

test('saves layer visibility and keeps an attachment in place while its target is hidden', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const targetId = randomUUID();
	const name = `Hidden layer preset ${randomUUID()}`;
	const placement = { anchor: 'center', horizontalMargin: 0, verticalMargin: 0, opacity: 100,
		withinSource: false, timing: { mode: 'always' } };
	const response = await page.request.post('/api/v1/graphics/presets', {
		headers: { 'x-moirai-csrf': csrf },
		data: { name, yaml: JSON.stringify({ version: 1, layers: [
			{ ...placement, id: targetId, name: 'Anchor', kind: 'text', text: 'Station ID', style: { size: 64, color: '#ffffff' } },
			{ ...placement, id: randomUUID(), name: 'Badge', kind: 'shape',
				shape: { primitive: 'rectangle', width: 80, height: 40, fill: '#ffffff', stroke: '#000000', strokeWidth: 0, radius: 0 },
				attachment: { layerId: targetId, anchor: 'center_right', offsetX: 5, offsetY: 0 } },
		] }) },
	});
	expect(response.ok()).toBe(true);
	const { id } = await response.json();
	await page.goto(`/graphics/${id}`);
	const editor = page.getByRole('dialog');
	const anchorToggle = editor.getByRole('button', { name: 'Visibility of layer 2 (Anchor)', exact: true });
	const anchor = editor.getByRole('button', { name: 'Select layer 2: Anchor', exact: true });
	const badge = editor.getByRole('button', { name: 'Select layer 1: Badge', exact: true });
	const row = editor.getByRole('button', { name: '1. Badge', exact: true });
	await expect(row).toHaveAttribute('aria-pressed', 'true');
	await expect(badge).toBeVisible();
	await expect(anchor).toBeVisible();
	await expect(badge).not.toHaveCSS('pointer-events', 'none');
	const position = await badge.boundingBox();
	await anchorToggle.press('Space');
	await expect(anchorToggle).toHaveAttribute('aria-pressed', 'false');
	await expect(anchorToggle).toBeFocused();
	await expect(row).toHaveAttribute('aria-pressed', 'true');
	await expect(anchor).toBeHidden();
	await expect.poll(() => badge.boundingBox()).toEqual(position);

	await editor.getByRole('button', { name: '2. Anchor', exact: true }).click();
	await expect(editor.getByLabel('Layer name')).toHaveValue('Anchor');
	await expect(editor.getByRole('button', { name: /Resize layer/ })).toHaveCount(0);
	await editor.getByRole('button', { name: 'Reset', exact: true }).click();
	await editor.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
	await expect(anchorToggle).toHaveAttribute('aria-pressed', 'true');
	await expect(anchor).toBeVisible();

	await anchorToggle.click();
	const saved = page.waitForResponse(reply => reply.url().endsWith(`/api/v1/graphics/presets/${id}`) && reply.request().method() === 'PUT');
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	const savedResponse = await saved;
	expect(savedResponse.ok()).toBe(true);
	expect(parse((await savedResponse.json()).yaml).layers[0].hidden).toBe(true);
	await expect(editor.getByRole('button', { name: 'Reset', exact: true })).toBeDisabled();
	await page.reload();
	await expect(anchorToggle).toHaveAttribute('aria-pressed', 'false');
	await expect(anchor).toBeHidden();

	await anchorToggle.press('Enter');
	await expect(anchor).toBeVisible();
	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	const source = await editor.getByRole('textbox', { name: 'Graphics YAML' }).inputValue();
	expect(parse(source).layers[0]).not.toHaveProperty('hidden');
});

test('adds, moves, and removes shape gradient stops in the visual editor', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await addLayer(editor, 'shape');
	await editor.getByRole('combobox', { name: /^Type/ }).selectOption('ellipse');
	await editor.getByLabel('Height (px)', { exact: true }).fill('200');
	await editor.getByLabel('Height (px)', { exact: true }).press('Tab');
	await expect(editor.getByRole('combobox', { name: 'Fill mode' })).toHaveValue('solid');
	await editor.getByRole('combobox', { name: 'Fill mode' }).selectOption('gradient');
	const markers = editor.getByRole('group', { name: 'Gradient stops' });
	const end = markers.getByRole('button', { name: 'End stop at 100%' });
	await end.click();
	await editor.getByLabel('End opacity (%)').fill('25');
	await editor.getByLabel('End opacity (%)').press('Tab');
	await editor.getByRole('button', { name: 'Add stop', exact: true }).click();
	const midpoint = markers.getByRole('button', { name: 'Stop at 50%', exact: true });
	await expect(midpoint).toBeFocused();
	await expect(editor.getByLabel('Stop opacity (%)', { exact: true })).toHaveValue('62.5');
	await editor.getByLabel('Stop color', { exact: true }).fill('#9955cc');
	await editor.getByLabel('Stop opacity (%)', { exact: true }).fill('70');
	await editor.getByLabel('Stop opacity (%)', { exact: true }).press('Tab');

	const rail = markers.locator('.graphics-gradient-rail');
	await markers.scrollIntoViewIfNeeded();
	const track = (await rail.boundingBox())!;
	const handle = (await midpoint.boundingBox())!;
	await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
	await page.mouse.down();
	await page.mouse.move(track.x + track.width * 0.65, handle.y + handle.height / 2, { steps: 5 });
	await expect(editor.getByLabel('Position (%)')).toHaveValue('65');
	await page.mouse.up();
	const moved = markers.getByRole('button', { name: 'Stop at 65%', exact: true });
	await moved.press('ArrowLeft');
	await expect(editor.getByLabel('Position (%)')).toHaveValue('64');
	await editor.getByLabel('Position (%)').fill('60');
	await editor.getByLabel('Position (%)').press('Tab');
	await rail.click({ position: { x: Math.round(track.width / 4), y: Math.round(track.height / 2) } });
	await expect(markers.getByRole('button', { name: 'Stop at 25%', exact: true })).toBeFocused();

	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	const yaml = editor.getByRole('textbox', { name: 'Graphics YAML' });
	const [shape] = parse(await yaml.inputValue()).layers;
	expect(shape.shape).toMatchObject({ primitive: 'ellipse', height: 200, gradient: {
		end: { opacity: 25 }, stops: [{ position: 25 }, { position: 60, color: '#9955cc', opacity: 70 }],
	} });
	await editor.getByRole('button', { name: 'Visual', exact: true }).click();
	await expect(editor.getByRole('combobox', { name: /^Type/ })).toHaveValue('ellipse');
	await markers.getByRole('button', { name: 'Stop at 25%', exact: true }).click();
	const remove = editor.getByRole('button', { name: 'Remove stop', exact: true });
	const confirm = editor.getByRole('button', { name: 'Confirm remove stop', exact: true });
	await remove.click();
	await confirm.press('Escape');
	await expect(markers.getByRole('button', { name: 'Stop at 25%', exact: true })).toBeVisible();
	await remove.click();
	await confirm.click();
	await expect(markers.getByRole('button', { name: 'Stop at 25%', exact: true })).toHaveCount(0);
	await expect(markers.getByRole('button', { name: 'Stop at 60%', exact: true })).toBeVisible();
	await end.click();
	await expect(editor.getByLabel('End opacity (%)')).toHaveValue('25');
	await editor.getByRole('combobox', { name: 'Fill mode' }).selectOption('solid');
	await expect(editor.getByLabel('Fill', { exact: true })).toBeVisible();
	await expect(editor.getByLabel('End opacity (%)')).toHaveCount(0);
});

test('saves a radial gradient behind sample weather', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	await page.goto('/graphics');
	const forecast = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Seven-Day Forecast', exact: true }) });
	await forecast.getByRole('button', { name: 'Duplicate' }).click();
	const editor = page.getByRole('dialog');
	const bezel = editor.getByRole('region', { name: 'Layer list' }).getByRole('button', { name: /Weather Bezel$/ });
	await bezel.click();
	const mode = editor.getByRole('combobox', { name: 'Fill mode' });
	const markers = editor.getByRole('group', { name: 'Gradient stops' });
	const centerStop = markers.getByRole('button', { name: 'Center stop at 0%' });
	const edgeStop = markers.getByRole('button', { name: 'Edge stop at 100%' });
	const solid = await editor.getByLabel('Fill', { exact: true }).inputValue();
	await mode.selectOption('radial');
	await expect(editor.getByLabel('Center color')).toHaveValue(solid);
	await expect(editor.getByLabel('Angle (°)')).toHaveCount(0);
	await editor.getByLabel('Center color').fill('#000000');
	await editor.getByLabel('Center opacity (%)').fill('60');
	await editor.getByLabel('Center opacity (%)').press('Tab');
	await edgeStop.click();
	await expect(editor.getByLabel('Edge color')).toHaveValue(solid);
	await expect(editor.getByLabel('Edge opacity (%)')).toHaveValue('0');
	await editor.getByLabel('Edge color').fill('#000000');
	await editor.getByRole('button', { name: 'Add stop', exact: true }).click();
	await editor.getByLabel('Position (%)').fill('40');
	await editor.getByLabel('Position (%)').press('Tab');
	await editor.getByLabel('Stop opacity (%)', { exact: true }).fill('60');
	await editor.getByLabel('Stop opacity (%)', { exact: true }).press('Tab');
	await editor.getByLabel('Stroke (px)').fill('0');
	await editor.getByLabel('Stroke (px)').press('Tab');
	await editor.getByLabel('Opacity (%)', { exact: true }).fill('100');
	await editor.getByLabel('Opacity (%)', { exact: true }).press('Tab');
	await mode.selectOption('gradient');
	await markers.getByRole('button', { name: 'Start stop at 0%' }).click();
	await expect(editor.getByLabel('Start opacity (%)')).toHaveValue('60');
	await expect(editor.getByLabel('Angle (°)')).toHaveValue('90');
	await mode.selectOption('radial');
	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	const yaml = editor.getByRole('textbox', { name: 'Graphics YAML' });
	const preset = parse(await yaml.inputValue());
	expect(preset.layers.find((layer: { name?: string }) => layer.name === 'Weather Bezel').shape.gradient).toEqual({
		mode: 'radial', start: { color: '#000000', opacity: 60 }, end: { color: '#000000', opacity: 0 },
		stops: [{ position: 40, color: '#000000', opacity: 60 }],
	});
	await editor.getByRole('button', { name: 'Visual', exact: true }).click();
	await expect(mode).toHaveValue('radial');
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill(`Radial backdrop ${randomUUID().slice(0, 8)}`);
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);
	const id = new URL(page.url()).pathname.split('/').at(-1)!;
	try {
		await page.reload();
		await bezel.click();
		await expect(mode).toHaveValue('radial');
		await centerStop.click();
		await expect(editor.getByLabel('Center opacity (%)')).toHaveValue('60');
		await edgeStop.click();
		await expect(editor.getByLabel('Edge opacity (%)')).toHaveValue('0');
		await markers.getByRole('button', { name: 'Stop at 40%', exact: true }).click();
		await expect(editor.getByLabel('Stop opacity (%)', { exact: true })).toHaveValue('60');
		await expect(editor.locator('.graphics-weather-preview')).toContainText('Sample Weather');
		const backdrop = editor.locator('.graphics-canvas-layer').first();
		await expect(backdrop).toHaveAccessibleName(/Weather Bezel$/);
		const { center, inner, edge } = await backdrop.locator('img').evaluate(async (image: HTMLImageElement) => {
			await image.decode();
			const canvas = document.createElement('canvas');
			canvas.width = image.naturalWidth;
			canvas.height = image.naturalHeight;
			const context = canvas.getContext('2d')!;
			context.drawImage(image, 0, 0);
			const x = Math.floor(canvas.width / 2);
			const y = Math.floor(canvas.height / 2);
			return {
				center: [...context.getImageData(x, y, 1, 1).data],
				inner: context.getImageData(x, Math.floor(canvas.height * 0.35), 1, 1).data[3],
				edge: context.getImageData(x, 0, 1, 1).data[3],
			};
		});
		expect(center.slice(0, 3)).toEqual([0, 0, 0]);
		expect(center[3]).toBeGreaterThanOrEqual(145);
		expect(center[3]).toBeLessThanOrEqual(153);
		expect(inner).toBe(center[3]);
		expect(edge).toBeLessThan(6);
	}
	finally {
		await page.request.delete(`/api/v1/graphics/presets/${id}`, { headers: { 'x-moirai-csrf': csrf } });
	}
});

test('uploads and selects custom media from the layer inspector', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await addLayer(editor, 'media');
	const mediaPicker = editor.getByRole('combobox', { name: 'Media', exact: true });
	await mediaPicker.click();
	const animated = editor.getByRole('option', { name: 'Animated sample logo' });
	await expect(animated.locator('img')).toBeVisible();
	await animated.click();
	await expect(mediaPicker).toContainText('Animated sample logo');

	const chooser = page.waitForEvent('filechooser');
	await editor.getByRole('button', { name: 'Upload media' }).click();
	const response = page.waitForResponse(result => result.url().endsWith('/api/v1/graphics/assets') && result.request().method() === 'POST');
	await (await chooser).setFiles('apps/server/assets/graphics-watermark.png');
	const uploaded = await response;
	expect(uploaded.ok()).toBe(true);
	const { id } = await uploaded.json();
	try {
		await expect(editor.getByRole('combobox', { name: 'Media', exact: true }).locator('img')).toHaveAttribute('src', `/api/v1/graphics/assets/${id}`);
		await expect(editor.locator('.graphics-canvas-layer img')).toHaveAttribute('src', `/api/v1/graphics/assets/${id}`);
	}
	finally {
		await page.request.delete(`/api/v1/graphics/assets/${id}`, { headers: { 'x-moirai-csrf': csrf } });
	}
});

test('wraps graphics reference tables and code in narrow in-app help', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 700 });
	await authenticateAdministrator(page);
	await page.goto('/graphics');
	await page.getByRole('button', { name: 'Help with Graphics' }).click();
	const content = page.locator('.help-drawer-content');
	await expect(content.getByRole('table').first()).toBeVisible();
	await expect(content.locator('pre').first()).toBeAttached();
	expect(await content.evaluate(element => element.scrollWidth)).toBe(await content.evaluate(element => element.clientWidth));
});

test('resizes and rotates a layer and anchors text to it', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	const editor = page.getByRole('dialog');
	await addLayer(editor, 'shape');
	const width = editor.getByLabel('Width (px)', { exact: true });
	const before = Number(await width.inputValue());
	const resize = editor.getByRole('button', { name: 'Resize layer e', exact: true });
	await resize.press('Shift+ArrowRight');
	const keyboardWidth = Number(await width.inputValue());
	expect(keyboardWidth).toBeGreaterThan(before);
	await resize.hover();
	const edge = (await resize.boundingBox())!;
	await page.mouse.down();
	await page.mouse.move(edge.x + edge.width / 2 + 24, edge.y + edge.height / 2);
	await expect(width).toHaveValue(String(keyboardWidth));
	await page.mouse.up();
	await expect.poll(async () => Number(await width.inputValue())).toBeGreaterThan(keyboardWidth);
	const rotate = editor.getByRole('button', { name: 'Rotate layer' });
	await rotate.scrollIntoViewIfNeeded();
	const handle = await rotate.boundingBox();
	expect(handle).not.toBeNull();
	await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
	await page.mouse.down();
	await page.mouse.move(handle!.x + 45, handle!.y + 15);
	await expect(editor.locator('.graphics-transform-angle')).not.toHaveText('0°');
	await page.keyboard.press('Escape');
	await page.mouse.up();
	await expect(editor.getByLabel('Rotation (°)')).toHaveValue('0');
	await rotate.press('Shift+ArrowRight');
	await expect(editor.getByLabel('Rotation (°)')).toHaveValue('10');
	await editor.getByLabel('Skew X (°)').fill('12');
	await editor.getByLabel('Skew X (°)').press('Tab');
	await editor.getByLabel('Layer name').fill('  Caption background  ');
	await editor.getByLabel('Layer name').press('Tab');
	await expect(editor.getByRole('button', { name: '1. Caption background', exact: true })).toBeVisible();
	await addLayer(editor, 'text');
	await editor.getByLabel('Anchor to').selectOption({ label: 'Layer 2 · Caption background' });
	await editor.getByLabel('Target anchor').selectOption('center_left');
	await editor.getByLabel('Horizontal offset (%)').fill('4');
	await editor.getByLabel('Horizontal offset (%)').press('Tab');
	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	await expect(editor.getByRole('textbox', { name: 'Graphics YAML' })).toHaveValue(/skewX: 12[\s\S]*rotation: 10[\s\S]*attachment:[\s\S]*offsetX: 4|rotation: 10[\s\S]*skewX: 12[\s\S]*attachment:[\s\S]*offsetX: 4/);
	await editor.getByRole('button', { name: 'Visual', exact: true }).click();
	await expect(editor.getByLabel('Horizontal offset (%)')).toHaveValue('4');
	await editor.getByRole('button', { name: '2. Caption background', exact: true }).click();
	await expect(editor.getByLabel('Layer name')).toHaveValue('Caption background');
	await editor.getByLabel('Layer name').fill('');
	await editor.getByLabel('Layer name').press('Tab');
	await expect(editor.getByRole('button', { name: '2. Shape', exact: true })).toBeVisible();
	await expect(editor.getByText('Reassign attached layers before removing this layer.')).toBeVisible();
	await expect(editor.getByRole('button', { name: 'Remove layer', exact: true })).toBeDisabled();
});

test('uses the latest channel and scrub position for editable Liquid labels', async ({ page }) => {
	await authenticateAdministrator(page);
	const first = { id: randomUUID(), number: '27', name: 'Alpine TV', logo: null };
	const second = { id: randomUUID(), number: '48', name: 'Coastal TV', logo: null };
	await page.route('**/api/v1/channels', route => route.fulfill({ json: [first, second] }));

	let releaseOld!: () => void;
	const oldResponse = new Promise<void>(resolve => {
		releaseOld = resolve;
	});
	let confirmOld!: () => void;
	const oldRequested = new Promise<void>(resolve => {
		confirmOld = resolve;
	});
	const requests: Array<{ channelId: string; elapsed: number }> = [];
	await page.route('**/api/v1/graphics/preview-context?**', async route => {
		const query = new URL(route.request().url()).searchParams;
		const channelId = query.get('channelId')!;
		const elapsed = Number(query.get('elapsedMs'));
		requests.push({ channelId, elapsed });
		const channel = channelId === first.id ? first : second;
		if (channel === first && elapsed === 5000) {
			confirmOld();
			await oldResponse;
		}

		await route.fulfill({ json: {
			availability: elapsed === 8500 ? 'gap' : 'available',
			context: { ...emptyGraphicsContext(channel), now: elapsed === 8500 ? null : { title: `${channel.name} at ${elapsed}` } },
		} }).catch(() => undefined);
	});

	try {
		await page.goto('/graphics/new');
		const editor = page.getByRole('dialog');
		await addLayer(editor.getByRole('region', { name: 'Layers' }), 'text');
		await editor.getByRole('textbox', { name: 'Text or Liquid template' }).fill('{{ channel.number }} {{ now.title }}');
		const preview = editor.getByRole('region', { name: 'Preview' });
		const canvas = preview.locator('.graphics-canvas');
		const picker = preview.getByRole('combobox', { name: 'Preview channel' });
		await picker.click();
		await editor.getByRole('option', { name: /Alpine TV/ }).click();
		await oldRequested;
		await picker.click();
		await editor.getByRole('option', { name: /Coastal TV/ }).click();
		await expect(canvas).toContainText('48 Coastal TV at 5000');
		releaseOld();

		const slider = preview.getByRole('slider');
		await slider.evaluate((input: HTMLInputElement) => {
			for (const value of ['6100', '6200', '6300']) {
				input.value = value;
				input.dispatchEvent(new Event('input', { bubbles: true }));
			}
		});
		await expect(canvas).toContainText('48 Coastal TV at 6300');
		expect(requests.filter(item => item.channelId === second.id).map(item => item.elapsed)).toEqual([5000, 6300]);

		await slider.evaluate((input: HTMLInputElement) => {
			input.value = '8500';
			input.dispatchEvent(new Event('input', { bubbles: true }));
		});
		await expect(preview.getByRole('status').filter({ hasText: 'Schedule gap' })).toBeVisible();
		await expect(canvas).toContainText('48');
		await expect(canvas).not.toContainText(/Alpine TV|Coastal TV at/);
	}
	finally {
		releaseOld();
	}
});

test('clears graphics when switching to an unassigned channel and resetting its draft', async ({ page }) => {
	const headers = { 'x-moirai-csrf': await authenticateAdministrator(page) };
	const ids: string[] = [];
	try {
		const preset = graphicsExampleIds[0]!;
		for (const [name, graphicsPresetId] of [['Assigned station', preset], ['Unassigned station', undefined]] as const) {
			const created = await page.request.post('/api/v1/channels', {
				headers, data: { name, number: `overlay-${randomUUID().slice(0, 8)}`, graphicsPresetId },
			});
			expect(created.ok()).toBe(true);
			const channel = await created.json();
			if (!graphicsPresetId) {
				expect(channel).not.toHaveProperty('graphicsPresetId');
			}
			ids.push(channel.id);
		}

		await page.goto(`/channels/${ids[0]}`);
		const editor = page.getByRole('dialog');
		const summary = editor.getByRole('button', { name: /On-screen graphics Show watermarks/ });
		const selector = editor.getByRole('combobox', { name: 'Graphics preset' });
		await summary.click();
		await expect(selector).toHaveValue(preset);
		await editor.getByRole('button', { name: 'Close channel editor' }).click();

		await page.getByRole('button', { name: 'Edit Unassigned station' }).click();
		if (await summary.getAttribute('aria-expanded') === 'false') {
			await summary.click();
		}
		await expect(selector).toBeEnabled();
		await expect(selector).toHaveValue('');
		await selector.selectOption(preset);
		await editor.getByRole('button', { name: 'Reset', exact: true }).click();
		await editor.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
		await expect(selector).toHaveValue('');
		await expect(editor.getByRole('button', { name: 'Reset', exact: true })).toBeDisabled();
	}
	finally {
		for (const id of ids) {
			await page.request.delete(`/api/v1/channels/${id}`, { headers });
		}
	}
});

for (const width of [1440, 320]) {
	test(`keeps preview controls in place through rendering and retry at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.emulateMedia({ reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
		await authenticateAdministrator(page);
		await page.goto('/graphics/new');
		const editor = page.getByRole('dialog');
		const panel = editor.getByRole('region', { name: 'Preview' });
		const canvas = panel.locator('.graphics-canvas');
		const progress = panel.locator('.graphics-preview-progress');
		const slider = panel.getByRole('slider');
		const action = panel.locator('.graphics-preview-trigger');
		const positions = () => Promise.all([
			canvas, slider, panel.getByRole('combobox', { name: 'Preview channel' }), action,
			panel.locator('.graphics-panel-heading'), panel.locator('.graphics-preview-actions'), editor.locator('.resource-editor-action-bar'),
		].map(locator => locator.boundingBox()));
		await expect(action).toBeEnabled();
		await page.evaluate(() => document.fonts.ready);
		await expect.poll(() => editor.evaluate(element => element.getAnimations().filter(animation => animation.playState === 'running').length)).toBe(0);
		const initial = await positions();

		let release!: () => void;
		const held = new Promise<void>(resolve => {
			release = resolve;
		});
		let attempts = 0;
		await page.route('**/api/v1/graphics/preview', async route => {
			attempts++;
			if (attempts === 1) {
				await held;
			}
			if (attempts === 2 || attempts === 5) {
				await route.fulfill({
					path: 'apps/server/assets/graphics-watermark.png', contentType: 'image/png',
					headers: { 'X-Moirai-Graphics-Warning': 'An attached layer was skipped.' },
				});
				return;
			}
			await route.fulfill({ status: 503, json: {
				code: 'graphics_preview_busy',
				message: attempts === 4 ? 'The renderer is busy. '.repeat(400) : 'The renderer is busy.',
			} });
		});

		try {
			await action.click();
			await expect(progress).toHaveText('Generating preview…');
			await expect(action).toBeDisabled();
			if (width === 320) {
				await expect(progress.locator('.loading-spinner')).toBeHidden();
			}
			else {
				await expect(progress.locator('.loading-spinner')).toBeVisible();
			}
			expect(await positions()).toEqual(initial);
		}
		finally {
			release();
		}

		await expect(progress).toHaveText('Retrying preview…');
		await expect(canvas.getByRole('img', { name: 'Frame rendered by Next' })).toBeVisible();
		await expect(canvas.getByRole('status').filter({ hasText: 'An attached layer was skipped.' })).toBeVisible();
		expect(await positions()).toEqual(initial);

		await action.click();
		await expect(action).toHaveText('Retry');
		const feedback = canvas.getByRole('alert');
		await expect(feedback).toBeVisible();
		await feedback.focus();
		await expect(feedback).toBeFocused();
		expect(await feedback.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
		expect(await positions()).toEqual(initial);

		await action.focus();
		await action.press('Enter');
		await expect(canvas.getByRole('img', { name: 'Frame rendered by Next' })).toBeVisible();
		await expect(action).toHaveText('Preview');
		expect(attempts).toBe(5);
		expect(await positions()).toEqual(initial);

		await action.click();
		await expect(progress).toHaveText('Retrying preview…');
		await slider.press('ArrowRight');
		await expect(progress).toBeEmpty();
		await expect(action).toBeEnabled();
		await page.waitForTimeout(1100);
		expect(attempts).toBe(6);
		await expect(canvas.getByRole('img', { name: 'Frame rendered by Next' })).toBeHidden();
	});
}
