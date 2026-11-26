import type { CustomGraphicsDetail, CustomGraphicsLayoutPreview, CustomGraphicsSave, CustomGraphicsSummary } from '@moirai/shared';
import { request } from './api';

/** Management collection shared by the Custom Layers tab and the preset picker. */
const collection = '/api/v1/graphics/custom-layers';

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

/** Read one editable definition. */
export function getCustomGraphics(id: string, signal?: AbortSignal): Promise<CustomGraphicsDetail> {
	return request(collection + '/' + encodeURIComponent(id), signal ? { signal } : undefined);
}

/** Save a new or existing definition with optional replacement headers. */
export function saveCustomGraphics(draft: CustomGraphicsSave, id?: string): Promise<CustomGraphicsDetail> {
	return request(id ? collection + '/' + encodeURIComponent(id) : collection, { method: id ? 'PUT' : 'POST', body: JSON.stringify(draft) });
}

/** Remove an unused saved definition. */
export function deleteCustomGraphics(id: string): Promise<void> {
	return request(collection + '/' + encodeURIComponent(id), { method: 'DELETE' });
}

/** Render an unsaved draft to pixels with a cancellable request. */
export function testCustomGraphics(draft: CustomGraphicsSave, id: string | undefined, signal: AbortSignal): Promise<Blob> {
	return request(collection + '/test', { method: 'POST', body: JSON.stringify({ ...draft, id }), signal }, response => response.blob());
}

/** Render a saved layer to transparent pixels sized for one layout placement. */
export function previewCustomGraphicsLayout(id: string, placement: CustomGraphicsLayoutPreview, signal: AbortSignal): Promise<Blob> {
	return request(collection + '/' + encodeURIComponent(id) + '/layout-preview', { method: 'POST', body: JSON.stringify(placement), signal }, response => response.blob());
}
