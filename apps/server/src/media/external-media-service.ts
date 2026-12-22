import type { FastifyBaseLogger } from 'fastify';
import { ExternalSourceMonitor, ProviderAvailability } from './external-source-health.js';
import { createHmac, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, isIPv6 } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { promisify } from 'node:util';
import { DIRECT_EXTERNAL_RESOLVER_ID, MAX_MEDIA_DURATION_MILLISECONDS, type ExternalMediaSourceType, type ExternalResolverCreate } from '@moirai/shared';
import type { RtspGraphicsLayer } from '../graphics/rtsp-playout.js';
import { externalFileRevision, externalMediaWorkerUrl, EXTERNAL_MEDIA_WORKER_PREFIX } from '../playback/external-media-reference.js';
import type { Repository } from '../repository/index.js';
import { externalHttpMediaInput, externalMediaAddresses, externalMediaUrl, pinnedExternalLookup } from './external-media-url.js';
import { externalPlaylistText, openExternalMedia } from './external-media-http.js';
import { rewriteExternalHls } from './external-hls.js';
import { ExternalResolverExecutionError, ExternalResolverRuntime, resolverAllowedOrigin } from './external-resolver-runtime.js';
import { ResolvedHlsSession, type ResolvedHlsTarget } from './resolved-hls-session.js';
import { redactPlaybackDiagnostic } from '../playback/diagnostic-process.js';
import { RtspProbeHints } from './rtsp-probe-hints.js';
import { IdleExternalProbes } from './idle-external-probes.js';
import { displayedVideoGeometry, VIDEO_GEOMETRY_PROBE_ENTRIES, type DisplayedVideoGeometry, type VideoGeometryTrack } from './video-geometry.js';
import { ExternalHlsResources, HLS_RESOURCE_TTL_MS, type ExternalHlsFeed, type ExternalHlsResource } from './external-hls-resources.js';

/** A private address scoped to one duration probe. */
interface DurationProbe {
	url: URL;
	expires: number;
}

/** Geometry measured through the signed HTTP transport, with a bounded revisit time. */
interface HttpGraphicsGeometry {
	type: 'http-file' | 'hls-live';
	geometry: DisplayedVideoGeometry | undefined;
	revisitAt: number;
}

/** Bound one probe including subprocess startup, network, probing, and output collection. */
const PROBE_TIMEOUT_MS = 10_000;
/** Limit concurrent health and duration probes independently of HLS leases. */
const MAX_PROBES = 2;
/** Bound reads from the preceding keyframe while leaving room in the probe output buffer. */
const FILE_RECOVERY_PACKETS = 512;
/** Limit retained geometry for saved external Programs. */
const MAX_HTTP_GRAPHICS_GEOMETRIES = 256;
/** Refresh known HTTP stream sizes during idle time. */
const HTTP_GEOMETRY_REFRESH_MS = 10 * 60_000;
/** Avoid probing an unavailable source continuously during playout reconciliation. */
const HTTP_GEOMETRY_RETRY_MS = 60_000;
/** Bound cached scripted resolutions across Programs even when channel schedules change. */
const MAX_RESOLVED_HLS_PROGRAMS = 256;
/** Bound scripted rendition paths and editor verification of nested playlists. */
const MAX_RESOLVED_HLS_DEPTH = 8;
/** FFprobe metadata fields required by the pinned worker's native hint contract. */
const RTSP_HINT_ENTRIES = 'format=format_name:stream=codec_type,index,codec_name,width,height,pix_fmt,r_frame_rate,profile,field_order,'
	+ 'sample_aspect_ratio,display_aspect_ratio,color_range,color_space,color_transfer,color_primaries,channels:stream_side_data=side_data_type,rotation,dv_profile';
/** Resolve a bounded ffprobe invocation without retaining its diagnostic output. */
const runProbe = promisify(execFile);

/**
 * Own the private external-media transport and probe admission. Source addresses only enter
 * playback through this service and playlist children are addressed by short-lived opaque IDs.
 */
export class ExternalMediaService {
	origin = '';
	readonly health: ExternalSourceMonitor;
	/** Demand comes from viewers of a published airing, never from graphics or catalog reads. */
	watched: (programId: string, segmentId?: string) => boolean = () => false;
	/** One interruptible background admission queue for external source metadata. */
	readonly idleProbes = new IdleExternalProbes(() => this.probes < MAX_PROBES);
	/** Persist RTSP topology without adding metadata collection to a tune. */
	readonly rtspHints: RtspProbeHints;
	/** Decorations authored on a dynamic item must be returned in the worker callback. */
	rtspGraphics: (itemId: string, startedAt: number, revision?: string, finishedAt?: number) => RtspGraphicsLayer[] | undefined = () => undefined;
	private readonly resources = new ExternalHlsResources();
	private readonly resolverRuntime = new ExternalResolverRuntime();
	private readonly resolved = new Map<string, ResolvedHlsSession>();
	private readonly durationProbes = new Map<string, DurationProbe>();
	private readonly httpGraphicsGeometries = new Map<string, HttpGraphicsGeometry>();
	private probes = 0;

	constructor(
		private readonly repository: Repository,
		readonly secret: string,
		private readonly ffprobePath: string,
		logger?: FastifyBaseLogger,
	) {
		this.health = new ExternalSourceMonitor(repository.externalResolvers, logger);
		this.rtspHints = new RtspProbeHints(
			repository.rtspProbeHints,
			secret,
			(url, signal) => this.rtspSource(url, signal),
			(signal, collect) => this.collectRtspHint(signal, collect),
			this.idleProbes,
		);
	}

	/** Load the source for a saved Program without falling through across source formats. */
	async source(programId: string, sourceType: ExternalMediaSourceType): Promise<URL | null> {
		const raw = await this.repository.externalMediaSource(programId, sourceType);
		return raw ? externalMediaUrl(raw, sourceType) : null;
	}

	/** Read source dimensions immediately, queueing an optional probe on a miss. */
	graphicsGeometry(programId: string, type: ExternalMediaSourceType): DisplayedVideoGeometry | undefined {
		if (type === 'rtsp-live') {
			return this.rtspHints.graphicsGeometry(programId);
		}
		const cached = this.httpGraphicsGeometries.get(programId);
		if (this.origin && (cached?.type !== type || cached.revisitAt <= Date.now())) {
			this.idleProbes.enqueue(`http:${programId}`, signal => this.collectHttpGeometry(programId, type, signal), true);
		}
		return cached?.type === type ? cached.geometry : undefined;
	}

	/** Cancel pending reads and discard dimensions when a saved source changes. */
	invalidateGraphicsGeometry(programId: string): void {
		this.httpGraphicsGeometries.delete(programId);
		this.idleProbes.cancel(`http:${programId}`);
	}

	/** Serve the signed root, using the existing direct path when no custom resolver is assigned. */
	async hlsPlaylist(programId: string, feed: ExternalHlsFeed, signal: AbortSignal): Promise<string | null> {
		const source = this.hlsSource(programId);
		if (!source) {
			return null;
		}
		if (source instanceof URL) {
			return this.playlist(source, source.origin, feed, signal);
		}
		return this.resolvedPlaylist({ ...feed, resolver: source }, signal);
	}

	/** Check before launching the worker, including a warm tune that bypasses the root playlist. */
	async tune(programId: string, preflight = false): Promise<boolean> {
		try {
			// Only a cached resolver can hold a warm rendition. Direct feeds need no extra lookup.
			if (!preflight && !this.resolved.has(programId)) {
				return true;
			}
			const source = this.hlsSource(programId);
			if (source instanceof ResolvedHlsSession) {
				await source.checkAvailability();
			}
			return Boolean(source);
		}
		catch {
			// Inconclusive hooks resolve normally unless the provider previously confirmed an outage.
			return false;
		}
	}

	/** Reuse one resolution and provider decision across viewers of the same Program. */
	private hlsSource(programId: string): URL | ResolvedHlsSession | null {
		const active = this.resolved.get(programId);
		if (active) {
			return active;
		}

		const saved = this.repository.externalResolvers.hlsSource(programId);
		if (!saved?.url) {
			return null;
		}
		const url = externalMediaUrl(saved.url, 'hls-live');
		if (!saved.resolverId || saved.resolverId === DIRECT_EXTERNAL_RESOLVER_ID) {
			return url;
		}
		if (!saved.resolver?.enabled) {
			throw new ExternalResolverExecutionError('The external resolver is unavailable or disabled');
		}

		const cutoff = Date.now() - HLS_RESOURCE_TTL_MS;
		for (const [id, session] of this.resolved) {
			if (session.lastAccessedAt < cutoff) {
				session.close();
				this.resolved.delete(id);
			}
		}
		if (this.resolved.size >= MAX_RESOLVED_HLS_PROGRAMS) {
			throw new ExternalResolverExecutionError('Resolved HLS capacity is busy');
		}
		const watched = (segmentId?: string) => this.watched(programId, segmentId);
		const availability = new ProviderAvailability(programId, saved, this.health, this.resolverRuntime, watched);
		const resolver = new ResolvedHlsSession(saved.resolverId, url, saved.resolver, this.resolverRuntime, availability);
		this.resolved.set(programId, resolver);
		return resolver;
	}

	/** Stop old script revisions immediately after their durable configuration changes. */
	invalidateResolverProgram(programId: string): void {
		this.health.forget(programId);
		this.resolved.get(programId)?.close();
		this.resolved.delete(programId);
		this.invalidateGraphicsGeometry(programId);
	}

	/** Keep issued rendition URLs usable after unrelated edits to the Program. */
	reconcileResolverProgram(programId: string): void {
		const session = this.resolved.get(programId);
		if (!session) {
			this.health.forget(programId);
		}
		else {
			const saved = this.repository.externalResolvers.hlsSource(programId);
			if (!session.matchesSource(saved?.url, saved?.resolverId) || !session.matchesSettings(saved?.resolver ?? null)) {
				this.invalidateResolverProgram(programId);
			}
		}
	}

	/** Revoke old execution settings after an edit while preserving sessions on a rename. */
	reconcileResolver(resolverId: string): void {
		let settings: ReturnType<Repository['externalResolvers']['get']> | undefined;
		for (const [id, session] of this.resolved) {
			if (session.resolverId === resolverId) {
				if (settings === undefined) {
					settings = this.repository.externalResolvers.get(resolverId);
				}
				if (!session.matchesSettings(settings)) {
					this.invalidateResolverProgram(id);
				}
			}
		}
	}

	/** Release cached authority and stop helpers when playback services close. */
	closeResolvers(): void {
		this.resolverRuntime.close();
		for (const id of this.resolved.keys()) {
			this.invalidateResolverProgram(id);
		}
	}

	/** Validate a draft manifest through the same sandbox and upstream origin policy as playback. */
	async testResolver(resolver: ExternalResolverCreate, input: URL, signal: AbortSignal) {
		const result = await this.resolverRuntime.run(resolver, input, true, signal);
		const request = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
		let playlistUrl = result.url;
		for (let depth = 0; depth <= MAX_RESOLVED_HLS_DEPTH; depth += 1) {
			const { response, url } = await openExternalMedia(playlistUrl, resolverAllowedOrigin(playlistUrl, resolver), request);
			try {
				if (response.statusCode !== 200) {
					throw new Error('Source playlist could not be read');
				}
				let rendition: URL | undefined;
				rewriteExternalHls(await externalPlaylistText(response), url, (target, kind) => {
					resolverAllowedOrigin(target, resolver);
					if (kind === 'playlist') {
						rendition ??= target;
					}
					return target.href;
				});
				if (!rendition) {
					return { origin: result.url.origin, expiresAt: result.expiresAt };
				}
				playlistUrl = rendition;
			}
			finally {
				response.destroy();
			}
		}
		throw new Error('The HLS source has too many nested playlists');
	}

	/** Pin the RTSP control connection to a reachable peer when DNS offers multiple addresses. */
	async rtspSource(url: URL, signal: AbortSignal): Promise<string> {
		const addresses = await externalMediaAddresses(url, true, signal);
		signal.throwIfAborted();
		let address = addresses[0]!.address;
		if (addresses.length > 1) {
			const defaultPort = url.protocol === 'rtsps:' ? 322 : 554;
			const socket = createConnection({ host: url.hostname, port: Number(url.port || defaultPort),
				autoSelectFamily: true, lookup: pinnedExternalLookup(addresses), signal });
			try {
				await once(socket, 'connect');
				address = socket.remoteAddress!;
			}
			finally {
				socket.destroy();
			}
		}

		const target = new URL(url);
		target.hostname = isIPv6(address) ? `[${address}]` : address;
		return target.href;
	}

	/** Renew a regularly refreshed rendition within the parent capability's lifetime. */
	resource(id: string): ExternalHlsResource | null {
		return this.resources.get(id);
	}

	/** Read an address only while its signed duration probe remains valid. */
	probeSource(id: string): URL | undefined {
		const probe = this.durationProbes.get(id);
		return probe && probe.expires > Date.now() ? probe.url : undefined;
	}

	/** Publish a standard live playlist only after every media and rendition URL is admitted. */
	async playlist(url: URL, allowedOrigin: string | null, feed: ExternalHlsFeed, signal: AbortSignal): Promise<string> {
		const request = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
		const { url: base, response, privateOrigin } = await openExternalMedia(url, allowedOrigin, request);
		try {
			if (response.statusCode !== 200) {
				throw new Error('Source playlist could not be read');
			}
			return this.publishPlaylist(await externalPlaylistText(response), base, privateOrigin, feed, request);
		}
		finally {
			response.destroy();
		}
	}

	/** Dispatch a playlist resource through its original direct or scripted path. */
	resourcePlaylist(resource: ExternalHlsResource, signal: AbortSignal): Promise<string> {
		return resource.feed.resolver
			? this.resolvedPlaylist(resource.feed, signal, resource.resolved)
			: this.playlist(resource.url, resource.allowedOrigin, resource.feed, signal);
	}

	/** Resolve the latest playlist before rewriting its relative links. */
	private async resolvedPlaylist(feed: ExternalHlsFeed, signal: AbortSignal, target?: ResolvedHlsTarget): Promise<string> {
		const manifest = await feed.resolver!.playlist(target, signal, feed.segmentId);
		return this.publishPlaylist(
			manifest.text,
			manifest.url,
			manifest.privateOrigin,
			feed,
			signal,
			{ parent: target?.path ?? [], generation: manifest.generation },
		);
	}

	/** Issue a complete manifest with opaque segment capabilities and stable scripted rendition URLs. */
	private publishPlaylist(
		text: string,
		base: URL,
		privateOrigin: string | null,
		feed: ExternalHlsFeed,
		signal: AbortSignal,
		resolved?: { parent: string[]; generation: number },
	): string {
		const validUntil = Math.min(feed.expires, Date.now() + HLS_RESOURCE_TTL_MS);
		const batch = new Map<string, ExternalHlsResource>();
		const playlist = rewriteExternalHls(text, base, (target, kind, fallbackSuffix, identity) => {
			const path = resolved ? [...resolved.parent, identity] : undefined;
			if (path && path.length > MAX_RESOLVED_HLS_DEPTH) {
				throw new Error('The HLS source has too many nested playlists');
			}
			const allowedOrigin = feed.resolver ? feed.resolver.allow(target) : privateOrigin;
			const key = path ? ['external-hls-resolved', feed.scope, kind, path, kind === 'segment' ? target.href : null]
				: ['external-hls', feed.scope, privateOrigin, kind, target.href];
			const id = createHmac('sha256', this.secret).update(JSON.stringify(key)).digest('base64url');
			const previous = batch.get(id);
			if (previous && previous.url.href !== target.href) {
				throw new Error('The HLS rendition is ambiguous');
			}
			batch.set(id, { url: target, allowedOrigin, feed, kind, validUntil,
				...(path ? { resolved: { path, url: target, generation: resolved!.generation } } : {}) });
			const suffix = kind === 'playlist' ? '.m3u8'
				: /\.(?:web)?vtt$/iu.test(target.pathname) ? '.vtt'
					: /\.(?:m4s|mp4|m4a|ts|aac|mp3|ac3|eac3|ec3)$/iu.exec(target.pathname)?.[0] ?? fallbackSuffix;
			return `${this.origin}${EXTERNAL_MEDIA_WORKER_PREFIX}/resource/${id}${suffix}`;
		});
		signal.throwIfAborted();
		this.resources.publish(feed, batch);
		return playlist;
	}

	/** Resolve a checked file or HLS segment while preserving upstream range semantics. */
	async media(url: URL, allowedOrigin: string | null, signal: AbortSignal, range?: string, resource?: ExternalHlsResource): Promise<IncomingMessage> {
		if (resource?.resolved && resource.feed.resolver) {
			return resource.feed.resolver.media(resource.resolved, signal, range);
		}
		const { response } = await openExternalMedia(url, allowedOrigin, signal, range);
		return response;
	}

	/** Probe a finite source through the same restricted transport used during playback. */
	async duration(url: URL, signal: AbortSignal): Promise<number> {
		if (this.probes >= MAX_PROBES) {
			throw new Error('External source probes are busy');
		}
		const id = randomUUID();
		const expires = Date.now() + PROBE_TIMEOUT_MS;
		const uri = externalMediaWorkerUrl(this.origin, this.secret, id, 'http-file', 'probe', expires);
		this.durationProbes.set(id, { url, expires });
		this.probes += 1;
		try {
			const { format, streams } = await this.probe(uri, externalHttpMediaInput('http-file'), ['-show_entries', 'format=duration:stream=codec_type'], signal);
			const durationMs = Math.round(Number(format?.duration) * 1_000);
			if (!streams?.some(stream => stream.codec_type === 'video') || !Number.isSafeInteger(durationMs)
				|| durationMs < 1 || durationMs > MAX_MEDIA_DURATION_MILLISECONDS) {
				throw new Error('Could not detect a supported video duration');
			}
			return durationMs;
		}
		finally {
			this.durationProbes.delete(id);
			this.probes -= 1;
			this.idleProbes.kick();
		}
	}

	/** Verify that the current source is delivering video packets before restarting a worker. */
	async healthy(programId: string, type: ExternalMediaSourceType, signal: AbortSignal, position = 0): Promise<boolean> {
		if (signal.aborted || this.probes >= MAX_PROBES) {
			return false;
		}
		const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
		this.probes += 1;
		try {
			// Ask the provider before admitting any media access for a failed camera.
			const uri = await this.recoveryInput(programId, type, probeSignal);
			if (!uri || probeSignal.aborted) {
				return false;
			}
			const input = type === 'rtsp-live' ? ['-timeout', '5000000', '-protocol_whitelist', 'rtp,rtsp,udp,tcp,tls,crypto']
				: externalHttpMediaInput(type);
			if (type === 'http-file') {
				// FFprobe can seek back to a keyframe even beyond EOF. Require video at the
				// scheduled offset, accounting for the container's timestamp origin.
				const { packets, format } = await this.probe(uri, input, [
					'-read_intervals', `${position}%+#${FILE_RECOVERY_PACKETS}`, '-select_streams', 'v:0',
					'-show_entries', 'packet=pts_time,duration_time:format=start_time',
				], probeSignal);
				const target = position + Number(format?.start_time ?? 0);
				return !probeSignal.aborted && Boolean(packets?.some(packet => {
					const pts = Number(packet.pts_time);
					return pts >= target || pts + Number(packet.duration_time) > target;
				}));
			}

			const { streams } = await this.probe(uri, input, ['-count_packets', '-read_intervals', '%+#1',
				'-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets'], probeSignal);
			return !probeSignal.aborted && Boolean(streams?.some(stream => Number(stream.nb_read_packets) > 0));
		}
		catch {
			return false;
		}
		finally {
			this.probes -= 1;
			this.idleProbes.kick();
		}
	}

	/** Reuse the existing source lookup and bind file recovery to the exact saved address. */
	private async recoveryInput(programId: string, type: ExternalMediaSourceType, signal: AbortSignal): Promise<string | null> {
		let revision: string | undefined;
		if (type === 'hls-live') {
			const source = this.hlsSource(programId);
			if (!source) {
				return null;
			}
			if (source instanceof ResolvedHlsSession) {
				await source.checkAvailability();
			}
		}
		else {
			const url = await this.source(programId, type);
			if (!url) {
				return null;
			}
			if (type === 'rtsp-live') {
				return this.rtspSource(url, signal);
			}
			revision = externalFileRevision(this.secret, url.href);
		}
		return externalMediaWorkerUrl(this.origin, this.secret, programId, type, 'health', Date.now() + PROBE_TIMEOUT_MS, revision);
	}

	/** Measure the first video stream over the same private transport the worker uses. */
	private async collectHttpGeometry(programId: string, type: HttpGraphicsGeometry['type'], signal: AbortSignal): Promise<void> {
		const budget = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
		this.probes += 1;
		let geometry: DisplayedVideoGeometry | undefined;
		try {
			const source = type === 'http-file' ? await this.source(programId, type) : undefined;
			if (type === 'hls-live' || source) {
				const revision = source ? externalFileRevision(this.secret, source.href) : undefined;
				const uri = externalMediaWorkerUrl(this.origin, this.secret, programId, type, 'graphics-probe', Date.now() + PROBE_TIMEOUT_MS, revision);
				const output = ['-select_streams', 'v:0', '-show_entries', VIDEO_GEOMETRY_PROBE_ENTRIES];
				const { streams } = await this.probe(uri, externalHttpMediaInput(type), output, budget);
				geometry = displayedVideoGeometry(streams?.[0]);
			}
		}
		catch {
			// A failed probe leaves any previous dimensions usable until the saved source changes.
		}
		finally {
			this.probes -= 1;
		}

		signal.throwIfAborted();
		const previous = this.httpGraphicsGeometries.get(programId);
		const entry = { type, geometry: geometry ?? (previous?.type === type ? previous.geometry : undefined),
			revisitAt: Date.now() + (geometry ? HTTP_GEOMETRY_REFRESH_MS : HTTP_GEOMETRY_RETRY_MS) };
		this.httpGraphicsGeometries.delete(programId);
		if (this.httpGraphicsGeometries.size >= MAX_HTTP_GRAPHICS_GEOMETRIES) {
			this.httpGraphicsGeometries.delete(this.httpGraphicsGeometries.keys().next().value!);
		}
		this.httpGraphicsGeometries.set(programId, entry);
	}

	/** Admit metadata collection to the same bounded pool as health and duration checks. */
	private async collectRtspHint(
		signal: AbortSignal,
		collect: (probeSignal: AbortSignal, probe: (uri: string) => Promise<unknown>) => Promise<void>,
	): Promise<void> {
		if (signal.aborted || this.probes >= MAX_PROBES) {
			return;
		}
		const budget = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
		this.probes += 1;
		try {
			await collect(budget, uri => this.probe(uri, ['-timeout', '5000000',
				'-protocol_whitelist', 'rtp,rtsp,udp,tcp,tls,crypto'], ['-show_entries', RTSP_HINT_ENTRIES], budget));
		}
		finally {
			this.probes -= 1;
		}
	}

	/** Run ffprobe for an admitted request and discard diagnostics that may contain source URLs. */
	private async probe(uri: string, input: string[], output: string[], signal: AbortSignal): Promise<{
		format?: { duration?: string; start_time?: string };
		packets?: Array<{ pts_time?: string; duration_time?: string }>;
		streams?: Array<VideoGeometryTrack & { codec_type?: string; nb_read_packets?: string }>;
	}> {
		try {
			const env = { ...process.env };
			if (redactPlaybackDiagnostic(uri) !== uri) {
				delete env.FFREPORT;
			}
			const { stdout } = await runProbe(
				this.ffprobePath,
				['-v', 'error', ...input, '-i', uri, ...output, '-of', 'json'],
				{ signal, timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 128 * 1_024, env },
			);
			return JSON.parse(stdout);
		}
		catch {
			throw new Error('Could not probe the external source');
		}
	}
}
