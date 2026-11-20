import { expect, type Locator } from '@playwright/test';
import sharp from 'sharp';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from './documentation/fixture';
import { authenticateAdministrator } from './authentication';
import { seedSchedule } from './documentation/seed';

test.use({ actionTimeout: 15_000 });

async function reset(editor: Locator): Promise<void> {
	await editor.getByRole('button', { name: 'Reset', exact: true }).click();
	await editor.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
}

for (const collection of ['encoding-profiles', 'credit-templates', 'guide-templates', 'pre-rolls', 'mid-rolls', 'post-rolls', 'tail-fillers']) {
	test(`adds ${collection} once, stays open, and saves further edits`, async ({ page }) => {
		await authenticateAdministrator(page);
		const base = `${collection.endsWith('templates') || collection === 'encoding-profiles' ? '/playback' : '/filler'}/${collection}`;
		await page.goto(`${base}/new`);
		const editor = page.getByRole('dialog').last();
		const name = editor.getByRole('textbox', { name: 'Name', exact: true });
		const restoredNotice = editor.getByRole('status').filter({ hasText: 'Previous draft restored' });
		await expect(restoredNotice).toHaveCount(0);
		await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
		await name.fill('  Retained new resource  ');
		await page.reload();
		await expect(name).toHaveValue('  Retained new resource  ');
		await expect(restoredNotice).toBeVisible();
		await restoredNotice.getByRole('button', { name: 'Dismiss notification' }).click();
		await expect(restoredNotice).toHaveCount(0);
		await editor.getByRole('button', { name: 'Add', exact: true }).click();
		await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
		await expect(name).toHaveValue('Retained new resource');
		await expect(page).not.toHaveURL(`${base}/new`);
		const savedUrl = page.url();
		await name.fill('Further changes');
		await editor.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(editor.getByRole('button', { name: 'Close', exact: true })).toHaveClass(/secondary/);
		await expect(page).toHaveURL(savedUrl);
		await name.fill('Discard only this draft');
		await reset(editor);
		await expect(name).toHaveValue('Further changes');
		await page.reload();
		await expect(name).toHaveValue('Further changes');
		await editor.getByRole('button', { name: 'Close', exact: true }).click();
		await expect(page).toHaveURL(url => url.pathname === base);
		if (collection === 'guide-templates') {
			await expect(page).toHaveURL(url => url.searchParams.get('tab') === 'channel');
		}
		await expect(editor).toHaveCount(0);
	});
}

test('retains Programs, Templates, and channel Schedules through reload and explicit saves', async ({ page, documentationServer }) => {
	const { channel, sequenceProgramIds, template } = await seedSchedule(page, documentationServer.directory);
	for (const [url, label] of [
		[`/schedules/programs/${sequenceProgramIds[0]}`, 'Name'],
		[`/schedules/templates/${template.id}`, 'Template name'],
	]) {
		await page.goto(url!);
		const editor = page.getByRole('dialog').last();
		const name = editor.getByRole('textbox', { name: new RegExp(`^${label}`) });
		await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
		await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toHaveCount(0);
		await name.fill('Retained scheduling draft');
		await page.reload();
		await expect(name).toHaveValue('Retained scheduling draft');
		await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toBeVisible();
		await editor.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
		await expect(page).toHaveURL(url!);
	}
	await page.goto(`/schedules/channels/${channel.id}`);
	const editor = page.getByRole('dialog').last();
	const layers = editor.locator('.schedule-layer.conditional');
	const count = (await layers.count()) + 1;
	await editor.getByRole('button', { name: 'Add Conditional Template', exact: true }).click();
	await expect(layers).toHaveCount(count);
	await page.reload();
	await expect(layers).toHaveCount(count);
	await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toBeVisible();
	await editor.getByRole('button', { name: /^(?:Add|Save)$/u }).click();
	await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await expect(page).toHaveURL(`/schedules/channels/${channel.id}`);
});

test('dismisses the restored-draft notification automatically and keeps later saves distinct', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.clock.install();
	await page.goto('/playback/credit-templates/new');
	const editor = page.getByRole('dialog').last();
	const name = editor.getByRole('textbox', { name: 'Name', exact: true });
	await name.fill('Retained notice');
	await page.reload();
	await expect(name).toHaveValue('Retained notice');
	const notice = editor.getByRole('status').filter({ hasText: 'Previous draft restored' });
	await expect(notice).toBeVisible();
	await page.clock.fastForward(6000);
	await expect(notice).toHaveCount(0);
	await name.fill('Still editing');
	await expect(notice).toHaveCount(0);
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(editor.getByRole('status').filter({ hasText: 'Credit Template saved.' })).toBeVisible();
	await expect(notice).toHaveCount(0);
});

test('restores an unsaved plain-text external source URL from the Program draft', async ({ page }) => {
	await authenticateAdministrator(page);
	const base = '/schedules/programs';
	await page.goto(base);
	await page.getByRole('link', { name: 'New Program', exact: true }).first().click();
	const editor = page.getByRole('dialog').last();
	const types = editor.getByRole('radiogroup', { name: 'Program type' });
	const external = types.getByRole('radio', { name: /^External Media\b/u });
	await external.press('Space');
	await editor.getByRole('textbox', { name: /^Name\b/u }).fill('Camera feed');
	await editor.getByRole('combobox', { name: 'Source type', exact: true }).selectOption('rtsp-live');
	const url = 'rtsp://camera.example/fixture';
	const source = editor.getByRole('textbox', { name: 'Source URL', exact: true });
	await source.fill(url);
	await expect(source).toHaveAttribute('type', 'text');

	await types.getByRole('radio', { name: /^Sequence\b/u }).press('Space');
	await expect(source).toBeHidden();

	await editor.getByRole('button', { name: 'Close program editor', exact: true }).click();
	await expect(page).toHaveURL(base);
	await expect(editor).toHaveCount(0);
	await page.reload();
	await page.getByRole('link', { name: 'New Program', exact: true }).first().click();
	await expect(editor.getByRole('textbox', { name: /^Name\b/u })).toHaveValue('Camera feed');
	await external.press('Space');
	await expect(source).toHaveValue(url);
});

test('shows the saved External Media source URL in the editor and Program summary', async ({ page }) => {
	// The oldest supported browsers provide the URL constructor without its static parse method.
	await page.addInitScript(() => {
		Reflect.deleteProperty(URL, 'parse');
	});
	await authenticateAdministrator(page);
	const base = '/schedules/programs';
	await page.goto(`${base}/new`);
	const editor = page.getByRole('dialog', { name: /Program/u });
	await editor.getByRole('radiogroup', { name: 'Program type' }).getByText('External Media', { exact: true }).click();
	await editor.getByRole('textbox', { name: /^Name\b/u }).fill('Harbor Camera');
	await editor.getByRole('combobox', { name: 'Source type', exact: true }).selectOption('rtsp-live');
	const source = editor.getByRole('textbox', { name: 'Source URL', exact: true });
	const initial = 'rtsp://camera.example/harbor';
	const replacement = 'rtsps://10.1.1.1:7441/harbor-new?enableSrtp';
	await source.fill('rtsp://camera.localhost/live');
	await expect(source).toHaveAccessibleDescription(/reserved/i);
	await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
	await source.fill('missing-scheme');
	await expect(editor.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
	await source.fill(initial);
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).not.toHaveURL(`${base}/new`);
	await expect(source).toHaveValue(initial);

	await source.fill('rtsps://[::ffff:127.0.0.1]/live');
	await expect(source).toHaveAccessibleDescription(/reserved/i);
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	await reset(editor);
	await expect(source).toHaveValue(initial);
	await source.fill(replacement);
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await page.reload();
	await expect(source).toHaveValue(replacement);
	await editor.getByRole('button', { name: 'Close program editor', exact: true }).click();
	await expect(page).toHaveURL(base);
	await page.getByText('Harbor Camera', { exact: true }).click();
	const summary = page.getByRole('region', { name: 'Harbor Camera', exact: true });
	await expect(summary.getByText(replacement, { exact: true })).toBeVisible();
	await expect(summary.getByText('External media source configured', { exact: true })).toBeVisible();
	await expect(summary).not.toContainText('0/0 available');
});

test('changes a saved External Media source type, resets the draft, and reuses a compatible URL', async ({ page }) => {
	await authenticateAdministrator(page);
	const base = '/schedules/programs';
	await page.goto(`${base}/new`);
	const editor = page.getByRole('dialog', { name: /Program/u });
	await editor.getByRole('radiogroup', { name: 'Program type' }).getByText('External Media', { exact: true }).click();
	await editor.getByRole('textbox', { name: /^Name\b/u }).fill('Switchable feed');
	const type = editor.getByRole('combobox', { name: 'Source type', exact: true });
	const source = editor.getByRole('textbox', { name: 'Source URL', exact: true });
	const save = editor.getByRole('button', { name: 'Save', exact: true });
	const url = 'https://media.example/fixture';
	await type.selectOption('hls-live');
	await source.fill(url);
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page).not.toHaveURL(`${base}/new`);
	const programUrl = page.url();

	await type.selectOption('rtsp-live');
	await expect(source).toHaveValue(url);
	await expect(source).toHaveAccessibleDescription(/valid RTSP/u);
	await expect(save).toBeDisabled();
	await reset(editor);
	await expect(type).toHaveValue('hls-live');
	await expect(source).toHaveValue(url);

	await type.selectOption('http-file');
	await expect(save).toBeDisabled();
	const duration = editor.getByRole('spinbutton', { name: 'Duration (seconds)', exact: true });
	await page.route('**/programs/external-media/duration', async route => {
		expect(route.request().postDataJSON()).toEqual({ sourceUrl: url });
		await route.fulfill({ json: { durationMs: 24_500 } });
	});
	await editor.getByRole('button', { name: 'Detect duration', exact: true }).click();
	await expect(duration).toHaveValue('24.5');
	await save.click();
	await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await expect(page).toHaveURL(programUrl);
	await page.reload();
	await expect(type).toHaveValue('http-file');
	await expect(duration).toHaveValue('24.5');
	await expect(source).toHaveValue(url);
});

test('offers only tail filler for an External Media slot and restores library roll controls on reselection', async ({ page, documentationServer }) => {
	const { template, program, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const source = await page.request.post('/api/v1/programs', { headers: requestHeaders, data: {
		name: 'External fixture', config: { type: 'external-media', sourceType: 'rtsp-live' }, sourceUrl: 'rtsp://camera.example/feed',
	} });
	expect(source.ok(), await source.text()).toBe(true);
	await page.goto(`/schedules/templates/${template.id}`);
	const editor = page.getByRole('dialog', { name: 'Template editor' });
	await editor.getByRole('button', { name: 'Advanced scheduling behavior' }).click();
	const slot = editor.getByRole('group', { name: 'Slot filler', exact: true });
	const defaults = editor.getByRole('group', { name: 'Template default filler', exact: true });
	const programField = editor.getByRole('combobox', { name: /^Program/u });
	await slot.getByRole('radio', { name: /^Pre-Roll /u }).check();
	await slot.getByRole('combobox', { name: 'Mode' }).selectOption('disabled');

	await programField.selectOption((await source.json()).id);
	await expect(slot.getByRole('radio')).toHaveCount(0);
	await expect(slot.getByRole('group', { name: 'Tail filler', exact: true })).toBeVisible();
	await slot.getByRole('combobox', { name: 'Mode' }).selectOption('disabled');
	await expect(defaults.getByRole('radio')).toHaveCount(4);

	await programField.selectOption(program.id);
	await slot.getByRole('radio', { name: /^Pre-Roll /u }).check();
	await expect(slot.getByRole('combobox', { name: 'Mode' })).toHaveValue('disabled');
});

test('restores a new HTTP-file Program draft with a fractional duration', async ({ page }) => {
	await authenticateAdministrator(page);
	const base = '/schedules/programs';
	await page.goto(`${base}/new`);
	const editor = page.getByRole('dialog', { name: 'Create Program' });
	await editor.getByRole('radiogroup', { name: 'Program type' }).getByText('External Media', { exact: true }).click();
	const name = editor.getByRole('textbox', { name: /^Name\b/u });
	const duration = editor.getByRole('spinbutton', { name: 'Duration (seconds)', exact: true });
	await name.fill('Retained video');
	await duration.fill('12.375');
	await editor.getByRole('button', { name: 'Close program editor', exact: true }).click();
	await expect(page).toHaveURL(base);
	await page.getByRole('link', { name: 'New Program', exact: true }).first().click();
	await expect(name).toHaveValue('Retained video');
	await expect(duration).toHaveValue('12.375');
	await reset(editor);
	await editor.getByRole('radiogroup', { name: 'Program type' }).getByText('External Media', { exact: true }).click();
	await expect(duration).toHaveValue('');
});

test('disables Program Reset while detecting the duration of a saved HTTP file', async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const created = await page.request.post('/api/v1/programs', { headers: { 'X-Moirai-CSRF': csrf }, data: {
		name: 'Saved test video', config: { type: 'external-media', sourceType: 'http-file', durationMs: 12_000 },
		sourceUrl: 'https://media.example/video.mp4',
	} });
	expect(created.ok(), await created.text()).toBe(true);
	const { id } = await created.json();
	const probeUrl = '**/api/v1/programs/external-media/duration';
	let finishProbe!: () => void;
	const response = new Promise<void>(resolve => {
		finishProbe = resolve;
	});
	await page.route(probeUrl, async route => {
		await response;
		await route.fulfill({ json: { durationMs: 25_000 } });
	});
	await page.goto(`/schedules/programs/${id}`);
	const editor = page.getByRole('dialog', { name: 'Edit Program' });
	const name = editor.getByRole('textbox', { name: /^Name\b/u });
	const duration = editor.getByRole('spinbutton', { name: 'Duration (seconds)', exact: true });
	try {
		await expect(duration).toHaveValue('12');
		await name.fill('Edited test video');
		await Promise.all([
			page.waitForRequest(probeUrl),
			editor.getByRole('button', { name: 'Detect duration', exact: true }).click(),
		]);
		await expect(editor.getByRole('button', { name: 'Reset', exact: true })).toBeDisabled();
	}
	finally {
		finishProbe();
	}
	await expect(duration).toHaveValue('25');
	await reset(editor);
	await expect(name).toHaveValue('Saved test video');
	await expect(duration).toHaveValue('12');
});

test('protects pending changes with a prompt only when browser storage fails', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/playback/credit-templates/new');
	const editor = page.getByRole('dialog').last();
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill('Recoverable');
	await page.evaluate(() => {
		Storage.prototype.setItem = () => {
			throw new Error('Storage unavailable'); 
		};
	});
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill('Keep this editor open');
	await expect(editor.getByRole('alert')).toContainText('could not be retained');
	await editor.locator('.resource-editor-close').click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(editor.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Keep this editor open');
	await editor.locator('.resource-editor-close').click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Discard', exact: true }).click();
	await expect(editor).toHaveCount(0);
});

test('finishes the requested history navigation after saving with failed browser retention', async ({ page, documentationServer }) => {
	test.setTimeout(150_000);
	const { mediaRoot } = await seedSchedule(page, documentationServer.directory);
	for (const [base, opener, role] of [
		['/schedules/programs', 'New Program', 'link'],
		['/schedules/templates', 'New Template', 'link'],
		['/playback/encoding-profiles', 'New Profile', 'button'],
		['/playback/credit-templates', 'New template', 'button'],
		['/playback/guide-templates', 'New template', 'button'],
		['/filler/pre-rolls', 'New Pre-Roll', 'button'],
		['/filler/mid-rolls', 'New Mid-Roll', 'button'],
		['/filler/post-rolls', 'New Post-Roll', 'button'],
		['/filler/tail-fillers', 'New Tail Filler', 'button'],
		['/libraries', 'Add Library', 'button'],
	] as const) {
		await page.goto(base);
		await page.getByRole(role, { name: opener, exact: true }).first().click();
		const editor = page.getByRole('dialog').last();
		await page.evaluate(() => {
			Storage.prototype.setItem = () => {
				throw new Error('Storage unavailable');
			};
		});
		const name = editor.getByRole('textbox', { name: /^(?:Name|Template name)(?:\s|$)/u });
		await name.fill(`Save before leaving ${base}`);
		if (base === '/libraries') {
			await editor.getByRole('textbox', { name: 'Path Moirai scans', exact: true }).fill(mediaRoot);
		}
		await expect(editor.getByRole('alert')).toContainText('could not be retained');
		const saved = page.waitForResponse(response => response.request().method() === 'POST'
			&& response.status() === 201 && !response.url().includes('preview'));
		const navigation = page.goBack();
		await page.getByRole('alertdialog').getByRole('button', { name: 'Save', exact: true }).click();
		await saved;
		await navigation;
		await expect(page).toHaveURL(base);
		await expect(page.getByRole('dialog')).toHaveCount(0);
	}
});

test('retains selected channel logo, crop, and fallback video in actual browser storage', async ({ page, documentationServer }) => {
	const { channel } = await seedSchedule(page, documentationServer.directory);
	await page.goto(`/channels/${channel.id}`);
	const editor = page.getByRole('dialog').last();
	const png = await sharp({ create: { width: 160, height: 90, channels: 3, background: '#37678c' } }).png().toBuffer();
	await editor.locator('.channel-logo-editor input[type=file]').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: png });
	await expect(editor.getByLabel('Channel logo crop preview')).toBeVisible();
	await editor.getByRole('button', { name: /Channel fallback override/ }).click();
	await editor.locator('.fallback-filler-editor input[type=file]').setInputFiles({ name: 'pending.mp4', mimeType: 'video/mp4', buffer: Buffer.from('video draft bytes') });
	await expect(editor.getByText('pending.mp4', { exact: true })).toBeVisible();
	await editor.getByRole('button', { name: 'Close channel editor', exact: true }).click();
	await expect(editor).toHaveCount(0);
	await page.goto(`/channels/${channel.id}`);
	await expect(editor.getByLabel('Channel logo crop preview')).toBeVisible();
	await expect(editor.getByText('pending.mp4', { exact: true })).toBeVisible();
	await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toBeVisible();
	await page.reload();
	await expect(editor.getByLabel('Channel logo crop preview')).toBeVisible();
	await expect(editor.getByText('pending.mp4', { exact: true })).toBeVisible();
	await reset(editor);
	await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await expect(editor.getByText('pending.mp4', { exact: true })).toHaveCount(0);
});

test('creates a Library and keeps its settings editor open after subsequent saves', async ({ page, documentationServer }) => {
	const { mediaRoot } = await seedSchedule(page, documentationServer.directory);
	await page.goto('/libraries/new');
	const editor = page.getByRole('dialog').last();
	const name = editor.getByRole('textbox', { name: 'Name', exact: true });
	await expect(editor.getByRole('button', { name: 'Add and Scan', exact: true })).toBeDisabled();
	await name.fill('New retained library');
	await editor.getByRole('textbox', { name: 'Path Moirai scans', exact: true }).fill(mediaRoot);
	await page.reload();
	await expect(name).toHaveValue('New retained library');
	await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toBeVisible();
	const dialogNode = await editor.elementHandle();
	const nameNode = await name.elementHandle();
	await editor.getByRole('button', { name: 'Add and Scan', exact: true }).click();
	await expect(page).toHaveURL(/\/libraries\/[^/]+\/settings$/);
	expect(await dialogNode!.evaluate(node => node.isConnected)).toBe(true);
	expect(await nameNode!.evaluate(node => node.isConnected)).toBe(true);
	await expect(editor.getByRole('button', { name: 'Delete Library', exact: true })).toBeEnabled();
	await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.includes(':library:')))).toEqual([]);
	await name.fill('Updated retained library');
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await expect(page).toHaveURL(/\/libraries\/[^/]+\/settings$/);
	await expect(page.locator('.transient-toast')).toHaveCount(1);
	await expect(editor.getByRole('status')).toContainText('Library saved.');
	await name.fill('Pending reset');
	await reset(editor);
	await expect(name).toHaveValue('Updated retained library');
	expect(await dialogNode!.evaluate(node => node.isConnected)).toBe(true);
	await editor.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(page).toHaveURL(/\/libraries\/[^/]+$/);
	await page.goBack();
	await expect(editor).toBeVisible();
	await expect(name).toHaveValue('Updated retained library');
	await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toHaveCount(0);
	await page.reload();
	await editor.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(page).toHaveURL(/\/libraries\/[^/]+$/);
	await page.getByRole('link', { name: 'Libraries', exact: true }).click();
	await page.getByRole('button', { name: 'Add Library', exact: true }).first().click();
	await expect(name).toHaveValue('');
	await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toHaveCount(0);
});

for (const outcome of ['committed', 'failed', 'changed'] as const) {
	test(`clears only recovered library drafts that match saved data (${outcome})`, async ({ page, documentationServer }) => {
		await authenticateAdministrator(page);
		const mediaRoot = path.join(documentationServer.directory, 'media');
		await mkdir(mediaRoot);
		await page.goto('/libraries/new');
		const editor = page.getByRole('dialog', { name: 'Add Library', exact: true });
		await editor.getByLabel('Name', { exact: true }).fill('Interrupted library creation');
		await editor.getByLabel('Path Moirai scans', { exact: true }).fill(mediaRoot);
		await page.route('**/api/v1/libraries', async route => {
			if (route.request().method() !== 'POST') {
				await route.continue();
				return;
			}
			if (outcome !== 'failed') {
				const response = await route.fetch();
				expect(response.status()).toBe(201);
			}
			await route.abort('failed');
		});
		await editor.getByRole('button', { name: 'Add and Scan', exact: true }).click();
		await expect(editor.getByRole('alert')).toBeVisible();
		if (outcome === 'changed') {
			await editor.getByRole('button', { name: 'Advanced', exact: true }).click();
			const interval = editor.getByLabel('Fallback scan, minutes', { exact: true });
			await interval.fill(String(Number(await interval.inputValue()) + 1));
		}
		await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.endsWith(':library:new')).length)).toBe(1);
		await page.reload();
		await expect(editor.getByLabel('Name', { exact: true })).toHaveValue(outcome === 'committed' ? '' : 'Interrupted library creation');
		if (outcome === 'committed') {
			await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.endsWith(':library:new')))).toEqual([]);
			await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toHaveCount(0);
		}
		else {
			await expect(editor.getByRole('status').filter({ hasText: 'Previous draft restored' })).toBeVisible();
		}
	});
}

test('keeps embedded Program and Template editors open after saving', async ({ page, documentationServer }) => {
	const { channel } = await seedSchedule(page, documentationServer.directory);
	await page.goto(`/schedules/channels/${channel.id}`);
	await page.getByRole('dialog').last().locator('.base-inspector').getByRole('button', { name: /^Edit /u }).click();
	const templateEditor = page.getByRole('dialog', { name: 'Template editor', exact: true });
	await templateEditor.getByRole('textbox', { name: 'Template name', exact: true }).fill('Embedded template');
	await templateEditor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(templateEditor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await expect(page).toHaveURL(`/schedules/channels/${channel.id}`);
	await templateEditor.locator('.template-edit-program-button:enabled').click();
	const programEditor = page.getByRole('dialog', { name: 'Edit Program', exact: true });
	await programEditor.getByRole('textbox', { name: /^Name/u }).fill('Embedded program');
	await programEditor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(programEditor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await programEditor.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(programEditor).toHaveCount(0);
	await expect(templateEditor).toBeVisible();
	await templateEditor.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(templateEditor).toHaveCount(0);
	await expect(page.getByRole('dialog')).toHaveCount(1);
});
