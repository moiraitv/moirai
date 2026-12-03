import { resourceEditor } from './resource-editor';
import './documentation/external-resolvers';
import './documentation/management-navigation';
import './documentation/settings-help';
import './documentation/backups';
import './documentation/playback-progress';
import './documentation/background-activity';
import './documentation/subtitle-preview';
import './documentation/subtitle-language';
import './documentation/mid-roll';
import './documentation/slot-roll';
import './documentation/filler-settings';
import './documentation/sequence-preview';
import './documentation/duration-filters';
import './documentation/actor-filters';
import './documentation/sequence-ordering';
import './documentation/example-schedules';
import './documentation/program-exclusions';
import './documentation/weekend-schedule';
import { randomUUID } from 'node:crypto';
import { rename, mkdir, writeFile, copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import { CAMERA_PASSTHROUGH_ENCODING_PROFILE, CHANNEL_STARTUP_SEGMENTS, SECONDS_PER_SCHEDULING_DAY, segmentFadePresetIds, type ScheduleTemplate, type TimelinePreview } from '@moirai/shared';
import { authenticateAdministrator, E2E_ADMIN_USERNAME, E2E_ADMIN_PASSWORD } from './authentication';
import { test } from './documentation/fixture';
import { serveReviewFixture } from './documentation/review-fixture';
import { captureThrough, capture, captureSection, assertProgramColors } from './documentation/capture';
import { seedLibrary, seedSchedule, normalizeFixtureLogs } from './documentation/seed';
import { seedSemanticCache } from './documentation/semantic';
import { createDatabase } from '../../apps/server/src/db/index';
import { IntroCreditMarkerRepository } from '../../apps/server/src/repository/intro-credit-markers';
import { helpReviewLabel, type HelpReviewReason } from '../../apps/web/src/help-review';
import MarkdownIt from 'markdown-it';
import { userDocsTermBadges } from '../../scripts/user-docs-term-badges';

/** Compare each indicator with the trigger's actual trailing inset at both editor widths. */
async function expectTrailingChevrons(page: Page, ...triggers: Locator[]): Promise<void> {
	const viewport = page.viewportSize()!;
	try {
		for (const width of [viewport.width, 390]) {
			await page.setViewportSize({ ...viewport, width });
			for (const trigger of triggers) {
				await expect(trigger).toBeVisible();
				await expect.poll(() => trigger.evaluate(button => {
					const indicator = button.querySelector('.form-disclosure-chevron')!;
					const padding = parseFloat(getComputedStyle(button).paddingRight);
					return Math.abs(button.getBoundingClientRect().right - indicator.getBoundingClientRect().right - padding);
				})).toBeLessThan(2);
			}
		}
	}
	finally {
		await page.setViewportSize(viewport);
	}
}

test('captures setup and authentication', { tag: '@docs-screenshot' }, async ({ page }) => {
	await page.goto('/setup');
	await expect(page.getByRole('heading', { name: 'Create user' })).toBeVisible();
	await capture(page, 'administrator-setup.png');

	await page.getByLabel('Username', { exact: true }).fill(E2E_ADMIN_USERNAME);
	await page.getByLabel('New password').fill(E2E_ADMIN_PASSWORD);
	await page.getByLabel('Confirm password', { exact: true }).fill(E2E_ADMIN_PASSWORD);
	await page.getByRole('button', { name: 'Create User', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Create user', exact: true })).toBeHidden();
	await page.goto('/');
	await expect(page.getByRole('heading', { name: 'Status' })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Active channels', exact: true })).toBeVisible();
	await expect(page.getByText('No background work in progress.')).toBeVisible();
	await capture(page, 'dashboard.png');

	await page.goto('/libraries');
	await expect(page.getByText('Build your first library')).toBeVisible();
	await capture(page, 'libraries.png');
	await page.getByRole('button', { name: 'Add Library', exact: true }).first().click();
	await capture(page, 'library-create.png');
	await page.getByRole('button', { name: 'Close library editor' }).click();

});
test('captures libraries and scanning', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	const { libraryId, mediaRoot } = await seedLibrary(page, documentationServer.directory, true);
	await capture(page, 'library-catalog.png');
	const historyTrigger = page.getByRole('button', { name: 'Last scan: open scan history' });
	await historyTrigger.click();
	const history = page.getByRole('dialog', { name: 'Scan history' });
	await expect(history.locator('article').first()).toBeVisible();
	await capture(page, 'library-scan-history.png');
	await page.keyboard.press('Escape');
	await expect(history).toBeHidden();
	await expect(historyTrigger).toBeFocused();
	await historyTrigger.press('Enter');
	await history.getByRole('button', { name: 'Close scan history' }).click();
	await expect(history).toBeHidden();

	// The footer stays at the viewport edge at either end of the catalog on desktop and mobile.
	for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
		await page.setViewportSize(viewport);
		for (const bottom of [false, true]) {
			await page.evaluate((atBottom) => window.scrollTo({ top: atBottom ? document.body.scrollHeight : 0, behavior: 'instant' }), bottom);
			await expect.poll(async () => {
				const bounds = await page.locator('.catalog-footer').boundingBox();
				return bounds ? Math.abs(bounds.y + bounds.height - viewport.height) : Infinity;
			}).toBeLessThan(2);
			await expect(page.getByRole('button', { name: 'Next page', exact: true })).toBeVisible();
		}
	}
	await page.setViewportSize({ width: 1440, height: 900 });

	await page.goto(`/libraries/${libraryId}?q=Drama`);
	await expect(page.locator('.media-card-match').first()).toContainText('Genre');
	await capture(page, 'library-search.png');
	await page.goto(`/libraries/${libraryId}`);
	await expect(page.getByRole('link', { name: /Afterlight Station/ }).first()).toBeVisible();
	await page.getByRole('button', { name: 'Select items', exact: true }).click();
	await page.getByRole('button', { name: 'Select Afterlight Station', exact: true }).click();
	await page.getByRole('button', { name: 'Select Checkout Please', exact: true }).click();
	await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Add Selected', exact: true })).toBeEnabled();
	await page.getByRole('heading', { name: 'Evening Cinema' }).hover();
	await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
	await capture(page, 'library-selection.png');
	await page.getByRole('button', { name: 'Cancel selection', exact: true }).click();

	await rename(mediaRoot, `${mediaRoot}-offline`);
	try {
		await page.goto(`/libraries/${libraryId}`);
		await expect(page.getByText('Media source may be offline', { exact: true })).toBeVisible();
		// Reveal the status surface above the catalog's restored scroll position.
		await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
		await expect(page.locator('.source-outage-banner')).toBeInViewport();
		await expect.poll(() => page.evaluate(() => {
			window.scrollTo({ top: 0, behavior: 'instant' });
			const header = document.querySelector('.library-page-header')!.getBoundingClientRect();
			const warning = document.querySelector('.source-outage-banner')!.getBoundingClientRect();
			return { belowHeader: warning.top >= header.bottom - 1, withinViewport: warning.bottom <= window.innerHeight + 1 };
		})).toEqual({ belowHeader: true, withinViewport: true });
		await capture(page, 'library-offline.png');
	}
	finally {
		await rename(`${mediaRoot}-offline`, mediaRoot);
	}
	await page.reload();
	await expect(page.getByRole('heading', { name: 'Evening Cinema' })).toBeVisible();
	await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));

	await page.getByRole('button', { name: 'Filter media', exact: true }).click();
	const filters = page.getByRole('dialog', { name: 'Filter media' });
	await expect(filters).toBeVisible();
	await expect(filters).toHaveCSS('opacity', '1');
	await expect.poll(async () => {
		const bounds = await filters.boundingBox();
		return Boolean(bounds && bounds.y >= 0 && bounds.y + bounds.height <= page.viewportSize()!.height);
	}).toBe(true);
	await filters.locator('.filter-modal-body').evaluate(element => element.scrollTo({ top: 0, behavior: 'instant' }));
	await expect(filters.locator('.genre-choice-name').first()).toBeVisible();
	await capture(page, 'library-filters.png');
	await filters.getByRole('textbox', { name: 'Actor', exact: true }).fill('Alex Morgan');
	await filters.getByRole('checkbox', { name: 'Top 10 only', exact: true }).check();
	await filters.locator('.filter-modal-body').evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }));
	await capture(page, 'library-actor-filter.png');
	await filters.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(filters).toBeHidden();

	await page.getByRole('link', { name: /Moonrise Theater/u }).first().click();
	await expect(page.getByRole('heading', { name: 'Moonrise Theater' })).toBeVisible();

	await page.goto('/quick');
	await page.getByRole('button', { name: /Movie Channel/u }).click();
	await page.getByRole('combobox', { name: 'Library', exact: true }).selectOption(libraryId);
	await page.locator('#quick-setup-actions').getByRole('button', { name: 'Continue', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Choose the programming' })).toBeVisible();
	await expect(page.locator('.quick-query-carousel-item').first()).toBeVisible();
	await expect(page.locator('.quick-step')).not.toHaveClass(/quick-step-enter/u);
	await expect(page.locator('.quick-step')).toHaveCSS('opacity', '1');
	await capture(page, 'quick-setup.png');
	await page.getByRole('button', { name: 'Close Quick Setup' }).click();
	const discardSetup = page.getByRole('alertdialog', { name: 'Leave Quick Setup?' });
	if (await discardSetup.isVisible()) {
		await discardSetup.getByRole('button', { name: /Discard/u }).click();
	}

});
test('captures Programs', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	const { libraryId, sequenceProgramIds, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	await page.goto('/schedules/programs');
	await expect(page.getByRole('heading', { name: 'Programs', exact: true })).toBeVisible();
	await page.locator(`[data-program-id="${sequenceProgramIds[1]}"]`).click();
	await expect(page.locator('.program-inspector')).toBeVisible();
	await capture(page, 'programs.png');
	await page.goto('/schedules/programs/new');
	await expect(resourceEditor(page, 'program')).toBeVisible();
	await resourceEditor(page, 'program').getByRole('textbox', { name: 'Name', exact: true }).fill('Evening Cinema Selection');
	await page.getByRole('combobox', { name: 'Library', exact: true }).selectOption(libraryId);
	await expect(page.locator('.quick-query-carousel-item').first()).toBeVisible();
	await capture(page, 'program-content-create.png');
	const guideGraphics = resourceEditor(page, 'program').locator('.program-guide-graphics');
	const guideGraphicsTrigger = guideGraphics.getByRole('button', { name: /Guide and Graphics — optional/iu });
	const programGraphics = guideGraphics.getByRole('region', { name: 'On-screen graphics', exact: true });
	const programSkipping = guideGraphics.getByRole('region', { name: 'Intro and credits', exact: true });
	await expect(programGraphics).toBeHidden();
	await expect(programSkipping).toBeHidden();
	await guideGraphicsTrigger.click();
	await expect(guideGraphics.getByRole('heading')).toHaveText(['On-screen graphics', 'Intro and credits', 'Metadata']);
	await expect(guideGraphics.getByRole('button', { name: /^(On-screen graphics|Intro and credits)$/u })).toHaveCount(0);
	await expect(programGraphics.getByRole('combobox', { name: 'Graphics assignment' })).toBeEnabled();
	await expect(programSkipping.getByRole('combobox', { name: 'Intro', exact: true })).toHaveValue('inherit');
	await expect(programSkipping.getByRole('combobox', { name: 'Segment Leave', exact: true })).toBeEnabled();
	await expectTrailingChevrons(page, guideGraphicsTrigger);
	await guideGraphicsTrigger.press('Space');
	await expect(programSkipping).toBeHidden();
	await expect(guideGraphicsTrigger).toBeFocused();
	const subtitles = page.locator('.program-subtitle-disclosure');
	await subtitles.getByRole('button', { name: /Audio and subtitles/ }).click();
	await expect(subtitles.getByLabel('Music video credits', { exact: true })).toBeEnabled();
	const subtitleViewport = page.viewportSize()!;
	await page.setViewportSize({ ...subtitleViewport, height: 1400 });
	await captureSection(page, subtitles, 'program-subtitles.png');
	await page.setViewportSize(subtitleViewport);
	await subtitles.getByRole('button', { name: /Audio and subtitles/ }).click();

	const programTypes = page.getByRole('radiogroup', { name: 'Program type' });
	await programTypes.getByText('External Media', { exact: true }).click();
	await page.getByRole('textbox', { name: /^Name\b/u }).fill('Harbor Camera');
	await page.getByRole('combobox', { name: 'Source type', exact: true }).selectOption('rtsp-live');
	await expect(page.getByLabel('Source URL', { exact: true })).toBeVisible();
	await expect(page.locator('.program-section-heading').filter({ hasText: 'External source' })).toHaveText(/^\s*1\s*External source/u);
	await expect(guideGraphicsTrigger).toHaveAccessibleName(/^2\s+Guide and Graphics — optional/iu);
	await capture(page, 'program-external-media-create.png');
	await guideGraphicsTrigger.click();
	await expect(programGraphics).toBeVisible();
	await expect(programSkipping).toHaveCount(0);
	await expect(guideGraphics.getByRole('region', { name: 'Metadata', exact: true })).toBeVisible();
	await guideGraphicsTrigger.click();
	await programTypes.getByText('Sequence', { exact: true }).click();
	await expect(resourceEditor(page, 'program')).toBeVisible();
	await resourceEditor(page, 'program').getByRole('textbox', { name: 'Name', exact: true }).fill('Evening Cinema Sequence');
	for (const [index, programId] of sequenceProgramIds.entries()) {
		await page.getByRole('button', { name: 'Add Step', exact: true }).click();
		await page.locator('.sequence-entry select').nth(index).selectOption(programId);
		await page.locator('.sequence-entry input').nth(index).fill(index === 0 ? '2' : '1');
	}
	await expect(page.locator('.sequence-entry')).toHaveCount(3);
	await page.locator('.sequence-entry input').last().blur();
	await page.mouse.move(0, 0);
	const sequenceEditor = resourceEditor(page, 'program');
	for (const name of ['Reset', 'Add']) {
		await expect(sequenceEditor.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
	}
	await page.setViewportSize({ width: 1440, height: 1600 });
	await expect(page.locator('.sequence-guide-segment').first()).toBeAttached();
	await expect(page.locator('.sequence-guide-preview').getByRole('status')).toHaveCount(0);
	await captureThrough(page, sequenceEditor.locator('.sequence-editor-section'), sequenceEditor.locator('.strategy-card-grid'), 'program-sequence-create.png');
	await expect(page.getByRole('button', { name: /^Ordered Play/ })).toHaveAttribute('aria-pressed', 'true');
	await page.getByRole('button', { name: /^Chance / }).click();
	await page.getByRole('spinbutton', { name: 'Step 2 chance (%)', exact: true }).fill('30');
	await page.getByRole('textbox', { name: 'Stable seed' }).fill('cartoon-demo');
	await captureSection(page, page.locator('.program-editor-section').filter({ has: page.getByRole('button', { name: /^Chance / }) }), 'program-sequence-ordering.png');
	await page.getByRole('button', { name: /^Balanced rotation/ }).click();
	await expect(page.getByRole('textbox', { name: 'Stable seed' })).toHaveCount(0);

	await page.setViewportSize({ width: 1440, height: 900 });
	seedSemanticCache(documentationServer.directory);
	await programTypes.getByText('Theme', { exact: true }).click();
	await resourceEditor(page, 'program').getByRole('textbox', { name: 'Name', exact: true }).fill('Space discovery');
	await page.getByLabel('Theme', { exact: true }).fill('Space exploration and first contact');
	await expect(page.getByRole('region', { name: 'Sample matches' }).getByRole('link').first()).toBeVisible();
	await capture(page, 'program-theme-create.png');
	await programTypes.getByText('Similar Items', { exact: true }).click();
	await page.getByLabel('Source Program', { exact: true }).selectOption(sequenceProgramIds[1]!);
	await resourceEditor(page, 'program').getByRole('textbox', { name: 'Name', exact: true }).fill('Related Cinema');
	await page.getByLabel('Exclusions', { exact: true }).fill('superhero movies');
	await page.getByLabel('Exclusions', { exact: true }).blur();
	await expect(page.getByLabel('Exclusion strictness', { exact: true })).toBeVisible();
	await expect(page.getByRole('region', { name: 'Sample matches' }).getByRole('link').first()).toBeVisible();
	await capture(page, 'program-similarity-create.png');
	await page.getByRole('button', { name: 'Review matches', exact: true }).click();
	const matchReview = page.getByRole('dialog', { name: 'Review matches', exact: true });
	await expect(matchReview.locator('.selected-item-preview').first()).toBeVisible();
	await capture(page, 'program-matches-review.png');
	await matchReview.getByRole('button', { name: 'Done', exact: true }).click();
	await expect(matchReview).toBeHidden();
	await page.getByRole('button', { name: /^(?:Add|Save)$/u, exact: true }).click();
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(page.getByRole('dialog')).toBeHidden();
	const similarRow = page.locator('.program-management-row').filter({ has: page.getByRole('button', { name: /^Related Cinema/ }) });
	await expect(similarRow.locator('.program-mini-preview')).toHaveCSS('display', 'flex');
	await similarRow.screenshot({ path: 'test-results/program-similarity-list.png' });
	await similarRow.getByRole('button', { name: /^Related Cinema/ }).click();
	await page.locator('.program-inspector').getByRole('link', { name: 'Edit Program', exact: true }).click();
	await expect(page.getByLabel('Source Program', { exact: true })).toHaveJSProperty('readOnly', true);
	const sample = page.getByRole('dialog').getByRole('region', { name: 'Sample matches' });
	await expect(sample.getByRole('link').first()).toBeVisible();
	await expect(sample.locator('.program-carousel')).toHaveCSS('display', 'flex');
	const quantity = await page.getByLabel('Quantity', { exact: true }).boundingBox();
	const carousel = await sample.locator('.program-carousel').boundingBox();
	expect(carousel!.x).toBe(quantity!.x);
	await page.screenshot({ path: 'test-results/program-similarity-edit.png' });
	const sequenceResponse = await page.request.post('/api/v1/programs', { headers: requestHeaders, data: {
		name: 'Evening Cinema Sequence', config: { type: 'sequence', repeat: true, entries: sequenceProgramIds.map((programId, index) => ({ id: randomUUID(), programId, count: index + 1 })) },
	} });
	expect(sequenceResponse.ok()).toBe(true);
	const sequence = await sequenceResponse.json() as { id: string };
	await page.setViewportSize({ width: 1440, height: 1600 });
	await page.goto(`/schedules/programs?selected=${sequence.id}`);
	const configuration = page.locator('.program-sequence-configuration');
	await expect(configuration.locator('.program-source-block')).toHaveCount(3);
	await expect(configuration.locator('.sequence-guide-segment').first()).toBeAttached();
	await expect(configuration.getByRole('status')).toHaveCount(0);
	await configuration.scrollIntoViewIfNeeded();
	await captureSection(page, configuration, 'program-sequence-inspector.png');


});
test('sorts Programs by name ignoring leading articles and punctuation', async ({ page, documentationServer }) => {
	const { libraryId, mediaIds, requestHeaders } = await seedLibrary(page, documentationServer.directory);
	for (const name of ['There Sort', 'A Quiet Sort', "The 'Burbs Sort", 'banana Sort', 'An Education Sort']) {
		const response = await page.request.post('/api/v1/programs', {
			headers: requestHeaders,
			data: {
				name,
				config: {
					type: 'content',
					source: { type: 'collection', libraryId, itemIds: mediaIds },
					strategy: { type: 'sequential' },
				},
			},
		});
		expect(response.ok(), await response.text()).toBe(true);
	}

	await page.goto('/schedules/programs');
	await expect(page.locator('.program-management-identity strong')).toHaveText([
		'banana Sort', "The 'Burbs Sort", 'An Education Sort', 'A Quiet Sort', 'There Sort',
	]);
	await page.getByRole('searchbox', { name: 'Search programs' }).fill('Sort');
	await expect(page.locator('.program-management-identity strong')).toHaveText([
		'banana Sort', "The 'Burbs Sort", 'An Education Sort', 'A Quiet Sort', 'There Sort',
	]);
});

test('sorts Templates by name ignoring leading articles and punctuation', async ({ page, documentationServer }) => {
	const { program, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	for (const name of ['There Sort', 'A Quiet Sort', "The 'Burbs Sort", 'banana Sort', 'An Education Sort']) {
		const slotId = randomUUID();
		const response = await page.request.post('/api/v1/schedule-templates', {
			headers: requestHeaders,
			data: {
				name,
				slots: [{ id: slotId, startSeconds: 0, programId: program.id }],
				boundaries: [{
					id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId,
					targetSeconds: SECONDS_PER_SCHEDULING_DAY, policy: 'hard',
				}],
			},
		});
		expect(response.ok(), await response.text()).toBe(true);
	}

	await page.goto('/schedules/templates');
	await expect(page.locator('.template-row-identity > a')).toHaveText([
		'banana Sort', "The 'Burbs Sort", 'An Education Sort', 'Evening Cinema Day', 'A Quiet Sort', 'There Sort',
	]);
	await page.getByRole('searchbox', { name: 'Search templates' }).fill('Sort');
	await expect(page.locator('.template-row-identity > a')).toHaveText([
		'banana Sort', "The 'Burbs Sort", 'An Education Sort', 'A Quiet Sort', 'There Sort',
	]);
});

test('saves new template defaults with unlimited finish-left boundaries', async ({ page, documentationServer }) => {
	await seedSchedule(page, documentationServer.directory);
	await page.goto('/schedules/templates?q=Evening');
	await page.getByRole('link', { name: 'New Template', exact: true }).click();
	const editor = resourceEditor(page, 'template');
	await editor.getByRole('textbox', { name: 'Template name' }).fill('Continuous default');
	await editor.getByRole('button', { name: 'Advanced scheduling behavior' }).click();
	await expect(editor.getByRole('combobox', { name: 'Item start rule', exact: true })).toHaveValue('allow-overrun');
	await expect(editor.getByRole('combobox', { name: 'Policy', exact: true })).toHaveValue('finish-left');
	await expect(editor.getByRole('button', { name: 'No Limit', exact: true })).toHaveAttribute('aria-pressed', 'true');
	await editor.getByRole('button', { name: 'Add Slot', exact: true }).click();
	await editor.locator('.template-timeline').press('Enter');

	const saved = page.waitForResponse(response => response.request().method() === 'POST'
		&& response.url().endsWith('/api/v1/schedule-templates'));
	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	const response = await saved;
	expect(response.ok()).toBe(true);
	const template = await response.json() as ScheduleTemplate;
	expect(template.slots).toHaveLength(2);
	expect(template.slots.every(slot => slot.startEligibility.type === 'allow-overrun')).toBe(true);
	expect(template.boundaries).toHaveLength(2);
	expect(template.boundaries.every(boundary => boundary.policy === 'finish-left' && boundary.maxDriftSeconds === null)).toBe(true);
	await expect(page).toHaveURL(new RegExp(`/schedules/templates/${template.id}\\?q=Evening$`, 'u'));
	await page.goto(`/schedules/templates/${template.id}`);
	await expect(editor.getByRole('combobox', { name: 'Item start rule', exact: true })).toHaveValue('allow-overrun');
	await expect(editor.getByRole('button', { name: 'No Limit', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('captures Program metadata and verifies save and reset', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	const { sequenceProgramIds, mediaIds } = await seedSchedule(page, documentationServer.directory);
	const programId = sequenceProgramIds[0]!;
	const database = createDatabase(path.join(documentationServer.directory, 'data/moirai.sqlite'), path.resolve('drizzle'));
	try {
		const markers = new IntroCreditMarkerRepository(database.db);
		for (const media of markers.media(mediaIds)) {
			markers.store(media, 'intro', 'introdb.app', [{ start: 0, end: 1 }]);
			markers.store(media, 'credits', 'introdb.app', [{ start: 2, end: 3 }]);
		}
	}
	finally {
		database.close();
	}
	// Keep marker progress deterministic without contacting the external marker providers.
	const markerUrl = `**/api/v1/programs/${programId}/intro-credit-markers`;
	const activityUrl = '**/api/v1/system/background-activity';
	let workingItems = 2;
	await page.route(markerUrl, route => workingItems && route.request().method() === 'GET'
		? route.fulfill({ json: { populatedItems: mediaIds.length - workingItems, missingItems: workingItems, workingItems } })
		: route.continue());
	await page.route(activityUrl, route => route.fulfill({
		json: { scans: [], schedules: [], markers: { queuedCount: workingItems || 3, active: null }, recent: [] },
	}));
	await page.goto(`/schedules/programs/${programId}`);
	const editor = resourceEditor(page, 'program');
	const guideGraphics = editor.locator('.program-guide-graphics');
	await guideGraphics.getByRole('button', { name: /Guide and Graphics — optional/iu }).click();
	const fields = guideGraphics.getByRole('region', { name: 'Metadata', exact: true });
	await fields.getByRole('button', { name: 'Add field' }).click();
	await fields.getByRole('textbox', { name: 'Key' }).fill('showcase_actor');
	await fields.getByRole('textbox', { name: 'Value' }).fill('Sigourney Weaver');
	await fields.getByRole('textbox', { name: 'Value' }).blur();
	const markers = guideGraphics.getByRole('region', { name: 'Intro and credits' });
	const populated = `${mediaIds.length.toLocaleString()} populated · 0 missing`;
	const spinner = markers.locator('.program-marker-counts .loading-spinner');
	await expect(markers.getByText(`${mediaIds.length - 2} populated · 2 missing`, { exact: true })).toBeVisible();
	await expect(spinner).toBeVisible();
	await expect(markers.getByText('2 items queued or running.', { exact: true })).toBeAttached();
	const viewport = page.viewportSize()!;
	await page.setViewportSize({ ...viewport, height: 1100 });
	await captureSection(page, guideGraphics, 'program-guide-metadata.png');
	await page.setViewportSize(viewport);

	workingItems = 1;
	await expect(markers.getByText(`${mediaIds.length - 1} populated · 1 missing`, { exact: true })).toBeVisible({ timeout: 15_000 });
	await expect(spinner).toBeVisible();
	workingItems = 0;
	await expect(markers.getByText(populated, { exact: true })).toBeVisible({ timeout: 15_000 });
	await expect(spinner).toBeHidden();
	await page.unroute(markerUrl);
	await page.unroute(activityUrl);

	await markers.getByRole('button', { name: 'Update Missing', exact: true }).click();
	await expect(page.getByRole('status').getByText('All eligible items have current marker results.')).toBeVisible();
	await markers.getByRole('button', { name: 'Clear Cache', exact: true }).click();
	const confirmation = page.getByRole('alertdialog', { name: 'Clear Marker Cache?' });
	await expect(confirmation).toContainText('shared with other Programs');
	const clearResponse = page.waitForResponse(response => response.request().method() === 'DELETE'
		&& response.url().endsWith(`/api/v1/programs/${programId}/intro-credit-markers`));
	await confirmation.getByRole('button', { name: 'Clear Cache', exact: true }).click();
	const cleared = await clearResponse;
	expect(cleared.ok(), await cleared.text()).toBe(true);
	expect(await cleared.json()).toEqual({ clearedItems: mediaIds.length, populatedItems: 0, missingItems: mediaIds.length });
	await expect(markers.getByText(`0 populated · ${mediaIds.length.toLocaleString()} missing`, { exact: true })).toBeVisible();
	await expect(page.getByRole('status').getByText(/^Cleared cached markers for /u)).toBeVisible();
	const markerResponse = await page.request.get(`/api/v1/media/${mediaIds[0]}/intro-credit-markers`);
	expect(await markerResponse.json()).toMatchObject({ intro: null, credits: null });

	const saved = page.waitForResponse(response => response.request().method() === 'PATCH'
		&& response.url().endsWith(`/api/v1/programs/${programId}`));
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	const response = await saved;
	expect(response.ok()).toBe(true);
	expect(response.request().postDataJSON()).toEqual({ metadata: { showcase_actor: 'Sigourney Weaver' } });
	await expect(editor.getByRole('button', { name: 'Reset', exact: true })).toBeDisabled();
	await fields.getByRole('textbox', { name: 'Value' }).fill('Different actor');
	await editor.getByRole('button', { name: 'Reset', exact: true }).click();
	await editor.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
	await expect(fields.getByRole('textbox', { name: 'Value' })).toHaveValue('Sigourney Weaver');

	await guideGraphics.getByRole('combobox', { name: 'Graphics assignment' }).selectOption('off');
	await guideGraphics.getByRole('combobox', { name: 'Intro', exact: true }).selectOption('skip');
	const settingsSaved = page.waitForResponse(result => result.request().method() === 'PATCH'
		&& result.url().endsWith(`/api/v1/programs/${programId}`));
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	const settings = await settingsSaved;
	expect(settings.ok()).toBe(true);
	expect((await settings.json()).config).toMatchObject({ graphicsAssignment: { mode: 'off' }, introCreditSkipping: { intro: 'skip' } });
});

test('recovers blank Sequence quantities and preserves newer independent Program edits', async ({ page, documentationServer }) => {
	const { sequenceProgramIds, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const created = await page.request.post('/api/v1/programs', { headers: requestHeaders, data: {
		name: 'Showcase rotation',
		metadata: { showcase_actor: 'Original actor' },
		config: { type: 'sequence', entries: [{ id: randomUUID(), programId: sequenceProgramIds[0], count: 2 }] },
	} });
	expect(created.ok()).toBe(true);
	const { id } = await created.json();
	const url = `/api/v1/programs/${id}`;
	await page.goto(`/schedules/programs/${id}`);
	const editor = resourceEditor(page, 'program');
	const name = editor.getByRole('textbox', { name: 'Name', exact: true });
	const count = editor.getByRole('spinbutton', { name: 'Step 1 count', exact: true });
	const save = editor.getByRole('button', { name: 'Save', exact: true });
	await name.fill('Recovered showcase rotation');
	await count.fill('');
	await expect(save).toBeDisabled();

	const changed = await page.request.patch(url, { headers: requestHeaders, data: { metadata: { showcase_actor: 'New actor' } } });
	expect(changed.ok()).toBe(true);
	await page.reload();
	await expect(name).toHaveValue('Recovered showcase rotation');
	await expect(count).toHaveValue('');
	await expect(save).toBeDisabled();
	await editor.getByRole('button', { name: /Guide and Graphics — optional/iu }).click();
	await expect(editor.getByRole('textbox', { name: 'Value' })).toHaveValue('New actor');

	const saved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith(url));
	await count.fill('3');
	await save.click();
	const response = await saved;
	expect(response.ok()).toBe(true);
	expect(response.request().postDataJSON()).not.toHaveProperty('metadata');
	expect((await response.json()).metadata).toEqual({ showcase_actor: 'New actor' });

	await expect(editor.getByRole('button', { name: 'Reset', exact: true })).toBeDisabled();
	await editor.getByRole('textbox', { name: 'Value' }).fill('Draft actor');
	const renamed = await page.request.patch(url, { headers: requestHeaders, data: { name: 'Newer rotation name' } });
	expect(renamed.ok()).toBe(true);
	await page.reload();
	await expect(name).toHaveValue('Newer rotation name');
	await editor.getByRole('button', { name: /Guide and Graphics — optional/iu }).click();
	await expect(editor.getByRole('textbox', { name: 'Value' })).toHaveValue('Draft actor');

	const metadataSaved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith(url));
	await save.click();
	const metadataResponse = await metadataSaved;
	expect(metadataResponse.ok()).toBe(true);
	expect(metadataResponse.request().postDataJSON()).toEqual({ metadata: { showcase_actor: 'Draft actor' } });
	expect((await metadataResponse.json()).name).toBe('Newer rotation name');
});

test('captures Templates', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	const { sequenceProgramIds, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const external = await page.request.post('/api/v1/programs', {
		headers: requestHeaders,
		data: { name: 'External slot source', sourceUrl: 'https://media.example.test/feature.mp4', config: { type: 'external-media', sourceType: 'http-file', durationMs: 60_000 } },
	});
	expect(external.ok(), await external.text()).toBe(true);
	const externalId = (await external.json()).id as string;
	await page.goto('/schedules/templates');
	await expect(page.getByRole('heading', { name: 'Templates', exact: true })).toBeVisible();
	await expect(page.getByRole('navigation', { name: 'Templates pagination' })).toBeVisible();
	await capture(page, 'templates.png');
	// Capture the creation editors with representative values, leaving their drafts unsaved.
	await page.goto('/schedules/templates/new');
	const templateEditor = resourceEditor(page, 'template');
	await templateEditor.locator('.resource-editor-header').getByRole('textbox', { name: 'Template name' }).fill('Evening Cinema Day');
	await expect(templateEditor).toHaveAccessibleName('Evening Cinema Day');
	await templateEditor.locator('.template-slot-fields').getByRole('combobox', { name: /^Program\b/u }).selectOption(sequenceProgramIds[0]!);
	for (const programId of sequenceProgramIds.slice(1)) {
		await templateEditor.getByRole('button', { name: 'Add Slot', exact: true }).click();
		await templateEditor.locator('.template-timeline').press('Enter');
		await templateEditor.locator('.template-slot-fields').getByRole('combobox', { name: /^Program\b/u }).selectOption(programId);
	}
	await expect(templateEditor.locator('.template-slot')).toHaveCount(3);
	await expect(templateEditor.locator('.resolved-segment').first()).toBeVisible({ timeout: 30_000 });
	await expect.poll(async () => templateEditor.evaluate((editor) => {
		const colors = (selector: string) => [...new Set(
			Array.from(editor.querySelectorAll(selector), (element) =>
				getComputedStyle(element).getPropertyValue('--program-color').trim()),
		)].sort();
		return JSON.stringify(colors('.template-slot')) === JSON.stringify(colors('.resolved-segment.role-primary'));
	})).toBe(true);
	await capture(page, 'template-editor.png');
	await templateEditor.getByRole('combobox', { name: 'Show in guide' }).selectOption('block');
	await templateEditor.getByRole('textbox', { name: 'Guide title', exact: true }).fill('Evening Cinema');
	await templateEditor.getByRole('textbox', { name: 'Guide description (optional)' }).fill('A selection of films for the evening.');
	await templateEditor.getByLabel('Guide artwork', { exact: true }).setInputFiles(path.resolve('tests/e2e/fixtures/user-documentation/moonrise-theater-poster.png'));
	await expect(templateEditor.getByAltText('Guide artwork preview')).toBeVisible();
	await captureSection(page, templateEditor.getByRole('group', { name: 'Guide output', exact: true }), 'template-slot-guide.png');
	await templateEditor.getByRole('combobox', { name: 'Show in guide' }).selectOption('items');
	await assertProgramColors(page, sequenceProgramIds);
	await captureSection(page, templateEditor.locator('.resolved-preview'), 'template-preview.png');

	await templateEditor.getByRole('button', { name: 'Advanced scheduling behavior' }).click();
	const selectedSlot = templateEditor.getByRole('region', { name: 'Selected slot' });
	const defaults = templateEditor.getByRole('region', { name: 'Template defaults' });
	const advanced = selectedSlot.locator('.slot-advanced');
	const playbackFields = advanced.getByTestId('slot-playback-fields');
	await expect(advanced.getByRole('combobox', { name: 'Playback progress', exact: true })).toBeVisible();
	await expectTrailingChevrons(
		page,
		advanced.getByRole('button', { name: 'On-screen graphics', exact: true }),
		defaults.getByRole('button', { name: 'On-screen graphics', exact: true }),
		defaults.getByRole('button', { name: 'Intro and credits', exact: true }),
	);
	await expect.poll(() => defaults.evaluate(section => {
		const previous = section.previousElementSibling!;
		const bounds = [...section.children].slice(1).map(child =>
			(child.querySelector(':scope > .form-disclosure-surface') ?? child).getBoundingClientRect());
		const styles = getComputedStyle(section);
		const majorGap = section.getBoundingClientRect().top - previous.getBoundingClientRect().bottom;
		const childGaps = bounds.slice(1).map((child, index) => child.top - bounds[index]!.bottom);
		return Math.abs(majorGap - parseFloat(styles.getPropertyValue('--space-6'))) < 1
			&& childGaps.every(gap => Math.abs(gap - parseFloat(styles.getPropertyValue('--space-4'))) < 1);
	})).toBe(true);
	await expect.poll(() => playbackFields.evaluate(section => {
		const graphics = section.querySelector('.graphics-assignment')!;
		const graphicsBounds = graphics.querySelector('.form-disclosure-surface')!.getBoundingClientRect();
		const creditsBounds = section.querySelector('.intro-credit-skipping > .form-disclosure-surface')!.getBoundingClientRect();
		const expectedGap = parseFloat(getComputedStyle(section).getPropertyValue('--space-4'));
		const gaps = [graphicsBounds.top - graphics.previousElementSibling!.getBoundingClientRect().bottom, creditsBounds.top - graphicsBounds.bottom];
		return gaps.every(gap => Math.abs(gap - expectedGap) < 1);
	})).toBe(true);
	const slotSkipping = advanced.locator('.intro-credit-skipping');
	await slotSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await expect(slotSkipping.getByRole('combobox', { name: 'Intro', exact: true })).toHaveValue('inherit');
	await expect(slotSkipping.getByRole('combobox', { name: 'Credits', exact: true })).toHaveValue('inherit');
	const skipLeave = slotSkipping.getByRole('combobox', { name: 'Segment Leave' });
	const skipEnter = slotSkipping.getByRole('combobox', { name: 'Segment Enter' });
	await expect(skipLeave.getByRole('option', { name: 'Fade out to black' })).toBeAttached();
	await expect(skipLeave).toHaveValue('inherit');
	await expect(skipEnter).toHaveValue('inherit');
	await captureSection(page, playbackFields, 'template-slot-playback.png');
	await skipLeave.selectOption(segmentFadePresetIds.leave);
	await skipEnter.selectOption('');
	await expect(skipLeave).toHaveValue(segmentFadePresetIds.leave);
	await expect(skipEnter).toHaveValue('');
	await slotSkipping.getByRole('combobox', { name: 'Intro', exact: true }).selectOption('play');
	await slotSkipping.getByRole('combobox', { name: 'Credits', exact: true }).selectOption('skip');
	await expect(slotSkipping.getByRole('combobox', { name: 'Intro', exact: true })).toHaveValue('play');
	await slotSkipping.getByRole('combobox', { name: 'Intro', exact: true }).selectOption('inherit');
	await slotSkipping.getByRole('combobox', { name: 'Credits', exact: true }).selectOption('inherit');
	await slotSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	const templateSkipping = defaults.locator('.intro-credit-skipping');
	await templateSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await expect(templateSkipping.getByRole('combobox', { name: 'Credits', exact: true })).toHaveValue('inherit');
	await templateSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await captureSection(page, advanced.getByRole('group', { name: /^Outgoing boundary/u }), 'template-slot-boundary.png');
	const slotFiller = advanced.getByRole('group', { name: 'Slot filler', exact: true });
	const preRollRadio = slotFiller.getByRole('radio', { name: /^Pre-Roll\b/u });
	await slotFiller.getByRole('button', { name: /^Pre-Roll ·/u }).click();
	await expect(preRollRadio).toBeChecked();
	await expect(slotFiller.getByRole('group', { name: 'Slot pre-roll', exact: true })).toBeVisible();
	await preRollRadio.press('ArrowRight');
	await expect(slotFiller.getByRole('radio', { name: /^Mid-Roll\b/u })).toBeChecked();
	await expect(slotFiller.getByRole('group', { name: 'Slot mid-roll', exact: true })).toBeVisible();
	const fillerTransitions = slotFiller.getByRole('group', { name: 'Filler transitions' });
	const fillerLeave = fillerTransitions.getByRole('combobox', { name: 'Segment Leave' });
	const fillerEnter = fillerTransitions.getByRole('combobox', { name: 'Segment Enter' });
	await expect(fillerEnter.getByRole('option', { name: 'Fade in from black' })).toBeAttached();
	await expect(fillerLeave).toHaveValue('inherit');
	await expect(fillerEnter).toHaveValue('inherit');
	await fillerLeave.selectOption(segmentFadePresetIds.leave);
	await fillerEnter.selectOption(segmentFadePresetIds.enter);
	await slotFiller.getByRole('radio', { name: /^Tail Filler / }).check();
	await expect(fillerLeave).toHaveValue(segmentFadePresetIds.leave);
	await expect(fillerEnter).toHaveValue(segmentFadePresetIds.enter);
	const filler = slotFiller.getByRole('group', { name: 'Tail filler', exact: true });
	await filler.getByRole('combobox', { name: 'Mode', exact: true }).selectOption('configured');
	const tailBounds = (await filler.boundingBox())!;
	expect((await fillerTransitions.boundingBox())!.y).toBeGreaterThan(tailBounds.y + tailBounds.height);
	// Keep the complete override above the sticky preview dock in this section capture.
	const viewport = page.viewportSize()!;
	await page.setViewportSize({ ...viewport, height: 1200 });
	await captureSection(page, slotFiller, 'template-slot-filler.png');
	const midRoll = defaults.getByRole('group', { name: 'Template default mid-roll', exact: true });
	await midRoll.getByRole('checkbox').check();
	await midRoll.getByRole('combobox', { name: 'Preset', exact: true }).selectOption({ label: 'Two-minute breaks' });
	await expect(midRoll.getByText(/matching timed breaks/u)).toBeVisible();
	const defaultTransitions = defaults.getByRole('group', { name: 'Filler transitions' });
	const defaultLeave = defaultTransitions.getByRole('combobox', { name: 'Segment Leave' });
	const defaultEnter = defaultTransitions.getByRole('combobox', { name: 'Segment Enter' });
	await expect(defaultLeave).toHaveValue('inherit');
	await expect(defaultEnter).toHaveValue('inherit');
	const midRollBounds = (await midRoll.boundingBox())!;
	expect((await defaultTransitions.boundingBox())!.y).toBeGreaterThan(midRollBounds.y + midRollBounds.height);
	await defaultLeave.selectOption(segmentFadePresetIds.leave);
	await defaultEnter.selectOption(segmentFadePresetIds.enter);
	await defaults.getByRole('radio', { name: /^Pre-Roll\b/u }).check();
	await expect(defaults.getByRole('group', { name: 'Template default pre-roll', exact: true })).toBeVisible();
	await expect(defaultLeave).toHaveValue(segmentFadePresetIds.leave);
	await expect(defaultEnter).toHaveValue(segmentFadePresetIds.enter);
	await defaults.getByRole('radio', { name: /^Mid-Roll\b/u }).check();
	await captureSection(page, defaults.getByRole('group', { name: 'Template default filler', exact: true }), 'template-mid-roll.png');

	await page.setViewportSize({ ...viewport, width: 390 });
	const defaultMidRollRadio = defaults.getByRole('radio', { name: /^Mid-Roll\b/u });
	await defaultMidRollRadio.press('ArrowRight');
	await expect(defaults.getByRole('group', { name: 'Template default post-roll', exact: true })).toBeVisible();
	await defaults.getByRole('radio', { name: /^Post-Roll\b/u }).press('ArrowLeft');
	await expect(midRoll).toBeVisible();
	await page.setViewportSize(viewport);

	await fillerEnter.selectOption('');
	await templateEditor.getByRole('textbox', { name: 'Template name', exact: true }).fill('Evening Cinema Transition Settings');
	const saveResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/schedule-templates'
		&& response.request().method() === 'POST');
	await templateEditor.getByRole('button', { name: 'Add', exact: true }).click();
	const savedResponse = await saveResponse;
	expect(savedResponse.ok(), await savedResponse.text()).toBe(true);
	const saved: ScheduleTemplate = await savedResponse.json();
	const programmedSlot = saved.slots.find(slot => slot.programId === sequenceProgramIds.at(-1));
	expect(saved.fillerTransitions).toEqual(segmentFadePresetIds);
	expect(programmedSlot?.fillerTransitions).toEqual({ leave: segmentFadePresetIds.leave, enter: null });
	expect(saved.slots.filter(slot => slot.fillerTransitions)).toHaveLength(1);
	await expect(page).toHaveURL(new RegExp(`/schedules/templates/${saved.id}$`, 'u'));
	await page.reload();
	await templateEditor.locator(`.template-slot[data-program-id="${programmedSlot!.programId}"]`).click();
	const advancedTrigger = selectedSlot.getByRole('button', { name: 'Advanced scheduling behavior' });
	if (await advancedTrigger.getAttribute('aria-expanded') === 'false') {
		await advancedTrigger.click();
	}
	await expect(fillerLeave).toHaveValue(segmentFadePresetIds.leave);
	await expect(fillerEnter).toHaveValue('');
	await expect(defaultLeave).toHaveValue(segmentFadePresetIds.leave);
	await expect(defaultEnter).toHaveValue(segmentFadePresetIds.enter);
	await templateEditor.locator(`.template-slot[data-program-id="${sequenceProgramIds[0]}"]`).click();
	await expect(fillerLeave).toHaveValue('inherit');
	await fillerLeave.selectOption(segmentFadePresetIds.leave);
	await fillerLeave.selectOption('inherit');
	await expect(templateEditor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await templateEditor.locator(`.template-slot[data-program-id="${programmedSlot!.programId}"]`).click();
	await selectedSlot.locator('.template-slot-fields').getByRole('combobox', { name: /^Program\b/u }).selectOption(externalId);
	await expect(filler).toBeVisible();
	await expect(slotFiller.getByRole('radiogroup', { name: 'Filler type' })).toHaveCount(0);
	await expect(slotFiller.getByText('Tail filler transitions', { exact: true })).toBeVisible();
	const externalTailBounds = (await filler.boundingBox())!;
	expect((await fillerTransitions.boundingBox())!.y).toBeGreaterThan(externalTailBounds.y + externalTailBounds.height);
	await expect(fillerLeave).toHaveValue(segmentFadePresetIds.leave);
	await expect(fillerEnter).toHaveValue('');

});

test('saves independent Channel Schedule defaults and fallback filler transitions', async ({ page, documentationServer }) => {
	const { channel, template, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const response = await page.request.put(`/api/v1/channels/${channel.id}/schedule`, { headers: requestHeaders, data: { defaultTemplateId: template.id } });
	expect(response.ok(), await response.text()).toBe(true);
	await page.goto(`/schedules/channels/${channel.id}`);
	const defaults = page.getByRole('group', { name: 'Channel default filler', exact: true });
	const transitions = defaults.getByRole('group', { name: 'Filler transitions', exact: true });
	const left = transitions.getByRole('combobox', { name: 'Segment Leave' });
	const fallback = page.getByRole('group', { name: 'Channel fallback filler', exact: true });
	const right = fallback.getByRole('combobox', { name: 'Segment Enter' });
	const midRoll = defaults.getByRole('group', { name: 'Channel default mid-roll', exact: true });
	await expect(midRoll).toBeVisible();
	await expect(transitions).toBeVisible();
	const settingsBounds = (await midRoll.boundingBox())!;
	const transitionBounds = (await transitions.boundingBox())!;
	expect(transitionBounds.y).toBeGreaterThan(settingsBounds.y + settingsBounds.height);
	await left.selectOption(segmentFadePresetIds.leave);
	await defaults.getByRole('radio', { name: /^Pre-Roll\b/u }).check();
	await expect(defaults.getByRole('group', { name: 'Channel default pre-roll', exact: true })).toBeVisible();
	await expect(left).toHaveValue(segmentFadePresetIds.leave);
	await fallback.getByRole('checkbox', { name: 'Configure channel filler' }).check();
	await right.selectOption(segmentFadePresetIds.enter);
	const saving = page.waitForResponse(result => new URL(result.url()).pathname === `/api/v1/channels/${channel.id}/schedule`
		&& result.request().method() === 'PUT');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const saved = await saving;
	expect(saved.ok(), await saved.text()).toBe(true);
	expect(await saved.json()).toMatchObject({ fillerTransitions: { leave: segmentFadePresetIds.leave },
		fallbackFillerTransitions: { enter: segmentFadePresetIds.enter } });
	await page.reload();
	await expect(left).toHaveValue(segmentFadePresetIds.leave);
	await expect(right).toHaveValue(segmentFadePresetIds.enter);
});

test('suggests a matching first channel template and preserves a saved override', async ({ page, documentationServer }) => {
	const { channel, program, template, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const slotId = randomUUID();
	const created = await page.request.post('/api/v1/schedule-templates', {
		headers: requestHeaders,
		data: {
			name: 'Moonrise Classics Daily',
			slots: [{ id: slotId, startSeconds: 0, programId: program.id }],
			boundaries: [{
				id: randomUUID(), leftSlotId: slotId, rightSlotId: slotId,
				targetSeconds: SECONDS_PER_SCHEDULING_DAY, policy: 'hard',
			}],
		},
	});
	expect(created.ok()).toBe(true);
	const matching = await created.json() as ScheduleTemplate;
	await page.goto('/schedules/channels');
	await page.getByRole('link', { name: 'Add Template', exact: true }).click();
	const base = page.getByRole('combobox', { name: 'Base template', exact: true });
	await expect(base).toHaveValue(matching.id);
	await base.selectOption(template.id);
	const saved = page.waitForResponse(response => response.request().method() === 'PUT'
		&& response.url().endsWith(`/api/v1/channels/${channel.id}/schedule`));
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	expect((await saved).ok()).toBe(true);
	await page.goto(`/schedules/channels/${channel.id}`);
	await expect(base).toHaveValue(template.id);
});

test('previews individual guide media on Guide and Channels while keeping click details', async ({ page, documentationServer }) => {
	const { channel, template, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const assigned = await page.request.put(`/api/v1/channels/${channel.id}/schedule`, {
		headers: requestHeaders, data: { defaultTemplateId: template.id },
	});
	expect(assigned.ok()).toBe(true);
	const previewRequests: string[] = [];
	page.on('request', request => {
		if (request.url().endsWith('/card-preview')) {
			previewRequests.push(request.url());
		}
	});
	for (const route of ['/guide', '/channels']) {
		await page.goto(route);
		const item = page.locator('button.guide-programme.role-primary').first();
		await expect(item).toBeVisible({ timeout: 30_000 });
		await page.locator('.guide-scroll').evaluate(element => {
			element.scrollLeft = 0;
		});
		const tooltip = page.getByRole('tooltip');
		await expect(tooltip).toHaveCount(0);
		await item.hover();
		await expect(tooltip.getByRole('heading')).toBeVisible();
		await expect(tooltip.locator('.media-card-preview-plot')).toBeVisible();
		await expect(tooltip.locator('img')).toBeVisible();
		await expect(page.getByRole('dialog', { name: 'Actual guide items' })).toHaveCount(0);
		await page.screenshot({ path: `test-results/guide-item-preview-${route.slice(1)}.png` });
		await page.mouse.move(0, 0);
		await expect(tooltip).toHaveCount(0);
		await item.focus();
		await expect(tooltip).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(tooltip).toHaveCount(0);
		await item.click();
		const detail = page.locator('.guide-preview-modal');
		await expect(detail).toBeVisible();
		await expect(detail.locator('#guide-preview-title')).not.toHaveText('Programme details');
		await expect(tooltip).toHaveCount(0);
		await detail.getByRole('button', { name: 'Close', exact: true }).click();
	}
	expect(previewRequests.length).toBeGreaterThanOrEqual(2);
});

test('captures Channel Schedules and Guide', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	const { template, channel, sequenceProgramIds, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const scheduleResponse = await page.request.put(`/api/v1/channels/${channel.id}/schedule`, {
		headers: requestHeaders,
		data: { defaultTemplateId: template.id },
	});
	expect(scheduleResponse.ok(), await scheduleResponse.text()).toBe(true);
	await page.goto(`/schedules/channels/${channel.id}`);
	await expect(page.getByRole('dialog', { name: 'Channel schedule editor' })).toBeVisible({
		timeout: 30_000,
	});
	await expect(page.getByRole('heading', { name: 'Preview layered schedule' })).toBeVisible();
	await expect(page.locator('.scheduling-preview-dock .resolved-segment').first()).toBeVisible({
		timeout: 30_000,
	});
	await page.locator('.scheduling-workspace-scroll').evaluate((element) => {
		element.scrollTop = 0;
	});
	await capture(page, 'channel-schedules.png');
	const scheduleSkipping = page.locator('.intro-credit-skipping');
	await expectTrailingChevrons(
		page,
		page.getByRole('button', { name: 'On-screen graphics', exact: true }),
		scheduleSkipping.getByRole('button', { name: 'Intro and credits', exact: true }),
		page.getByRole('button', { name: 'Advanced scheduling', exact: true }),
	);
	await scheduleSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await scheduleSkipping.getByRole('combobox', { name: 'Credits', exact: true }).selectOption('play');
	await scheduleSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await page.getByRole('button', { name: 'Advanced scheduling', exact: true }).click();
	const duplicates = page.getByRole('checkbox', { name: 'Avoid simultaneous duplicates on other channels' });
	await expect(duplicates).toBeChecked();
	await captureSection(page, page.locator('.channel-scheduling-settings'), 'channel-schedule-advanced.png');
	await duplicates.uncheck();
	await page.getByRole('button', { name: /^(?:Add|Save)$/u, exact: true }).click();
	await expect.poll(async () => (await (await page.request.get(`/api/v1/channels/${channel.id}/schedule`)).json()).avoidCrossChannelDuplicates).toBe(false);
	await page.goto(`/schedules/channels/${channel.id}`);
	await scheduleSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await expect(scheduleSkipping.getByRole('combobox', { name: 'Credits', exact: true })).toHaveValue('play');
	await scheduleSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await page.getByRole('button', { name: 'Advanced scheduling', exact: true }).click();
	await expect(duplicates).not.toBeChecked();
	await duplicates.check();
	await page.getByRole('button', { name: 'Reset', exact: true }).click();
	await page.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
	await expect(duplicates).not.toBeChecked();
	await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();

	// Capture the committed Guide only after the channel has real scheduled media.
	await page.goto('/guide');
	await expect(page.getByRole('heading', { name: 'Guide', exact: true })).toBeVisible();
	await expect(page.locator('.guide-programme.role-primary').first()).toBeVisible({ timeout: 30_000 });
	await expect(page.locator('.guide-programme-timespan').first()).toBeVisible();
	await expect(page.locator('.guide-programme-thumb').first()).toBeVisible();
	await capture(page, 'guide.png');
	// Show a grouped listing with real committed media and the matching hover-range markers.
	const originalTemplate = await (await page.request.get(`/api/v1/schedule-templates/${template.id}`)).json() as ScheduleTemplate;
	const artworkUpload = await page.request.post('/api/v1/guide-artwork', {
		headers: { ...requestHeaders, 'content-type': 'image/png' },
		data: await readFile(path.resolve('tests/e2e/fixtures/user-documentation/moonrise-theater-poster.png')),
	});
	expect(artworkUpload.ok(), await artworkUpload.text()).toBe(true);
	const { artworkId } = await artworkUpload.json();
	const grouped = await page.request.patch(`/api/v1/schedule-templates/${template.id}`, {
		headers: requestHeaders,
		data: { ...originalTemplate, slots: originalTemplate.slots.map(slot => ({
			...slot, guide: { mode: 'block', title: 'Evening Cinema', description: 'Classic films and new discoveries, all day.', boundary: 'scheduled', artworkId },
		})) },
	});
	expect(grouped.ok(), await grouped.text()).toBe(true);
	const guideBlock = page.locator('.guide-block').first();
	await expect(guideBlock).toBeVisible({ timeout: 30_000 });
	await expect(guideBlock.locator('.guide-programme-thumb')).toBeVisible();
	await expect.poll(() => guideBlock.locator('.guide-programme-thumb').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
	await guideBlock.locator('.guide-block-copy').scrollIntoViewIfNeeded();
	const trackBounds = (await page.locator('.guide-scroll').boundingBox())!;
	const blockBounds = (await guideBlock.boundingBox())!;
	const channelBounds = (await page.locator('.guide-channel-cell').first().boundingBox())!;
	const visibleLeft = Math.max(blockBounds.x, channelBounds.x + channelBounds.width);
	const visibleRight = Math.min(blockBounds.x + blockBounds.width, trackBounds.x + trackBounds.width);
	await guideBlock.hover({ position: {
		x: (visibleLeft + visibleRight) / 2 - blockBounds.x,
		y: blockBounds.height / 2,
	} });
	const guideHover = page.getByRole('dialog', { name: 'Actual guide items' });
	await expect(guideHover).toBeVisible();
	await expect(page.getByRole('tooltip')).toHaveCount(0);
	await expect(guideHover.locator('.guide-programme').first()).toBeVisible();
	await expect(page.locator('.guide-range-marker')).toHaveCount(2);
	await expect(guideBlock.locator('.guide-programme-thumb')).toBeInViewport();
	await capture(page, 'guide-single-block.png');
	await page.keyboard.press('Escape');
	await page.setViewportSize({ width: 390, height: 844 });
	await guideBlock.locator('.guide-block-copy').scrollIntoViewIfNeeded();
	await expect(guideBlock.locator('.guide-programme-fanart')).toBeInViewport();
	await expect(guideBlock.locator('.guide-block-copy')).toBeInViewport();
	await page.screenshot({ path: 'test-results/guide-block-artwork-narrow.png' });
	await page.setViewportSize({ width: 1440, height: 900 });
	const restored = await page.request.patch(`/api/v1/schedule-templates/${template.id}`, { headers: requestHeaders, data: originalTemplate });
	expect(restored.ok(), await restored.text()).toBe(true);

	// Illustrate a weekend evening override and the controls governing its handoffs.
	const conditionalSlotId = randomUUID();
	const conditionalTemplateResponse = await page.request.post('/api/v1/schedule-templates', {
		headers: requestHeaders,
		data: {
			name: 'Weekend Cinema',
			slots: [{ id: conditionalSlotId, startSeconds: 0, programId: sequenceProgramIds[1] }],
			boundaries: [{ id: randomUUID(), leftSlotId: conditionalSlotId, rightSlotId: conditionalSlotId, targetSeconds: SECONDS_PER_SCHEDULING_DAY, policy: 'hard' }],
		},
	});
	expect(conditionalTemplateResponse.ok(), await conditionalTemplateResponse.text()).toBe(true);
	const conditionalTemplate = await conditionalTemplateResponse.json() as { id: string };
	await page.setViewportSize({ width: 1440, height: 1200 });
	await page.goto(`/schedules/channels/${channel.id}`);
	const channelEditor = page.getByRole('dialog', { name: 'Channel schedule editor' });
	await channelEditor.getByRole('button', { name: 'Add Conditional Template' }).click();
	await channelEditor.getByRole('combobox', { name: 'Conditional layer template' }).selectOption(conditionalTemplate.id);
	const predicates = channelEditor.locator('.schedule-layer-inspector > .predicate-node');
	for (const weekday of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) {
		await predicates.getByRole('checkbox', { name: weekday, exact: true }).uncheck();
	}
	await predicates.getByRole('button', { name: 'Condition', exact: true }).click();
	const newWeekday = predicates.locator('.predicate-weekdays').filter({
		has: page.getByRole('checkbox', { name: 'Mon', exact: true }).and(page.locator(':checked')),
	});
	await newWeekday.getByRole('combobox', { name: 'Predicate type' }).selectOption('time-range');
	await predicates.getByLabel('Starts', { exact: true }).fill('18:00');
	const weekdayPreviewResponse = page.waitForResponse(response => {
		if (!response.url().endsWith('/api/v1/channel-schedule-preview')) {
			return false;
		}

		const input = response.request().postDataJSON();
		return input.startDate === '2026-01-15'
			&& input.schedule.layers[0]?.predicate.children.some((child: { type: string; endSeconds?: number }) =>
				child.type === 'time-range' && child.endSeconds === 23 * 3600);
	});
	await predicates.getByLabel('Ends', { exact: true }).fill('23:00');
	await predicates.getByLabel('Ends', { exact: true }).blur();
	// Thursday must resolve to the base, even while the weekend layer is selected.
	const weekdayResponse = await weekdayPreviewResponse;
	expect(weekdayResponse.ok(), await weekdayResponse.text()).toBe(true);
	const weekdayPreview = await weekdayResponse.json() as TimelinePreview;
	expect(weekdayPreview.segments.length).toBeGreaterThan(0);
	expect(weekdayPreview.segments.every(segment => segment.templateId === template.id)).toBe(true);
	await expect(channelEditor.locator(`.resolved-segment.role-primary[data-program-id="${sequenceProgramIds[0]}"]`).first()).toBeVisible();
	await expect(channelEditor.locator(`.resolved-segment[data-program-id="${sequenceProgramIds[1]}"]`)).toHaveCount(0);

	// Capture Saturday only after the real preview contains the evening override.
	const weekendPreviewResponse = page.waitForResponse(response =>
		response.url().endsWith('/api/v1/channel-schedule-preview')
		&& response.request().postDataJSON().startDate === '2026-01-17');
	await channelEditor.getByLabel('Preview date', { exact: true }).fill('2026-01-17');
	await channelEditor.getByLabel('Preview date', { exact: true }).blur();
	const weekendResponse = await weekendPreviewResponse;
	expect(weekendResponse.ok(), await weekendResponse.text()).toBe(true);
	const weekendPreview = await weekendResponse.json() as TimelinePreview;
	const overrideSegments = weekendPreview.segments.filter(segment => segment.templateId === conditionalTemplate.id);
	expect(overrideSegments.length).toBeGreaterThan(0);
	expect(overrideSegments.every(segment => Date.parse(segment.start) >= Date.parse('2026-01-17T18:00:00Z')
		&& Date.parse(segment.finish) <= Date.parse('2026-01-17T23:00:00Z'))).toBe(true);
	expect(weekendPreview.segments.some(segment => segment.templateId === template.id)).toBe(true);
	for (const programId of sequenceProgramIds.slice(0, 2)) {
		await expect(channelEditor.locator(`.resolved-segment.role-primary[data-program-id="${programId}"]`).first()).toBeVisible();
	}
	await expect(channelEditor.getByRole('button', { name: 'Refresh Now', exact: true })).toBeEnabled();
	await channelEditor.locator('.scheduling-workspace-scroll').evaluate((element) => {
		element.scrollTop = 0;
	});
	await capture(page, 'channel-schedule-conditional.png');
	await captureSection(page, predicates, 'channel-schedule-predicates.png');
	const entry = channelEditor.getByRole('group', { name: 'Entry boundary', exact: true });
	await entry.getByRole('combobox', { name: 'Boundary behavior' }).selectOption('finish-left');
	await entry.getByLabel(/^Maximum drift past boundary/u).fill('15');
	await entry.getByLabel(/^Maximum drift past boundary/u).blur();
	await page.setViewportSize({ width: 1440, height: 1200 });
	await captureSection(page, channelEditor.locator('.layer-boundary-grid'), 'channel-schedule-boundaries.png');

});
test('starts each new channel with encoding and presentation collapsed', async ({ page }) => {
	await page.addInitScript(() => {
		localStorage.setItem('moirai.ui.disclosure.channel-encoding.v1', 'true');
		localStorage.setItem('moirai.ui.disclosure.channel-subtitles.v1', 'true');
	});
	await authenticateAdministrator(page);
	await page.goto('/channels');
	for (let attempt = 0; attempt < 2; attempt += 1) {
		await page.getByRole('button', { name: 'New Channel', exact: true }).click();
		const editor = resourceEditor(page, 'channel');
		await expect(editor.getByRole('combobox', { name: 'Audio and video settings', exact: true })).toBeEnabled();
		const encoding = editor.getByRole('button', { name: /Video & audio settings/u });
		const subtitles = editor.getByRole('button', { name: /Presentation/u });
		await expect(encoding).toHaveAttribute('aria-expanded', 'false');
		await expect(subtitles).toHaveAttribute('aria-expanded', 'false');
		await encoding.click();
		await subtitles.click();
		await expect(encoding).toHaveAttribute('aria-expanded', 'true');
		await expect(subtitles).toHaveAttribute('aria-expanded', 'true');
		await editor.getByRole('button', { name: 'Close channel editor', exact: true }).click();
		await expect(editor).toBeHidden();
	}
});

test('captures channel settings and operations', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	const { channel, template, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	await page.goto('/channels');
	await expect(page.getByRole('heading', { name: 'Channels', exact: true })).toBeVisible();
	const regenerate = page.getByRole('button', { name: 'Regenerate schedule for Moonrise Classics', exact: true });
	await expect(regenerate).toBeDisabled();
	const assigned = await page.request.put(`/api/v1/channels/${channel.id}/schedule`, {
		headers: requestHeaders, data: { defaultTemplateId: template.id },
	});
	expect(assigned.ok()).toBe(true);
	await expect(regenerate).toBeEnabled();
	// Wait for the channel row and its committed programming, not just the page heading.
	const channelRow = page.locator('.guide-row').filter({
		has: page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }),
	});
	await expect(channelRow.locator('.guide-channel-copy')).toContainText('Moonrise Classics');
	await expect(channelRow.locator('.guide-programme.role-primary').first()).toBeVisible({ timeout: 30_000 });
	await capture(page, 'channels.png');
	const regenerationPath = `/api/v1/channels/${channel.id}/materialization/regenerate`;
	let regenerationRequests = 0;
	page.on('request', request => {
		if (new URL(request.url()).pathname === regenerationPath && request.method() === 'POST') {
			regenerationRequests += 1;
		}
	});
	await regenerate.click();
	const confirmation = page.getByRole('alertdialog', { name: 'Regenerate Schedule?' });
	await expect(confirmation).toBeVisible();
	await expect(resourceEditor(page, 'channel')).toBeHidden();
	await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
	expect(regenerationRequests).toBe(0);
	await regenerate.click();
	const regenerated = page.waitForResponse(response => new URL(response.url()).pathname === regenerationPath);
	await confirmation.getByRole('button', { name: 'Regenerate Schedule', exact: true }).click();
	expect((await regenerated).status()).toBe(202);
	expect(regenerationRequests).toBe(1);
	const resetSchedule = await page.request.get(`/api/v1/channels/${channel.id}/schedule`);
	expect((await resetSchedule.json()).generationSeed).toBeTruthy();
	await expect(page.getByRole('status').filter({ hasText: /Schedule regeneration queued|Schedule regenerated/ })).toBeVisible();

	await page.goto('/settings');
	await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
	await expect(page.getByRole('slider', { name: 'Channel idle timeout' })).toBeVisible();
	await expect(page.locator('.fallback-filler-loading')).toBeHidden();
	await capture(page, 'settings.png');
	await normalizeFixtureLogs(documentationServer.directory);
	await page.goto('/logs');
	await expect(page.getByRole('heading', { name: 'Logs', exact: true })).toBeVisible();
	await capture(page, 'logs.png');
	await page.goto('/account');
	await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
	await capture(page, 'account.png');
	await page.setViewportSize({ width: 1440, height: 1200 });
	await page.goto('/channels');
	await page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }).click();
	const broadcastEditor = resourceEditor(page, 'channel');
	await expect(broadcastEditor.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Moonrise Classics');
	await expect(broadcastEditor.locator('.fallback-filler-loading')).toBeHidden();
	await expect(broadcastEditor.locator('.acceleration-prediction')).not.toHaveText('Checking…', { timeout: 45_000 });
	const enabledSwitch = broadcastEditor.getByRole('switch', { name: 'Channel enabled' });
	await expect(enabledSwitch).toBeChecked();
	await enabledSwitch.click();
	await expect(enabledSwitch).not.toBeChecked();
	await expect(broadcastEditor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
	await enabledSwitch.press('Space');
	await expect(enabledSwitch).toBeChecked();
	await expect(broadcastEditor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	// Capture the resting editor after checking keyboard interaction.
	await enabledSwitch.blur();
	await page.mouse.move(0, 0);
	await expect(enabledSwitch).not.toBeFocused();
	await capture(page, 'channel-editor.png');
	const channelSkipping = broadcastEditor.locator('.intro-credit-skipping');
	const graphics = broadcastEditor.locator('.channel-graphics-disclosure');
	const advanced = broadcastEditor.locator('.channel-advanced-disclosure');
	await expect(broadcastEditor.locator(':is(.channel-graphics-disclosure, .intro-credit-skipping, .channel-advanced-disclosure) > .form-disclosure-trigger'))
		.toHaveText([/On-screen graphics/, 'Intro and credits', 'Advanced']);
	await expect(channelSkipping.locator('.form-disclosure-icon')).toBeVisible();
	await channelSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await expect(channelSkipping.getByRole('combobox', { name: 'Intro', exact: true })).toHaveValue('inherit');
	await channelSkipping.getByRole('button', { name: 'Intro and credits', exact: true }).click();
	await captureSection(page, broadcastEditor.locator('.channel-logo-editor'), 'channel-editor-logo.png');
	await broadcastEditor.getByRole('button', { name: /On-screen graphics Show watermarks/ }).click();
	await expect(broadcastEditor.getByRole('combobox', { name: 'Graphics preset' })).toBeEnabled();
	await advanced.scrollIntoViewIfNeeded();
	await captureThrough(page, graphics, advanced, 'channel-editor-graphics.png');
	await broadcastEditor.getByRole('button', { name: /On-screen graphics Show watermarks/ }).click();
	await broadcastEditor.getByRole('button', { name: /Channel fallback override/ }).click();
	await captureSection(page, broadcastEditor.locator('.channel-fallback-disclosure'), 'channel-editor-fallback.png');
	await broadcastEditor.getByRole('button', { name: /Guide template override/ }).click();
	await captureSection(page, broadcastEditor.locator('.channel-guide-template-disclosure'), 'channel-editor-guide-template.png');
	await broadcastEditor.getByRole('combobox', { name: 'Audio and video settings', exact: true }).selectOption({ label: 'Custom' });
	await expect(broadcastEditor.getByLabel('Width', { exact: true })).toBeEnabled();
	await page.setViewportSize({ width: 1440, height: 1700 });
	await captureSection(page, broadcastEditor.locator('.channel-encoding-disclosure'), 'channel-editor-encoding.png');
	await page.setViewportSize({ width: 1440, height: 1200 });
	await captureSection(page, broadcastEditor.getByRole('group', { name: 'Video', exact: true }), 'channel-editor-video.png');
	await captureSection(page, broadcastEditor.getByRole('group', { name: 'Audio', exact: true }), 'channel-editor-audio.png');
	await captureSection(page, broadcastEditor.getByRole('group', { name: 'Audio selection', exact: true }), 'channel-editor-audio-selection.png');
	await captureSection(page, broadcastEditor.getByRole('group', { name: 'Subtitles', exact: true }), 'channel-editor-subtitles.png');
	await page.setViewportSize({ width: 390, height: 844 });
	await broadcastEditor.locator('.channel-encoding-disclosure .form-disclosure-trigger').scrollIntoViewIfNeeded();
	expect(await broadcastEditor.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});
test('presents accessible contextual help with draft and failure states', async ({ page }) => {
	let reviewStatus = 'needs-review';
	await page.route('/help/contextual-help.json', (route) => route.fulfill({
		json: {
			version: 1,
			guideVersion: 'test',
			topics: {
				'scheduling.programs': {
					id: 'scheduling.programs',
					title: 'Programs',
					description: 'Choose media and playback order.',
					html: '<h2>Content Programs</h2><p>Select media.</p><h2>Sequence Programs</h2>',
					fullPath: '/help/scheduling/programs.html',
					reviewStatus,
				},
			},
		},
	}));
	await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
	await page.goto('/setup');
	await authenticateAdministrator(page);
	await page.goto('/schedules/programs');

	const helpButton = page.getByRole('button', { name: 'Help with Programs', exact: true });
	await expect(page.locator('.page-header').getByRole('button', { name: 'Help with Programs' })).toBeVisible();
	await expect(page.locator('.sidebar-footer').getByRole('link', { name: 'User Guide', exact: true })).toHaveAttribute('href', '/help/');
	await expect(page.locator('.sidebar-footer').getByRole('link', { name: 'User Guide', exact: true })).toHaveAttribute('target', '_blank');
	const guidePopup = page.waitForEvent('popup');
	await page.locator('.sidebar-footer').getByRole('link', { name: 'User Guide', exact: true }).click();
	const fullGuidePage = await guidePopup;
	await expect(fullGuidePage.getByRole('heading', { level: 1, name: /^Welcome to Moirai/u })).toBeVisible();
	await fullGuidePage.close();
	await helpButton.click();
	const drawer = page.getByRole('dialog');
	await expect(drawer).toBeFocused();
	await expect(drawer.getByRole('heading', { name: 'Programs', exact: true })).toBeVisible();
	await expect(drawer.getByText('Needs review', { exact: true })).toBeVisible();
	const close = drawer.getByRole('button', { name: 'Close help' });
	const fullGuide = drawer.getByRole('link', { name: 'Open full guide' });
	await close.focus();
	await page.keyboard.press('Shift+Tab');
	await expect(fullGuide).toBeFocused();
	await page.keyboard.press('Tab');
	await expect(close).toBeFocused();
	await expect(drawer.getByRole('link', { name: 'Open full guide' })).toHaveAttribute(
		'href',
		'/help/scheduling/programs.html',
	);
	const animationSeconds = await drawer.evaluate((element) =>
		Number.parseFloat(getComputedStyle(element).animationDuration));
	expect(animationSeconds).toBeLessThanOrEqual(0.001);

	await page.keyboard.press('Escape');
	await expect(drawer).toBeHidden();
	await expect(helpButton).toBeFocused();

	reviewStatus = 'reviewed';
	await helpButton.click();
	await expect(drawer.getByRole('heading', { name: 'Programs', exact: true })).toBeVisible();
	await expect(drawer.getByText('Needs review', { exact: true })).toHaveCount(0);
	await page.locator('.help-drawer-backdrop').click({ position: { x: 2, y: 2 } });
	await expect(drawer).toBeHidden();

	await page.route('/help/contextual-help.json', (route) => route.fulfill({ status: 503 }));
	await helpButton.click();
	await expect(drawer.getByRole('alert')).toContainText('Help returned 503');
	await drawer.getByRole('button', { name: 'Close help' }).click();
	await expect(drawer).toBeHidden();
});

test('shows matching review scope in the guide and drawer', async ({ page }) => {
	let reasons: HelpReviewReason[] = ['initial'];
	await page.route('/help/contextual-help.json', (route) => route.fulfill({ json: {
		version: 1, guideVersion: 'test',
		pages: [{ id: 'scheduling.programs', path: '/help/scheduling/programs.html', reviewStatus: 'needs-review', reviewReasons: reasons }],
		topics: { 'scheduling.programs': {
			id: 'scheduling.programs', title: 'Programs', description: 'Fixture instructions', html: '<p>Fixture instructions</p>',
			fullPath: '/help/scheduling/programs.html', reviewStatus: 'needs-review', reviewReasons: reasons,
		} },
	} }));
	await page.goto('/setup');
	await authenticateAdministrator(page);
	for (const changed of [
		['initial'], ['text'], ['screenshots'], ['icons'], ['text', 'screenshots'], ['screenshots', 'icons'], ['text', 'screenshots', 'icons'], ['unknown'],
	] as HelpReviewReason[][]) {
		reasons = changed;
		await page.goto('/help/scheduling/programs.html');
		await expect(page.locator('.review-banner > strong')).toHaveText(helpReviewLabel(reasons));
		await page.goto('/schedules/programs');
		await page.getByRole('button', { name: 'Help with Programs', exact: true }).click();
		await expect(page.getByRole('dialog').getByRole('status')).toContainText(helpReviewLabel(reasons));
		await page.keyboard.press('Escape');
	}
});

test('renders term badge structure without depending on HTML serialization', async ({ page }) => {
	const markdown = new MarkdownIt({ html: false }).use(userDocsTermBadges);
	await page.setContent(markdown.render('A **![](/icons/library.svg) Library** holds media. ![](/icons/library.svg) [Libraries and scanning](/libraries/managing-libraries)'));
	const boldBadge = page.locator('strong .docs-term-badge');
	await expect(boldBadge).toHaveText('Library');
	await expect(boldBadge.locator('img')).toHaveAttribute('src', '/icons/library.svg');
	await expect(page.getByRole('link')).toHaveAttribute('href', '/libraries/managing-libraries');
	await expect(page.getByRole('link').locator('.docs-term-badge')).toHaveText('Libraries');
	await expect(page.locator('p')).toHaveText('A Library holds media. Libraries and scanning');
});

test('marks pending guide menu items using the generated review state', async ({ page }) => {
	const response = await page.request.get('/help/contextual-help.json');
	expect(response.ok()).toBe(true);
	const manifest = await response.json() as { pages: Array<{ path: string; reviewStatus: string }> };
	await page.goto('/help/glossary.html');
	await expect(page.locator('.VPSidebar')).toBeVisible();
	for (const entry of manifest.pages) {
		const link = page.locator(`.VPSidebar a[href="${entry.path}"]`);
		if (await link.count()) {
			await expect(link.locator('.docs-menu-review-badge')).toHaveCount(entry.reviewStatus === 'needs-review' ? 1 : 0);
		}
	}
});

test('keeps guide title icons inline after production asset processing', async ({ page }) => {
	await page.goto('/help/scheduling/programs.html');
	const heading = page.locator('.vp-doc h1');
	await expect(heading.locator('img')).toBeVisible();
	const iconScale = await heading.evaluate((element) => element.querySelector('img')!.getBoundingClientRect().width / parseFloat(getComputedStyle(element).fontSize));
	expect(iconScale).toBeCloseTo(1.2, 1);
	const positions = await heading.evaluate((element) => {
		const icon = element.querySelector('img')!.getBoundingClientRect();
		const text = [...element.childNodes].find((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())!;
		const range = document.createRange();
		range.selectNodeContents(text);
		const label = range.getBoundingClientRect();
		return { iconRight: icon.right, iconTop: icon.top, iconBottom: icon.bottom, textLeft: label.left, textTop: label.top, textBottom: label.bottom };
	});
	expect(positions.iconRight).toBeLessThanOrEqual(positions.textLeft);
	expect(positions.iconTop).toBeLessThan(positions.textBottom);
	expect(positions.iconBottom).toBeGreaterThan(positions.textTop);
});

test('keeps guide badge icons compact after production asset processing', async ({ page }) => {
	await page.goto('/help/glossary.html');
	const badges = page.locator('.vp-doc .docs-term-badge');
	await expect(badges.first()).toBeVisible();
	const dimensions = await badges.evaluateAll((elements) => elements.map((badge) => {
		const icon = badge.querySelector('img')!;
		const fontSize = parseFloat(getComputedStyle(badge).fontSize);
		return {
			iconWidth: icon.getBoundingClientRect().width / fontSize,
			iconHeight: icon.getBoundingClientRect().height / fontSize,
			badgeHeight: badge.getBoundingClientRect().height / fontSize,
		};
	}));
	for (const dimensionsForBadge of dimensions) {
		expect(dimensionsForBadge.iconWidth).toBeCloseTo(1.4, 1);
		expect(dimensionsForBadge.iconHeight).toBeCloseTo(1.4, 1);
		expect(dimensionsForBadge.badgeHeight).toBeLessThan(2);
	}
});

test('captures music-video credit templates and verifies draft actions', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	const csrf = await authenticateAdministrator(page);
	const root = path.join(documentationServer.directory, 'music');
	await mkdir(root);
	for (const [title, artist, poster] of [
		['Night Drive', 'The Satellites', 'glass-midnight-poster.png'],
		['Harbor Lights', 'Echo Garden', 'echo-garden-poster.png'],
		['Afterlight', 'The Satellites', 'afterlight-station-poster.png'],
	]) {
		await writeFile(path.join(root, `${title}.mp4`), 'documentation fixture');
		await writeFile(path.join(root, `${title}.nfo`), `<musicvideo><title>${title}</title><artist>${artist}</artist><album>Night Signals</album></musicvideo>`);
		await copyFile(path.resolve('tests/e2e/fixtures/user-documentation', poster!), path.join(root, `${title}-poster.png`));
	}
	const created = await page.request.post('/api/v1/libraries', { headers: { 'x-moirai-csrf': csrf }, data: {
		name: 'Music videos', typeKey: 'music-videos', sourceType: 'on-disk', sourceConfig: { scanRoot: root },
	} });
	expect(created.ok()).toBe(true);
	await expect.poll(async () => (await page.request.get('/api/v1/credit-templates/preview-videos')).json().then(rows => rows.length), { timeout: 30000 }).toBe(3);
	await page.goto('/playback/credit-templates');
	await capture(page, 'credit-templates.png');
	await page.getByRole('button', { name: 'View', exact: true }).click();
	const view = resourceEditor(page, 'credit template');
	await expect(view.getByLabel('Name', { exact: true })).toHaveCount(0);
	await expect(view.getByLabel('Credit template (Liquid)')).toHaveAttribute('readonly', '');
	await expect(view.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
	await expect(view.getByRole('button', { name: 'Delete Credit Template' })).toHaveCount(0);
	await capture(page, 'credit-template-view.png');
	await view.getByRole('button', { name: 'Duplicate', exact: true }).click();
	const editor = resourceEditor(page, 'credit template');
	await expect(editor.getByLabel('Credit template (Liquid)')).toHaveValue(/\[Script Info\]/);
	await capture(page, 'credit-template-editor.png');
	await captureSection(page, editor.locator('.credit-preview'), 'credit-template-preview.png');
	await editor.getByRole('button', { name: /^(?:Add|Save)$/u, exact: true }).click();
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(editor).toBeHidden();
	await page.getByRole('button', { name: 'Edit', exact: true }).click();
	const existing = resourceEditor(page, 'credit template');
	await expect(existing.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	await existing.getByLabel('Name', { exact: true }).fill('Changed credits');
	await existing.getByRole('button', { name: 'Reset', exact: true }).click();
	await existing.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
	await expect(existing.getByLabel('Name', { exact: true })).toHaveValue('Music video credits copy');
	await existing.getByRole('button', { name: 'Close credit template' }).click();
});

test('captures guide templates', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	await seedSchedule(page, documentationServer.directory);
	await page.goto('/playback/guide-templates');
	await expect(page.getByRole('navigation', { name: 'Playback sections' }).getByRole('link', { name: 'Guide Templates', exact: true })).toBeVisible();
	await capture(page, 'guide-templates.png');
	await page.getByRole('button', { name: 'View', exact: true }).click();
	const view = resourceEditor(page, 'guide template');
	await expect(view.getByLabel('Name', { exact: true })).toHaveCount(0);
	await expect(view.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
	await expect(view.getByRole('tab', { name: 'Channel', exact: true })).toBeVisible();
	await capture(page, 'guide-template-view.png');
	await view.getByRole('button', { name: 'Duplicate', exact: true }).click();
	const editor = resourceEditor(page, 'guide template');
	await expect(editor.getByLabel('Name', { exact: true })).toBeEnabled();
	await expect(editor.locator('.guide-template-preview-frame')).toBeVisible();
	await expect(editor.locator('.guide-template-preview-overlay')).toHaveCount(0, { timeout: 30_000 });
	await capture(page, 'guide-template-editor.png');
	await editor.getByRole('button', { name: 'Close guide template' }).click();
});

test('captures encoding profiles and assigns or detaches channel settings', { tag: '@docs-screenshot' }, async ({ page }) => {
	const predictionRequests: Array<{ width: number; height: number; ffmpegPath: string | null }> = [];
	await page.route('**/api/v1/playback/hardware-acceleration/predict', async (route) => {
		predictionRequests.push(route.request().postDataJSON());
		await route.fulfill({ json: { outcome: 'none', accel: null, detail: 'Software processing on this server.' } });
	});
	const csrf = await authenticateAdministrator(page);
	await page.goto('/playback/encoding-profiles');
	await page.getByRole('button', { name: 'New Profile', exact: true }).click();
	const editor = resourceEditor(page, 'encoding profile');
	await editor.getByLabel('Name', { exact: true }).fill('HD broadcast');
	await editor.getByLabel('Width', { exact: true }).fill('1280');
	await editor.getByLabel('Height', { exact: true }).fill('720');
	await expect(editor.locator('.acceleration-prediction')).toHaveText('None');
	expect(predictionRequests.at(-1)).toMatchObject({ width: 1280, height: 720, ffmpegPath: null });
	await capture(page, 'encoding-profile-editor.png');
	const frameRate = editor.getByRole('textbox', { name: 'Output frame rate', exact: true });
	const commit = editor.getByRole('button', { name: 'Add', exact: true });
	await expect(frameRate).toHaveAttribute('placeholder', 'Auto');
	await expect(frameRate).toHaveValue('');
	await frameRate.fill('29.97');
	await frameRate.blur();
	await expect(frameRate).toHaveAttribute('aria-invalid', 'true');
	await expect(frameRate).toHaveAccessibleDescription(/whole number or a fraction/u);
	await expect(commit).toBeDisabled();
	await frameRate.fill('30000/1001');
	await expect(frameRate).not.toHaveAttribute('aria-invalid');
	await expect(commit).toBeEnabled();
	await frameRate.clear();
	await expect(frameRate).toHaveValue('');
	await frameRate.fill('8');
	await commit.click();
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(editor).toBeHidden();
	const profile = (await (await page.request.get('/api/v1/encoding-profiles')).json()).find((entry: { name: string }) => entry.name === 'HD broadcast');
	await page.goto('/channels');
	await page.getByRole('button', { name: 'New Channel', exact: true }).click();
	const channel = resourceEditor(page, 'channel');
	await channel.getByLabel('Number', { exact: true }).fill('1');
	await channel.getByLabel('Name', { exact: true }).fill('Music');
	await channel.getByRole('combobox', { name: 'Audio and video settings', exact: true }).selectOption(profile.id);
	await expect(channel.locator('.encoding-disclosure-badges')).toContainText('1280 × 720');
	const encodingToggle = channel.getByRole('button', { name: /Video & audio settings/ });
	if (await encodingToggle.getAttribute('aria-expanded') === 'false') {
		await encodingToggle.click();
	}
	await expect(channel.getByLabel('Width', { exact: true })).toBeVisible();
	await expect(channel.getByLabel('Width', { exact: true })).toHaveValue('1280');
	await expect(channel.getByLabel('Width', { exact: true })).toBeDisabled();
	const inheritedRate = channel.getByRole('textbox', { name: 'Output frame rate', exact: true });
	await expect(inheritedRate).toHaveValue('8');
	await expect(inheritedRate).toBeDisabled();
	await channel.getByRole('button', { name: /^(?:Add|Save)$/u, exact: true }).click();
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(channel).toBeHidden();
	let saved = (await (await page.request.get('/api/v1/channels')).json())[0];
	expect(saved.encodingProfileId).toBe(profile.id);
	expect(saved.video.frameRate).toBe('8');
	await page.goto('/playback/encoding-profiles');
	await page.getByRole('button', { name: 'Edit', exact: true }).click();
	const existing = resourceEditor(page, 'encoding profile');
	await existing.getByLabel('Width', { exact: true }).fill('1920');
	await existing.getByRole('button', { name: /^(?:Add|Save)$/u, exact: true }).click();
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(existing).toBeHidden();
	await page.route('https://example.test/channel-logo.svg', (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="blue"/></svg>' }));
	const independent = await page.request.post('/api/v1/channels', { headers: { 'x-moirai-csrf': csrf }, data: { number: '2', name: 'Independent', logo: 'https://example.test/channel-logo.svg', video: { width: 800 } } });
	expect(independent.status()).toBe(201);
	await page.goto('/channels');
	await page.getByRole('button', { name: 'Edit Music' }).click();
	await expect(channel.getByLabel('Width', { exact: true })).toHaveValue('1920');
	await channel.getByRole('button', { name: 'Close channel editor' }).click();
	await page.getByRole('button', { name: 'Edit Independent' }).click();
	await expect(channel.getByRole('combobox', { name: 'Audio and video settings', exact: true })).toHaveValue('');
	await expect(channel.getByLabel('Width', { exact: true })).toBeVisible();
	await expect(channel.getByLabel('Width', { exact: true })).toHaveValue('800');
	await expect(channel.getByLabel('Width', { exact: true })).toBeEnabled();
	await expect(inheritedRate).toBeEnabled();
	await expect(inheritedRate).toHaveValue('');
	await expect(channel.getByLabel('Or use an external logo URL')).toHaveCount(0);
	await channel.getByRole('button', { name: 'Remove logo', exact: true }).click();
	await channel.getByRole('button', { name: 'Confirm remove logo', exact: true }).click();
	await channel.getByRole('button', { name: /^(?:Add|Save)$/u, exact: true }).click();
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(channel).toBeHidden();
	expect((await (await page.request.get('/api/v1/channels')).json()).find((entry: { name: string }) => entry.name === 'Independent').logo).toBeNull();
	await page.getByRole('button', { name: 'Edit Music' }).click();
	await channel.getByRole('combobox', { name: 'Audio and video settings', exact: true }).selectOption({ label: 'Custom' });
	await expect(channel.getByLabel('Width', { exact: true })).toHaveValue('1920');
	await expect(channel.getByLabel('Width', { exact: true })).toBeEnabled();
	await channel.getByLabel('Width', { exact: true }).fill('640');
	await inheritedRate.clear();
	await channel.getByRole('button', { name: /^(?:Add|Save)$/u, exact: true }).click();
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(channel).toBeHidden();
	saved = (await (await page.request.get('/api/v1/channels')).json()).find((entry: { name: string }) => entry.name === 'Music');
	const { frameRate: savedProfileRate, ...profileVideo } = profile.video;
	expect(savedProfileRate).toBe('8');
	expect(saved).toMatchObject({ encodingProfileId: null, video: { ...profileVideo, width: 640 }, audio: profile.audio });
	expect(saved.video).not.toHaveProperty('frameRate');
	await page.getByRole('button', { name: 'Edit Independent' }).click();
	await channel.getByLabel('Group', { exact: true }).fill('Unsaved group');
	await channel.getByRole('link', { name: 'Manage Encoding Profiles' }).click();

	await expect(page).toHaveURL(/\/playback\/encoding-profiles$/);
	const independentSaved = (await (await page.request.get('/api/v1/channels')).json()).find((entry: { name: string }) => entry.name === 'Independent');
	expect(independentSaved.group).toBeNull();
});

test('chooses built-in defaults and protects presets while allowing custom copies', { tag: '@docs-screenshot' }, async ({ page }) => {
	const predictionRequests: Array<{ width: number; height: number; ffmpegPath: string | null }> = [];
	await page.route('**/api/v1/playback/hardware-acceleration/predict', async (route) => {
		predictionRequests.push(route.request().postDataJSON());
		await route.fulfill({ json: { outcome: 'none', accel: null, detail: 'Software processing on this server.' } });
	});
	await authenticateAdministrator(page);
	await page.goto('/playback/encoding-profiles');
	const selector = page.getByRole('combobox', { name: 'Default for new channels', exact: true });
	await expect(selector.locator('option:checked')).toHaveText('1080p');
	await capture(page, 'encoding-presets.png');
	await page.setViewportSize({ width: 390, height: 844 });
	await page.reload();
	await expect(selector).toBeVisible();
	await expect(page.getByRole('button', { name: 'New Profile', exact: true })).toBeInViewport();
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	await page.setViewportSize({ width: 1440, height: 900 });
	const preset = page.locator('article').filter({ has: page.getByRole('heading', { name: '720p', exact: true }) });
	await preset.getByRole('button', { name: 'View', exact: true }).click();
	const view = resourceEditor(page, 'encoding profile');
	await expect(view.getByLabel('Width', { exact: true })).toBeDisabled();
	await expect(view.getByLabel('Description', { exact: true })).toBeDisabled();
	await expect(view.getByRole('button', { name: 'Delete Encoding Profile' })).toHaveCount(0);
	await expect(view.locator('.builtin-badge')).toBeVisible();
	await expect(view.locator('.acceleration-prediction')).toHaveText('None');
	expect(predictionRequests.at(-1)).toMatchObject({ width: 1280, height: 720, ffmpegPath: null });
	await capture(page, 'encoding-profile-view.png');
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await view.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
	await expect(view.getByRole('button', { name: 'Duplicate', exact: true })).toBeInViewport();
	await page.setViewportSize({ width: 1440, height: 900 });
	await view.getByRole('button', { name: 'Close', exact: true }).click();
	await selector.selectOption({ label: '720p' });
	await expect(preset).toContainText('Default');
	await preset.getByRole('button', { name: 'View', exact: true }).click();
	await view.getByRole('button', { name: 'Duplicate', exact: true }).click();
	const copy = resourceEditor(page, 'encoding profile');
	await expect(copy.getByLabel('Width', { exact: true })).toBeEnabled();
	await expect(copy.getByLabel('Description', { exact: true })).not.toHaveValue('');
	await copy.getByLabel('Name', { exact: true }).fill('My preset');
	await copy.getByLabel('Description', { exact: true }).fill('Music videos for the living room.');
	await copy.getByRole('button', { name: /^(?:Add|Save)$/u, exact: true }).click();
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(copy).toBeHidden();
	await page.reload();
	await expect(page.locator('article').filter({ has: page.getByRole('heading', { name: 'My preset', exact: true }) })).toContainText('Music videos for the living room.');
	await selector.selectOption({ label: 'My preset' });
	await expect(page.locator('article').filter({ has: page.getByRole('heading', { name: 'My preset', exact: true }) })).toContainText('Default');
	await page.goto('/channels');
	await page.getByRole('button', { name: 'New Channel', exact: true }).click();
	const channel = resourceEditor(page, 'channel');
	await expect(channel.getByRole('combobox', { name: 'Audio and video settings', exact: true }).locator('option:checked')).toHaveText('My preset (default)');
	await expect(channel.getByLabel('Height', { exact: true })).toHaveValue('720');
	await expect(channel.getByRole('button', { name: 'Reset', exact: true })).toBeDisabled();
	await channel.getByRole('combobox', { name: 'Audio and video settings', exact: true }).selectOption({ label: 'Custom' });
	await expect(channel.getByLabel('Height', { exact: true })).toBeEnabled();
	await expect(channel.getByLabel('Height', { exact: true })).toHaveValue('720');
	await channel.getByRole('button', { name: 'Reset', exact: true }).click();
	await channel.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
	await expect(channel.getByRole('combobox', { name: 'Audio and video settings', exact: true }).locator('option:checked')).toHaveText('My preset (default)');
});

test('offers Camera Passthrough on channels and saves independent Copy choices', { tag: '@docs-screenshot' }, async ({ page }) => {
	await page.route('**/api/v1/playback/hardware-acceleration/predict', route =>
		route.fulfill({ json: { outcome: 'hardware', accel: 'videotoolbox', detail: 'H.264 encoding is available through VideoToolbox.' } }));
	await authenticateAdministrator(page);
	await page.goto('/playback/encoding-profiles');
	const name = CAMERA_PASSTHROUGH_ENCODING_PROFILE.name;
	const preset = page.locator('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
	await expect(preset).toContainText('Video copy');
	await preset.getByRole('button', { name: 'View', exact: true }).click();
	const view = resourceEditor(page, 'encoding profile');
	const videoFormat = (editor: typeof view) => editor.getByRole('group', { name: 'Video', exact: true }).getByRole('combobox', { name: 'Format', exact: true });
	const audioFormat = (editor: typeof view) => editor.getByRole('group', { name: 'Audio', exact: true }).getByRole('combobox', { name: 'Format', exact: true });
	await expect(videoFormat(view)).toBeVisible();
	await expect(videoFormat(view).locator('option:checked')).toHaveText('Copy when compatible');
	await expect(audioFormat(view).locator('option:checked')).toHaveText('AAC');
	await expect(view.getByRole('checkbox', { name: /Normalize loudness/u })).not.toBeChecked();
	await expect(view.locator('.acceleration-prediction')).toHaveText('VideoToolbox');
	await page.setViewportSize({ width: 1440, height: 1150 });
	await captureSection(page, view.locator('.encoding-settings-sections'), 'encoding-profile-camera.png');

	await view.getByRole('button', { name: 'Duplicate', exact: true }).click();
	const copy = resourceEditor(page, 'encoding profile');
	await videoFormat(copy).selectOption({ label: 'H.264' });
	await videoFormat(copy).selectOption({ label: 'Copy when compatible' });
	await audioFormat(copy).selectOption({ label: 'Copy when compatible' });
	await expect(copy.getByRole('checkbox', { name: /Normalize loudness/u })).toBeDisabled();
	const savedCopy = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/v1/encoding-profiles'));
	await copy.getByRole('button', { name: 'Add', exact: true }).click();
	expect(await (await savedCopy).json()).toMatchObject({ video: { format: null }, audio: { format: null } });
	await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click();

	await page.goto('/channels/new');
	const channel = resourceEditor(page, 'channel');
	await channel.getByLabel('Number', { exact: true }).fill('42');
	await channel.getByLabel('Name', { exact: true }).fill('Harbor Camera');
	await channel.getByRole('combobox', { name: 'Audio and video settings', exact: true }).selectOption({ label: name });
	await expect(channel.locator('.encoding-disclosure-badges')).toContainText('Video copy');
	const savedChannel = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/v1/channels'));
	await channel.getByRole('button', { name: 'Add', exact: true }).click();
	expect(await (await savedChannel).json()).toMatchObject({
		encodingProfileId: CAMERA_PASSTHROUGH_ENCODING_PROFILE.id,
		video: { format: null },
		audio: { format: 'aac', normalizeLoudness: false },
	});
});

test('protects program drafts when closing the editor if browser storage is unavailable', async ({ page, documentationServer }) => {
	const { program } = await seedSchedule(page, documentationServer.directory);
	const disableDraftStorage = () => page.evaluate(() => {
		Storage.prototype.setItem = () => {
			throw new Error('Storage unavailable');
		};
	});
	await page.goto(`/schedules/programs/${program.id}`);
	const editor = resourceEditor(page, 'program');
	const name = editor.getByRole('textbox', { name: /^Name/u });
	await editor.getByRole('button', { name: /Audio and subtitles.*optional/ }).click();
	await disableDraftStorage();
	await name.fill('Pending program name');
	await editor.getByRole('button', { name: 'Close program editor', exact: true }).click();
	const confirmation = page.getByRole('alertdialog', { name: 'Save Changes?' });
	await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(name).toHaveValue('Pending program name');
	await expect(page).toHaveURL(new RegExp(`/schedules/programs/${program.id}$`));

	await page.route(`**/api/v1/programs/${program.id}`, async (route) => {
		if (route.request().method() === 'PATCH') {
			await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Save temporarily unavailable' }) });
		}
		else {
			await route.continue();
		}
	});
	await editor.getByRole('button', { name: 'Close program editor', exact: true }).click();
	await confirmation.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(editor.getByText('Save temporarily unavailable', { exact: true })).toBeVisible();
	await expect(name).toHaveValue('Pending program name');
	await page.unroute(`**/api/v1/programs/${program.id}`);

	await editor.getByRole('button', { name: 'Close program editor', exact: true }).click();
	await confirmation.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page).toHaveURL(/\/schedules\/programs$/u);
	const overview = await (await page.request.get('/api/v1/scheduling/overview')).json();
	expect(overview.programs.find((entry: { id: string }) => entry.id === program.id).name).toBe('Pending program name');

	await page.goto(`/schedules/programs/${program.id}`);
	await disableDraftStorage();
	await name.fill('Discarded program name');
	await editor.getByRole('button', { name: 'Close program editor', exact: true }).click();
	await confirmation.getByRole('button', { name: 'Discard', exact: true }).click();
	await expect(page).toHaveURL(/\/schedules\/programs$/u);
	await page.goto(`/schedules/programs/${program.id}`);
	await expect(name).toHaveValue('Pending program name');
	await name.fill('Saved with editor button');
	const [saved] = await Promise.all([
		page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith(`/api/v1/programs/${program.id}`)),
		editor.getByRole('button', { name: 'Save', exact: true }).click(),
	]);
	expect(saved.ok()).toBe(true);
	await editor.getByRole('button', { name: 'Close program editor', exact: true }).click();
	await expect(page).toHaveURL(/\/schedules\/programs$/u);
});


test('animates encoding disclosure layout and respects reduced motion', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/channels');
	await page.getByRole('button', { name: 'New Channel', exact: true }).click();
	const editor = resourceEditor(page, 'channel');
	const disclosure = editor.locator('.channel-encoding-disclosure');
	const content = disclosure.locator(':scope > .form-disclosure-content');
	const trigger = disclosure.getByRole('button', { name: /Video & audio settings/ });
	await expect(editor.getByRole('combobox', { name: 'Audio and video settings', exact: true })).toBeEnabled();
	if (await trigger.getAttribute('aria-expanded') === 'true') {
		await trigger.click();
	}
	await expect(trigger).toHaveAttribute('aria-expanded', 'false');
	await trigger.scrollIntoViewIfNeeded();
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await trigger.click();
	await expect(trigger).toHaveAttribute('aria-expanded', 'true');
	const properties = await editor.evaluate((element) => element.getAnimations({ subtree: true }).flatMap((animation) => (animation.effect as KeyframeEffect).getKeyframes().flatMap(Object.keys)));
	expect(properties).toContain('transform');
	expect(properties).not.toContain('height');
	expect(await editor.locator('.channel-guide-template-disclosure').evaluate((element) => element.getAnimations().some((animation) => (animation.effect as KeyframeEffect).getKeyframes().some((frame) => 'transform' in frame)))).toBe(true);
	await expect.poll(() => editor.evaluate((element) => element.getAnimations({ subtree: true }).length)).toBe(0);
	await trigger.click();
	await expect(content).toHaveAttribute('inert', '');
	await expect(content).toBeHidden();
	await expect.poll(() => editor.evaluate((element) => element.getAnimations({ subtree: true }).length)).toBe(0);

	await page.emulateMedia({ reducedMotion: 'reduce' });
	await trigger.press('Enter');
	await expect(content).toBeVisible();
	expect(await editor.evaluate((element) => element.getAnimations({ subtree: true }).filter((animation) => (animation.effect as KeyframeEffect).getKeyframes().some((frame) => 'transform' in frame || 'height' in frame)).map((animation) => ({ duration: animation.effect?.getTiming().duration, frames: (animation.effect as KeyframeEffect).getKeyframes() })))).toEqual([]);
	await trigger.press('Enter');
	await expect(content).toBeHidden();
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await trigger.press('Enter');
	await trigger.press('Enter');
	await expect(trigger).toHaveAttribute('aria-expanded', 'false');
	await expect(content).toBeHidden();
	await editor.getByRole('combobox', { name: 'Audio and video settings', exact: true }).selectOption({ label: 'Custom' });
	await expect(trigger).toHaveAttribute('aria-expanded', 'true');
	await expect(editor.getByLabel('Width', { exact: true })).toBeVisible();
});


test('preserves subtitle settings across the Presentation disclosure', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/channels');
	await page.getByRole('button', { name: 'New Channel', exact: true }).click();
	const editor = resourceEditor(page, 'channel');
	const add = editor.getByRole('button', { name: 'Add', exact: true });
	await editor.getByLabel('Number', { exact: true }).fill('12');
	await editor.getByLabel('Name', { exact: true }).fill('Subtitle layout');
	const subtitles = editor.getByRole('group', { name: 'Subtitles', exact: true });
	const trigger = subtitles.getByRole('button', { name: /Presentation/ });
	if (await trigger.getAttribute('aria-expanded') === 'false') {
		await trigger.click();
	}
	await subtitles.getByRole('radio', { name: 'Any matching track', exact: true }).check();
	await subtitles.getByRole('combobox', { name: 'Subtitle language', exact: true }).selectOption('specific');
	await subtitles.getByRole('combobox', { name: 'Specific subtitle language', exact: true }).fill('eng');
	await page.keyboard.press('Escape');
	await subtitles.getByRole('switch', { name: 'Music video credits', exact: true }).check();
	await expect(add).toBeDisabled();
	await subtitles.getByRole('combobox', { name: 'Credit template', exact: true }).selectOption({ label: 'Music video credits' });
	await subtitles.getByRole('switch', { name: 'Music video credits', exact: true }).uncheck();
	await expect(subtitles.getByRole('combobox', { name: 'Credit template', exact: true })).toBeHidden();
	await subtitles.getByRole('switch', { name: 'Music video credits', exact: true }).check();
	await expect(subtitles.getByRole('combobox', { name: 'Credit template', exact: true })).not.toHaveValue('');
	await subtitles.getByRole('combobox', { name: 'Subtitle mode', exact: true }).selectOption('convert');
	await subtitles.getByLabel('Subtitle fonts folder', { exact: true }).fill('/fonts');
	await trigger.click();
	await expect(subtitles.getByRole('combobox', { name: 'Subtitle mode', exact: true })).toBeHidden();
	await expect(subtitles.getByRole('radio', { name: 'Any matching track', exact: true })).toBeChecked();
	await expect(subtitles.getByText('Burn mode is used while credits are enabled. Your Convert setting is retained.')).toBeVisible();
	await trigger.press('Enter');
	await expect(subtitles.getByRole('combobox', { name: 'Subtitle mode', exact: true })).toHaveValue('convert');
	await trigger.press('Enter');
	const [created] = await Promise.all([
		page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/v1/channels')),
		add.click(),
	]);
	expect(created.ok()).toBe(true);
	const { id } = await created.json() as { id: string };
	await expect(page).toHaveURL(new RegExp(`/channels/${id}$`, 'u'));
	await editor.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(editor).toBeHidden();
	const saved = (await (await page.request.get('/api/v1/channels')).json()).find((channel: { id: string }) => channel.id === id);
	expect(saved).toMatchObject({ subtitleMode: 'convert', subtitleFontsFolder: '/fonts', subtitlePreferences: { policy: 'any', language: 'eng' } });
	expect(saved.subtitlePreferences.creditsTemplateId).toBeTruthy();
});

test('music video credits animate disclosure changes and respect reduced motion', async ({ page, documentationServer }) => {
	await seedSchedule(page, documentationServer.directory);
	await page.goto('/channels');
	await page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }).click();
	const editor = resourceEditor(page, 'channel');
	const credits = editor.locator('.subtitle-credits-option');
	const toggle = credits.getByRole('switch', { name: 'Music video credits', exact: true });
	const content = credits.locator('.form-disclosure-content');
	const template = credits.getByRole('combobox', { name: 'Credit template', exact: true });
	for (const reduced of [false, true]) {
		await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
		await page.setViewportSize(reduced ? { width: 390, height: 844 } : { width: 1440, height: 900 });
		const opening = await toggle.evaluate(async element => {
			(element as HTMLElement).click();
			await new Promise(requestAnimationFrame);
			return element.closest('.form-disclosure')!.querySelector('.form-disclosure-content')!.getAnimations().length;
		});
		expect(opening > 0).toBe(!reduced);
		await expect(template).toBeEnabled();
		await template.selectOption({ label: 'Music video credits' });
		const selected = await template.inputValue();
		await expect.poll(() => content.evaluate(element => element.getAnimations().length)).toBe(0);
		await template.focus();
		const closing = await toggle.evaluate(async element => {
			(element as HTMLElement).click();
			await new Promise(requestAnimationFrame);
			return element.closest('.form-disclosure')!.querySelector('.form-disclosure-content')!.getAnimations().length;
		});
		expect(closing > 0).toBe(!reduced);
		await expect(toggle).toBeFocused();
		await expect(content).toBeHidden();
		await toggle.evaluate(async element => {
			for (let index = 0; index < 3; index++) {
				(element as HTMLElement).click();
				await new Promise(requestAnimationFrame);
			}
		});
		await expect(template).toHaveValue(selected);
		await expect.poll(() => content.evaluate(element => element.getAnimations().length)).toBe(0);
		await expect.poll(() => content.evaluate(element => (element as HTMLElement).style.position)).toBe('');
		expect(await editor.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
		await toggle.uncheck();
		await expect(content).toBeHidden();
	}
});

test('remembers channel disclosures after reopening and refreshing', async ({ page }) => {
	await authenticateAdministrator(page);
	await page.goto('/channels');
	await page.getByRole('button', { name: 'New Channel', exact: true }).click();
	const editor = resourceEditor(page, 'channel');
	await expect(editor.getByRole('combobox', { name: 'Audio and video settings', exact: true })).toBeEnabled();
	const states = [
		{ name: /Video & audio settings/, open: false },
		{ name: /Presentation/, open: false },
		{ name: /Channel fallback override/, open: true },
	];
	for (const state of states) {
		const trigger = editor.getByRole('button', { name: state.name });
		if (await trigger.getAttribute('aria-expanded') !== String(state.open)) {
			await trigger.click();
		}
	}
	await editor.getByRole('button', { name: 'Close channel editor' }).click();
	await expect(editor).toBeHidden();
	await page.reload();
	await page.getByRole('button', { name: 'New Channel', exact: true }).click();
	await expect(editor.getByRole('combobox', { name: 'Audio and video settings', exact: true })).toBeEnabled();
	for (const state of states) {
		await expect(editor.getByRole('button', { name: state.name })).toHaveAttribute('aria-expanded', String(state.open));
	}
	await editor.getByRole('combobox', { name: 'Audio and video settings', exact: true }).selectOption({ label: 'Custom' });
	await expect(editor.getByRole('button', { name: /Video & audio settings/ })).toHaveAttribute('aria-expanded', 'true');
});

test('refreshes incomplete credit preview metadata without losing the selection or draft', async ({ page }) => {
	await authenticateAdministrator(page);
	const first = randomUUID(), second = randomUUID();
	let scanned = false;
	let fail = false;
	await page.route('**/api/v1/credit-templates/preview-videos', route => route.fulfill(fail
		? { status: 503, json: { message: 'Catalog unavailable' } }
		: { json: [
			{ id: first, title: 'First video', durationSeconds: 180, artists: [], artworkUrl: null },
			{ id: second, title: 'Scanning video', durationSeconds: scanned ? 4 : null, artists: [], artworkUrl: null },
		] }));
	await page.goto('/playback/credit-templates');
	await page.getByRole('button', { name: 'New template', exact: true }).click();
	const editor = page.getByRole('dialog');
	await editor.getByLabel('Name', { exact: true }).fill('Unsaved preview draft');
	const source = editor.getByLabel('Credit template (Liquid)');
	await source.fill('Draft credits');
	const preview = editor.locator('.credit-preview');
	await preview.getByRole('button', { name: 'Scanning video' }).click();
	await expect(preview.getByRole('button', { name: 'Render preview' })).toBeDisabled();
	fail = true;
	await preview.getByRole('button', { name: 'Refresh videos' }).click();
	await expect(preview).toContainText('Catalog unavailable');
	fail = false;
	scanned = true;
	await preview.getByRole('button', { name: 'Retry', exact: true }).click();
	await expect(preview.getByRole('button', { name: 'Scanning video' })).toHaveAttribute('aria-pressed', 'true');
	await expect(preview.getByLabel('Source time (seconds)')).toHaveValue('2');
	await expect(preview.getByRole('button', { name: 'Render preview' })).toBeEnabled();
	await expect(preview.getByText(/scan is incomplete/)).toHaveCount(0);
	await expect(editor.getByLabel('Name', { exact: true })).toHaveValue('Unsaved preview draft');
	await expect(source).toHaveValue('Draft credits');
});

test('selects a carousel video and previews without a channel', async ({ page }) => {
	await authenticateAdministrator(page);
	const first = randomUUID(), second = randomUUID();
	await page.route('**/api/v1/credit-templates/preview-videos', route => route.fulfill({ json: [
		{ id: first, title: 'First video', durationSeconds: 180, artists: ['Artist'], artworkUrl: null },
		{ id: second, title: 'Second video', durationSeconds: 4, artists: [], artworkUrl: null },
	] }));
	let payload: Record<string, unknown> | undefined;
	let renderCount = 0;
	let finishRender!: () => void;
	const rendering = new Promise<void>(resolve => {
		finishRender = resolve;
	});
	const frameImage = (await readFile(path.resolve('tests/e2e/fixtures/user-documentation/glass-midnight-poster.png'))).toString('base64');
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.route('**/api/v1/credit-templates/preview', async route => {
		payload = route.request().postDataJSON();
		if (++renderCount > 1) {
			return route.fulfill({ status: 400, json: { message: 'Preview fixture failed' } });
		}
		await rendering;
		return route.fulfill({ json: { ass: '[Script Info]', image: `data:image/png;base64,${frameImage}` } });
	});
	await page.goto('/playback/credit-templates');
	await page.getByRole('button', { name: 'View', exact: true }).click();
	const preview = page.locator('.credit-preview');
	await expect(preview.getByRole('button', { name: 'First video Artist' })).toHaveAttribute('aria-pressed', 'true');
	await preview.getByRole('button', { name: 'Second video' }).click();
	await expect(preview.getByRole('button', { name: 'Second video' })).toHaveAttribute('aria-pressed', 'true');
	await expect(preview.getByRole('combobox')).toHaveCount(0);
	await preview.getByRole('button', { name: 'Render preview' }).click();
	await expect(preview.getByRole('status')).toHaveText('Rendering credit preview…');
	const frame = preview.locator('.credit-preview-frame');
	await expect(frame).toBeInViewport({ ratio: .95 });
	const loadingHeight = (await frame.boundingBox())!.height;
	finishRender();
	await expect(preview.getByAltText('Music video frame with the generated credits')).toBeVisible();
	await expect(frame).toHaveAttribute('aria-busy', 'false');
	expect((await frame.boundingBox())!.height).toBeCloseTo(loadingHeight, 0);
	expect(payload).toMatchObject({ mediaItemId: second, seconds: 2 });
	expect(payload).not.toHaveProperty('channelId');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await preview.getByRole('button', { name: 'Render preview' }).click();
	await expect(frame.getByRole('alert')).toContainText('Preview fixture failed');
	await expect(frame).toBeInViewport({ ratio: .95 });
	expect((await frame.boundingBox())!.height).toBeCloseTo(loadingHeight, 0);
});

test('compares pending guide images in place with After selected initially', async ({ page }, testInfo) => {
	await serveReviewFixture(page);
	await page.goto('/review-fixture/pending.html');
	await expect(page.locator('.review-topic')).toHaveCount(1);
	await expect(page.locator('.review-topic').getByRole('link', { name: 'Review fixture', exact: true })).toHaveAttribute('href', '/review-fixture/empty.html');
	const comparison = page.locator('.review-image');
	await expect(comparison).toHaveCount(1);
	await comparison.scrollIntoViewIfNeeded();
	const before = comparison.getByRole('button', { name: 'Before', exact: true });
	const after = comparison.getByRole('button', { name: 'After', exact: true });
	await expect(after).toHaveAttribute('aria-pressed', 'true');
	await expect(comparison.getByAltText(/^After:/)).toBeVisible();
	await expect.poll(() => comparison.locator('img').evaluateAll(images => images.every(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
	const originalBounds = await comparison.locator('.review-image-stage').boundingBox();
	await comparison.screenshot({ path: testInfo.outputPath('review-after.png') });
	await before.focus();
	await page.keyboard.press('Enter');
	await expect(before).toHaveAttribute('aria-pressed', 'true');
	await expect(comparison.getByAltText(/^Before:/)).toBeVisible();
	await expect(comparison.getByAltText(/^After:/)).toBeHidden();
	expect(await comparison.locator('.review-image-stage').boundingBox()).toEqual(originalBounds);
	await comparison.screenshot({ path: testInfo.outputPath('review-before.png') });
	await after.click();
	await expect(comparison.getByAltText(/^After:/)).toBeVisible();
	const textDiff = page.locator('.review-text-diff').first();
	await expect(textDiff).toContainText('-Old paragraph.');
	await expect(textDiff).toContainText('+New paragraph with <script>literal markup</script>.');
	await expect(textDiff.locator('script')).toHaveCount(0);
	await textDiff.screenshot({ path: testInfo.outputPath('review-text-diff.png') });
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('renders an empty comparison queue without image controls', async ({ page }) => {
	await serveReviewFixture(page);
	await page.goto('/review-fixture/empty.html');
	await expect(page.getByRole('heading', { level: 1, name: /^Review fixture/ })).toBeVisible();
	await expect(page.locator('.review-changes')).toBeAttached();
	await expect(page.locator('.review-topic')).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Before', exact: true })).toHaveCount(0);
	await expect(page.locator('.review-text-diff')).toHaveCount(0);
});

test('saves channel and inherited program audio and subtitle preferences', async ({ page, documentationServer }) => {
	const { channel, program, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const sequenceResponse = await page.request.post('/api/v1/programs', { headers: requestHeaders, data: {
		name: 'Audio sequence', config: { type: 'sequence', repeat: true, entries: [{ id: randomUUID(), programId: program.id, count: 1 }] },
	} });
	expect(sequenceResponse.ok()).toBe(true);
	const sequence = await sequenceResponse.json() as { id: string };
	await page.goto('/channels');
	await page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }).click();
	let audio = page.getByRole('group', { name: 'Audio selection', exact: true });
	await expect(audio.getByRole('textbox', { name: /^Preferred language code/ })).toHaveAttribute('placeholder', 'Inherit (use * for any)');
	await expect(audio.getByRole('textbox', { name: /^Preferred audio title/ })).toHaveAttribute('placeholder', 'Inherit (use * for any)');
	await audio.getByRole('textbox', { name: /^Preferred language code/ }).fill('EN');
	await audio.getByRole('textbox', { name: /^Preferred audio title/ }).pressSequentially('Original Surround');
	await page.getByRole('radio', { name: 'Any matching track', exact: true }).check();
	await page.getByRole('combobox', { name: 'Subtitle title rule', exact: true }).selectOption('specific');
	await page.getByRole('textbox', { name: /^Subtitle title contains/ }).pressSequentially('Songs & Signs');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeHidden();
	await page.getByRole('button', { name: 'Close channel editor' }).click();
	await expect(resourceEditor(page, 'channel')).toBeHidden();
	expect((await (await page.request.get('/api/v1/channels')).json()).find((item: { id: string }) => item.id === channel.id).audioPreferences).toEqual({ language: 'en', title: 'Original Surround' });
	expect((await (await page.request.get('/api/v1/channels')).json()).find((item: { id: string }) => item.id === channel.id).subtitlePreferences).toMatchObject({ title: 'Songs & Signs' });
	await page.reload();
	await page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }).click();
	await expect(audio.getByRole('textbox', { name: /^Preferred audio title/ })).toHaveValue('Original Surround');
	await expect(page.getByRole('textbox', { name: /^Subtitle title contains/ })).toHaveValue('Songs & Signs');
	await audio.getByRole('textbox', { name: /^Preferred language code/ }).fill('*');
	await audio.getByRole('textbox', { name: /^Preferred audio title/ }).fill('');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeHidden();
	await page.getByRole('button', { name: 'Close channel editor' }).click();
	await expect(resourceEditor(page, 'channel')).toBeHidden();
	expect((await (await page.request.get('/api/v1/channels')).json()).find((item: { id: string }) => item.id === channel.id).audioPreferences).toEqual({ language: null });
	await page.reload();
	await page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }).click();
	await expect(audio.getByRole('textbox', { name: /^Preferred language code/ })).toHaveValue('*');
	await expect(audio.getByRole('textbox', { name: /^Preferred audio title/ })).toHaveValue('');
	await page.getByRole('button', { name: 'Close channel editor' }).click();

	for (const id of [program.id, sequence.id]) {
		await page.goto(`/schedules/programs/${id}`);
		const disclosure = page.locator('.program-subtitle-disclosure');
		const trigger = disclosure.getByRole('button', { name: /Audio and subtitles/ });
		if (await trigger.getAttribute('aria-expanded') !== 'true') {
			await trigger.click();
		}
		audio = disclosure.locator('.audio-preferences');
		const language = audio.getByRole('textbox', { name: /^Preferred language code/ });
		await expect(language).toHaveValue('');
		await language.fill('123');
		expect(await language.evaluate((input) => (input as HTMLInputElement).checkValidity())).toBe(false);
		await language.fill('*');
		await audio.getByRole('textbox', { name: /^Preferred audio title/ }).fill('Commentary');
		const subtitleRule = disclosure.getByRole('combobox', { name: 'Subtitle title rule', exact: true });
		await expect(subtitleRule).toHaveValue('inherit');
		const titleOverride = id === program.id ? 'Forced' : null;
		await subtitleRule.selectOption(titleOverride ? 'specific' : 'any');
		if (titleOverride) {
			await disclosure.getByRole('textbox', { name: /^Subtitle title contains/ }).fill(titleOverride);
		}
		const save = page.getByRole('button', { name: 'Save', exact: true });
		await save.click();
		await expect(save).toBeHidden();
		await expect.poll(async () => (await (await page.request.get(`/api/v1/programs/${id}`)).json()).config.audioPreferences).toEqual({ language: null, title: 'Commentary' });
		await expect.poll(async () => (await (await page.request.get(`/api/v1/programs/${id}`)).json()).config.subtitlePreferences).toEqual({ title: titleOverride });
		await page.goto(`/schedules/programs/${id}`);
		await expect(audio).toBeVisible();
		await expect(language).toHaveValue('*');
		await expect(subtitleRule).toHaveValue(titleOverride ? 'specific' : 'any');
		if (titleOverride) {
			await expect(disclosure.getByRole('textbox', { name: /^Subtitle title contains/ })).toHaveValue(titleOverride);
		}
		await subtitleRule.selectOption('inherit');
		await language.fill('');
		await audio.getByRole('textbox', { name: /^Preferred audio title/ }).fill('');
		await save.click();
		await expect(save).toBeHidden();
		await expect.poll(async () => (await (await page.request.get(`/api/v1/programs/${id}`)).json()).config.audioPreferences).toEqual({});
		await expect.poll(async () => (await (await page.request.get(`/api/v1/programs/${id}`)).json()).config.subtitlePreferences).toEqual({});
	}
});

test('shows distinct subtitle titles, stream details, and flags once per track', async ({ page, documentationServer }) => {
	const { libraryId } = await seedSchedule(page, documentationServer.directory);
	let multipart = false;
	await page.route(/\/api\/v1\/media\/[^/?]+$/, async route => {
		const response = await route.fetch();
		const detail = await response.json();
		const signs = { id: 'signs', sourceType: 'embedded', partNumber: 1, streamIndex: 4, codec: 'ass', format: null,
			language: 'eng', title: 'Forced', isDefault: false, isForced: false, isHearingImpaired: false, isCommentary: false,
			relativePaths: [], playbackPaths: [] };
		const full = { ...signs, id: 'full', streamIndex: 3, title: null, isDefault: true, isForced: true, isHearingImpaired: true, isCommentary: true };
		const longTitle = { ...signs, id: 'long-title', streamIndex: 6, language: null, title: 'x'.repeat(200) };
		await route.fulfill({ response, json: { ...detail, subtitleTracks: [full, signs, longTitle], parts: [{ number: 1, kind: null,
			relativePath: detail.relativePath, playbackPath: detail.playbackPath, durationSeconds: detail.durationSeconds, subtitleTracks: [signs] }, ...(multipart ? [{ number: 2, kind: null, relativePath: 'part-2.mkv', playbackPath: '/media/part-2.mkv', durationSeconds: detail.durationSeconds, subtitleTracks: [{ ...signs, id: 'signs-second', partNumber: 2 }] }] : [])] } });
	});
	await page.goto(`/libraries/${libraryId}`);
	await page.getByRole('link', { name: /Moonrise Theater/u }).first().click();
	const inventory = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Subtitles', exact: true }) });
	await expect(inventory.locator('dt')).toHaveCount(3);
	await expect(inventory).not.toContainText('Part 1');
	await expect(inventory.locator('dt').first()).toContainText('Untitled track');
	await expect(inventory.locator('dt').nth(1)).toContainText('Forced');
	await expect(inventory.locator('dt').last()).toContainText('Unknown language');
	await expect(inventory.locator('dd').first()).toContainText('Stream 3');
	await expect(inventory.locator('dd').first()).toContainText('Forced');
	await expect(inventory.locator('dd').first()).toContainText('Default');
	await expect(inventory.locator('dd').first()).toContainText('Hearing impaired');
	await expect(inventory.locator('dd').first()).toContainText('Commentary');
	await expect(inventory.locator('dd').nth(1)).toContainText('Stream 4');
	await expect(inventory.locator('dd').nth(1)).not.toContainText('Forced');
	for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
		await page.setViewportSize(viewport);
		await inventory.scrollIntoViewIfNeeded();
		expect(await inventory.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
	}

	multipart = true;
	await page.reload();
	await expect(inventory.locator('dt')).toHaveCount(4);
	await expect(inventory.locator('dd').first()).toContainText('Part 1');
	await expect(inventory.locator('dd').last()).toContainText('Part 2');
});

for (const nested of [false, true]) {
	test(`preserves ${nested ? 'nested' : 'standalone'} program drafts beneath help`, async ({ page, documentationServer }) => {
		const { program, template } = await seedSchedule(page, documentationServer.directory);
		if (nested) {
			await page.goto(`/schedules/templates/${template.id}`);
			await page.locator('.template-slot-fields').getByRole('button', { name: /^Edit / }).first().click();
		}
		else {
			await page.goto(`/schedules/programs/${program.id}`);
		}
		const editor = page.locator('.schedule-editor-modal');
		const name = editor.getByRole('textbox', { name: /^Name/ });
		await name.fill('Keep this draft');
		const help = editor.locator('footer').getByRole('button', { name: 'Help with Programs', exact: true });
		const originalUrl = page.url();
		let release!: () => void;
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route('/help/contextual-help.json', async (route) => {
			await pending;
			await route.fulfill({ status: 503 });
		});
		await help.click();
		const drawer = page.locator('.help-drawer');
		await expect(drawer).toBeFocused();
		expect(await editor.evaluate((element) => Boolean(element.closest('[inert]')))).toBe(true);
		await page.keyboard.press('Shift+Tab');
		await expect(drawer.getByRole('button', { name: 'Close help' })).toBeFocused();
		await page.keyboard.press('Tab');
		await expect(drawer.getByRole('button', { name: 'Close help' })).toBeFocused();
		await page.keyboard.press('Escape');
		release();
		await expect(drawer).toBeHidden();
		await expect(help).toBeFocused();
		await expect(name).toHaveValue('Keep this draft');
		await expect(page.getByRole('alertdialog')).toHaveCount(0);
		expect(page.url()).toBe(originalUrl);
		await help.click();
		await expect(drawer.getByRole('alert')).toContainText('Help returned 503');
		await drawer.getByRole('button', { name: 'Close help' }).click();
		await expect(help).toBeFocused();
		await page.unroute('/help/contextual-help.json');
		await help.click();
		await expect(drawer.getByRole('heading', { name: 'Programs', exact: true })).toBeVisible();
		await expect(drawer.getByRole('link', { name: 'Open full guide' })).toHaveAttribute('href', '/help/scheduling/programs.html');
		await page.locator('.help-drawer-backdrop').click({ position: { x: 2, y: 2 } });
		await expect(help).toBeFocused();
		await expect(name).toHaveValue('Keep this draft');
		await page.setViewportSize({ width: 390, height: 844 });
		await expect(help).toBeInViewport();
		expect(await editor.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
		await editor.getByRole('button', { name: 'Close program editor' }).click();
		await expect(editor).toBeHidden();
		if (nested) {
			await page.locator('.template-slot-fields').getByRole('button', { name: /^Edit / }).first().click();
		}
		else {
			await page.goto(originalUrl);
		}
		await expect(name).toHaveValue('Keep this draft');
	});
}


test('opens the matching guide from resource editor footers and contextual headings', async ({ page, documentationServer }) => {
	const { libraryId, channel, template, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const response = await page.request.put(`/api/v1/channels/${channel.id}/schedule`, { headers: requestHeaders, data: { defaultTemplateId: template.id } });
	expect(response.ok()).toBe(true);
	const cases = [
		{ path: '/schedules/programs/new', label: 'Programs', topic: '/help/scheduling/programs.html' },
		{ path: '/schedules/templates/new', label: 'Templates', topic: '/help/scheduling/templates.html' },
		{ path: `/schedules/channels/${channel.id}`, label: 'Channel schedules', topic: '/help/scheduling/channel-schedules.html', headingHelp: true },
		{ path: '/channels', label: 'Channels', topic: '/help/scheduling/channels.html', open: 'Edit Moonrise Classics' },
		{ path: `/libraries/${libraryId}`, label: 'Libraries', topic: '/help/libraries/managing-libraries.html', open: 'Library settings' },
		{ path: '/quick', label: 'Quick Setup', topic: '/help/getting-started/first-channel.html', open: 'Movie Channel', headingHelp: true },
		{ path: '/playback/encoding-profiles', label: 'Encoding profiles', topic: '/help/playback/encoding-profiles.html', open: 'View' },
		{ path: '/playback/guide-templates', label: 'Guide templates', topic: '/help/playback/guide-templates.html', open: 'View' },
		{ path: '/playback/credit-templates', label: 'Credit templates', topic: '/help/playback/credit-templates.html', open: 'View' },
	];
	for (const entry of cases) {
		await page.goto(entry.path);
		if (entry.open) {
			await page.getByRole('button', { name: entry.open }).first().click();
		}
		const location = entry.headingHelp ? '.resource-editor-header' : '.resource-editor-action-bar';
		const help = page.getByRole('dialog').last().locator(location).getByRole('button', { name: `Help with ${entry.label}`, exact: true });
		await help.click();
		const drawer = page.locator('.help-drawer');
		await expect(drawer.getByRole('link', { name: 'Open full guide' })).toHaveAttribute('href', entry.topic);
		await page.keyboard.press('Escape');
		await expect(help).toBeFocused();
	}
});

for (const kind of ['programs', 'templates'] as const) {
	test(`returns focus after the ${kind} editor finishes loading beneath help`, async ({ page, documentationServer }) => {
		const { program, template } = await seedSchedule(page, documentationServer.directory);
		const templateLink = page.getByRole('link', { name: /^Edit / }).and(page.locator(`[href="/schedules/templates/${template.id}"]`));
		if (kind === 'templates') {
			await page.goto('/schedules/templates');
			await expect(templateLink).toBeVisible();
		}
		let release!: () => void;
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(kind === 'templates' ? '**/api/v1/scheduling/overview' : '**/api/v1/programs', async (route) => {
			await pending;
			await route.continue();
		});
		if (kind === 'templates') {
			await templateLink.click();
		}
		else {
			await page.goto(`/schedules/programs/${program.id}`);
		}
		const header = page.locator('.resource-editor-header');
		await expect(header.locator('h2')).toHaveText(/^Loading /);
		const footer = page.getByRole('dialog').last().locator('.resource-editor-action-bar');
		const help = footer.getByRole('button', { name: /^Help with/ });
		await expect(footer.getByRole('button', { name: 'Reset', exact: true })).toHaveCount(0);
		await help.click();
		const drawer = page.locator('.help-drawer');
		await expect(drawer).toBeFocused();
		release();
		await expect(header.locator('h2')).not.toContainText('Loading');
		await expect(drawer).toBeFocused();
		await page.keyboard.press('Escape');
		await expect(help).toBeFocused();
	});
}

test('opens affected resources from dashboard identity conflicts', async ({ page, documentationServer }) => {
	const { program, template } = await seedSchedule(page, documentationServer.directory);
	const conflicts = [
		{ id: 'program', resourceType: 'program', resourceId: program.id, title: 'Program conflict' },
		{ id: 'template', resourceType: 'template', resourceId: template.id, title: 'Template conflict' },
		{ id: 'program-list', resourceType: 'program', resourceId: null, title: 'Program catalog conflict' },
		{ id: 'template-list', resourceType: 'template', resourceId: null, title: 'Template catalog conflict' },
	].map((conflict) => ({ ...conflict, kind: 'resource-name', severity: 'warning', libraryId: null, message: 'Duplicate resource name', paths: [], observedAt: null }));
	await page.route('**/api/v1/status/conflicts', (route) => route.fulfill({ json: { conflicts, truncated: false } }));

	for (const conflict of conflicts) {
		await page.goto('/');
		await page.getByRole('link', { name: new RegExp(conflict.title, 'u') }).click();
		const collection = conflict.resourceType === 'program' ? 'programs' : 'templates';
		await expect(page).toHaveURL(`${documentationServer.url}/schedules/${collection}${conflict.resourceId ? `/${conflict.resourceId}` : ''}`);
		if (conflict.resourceId) {
			await expect(page.getByRole('dialog')).toBeVisible();
		}
		else {
			await expect(page.getByRole('heading', { name: collection === 'programs' ? 'Programs' : 'Templates', exact: true })).toBeVisible();
		}
	}
});

test('shows dismissible account success while retaining credential errors', async ({ page }) => {
	await page.clock.install();
	await authenticateAdministrator(page);
	await page.goto('/account');
	for (const manualDismissal of [true, false]) {
		await page.getByLabel('Current password').fill(E2E_ADMIN_PASSWORD);
		await page.getByRole('textbox', { name: /^New password/u }).fill(E2E_ADMIN_PASSWORD);
		await page.getByLabel('Confirm new password').fill(E2E_ADMIN_PASSWORD);
		await page.getByRole('button', { name: 'Update Credentials' }).click();
		const toast = page.getByRole('status').filter({ hasText: 'Local credentials updated.' });
		await expect(toast).toBeVisible();
		if (manualDismissal) {
			await toast.getByRole('button', { name: 'Dismiss notification' }).click();
		}
		else {
			await page.clock.fastForward(5_500);
		}
		await expect(toast).toBeHidden();
	}

	await page.getByLabel('Current password').fill('an incorrect current password');
	await page.getByRole('textbox', { name: /^New password/u }).fill(E2E_ADMIN_PASSWORD);
	await page.getByLabel('Confirm new password').fill(E2E_ADMIN_PASSWORD);
	await page.getByRole('button', { name: 'Update Credentials' }).click();
	const error = page.locator('.account-panel .notice.error');
	await expect(error).toBeVisible();
	await page.clock.fastForward(5_500);
	await expect(error).toBeVisible();
	await expect(page.locator('.transient-toast')).toHaveCount(0);
});

test('keeps alphabet navigation reachable with touch targets', async ({ page, browser, documentationServer }) => {
	const { libraryId } = await seedLibrary(page, documentationServer.directory);
	const context = await browser.newContext({ baseURL: documentationServer.url, hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
	try {
		const touchPage = await context.newPage();
		await authenticateAdministrator(touchPage);
		await touchPage.goto(`/libraries/${libraryId}`);
		const alphabet = touchPage.locator('.alphabet-filter');
		for (const letter of ['W', 'A']) {
			const button = alphabet.getByRole('button', { name: letter, exact: true });
			await button.scrollIntoViewIfNeeded();
			await expect(button).toBeInViewport();
			const bounds = await button.boundingBox();
			expect(bounds!.width).toBeGreaterThanOrEqual(44);
			expect(bounds!.height).toBeGreaterThanOrEqual(44);
			await button.tap({ position: { x: 4, y: 4 } });
			await expect(touchPage.getByText(letter === 'W' ? 'Winter Archive' : 'Afterlight Station', { exact: true })).toBeInViewport();
		}
	}
	finally {
		await context.close();
	}
});

test('captures the media marker timeline and refreshes or clears its blocks', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	const { libraryId, mediaIds } = await seedLibrary(page, documentationServer.directory);
	const itemId = mediaIds[0]!;
	const endpoint = `**/api/v1/media/${itemId}/intro-credit-markers`;
	let id = randomUUID();
	let phase: 'initial' | 'queued' | 'running' | 'complete' | 'failed' | 'empty' = 'initial';
	let reads = 0;
	let refreshes = 0;
	await page.route(endpoint + '/refresh', async route => {
		refreshes++;
		id = randomUUID();
		phase = refreshes === 1 ? 'queued' : 'running';
		await route.fulfill({ status: 202, json: { id } });
	});
	await page.route(endpoint, async route => {
		if (route.request().method() === 'DELETE') {
			phase = 'empty';
			await route.fulfill({ status: 204 });
			return;
		}
		reads++;
		const refresh = phase === 'initial' || phase === 'empty' ? null : { id, status: phase };
		const replaced = phase === 'complete' || refreshes > 1;
		await route.fulfill({ json: { durationSeconds: 1440, canRefresh: true, refresh,
			intro: phase === 'empty' ? null : [{ start: replaced ? 40 : 25, end: 95 }],
			introSource: phase === 'empty' ? null : replaced ? 'local-chapter' : 'local-audio',
			credits: phase === 'empty' ? null : [{ start: 1230, end: 1305 }, { start: 1350, end: 1440 }],
			creditsSource: phase === 'empty' ? null : 'theintrodb.org' } });
	});
	await page.goto(`/libraries/${libraryId}/items/${itemId}`);
	const advanced = page.locator('.media-marker-cache');
	await expect(advanced.getByText('Advanced', { exact: true })).toBeVisible();
	expect(reads).toBe(0);
	await advanced.getByText('Advanced', { exact: true }).click();
	const timeline = advanced.getByRole('region', { name: 'Intro and credits timeline' });
	const track = timeline.locator('.media-marker-track');
	await expect(track).toHaveCount(1);
	await expect(track.locator('.media-marker-block.is-intro')).toHaveCount(1);
	await expect(track.locator('.media-marker-block.is-credits')).toHaveCount(2);
	const blockFill = await track.evaluate(element => Array.from(element.querySelectorAll<HTMLElement>('.media-marker-block'))
		.map(block => ({ top: block.offsetTop, height: block.offsetHeight, available: element.clientHeight })));
	for (const block of blockFill) {
		expect(block.top).toBe(0);
		expect(block.height).toBe(block.available);
	}
	await expect(timeline.getByRole('list', { name: 'Credits ranges' }).getByRole('listitem')).toHaveText(['20:30–21:45', '22:30–24:00']);
	await expect(timeline.getByRole('region', { name: 'Intro', exact: true })).toContainText('Audio fingerprint');
	await expect(timeline.getByRole('region', { name: 'Credits', exact: true })).toContainText('TheIntroDB.org');
	await captureSection(page, advanced, 'media-item-markers.png');

	await page.setViewportSize({ width: 390, height: 844 });
	await expect(timeline.getByRole('list', { name: 'Intro ranges' })).toHaveText('0:25–1:35');
	expect(await timeline.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
	const button = advanced.getByRole('button', { name: 'Refresh markers' });
	await button.click();
	const spinner = advanced.getByRole('status').locator('.loading-spinner');
	await expect(advanced.getByRole('status')).toHaveText('Marker refresh queued…');
	await expect(spinner).toBeVisible();
	phase = 'running';
	await expect(advanced.getByRole('status')).toHaveText('Refreshing markers…');
	await expect(spinner).toBeVisible();
	await expect(timeline.getByRole('list', { name: 'Intro ranges' })).toHaveText('0:25–1:35');
	await expect(button).toBeDisabled();
	phase = 'complete';
	await expect(timeline.getByRole('list', { name: 'Intro ranges' })).toHaveText('0:40–1:35');
	await expect(timeline.getByRole('region', { name: 'Intro', exact: true })).toContainText('Embedded chapters');
	await expect(spinner).toHaveCount(0);
	await button.click();
	await expect(advanced.getByRole('status').filter({ hasText: 'Refreshing markers' })).toBeVisible();
	phase = 'failed';
	const alert = advanced.getByRole('alert');
	await expect(alert).toContainText('Markers could not be refreshed');
	const feedbackBox = (await alert.boundingBox())!;
	const actionsBox = (await advanced.locator('.media-marker-actions').boundingBox())!;
	expect(feedbackBox.y - actionsBox.y - actionsBox.height).toBeGreaterThanOrEqual(11);
	await expect(timeline.getByRole('list', { name: 'Intro ranges' })).toHaveText('0:40–1:35');
	expect(refreshes).toBe(2);
	await advanced.getByRole('button', { name: 'Clear cached intro and credit markers' }).click();
	await expect(timeline.getByText('Not cached')).toHaveCount(2);
	await expect(track.locator('.media-marker-block')).toHaveCount(0);
	await expect(timeline.locator('.media-marker-source')).toHaveCount(0);
	await expect(page.getByText('Cached intro and credit markers cleared.')).toBeVisible();
});

test('shows media usage on demand, including library queries, refreshes additions, and links to programs', { tag: '@docs-screenshot' }, async ({ page, documentationServer }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const { libraryId, requestHeaders, template, channel } = await seedSchedule(page, documentationServer.directory);
	const scheduled = await page.request.put(`/api/v1/channels/${channel.id}/schedule`, { headers: requestHeaders, data: { defaultTemplateId: template.id } });
	expect(scheduled.ok(), await scheduled.text()).toBe(true);
	const response = await page.request.post('/api/v1/programs', { headers: requestHeaders, data: {
		name: 'Drama Library Query', config: { type: 'content', source: { type: 'library-query', libraryId, genres: ['drama'] }, strategy: { type: 'sequential' } },
	} });
	expect(response.ok(), await response.text()).toBe(true);
	const queryProgram = await response.json() as { id: string };
	let requests = 0;
	page.on('request', request => {
		if (request.url().includes('/resource-usage/media/')) {
			requests++;
		}
	});
	await page.goto(`/libraries/${libraryId}`);
	await page.getByRole('link', { name: /Moonrise Theater/u }).first().click();
	await expect(page.getByRole('heading', { name: 'Moonrise Theater' })).toBeVisible();
	expect(requests).toBe(0);
	const mediaId = new URL(page.url()).pathname.split('/').at(-1)!;
	await expect.poll(async () => (await (await page.request.get(`/api/v1/media/${mediaId}/airings`)).json()).total, { timeout: 30000 }).toBeGreaterThan(0);
	await capture(page, 'media-item.png');
	const advanced = page.locator('.media-marker-cache');
	await advanced.getByText('Advanced', { exact: true }).click();
	await advanced.getByRole('button', { name: 'Clear cached intro and credit markers' }).click();
	await expect(page.getByText('Cached intro and credit markers cleared.')).toBeVisible();
	await advanced.getByText('Advanced', { exact: true }).click();
	await page.getByRole('button', { name: 'Used by', exact: true }).click();
	const usage = page.getByRole('complementary', { name: 'Resource usage' });
	await expect(usage.getByRole('link', { name: 'Drama Library Query', exact: true })).toBeVisible();
	await expect(usage.getByRole('link', { name: 'Midnight Feature Collection', exact: true })).toBeVisible();
	const playingAt = usage.getByRole('region', { name: 'Playing at' });
	await expect(playingAt.getByRole('link', { name: /Moonrise Classics/ }).first()).toBeVisible();
	await expect(playingAt.locator('time').first()).toBeVisible();
	await expect.poll(() => usage.evaluate(element => Math.abs(element.getBoundingClientRect().right - document.documentElement.clientWidth))).toBeLessThan(2);
	await capture(page, 'media-item-usage.png');
	expect(await usage.evaluate(element => element.getBoundingClientRect().top)).toBe(0);
	await page.route('**/api/v1/media/*/airings?*', route => route.fulfill({ status: 503, json: { message: 'Showings unavailable' } }));
	await playingAt.getByRole('button', { name: 'Refresh showings' }).click();
	await expect(playingAt).toContainText('Showings unavailable');
	await expect(usage.getByRole('link', { name: 'Drama Library Query', exact: true })).toBeVisible();
	await page.unroute('**/api/v1/media/*/airings?*');
	await playingAt.getByRole('button', { name: 'Retry showings' }).click();
	await expect(playingAt.locator('time').first()).toBeVisible();
	await page.getByRole('button', { name: 'Add to Program', exact: true }).click();
	const addition = page.getByRole('dialog', { name: 'Add to program', exact: true });
	await addition.getByRole('radio', { name: /Create/ }).check();
	await addition.getByRole('textbox', { name: 'Program name' }).fill('Moonrise Favorites');
	await addition.getByRole('button', { name: 'Add to Program', exact: true }).click();
	await expect(addition).toBeHidden();
	await expect(usage.getByRole('link', { name: 'Moonrise Favorites', exact: true })).toBeVisible();
	for (const width of [1024, 768]) {
		await page.setViewportSize({ width, height: 1024 });
		expect(await page.locator('.media-detail-usage > .resource-usage-main').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
	}
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(usage.getByRole('button', { name: 'Used by', exact: true })).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	await usage.getByRole('button', { name: 'Used by', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Moonrise Theater' })).toBeVisible();
	await usage.getByRole('button', { name: 'Used by', exact: true }).click();
	await usage.getByRole('link', { name: 'Drama Library Query', exact: true }).click();
	await expect(page).toHaveURL(new RegExp(`/schedules/programs/${queryProgram.id}$`));
	await expect(page.getByRole('textbox', { name: /^Name/ })).toHaveValue('Drama Library Query');
});

for (const context of ['channel', 'standalone', 'nested'] as const) {
	test(`subtitle language reset restores saved aliases in ${context} editors`, async ({ page, documentationServer }) => {
		const { channel, program, template, requestHeaders } = await seedSchedule(page, documentationServer.directory);
		const preferences = { policy: 'any', language: 'ga' };
		const sourceProgram = await (await page.request.get(`/api/v1/programs/${program.id}`)).json();
		const patched = await page.request.patch(context === 'channel' ? `/api/v1/channels/${channel.id}` : `/api/v1/programs/${program.id}`, {
			headers: requestHeaders,
			data: context === 'channel' ? { subtitlePreferences: preferences } : { name: sourceProgram.name, config: { ...sourceProgram.config, subtitlePreferences: preferences } },
		});
		expect(patched.ok()).toBe(true);
		if (context === 'channel') {
			await page.goto('/channels');
			await page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }).click();
		}
		else if (context === 'nested') {
			await page.goto(`/schedules/templates/${template.id}`);
			await page.locator('.template-slot-fields').getByRole('button', { name: /^Edit / }).first().click();
		}
		else {
			await page.goto(`/schedules/programs/${program.id}`);
		}
		const editor = resourceEditor(page, context === 'channel' ? 'channel' : 'program');
		if (context !== 'channel') {
			const trigger = editor.locator('.program-subtitle-disclosure').getByRole('button', { name: /Audio and subtitles/ });
			if (await trigger.getAttribute('aria-expanded') !== 'true') {
				await trigger.click();
			}
		}
		const language = editor.getByRole('combobox', { name: 'Specific subtitle language', exact: true });
		const name = editor.getByRole('textbox', { name: /^Name/u });
		const originalName = await name.inputValue();
		await expect(language).toHaveValue('ga');
		await language.fill('Ga');
		await language.press('Escape');
		await expect(language).toHaveAttribute('aria-invalid', 'true');
		await name.fill('Dirty subtitle reset');
		await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
		await editor.getByRole('button', { name: 'Reset', exact: true }).click();
		await editor.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
		await expect(name).toHaveValue(originalName);
		await expect(language).toHaveValue('ga');
		await expect(language).toHaveAttribute('aria-invalid', 'false');
		await name.fill('After subtitle reset');
		await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
		await editor.getByRole('button', { name: 'Save', exact: true }).click();
		const saved = await (await page.request.get(context === 'channel' ? '/api/v1/channels' : `/api/v1/programs/${program.id}`)).json();
		expect(context === 'channel' ? saved.find((entry: { id: string }) => entry.id === channel.id).subtitlePreferences : saved.config.subtitlePreferences).toEqual(preferences);
	});
}

test('subtitle policy cards preserve saved aliases and validate named language choices', async ({ page, documentationServer }) => {
	const { channel, requestHeaders } = await seedSchedule(page, documentationServer.directory);
	const original = { policy: 'default', language: 'ga', title: 'Signs' };
	const patched = await page.request.patch(`/api/v1/channels/${channel.id}`, { headers: requestHeaders, data: { subtitlePreferences: original } });
	expect(patched.ok()).toBe(true);
	await page.goto('/channels');
	await page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }).click();
	const editor = resourceEditor(page, 'channel');
	const subtitles = editor.getByRole('group', { name: 'Subtitles', exact: true });
	const language = subtitles.getByRole('combobox', { name: 'Specific subtitle language', exact: true });
	await expect(language).toHaveValue('ga');
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill('Subtitle round trip');
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect.poll(async () => (await (await page.request.get('/api/v1/channels')).json()).find((entry: { id: string }) => entry.id === channel.id)).toMatchObject({ name: 'Subtitle round trip', subtitlePreferences: original });
	await editor.getByRole('button', { name: 'Close channel editor', exact: true }).click();
	await expect(editor).toBeHidden();
	await page.getByRole('button', { name: 'Edit Subtitle round trip', exact: true }).click();
	const preferDefault = subtitles.getByRole('radio', { name: 'Prefer default', exact: true });
	await preferDefault.focus();
	await preferDefault.press('ArrowRight');
	await expect(subtitles.getByRole('radio', { name: 'Any matching track', exact: true })).toBeChecked();
	await page.keyboard.press('ArrowRight');
	await expect(subtitles.getByRole('radio', { name: 'Forced only', exact: true })).toBeChecked();
	await subtitles.getByRole('radio', { name: 'Off', exact: true }).check();
	await expect(language).toBeHidden();
	await expect(subtitles.getByRole('textbox', { name: 'Subtitle title contains', exact: true })).toBeHidden();
	await expect(subtitles.getByLabel('Music video credits', { exact: true })).toBeEnabled();
	await subtitles.getByRole('radio', { name: 'Any matching track', exact: true }).check();
	await expect(subtitles.getByRole('textbox', { name: 'Subtitle title contains', exact: true })).toHaveValue('Signs');
	await language.fill('Ga');
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	await subtitles.getByRole('option', { name: 'Irish (ga)', exact: true }).click();
	await expect(language).toHaveValue('Irish (ga)');
	await language.fill('Ga');
	await subtitles.getByRole('option', { name: 'Ga (gaa)', exact: true }).click();
	await expect(language).toHaveValue('Ga (gaa)');
	await language.fill('English');
	await expect(subtitles.getByRole('option', { name: 'English (en)', exact: true })).toBeVisible();
	await language.press('ArrowDown');
	await language.press('Enter');
	await expect(language).toHaveValue('English (en)');
	await language.fill('qzz');
	await language.press('Escape');
	await expect(editor).toBeVisible();
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
	await language.fill('not a language');
	await language.press('Escape');
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	await language.fill('eng');
	await language.press('Escape');
	await subtitles.getByRole('combobox', { name: 'Subtitle title rule', exact: true }).selectOption('any');
	await subtitles.getByRole('combobox', { name: 'Subtitle title rule', exact: true }).selectOption('specific');
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	await subtitles.getByRole('radio', { name: 'Off', exact: true }).check();
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
	await subtitles.getByRole('radio', { name: 'Any matching track', exact: true }).check();
	await expect(subtitles.getByRole('combobox', { name: 'Subtitle title rule', exact: true })).toHaveValue('any');
	await subtitles.getByRole('combobox', { name: 'Subtitle title rule', exact: true }).selectOption('specific');
	await subtitles.getByRole('textbox', { name: 'Subtitle title contains', exact: true }).pressSequentially('Songs & Signs');
	for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
		await page.setViewportSize(viewport);
		expect(await editor.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
	}
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect.poll(async () => (await (await page.request.get('/api/v1/channels')).json()).find((entry: { id: string }) => entry.id === channel.id).subtitlePreferences).toEqual({ policy: 'any', language: 'eng', title: 'Songs & Signs' });
	await editor.getByRole('button', { name: 'Close channel editor', exact: true }).click();
	await expect(editor).toBeHidden();
});

for (const nested of [false, true]) {
	test(`subtitle rules validate and save in ${nested ? 'nested' : 'standalone'} program editors`, async ({ page, documentationServer }) => {
		const { program, template } = await seedSchedule(page, documentationServer.directory);
		if (nested) {
			await page.goto(`/schedules/templates/${template.id}`);
			await page.locator('.template-slot-fields').getByRole('button', { name: /^Edit / }).first().click();
		}
		else {
			await page.goto(`/schedules/programs/${program.id}`);
		}
		const editor = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Close program editor', exact: true }) });
		const disclosure = editor.locator('.program-subtitle-disclosure');
		const trigger = disclosure.getByRole('button', { name: /Audio and subtitles/ });
		if (await trigger.getAttribute('aria-expanded') !== 'true') {
			await trigger.click();
		}
		await expect(disclosure.getByRole('radio', { name: 'Inherit selection', exact: true })).toBeChecked();
		await disclosure.getByRole('combobox', { name: 'Subtitle title rule', exact: true }).selectOption('specific');
		await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
		await disclosure.getByRole('textbox', { name: 'Subtitle title contains', exact: true }).fill('Forced');
		await expect(disclosure.getByRole('combobox', { name: 'Subtitle language', exact: true })).toHaveValue('inherit');
		await disclosure.getByRole('combobox', { name: 'Subtitle language', exact: true }).selectOption('any');
		const credits = disclosure.getByRole('combobox', { name: 'Music video credits', exact: true });
		const creditTemplate = disclosure.getByRole('combobox', { name: 'Credit template', exact: true });
		await expect(credits).toHaveValue('inherit');
		await expect(creditTemplate).toBeHidden();
		await credits.selectOption('on');
		await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
		await creditTemplate.selectOption({ label: 'Music video credits' });
		await page.setViewportSize({ width: 390, height: 844 });
		expect(await editor.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
		await credits.selectOption('off');
		await expect(creditTemplate).toBeHidden();
		await credits.selectOption('on');
		await expect(creditTemplate).not.toHaveValue('');
		await credits.selectOption('inherit');
		await expect(creditTemplate).toBeHidden();
		await editor.getByRole('button', { name: 'Save', exact: true }).click();
		await expect.poll(async () => (await (await page.request.get(`/api/v1/programs/${program.id}`)).json()).config.subtitlePreferences).toEqual({ title: 'Forced', language: null });
	});
}

test('subtitle rules remain usable when language names or credit templates fail to load', async ({ page, documentationServer }) => {
	const { channel } = await seedSchedule(page, documentationServer.directory);
	let release!: () => void;
	const pending = new Promise<void>(resolve => {
		release = resolve;
	});
	await page.route('**/api/v1/credit-templates', async route => {
		await pending;
		await route.fulfill({ status: 503, json: { message: 'Credit templates unavailable' } });
	});
	await page.goto('/channels');
	await page.getByRole('button', { name: 'Edit Moonrise Classics', exact: true }).click();
	const editor = resourceEditor(page, 'channel');
	const subtitles = editor.getByRole('group', { name: 'Subtitles', exact: true });
	await subtitles.getByRole('switch', { name: 'Music video credits', exact: true }).check();
	await expect(subtitles.getByText('Loading credit templates…', { exact: true })).toBeVisible();
	await expect(subtitles.getByRole('combobox', { name: 'Credit template', exact: true })).toBeDisabled();
	release();
	await expect(subtitles.locator('.notice.error')).toBeVisible();
	await subtitles.getByRole('switch', { name: 'Music video credits', exact: true }).uncheck();
	await subtitles.getByRole('radio', { name: 'Any matching track', exact: true }).check();
	// The application is already loaded; only the lazy language inventory now needs JavaScript.
	let releaseLanguage!: () => void;
	const pendingLanguage = new Promise<void>(resolve => {
		releaseLanguage = resolve;
	});
	await page.route('**/assets/*.js', async route => {
		await pendingLanguage;
		await route.abort();
	});
	await subtitles.getByRole('combobox', { name: 'Subtitle language', exact: true }).selectOption('specific');
	const language = subtitles.getByRole('combobox', { name: 'Specific subtitle language', exact: true });
	await expect(subtitles.getByText('Loading language names…', { exact: true })).toBeVisible();
	await language.fill('en');
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	releaseLanguage();
	await expect(subtitles.getByText(/Language names could not load:/)).toBeVisible();
	await language.press('Escape');
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
	await expect(language).toHaveAttribute('aria-invalid', 'false');
	await language.fill('English');
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	await language.fill('fre');
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect.poll(async () => (await (await page.request.get('/api/v1/channels')).json()).find((entry: { id: string }) => entry.id === channel.id).subtitlePreferences.language).toBe('fre');
	await editor.getByRole('button', { name: 'Close channel editor', exact: true }).click();
	await expect(editor).toBeHidden();
});

test('captures the Graphics preset editor', { tag: '@docs-screenshot' }, async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await authenticateAdministrator(page);
	await page.goto('/graphics');
	const example = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Now Playing & Up Next', exact: true }) });
	await expect(example.locator('.graphics-canvas')).toContainText('Mountain Rescue');
	const fadeOut = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Fade out to black', exact: true }) });
	const fadeIn = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Fade in from black', exact: true }) });
	await expect(fadeOut).toContainText(/Use for Segment Leave/u);
	await expect(fadeIn).toContainText(/Use for Segment Enter/u);
	const galleryHeight = await fadeIn.evaluate(card => Math.ceil(card.getBoundingClientRect().bottom + window.scrollY + 24));
	await page.setViewportSize({ width: 1440, height: galleryHeight });
	await expect(fadeIn).toBeInViewport({ ratio: 1 });
	await capture(page, 'graphics-presets.png');
	await page.setViewportSize({ width: 1440, height: 900 });
	await example.getByRole('button', { name: 'Duplicate' }).click();
	const editor = page.getByRole('dialog');
	await editor.getByRole('slider', { name: /Elapsed time/ }).evaluate((slider: HTMLInputElement) => {
		slider.value = '6000';
		slider.dispatchEvent(new Event('input', { bubbles: true }));
	});
	await expect(editor.getByRole('slider', { name: 'Elapsed time (6.0 s)' })).toBeVisible();
	const visibility = editor.getByRole('button', { name: /Visibility of layer \d+ \(Programme Subtitle\)/ });
	await visibility.click();
	await expect(visibility).toHaveAttribute('aria-pressed', 'false');
	await page.mouse.move(1, 1);
	await capture(page, 'graphics-editor.png');

	await editor.getByRole('combobox', { name: 'Visibility', exact: true }).selectOption('slot');
	await editor.getByRole('combobox', { name: 'Reference point' }).selectOption('end');
	const offset = editor.getByLabel('Start before end (ms)');
	await offset.fill('10000');
	await offset.blur();
	await expect(offset).toHaveValue('10000');
	await page.mouse.move(1, 1);
	await captureSection(page, editor.getByRole('group', { name: 'Visibility and timing' }), 'graphics-timing.png');
});

test('captures the Custom Layer editor and catalog with a tested sample', { tag: '@docs-screenshot' }, async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	await page.setViewportSize({ width: 1440, height: 1000 });
	await page.goto('/graphics/custom-layers');
	await page.getByRole('button', { name: 'New Custom Layer' }).click();
	const editor = resourceEditor(page, 'custom layer');
	await editor.getByRole('textbox', { name: 'Name' }).fill('Mountain Resort ID');
	await editor.getByRole('textbox', { name: 'JavaScript' }).fill(`function render(context, response) {
	const label = context.channel.name.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
	return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 68">'
		+ '<rect width="360" height="68" rx="10" fill="#103C36"/>'
		+ '<text x="16" y="46" fill="white" font-size="32">' + label + '</text></svg>';
}`);
	await editor.getByRole('button', { name: 'Test Layer' }).click();
	await expect(editor.getByRole('img', { name: 'Rendered sample of the Custom Layer' })).toBeVisible({ timeout: 15_000 });
	await expect(editor.getByRole('img', { name: 'Rendered sample of the Custom Layer' })).toBeInViewport();
	await capture(page, 'graphics-custom-layer.png');

	await editor.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page.getByRole('region', { name: 'Custom Layers' }).getByText('Custom Layer saved.', { exact: true })).toBeVisible();
	await expect(page).toHaveURL(/\/graphics\/custom-layers\/[\da-f-]{36}$/u);
	await editor.getByRole('button', { name: 'Close Custom Layer', exact: true }).click();
	await expect(page).toHaveURL('/graphics/custom-layers');
	const collection = '/api/v1/graphics/custom-layers';
	const headers = { 'x-moirai-csrf': csrf };
	const weather = await page.request.post(collection, { headers, data: { config: {
		name: 'Summit Conditions', refresh: { mode: 'appearance' }, onFailure: 'last-known',
		endpoint: { url: 'https://weather.example/data', allowLan: false, requiresHeaders: true },
		script: 'function render() { return \'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>\'; }',
	} } });
	expect(weather.ok()).toBe(true);
	await page.reload();
	await expect(editor).toBeHidden();
	const catalog = page.getByRole('region', { name: 'Custom Layers' });
	await expect(catalog.getByRole('img', { name: 'Preview of Mountain Resort ID' })).toBeVisible();
	await expect(catalog.getByRole('button', { name: 'Duplicate Mountain Resort ID' })).toBeVisible();
	await expect(catalog.getByText('Preview unavailable')).toBeVisible();
	await capture(page, 'graphics-custom-layers.png');
});

test('captures weather graphics and Data Sources', { tag: '@docs-screenshot' }, async ({ page }) => {
	await authenticateAdministrator(page);
	await page.route('**/api/v1/data-sources/weather', route => route.fulfill({ json: [
		{ id: 'a51aa656-610e-4920-98ff-22b9edd504aa', name: 'Mountain Resort', type: 'weatherkit', status: 'available' },
		{ id: 'd04092cd-7708-4c68-a03c-f4e7957d62b5', name: 'Regional Forecast', type: 'noaa', status: 'available' },
		{ id: '812ee613-80b5-459e-9519-6ead51fd868f', name: 'Summit Station', type: 'custom', status: 'needs-credentials' },
	] }));
	await page.goto('/settings/data-sources');
	await expect(page.getByRole('button', { name: 'Edit Mountain Resort' })).toBeVisible();
	const viewport = page.viewportSize()!;
	await page.setViewportSize({ ...viewport, height: 1180 });
	await expect(page.getByLabel('Use TheIntroDB.org as a fallback')).toBeChecked();
	await capture(page, 'data-sources-weatherkit.png');
	await page.goto('/graphics');
	const forecast = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Seven-Day Forecast', exact: true }) });
	await forecast.getByRole('button', { name: 'Duplicate' }).click();
	const editor = page.getByRole('dialog');
	await expect(editor.getByLabel('Layout style')).toHaveValue('broadcast');
	await expect(editor.getByLabel('Data source').locator('option:checked')).toHaveText('Sample Weather');
	await expect(editor.locator('.graphics-layer-text')).toContainText('Mountain Resort');
	await editor.locator('.graphics-layer-settings-scroll').evaluate(element => {
		element.scrollTop = 0;
	});
	const attribution = editor.getByRole('group', { name: 'Attribution', exact: true });
	await attribution.scrollIntoViewIfNeeded();
	await expect(attribution.getByRole('checkbox', { name: 'Show attribution logo' })).toBeInViewport();
	await expect(attribution.getByRole('checkbox', { name: 'Show attribution link' })).toBeInViewport();
	await capture(page, 'graphics-weather.png');
});

test('captures and saves advanced channel startup settings', { tag: '@docs-screenshot' }, async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const headers = { 'x-moirai-csrf': csrf };
	const created = await page.request.post('/api/v1/channels', { headers, data: { number: '42', name: 'Harbor Camera' } });
	expect(created.ok()).toBe(true);
	const channel = await created.json();
	const editorPath = `/channels/${channel.id}`;
	await page.goto(editorPath);

	const editor = resourceEditor(page, 'channel');
	const advanced = editor.getByRole('button', { name: 'Advanced', exact: true });
	const slider = editor.getByRole('slider', { name: 'Startup segments', exact: true });
	const save = editor.getByRole('button', { name: 'Save', exact: true });
	const { default: standard, min, max } = CHANNEL_STARTUP_SEGMENTS;
	await advanced.click();
	await expect(slider).toHaveValue(String(standard));
	await captureSection(page, editor.locator('.channel-advanced-disclosure'), 'channel-editor-advanced.png');

	await slider.press('Home');
	await expect(slider).toHaveValue(String(min));
	await slider.press('End');
	await expect(slider).toHaveValue(String(max));
	await editor.getByRole('button', { name: 'Reset', exact: true }).click();
	await editor.getByRole('button', { name: 'Confirm Reset', exact: true }).click();
	await expect(slider).toHaveValue(String(standard));

	await slider.press('ArrowLeft');
	await expect(slider).toHaveValue(String(standard - 1));
	await save.click();
	await expect(editor.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
	const updated = await page.request.patch(`/api/v1${editorPath}`, { headers, data: { group: 'Cameras' } });
	expect(updated.ok()).toBe(true);
	expect((await updated.json()).readySegmentCount).toBe(standard - 1);
	await page.goto(editorPath);
	await expect(slider).toHaveValue(String(standard - 1));
});

test('captures on-screen graphics assignments', { tag: '@docs-screenshot' }, async ({ page }) => {
	const csrf = await authenticateAdministrator(page);
	const created = await page.request.post('/api/v1/channels', {
		headers: { 'x-moirai-csrf': csrf },
		data: { number: '42', name: 'Sample TV' },
	});
	expect(created.ok()).toBe(true);
	const channel = await created.json();
	await page.goto(`/channels/${channel.id}`);
	const editor = page.getByRole('dialog');
	await editor.getByRole('button', { name: /On-screen graphics Show watermarks/ }).click();
	await expect(editor.getByRole('combobox', { name: 'Graphics preset' })).toBeEnabled();
	await page.goto('/filler/pre-rolls/new');
	await editor.getByRole('button', { name: 'On-screen graphics', exact: true }).click();
	const mode = editor.getByRole('combobox', { name: 'Graphics assignment' });
	await expect(mode.getByRole('option', { name: 'Add to inherited graphics' })).toBeEnabled();
	await mode.selectOption('add');
	const preset = editor.getByRole('combobox', { name: 'Graphics preset' });
	await preset.selectOption({ label: 'Animated Corner Bug' });
	await captureSection(page, editor.locator('.graphics-assignment'), 'filler-graphics-assignment.png');
});

test('captures media library server settings', { tag: '@docs-screenshot' }, async ({ page }) => {
	await authenticateAdministrator(page);
	await page.route('**/api/v1/media-servers', (route) => route.fulfill({ json: [{
		id: '11111111-1111-4111-8111-111111111111', provider: 'jellyfin', name: 'Living room',
		baseUrl: 'https://media.example', serverKey: 'jellyfin', serverName: 'Jellyfin',
		clientIdentifier: 'moirai-docs', hasCredential: true, credentialPlaceholder: 'Saved API key',
		createdAt: '2026-01-15T00:00:00.000Z', updatedAt: '2026-01-15T00:00:00.000Z',
		allowInsecureTls: false, playbackReportingEnabled: false, pathReplacements: [],
	}] }));
	await page.goto('/settings/media-servers');
	const panel = page.getByRole('region', { name: 'Media library servers', exact: true });
	await expect(panel.getByText('Living room', { exact: true })).toBeVisible();
	await captureSection(page, page.locator('.settings-page'), 'media-library-servers.png');
	await page.setViewportSize({ width: 1440, height: 1250 });
	await panel.getByRole('button', { name: 'Edit media server Living room', exact: true }).click();
	const serverEditor = resourceEditor(page, 'media server');
	await expect(serverEditor).toBeFocused();
	await captureSection(page, serverEditor, 'media-server-editor.png');
	await serverEditor.getByRole('button', { name: 'Close media server editor', exact: true }).click();
	await expect(serverEditor).toBeHidden();
	await page.unroute('**/api/v1/media-servers');
	await page.route('**/api/v1/media-servers', (route) => route.fulfill({ json: [] }));
	await page.goto('/libraries/new');
	const libraryEditor = resourceEditor(page, 'library');
	await libraryEditor.getByRole('radio', { name: 'Jellyfin', exact: true }).click();
	await libraryEditor.getByLabel('Server name', { exact: true }).fill('Home Jellyfin');
	await libraryEditor.getByLabel('Server address', { exact: true }).fill('https://media.example:8096');
	await captureSection(page, libraryEditor, 'remote-library-create.png');
});
