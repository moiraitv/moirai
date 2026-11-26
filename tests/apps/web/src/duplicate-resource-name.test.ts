import { expect, it } from 'vitest';
import { MAX_CUSTOM_GRAPHICS_NAME_LENGTH } from '@moirai/shared';
import { duplicateResourceName } from '../../../../apps/web/src/duplicate-resource-name';

it('chooses the first available numbered copy using canonical name comparison', () => {
	const names = [{ name: '  scoreBoard COPY  ' }, { name: 'ＳＣＯＲＥＢＯＡＲＤ copy 2' }, { name: 'Scoreboard copy 4' }];
	expect(duplicateResourceName('Scoreboard', names, MAX_CUSTOM_GRAPHICS_NAME_LENGTH)).toBe('Scoreboard copy 3');
});

it('reserves enough room for the suffix without splitting a surrogate pair', () => {
	const limit = MAX_CUSTOM_GRAPHICS_NAME_LENGTH;
	const original = 'a'.repeat(limit - ' copy'.length - 1) + '🎨b';
	const candidate = duplicateResourceName(original, [], limit);
	expect(candidate).toBe('a'.repeat(limit - ' copy'.length - 1) + ' copy');
	const numbered = duplicateResourceName(original, [{ name: candidate }], limit);
	expect(numbered).toHaveLength(limit);
	expect(numbered).toMatch(/ copy 2$/u);
});
