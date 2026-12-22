import type { IntroCreditMarkerSettings, IntroCreditMarkerSettingsUpdate, MediaIntroCreditMarkers, ProgramMarkerClear, ProgramMarkerProgress, ProgramMarkerRefresh } from '@moirai/shared';
import type { GraphicsPreset } from '@moirai/shared';
import { loadWorkerGuide, GuideWorkerError, clearWorkerGuide } from './guide-worker';
import type { AnyFillerPreset, AnyFillerPresetCreate, FillerKind } from '@moirai/shared';
import type { MidRollPreset, MidRollPresetCreate } from '@moirai/shared';
import { XMLTV_EPG_DAYS, type AiProgress, type AiProgressDetails } from '@moirai/shared';
import { readAiSelection } from './ai-selection-stream';
import type { ExternalSourceHealth, ExternalResolver, ExternalResolverCreate, ExternalResolverSummary, ExternalResolverTestResult } from '@moirai/shared';
import { aiGenerationSchema, type AiGeneration, type AiGenerationRequest } from '@moirai/shared';
import type { AiContentSelectionRequest, AiContentSelectionResponse, AiStatus, AiSettingsSave, AiSettingsStatus, AiProvider, SequencePreview } from '@moirai/shared';
import type { ProgramConfig, SchedulingProgramStatus } from '@moirai/shared';
import type { BackgroundActivitySnapshot, ProgramCatalogQuery, ProgramCatalogResult, ProgramInspection } from '@moirai/shared/api-contracts';
import type { ProgramGroupAddition, ProgramGroupAdditionResult } from '@moirai/shared';
import type { MediaAirings, ResourceUsage, ResourceUsageKind } from '@moirai/shared';
import type { EncodingProfile, EncodingProfileCreate } from '@moirai/shared';
import type { SubtitleSelectionPreview, SubtitleSelectionPreviewResult } from '@moirai/shared';
import type { CreditTemplate, CreditTemplateCreate, CreditPreview, CreditPreviewResult } from '@moirai/shared';
import type { GuideTemplate, GuideTemplateCreate, GuideTemplatePreview, GuideTemplatePreviewResult } from '@moirai/shared';
import type {
	ApiErrorBody,
	AppCapabilities,
	AuthenticationState,
	Channel,
	ChannelCreate,
	ContentExclusions,
	PlaybackEngineStatus,
	PlaybackSettings,
	Library,
	LibraryContentPreview,
	LibraryCreate,
	LibraryUpdate,
	MediaServer,
	MediaServerCreate,
	MediaServerProbe,
	MediaServerSignIn,
	MediaServerUpdate,
	SavedMediaServerProbe,
	RemoteLibraryChoice,
	LibraryReconciliation,
	ReconciliationAction,
	GenreMatch,
	MediaBrowseResult,
	MediaCardPreview,
	MediaGenreFacet,
	MediaGroup,
	MediaItem,
	MediaSourcePickerTarget,
	MediaSelectionItem,
	MediaItemDetail,
	MediaSort,
	MediaSourcePickerResult,
	ProgramCreateRequest,
	ProgramContentBrowseRequest,
	QuickChannelQueryPreviewRequest,
	QuickChannelSetupCreate,
	ProgramItemAddition,
	ProgramItemAdditionResult,
	ProgramUpdateRequest,
	ScheduleGuide,
	GuideSegmentDetail,
	ScheduleTemplate,
	ScheduleTemplateCreate,
	ScheduleTemplateUpdate,
	SchedulingOverview,
	SchedulingProgram,
	ScanRun,
	ChannelSchedule,
	ChannelTimelineMaterializationStatus,
	ChannelScheduleDraftPreview,
	ChannelScheduleConfig,
	TimelineDraftPreview,
	TimelinePreview,
	LogFile,
	LogLevel,
	LogPage,
	DataConflictReport,
	ViewingPreferenceSummary,
	FallbackFillerStatus,
} from '@moirai/shared';
import type {
	QuickChannelQueryPreviewResult,
	QuickChannelSetupPreviewResult,
	QuickChannelSetupResult,
} from '@moirai/shared/api-contracts';

/** Current synchronizer token sent with unsafe administrator requests. */
let csrfToken: string | null = null;
/** Callback notified after an authenticated API request loses its session. */
let unauthorizedListener: (() => void) | null = null;
/** Generation used to ignore authentication failures from superseded browser-session traffic. */
let authenticationGeneration = 0;
/** Number of session-changing requests whose replacement cookie has not settled yet. */
let activeAuthenticationTransitions = 0;

/** Update the synchronizer token after authentication state changes. */
export function setApiCsrfToken(value: string | null): void {
	csrfToken = value;
	if (value === null) {
		void clearWorkerGuide().catch(() => undefined);
	}
}

/** Observe session expiry without coupling the HTTP client to the router or Pinia. */
export function onApiUnauthorized(listener: (() => void) | null): void {
	unauthorizedListener = listener;
}

/**
 * Fence requests overlapping a browser-session replacement so their stale failures cannot clear
 * the newly issued authenticated state. The returned callback must run exactly once when settled.
 */
export function beginApiAuthenticationTransition(): () => void {
	authenticationGeneration += 1;
	activeAuthenticationTransitions += 1;
	let finished = false;

	return () => {
		if (finished) {
			return;
		}

		finished = true;
		activeAuthenticationTransitions -= 1;
		authenticationGeneration += 1;
	};
}
import type {
	HardwareAccelerationPrediction,
	HardwareAccelerationPredictionRequest,
} from '@moirai/shared/api-contracts';

/** Catalog filters and paging encoded into a media browse request. */
export interface MediaQuery {
	parentId?: string | undefined;
	page: number;
	pageSize: number;
	sort: MediaSort;
	direction: 'asc' | 'desc';
	name?: string | undefined;
	search?: string | undefined;
	artist?: string | undefined;
	album?: string | undefined;
	releaseYearFrom?: number | undefined;
	releaseYearTo?: number | undefined;
	minimumDurationSeconds?: number | undefined;
	maximumDurationSeconds?: number | undefined;
	minimumRating?: number | undefined;
	minimumUserRating?: number | undefined;
	addedFrom?: string | undefined;
	addedBefore?: string | undefined;
	genres?: string[] | undefined;
	primaryGenres?: string[] | undefined;
	excludedGenres?: string[] | undefined;
	genreMatch?: GenreMatch | undefined;
	actor?: string | undefined;
	actorTopBilledOnly?: boolean | undefined;
	director?: string | undefined;
}

/** Genre rules used to request contextual facet-action counts. */
export interface MediaGenreFacetQuery {
	genres?: string[] | undefined;
	primaryGenres?: string[] | undefined;
	excludedGenres?: string[] | undefined;
	genreMatch?: GenreMatch | undefined;
}

/** Search and paging controls for a program source picker. */
export interface MediaSourcePickerQuery {
	target: MediaSourcePickerTarget;
	groupMatch?: 'direct' | undefined;
	parentId?: string | undefined;
	page: number;
	pageSize: number;
	search?: string | undefined;
}

/** Cursor, severity, and search filters for operational logs. */
export interface LogQuery {
	cursor?: string | undefined;
	level?: LogLevel | undefined;
	search?: string | undefined;
	limit?: number | undefined;
}

/** Preserve a failed API response status and its safe public message. */
export class ApiError extends Error {
	constructor(
		public readonly body: ApiErrorBody,
		public readonly status: number,
	) {
		super(body.message);
	}
}

/** Send an API request and parse its JSON response or throw a typed API error. */
export async function request<T>(url: string, init?: RequestInit, readResponse?: (response: Response) => Promise<T>): Promise<T> {
	const requestAuthenticationGeneration = authenticationGeneration;
	const method = init?.method?.toUpperCase() ?? 'GET';
	const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(method);
	const hasBody = init?.body !== undefined && init.body !== null;
	const response = await fetch(url, {
		...init,
		credentials: 'same-origin',
		headers: {
			...(hasBody && !(init?.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
			...(unsafe && csrfToken ? { 'X-Moirai-CSRF': csrfToken } : {}),
			...init?.headers,
		},
	});
	if (!response.ok) {
		const body = (await response.json()) as ApiErrorBody;
		if (
			response.status === 401
			&& body.code === 'authentication_required'
			&& activeAuthenticationTransitions === 0
			&& requestAuthenticationGeneration === authenticationGeneration
		) {
			unauthorizedListener?.();
		}
		throw new ApiError(body, response.status);
	}

	if (response.status === 204) {
		return undefined as T;
	}

	return readResponse ? readResponse(response) : response.json() as Promise<T>;
}

/** Upload a managed channel logo and return its internal URI. */
async function uploadChannelLogo(id: string, image: Blob): Promise<Channel> {
	const requestAuthenticationGeneration = authenticationGeneration;
	const response = await fetch(`/api/v1/channels/${id}/logo`, {
		method: 'PUT',
		headers: {
			'Content-Type': 'image/png',
			...(csrfToken ? { 'X-Moirai-CSRF': csrfToken } : {}),
		},
		credentials: 'same-origin',
		body: image,
	});
	if (!response.ok) {
		if (
			response.status === 401
			&& activeAuthenticationTransitions === 0
			&& requestAuthenticationGeneration === authenticationGeneration
		) {
			unauthorizedListener?.();
		}
		throw new ApiError((await response.json()) as ApiErrorBody, response.status);
	}

	return response.json() as Promise<Channel>;
}

/** Upload one managed fallback video without buffering it in the browser client. */
async function uploadFallbackFiller(url: string, file: File): Promise<FallbackFillerStatus> {
	const requestAuthenticationGeneration = authenticationGeneration;
	const body = new FormData();
	body.append('file', file, file.name);
	const response = await fetch(url, {
		method: 'PUT',
		headers: csrfToken ? { 'X-Moirai-CSRF': csrfToken } : {},
		credentials: 'same-origin',
		body,
	});
	if (!response.ok) {
		if (
			response.status === 401
			&& activeAuthenticationTransitions === 0
			&& requestAuthenticationGeneration === authenticationGeneration
		) {
			unauthorizedListener?.();
		}
		throw new ApiError((await response.json()) as ApiErrorBody, response.status);
	}
	return response.json() as Promise<FallbackFillerStatus>;
}

/** Module-level api value for api. */
export const api = {
	introCreditMarkerSettings: () => request<IntroCreditMarkerSettings>('/api/v1/data-sources/intro-credit-markers'),
	saveIntroCreditMarkerSettings: (input: IntroCreditMarkerSettingsUpdate) => request<IntroCreditMarkerSettings>('/api/v1/data-sources/intro-credit-markers', { method: 'PUT', body: JSON.stringify(input) }),
	mediaIntroCreditMarkers: (id: string, signal?: AbortSignal) => request<MediaIntroCreditMarkers>(`/api/v1/media/${encodeURIComponent(id)}/intro-credit-markers`, { ...(signal ? { signal } : {}) }),
	refreshMediaIntroCreditMarkers: (id: string) => request<{ id: string }>(`/api/v1/media/${encodeURIComponent(id)}/intro-credit-markers/refresh`, { method: 'POST' }),
	clearMediaIntroCreditMarkers: (id: string) => request<void>(`/api/v1/media/${encodeURIComponent(id)}/intro-credit-markers`, { method: 'DELETE' }),
	programIntroCreditMarkerCounts: (id: string, signal: AbortSignal) => request<ProgramMarkerProgress>(`/api/v1/programs/${encodeURIComponent(id)}/intro-credit-markers`, { signal }),
	refreshProgramIntroCreditMarkers: (id: string) => request<ProgramMarkerRefresh>(`/api/v1/programs/${encodeURIComponent(id)}/intro-credit-markers/refresh`, { method: 'POST' }),
	clearProgramIntroCreditMarkers: (id: string) => request<ProgramMarkerClear>(`/api/v1/programs/${encodeURIComponent(id)}/intro-credit-markers`, { method: 'DELETE' }),
	graphicsPresets: () => request<GraphicsPreset[]>('/api/v1/graphics/presets'),
	channelGraphicsIssue: (id: string) => request<{ issue: string | null }>(`/api/v1/channels/${id}/graphics-issue`),
	mediaAirings: (id: string, page = 1) => request<MediaAirings>(`/api/v1/media/${id}/airings?page=${page}&pageSize=20`),
	resourceUsage: (kind: ResourceUsageKind, id: string, page = 1) => request<ResourceUsage>(`/api/v1/resource-usage/${kind}/${id}?page=${page}&pageSize=50`),
	setDefaultEncodingProfile: (id: string) => request<EncodingProfile>(`/api/v1/encoding-profiles/${id}/default`, { method: 'PUT' }),
	fillerPresets: (kind?: FillerKind) => request<AnyFillerPreset[]>(`/api/v1/filler-presets${kind ? `?kind=${kind}` : ''}`),
	createFillerPreset: (input: AnyFillerPresetCreate) => request<AnyFillerPreset>('/api/v1/filler-presets', { method: 'POST', body: JSON.stringify(input) }),
	updateFillerPreset: (id: string, input: AnyFillerPresetCreate) => request<AnyFillerPreset>(`/api/v1/filler-presets/${id}`, { method: 'PUT', body: JSON.stringify(input) }),
	deleteFillerPreset: (id: string) => request<void>(`/api/v1/filler-presets/${id}`, { method: 'DELETE' }),
	midRollPresets: () => request<MidRollPreset[]>('/api/v1/mid-roll-presets'),
	createMidRollPreset: (body: MidRollPresetCreate) => request<MidRollPreset>('/api/v1/mid-roll-presets', { method: 'POST', body: JSON.stringify(body) }),
	updateMidRollPreset: (id: string, body: MidRollPresetCreate) => request<MidRollPreset>(`/api/v1/mid-roll-presets/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
	deleteMidRollPreset: (id: string) => request<void>(`/api/v1/mid-roll-presets/${id}`, { method: 'DELETE' }),
	externalSourceHealth: () => request<ExternalSourceHealth[]>('/api/v1/programs/external-media/health', { cache: 'no-store' }),
	externalResolvers: () => request<ExternalResolverSummary[]>('/api/v1/external-resolvers'),
	externalResolver: (id: string) => request<ExternalResolver>(`/api/v1/external-resolvers/${id}`),
	createExternalResolver: (body: ExternalResolverCreate) => request<ExternalResolver>('/api/v1/external-resolvers', { method: 'POST', body: JSON.stringify(body) }),
	updateExternalResolver: (id: string, body: ExternalResolverCreate) => request<ExternalResolver>(`/api/v1/external-resolvers/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
	deleteExternalResolver: (id: string) => request<void>(`/api/v1/external-resolvers/${id}`, { method: 'DELETE' }),
	testExternalResolver: (resolver: ExternalResolverCreate, inputUrl: string, signal: AbortSignal) =>
		request<ExternalResolverTestResult>('/api/v1/external-resolvers/test', { method: 'POST', body: JSON.stringify({ resolver, inputUrl }), signal }),
	encodingProfiles: () => request<EncodingProfile[]>('/api/v1/encoding-profiles'),
	createEncodingProfile: (body: EncodingProfileCreate) => request<EncodingProfile>('/api/v1/encoding-profiles', { method: 'POST', body: JSON.stringify(body) }),
	updateEncodingProfile: (id: string, body: EncodingProfileCreate) => request<EncodingProfile>(`/api/v1/encoding-profiles/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
	deleteEncodingProfile: (id: string) => request<void>(`/api/v1/encoding-profiles/${id}`, { method: 'DELETE' }),
	creditTemplates: () => request<CreditTemplate[]>('/api/v1/credit-templates'),
	createCreditTemplate: (body: CreditTemplateCreate) => request<CreditTemplate>('/api/v1/credit-templates', { method: 'POST', body: JSON.stringify(body) }),
	updateCreditTemplate: (id: string, body: CreditTemplateCreate) => request<CreditTemplate>(`/api/v1/credit-templates/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
	deleteCreditTemplate: (id: string) => request<void>(`/api/v1/credit-templates/${id}`, { method: 'DELETE' }),
	retrySimilarityEmbeddings: (body: Extract<ProgramConfig, { type: 'similarity' | 'theme' }>) =>
		request<{ queued: number }>('/api/v1/programs/similarity-retry', { method: 'POST', body: JSON.stringify(body) }),
	semanticMatches: (body: import('@moirai/shared').SemanticMatchesRequest, signal?: AbortSignal) =>
		request<import('@moirai/shared').SemanticMatchesResponse>('/api/v1/programs/semantic-matches', { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) }),
	previewSimilarityProgram: (body: Extract<ProgramConfig, { type: 'similarity' | 'theme' }>, signal?: AbortSignal) =>
		request<SchedulingProgramStatus>('/api/v1/programs/similarity-preview', { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) }),
	creditPreviewVideos: () => request<MediaItem[]>('/api/v1/credit-templates/preview-videos'),
	previewCreditTemplate: (body: CreditPreview) => request<CreditPreviewResult>('/api/v1/credit-templates/preview', { method: 'POST', body: JSON.stringify(body) }),
	setDefaultGuideTemplate: (id: string) => request<GuideTemplate>(`/api/v1/guide-templates/${id}/default`, { method: 'PUT' }),
	guideTemplates: () => request<GuideTemplate[]>('/api/v1/guide-templates'),
	createGuideTemplate: (body: GuideTemplateCreate) => request<GuideTemplate>('/api/v1/guide-templates', { method: 'POST', body: JSON.stringify(body) }),
	updateGuideTemplate: (id: string, body: GuideTemplateCreate) => request<GuideTemplate>(`/api/v1/guide-templates/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
	deleteGuideTemplate: (id: string) => request<void>(`/api/v1/guide-templates/${id}`, { method: 'DELETE' }),
	previewGuideTemplate: (body: GuideTemplatePreview) => request<GuideTemplatePreviewResult>('/api/v1/guide-templates/preview', { method: 'POST', body: JSON.stringify(body) }),
	previewSubtitleSelection: (body: SubtitleSelectionPreview, signal?: AbortSignal) =>
		request<SubtitleSelectionPreviewResult>('/api/v1/subtitles/selection-preview', { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) }),
	subtitleIssues: (id: string) => request<string[]>(`/api/v1/channels/${id}/subtitle-issues`),
	authenticationState: (signal?: AbortSignal) => request<AuthenticationState>(
		'/api/v1/auth/session',
		{ cache: 'no-store', signal: signal ?? null },
	),
	setupAuthentication: (body: { username: string; password: string }) =>
		request<AuthenticationState>('/api/v1/auth/setup', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	login: (body: { username: string; password: string }) =>
		request<AuthenticationState>('/api/v1/auth/login', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	saveLocalCredentials: (body: {
		username: string;
		password: string;
		currentPassword: string | null;
	}) => request<AuthenticationState>('/api/v1/auth/local-credentials', {
		method: 'PUT',
		body: JSON.stringify(body),
	}),
	recoverAuthentication: (body: { token: string; username: string; password: string }) =>
		request<AuthenticationState>('/api/v1/auth/recover', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	logout: () =>
		request<{ redirectUrl: string | null }>('/api/v1/auth/logout', {
			method: 'POST',
		}),
	capabilities: () => request<AppCapabilities>('/api/v1/capabilities'),
	dataConflicts: () => request<DataConflictReport>('/api/v1/status/conflicts'),
	backgroundActivity: (signal: AbortSignal) => request<BackgroundActivitySnapshot>(
		'/api/v1/system/background-activity',
		{ cache: 'no-store', signal },
	),
	logs: (query: LogQuery = {}) => {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(query)) {
			if (value !== undefined && value !== '') {
				params.set(key, String(value));
			}
		}
		return request<LogPage>(`/api/v1/logs?${params}`);
	},
	logFiles: () => request<LogFile[]>('/api/v1/logs/files'),
	mediaServers: () => request<MediaServer[]>('/api/v1/media-servers'),
	createMediaServer: (body: MediaServerCreate) => request<MediaServer>('/api/v1/media-servers', { method: 'POST', body: JSON.stringify(body) }),
	updateMediaServer: (id: string, body: MediaServerUpdate) => request<MediaServer>(`/api/v1/media-servers/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
	deleteMediaServer: (id: string) => request<void>(`/api/v1/media-servers/${id}`, { method: 'DELETE' }),
	mediaServerLibraries: (id: string, typeKey: string) => request<RemoteLibraryChoice[]>(`/api/v1/media-servers/${id}/libraries?typeKey=${encodeURIComponent(typeKey)}`),
	probeSavedMediaServer: (id: string, body: SavedMediaServerProbe) => request<{ serverKey: string; serverName: string; libraries: RemoteLibraryChoice[] }>(`/api/v1/media-servers/${id}/probe`, { method: 'POST', body: JSON.stringify(body) }),
	probeMediaServer: (body: MediaServerProbe) => request<{ serverKey: string; serverName: string; libraries: RemoteLibraryChoice[] }>('/api/v1/media-servers/probe', { method: 'POST', body: JSON.stringify(body) }),
	createPlexPin: (clientIdentifier?: string) => request<{ pinId: number; code: string; clientIdentifier: string }>('/api/v1/media-servers/plex/pin', { method: 'POST', body: JSON.stringify(clientIdentifier ? { clientIdentifier } : {}) }),
	pollPlexPin: (pinId: number, clientIdentifier: string, baseUrl: string) => request<{ accessToken: string | null; clientIdentifier: string }>(`/api/v1/media-servers/plex/pin/${pinId}?${new URLSearchParams({ clientIdentifier, baseUrl })}`),
	signInMediaServer: (body: MediaServerSignIn) => request<{ accessToken: string | null; clientIdentifier: string }>('/api/v1/media-servers/session', { method: 'POST', body: JSON.stringify(body) }),
	libraries: () => request<Library[]>('/api/v1/libraries'),
	libraryContentPreviews: () => request<LibraryContentPreview[]>('/api/v1/libraries/content-previews'),
	library: (id: string) => request<Library>(`/api/v1/libraries/${id}`),
	createLibrary: (body: LibraryCreate) =>
		request<Library>('/api/v1/libraries', { method: 'POST', body: JSON.stringify(body) }),
	updateLibrary: (id: string, body: LibraryUpdate) =>
		request<Library>(`/api/v1/libraries/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
	deleteLibrary: (id: string) => request<void>(`/api/v1/libraries/${id}`, { method: 'DELETE' }),
	scanLibrary: (id: string) =>
		request<{ status: string }>(`/api/v1/libraries/${id}/scans`, { method: 'POST' }),
	cancelLibraryScan: (id: string) =>
		request<void | { status: string }>(`/api/v1/libraries/${id}/scans/current`, {
			method: 'DELETE',
		}),
	setMediaIssueIgnored: (id: string, body: { path: string; code: string; fingerprint: string; ignored: boolean }) =>
		request<ScanRun[]>(`/api/v1/libraries/${id}/media-issue`, { method: 'PUT', body: JSON.stringify(body) }),
	setSilentEndingAcceptance: (id: string, body: { path: string; fingerprint: string; accepted: boolean }) =>
		request<ScanRun[]>(`/api/v1/libraries/${id}/silent-ending`, { method: 'PUT', body: JSON.stringify(body) }),
	scans: (id: string) => request<ScanRun[]>(`/api/v1/libraries/${id}/scans`),
	libraryReconciliation: (id: string) =>
		request<LibraryReconciliation>(`/api/v1/libraries/${id}/reconciliation`),
	reconcileLibrary: (id: string, body: ReconciliationAction) =>
		request<LibraryReconciliation | { status: string }>(`/api/v1/libraries/${id}/reconciliation`, {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	media: (id: string, query: MediaQuery) => {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(query)) {
			if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
				continue;
			}

			if (Array.isArray(value)) {
				for (const entry of value) {
					params.append(key, String(entry));
				}
			}
			else {
				params.set(key, String(value));
			}
		}
		return request<MediaBrowseResult>(`/api/v1/libraries/${id}/media?${params}`);
	},
	mediaGenres: (id: string, query: MediaGenreFacetQuery = {}, signal?: AbortSignal) => {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(query)) {
			if (value === undefined || (Array.isArray(value) && value.length === 0)) {
				continue;
			}

			if (Array.isArray(value)) {
				for (const entry of value) {
					params.append(key, entry);
				}
			}
			else {
				params.set(key, value);
			}
		}
		const serialized = params.toString();
		const suffix = serialized ? `?${serialized}` : '';
		return request<MediaGenreFacet[]>(`/api/v1/libraries/${id}/media-genres${suffix}`, {
			signal: signal ?? null,
		});
	},
	mediaSourceOptions: (id: string, query: MediaSourcePickerQuery) => {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(query)) {
			if (value !== undefined && value !== '') {
				params.set(key, String(value));
			}
		}
		return request<MediaSourcePickerResult>(
			`/api/v1/libraries/${id}/media-source-options?${params}`,
		);
	},
	mediaSelection: (id: string, itemIds: string[], exclusions?: ContentExclusions) =>
		request<MediaSelectionItem[]>(`/api/v1/libraries/${id}/media-selection`, {
			method: 'POST',
			body: JSON.stringify({ itemIds, exclusions }),
		}),
	programContentOptions: (body: ProgramContentBrowseRequest) =>
		request<MediaSourcePickerResult>('/api/v1/programs/content-options', {
			method: 'POST', body: JSON.stringify(body),
		}),
	mediaSelectionAliases: (id: string, itemIds: string[]) =>
		request<Record<string, string>>(`/api/v1/libraries/${id}/media-selection/aliases`, {
			method: 'POST', body: JSON.stringify({ itemIds }),
		}),
	mediaGroupSelection: (id: string, groupIds: string[]) =>
		request<MediaGroup[]>(`/api/v1/libraries/${id}/media-group-selection`, {
			method: 'POST',
			body: JSON.stringify({ groupIds }),
		}),
	mediaItem: (id: string) => request<MediaItemDetail>(`/api/v1/media/${id}`),
	mediaCardPreview: (id: string) => request<MediaCardPreview>(`/api/v1/media/${id}/card-preview`),
	addLibraryGroupsToProgram: (id: string, body: ProgramGroupAddition) =>
		request<ProgramGroupAdditionResult>(`/api/v1/libraries/${id}/program-groups`, {
			method: 'POST', body: JSON.stringify(body),
		}),
	addLibraryItemsToProgram: (id: string, body: ProgramItemAddition) =>
		request<ProgramItemAdditionResult>(`/api/v1/libraries/${id}/program-items`, {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	channels: () => request<Channel[]>('/api/v1/channels'),
	createChannel: (body: ChannelCreate) =>
		request<Channel>('/api/v1/channels', { method: 'POST', body: JSON.stringify(body) }),
	createQuickChannelSetup: (body: QuickChannelSetupCreate) =>
		request<QuickChannelSetupResult>('/api/v1/quick-channel-setups', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	previewQuickChannelSetup: (body: QuickChannelSetupCreate, signal?: AbortSignal) =>
		request<QuickChannelSetupPreviewResult>('/api/v1/quick-channel-setups/preview', {
			method: 'POST', ...(signal ? { signal } : {}), body: JSON.stringify(body),
		}),
	previewQuickChannelQuery: (body: QuickChannelQueryPreviewRequest) =>
		request<QuickChannelQueryPreviewResult>('/api/v1/quick-channel-setups/query-preview', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	updateChannel: (id: string, body: ChannelCreate) =>
		request<Channel>(`/api/v1/channels/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
	deleteChannel: (id: string) => request<void>(`/api/v1/channels/${id}`, { method: 'DELETE' }),
	uploadChannelLogo,
	/** Upload draft block artwork before persisting its immutable reference. */
	uploadGuideArtwork: (image: File) => request<{ artworkId: string }>('/api/v1/guide-artwork', {
		method: 'POST', headers: { 'Content-Type': image.type }, body: image,
	}),
	deleteChannelLogo: (id: string) =>
		request<Channel>(`/api/v1/channels/${id}/logo`, { method: 'DELETE' }),
	globalFallbackFiller: () =>
		request<FallbackFillerStatus>('/api/v1/playback/fallback-filler'),
	uploadGlobalFallbackFiller: (file: File) =>
		uploadFallbackFiller('/api/v1/playback/fallback-filler', file),
	deleteGlobalFallbackFiller: () =>
		request<FallbackFillerStatus>('/api/v1/playback/fallback-filler', { method: 'DELETE' }),
	channelFallbackFiller: (id: string) =>
		request<FallbackFillerStatus>(`/api/v1/channels/${id}/fallback-filler`),
	uploadChannelFallbackFiller: (id: string, file: File) =>
		uploadFallbackFiller(`/api/v1/channels/${id}/fallback-filler`, file),
	deleteChannelFallbackFiller: (id: string) =>
		request<FallbackFillerStatus>(`/api/v1/channels/${id}/fallback-filler`, {
			method: 'DELETE',
		}),
	schedulingOverview: () => request<SchedulingOverview>('/api/v1/scheduling/overview'),
	schedulingConfiguration: () => request<SchedulingOverview>('/api/v1/scheduling/overview?includeProgramStatuses=false'),
	programs: () => request<SchedulingProgram[]>('/api/v1/programs'),
	programCatalog: (query: ProgramCatalogQuery, signal?: AbortSignal) => {
		const params = new URLSearchParams();
		for (const [name, value] of Object.entries(query)) {
			if (value !== undefined && value !== '') {
				params.set(name, String(value));
			}
		}
		return request<ProgramCatalogResult>(`/api/v1/programs/catalog?${params}`, signal ? { signal } : undefined);
	},
	programInspection: (id: string, signal?: AbortSignal) => request<ProgramInspection>(`/api/v1/programs/${encodeURIComponent(id)}/inspection`, signal ? { signal } : undefined),
	program: (id: string, signal?: AbortSignal) => request<SchedulingProgram>(`/api/v1/programs/${id}`, signal ? { signal } : undefined),
	aiStatus: () => request<AiStatus>('/api/v1/ai'),
	aiSettings: () => request<AiSettingsStatus>('/api/v1/ai/settings'),
	saveAiSettings: (body: AiSettingsSave) => request<AiSettingsStatus>('/api/v1/ai/settings', { method: 'PUT', body: JSON.stringify(body) }),
	forgetAiKey: (provider: AiProvider) => request<AiSettingsStatus>(`/api/v1/ai/settings/${provider}/key`, { method: 'DELETE' }),
	startAiGeneration: (body: AiGenerationRequest) => request<AiGeneration>(
		'/api/v1/ai/generations',
		{ method: 'POST', body: JSON.stringify(body) },
		async response => aiGenerationSchema.parse(await response.json()),
	),
	aiGeneration: (id: string, signal?: AbortSignal) => request<AiGeneration>(
		`/api/v1/ai/generations/${id}`,
		{ ...(signal ? { signal } : {}) },
		async response => aiGenerationSchema.parse(await response.json()),
	),
	cancelAiGeneration: (id: string) => request<void>(`/api/v1/ai/generations/${id}`, { method: 'DELETE' }),
	selectAiContent: (body: AiContentSelectionRequest, onProgress?: (status: AiProgress, details?: AiProgressDetails) => void, signal?: AbortSignal) =>
		request<AiContentSelectionResponse>('/api/v1/ai/content-selection', {
			method: 'POST',
			headers: { Accept: 'text/event-stream' },
			...(signal ? { signal } : {}),
			body: JSON.stringify(body),
		}, response => readAiSelection(response, onProgress)),
	detectExternalMediaDuration: (body: { sourceUrl: string } | { programId: string }, signal: AbortSignal) =>
		request<{ durationMs: number }>('/api/v1/programs/external-media/duration', {
			method: 'POST', body: JSON.stringify(body), signal,
		}),
	createProgram: (body: ProgramCreateRequest) =>
		request<SchedulingProgram>('/api/v1/programs', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	updateProgram: (id: string, body: ProgramUpdateRequest) =>
		request<SchedulingProgram>(`/api/v1/programs/${id}`, {
			method: 'PATCH',
			body: JSON.stringify(body),
		}),
	deleteProgram: (id: string) => request<void>(`/api/v1/programs/${id}`, { method: 'DELETE' }),
	createScheduleTemplate: (body: ScheduleTemplateCreate) =>
		request<ScheduleTemplate>('/api/v1/schedule-templates', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	updateScheduleTemplate: (id: string, body: ScheduleTemplateUpdate) =>
		request<ScheduleTemplate>(`/api/v1/schedule-templates/${id}`, {
			method: 'PATCH',
			body: JSON.stringify(body),
		}),
	deleteScheduleTemplate: (id: string) =>
		request<void>(`/api/v1/schedule-templates/${id}`, { method: 'DELETE' }),
	setTemplateAssignments: (id: string, channelIds: string[]) =>
		request<ChannelSchedule[]>(`/api/v1/schedule-templates/${id}/assignments`, {
			method: 'PUT',
			body: JSON.stringify({ channelIds }),
		}),
	setChannelSchedule: (id: string, body: ChannelScheduleConfig) =>
		request<ChannelSchedule>(`/api/v1/channels/${id}/schedule`, {
			method: 'PUT',
			body: JSON.stringify(body),
		}),
	deleteChannelSchedule: (id: string) =>
		request<void>(`/api/v1/channels/${id}/schedule`, { method: 'DELETE' }),
	sequencePreview: (body: SequencePreview, signal?: AbortSignal) => request<TimelinePreview>('/api/v1/programs/sequence-preview', {
		method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}),
	}),

	draftTimelinePreview: (body: TimelineDraftPreview, signal?: AbortSignal) =>
		request<TimelinePreview>('/api/v1/timeline-preview', {
			method: 'POST', ...(signal ? { signal } : {}),
			body: JSON.stringify(body),
		}),
	draftChannelSchedulePreview: (body: ChannelScheduleDraftPreview, signal?: AbortSignal) =>
		request<TimelinePreview>('/api/v1/channel-schedule-preview', {
			method: 'POST', ...(signal ? { signal } : {}),
			body: JSON.stringify(body),
		}),
	scheduleGuide: async (startDate: string, days = XMLTV_EPG_DAYS): Promise<ScheduleGuide> => {
		const generation = authenticationGeneration;
		if (typeof Worker === 'undefined') {
			return request<ScheduleGuide>(`/api/v1/schedule-guide?${new URLSearchParams({ startDate, days: String(days) })}`);
		}
		try {
			return await loadWorkerGuide(`/api/v1/schedule-guide?${new URLSearchParams({ startDate, days: String(days) })}`);
		}
		catch (error) {
			if (error instanceof GuideWorkerError && error.body && error.status) {
				if (error.status === 401 && error.body.code === 'authentication_required'
					&& activeAuthenticationTransitions === 0 && generation === authenticationGeneration) {
					unauthorizedListener?.();
				}
				throw new ApiError(error.body, error.status);
			}
			throw error;
		}
	},
	guideSegment: (channelId: string, segmentId: string) =>
		request<GuideSegmentDetail>(
			`/api/v1/channels/${channelId}/guide-segments/${segmentId}`,
		),
	timelineMaterializations: () =>
		request<ChannelTimelineMaterializationStatus[]>('/api/v1/scheduling/materializations'),
	regenerateChannelSchedule: (id: string) =>
		request<ChannelTimelineMaterializationStatus | null>(
			`/api/v1/channels/${id}/materialization/regenerate`,
			{ method: 'POST' },
		),
	applyChannelTimelineNow: (id: string) =>
		request<ChannelTimelineMaterializationStatus>(
			`/api/v1/channels/${id}/materialization/apply-now`,
			{ method: 'POST' },
		),
	playbackStatus: () => request<PlaybackEngineStatus>('/api/v1/playback/status', { cache: 'no-store' }),
	predictHardwareAcceleration: (body: HardwareAccelerationPredictionRequest) =>
		request<HardwareAccelerationPrediction>('/api/v1/playback/hardware-acceleration/predict', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	playbackSettings: () => request<PlaybackSettings>('/api/v1/playback/settings'),
	savePlaybackSettings: (body: PlaybackSettings) =>
		request<PlaybackSettings>('/api/v1/playback/settings', {
			method: 'PUT',
			body: JSON.stringify(body),
		}),
	viewingPreferences: (limit = 20, title = '') => {
		const query = new URLSearchParams({ limit: String(limit) });
		const trimmed = title.trim();
		if (trimmed) {
			query.set('title', trimmed);
		}

		return request<ViewingPreferenceSummary[]>(`/api/v1/viewing-preferences?${query}`);
	},
	clearViewingPreferences: () => request<void>('/api/v1/viewing-preferences/clear', {
		method: 'POST',
		body: JSON.stringify({ confirmation: 'CLEAR VIEWING HISTORY' }),
	}),
	restartPlaybackChannel: (id: string) =>
		request<void>(`/api/v1/playback/channels/${id}/restart`, { method: 'POST' }),
};
