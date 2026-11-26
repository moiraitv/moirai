import { expect, test, type Locator, type Page } from '@playwright/test';
import { graphicsAnchors } from '@moirai/shared';
import { stringify } from 'yaml';
import { authenticateAdministrator } from './authentication';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

const placement = {
	id: 'ab1a05c5-f619-431d-8c72-1306bdd066af', name: 'Resize target', width: 32,
	anchor: 'bottom_left', horizontalMargin: 10, verticalMargin: 10, opacity: 100, withinSource: false,
	timing: { mode: 'always' },
};

const shape = {
	...placement, kind: 'shape', height: 26,
	shape: { primitive: 'rectangle', width: 576, height: 120, fill: '#103C36', stroke: '#FFFFFF', strokeWidth: 0, radius: 0 },
};

const handles = [
	['nw', -1, -1, 'nwse-resize'], ['n', 0, -1, 'ns-resize'], ['ne', 1, -1, 'nesw-resize'],
	['e', 1, 0, 'ew-resize'], ['se', 1, 1, 'nwse-resize'], ['s', 0, 1, 'ns-resize'],
	['sw', -1, 1, 'nesw-resize'], ['w', -1, 0, 'ew-resize'],
] as const;

async function openEditor(page: Page): Promise<Locator> {
	await authenticateAdministrator(page);
	await page.goto('/graphics/new');
	return page.getByRole('dialog');
}

async function setLayers(editor: Locator, layers: object[]): Promise<void> {
	await editor.getByRole('button', { name: 'YAML', exact: true }).click();
	await editor.getByRole('textbox', { name: 'Graphics YAML' }).fill(stringify({ version: 1, layers }, { aliasDuplicateObjects: false }));
	await editor.getByRole('button', { name: 'Visual', exact: true }).click();
	await editor.getByRole('button', { name: /^\d+\. Resize target$/ }).click();
}

function resizeHandle(editor: Locator, direction: string): Locator {
	return editor.getByRole('button', { name: `Resize layer ${direction}`, exact: true });
}

async function startDrag(page: Page, target: Locator): Promise<{ x: number; y: number }> {
	await target.hover();
	const box = (await target.boundingBox())!;
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	expect(await target.evaluate((element, point) => element.contains(document.elementFromPoint(point.x, point.y)), { x, y })).toBe(true);
	await page.mouse.move(x, y);
	await page.mouse.down();
	return { x, y };
}

async function drag(page: Page, target: Locator, dx: number, dy: number): Promise<void> {
	const { x, y } = await startDrag(page, target);
	await page.mouse.move(x + dx, y + dy, { steps: 3 });
	await page.mouse.up();
}

function near(actual: number, expected: number): void {
	expect(Math.abs(actual - expected), `${actual} should be near ${expected}`).toBeLessThan(1.5);
}

function layerBox(layer: Locator) {
	return layer.evaluate(element => {
		const box = element.getBoundingClientRect();
		const frame = element.parentElement!.getBoundingClientRect();
		return { x: box.x - frame.x, y: box.y - frame.y, width: box.width, height: box.height, frameWidth: frame.width, frameHeight: frame.height };
	});
}

test('moves layers and tracks every resize handle at all nine frame anchors', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 940 });
	const editor = await openEditor(page);
	await setLayers(editor, [shape]);
	const layer = editor.getByRole('button', { name: 'Select layer 1: Resize target', exact: true });
	for (const anchor of graphicsAnchors) {
		await test.step(anchor, async () => {
			const anchorControl = editor.getByRole('radio', { name: anchor.replaceAll('_', ' '), exact: true });
			await anchorControl.check();
			const marginX = Number(await editor.getByLabel('Horizontal margin (%)').inputValue()) / 100;
			const marginY = Number(await editor.getByLabel('Vertical margin (%)').inputValue()) / 100;
			await expect.poll(async () => {
				const { x, y, width, height, frameWidth, frameHeight } = await layerBox(layer);
				const expectedX = anchor.endsWith('left') ? frameWidth * marginX : anchor.endsWith('right')
					? frameWidth * (1 - marginX) - width : (frameWidth - width) / 2 + frameWidth * marginX;
				const expectedY = anchor.startsWith('top') ? frameHeight * marginY : anchor.startsWith('bottom')
					? frameHeight * (1 - marginY) - height : (frameHeight - height) / 2 + frameHeight * marginY;
				return Math.hypot(x - expectedX, y - expectedY);
			}).toBeLessThan(1.5);
			await expect(layer).toHaveCSS('cursor', 'grab');
			const original = await layerBox(layer);
			const start = await startDrag(page, layer);
			await expect(layer).toHaveCSS('cursor', 'grabbing');
			await page.mouse.move(start.x + 8, start.y + 6);
			await page.mouse.up();
			const moved = await layerBox(layer);
			near(moved.x, original.x + 8);
			near(moved.y, original.y + 6);
			near(moved.width, original.width);
			near(moved.height, original.height);
			await drag(page, layer, -8, -6);

			for (const [handle, x, y, cursor] of handles) {
				await test.step(handle, async () => {
					const control = resizeHandle(editor, handle);
					await expect(control).toHaveCSS('cursor', cursor);
					const before = await layerBox(layer);
					const width = editor.getByLabel('Width (%)');
					const committedWidth = await width.inputValue();
					const start = await startDrag(page, control);
					await page.mouse.move(start.x + x * 9, start.y + y * 7);
					const resized = await layerBox(layer);
					near(resized.x, before.x + Math.min(x, 0) * 9);
					near(resized.y, before.y + Math.min(y, 0) * 7);
					near(resized.width, before.width + Math.abs(x) * 9);
					near(resized.height, before.height + Math.abs(y) * 7);
					await expect(width).toHaveValue(committedWidth);
					await page.mouse.up();
					near((await layerBox(layer)).width, resized.width);
					await expect(anchorControl).toBeChecked();
					await drag(page, control, -x * 9, -y * 7);
				});
			}
		});
	}
});

test('resizes along rotated and skewed axes and updates attachment offsets', async ({ page }) => {
	const editor = await openEditor(page);
	const target = { ...shape, id: '6a547280-b202-46ad-954c-0626212dcc25', name: 'Attachment target', anchor: 'center', width: 55, height: 48 };
	const attachment = { layerId: target.id, anchor: 'center', offsetX: 0, offsetY: 0 };
	await setLayers(editor, [target, { ...shape, anchor: 'center', rotation: 90, shape: { ...shape.shape, skewX: 12 }, attachment }]);
	const layer = editor.getByRole('button', { name: 'Select layer 1: Resize target', exact: true });
	const edge = resizeHandle(editor, 'e');
	await expect(edge).toHaveCSS('cursor', 'ns-resize');
	await expect(resizeHandle(editor, 'n')).toHaveCSS('cursor', 'ew-resize');
	await expect(resizeHandle(editor, 'sw')).toHaveCSS('cursor', 'nwse-resize');
	const original = await layerBox(layer);
	await drag(page, edge, 0, 14);
	const resized = await layerBox(layer);
	near(resized.x, original.x);
	near(resized.y, original.y);
	near(resized.width, original.width);
	near(resized.height, original.height + 14);
	expect(Number(await editor.getByLabel('Vertical offset (%)').inputValue())).toBeGreaterThan(0);
	await drag(page, layer, -14, -8);
	const moved = await layerBox(layer);
	near(moved.x, resized.x - 14);
	near(moved.y, resized.y - 8);
	await expect(editor.getByLabel('Target anchor')).toHaveValue('center');
});

test('keeps text, media, and clock corners proportional', async ({ page }) => {
	const editor = await openEditor(page);
	const media = await (await page.request.get('/api/v1/graphics/assets')).json() as Array<{ id: string; kind: string }>;
	const layers = [
		{ ...placement, kind: 'text', text: 'Resize me', style: { size: 52, color: '#FFFFFF' } },
		{ ...placement, kind: 'media', assetId: media.find(asset => asset.kind === 'image')!.id },
		{ ...placement, kind: 'clock', width: 14, badge: { color: '#FFFFFF', background: '#000000', backgroundOpacity: 100 } },
	];
	const layer = editor.getByRole('button', { name: 'Select layer 1: Resize target', exact: true });
	for (const entry of layers) {
		await test.step(entry.kind, async () => {
			await setLayers(editor, [entry]);
			const corner = resizeHandle(editor, 'sw');
			await expect(corner).toHaveCSS('cursor', 'nesw-resize');
			await expect(resizeHandle(editor, 'w')).toHaveCount(0);
			const before = await layerBox(layer);
			const dx = 16;
			await drag(page, corner, -dx, dx * before.height / before.width);
			await expect.poll(async () => Math.abs((await layerBox(layer)).width - before.width - dx)).toBeLessThan(1.5);
			const after = await layerBox(layer);
			near(after.height, before.height * (1 + dx / before.width));
			near(after.x + after.width, before.x + before.width);
			near(after.y, before.y);
		});
	}
});

test('resizes a scaled shape at its native width limit and moves it from a clamped margin', async ({ page }) => {
	const editor = await openEditor(page);
	const layer = editor.getByRole('button', { name: 'Select layer 1: Resize target', exact: true });
	await setLayers(editor, [{ ...placement, kind: 'shape', anchor: 'top_center', shape: { ...shape.shape, width: 1920, height: 600 } }]);
	const before = await layerBox(layer);
	await drag(page, resizeHandle(editor, 'w'), -16, 0);
	const resized = await layerBox(layer);
	near(resized.x, before.x - 16);
	near(resized.width, before.width + 16);
	near(resized.height, before.height);

	await setLayers(editor, [{ ...shape, anchor: 'top_right', horizontalMargin: 80 }]);
	const clamped = await layerBox(layer);
	near(clamped.x, 0);
	await drag(page, layer, 16, 0);
	near((await layerBox(layer)).x, 16);

	const original = await layerBox(layer);
	const start = await startDrag(page, resizeHandle(editor, 'e'));
	await page.mouse.move(page.viewportSize()!.width - 1, start.y);
	await page.mouse.move(start.x - 12, start.y);
	await page.mouse.up();
	near((await layerBox(layer)).width, original.width - 12);
});

test('drags past zero on both offset axes for every anchor and saves a negative centered placement', async ({ page }) => {
	const editor = await openEditor(page);
	const layer = editor.getByRole('button', { name: 'Select layer 1: Resize target', exact: true });
	const horizontal = editor.getByLabel('Horizontal margin (%)');
	const vertical = editor.getByLabel('Vertical margin (%)');
	for (const anchor of graphicsAnchors) {
		await test.step(anchor, async () => {
			await setLayers(editor, [{ ...shape, anchor, horizontalMargin: 0, verticalMargin: 0 }]);
			const original = await layerBox(layer);
			const dx = anchor.endsWith('right') ? 14 : -14;
			const dy = anchor.startsWith('bottom') ? 9 : -9;
			await drag(page, layer, dx, dy);
			const moved = await layerBox(layer);
			near(moved.x, original.x + dx);
			near(moved.y, original.y + dy);
			await expect(horizontal).toHaveValue(/^-/);
			await expect(vertical).toHaveValue(/^-/);
			await drag(page, layer, -2 * dx, -2 * dy);
			await expect(horizontal).toHaveValue(/^[1-9]/);
			await expect(vertical).toHaveValue(/^[1-9]/);
		});
	}

	await setLayers(editor, [{ ...shape, anchor: 'center', horizontalMargin: 0, verticalMargin: 0 }]);
	await drag(page, layer, -14, -9);
	await vertical.fill('-8');
	await vertical.press('Tab');
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill('Signed placement');
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).toHaveURL(/\/graphics\/[\da-f-]{36}$/);
	await page.reload();
	await editor.getByRole('button', { name: /^\d+\. Resize target$/ }).click();
	await expect(horizontal).toHaveValue(/^-/);
	await expect(vertical).toHaveValue('-8');
});

test('can drag flush handles inward and recovers the original geometry on Escape', async ({ page }) => {
	await page.setViewportSize({ width: 430, height: 900 });
	const editor = await openEditor(page);
	const layer = editor.getByRole('button', { name: 'Select layer 1: Resize target', exact: true });
	const placements = [
		{ anchor: 'bottom_left', direction: 'sw', dy: -7, width: shape.width, height: 8 },
		{ anchor: 'top_center', direction: 'w', dy: 0, width: 100, height: shape.height },
	];
	for (const { anchor, direction, dy, width, height } of placements) {
		await setLayers(editor, [{ ...shape, anchor, horizontalMargin: 0, verticalMargin: 0, width, height }]);
		const control = resizeHandle(editor, direction);
		await control.hover();
		const original = await layerBox(layer);
		const start = await startDrag(page, control);
		await page.mouse.move(start.x + 18, start.y + dy);
		const resized = await layerBox(layer);
		near(resized.x, original.x + 18);
		near(resized.y, original.y);
		near(resized.width, original.width - 18);
		near(resized.height, original.height + dy);
		await page.keyboard.press('Escape');
		await page.mouse.up();
		await expect(editor).toBeVisible();
		near((await layerBox(layer)).width, original.width);
		await drag(page, control, 18, dy);
		near((await layerBox(layer)).width, resized.width);
	}
});
