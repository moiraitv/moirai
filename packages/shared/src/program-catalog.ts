import type { ProgramConfig } from './scheduling.js';
import { orderCatalogNames } from './catalog-sort.js';

/** Page sizes offered by the Programs and Templates catalogs. */
export const catalogPageSizes = [10, 20, 50] as const;
/** Page size used when the catalog URL omits a supported size. */
export const defaultCatalogPageSize = 20;

/** Program type labels shared by search and catalog controls. */
export const programTypes = {
	content: 'Content', similarity: 'Similar Items', theme: 'Theme', sequence: 'Sequence', 'external-media': 'External Media',
} satisfies Record<ProgramConfig['type'], string>;

/** Content definition labels shared by search and catalog controls. */
export const contentSubtypeLabels = {
	query: 'Library Query', ai: 'AI', items: 'Specific Items', groups: 'Specific Groups',
};

/** Labels for supported external inputs. */
export const externalMediaTypes = {
	'http-file': 'HTTP(S) video file', 'rtsp-live': 'RTSP live feed', 'hls-live': 'HTTP(S) live HLS',
};

/** A bounded page and its zero-based slice within the filtered catalog. */
export interface CatalogPage {
	page: number;
	pageSize: number;
	pageCount: number;
	start: number;
	end: number;
	total: number;
}

/** Clamp a positive page to the available results and calculate the corresponding slice. */
export function catalogPageSlice(total: number, requestedPage: number, pageSize: number): CatalogPage {
	const pageCount = Math.max(1, Math.ceil(total / pageSize));
	const page = Math.min(requestedPage, pageCount);
	const start = (page - 1) * pageSize;
	return { page, pageSize, pageCount, start, end: Math.min(start + pageSize, total), total };
}

/** Stable definition fields projected without loading a Program's media or draft settings. */
export interface ProgramCatalogDefinition {
	type: ProgramConfig['type'];
	sourceType: string | null;
	sourceName: string | null;
	theme: string | null;
	stepCount: number | null;
}

/** Lightweight inputs used for global filtering, sorting, and counting. */
export interface ProgramCatalogIndexEntry extends ProgramCatalogDefinition {
	id: string;
	name: string;
	updatedAt: string;
	referenceCount: number;
}

/** Stable controls applied to the complete catalog index. */
export interface ProgramCatalogFilters {
	q?: string | undefined;
	type?: keyof typeof programTypes | undefined;
	subtype?: keyof typeof contentSubtypeLabels | undefined;
	usage?: 'used' | 'unused' | undefined;
	sort?: 'name' | 'name-desc' | 'updated' | 'usage' | undefined;
}

/** Group legacy single selections with their modern collection equivalents. */
export function programContentSubtype(sourceType: string | null): keyof typeof contentSubtypeLabels {
	return sourceType === 'library-query' ? 'query' : sourceType === 'ai' ? 'ai' : ['group', 'group-collection'].includes(sourceType ?? '') ? 'groups' : 'items';
}

/** Project the stable definition fields from an individual Program configuration. */
export function programCatalogDefinition(config: ProgramConfig, sourceName: string | null = null): ProgramCatalogDefinition {
	return {
		type: config.type,
		sourceType: config.type === 'content' ? config.source.type : config.type === 'external-media' ? config.sourceType : null,
		sourceName,
		theme: config.type === 'theme' ? config.theme : null,
		stepCount: config.type === 'sequence' ? config.entries.length : null,
	};
}

/** Describe a Program using its stable definition fields. */
export function programDefinitionLabel(entry: ProgramCatalogDefinition): string {
	switch (entry.type) {
		case 'content': return contentSubtypeLabels[programContentSubtype(entry.sourceType)];
		case 'similarity': return `Based on “${entry.sourceName ?? 'Missing Program'}”`;
		case 'theme': return `Prompt: ${entry.theme ?? ''}`;
		case 'sequence': return `${entry.stepCount} ${entry.stepCount === 1 ? 'Program' : 'Programs'}`;
		case 'external-media': return externalMediaTypes[entry.sourceType as keyof typeof externalMediaTypes] ?? programTypes['external-media'];
	}
}

/** Filter by stable text and authored usage before applying the selected sort. */
export function filterProgramCatalog(entries: ProgramCatalogIndexEntry[], filters: ProgramCatalogFilters): ProgramCatalogIndexEntry[] {
	const search = filters.q?.trim().toLocaleLowerCase('en-US');
	const results = orderCatalogNames(entries.filter(entry => {
		if (filters.type && entry.type !== filters.type) {
			return false;
		}
		if (filters.subtype && (entry.type !== 'content' || programContentSubtype(entry.sourceType) !== filters.subtype)) {
			return false;
		}
		if ((filters.usage === 'used' && !entry.referenceCount) || (filters.usage === 'unused' && entry.referenceCount)) {
			return false;
		}
		return !search || `${entry.name} ${programTypes[entry.type]} ${programDefinitionLabel(entry)}`.toLocaleLowerCase('en-US').includes(search);
	}));
	if (filters.sort === 'name-desc') {
		return results.reverse();
	}
	if (filters.sort === 'updated') {
		return results.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
	}
	if (filters.sort === 'usage') {
		return results.sort((left, right) => right.referenceCount - left.referenceCount);
	}
	return results;
}
