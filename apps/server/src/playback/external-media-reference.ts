import { createHmac } from 'node:crypto';
import type { ExternalMediaSourceType } from '@moirai/shared';
import { signMediaStream, verifyMediaStream } from '../media-servers/stream-url.js';

/** Internal external source endpoint, bound to one worker item or a temporary probe. */
export const EXTERNAL_MEDIA_WORKER_PREFIX = '/api/v1/internal/external-media';

/** Identify the configured file without publishing its address or a guessable address hash. */
export function externalFileRevision(secret: string, source: string | null): string {
	return createHmac('sha256', secret).update(JSON.stringify(['external-file', source])).digest('base64url');
}

/** Separate revision-bound file capabilities from existing unversioned probe and live capabilities. */
function externalSignatureScope(type: ExternalMediaSourceType, itemId: string, revision?: string): string {
	return revision ? JSON.stringify([type, itemId, revision]) : `${type}:${itemId}`;
}

/** Recover the materialized segment identity from one published external item. */
export function externalPlayoutSegmentId(itemId: string): string | undefined {
	return /^external:([\da-f-]{36}):\d{4}-\d{2}-\d{2}$/u.exec(itemId)?.[1];
}

/** Bind a capability to the program, source format, attempted item, and expiry. */
export function externalMediaWorkerUrl(
	origin: string,
	secret: string,
	programId: string,
	sourceType: ExternalMediaSourceType,
	itemId: string,
	expiresAt: number,
	revision?: string,
): string {
	const sig = signMediaStream(secret, expiresAt, `external:${programId}`, externalSignatureScope(sourceType, itemId, revision));
	const query = new URLSearchParams({ program: programId, type: sourceType, item: itemId, exp: String(expiresAt), sig });
	if (revision) {
		query.set('rev', revision);
	}
	const path = sourceType === 'hls-live' ? 'index.m3u8' : sourceType === 'rtsp-live' ? 'resolve' : 'file';
	return `${origin}${EXTERNAL_MEDIA_WORKER_PREFIX}/${path}?${query}`;
}

/** Authenticate one scoped external media request. */
export function verifyExternalMediaWorkerUrl(secret: string, programId: string, sourceType: ExternalMediaSourceType, itemId: string, expiresAt: number, sig: string, revision?: string): boolean {
	return verifyMediaStream(secret, expiresAt, `external:${programId}`, externalSignatureScope(sourceType, itemId, revision), sig);
}
