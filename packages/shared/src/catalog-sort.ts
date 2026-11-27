/** Preserve an authored key or remove punctuation and a leading article from a fallback sort key. */
export function catalogSortTitle(title: string, authoredSortTitle?: string | null): string {
	if (authoredSortTitle !== undefined && authoredSortTitle !== null) {
		return authoredSortTitle;
	}

	const normalized = title
		.replace(/[\p{Punctuation}\p{Symbol}]+/gu, '')
		.trim()
		.replace(/\s+/g, ' ');
	const match = normalized.match(/^(A|An|The)\s+(.+)$/iu);
	return match?.[2] ?? normalized;
}

/** Preserve the catalog's English, case-insensitive ordering without rebuilding collators. */
const catalogNameCollator = new Intl.Collator('en-US', { sensitivity: 'base' });

/** Normalize each authored name once and return a sorted copy retaining resource identity. */
export function orderCatalogNames<T extends { name: string }>(values: readonly T[]): T[] {
	return values.map(value => ({ value, key: catalogSortTitle(value.name) }))
		.sort((left, right) => catalogNameCollator.compare(left.key, right.key))
		.map(entry => entry.value);
}
