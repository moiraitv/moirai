import type { Locator, Page } from '@playwright/test';

const titleIds = {
	'channel': 'channel-editor-title',
	'program': 'program-editor-title',
	'template': 'template-editor-title',
	'credit template': 'credit-editor-title',
	'guide template': 'guide-template-editor-title',
	'encoding profile': 'encoding-editor-title',
	'external resolver': 'resolver-editor-title',
	'weather source': 'weather-editor-title',
	'custom layer': 'custom-graphics-title',
	'media server': 'media-server-editor-heading',
	'library': 'library-settings-title',
	'graphics preset': 'graphics-editor-title',
	'filler preset': 'mid-roll-preset-title',
} as const;

/** Locate a resource editor by its title association while the draft name changes. */
export function resourceEditor(page: Page, resource: keyof typeof titleIds): Locator {
	return page.getByRole('dialog').and(page.locator(`[aria-labelledby="${titleIds[resource]}"]`));
}
