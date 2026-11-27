/** Page sizes offered by the Programs and Templates catalogs. */
export const catalogPageSizes = [10, 20, 50] as const;

/** Page size used when the catalog URL omits a supported size. */
export const defaultCatalogPageSize = 20;

/** A bounded page and its zero-based slice within the filtered catalog. */
export interface CatalogPage {
	page: number;
	pageSize: number;
	pageCount: number;
	start: number;
	end: number;
	total: number;
}

/** Resolve URL pagination against the number of filtered catalog entries. */
export function catalogPage(total: number, pageQuery: string, sizeQuery: string): CatalogPage {
	const requestedPage = /^\d+$/u.test(pageQuery) ? Number(pageQuery) : 1;
	const pageSize = catalogPageSizes.find(size => String(size) === sizeQuery) ?? defaultCatalogPageSize;
	const pageCount = Math.max(1, Math.ceil(total / pageSize));
	const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, pageCount) : 1;
	const start = (page - 1) * pageSize;
	return { page, pageSize, pageCount, start, end: Math.min(start + pageSize, total), total };
}

/** Keep both ends of the catalog and the current page available in a compact row. */
export function catalogPageNumbers({ page, pageCount }: CatalogPage): number[] {
	if (pageCount <= 4) {
		return Array.from({ length: pageCount }, (_, index) => index + 1);
	}

	const start = Math.min(Math.max(2, page - 1), pageCount - 2);
	return [1, start, start + 1, pageCount];
}
