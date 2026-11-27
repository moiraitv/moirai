import { catalogPageSizes, catalogPageSlice, defaultCatalogPageSize, type CatalogPage } from '@moirai/shared';

export { catalogPageSizes, defaultCatalogPageSize, type CatalogPage } from '@moirai/shared';

/** Read the requested page and a supported page size from scalar URL controls. */
export function catalogPageRequest(pageQuery: string, sizeQuery: string) {
	const requestedPage = /^\d+$/u.test(pageQuery) ? Number(pageQuery) : 1;
	const pageSize = catalogPageSizes.find(size => String(size) === sizeQuery) ?? defaultCatalogPageSize;
	const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
	return { page, pageSize };
}

/** Resolve URL pagination against the number of filtered catalog entries. */
export function catalogPage(total: number, pageQuery: string, sizeQuery: string): CatalogPage {
	const { page, pageSize } = catalogPageRequest(pageQuery, sizeQuery);
	return catalogPageSlice(total, page, pageSize);
}

/** Keep both ends of the catalog and the current page available in a compact row. */
export function catalogPageNumbers({ page, pageCount }: CatalogPage): number[] {
	if (pageCount <= 4) {
		return Array.from({ length: pageCount }, (_, index) => index + 1);
	}

	const start = Math.min(Math.max(2, page - 1), pageCount - 2);
	return [1, start, start + 1, pageCount];
}
