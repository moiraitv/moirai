import type { ProgramCatalogRow } from '@moirai/shared/api-contracts';

export { externalMediaTypes } from '@moirai/shared';

/** Present stored enum values as readable title-cased labels. */
export function programValueLabel(value: string): string {
	return value.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

/** Describe unavailable indexed items without reporting absence during preview preparation. */
export function programUnavailableTooltip(status: ProgramCatalogRow['status']): string | undefined {
	if (status.previewPending) {
		return undefined;
	}
	const unavailable = status.indexedItemCount - status.availableItemCount;
	return unavailable > 0 ? `${unavailable} unavailable` : undefined;
}
