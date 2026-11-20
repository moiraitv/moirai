import { z } from 'zod';
import { canonicalIdentityKey } from './normalization.js';

/** Stable identity for the built-in pass-through resolver. */
export const DIRECT_EXTERNAL_RESOLVER_ID = '10000000-0000-4000-8000-000000020001';

/** Normalize an exact HTTP origin or a public HTTPS subdomain rule. */
export function normalizeResolverOrigin(value: string): string | null {
	const input = value.trim();
	if (/^https:\/\/\*\.(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/iu.test(input)) {
		return input.toLowerCase();
	}
	if (!/^https?:\/\/(?:\[[a-f\d:]+\]|[a-z\d.-]+)(?::\d+)?\/?$/iu.test(input)) {
		return null;
	}
	try {
		return new URL(input).origin;
	}
	catch {
		return null;
	}
}

/** Canonical public and LAN egress configuration for authored resolvers. */
const resolverOriginsSchema = z.array(z.string().max(300)).max(16).transform((values, ctx) => {
	const origins = values.map(normalizeResolverOrigin);
	if (origins.some(origin => origin === null)) {
		ctx.addIssue({ code: 'custom', message: 'Enter HTTP(S) origins or public HTTPS subdomain rules' });
		return z.NEVER;
	}
	return [...new Set(origins as string[])].sort();
});

/** Editable configuration persisted for a custom resolver. */
export const externalResolverCreateSchema = z.object({
	name: z.string().trim().min(1).max(120).refine(name => canonicalIdentityKey(name) !== 'direct url', 'Direct URL is reserved for the built-in resolver'),
	script: z.string().trim().min(1).max(16_384),
	enabled: z.boolean(),
	publicOrigins: resolverOriginsSchema,
	lanOrigins: resolverOriginsSchema.refine(
		origins => origins.every(origin => !origin.includes('*')),
		'LAN access requires exact origins',
	),
}).strict();
/** Custom resolver configuration. */
export type ExternalResolverCreate = z.infer<typeof externalResolverCreateSchema>;

/** Lightweight record for pickers and management lists. */
export const externalResolverSummarySchema = z.object({
	id: z.uuid(), name: z.string(), enabled: z.boolean(), isBuiltin: z.boolean(),
});
/** Lightweight resolver metadata. */
export type ExternalResolverSummary = z.infer<typeof externalResolverSummarySchema>;

/** Editable details fetched only by the management view. */
export const externalResolverSchema = externalResolverSummarySchema.extend({
	script: z.string(), publicOrigins: z.array(z.string()), lanOrigins: z.array(z.string()),
});
/** Stored resolver paired with its identity and capabilities. */
export type ExternalResolver = z.infer<typeof externalResolverSchema>;

/** The one built-in choice is a constant so legacy databases need no backfill. */
export const DIRECT_EXTERNAL_RESOLVER: ExternalResolver = {
	id: DIRECT_EXTERNAL_RESOLVER_ID, name: 'Direct URL', enabled: true, isBuiltin: true,
	script: 'function resolve(inputUrl) { return { url: inputUrl }; }', publicOrigins: [], lanOrigins: [],
};

/** Validate a draft through the same execution and HLS transport as playback. */
export const externalResolverTestSchema = z.object({
	resolver: externalResolverCreateSchema, inputUrl: z.string().trim().min(1).max(4096),
}).strict();

/** Return only the manifest origin and expiry, which omit signed path and query components. */
export const externalResolverTestResultSchema = z.object({
	origin: z.string(), expiresAt: z.number().int().positive().nullable(),
});
/** Sanitized successful draft test. */
export type ExternalResolverTestResult = z.infer<typeof externalResolverTestResultSchema>;
