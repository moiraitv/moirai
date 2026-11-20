import { DIRECT_EXTERNAL_RESOLVER_ID, parseExternalMediaUrl, type ExternalMediaSourceType, type GraphicsAssignment, type ProgramConfig, type ProgramCreate } from '@moirai/shared';

/** Validate the source separately from scheduling fields and browser-retained drafts. */
export function externalMediaProgramDraft(
	name: string,
	sourceType: ExternalMediaSourceType,
	duration: number,
	graphicsAssignment: GraphicsAssignment | undefined,
	sourceUrl: string,
	resolverId?: string,
): ProgramCreate {
	const result = parseExternalMediaUrl(sourceUrl.trim(), sourceType);
	if (!result.url) {
		throw new Error(result.error);
	}
	return { name, config: { type: 'external-media', sourceType, graphicsAssignment,
		...(sourceType === 'hls-live' && resolverId && resolverId !== DIRECT_EXTERNAL_RESOLVER_ID ? { resolverId } : {}),
		...(sourceType === 'http-file' ? { durationMs: Math.round(duration * 1_000) } : {}) } };
}

/** Hydrate the independent Program controls without carrying a resolver into other source types. */
export function externalMediaDraftFields(config?: ProgramConfig) {
	const external = config?.type === 'external-media' ? config : undefined;
	return {
		externalSourceType: external?.sourceType ?? 'http-file' as const,
		externalResolverId: external?.resolverId === DIRECT_EXTERNAL_RESOLVER_ID ? '' : external?.resolverId ?? '',
		externalDuration: (external?.durationMs ?? 0) / 1_000,
	};
}
