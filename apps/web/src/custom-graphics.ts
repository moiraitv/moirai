import type { CustomGraphicsCatalogEntry, CustomGraphicsDetail, CustomGraphicsLayoutPreview, CustomGraphicsSave, CustomGraphicsSummary } from '@moirai/shared';
import { request } from './api';

/** Management collection shared by the Custom Layers tab and the preset picker. */
const collection = '/api/v1/graphics/custom-layers';

/** Refresh metadata while a saved Custom Layer thumbnail is being prepared. */
export const customGraphicsThumbnailPollMs = 1_250;

/** A runnable example that does not require a data source. */
export const customGraphicsStarter = `function render(context, response) {
	return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 96">'
		+ '<rect width="480" height="96" rx="12" fill="#103C36"/>'
		+ '<text x="28" y="62" font-family="sans-serif" font-size="40" fill="#FFFFFF">Custom graphic</text>'
		+ '</svg>';
}`;

/** Read safe summaries without downloading scripts or private headers. */
export function listCustomGraphics(): Promise<CustomGraphicsSummary[]> {
	return request(collection);
}

/** Read usable settings, preset counts, and preview states for the Custom Layers tab. */
export function listCustomGraphicsCatalog(signal: AbortSignal): Promise<CustomGraphicsCatalogEntry[]> {
	return request(collection + '/catalog', { signal });
}

/** Request pixels for the exact preview revision displayed in the catalog. */
export function customGraphicsThumbnailUrl(id: string, revision: string): string {
	return collection + '/' + encodeURIComponent(id) + '/thumbnail?' + new URLSearchParams({ revision });
}

/** Read one editable definition. */
export function getCustomGraphics(id: string, signal?: AbortSignal): Promise<CustomGraphicsDetail> {
	return request(collection + '/' + encodeURIComponent(id), signal ? { signal } : undefined);
}

/** Save a new or existing definition with optional replacement headers. */
export function saveCustomGraphics(draft: CustomGraphicsSave, id: string | undefined, draftId: string): Promise<CustomGraphicsDetail> {
	const url = id ? collection + '/' + encodeURIComponent(id) : collection + '?' + new URLSearchParams({ draftId });
	return request(url, { method: id ? 'PUT' : 'POST', body: JSON.stringify(draft) });
}

/** Remove an unused saved definition. */
export function deleteCustomGraphics(id: string): Promise<void> {
	return request(collection + '/' + encodeURIComponent(id), { method: 'DELETE' });
}

/** Render an unsaved draft to pixels with a cancellable request. */
export function testCustomGraphics(draft: CustomGraphicsSave, id: string | undefined, draftId: string, signal: AbortSignal): Promise<Blob> {
	const url = collection + '/test' + (id ? '' : '?' + new URLSearchParams({ draftId }));
	return request(url, { method: 'POST', body: JSON.stringify({ ...draft, id }), signal }, response => response.blob());
}

/** Render a saved layer to transparent pixels sized for one layout placement. */
export function previewCustomGraphicsLayout(id: string, placement: CustomGraphicsLayoutPreview, signal: AbortSignal): Promise<Blob> {
	return request(collection + '/' + encodeURIComponent(id) + '/layout-preview', { method: 'POST', body: JSON.stringify(placement), signal }, response => response.blob());
}
