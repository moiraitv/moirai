import { z } from 'zod';
import { parseExternalMediaUrl } from './external-media-url.js';
import { weatherHeadersSchema } from './weather-sources.js';

/** The shortest, longest, and default intervals for on-air Custom Layers. */
export const customGraphicsInterval = { min: 15, max: 3600, initial: 60 } as const;

/** Maximum name length for new, edited, and duplicated Custom Layers. */
export const MAX_CUSTOM_GRAPHICS_NAME_LENGTH = 120;

/** Validate the single configured destination before any request can be admitted. */
export const customGraphicsEndpointSchema = z.object({
	url: z.string().trim().min(1).max(4096),
	allowLan: z.boolean(),
	requiresHeaders: z.boolean(),
}).strict().superRefine((endpoint, context) => {
	const { url } = parseExternalMediaUrl(endpoint.url, 'http-file');
	if (!url || url.protocol === 'http:' && !endpoint.allowLan) {
		context.addIssue({ code: 'custom', path: ['url'], message: 'Enter an HTTPS URL or explicitly allow an HTTP LAN endpoint.' });
	}
});

/** Portable script and update rules for all placements of one Custom Layer. */
export const customGraphicsConfigSchema = z.object({
	name: z.string().trim().min(1).max(MAX_CUSTOM_GRAPHICS_NAME_LENGTH),
	script: z.string().trim().min(1).max(16_384),
	endpoint: customGraphicsEndpointSchema.nullable(),
	refresh: z.discriminatedUnion('mode', [
		z.object({ mode: z.literal('interval'), seconds: z.number().int().min(customGraphicsInterval.min).max(customGraphicsInterval.max) }).strict(),
		z.object({ mode: z.literal('appearance') }).strict(),
	]),
	onFailure: z.enum(['hide', 'last-known']),
}).strict();

/** Credential values are accepted only when writing or testing a draft. */
export const customGraphicsSaveSchema = z.object({
	config: customGraphicsConfigSchema,
	headers: weatherHeadersSchema.optional().meta({ writeOnly: true }),
}).strict().refine(value => value.config.endpoint !== null || !value.headers || !Object.keys(value.headers).length, {
	path: ['headers'], message: 'Request headers require an endpoint.',
});

/** Redacted references for the preset picker. */
export const customGraphicsSummarySchema = z.object({
	id: z.uuid(), name: z.string(), status: z.enum(['available', 'needs-credentials']),
}).strict();

/** Catalog fields that describe a saved layer without exposing its script or endpoint. */
export const customGraphicsCatalogEntrySchema = customGraphicsSummarySchema.extend({
	hasHttpEndpoint: z.boolean(),
	refresh: customGraphicsConfigSchema.shape.refresh,
	onFailure: customGraphicsConfigSchema.shape.onFailure,
	usedByPresetCount: z.number().int().nonnegative(),
	thumbnail: z.discriminatedUnion('state', [
		z.object({ state: z.literal('missing') }).strict(),
		z.object({ state: z.literal('pending') }).strict(),
		z.object({ state: z.literal('unavailable') }).strict(),
		z.object({ state: z.literal('ready'), revision: z.uuid() }).strict(),
	]),
});

/** Match a test and a first save for the same unsaved editor within a session. */
export const customGraphicsDraftQuerySchema = z.object({ draftId: z.uuid().optional() });

/** Identify the saved thumbnail displayed by a catalog row. */
export const customGraphicsThumbnailQuerySchema = z.object({ revision: z.uuid() });

/** Editor data with credential presence and the portable definition. */
export const customGraphicsDetailSchema = customGraphicsSummarySchema.extend({
	config: customGraphicsConfigSchema,
	hasHeaders: z.boolean(),
});

/** Test a draft using saved headers only when its origin still matches. */
export const customGraphicsTestSchema = customGraphicsSaveSchema.safeExtend({ id: z.uuid().optional() });

/** Configuration shared by every reference to a Custom Layer. */
export type CustomGraphicsConfig = z.infer<typeof customGraphicsConfigSchema>;
/** A definition and optional replacement headers submitted by the editor. */
export type CustomGraphicsSave = z.infer<typeof customGraphicsSaveSchema>;
/** Public picker record for a named Custom Layer. */
export type CustomGraphicsSummary = z.infer<typeof customGraphicsSummarySchema>;
/** Redacted layer settings, usage, and preview state for the management list. */
export type CustomGraphicsCatalogEntry = z.infer<typeof customGraphicsCatalogEntrySchema>;
/** Public fields needed to edit a saved definition. */
export type CustomGraphicsDetail = z.infer<typeof customGraphicsDetailSchema>;
