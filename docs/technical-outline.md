# Technical outline

> This technical outline is generated and automatically maintained by the project's coding agent
> as the implementation changes.

This document is the high-level technical map of Moirai. It describes the major subsystems, their
responsibilities, and the contracts between them. For the scheduling domain in greater depth, see
[Scheduling architecture](scheduling-architecture.md).

## System overview

Moirai is a self-hosted IPTV scheduler and streaming server. It has five main responsibilities:

1. Discover media and maintain a searchable SQLite index.
2. Turn reusable scheduling rules into a concrete, durable timeline.
3. Convert that timeline into ErsatzTV-Next playout documents.
4. Serve live HLS channels, an M3U playlist, and an XMLTV guide.
5. Provide a Vue single-page application for configuration and status.

The primary data flow is:

```text
Video files + filenames + NFO and subtitle sidecars
        ↓
Indexed catalog
        ↓
Programs → optional templates → channel schedule layers
        ↓
Committed configurable timeline (3 days by default)
        ↓
Daily ErsatzTV playout files
        ↓
HLS streams + M3U + XMLTV
```

Configuration, runtime state, and generated output remain separate. A materialized timeline is an
output of scheduling rules, not the editable schedule itself.

## Glossary

### Media and indexing

| Term            | Meaning                                                                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Library         | A configured collection of media with one type and one source, such as an on-disk Movies library.                                                                                   |
| Library source  | The provider and location from which a library discovers media. The initial provider is an on-disk path.                                                                            |
| Indexed catalog | The searchable database view of configured libraries, media groups, media items, metadata, and availability.                                                                        |
| Media item      | One logical video, backed by one file or an ordered multipart sequence, with indexed presentation metadata, measured playback facts, availability, artwork, and subtitle inventory. |
| Media group     | A browsable parent for related items. Shows, seasons, artists, and albums are groups; episodes and music videos are media items beneath them.                                       |
| Playback path   | The path to a media item as seen by the integrated channel worker. It may differ from the path Moirai scans.                                                                        |
| Scan            | One bounded discovery pass that compares a library source with the existing index.                                                                                                  |
| Tombstone       | A record that an indexed item was missing during a healthy scan. Repeated observations or explicit approval are required before deletion.                                           |
| Reconciliation  | The process for confirming removals or accepting a changed library source without treating a temporary outage as deletion.                                                          |

### Scheduling

| Term               | Meaning                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Channel            | A numbered linear station with presentation, normalization, guide, schedule, and playback configuration.                                         |
| Program            | A reusable rule defining eligible content and how Moirai selects it. A program is not a concrete guide entry.                                    |
| Content source     | The eligibility portion of a program, such as selected items, a show, selected seasons, a library query, a frozen AI selection, or another sequence of programs. |
| Selection strategy | The reusable ordering behavior applied to eligible content, such as sequential, deterministic shuffle without repeats, or deterministic random.  |
| Selection state    | Runtime cursor data kept separately from authored configuration. It records progress such as the next episode or remaining shuffle pool.         |
| Sequence program   | A composite program that selects counted items from other programs in an authored order, then repeats or stops.                                  |
| Template           | A reusable nominal structure for one local day. It contains slots and the boundaries between them.                                               |
| Slot               | A nominal time interval in a template. It references a program or explicitly supplies no program so a lower channel layer can show through.      |
| Boundary           | The relationship between adjacent slots that determines whether playback stops exactly, finishes the outgoing item, or favors the incoming slot. |
| Drift              | The permitted difference between a nominal boundary and its duration-aware resolved time. It may be finite or unlimited where supported.         |
| Filler             | Low-priority, interruptible content used for a remaining gap. It has separate selection state and never delays primary programming.              |
| Channel schedule   | The ordered stack that assigns one base template or program and optional conditional layers to a channel.                                        |
| Base assignment    | The always-available lowest source in a channel schedule. It supplies programming when no higher layer applies.                                  |
| Conditional layer  | A higher-priority template or program assignment that applies only while its predicate matches.                                                  |
| Predicate          | A nested set of date, month, weekday, annual-range, or time-range conditions controlling a conditional layer.                                    |
| Nominal schedule   | The authored slot geometry before media durations and boundary policies are applied.                                                             |
| Resolved schedule  | The duration-aware result after layer selection, content selection, boundary resolution, filler, and dead air are applied.                       |
| Preview            | A temporary resolved schedule that reports proposed selection state without committing timeline or cursor changes.                               |

### Generated output and playback

| Term                  | Meaning                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Materialized timeline | The durable rolling schedule generated from authored rules. It contains concrete timestamped segments and is output, not primary configuration. |
| Segment               | One concrete interval of primary media, filler, or dead air in a materialized timeline.                                                         |
| Dead air              | An explicit interval with no scheduled media or authored filler. It remains visible diagnostically even though playback covers it safely.       |
| Playback fallback     | Managed video looped or truncated at playout time to cover intervals that remain dead air after schedule resolution.                            |
| Playout document      | A validated daily JSON document derived from committed segments for the integrated ErsatzTV-Next channel worker.                                |
| Guide or EPG          | The human- and client-visible channel schedule derived from committed timelines. Moirai publishes it in XMLTV format.                           |
| XMLTV                 | The XML wire format served at `/epg.xml` for IPTV clients.                                                                                      |
| Channel worker        | The integrated `ersatztv-channel` process that reads Moirai-generated playout documents and produces one channel's HLS stream.                  |

## Media libraries and indexing

### Library sources

Library and source type identifiers are extensible strings. The initial source type is `on-disk`.
It recursively discovers a public list of supported video extensions beneath a configured scan
root.

The server registers library source adapters behind one scanner contract. Each adapter owns source
configuration validation, identity, normalized discovery, optional targeted presence checks, and an
optional live change watcher. The scanner manager owns provider-independent scheduling,
cancellation, progress, retry, reconciliation, and source-health publication. Registered adapters
are `on-disk`, `plex`, `jellyfin`, and `emby`. Filesystem traversal, technical probing, path-only
presence checks, and watcher creation remain inside the on-disk adapter. The media-server adapters
do not watch the remote server; they scan on the library interval.

Source identities use a provider type and stable provider-defined key, with diagnostics stored
separately. For on-disk sources, the canonical root is the stable key while device and inode remain
diagnostic details, so harmless remounts do not look like replacement sources.

Each on-disk library can define two roots:

- `scanRoot`: the path Moirai reads.
- `playbackRoot`: the corresponding path visible to the channel engine.

For example, a host can scan `/Volumes/Media/Movies` while a containerized playback process receives
the same files under `/media/movies`. Relative paths must agree beneath both roots.

Source media is managed outside Moirai. Moirai indexes files but does not add or delete them.
On-disk preview, artwork, and playout stay filesystem-backed. A Plex, Jellyfin, or Emby library
stores only the saved server id and remote library id. Library PATCH requests may omit either
source field; the route validates the merged source against the saved library before persistence.
Settings lists saved media servers in a dedicated tab after Playback and provides create, edit, and
delete controls with protected drafts, write-only credentials, shared folder mappings, and explicit deletion
confirmation. Its list distinguishes initial loading, empty results, and failed loads.
Plex and Jellyfin connections can opt into per-channel playback start, progress, and stop reports.
Migration 0046 defaults existing connections to disabled; adding Plex support requires no further
schema change and leaves saved preferences intact. Separate stable channel device identities share
one session across downstream viewers; wall-clock source positions and broadcast boundaries exclude
FFmpeg read-ahead and HTTP reconnects. Only ready workers with recent viewers and server-streamed
parts report; local folder mappings remain unreported. A shared background observer batches settings
and current segments outside HLS requests. Plex rating keys and full item durations are resolved in
one additional background query, scoped to active Plex items, without changing stored part references
or querying per channel. Plex receives item-relative positions and retains its session across file
boundaries; Jellyfin receives file-relative positions. The heartbeat target is 15 seconds, shortened
to 10 seconds while Plex items are active; the observer wakes sooner at broadcast boundaries. Reports
stop on inactivity, disablement, worker exit, or shutdown. Requests have a three-second deadline; errors log
fixed text without provider exceptions and never gate playback. Plex tokens stay in headers and
channel names use sanitized UTF-8 header bytes. Reports advertise no remote-control capabilities and
can affect the authenticated user's watch history, counts, and resume state; the editor recommends a
dedicated Moirai account. Upstream Direct Play describes the server's original file, independent of
Moirai's output transcoding; Plex may also display file transfers as download activity.
Library creation, library editing, and server settings share a Server card containing connection and
authentication controls, with source-specific options under Advanced. Wide layouts pair the server
address with its certificate switch and the half-width authentication selector with Plex sign-in or
manual token entry. The Plex link code and Copy button share a column beside the linking instructions;
Test connection follows the credential controls. These rows stack on narrow screens. Server and library
editors keep save and connection errors below their fixed header, outside the scrolling form content.
These sections use the shared form disclosure
with a stateful caret, keyboard controls, focus restoration, and reduced-motion support.
New Plex connections default to the Sign in with Plex authentication choice; Plex token is a separate
manual-entry choice, and saved connections default to retaining their credential. Switching methods
clears draft credentials and invalidates pending sign-in responses. Link-code sign-in requests a short
four-character PIN for `plex.tv/link` and polls for a server credential using the same client
identifier and the selected `baseUrl`. The PIN account token stays server-side and is sent only to
Plex resource discovery. The selected address must match exactly one advertised server connection,
including its scheme, port, and base path; only that resource credential reaches the editor and PMS.
Unadvertised reverse proxies require manual server-token entry. The PIN polling API requires
`baseUrl`; unbound legacy requests fail validation instead of exposing an account credential.
The editor presents the PIN in a read-only field with a Copy action that stays available while polling, shared transient success feedback, and persistent
clipboard failure feedback with manual selection available.
Password sign-in and library discovery run
through one non-persisting connection test; generation guards ignore responses after input changes,
Reset, or disposal. Saved-connection probes accept draft fields at
`POST /api/v1/media-servers/:id/probe`, apply the same retained-credential destination and TLS
restrictions as updates, and return provider identity and matching libraries without writing settings.
Unchanged attached libraries remain editable while the provider is offline or omits the saved
library from discovery. The picker preserves the saved attachment until the operator chooses a
replacement.
Saved credentials stay on the media-server row and are not returned to the browser, written into
playout, or passed to FFmpeg. Fresh sign-in credentials stay only in the active editor draft until
saving; browser recovery storage excludes them. Deleting a saved
server is refused while a library's accepted source or a pending source change still references
it. The library writer validates the provider and server reference when persisting an attachment,
so an intervening server deletion cannot leave a dangling source. Optional path
mappings play a local file when it exists. Otherwise playout uses a signed URL aimed at a dedicated listener bound only to
`127.0.0.1` on an OS-assigned port. The private listener starts before playout preparation and
closes after playback workers stop. It is absent from the main HTTP listener, including when
that listener receives loopback reverse-proxy traffic. Startup republishes worker URLs for the
current private port. The server proxies requests with the stored credential, forwards Range,
and serves media as non-executable bytes. Signatures expire six hours after their scheduled
item finishes; signed URLs are excluded from access logs.

Saved destinations cannot change, or certificate verification be weakened, using a retained
credential: the operator must explicitly supply a token before any connection test. The serialized
writer rechecks these boundaries against the current row after the upstream probe, using its existing
read. Conflicting saves return HTTP 409 without moving the newer credential or weakening its TLS
policy. Explicit credentials persist with the transport policy used by their probe. Folder mappings
omitted from a PATCH retain their current value at write time. Provider changes
are rejected before contacting upstream. Tokens and client identifiers are validated
before header encoding, including provider-issued tokens. Transport failures are replaced with
credential-safe errors without retaining original exception messages, stacks, or causes.
Server addresses reject userinfo, query strings, and fragments; reverse-proxy base paths remain
supported. Public projections strip credentials from legacy URLs, while private requests reject
those addresses until corrected. HTTP and certificate exceptions remain supported, with
persistent warnings beside the library editor's connection and sign-in controls.

Application-owned data and playout directories are restricted to `0700`; database, WAL, SHM,
stream-signing secret, and playout files are restricted to `0600`. Database protection runs
before the first SQLite open in startup, migration, and recovery paths. Existing data and
custom parent-directory permissions are preserved. If startup cannot secure the data directory
or existing SQLite files, the bootstrap listener reports the storage error before restore, backup,
or migration. The operator can transfer ownership to the service account and restart to upgrade
the original database in place. Credentials remain plaintext in the private
database; backups require the same access protection.

Provider metadata, sign-in, and artwork requests have a 30-second deadline covering queued
artwork admission and response consumption. Long-running media streams use worker cancellation
instead. Worker stdout and stderr are assembled into bounded lines and signed playback
capabilities are redacted before diagnostics are logged, including signatures split across process chunks.
Moirai requests Jellyfin's nonrecursive root Items without a type filter so Jellyfin 10.11 and 12
return the signed-in user's libraries. If a valid root listing yields no supported libraries, Moirai
requests recursive CollectionFolder items once with the same credential. This supports server API keys
whose root listings contain only physical folders or playlists. Neither request requires library
administration. Emby retains its media-folder discovery endpoint. Jellyfin and Emby select the first
advertised media version instead of concatenating alternatives.
Their artwork references retain provider image tags so a rescan invalidates cached item and show
images when those tags change. Remote imports retain actors, roles, billing order, directors, ratings,
exact release dates, sort titles,
and available original titles, certifications, writers, studios, countries, and tags in the shared
catalog metadata. Plex editions populate the existing edition field; audience rating falls back to
the general Plex rating, and personal ratings are retained only when provided on the 0–10 scale.
Metadata labels and credits use existing catalog bounds and normalization. Jellyfin/Emby item-level
paths and streams fill missing media-source values. TV library scans page through series metadata
and join provider IDs to show groups by the server's series ID. Episode IDs remain on the item.
The playable-item scan retains saved series IDs for shows from the same source when the series
listing is unavailable or omits the show. An observed series row with no IDs clears the saved IDs.
Remote fingerprints include the final normalized
item, so metadata, duration, subtitle, artwork, and hierarchy changes refresh the catalog even when
the provider modification timestamp stays unchanged. The metadata version refreshes older imports
on the next scan without changing item identities or saved Program definitions. Remote multipart
titles require a usable duration for every part and a total within the scheduling limit. Scheduling
also ignores partial totals retained by older scans of incomplete stacks. Plex ranks versions
after validating an ordered list of distinct part IDs. If Plex lists files for a title but every
version has invalid or repeated IDs, the scan fails and preserves the previous catalog.
Provider listing envelopes must identify a valid item array or a Plex page explicitly marked
empty. A listing that stops reporting a previously declared total fails without committing partial
results. Jellyfin and Emby presence checks require an explicit empty item array for absence.
Jellyfin and Emby scans normalize each page before fetching the next. Only normalized media and
series IDs are retained alongside pagination checks. Remote scans load cached file probes only
when the server has local folder mappings. Reconciliation reuses prepared SQLite statements for
catalog rows and their associations within the existing scan transaction.
JSON is limited to 8 MiB per response. Each scan shares 100,000 records, 1,000 pages, and 192 MiB
of decoded metadata across playable-item and series listings. Nonfinite or changing totals and
duplicate item identifiers invalidate the affected listing. Artwork downloads enforce the configured
source-byte limit while streaming to private temporary files, keep active work within the
artwork concurrency setting, and admit at most 32 waiting downloads. Cancellation and failure
remove partial files and release admission; saturated admission returns 503. Provider artwork
is downloaded with the credential when the cache misses. A connection failure marks the library
unavailable and keeps the previous index.

The libraries overview presents each configured source as a full-width row with a carousel of the 12
most recently indexed items. One bounded query ranks preview items within every library, including
temporarily unavailable media, without issuing a request per row. The library detail view browses 100
catalog entries per page. Its settings dialog edits the library identity, scan and playback roots,
scan cadence, watcher state, and scheduling enablement. After saving, the open editor retains the
submitted source definition as its baseline while reconciliation keeps the accepted source
authoritative. Permanent removal stays collapsed until explicitly disclosed, requires exact-name
confirmation, and removes Moirai's configuration and index
without changing source media files.

Compact media-item cards expose a shared indexed-metadata preview on pointer hover, keyboard focus,
or an explicit eye-icon preview control with centered artwork and a 44-pixel mobile touch target. The client waits before loading incidental hover previews,
deduplicates requests, and retains successful summaries for the browser session. Preview responses
contain only bounded display metadata and never inspect or open the source media file.

### Metadata and playback facts

Kodi-compatible movie, episode, show, and music video NFO files provide descriptive metadata:

- titles, plots, release dates, and years;
- genres, studios, countries, certifications, community ratings, and user ratings;
- directors, writers, actors, and roles;
- show, season, and episode information;
- provider identifiers used for diagnostics and metadata association.

The parser accepts the compatible title, sort-title, actor-order, provider-ID, nested-rating, and
poster-reference forms emitted by maintained Kodi-style metadata exporters while preserving each
field's distinct meaning. Provider IDs include the `imdb_id`, `tmdb_id`, and `tvdb_id` spellings.

Portable filename parsing fills gaps when NFO metadata is absent. It recognizes the documented
movie year, provider-ID, edition, multipart, episode-coordinate, and music video track forms. Show
folder years and provider IDs remain structural disambiguation metadata rather than display-title
text. Music video libraries retain artist and album groups from the documented directory hierarchy.
Otherwise ungrouped songs receive artist/album groups from normalized metadata, using the first
credited artist, then folder fallbacks and explicit unknown groups. Grouping runs during discovery
without extra browse queries; metadata version 11 refreshes existing indexes on their next scan.
Existing folder-group IDs, song IDs, playback paths, and program selections remain stable. New groups
use canonical comparison keys while preserving display spelling. Item metadata prefers NFO values,
then embedded container tags, then filename and folder values.

NFO ingestion honors Unicode markers and XML encoding declarations with fatal decoding. Unsupported
encodings, conflicting declarations, and malformed declared text become NFO diagnostics instead of
silently storing replacement characters. Undeclared text first tries strict UTF-8, then chardet 2.2.0
with confidence at least 80 and a lead of at least 20 over candidates producing different text.
Only encodings supported by Node's TextDecoder qualify; UTF-32 is explicitly rejected.
Detection remains heuristic and can reject legitimate short or low-confidence legacy text.

Scan issues optionally carry `informational: true` when rejected fields are unused or an existing
fallback supplies their catalog values. Group-level season, episode, disc, and track values and NFO
runtime/resolution findings are informational. Safe presentation truncation is informational;
truncated stable identifiers remain actionable. Missing item NFOs are informational when fallback
provides a usable title and, for shows, both episode coordinates. Metadata completeness is unchanged.
Mixed field findings are separated by attention level without discarding diagnostics. Stored scan
records and API responses retain informational findings, but warning counts, scan-completion events,
and current issue views exclude them independently of manual or automatic suppression. Ignore and
restore cannot turn an informational finding into a warning. Existing history remains unchanged;
current warning counts refresh on the next sync without a migration or additional request queries.

NFO data is never trusted for playback-critical facts. Moirai measures the media file directly with
`ffprobe` to determine:

- duration;
- usable video streams;
- codecs and container;
- resolution;
- file size.

The same probe records embedded subtitle stream indexes, codecs, languages, titles, and default,
forced, hearing-impaired, and commentary dispositions. Sidecar `.srt`, `.ass`, `.ssa`, `.vtt`,
`.sub`/`.idx`, and `.sup` files are associated with either the logical item or a specific physical
part. Channel defaults and nested program overrides select one track using equivalent language
codes and Off, Forced, Prefer default, or Any policies. Selected embedded text is extracted to an
immutable sidecar for Burn, using the signed loopback stream for remote files; Convert passes
the embedded stream index to the worker for WebVTT.
VobSub sidecars are probed once per track during preparation so language and disposition selection
passes a concrete stream index to the worker. Failed VobSub probes exclude only that sidecar,
leaving other subtitle candidates available. Image subtitles remain burned. Logical and part-scoped sidecar offsets follow multipart clipping.
Mapped media-server sidecar identities include their server, item, and part, so repeated subtitle
filenames in different folders cannot share playback probe state. Mapped sidecars use the most
specific saved local-folder root; canonical containment
and descriptor validation remain mandatory. Root lookup batches only libraries with selected
sidecars and reads all mappings in the existing query budget. Remote extraction caches assets by
part, modification version, and stream. Live tunes use cached remote assets without starting a
remote read. Each background pass attempts one uncached file, prioritizing the current airing over
future and expired spans, sharing a 120-second hard ceiling across fallback tracks in that file.
Promoting a shared pass for a live tune kills its optional extraction and defers further reads; shutdown stops children before asset cleanup.
Deferred text subtitles remain visible as a preparation issue without blocking video and audio.
Failures never log signed URLs.
Text sidecar snapshots normalize to UTF-8 without changing source files, timing, or styling. Unicode
markers precede strict UTF-8 and the same conservative legacy detection used for undeclared NFOs.
Text input is limited to 16 MiB; uncertainty and invalid encodings omit only the selected subtitle
with an actionable preparation issue. Standalone .sub streams are classified before normalization;
when probing cannot recognize the source encoding, bounded text normalization is followed by
validation of the UTF-8 snapshot. SUP and VobSub binary assets remain byte-for-byte copies. Snapshot contract version 3 regenerates
older copies before worker consumption. Preparation tries at most three distinct ranked candidates
per physical part without relaxing language or forced-only constraints. Per-run caching retains
successes and failures for repeated segments; failures remain visible even when a later candidate
succeeds. Generated credits do not participate in subtitle fallback. Snapshot storage is owned by
`playback/subtitle-snapshots.ts`, separate from selection orchestration.

The Playback management group owns reusable encoding profiles, credit templates, and XMLTV
guide templates. Credit templates
include descriptions and a seeded, read-only music video design protected from edits and deletion
by the server. Users can duplicate it; upgrades preserve existing templates and resolve name conflicts. Profiles
include optional descriptions, copied when duplicated from the collection or built-in viewer;
built-in presets include usage descriptions.
Description-only edits preserve linked channel settings and playback state. Encoding
profiles contain the existing audio/video normalization contracts. Linked channels retain effective
settings as persisted snapshots; profile edits atomically update those fields and publish the
existing channel-change events, so playback reads add no joins or per-channel profile queries.
Assignments validate references, names are case-insensitively unique, and deletion is blocked while
referenced. Custom channels retain independent settings, including on upgrade or when detaching a
profile. Built-in 480p, 576p, 720p, 1080p, 1440p, 4K, and Camera Passthrough presets are immutable
and non-deletable. Camera Passthrough requests video copy and AAC audio with loudness normalization
off. Each stream may independently request copy with a null codec. The worker uses the H.264 or
AAC encoder when an item cannot be copied. Automatic acceleration predicts the H.264 fallback
even when video copy is preferred.
Video normalization can specify a fixed output rate as a whole number or fraction from 1 through
240 fps. The worker receives the target only when one is set. Older settings and built-in profiles
use each source's rate by default. Next converts to the target before compositing graphics and
encodes video when the source rate differs, including during copy-preferred playback.
A single saved default starts at 1080p and applies only to new channels; Quick Setup and API creation
without explicit normalization use it. Explicit Custom or legacy manual API input stays independent.
Migrations preserve existing profiles and assignments, suffixing colliding built-in names.
Subtitle choices, fonts, process paths, presentation, and scheduling remain channel-owned.
Background read failures are discarded when superseded. Schedule summaries retry transport or
502/503/504 failures twice on visible one-minute checks, retaining covered cached previews;
validation and resource-limit responses do not trigger automatic retries. Playback status coalesces
reads and separates conflict-report failures from playback recovery, retaining the last update time
and escalating after three failed reads. Encoding-profile and credit-template saves apply returned
resources immediately; their follow-up collection reads retry a transient failure once without
repeating mutations. Credit previews report unavailable duration without inferring scan state and
refresh their sample on completed music scans while preserving the draft and available selection.
The credit editor waits for the preview to finish expanding before scrolling it into view.

Guide and Channels views check the scheduling date every minute and when a tab becomes visible.
Guide requests clamp past start dates to today and discard expired navigation history, preserving
future selections. Same-day checks do not issue network requests. Guide and Channels preserve
selected dates in the `startDate` query, restoring browser history and replacing invalid or expired
dates after the existing guide bounds are applied. History changes supersede pending reads even when
returning to the displayed date; only the current read can normalize the URL.

The channel editor checks canonical number conflicts locally against the loaded channel list,
excluding itself, and shows up to three prefix matches. Existing groups supply autocomplete
suggestions without additional queries. Server-confirmed channel saves update the shared list
immediately and invalidate older catalog requests; lineup and guide refreshes run in the background. Numeric fields request mobile numeric keyboards; compact
resource-editor footers retain accessible action names and reset confirmation with icon controls.
Core resource editors retain incomplete form drafts synchronously in account/resource-scoped browser
storage, with duplication-source identities kept separate. Programs, schedule templates, channels,
channel schedules, filler presets, encoding profiles, credit/guide templates, and library creation
and settings share recovery and Save/Close behavior, including embedded editors. Library creation and
settings use one persistent editor: creation adopts the saved settings permalink, captured baseline,
and recovery identity without remounting its dialog; subsequent saves update the same resource.
Recovered creation drafts are cleared when their normalized saveable fields exactly match a library
in the already-loaded collection, covering lost creation responses without another request. Different
or incomplete drafts remain recoverable. Selected artwork,
logo sources/crops, and fallback videos retain their files in IndexedDB through `idb`; file writes
occur only when selections change and complete before in-app dismissal. Browser quotas can prevent
retention, particularly for large videos. Failed retention keeps persistent warnings and existing
save/discard protection; retained drafts require no discard prompt on close or navigation.
Successful recovery shows a dismissible toast after fields and selected files finish restoring.
Add/Save commits without dismissing the editor; successful creation adopts the saved permalink,
and clean editors show secondary Close. Reset restores the latest committed baseline after its
existing two-step confirmation. Save, Reset, and deletion clear recovery data; closing and sign-out
retain it for the same account. Baseline changes warn before saving restored work. Recovery data is
versioned independently of server contracts and does not sync across devices or merge across tabs.

The channel schedule editor announces saves in progress. The confirmed assignment updates the shared
scheduling overview immediately and supersedes older overview reads. The overview and committed
timeline status refresh in the background.

Reusable XMLTV guide templates use Liquid to generate `<channel>` and `<programme>` fragments, with
a tab per listing kind. Interpolated values are XML-escaped and file-loading tags are disabled.
Blank tabs and invalid live sources fall back to the built-in Standard XMLTV layout for that kind.
A single default applies to channels without an explicit assignment. Used by includes channels that
inherit the current default as well as channels that assign the template explicitly. Editor preview
shows one local day as a guide at four-hour zoom from unpublished sources; published XMLTV is
minified. Completely empty tabs fall back to the built-in layout for that kind; a tab that still
contains comments or other Liquid is used as written.

Reusable music video credit templates use Liquid to generate subtitles in ASS format. They expose
bounded catalog metadata, source duration converted from persisted milliseconds, and channel resolution. Isolated, resource-limited
rendering escapes metadata text and disables file-loading tags. Generated credits take precedence
over ordinary subtitles on music videos and force channel-wide Burn mode. Source-relative cues do not restart when viewers tune in. Templates have unique
case-insensitive names and cannot be deleted while referenced; existing resources inherit disabled
subtitle/credit defaults without changing normalization or playback cursor state.
Draft previews offer at most 12 available catalog music videos in newest-added order and use the
saved default encoding profile’s video geometry with system fonts, without requiring a channel.
The still-image preview does not encode audio. Explicit legacy preview channel IDs remain supported.
Credit references are validated without global assignment graph reads. Content and sequence cursor
fingerprints exclude subtitle preferences, preserving sequence counts, entry positions, and completion.
Channel credits or effective program credits in the prepared guide override the runtime subtitle mode
without changing the saved preference. Disabling credits restores that preference on reconciliation.
Worker configuration delivery and playout publication are serialized per channel; startup rechecks
the effective subtitle mode inside that boundary. Incompatible workers stop before replacement
playout is published and resume after synchronization. Failed restarts remain pending for
reconciliation to retry, including when a forcibly stopped worker has not yet exited;
HLS rendition metadata follows the active worker mode. No per-item worker contract change is needed.

Shared subtitle editors present mutually exclusive policy radio cards, explicit per-field
Inherit/Any/Specific choices with inline selection help,
and a music-video credits disclosure-style panel (channel switch; program Inherit/Off/On).
Channel Presentation precedes the media selection preview. Credits reuse the shared disclosure
motion for expansion, collapse, rapid changes, focus recovery, and reduced-motion preferences.
Selection rules hide for Off without clearing completed preferences; the credits template picker
appears only for On and requires a selection before saving. Specific
languages lazily load the existing ISO inventory, search names and aliases with bounded rendered
results, and preserve saved codes. Explicit editor resets restore the language input’s local search
and validation state even when the stored code is unchanged. Edited languages block saving until
the inventory finishes loading; unchanged saved codes remain valid. Load failure permits code-only
entry, and completion after the language control is removed cannot restore a cleared rule.
Incomplete rules block channel and program saves, including
nested editors; Off retains completed rules while hiding their controls. Channel-only Presentation owns
Burn/Convert and fonts. These controls retain the existing preference payloads and selection rules.

The on-demand subtitle selection preview evaluates one chosen indexed video across its physical
parts with explicit channel and outer-to-inner program preference snapshots (up to 64 ancestors
plus the current draft). Eligibility reasons, ranking, deduplication, and inheritance share playback
helpers. The authenticated read-only endpoint retrieves only the chosen media metadata, returns
path-free track details, and never probes files, prepares assets, materializes schedules, or changes
playback issues. UI context follows saved sequence references, prevents repeated IDs, and qualifies
VobSub streams resolved during preparation; changed drafts invalidate prior results. A shared
disclosure searches indexed metadata with a bounded 12-video poster carousel and the catalog’s
non-title match explanations; selecting a card checks the
current draft without a separate submission. While expanded, preference and inheritance edits
coalesce before automatically rechecking the selected video; invalid drafts and collapsed previews
pause checks, and superseded responses cannot replace newer results.

Optional channel/program subtitle titles use case-insensitive literal substring matching against
recorded track titles, alongside strict language, policy, and physical-part constraints. Omitted
titles inherit independently; null clears an inherited title. No matching eligible track omits
subtitles with a contextual preparation issue; preparation retries retain the title constraint.
Existing ranking and attempt limits remain unchanged. Media details deduplicate subtitle records
and display titles, language badges, stream indexes, source/format, multipart-only part labels,
and disposition flags without inferring content from names or probing packets during playback.

Playback preparation batches catalog retrieval, writes content-addressed assets before publishing
playout, and records contextual per-item failures while allowing video to continue. Selected sidecars
are opened against the configured library playback root (falling back to its scan root), rejecting
symlinks, canonical root escapes, and nonregular files. Both VobSub members are validated before
copying; immutable snapshots are streamed from those descriptors and probed before publication.
Versioned cache keys prevent reuse of snapshots created before this boundary check. Unreadable
or ambiguous subtitle streams are omitted. Subtitle metadata failures publish video without subtitles,
and optional asset cleanup failures do not block synchronization. Rendering runs
in two workers with at most 32 queued requests. Queue saturation omits optional credits for that pass;
reconciliation retries rendering, while interactive requests receive a retryable 503. Obsolete assets
are reclaimed only without active worker ownership, comparing canonical paths so symlinked playback
roots retain referenced files. Channel fonts folders pass through to the
worker. The built-in credit template uses Noto Sans and Noto Mono from the Docker image;
font upgrades update only the protected built-in template, preserving authored copies.
Convert playlists advertise a neutral subtitle rendition because program languages may
vary; Burn playlists omit subtitle rendition metadata.

Playback and scheduling use the lowest-index non-artwork video for duration and resolution. Native stream
measurements take precedence over valid plain Matroska DURATION tags, then language-suffixed tags
such as DURATION-eng in stable key order. Invalid tags do not hide other valid candidates.
Track display names prefer plain title, then language-suffixed title tags, then MP4 handler_name.
All recognized names are also retained as case-insensitively deduplicated title aliases, each bounded
to 512 characters, for audio preference matching.
Playout explicitly selects the same real video index for each physical part through the existing
batched stream-metadata read shared with audio selection. A later video never supplies timing
or geometry for the selected video. The probe
requests all stream tags and audio channel counts while retaining its 256 KiB output cap.
When exactly one non-artwork video exists and its duration is unknown, a valid container duration
supplies the scheduling fallback; truncated stream lists never qualify. Audio and subtitle durations
never supply a fallback, and the unmeasured video stream retains a null duration. Scans report a
per-file warning when any measured audio track differs from a measured video duration by more than
thirty seconds, including on cached scans, without excluding the item. Container-only timing does
not qualify for audio/video mismatch warnings or silent-tail assessment. Managed fallback-filler
uploads still require a measured video-stream duration.
The library warning banner displays at most ten issues inline; a dedicated dialog shows the full list.
Before consulting visual caches, each scan suppresses a duration finding when all measured audio
tracks are at least 95% of the video duration and at most thirty seconds longer. Equality qualifies;
unknown audio durations are not measured tracks. This rule does not depend on alignment or start
offsets and reports within-duration-tolerance. Existing visual caches remain available for fallback.
For larger differences, audio tracks ending within thirty seconds of one another, all before a single non-artwork video
stream ends, are eligible for silent-tail assessment when the earliest audio ends more than thirty
seconds before the video duration. FFmpeg decodes every frame after the earliest audio ending,
requiring at least 90% black pixels in every frame throughout the tail and complete decoded coverage
before suppressing a finding. The pixel darkness threshold remains 0.03. This visual heuristic
includes sparse white credits but does not identify credits or establish audio completeness.
The shared probe queue bounds concurrency; decoding is single-threaded, limited to 120 seconds of
source, 30 seconds of wall time, and 1 MiB per output stream. Files are opened through validated
inherited descriptors and their identities checked before and after inspection. Missing timing,
multiple video tracks, nonqualifying frames, excessive tails, and failed inspection never qualify for
visual suppression.
Migration 0034 adds physical-file assessments keyed by library and relative path.
Migration 0035 clears unaccepted not-black and uncertain cached results for reassessment on the next
scan, preserving manual acceptance, prior black results, and scan history. New qualifying results
use mostly-black; legacy black results remain supported. One batch read
per scan loads cached outcomes; reconciliation persists them transactionally in bounded batches.
Migration 0036 adds ignored_media_issues keyed by library, normalized relative path, and issue code,
migrating explicit silent-ending acceptance without changing cached results or historical scans.
General ignore decisions are authoritative; the legacy acceptance endpoint and field remain compatible.
Media issue and tail-assessment fingerprints use size and modification time within their
library/path scope, independently of the technical probe-cache version. The fixed identity-format
marker preserves existing decisions across probe upgrades without a database migration. Visual
results are reused only with a reusable technical probe; refreshing probe measurements also
refreshes visual inspection so an assessment cannot describe an outdated interval or stream. Mapped
remote scans reassess duration health even when technical probes are cached, preserving unresolved
findings and applicable prior tail decisions. Their mapped-file stats also supply the shared physical
issue identity, so reconciliation retains ignores for unchanged files and expires only changed inputs,
independently of provider etags and technical probe-cache refreshes;
metadata uses relevant media/NFO inputs and sidecar absence;
Multipart decisions include ordered member identities; show conflicts include participating metadata.
Unavailable inputs include observable identity and stable availability state rather than error messages.
One decision read per reconciliation applies decisions transactionally with health counts and scan
history. Complete scans expire resolved decisions; partial scans retain unobserved decisions. Changed
inputs and accepted source replacement invalidate decisions, independently of scan-history pruning.
The shared eligibility allowlist excludes directory/source failures, global probe resource/executable
failures, lifecycle diagnostics, source approvals, and removal reconciliation. Ignoring changes only
attention counts and presentation, never playability, scheduling eligibility, or catalog conflicts.
The library-scoped media-issue operation validates the latest finding and fingerprint, rejecting stale
requests, active scans, and candidate sources. The full issues dialog offers Ignore issue and manually
ignored findings offer Restore issue under Suppressed issues, accessible from both Show all issues
and Last scan. Automatic suppressions have
no manual override. Restoration removes the explicit ignore immediately; subsequent scans may apply
automatic suppression again. Live library events refresh the transactionally updated health state.
The additive scan-issue contract exposes ignoreState alongside the compatible tail assessment.
Probe contract version 9 refreshes older successful probe caches on the next library scan, including
previously omitted audio durations, channel counts, alternate track names, and audio-description flags. Failed probes retry regardless of version.

An NFO runtime does not make an item schedulable. A new or changed file without a finite video
duration or eligible container fallback of at most 366 days and a usable video stream remains
browsable, but scheduling excludes it and reports a scan diagnostic. This bound also prevents corrupt
probe output from overflowing scheduling arithmetic.

Successful probes are cached by library and relative path using size, modification time, and probe-contract
version. Persistent probe and subtitle snapshot keys exclude device/inode identifiers so remounts
do not invalidate unchanged files. Active source-read and scan-root identity checks retain those
identifiers to detect replacement during an operation. Legacy identity-based hashes refresh once on
next use; a same-size replacement preserving modification time is not detected by these cache keys.
Failed media probes move to the end of the scan for up to three total attempts per physical
file. Each retry pass waits for the preceding pass to finish and uses the same concurrency limit.
Recovered files retain measured metadata without stale failure diagnostics; exhausted files retain
one final probe diagnostic. Cancellation, an unavailable probe executable, and system resource
exhaustion do not trigger retries. Progress counts completed files rather than attempts and remains
in processing until deferred files settle. Pending and failed probes are also retried during startup
backfill and later scans. Probe work is globally bounded to two processes by default, with a
15-second deadline and 256 KiB output limit per attempt.

### Metadata normalization and limits

Moirai normalizes values before persistence:

- Common genre spelling aliases collapse into stable facets. For example, `Sci-Fi` and
  `Science Fiction`, `Rom-Com` and `Romantic Comedy`, and `TVMovie` and `TV Movie` share their
  respective facets. `Sport` and `Sports` share the `sports` key and `Sports` facet, including
  saved query normalization. `Action & Adventure` and its saved `action-adventure` key resolve to
  `adventure`, while standalone `Action` stays separate. Metadata version 14 refreshes existing
  indexes on their next scan.
  Related but distinct genres remain separate.
- Repeated metadata values and people credits are deduplicated without regard to case.
- Invalid or out-of-range numeric values are ignored and reported as scan diagnostics.
- Release years fall back from documented release fields to filename years where appropriate.
- Show groups derive an observed year range from show and episode metadata.
- Fallback sort titles omit punctuation, symbols, and leading English articles `A`, `An`, and `The`
  while preserving explicit NFO sort titles.

Each scan fingerprints the final normalized item record as well as its source files and measured
technical identity. A parser or normalization change that alters persisted metadata therefore
refreshes the indexed item even when the source file sizes and modification times are unchanged.

Multipart suffixes using `disc`, `part`, `cd`, `dvd`, or `disk` form one logical item only when
preceded by a nonempty name prefix. Bare names such as `Disc 2.mp4` remain standalone videos. A valid
sequence starts at 1, is contiguous, contains at least two parts, has no duplicate part numbers, and
is limited to 128 files. Valid parts contribute one aggregate scheduling duration, which must remain
within the same 366-day bound, and play in number order. Incomplete, ambiguous, or overlong sequences
remain browsable but are excluded from scheduling. IDs of absorbed physical members remain aliases so
existing authored item references continue to resolve.

A show folder is the structural identity of a series. Provider IDs from `tvshow.nfo` remain metadata;
reusing one provider ID in separate folders produces a Status warning rather than merging the shows.

Input limits protect parser, database, and guide memory:

| Value                   |          Limit |
| ----------------------- | -------------: |
| NFO file                |          2 MiB |
| Indexed scalar field    | 512 characters |
| Plot                    |         16 KiB |
| Metadata list           |    128 entries |
| People-credit list      |    512 entries |
| XMLTV description       |          4 KiB |
| Measured media duration |       366 days |

Oversized or invalid sidecars produce a scan diagnostic. The corresponding media item can still be
indexed with filename-derived metadata.

### Artwork

The scanner recognizes conventional poster, cover, default, movie, show, folder, thumbnail, fanart,
landscape, and season artwork aliases in AVIF, BMP, GIF, JPEG variants, PNG, TIFF, and WebP. `thumb`
and `-thumb` remain last-resort poster aliases. Poster, landscape, and fanart files are stored
independently; the primary artwork path remains poster, then landscape, then fanart. Safe local
primary artwork references in NFO files take precedence over those aliases. SVG is not served because
it can contain active content. Missing artwork uses a UI placeholder. The public artwork endpoint
accepts an optional `role` of poster, landscape, or fanart. Group poster requests fall back to the
primary artwork path when the dedicated poster column is empty. Guide listings use that poster URL,
or the primary `artworkUrl` on older media snapshots that predate role fields.
Artwork cache entries isolate each role, including stale fallback and replacement cleanup;
requests without a role retain the existing primary-artwork cache paths.

Artwork is transformed on demand into metadata-free JPEG variants:

- 64-pixel picker thumbnails;
- 240-pixel media cards;
- 400-pixel detail posters;
- a compatibility variant for downstream output;
- 1×, 2×, and 3× densities, capped at 1200 pixels without upscaling.

Animation is reduced to its first frame. Input is limited to 25 MiB and 64 megapixels. Four artwork
transforms run concurrently by default.

The persistent cache defaults to 2 GiB and uses least-recently-accessed eviction. Versioned cache
hits do not reopen the media source, so viewed artwork remains available during a temporary source
outage. Missing cache entries rebuild on demand. Confirmed media removals and library deletion purge
their cache directories; bounded maintenance removes orphaned entries left by interrupted work.

### Path safety

Media, sidecars, artwork, and previews must remain beneath the configured library root. Moirai opens
validated files without following symlinks and checks their identity again after opening. This
prevents a later path replacement from redirecting an in-progress NFO read, artwork transform, or
preview stream outside the library.

## Scanning and source health

### Change detection

Enabled libraries use live filesystem events as the primary change signal:

- macOS uses one recursive FSEvents stream.
- Other supported platforms use Chokidar.
- A full integrity scan runs daily while the watcher is healthy.

Events are debounced into reconciliation scans. Unsupported filesystems and watcher resource errors
switch the library to a visible periodic-scan fallback, every three hours by default, with
exponential watcher retries. A manual scan is always available. Full background scans are scheduled
from completion and are not queued behind an active scan.

Only one scan per library runs at a time. Overlapping requests are coalesced and deduplicated.
Traversal, probing, library deletion, and shutdown support cooperative cancellation. Watcher closure,
queued library operations, and active scans share a bounded cancellation grace period.

Ordinary missing items receive three healthy observations at least 30 minutes apart before removal.
After the first full scan identifies a missing item, follow-up observations check only the physical
paths stored for current tombstones. These checks verify source identity and file presence without
traversing the library, parsing metadata, processing artwork, probing media, or adding scan-history
records. A restored or inconclusive path requests a normal reconciliation scan. Large removals and
source-identity changes continue to require explicit operator approval. Library banners distinguish
source approval and acceptance from missing-media observation and removal approval; source changes
do not display the unrelated pending-removal count. While that banner is active, scan attention
omits duplicate source-approval and removal notices, preserving other failures and full scan history.
Large removals also receive
heal-only path checks: files found present return to scheduling immediately, while absent files are
never advanced toward deletion and remain protected behind operator approval.

### Resource pressure

Moirai protects essential work when the process approaches file, process, or storage limits. On
`EMFILE`, `ENFILE`, or `ENOSPC`, it can:

1. Suspend live watchers.
2. Pause new artwork transforms.
3. Retire idle scheduling workers.
4. Retry the essential operation.
5. Release live-status sockets only if the first retry also fails.

Active playback, SQLite, HTTP service, and logging are not shed. Optional work resumes after a
cooldown. Repeated system probe failures are coalesced into one partial-scan diagnostic.

### Missing media and reconciliation

One incomplete network listing must not erase the catalog. When an indexed item disappears:

1. It becomes unavailable immediately.
2. Moirai creates a tombstone bound to the accepted source root.
3. Ordinary deletion requires three conclusive observations at least 30 minutes apart.
4. A partial or failed scan breaks the confirmation streak.
5. A targeted check that finds the file again requests a normal scan, which clears the tombstone and
   refreshes its indexed metadata.

Large changes require explicit review. This includes:

- more than 10 missing items and more than 20% of the prior index;
- an empty result from a previously populated library;
- a configured scan-root change.

For a large removal, 30-minute targeted checks restore any suspect item whose physical path is
present without traversing the source, refreshing metadata, or probing media. Items that remain
absent still require explicit approval and are never deleted by these heal-only checks.

Confirming removals retires the current scan's removal warning without clearing unrelated issues.
The library attention banner omits resolved removal diagnostics, including stale alerts left by
older versions; historical scan issues remain unchanged.

Candidate roots are inspected without mixing their entries into the accepted index. Acceptance is
bound to the reviewed root and manifest, so a stale confirmation cannot approve different content.
A harmless remount at the same canonical root may change device or inode diagnostics without
requiring approval, provided the paths and content remain consistent.

If the process stops during a scan, startup marks that scan failed and schedules a recovery scan for
the enabled library. Completed scan history is retained for 30 days or 2,000 entries per library by
default. Running scans are never pruned. The library’s Last scan status block opens a scrollable
scan-history dialog with results, counts, and retained issues. Catalog pagination stays pinned
to the viewport bottom on desktop and mobile, with space reserved below the media list.

### Scheduling during outages

Unavailable or unconfirmed media is excluded from new selection without advancing its playback
cursor. Authored references remain intact. When the source returns, scheduling resumes
deterministically from the prior position.

A healthy recovery scan immediately rechecks dependent materialized timelines, even when catalog
rows did not change. Existing committed programming can remain available from retained metadata
during a temporary outage; newly authoritative output still requires a healthy, contiguous timeline.
Missing measured durations exclude only the affected media and retain per-item diagnostics; playable
items continue to populate the committed schedule. When changed catalog facts can refill an entirely
dead-air future caused by unavailable or unprobed media, materialization retries immediately if its
authored resources have not changed since the last commit. Unchanged empty results are not repeatedly
regenerated, and pending authored edits retain their normal application boundary.

## Persistence

SQLite stores:

- libraries and accepted or candidate source identities;
- scan runs, tombstones, reconciliation state, and catalog conflicts;
- show, season, artist, and album groups; media items and multipart aliases; genres, people,
  subtitle inventory, and technical probes;
- channels, reusable encoding profiles, and effective normalization settings;
- reusable music video credit templates;
- reusable XMLTV guide templates and the single default assignment;
- programs, templates, slots, boundaries, and channel template stacks;
- playback-selection state and committed timeline segments;
- playback settings.

Frequently queried metadata uses dedicated columns. Provider-specific metadata and composable
scheduling policies use validated JSON contracts. Foreign keys, WAL mode, a busy timeout,
migrations, and transactional reconciliation are enabled.

Library, program, and template names are unique by normalized case-insensitive keys. Channel names
may repeat. Channel numbers are unique under case folding because they own public stream identities.
Legacy collisions remain readable and appear on Status instead of preventing startup.

The added date of a media item is the earlier of its file modification time and first successful
indexing time.

The media-probe migration removes legacy NFO-derived durations and invalidates future materialized
output. Enabled libraries with pending probes receive automatic backfill scans. Compatibility
migrations preserve authored schedules, folder-backed show identities where they can be matched, and
persistent playback cursors.

Run one Moirai process against a local SQLite file. Replicas and network-hosted SQLite databases are
not supported.

## Scheduling model

### Authored configuration

The authored hierarchy is:

```text
Channel
  └─ ordered schedule layers
       ├─ conditional templates or programs
       └─ base template or program
            └─ nominal slots when a template is selected
```

The Programs management view reads one catalog page through a scheduling read worker and virtualizes
it with TanStack Virtual. The worker filters and sorts a lightweight index of stored Program
definitions and authored reference counts across the full catalog. Search uses Program names, type
and definition labels, including the source of Similar Items. Health, item counts, and media samples
are computed only for the returned rows and their eligible dependencies. Programs and Templates
share numbered pagination with 10, 20, and 50 entries per page, defaulting to 20. Both keep the first, current,
and last pages available in longer lists. Program search, type, Content subtype, direct-reference
usage, sorting, pagination, and inspector selection are URL-backed. Program editor links preserve
the catalog state. The shared inspector uses type-specific detail
components, an inline desktop layout, and a focus-trapped drawer on smaller viewports. A separate
worker read loads the selected Program and its direct relationships even when it is outside the
current page. Workers read from a SQLite snapshot. The main-thread fallback retries once if a
separate connection commits during the read. Only the selected Program loads paginated usage
details. Content and Theme inspectors resolve the source library independently through the shared
library store, with a retry on load failure. The editor continues to load all Program definitions
for its source pickers.
Page and inspection reads reuse decoded embeddings by library within each worker's catalog
revision. Committed sets and authored concepts are loaded separately for the relevant Programs.
Semantic previews remain samples rather than committed sets, and inspection does not alter generation.
Sequence previews sample distinct media across child previews in source order, bounded by the shared
preview limit, without running selection or changing sequence counts. Chance steps at 0% are excluded
from aggregate Sequence health, item counts, source previews, catalog loads, and schedule input
fingerprints. Authored references still participate in validation. Sequence inspection also shows
ordered, numbered source blocks with responsive thumbnails from eligible source statuses and a sum
of configured selections per cycle. Selecting a source loads its own inspection.
Inspector, list, and editor deletion use the shared permanent-deletion modal confirmation.

A program separates content eligibility from selection behavior. Content sources include:

- one media item;
- a hand-picked library collection bounded by the configured item limit;
- one show or season;
- a bounded set of shows or seasons;
- a library query;
- a counted, repeating sequence of other programs.

Library search uses a separate optional `search` parameter; the existing `name` filter remains
title-only. Catalog search uses an FTS5 prefix index of titles, plots, genres, people, and group labels,
kept in sync from catalog writes. TV Library search and mixed Program source searches paginate one
set ordered by show title, season number, then episode season and episode number.
Mixed results match group titles and plots independently of episode metadata and retain substring
fallback for each result type. Active Library filters require a matching group to contain an episode
that satisfies those filters. Season and episode cards include their owning show, and the exclusions
drawer narrows the mixed results by type. Dedicated Program group searches keep descendant genre and credit
matching. Live FTS triggers skip artwork-only item updates and group updates that do not
change searchable text; scan persist defers those triggers and rebuilds `catalog_search` once for the
library. Library listings read a stored `item_count` updated at scan commit instead of counting media
rows on every request. The web shell ignores in-progress `scan.changed` events when refreshing the
library list. When prefix matching finds nothing, the same filters fall back to substring
`LIKE` so queries such as `ein` still match `Seinfeld`. Music-video libraries keep credit and album matching, including
Unicode folding. Search results skip A–Z navigation aggregation. Catalog and source-picker item
searches share those predicates. Catalog and source-picker searches skip fetching a page after the
final match count is zero. Hierarchy browsing uses library-scoped indexes to count direct child
groups and items. Group source searches use the same indexes to check genre and credit matches on
media in each group and its immediate child groups. Search results carry optional match reasons,
resolved in page-bounded batches only while searching. Cards share the same formatter and virtualized
rows account for the extra explanation line.
Shared catalog filters support inclusive minimumDurationSeconds and maximumDurationSeconds bounds
against indexed playback duration, including fractional media durations. Bounds are optional,
nonnegative safe whole seconds with minimum no greater than maximum; unknown durations are excluded
when either bound is set. The shared hours/minutes/seconds editor preserves bounds in library URLs,
recursive selection, dynamic programs, similarity candidate filters, and Quick Setup. SQL catalog
queries and in-memory scheduling apply the same rules, without additional per-item queries. Existing
saved filters omit the bounds and remain unrestricted without migration.

Actor filters optionally restrict matches to the first ten normalized, deduplicated cast credits.
Explicit billing order sorts first; tied and missing billing values retain metadata order. The shared
cast helper supplies display metadata and a deterministic SQLite predicate, without additional
queries, schema changes, or rescanning. Scheduling uses snapshot display cast, falling back to the
actor sequence for older snapshots. The option persists through Library URLs, recursive selection,
Programs, similarity filters, and Quick Setup; inactive flags do not alter playback identities.
Scheduling input fingerprints retain ordered cast names when they differ from the legacy actor
sequence, so billing edits invalidate future programming without treating role or display-only edits
as programming changes. Existing committed output keeps its normal application boundary and cursors.

Indexed-date filters normalize accepted UTC and offset timestamps to canonical UTC bounds before SQL
comparison. Shared boundary math rounds finer-than-millisecond bounds upward, preserving inclusive
starts and exclusive ends against millisecond catalog records. Browsing, recursive selection, and
in-memory scheduling use the same boundaries without extra queries or replacing the catalog index.

Recursive Add All selection applies the same search and filters as browsing. For TV searches it
preserves the displayed episode order and uses the total episode count to determine availability. Music-video Artist
and Album filters are shared by Library, Programs, and Quick Setup and evaluated against the same
credits and hierarchy labels in SQL and scheduling. Music matching shares Unicode lowercase
conversion across SQL, explanations, and scheduling, preserving accents and literal punctuation.
Absent filters preserve saved selection state;
these additions need no database migration or rescan.

Library-query, selected-item, selected-group and AI Content sources share an optional exclusion set
in Program configuration JSON. It retains up to 25,000 item IDs and 1,000 group IDs. Saves validate
new references against the source library in batches and retain existing references that later
disappear. Matching resolves absorbed item aliases and excludes group descendants using current
catalog ancestry, including descendants indexed after the Program was saved. Query limits apply to
remaining indexed matches before availability and duration checks. Scheduling, status, live query
previews and media usage share these rules. An entirely excluded source reports empty. Changes use
the normal schedule regeneration boundary and reconcile candidate membership against saved cursors.
Schedule generation and previews resolve missing sequential cursor IDs through the alias index at
the selected playback boundary, using only targets already in the cached catalog. Status and query
previews only resolve authored IDs.
The editor shares one library browser and exclusion review across the four sources. Manage exclusions
opens Current, followed by AI Results when applicable, Browse Library, and Exclusions. Current
resolves unsaved membership through a read-only scheduling-worker operation, applying canonical
identity, exclusions, source ordering, and query limits before projecting and paging the hierarchy.
Only groups with included descendants appear, and browsing never expands beyond current membership.
Page metadata is read in batches; unavailable indexed media remain visible and missing references
are omitted. Empty selections need no membership request. Exclusion edits immediately remove affected
Current or Exclusions rows while retaining the surrounding keyed rows, artwork, scroll position, and
available actions during background reconciliation. Initial loads and navigation have separate loading
states; background failures retain the list with an inline retry. Superseded responses cannot replace
newer draft membership. Catalog refreshes also reconcile Current without changing persistent playback
state. The drawer keeps
pagination in its footer and uses shared catalog previews for indexed items. It
resolves saved item aliases when opening the exclusions drawer, groups equivalent item references
for review, and restores all references to the same indexed item together. Legacy AI cursor
fingerprints remain compatible across exclusion-only edits without a database migration.
Program saves, catalog selection, query previews, and AI requests have route-specific JSON size
limits that account for both their inclusion and exclusion lists. Schema limits still cap entries.

Library catalog pages can add one page-local selection or every recursively matching filtered item
to a selected-items program. Catalog cards also expose a single-item or single-group add control
that opens the same destination dialog without entering selection mode. The same action is
available from media details. A destination can be
an existing selected-items program for that library or a newly named program with sequential,
shuffle, random, or viewing-weighted random ordering. The server canonicalizes and deduplicates item
references, appends them
atomically, and rejects the whole request when the resulting collection would exceed the configured
limit. `MOIRAI_MAX_EXPLICIT_MEDIA_ITEMS` defaults to 5,000 and may be set from 1 through the
25,000-item
contract ceiling.

Group artwork falls back to the immediate parent poster when the group has no artwork, consistently
across catalog browsing and program source pickers, without additional database queries. During music
video scans, artists without artwork inherit the first album poster in stable source order, falling
back to the first song poster only when no album artwork exists. The selected source fingerprint
also versions the artist artwork cache; rescans recompute the fallback when artwork changes.

Hierarchy browsing also supports page-local show, season, artist, and album selection. Group and
item selections remain separate, with an explicit kind selector on mixed pages. Recursive item
additions remain available on group-only pages as Add All Items. Group additions
create or atomically extend same-library selected-groups programs, deduplicate identifiers, validate
library ownership, and enforce the 1,000-group contract limit. New programs default to sequential
playback. Group references retain dynamic descendant membership; selected seasons play in episode
order without including unselected seasons. Failed saves retain the destination dialog. Music group reconciliation preserves existing IDs when
metadata-owned artist/album groups acquire matching folders; repeated scans retain those owners
without rewriting authored program references or adding database queries. Reconciliation indexes
stored music groups by ID, source key, and parent-scoped identity once per scan; claimed owners are
removed from lookup buckets to preserve first-match precedence and ambiguity checks without
repeated catalog-wide searches.

The selection endpoint preserves its JSON response and optionally negotiates SSE using
`Accept: text/event-stream`. Shared progress/result/error contracts carry normalized activity,
never provider text or partial matches. Search requests stream Responses events; compatible
endpoints returning JSON retain generic activity. Chat Completions retains generic activity.
The editor shows a spinner, elapsed minutes/seconds, and search/batch status. Estimated progress uses
the shared three-minute target, caps at 99% while running, and reaches 100% only on success. After
the target, the editor shows finishing-review status while retaining batch position. Result and
truncation messages remain compact and separate. The legacy JSON/SSE endpoint cancels upstream work on disconnect. The editor instead uses
administrator-owned generation jobs with idempotent client IDs and one-second status polling.
These survive browser disconnects; leaving the AI source, resetting, changing the prompt, or cancelling
aborts the job, including a start that has not been accepted yet.
Server shutdown cancels running work. Results expire one hour after completion; retention is
bounded to 32 jobs with two running per administrator. Cancellation frees the retained slot while
briefly blocking the same ID from starting late. GET and DELETE enforce creator ownership.
Program browser drafts retain AI fields, the prompt that produced the current selection, and the job ID under account/program-specific keys; earlier AI-only drafts migrate on first open.
Closing retains the draft; saving or resetting clears it. Restoration checks the saved program
revision and warns about conflicting edits. Save remains blocked while a job is pending. Editing the prompt after generation warns that saving retains the previous selection. Errors or incomplete streams preserve the previous selection. The shared exclusions drawer adds a searchable
AI Results tab that loads indexed cards on demand, distinguishing exclusions from missing results.
Excluding a result preserves the frozen selection so a restore can make it playable again. Missing
references can be removed from the draft. Older item-only AI removals appear in Excluded.
AI indexed-date ordering uses indexed timestamps in scheduling and status previews.
AI generation filters item IDs, absorbed multipart aliases and excluded group descendants before
retrieval or paid review. Both AI request paths cap the distinct item IDs across the legacy and
current fields. Retained-job identity uses that effective set, and the editor keeps it fixed while
a job is pending. Embedding coverage checks the eligible identities rather
than full-library vector counts. Empty AI selections can be saved and report empty health.
Similar Items and Theme retain their bounded, deduplicated item removals in configuration JSON.
Draft recovery and Reset include removals.
Similar Items and Theme expose a paged, searchable matching-pool review through scheduling workers,
using the same relevance pool as set generation without advancing seed state. Review is independent
of Quantity and per-consumer committed sets. Manual removals filter new and active sets, including
filler and catalog aliases; fully removed remaining sets may advance without modifying historical
seed membership. Catalog alias scopes include saved removal references even without committed
sets. Remaining-set counts resolve aliases and apply current removals without changing consumed
history, so restoring an unconsumed item makes it count again. Other semantic refinements retain
their existing future-set behavior.
The review drawer separates Matches from manually Removed items, retains missing references for
restoration, and applies changes through the parent program draft and existing save reconciliation.
The semantic editor keeps Quantity in one column. Cohesion / Variety and Exclusion strictness align
on a shared row beneath Preferences and Exclusions. Review matches sits at the right below the
carousels with the standard section spacing.
Matches and Removed use accessible tabs with active-panel labels and arrow, Home, and End navigation.
The footer keeps secondary Done dismissal at the right and optional destructive Clear All at the left.
Individual removals and restorations update the displayed page locally, preserving scroll position
and adjusting page offsets without reloading the matching pool.
Review requests retain the removal baseline captured when the scope opens or changes, so local
removals filter an unchanged relevance pool before paging instead of admitting newly ranked entries.
Starting a new search or returning from Removed captures the current removal list as a fresh baseline.
Removals persist across prompt, theme, source, filter, and library edits until explicitly restored.
The five-step result control requests a target of 50–250 confident matches, defaulting to 100;
the server validates the choice, keeps modest overages (up to 20% or 25 items, whichever is
smaller), and trims larger replies. Fewer suitable matches are accepted. Older requests without a
result target retain their previous behavior. Providers and models can offer few or many matches.
AI Order and Direction controls appear only for sequential selection; switching strategies retain
their values.

AI generation first interprets the prompt into bounded positive concepts, advisory constraints, and
up to 100 candidate identities without web search (30 for the non-search fast path). Non-search
discovery failures use local prompt
concepts without replaying the paid request; cancellation, authorization, configuration and spending
failures do not trigger that fallback. Identity
resolution checks the full library, including episode series/year/season/episode context; ambiguous
identities are not admitted. Two scoped catalog queries load identities, genres, keywords, ratings,
bounded plot excerpts and hierarchy. Plot excerpts improve local lexical ranking when embeddings
are incomplete; they are never included in provider candidate rows.
Current scoped media vectors and cached draft-query vectors reuse the existing local inference service;
AI concept requests start that service immediately and take priority over older pending drafts.
Failed scans leave semantic media inputs intact and do not enqueue re-embedding. Repeated relevant
catalog events may bring the background timer forward but never postpone an already scheduled run,
so a noisy scanner cannot starve the inference queue.
Query preparation waits at most ten seconds, never for whole-library backfill. Missing vectors fall
back to discovery and lexical ranking; coverage distinguishes missing query from media vectors.
Prompt-free diagnostics record stopped, paused, failed, or timed-out query preparation.

Retrieval fuses positive lexical and embedding ranks without a cosine exclusion threshold. Discovery
matches are retained first, ten percent of remaining shortlist capacity samples outside the ranked
head deterministically, and relevance fills the remainder. Limits are 1,000 movie/other items or 1,500
items for episode libraries. Discovery and exploration precede the ranked tail when byte limits apply.
The shortlist is approximate; metadata omissions are never treated as proof of feature absence.

Judging uses short request-local references, titles, years, types, genres and available ratings;
episode series declarations are shared within each batch. Plots and paths remain local. Complete
UTF-8 rows fit a 128 KiB total candidate budget, at most 500 candidates and 64 KiB per batch.
Production non-search selection reviews at most 1,000 candidates in 125-candidate batches with
at most two concurrent requests, then sends a bounded pool of direct and supporting picks through
one final quality pass. Each request limits completion output to 4,096 tokens.
An explicit Chat Completions JSON-schema mode sends strict phase-specific schemas where the configured
endpoint supports them; the default JSON-object and optional prompt-only modes retain local validation.
With search enabled, discovery and sequential review batches use no tools. Review returns confident
matches plus at most 30 promising uncertain candidates in total. Verification sends one targeted search
per candidate batch so episode series references stay unique within that request. Those requests share
the remaining sixteen-call allowance and stop when the allowance or the result ceiling is exhausted;
unverified candidates are omitted. A two-call reported overage is
tolerated per request and across the generation (eighteen calls total); this does not increase
requested allowances. Larger overruns fail atomically. Web-search runs have a 180-second target
and a per-provider hard deadline of 5, 7, 10, or 15 minutes, defaulting to 7. Research is not started after
the target; already-running research may finish. Search batches must all validate before
publishing; unknown references, failed batches and cancellation preserve the previous selection.
Non-search review stops starting batches after 210 seconds and ends in-flight review by 255 seconds,
leaving up to 45 seconds for final refinement within a 300-second hard deadline. It reviews its
shortlist despite early over-selection. Failed review batches do not prevent later batches from
running. If two completed invalid batches leave no validated work, one simplified 80-candidate
rescue may run before the review cutoff; ambiguous requests are never replayed. Completed batches
can yield a marked partial result. If final refinement fails or
times out, validated batch picks are published with a separate warning; valid empty final output
remains authoritative. User cancellation never publishes work.
All providers validate one complete JSON object, including when it is surrounded by prose, and
reject conflicting or unknown references.

The existing JSON/SSE selection response retains its fields and adds optional coverage counts,
shortlist limitation, optional local-discovery fallback, incomplete review and final refinement,
query and media embedding availability, and research-budget exhaustion. Progress includes local
preparation, discovery and batch position. Aggregate diagnostics record requests, reported token
usage, tool calls and duration, never prompts, catalogs, credentials or provider text. Per-request
accounting records discovery/review/verification phase, batch, requested allowance and reported tool/token usage;
non-search diagnostics also record safe phase outcomes, failure categories and request durations;
reported overruns produce warning logs. Retained jobs preserve typed, application-authored errors
(including HTTP status/configuration guidance) while hiding unexpected failures and provider bodies.
The one-shot route does the same on JSON and SSE, and it shares the generation concurrency cap.
Not-configured and capacity responses keep that application message and do not send Retry-After. The opt-in
`scripts/evaluate-ai.ts` compares frozen baseline prompting with the pipeline using labelled fixtures
and local embeddings, reporting retrieval recall separately from selection accuracy and resource use.
`scripts/compare-ai-models.ts` runs the same prompt through multiple explicit provider configurations
against one development library opened read-only. It shares cached media vectors, infers query vectors
in memory, and reports selected titles, overlap, coverage, timing, and reported usage without keys.
An opt-in bounded evaluation uses low-effort or disabled-thinking settings where supported, local
prompt concepts for slow planning models, per-request output ceilings and a private aggregate spending
reservation before each call. The comparison accepts an optional native Claude Messages protocol with
structured JSON output; its explicit four-field comparison config is separate from production Settings. Private diagnostic captures retain request timing, provider identity
when reported, usage and raw responses outside Git; the ordinary production path retains no such content.
Before full selections, it checks local assets and sends a bounded request to every configured model;
any failed check stops the comparison before full generation begins. An optional per-model prompt-only
JSON mode supports Chat Completions endpoints that reject the usual JSON-object response format.
Its opt-in diagnostic pass allows fifteen minutes per model and stores private, credential-redacted
request and response records outside the repository, without changing production deadlines.

Production AI configuration lives in a versioned, atomically written, owner-only file under the
persistent data directory. Settings keeps a separate key and preferences for OpenAI, Anthropic, xAI,
OpenRouter, and one Custom endpoint; only one is active. The read API exposes the first five and
last four characters of a saved key when at least five characters remain hidden; shorter keys use
a fully masked placeholder. Disabling AI
retains profiles, and forgetting a key requires confirmation before removing that secret. Provider
checks and settings writes run in order so overlapping actions cannot restore a forgotten key.
Known provider profiles resolve a current recommended model unless a saved override pins an explicit
ID. OpenAI defaults to GPT-6.2 Sol. GPT-6.2 Sol, GPT-6.1 Sol, and GPT-6 Sol use low reasoning effort
for non-search requests. Anthropic defaults to Claude Sonnet 5.5 and uses native Messages for
recommended and overridden models. Native Sonnet 5.5 requests use between-tools thinking to avoid
up-front reasoning. Older models retain disabled thinking. xAI defaults to Grok 4.7 and OpenRouter
defaults to DeepSeek V4.1 Flash 1017. OpenRouter non-search requests use a strict JSON schema with
reasoning disabled for DeepSeek V4.1 Flash 1017 and pinned DeepSeek V4 Pro 0813. A bounded no-search
connection check blocks confirmed authorization and request incompatibility while allowing temporary
failures with a persistent unverified warning. New generations capture the active profile; running
jobs retain theirs.
Optional protocol selection supports native Claude Messages structured output, and optional
prompt-only JSON mode supports Chat Completions endpoints without `response_format`.
Hosted research uses OpenAI or xAI Responses `web_search`, OpenRouter Responses
`openrouter:web_search`, or Anthropic Messages `web_search_20250305`. Each request asks the provider
to limit calls, and response usage is counted against the shared generation budget. Responses search
disables response storage; search-disabled Chat Completions and Anthropic Messages retain their
existing adapters. OpenRouter requests prefer latency routing for both API formats, with the Qwen
Venice exclusion retained. Custom endpoints use the search adapter for their selected API format. There is no
automatic paid retry. JSON mode is omitted for Responses search and custom temperature is omitted for
both paths. Saving a provider calls the model once for connection verification; saving Programs and
playback never call the model.

Selected-items programs retain chronological insertion batches separately from their effective order.
New selected-items programs in show libraries default to season/episode order; other libraries
default to oldest-added first. Existing saved programs and omitted-sort API configurations retain
their prior ordering. Programs may order by normalized title, exact release date with year fallback,
season/episode, descending variants of automatic fields, or a manually dragged order. Descending
date-added order reverses batches while preserving request order inside each batch. Automatic title and
release ordering is derived from current indexed metadata for both review and sequential playback.
Missing release dates sort last, and stable ties retain insertion order. Season/episode ordering groups
shows by normalized title and stable show identity, then compares numeric season and episode within
each show; descending reverses only those numeric comparisons. Missing hierarchy or numeric metadata
sorts last, season zero remains valid, and ties retain insertion order. Selected-media resolution and
scheduling catalog queries resolve the same show metadata through joins without additional queries.
Source-picker browsing and search expose that hierarchy before items enter the editor, keeping new
selections in the same order as saved previews and playback.
Sequential selection reveals an initially expanded Playback order disclosure with an active-order
summary and numbered selected items. Its automatic and manual controls share the review drawer's
component and draft state. Other source types explain their existing order. Sequence ordering
explains how child selection differs from placement of selections within the cycle.
The bounded program-overview carousel applies that same effective order before selecting its preview
items, so a refreshed overview immediately reflects saved automatic or manual ordering changes.

Adding more than five genuinely new items to an existing program requires confirmation of the
server-calculated addition. Duplicate references do not count toward that threshold, new programs
do not require confirmation, and a changed item set invalidates a stale confirmation without
mutating the program. Reordering the same additions also invalidates confirmation for sequential
programs, while shuffle and random programs compare additions as an unordered set.

Theme programs (`theme`) rank playable media from an explicit target library against a required,
trimmed theme of up to 500 characters. Optional library filters reuse the Library Query validation and
in-memory metadata matcher before semantic ranking, for both previews and new sets, without extra
database queries. Existing themes without filters retain their library-wide scope; filter edits do not
rewrite committed sets. The editor orders target library, filter configuration, theme, then refinements.
Theme programs share the semantic refinements, previews, retries, rotation, and immutable set lifecycle
below. Theme text uses the persistent concept-vector cache;
saved themes are retained during draft eviction. Catalog and embedding reads stay scoped to reachable
Programs and their libraries. Theme target libraries also contribute media and library attributes to
timeline change detection, so corrected runtimes stage regeneration at the normal application boundary.
The existing semantic preview/retry routes accept either configuration,
and the existing seed storage retains the originating configuration without a schema migration.

Similar Items programs (`similarity`) reference Content programs with explicit item collections or
frozen AI selections. Both use their remaining selected item IDs as semantic anchors and their source library for
same-kind candidates and embedding scope.
Update validation rejects changes to the saved source Program ID before persistence; source contents
and similarity settings remain editable.
They rank playable same-library, same-kind candidates using normalized BGE-small-en-v1.5 embeddings,
excluding source items. Optional library filters share Theme’s candidate matcher and validation,
without filtering the source anchors or adding scheduling queries. Missing filters preserve existing
behavior; edits apply to the next immutable set. The editor exposes a collapsed Additional filters
section after Source Program and loads genre choices on demand. Semantic text includes title, kind,
plot, genres, tags, and episode/music ancestor context, never paths or technical metadata. Input schema v2 budgets actual tokenizer output
within 510 content tokens (plus two special tokens), reserving 256 for the item overview, 64 for
identity, 96 for metadata, and 94 for ancestor context. A schema change regenerates cached vectors
asynchronously; committed sets remain immutable. A pinned Transformers.js CPU ONNX child process
uses CLS pooling, one inference thread, local-only assets, bounded batches, and idle/pressure retirement.
Process isolation allows the native runtime to reload safely after each retirement.
Every server build acquires and verifies immutable model artifacts and packages them, with the license,
in `apps/server/dist/embedding-model`. Docker copies that complete output, and native deployments
must retain it. Runtime resolves the bundle relative to the server module, independently of the working
or data directory; remote model loading is disabled and no runtime download fallback exists.
Verified existing build assets (or the previous local development cache) allow offline rebuilds.
Startup and catalog events backfill SQLite float32 vectors without a rescan, invalidating model,
input-schema, or semantic-text changes. Failed inputs remain distinguishable from pending work. The editor's explicit retry operation
requeues only failed relevant media and current refinement identities for one attempt; ready vectors
and committed seeds remain unchanged. The request wakes media reconciliation and invalidates the
scoped catalog cache.

Deterministic MMR blends centroid and maximum-anchor relevance equally, with variety lowering the
relevance weight from 1 to 0.55. A fixed 0.15 relevance band and positive anchor similarity constrain
exploration. New sets prefer candidates absent from the last ten completed or retired sets, then the
least-recent set represented in that bounded history before applying MMR. History travels in optional timeline cursor
state, survives pruning/restarts, and defaults to empty for older cursors. Replayed seed decisions
remain unchanged. Relevance maxima use reductions rather than argument spreading for large pools.
Optional soft preferences use the same local worker and a model-keyed SQLite prompt cache. Within
that fixed source-relevance band, ranking blends 70% source relevance and 30% preference similarity
before MMR. Semantic exclusions compare each candidate with every excluded concept and remove matches before
ranking. Strictness 0–100 lowers the cosine cutoff linearly from 0.8 to 0.5 (default 50 / 0.65).
This is an approximate semantic boundary, not a classification guarantee. The existing `hardExclusions`
wire key now stores semantic concepts; saved entries adopt this behavior only for future seed decisions.
Exclusions share the model-keyed prompt cache, and pending or failed concept inference blocks new
sets instead of silently ignoring filters. The editor previews both remaining and excluded candidates. Draft previews enqueue preferences asynchronously
and never commit seeds. Preference preparation/failure is visible through existing embedding events.
During library backfill, each batch of at most 20 media inferences is followed by up to 20 queued
refinement inferences, so new editor requests do not wait for the complete library pass and neither
queue monopolizes inference.
Migration 0032 adds the preference cache without rewriting media embeddings or committed seeds.
Migration 0033 repairs development databases that recorded earlier versions of 0031/0032 without
the timeline revision or preference error columns. It preserves cached vectors, seed membership,
timeline contents and cursors; startup resets only optimistic revision counters and transient
preference preparation errors.
Migration progress matches stored markers to the current journal, so extra historical markers
cannot cause a pending repair to be skipped.
Quantity defaults to 20 and accepts 1–500. Settings and source edits apply only to future decisions.
The editor retains raw exclusion text in the parent draft immediately, including unfinished comma
separators, while parsing concepts for debounced previews and save payloads. Text edits wait 750 ms;
other controls wait 250 ms without shortening a pending text delay. Superseded preview HTTP requests
are aborted and stale results ignored. Embedding events coalesce into serial, quiet sample refreshes
at most once per second; overview events also coalesce. Already queued inference may finish and cache
its result. Semantic selection
honors primary first-item fitting. Filler follows ranked ordering without replacement, carrying
oversized members ahead of later semantic sets while enforcing current source eligibility.

Each persistent scheduling consumer owns immutable, ordered seed generations in SQLite, including
across occurrence resets. Consumption advances only with committed timeline segments; previews and
rejected scheduling branches cannot consume entries. Seed decisions, timeline rows, and cursor deltas
commit atomically with a timeline revision check and unique generation/ordinal constraints. Rewinds
reuse persisted decisions. Retention preserves generations referenced by baseline or segment cursors
and later decisions. Committed entries resolve catalog compatibility aliases for playback while
recording consumption against the original seed IDs, so multipart reconciliation can complete an
existing set without rewriting its membership. Missing items remain unconsumed and produce
diagnostics instead of silently
changing a seed. The editor exposes preparation state and remaining schedule selections per consumer. Read-only draft
previews and overview carousels share bounded, cached semantic samples without writing seed state.
The API reports full related-pool and requested counts separately from the carousel limit; shortages
are shown only once preparation has settled. Catalog loading follows reachable sequence/similarity
references, reads vectors only from source libraries and retained seeds only for reachable Programs,
and caches refinement snapshots until catalog invalidation. Content-only scopes do no semantic reads. Worker cache identities include the reachable semantic
Program/library scope, so identical media pools cannot reuse another Program's seed history.
Nested consumers include the child Program identity. Deleted Program checkpoints remain replayable
without recreating owned seed rows. Deleting a channel schedule atomically removes that channel's
semantic seeds and membership alongside its timeline and cursors, then invalidates cached catalogs;
reassignment generates fresh decisions from current settings without affecting other channels.
Semantic recovery fingerprints track relevant availability while
excluding embedding changes unrelated to a channel's sources.

Selection strategies include sequential, deterministic shuffle without repeats, deterministic
random selection, and deterministic viewing-weighted random selection. Weighted selection retains
baseline odds for unseen content, blends episode and show preference equally, caps preference
influence below five times baseline, and avoids an immediate repeat when another item fits.
Persistent selection state remains separate from configuration, allowing a daily slot to resume
tomorrow instead of restarting.

Newly generated timeline material avoids scheduling the same exact media item concurrently on two
channels when another candidate is eligible for Shuffle, Random, Weighted random, Similar Items,
and Theme selections. Sequential content bypasses collision avoidance, including within shuffled
sequence blocks and all filler positions; existing filler fit and deferral rules still apply.
The optional channel schedule setting `avoidCrossChannelDuplicates` defaults to enabled when omitted
and can disable avoidance for that channel without removing its occupancy from other channels.
The setting persists in schedule JSON without a database migration. Policy and effective-setting
fingerprints stage updates at the normal daily boundary without resetting selection state.
The check covers primary and filler selection and rotates channel priority by day. When all remaining
primary Similar Items or Theme members are playable but collide, selection tries one subsequent set.
It retires the old remainder without carrying it forward only if the new set provides a noncolliding
item that fits; retired membership remains in bounded set history and can recur in future sets.
Unavailable members, ordinary fit rejection, and filler do not trigger early rollover. A failed,
unprepared, or wholly colliding next set retains the original selection fallback without advancing to
a new persisted set or leaking speculative warnings. Already committed guide entries are never
rewritten solely to remove a collision.

The Programs catalog is searchable and filterable by content, sequence, similarity, theme, or
external media type. External Media Programs provide one seekable HTTP video file, RTSP feed, or
unencrypted HTTP HLS feed as primary programming in a direct assignment or Template slot. Finite
items repeat using the normal fit rules. A file completely excluded by its boundary produces a
schedule issue even if filler covers the slot. Live items cover the resolved wall-clock interval, join
without seeking, and can reopen at the daily playout boundary. Timeline records identify the
Program and source format without a library item or selection cursor.

Migration 0047 adds nullable address storage and the materialized source format. Authenticated
Program details and save responses include the configured URL. The editor retains pending URL edits
with the Program's browser draft. URL rotations update the source and any supplied metadata
atomically. Backups preserve configured source URLs and validate them against the Program's source
type on restore. Older archives may have a missing URL.

External Media source types are editable on the same Program. A type change validates the saved
or submitted URL against the new format and records an immediate rebuild for each affected channel
in the same write. Migration 0051 stores pending source changes outside the backup configuration.
Reconciliation preserves elapsed coverage and finishes an unrelated on-air item before applying
the latest saved schedule. At publication, Moirai checks the worker's playback position and
restarts it if it has reached an airing with a superseded source format. A timeline commit must
match the pending change before consuming it.

Migration 0050 adds reusable JavaScript resolvers for existing HTTP live HLS Programs. Omission
of a resolver ID selects the built-in Direct URL path. Custom resolver storage and references are
validated on restore, and backups preserve enabled state while excluding runtime resolutions.
The management page can copy built-in or custom resolvers into new drafts with their script,
egress rules, and enabled state. Saving a copy creates a separate custom resolver.
Each demand-driven script run uses a short-lived QuickJS WebAssembly helper with bounded
execution, memory, and request volume. The parent brokers GET requests and validates returned
and child addresses against public rules or explicitly allowed LAN origins using pinned DNS.
Resolution is shared per Program and is refreshed on playlist demand before expiry or after
authorization failure. Presentation edits preserve active resolver sessions. Stable signed rendition
capabilities retain logical variant identity across rotations. A rejected segment is retried only
when its identity and byte range are still present in the refreshed playlist.
File ranges and HLS manifests and segments pass through the signed private listener. Each published
file input carries an opaque address revision, and requests for a superseded address fail before
reading bytes. HTTP redirects stay on their origin, and child requests may use a private address
only on the configured origin. The connection deadline covers DNS lookup, attempts to use
validated addresses, and receipt of response headers. Cancellation also stops waiting for DNS.
The connected peer determines whether child requests inherit LAN access.
HLS rendition links renew with each refresh and expire after two idle minutes or when their signed
parent expires. Before parsing, the proxy limits a playlist to 256 references and 64 variants.
It admits complete manifests within 1,024 outstanding references per signed feed and 8,192
references total. Lease reclamation removes expired references. For packed audio the proxy checks
for an AAC, MP3, AC-3, or E-AC-3 frame after the ID3 timestamp within the first 64 KiB.
Map-backed fMP4 playlists can use extensionless initialization and media URLs. The proxy removes explicit
`METHOD=NONE` declarations and publishes WebVTT segment URLs with the native `.vtt` suffix.
Caption segments can have a UTF-8 byte-order mark or contain only the WebVTT header.
RTSP live Programs accept `rtsp://` and `rtsps://` URLs. The native input client trusts peers
selected by an administrator and uses FFmpeg and FFprobe for RTSPS certificate handling. Moirai
resolves source addresses when the worker reaches an airing. Diagnostics retain the scheme, host,
and path and mask RTSP user info, query strings, and signed playback capabilities. If DNS returns
multiple admitted addresses, playback and recovery pin a peer that accepts a TCP connection to the
configured port or the protocol default (554 for RTSP and 322 for RTSPS). When an active live input
fails, Moirai checks for video with bounded retries while viewer demand and the airing remain
current, then restarts the worker after the feed returns.
Source health is tracked per External Media Program. A viewer tune or entry into a watched
airing can invoke an enabled HLS resolver’s optional `checkAvailability(inputUrl)` function.
The same check runs on shared resolver refreshes during viewing and during recovery. It uses
the existing QuickJS isolation, origin and request budgets with a 1.5 second target. A request
started within that budget can finish by two seconds. No new request or redirect starts during
the grace period. The script execution limit remains 1.5 seconds. Only
literal booleans confirm availability. Inconclusive results preserve playback eligibility and
cannot clear a provider outage. A negative result blocks cached renditions and media as well as
new resolutions. Direct inputs use normal playback evidence without a second startup probe.
There is no idle availability polling. Existing metadata collection is independent.

A confirmed outage at tune-in replaces the affected airing in the worker publication before
launch. A worker failure during viewing triggers the same substitution and a worker restart.
The publication revision includes the substituted segment ID. Gap playback loops or trims the
effective channel, global or bundled fallback video. The committed schedule and airing lookup
retain the original source so recovery can restore its playout at the current position.

Migration 0059 retains only confirmed provider outages and their start times across restarts.
Source and resolver changes invalidate saved outages. Display names can change independently.
Playback applies a provider decision immediately. Each resolver session saves one transition at
a time, coalescing newer decisions while the writer is busy. Failed writes retry after one, two
and four seconds, then wait for the next provider check. Closing the session cancels pending retries.
Runtime observations are excluded from configuration backups. A server restart clears the displayed
observations. The provider outage still blocks playback independently of the displayed result.

Viewer requests across all channels showing the same Program extend its active period in memory
by the existing 90-second client window, capped at the airing end. Watching fallback counts.
When a file header is validated during read-ahead, the upcoming airing can use the current
viewer's remaining activity window. Probe requests do not establish viewer activity.
Viewing does not change the check timestamp. Observations expire one hour after the latest
active period ends. Reads and retunes check expiry before reporting or extending activity.
The authenticated health read returns one row per Program. Unknown rows have null timestamps
and reasons. Status and Programs hide unknown results and keep disabled resolvers visible.
Opening either page never invokes scripts or requests media. Only transitions produce health logs.

Recovery includes seekable HTTP files. A signed probe checks up to 512 video packets from the
seek point and requires a presentation timestamp or frame interval reaching the scheduled offset.
If the worker reports early EOF during read-ahead, buffered video stays on air until the reported
end time. The replacement worker rejoins the scheduled position without
extending the airing. Explicit provider outages require positive confirmation before probing media.
The worker retains the fallback warnings used for recovery when a custom log filter is set.
A failure detected before airtime is held until the scheduled start. An idle worker retains the
failure until a viewer arrives or the airing ends. An unavailable RTSP source resolves to a
failed input with the original airing bounds, so the worker can hand off at the scheduled
boundary. RTSP callbacks rebase clock and overlay timing to the join position within the
original airing. RTSP health checks
negotiate the transport like the playback worker. Recovery can continue after a readiness timeout,
retains recent viewer timestamps, and uses generation-scoped segment URLs when restarting output.
Requests for the stable video or subtitle playlist keep recovery active after a worker failure.
Normal idle expiry cancels pending recovery, even if the last viewer is still in the activity window.
Recovery retries if capacity or playout preparation temporarily prevents worker startup. The shared
two-probe limit covers the source lookup, RTSP peer selection, and FFprobe process.
RTSP metadata hints persist for 24 hours in a private cache excluded from backups. A queued probe
uses the existing external probe limit while playback is idle and yields to a cold tune. Worker
callbacks load hints with the source address and attach them only for the same URL and admitted
peer. Saves that change the URL and live recovery discard stale hints. Programs with no eligible
metadata use the worker's normal probe.
Video and subtitle playlists share a channel’s published media and discontinuity sequence counters
across worker restarts. The first pipeline of the new worker marks the timestamp discontinuity.
A channel can set its initial HLS playlist size from 1 to 10 segments, defaulting to 3. The
adapter passes this to the worker's readiness marker logic. The readiness deadline includes one
target segment duration for each segment requested above the default. Changes mark a running
worker stale and apply on restart.
A tune that starts during an external live airing gets up to ten additional seconds for the source
probe and initial HLS buffer, capped at one third of the configured timeout.

Content definitions distinguish AI selections from explicit items, groups, and library queries.
The catalog sorts names alphabetically using media title normalization, ignoring punctuation and
leading A, An, or The.
Content rows expose
a bounded, ordered carousel of indexed media previews, including unavailable matches; sequence rows
show their authored child-program entries. Preview data is included in the scheduling status contract
without exposing playback paths or the full scheduling catalog. A program's type, content-source
type, and source library are fixed after creation; its name, source details, and selection behavior
remain editable. Standalone program and template
editors use document-scrolling page surfaces, while editors opened inside another scheduling workflow
remain modal. Client-authored scheduling identifiers retain UUID v4 generation on non-secure LAN
origins where the browser does not expose `crypto.randomUUID()`.

For example:

```text
Program: Weeknight Mix
  3 × Cheers episodes, sequential
  1 × movie collection, shuffle without repeats
  3 × Frasier episodes, sequential
  repeat
```

Sequences default to authored order and also support shuffled blocks, shuffled allocations with exact
per-entry quotas, proportional balanced rotation, and independent per-step Chance ordering. Shuffle
and Chance modes accept stable seeds and inherit channel regeneration randomness when unseeded. Balanced rotation avoids the previous entry when
another remains, breaking proportional-deficit ties by authored order. Counts measure leaf selections,
including nested sequences. Parent cycle state is bounded by entry count and persists independently
of child cursors. Chance yields at most one leaf selection per step in authored order. Repeating
Chance samples past empty passes in work bounded by entry count, and fit probes preserve the
current pass. A primary Chance search reuses proven empty subtrees and stops after 512 nested
entry probes without committing progress if no leaf was selected. Primary shuffled blocks retain their existing handoff rules. Explicit Ordered and legacy
omitted ordering preserve existing progress, including preference-bearing legacy fingerprints; ordering
changes restart the parent cycle without resetting child episode progress. User-guide example schedules
cover movie shuffles, genre double features, sitcom rotations, the four counted sequence modes, and a weekend
template variation.
Sequence editor and inspector previews generate a fresh sample day through the read-only scheduling
worker, scoped to reachable saved child Programs and an unsaved parent configuration. A four-hour
viewport scrolls across the local day, including DST variations. Optional sequence-entry paths on
timeline segments distinguish duplicate references and nested selections. Automatic refresh keys
exclude names and presentation preferences; previews never persist resources or advance channel state.


Selecting shows includes their descendant seasons. Selecting seasons includes their episodes.
Overlapping selections are deduplicated, and sequential episodes are ordered by season and episode
metadata. Missing references remain authored so they can recover later.

### Templates and channel layers

The Templates catalog sorts names alphabetically using the same media title normalization as
Programs, ignoring punctuation and leading A, An, or The. Both catalogs pin the toolbar and
pagination around a viewport-sized list. Templates keeps the list mounted while its editor is open
and preserves the URL-backed filters, pagination, and scroll position on return.
Channel Schedules uses the same viewport sizing to keep its header and search above the scrolling
list of all matching channels.

A template describes one nominal local day. Slots allocate time to programs, while explicit
boundaries describe how adjacent slots resolve against real media durations.
New editor templates share Quick Setup's allow-overrun item starts and finish-left boundaries with
unlimited drift. Added slots retain their source slot's settings and default new boundaries to
finish-left with unlimited drift. Geometry edits preserve explicit unlimited drift. Stored templates
and omitted-field API parsing retain their existing behavior.

A channel has an always-available base template or direct program. Conditional templates or programs stack above it and can use
nested date, month, weekday, annual-range, and time-range predicates. A no-program slot is transparent:
it falls through to the next lower layer. Its slot filler is therefore disabled.
Local clock changes split the scheduling day into intervals with a constant UTC offset. Pairs of
repeated time boundaries have distinct instants for playback, continuation, and guide listings.
Skipped wall-clock times contribute no airtime.
Direct program assignments resolve to stable, transient single-slot daily templates for preview,
guide, and materialization. They use the standard new-template start and midnight boundary defaults
without creating saved templates. Existing template assignments remain unchanged after upgrade.
New schedule drafts suggest a base assignment by channel name: suitable templates take priority,
then suitable direct programs. Each catalog ranks normalized exact matches, full channel-name
phrases, and close spelling; ties retain catalog order. When neither catalog has a suitable name,
the draft falls back to the closest template or, if none exists, the closest program. The suggestion
does not replace saved assignments or change how conditional layers are initialized.

Example:

```text
Higher layer: Holiday Movies
  Conditions: December AND 12:00–17:00

Base layer: General Movies
  Applies whenever no higher layer supplies programming
```

### Boundaries, drift, and filler

Supported boundary policies are:

- `hard`: begin the next slot exactly at the nominal boundary.
- `finish-left`: allow the outgoing item to finish within finite or unlimited drift.
- `favor-right`: favor an item boundary for incoming content.

A finite `finish-left` boundary may use `favor-right` as a fallback with a separate early-start
limit. Resolution first looks for an eligible outgoing item that can finish within the ordinary late
drift. If none can, incoming programming may begin at the current item boundary only when that handoff
is within the configured early limit. Unlimited `finish-left` boundaries cannot use this fallback.
Template fallback searches also honor the slot's fit or overrun tolerance. Existing template
policies without early fallback and explicit slot truncation keep their established selection rules.

Boundary drift affects the immediately adjacent slot. The following nominal boundary remains an
anchor. Unlimited drift is valid only for finishing outgoing content and may allow that item to cross
midnight.

Example with a hard boundary and filler:

```text
17:42  Primary movie ends
17:42  Interruptible filler begins
18:00  Filler stops; next primary slot begins
```

Filler has separate selection state and never delays primary content. By default it prefers the
longest deterministic candidate that fits, then permits truncation according to its configured
policy.
Boundary rejection warnings are emitted only for time still unfilled after filler runs. A successful
primary-to-filler handoff is not a failure; partial filler coverage narrows the warning to the gap.
Fit rejection requires playable candidates that exceed the duration limit. Unavailable, unmeasured,
or missing sources retain their source diagnostics, and completed sequences do not produce false
boundary failures.

### Filler presets and roll stages

The Filler navigation section owns Pre-Rolls, Mid-Rolls, Post-Rolls, and Tail Fillers. Presets keep
behavior separate from source Programs and have case-insensitive names unique within their immutable
kind. Protected examples can be duplicated; referenced presets cannot be deleted.

Per-item pre-roll and post-roll surround each primary item and share its airing envelope with
mid-roll. Pre/post assignments optionally store a frequency in their existing JSON. The winning
slot, template, or channel assignment supplies the frequency with its preset and source.
Expanded durations participate in fitting and collision checks. Filler state is independently scoped
by stage, and speculative selection is committed only for scheduled spans. Tail runs once after
primary programming within the resolved slot boundary, followed by independent channel fallback.
Disabling tail does not disable independently authored fallback; new no-program slots use only
channel fallback. Migration 0040 moves the former channel filler to a single tail assignment and
clears fallback. A compatibility flag on that migrated assignment retains filler in empty slots
under the original `filler` consumer key. Explicitly replacing the assignment adopts the new behavior.
Migration 0041 repairs the duplicated legacy assignments created by the earlier development migration,
leaving distinct fallback assignments, committed spans, and selection records unchanged.

Once-per-slot rolls bookend each effective interval, including intervals split by a conditional
layer. The scheduler plans the closing clips before primary selection, fits primary airings up to
the reserved start, and puts tail and channel fallback before the outro. A playable outro holds
the scheduled handoff. If a reservation prevents the first primary airing, selection retries once
without the bookends. Only emitted clips advance roll state. Standalone filler spans retain preset
provenance and participate in slot guide blocks. Existing per-segment checkpoints retain intro or
outro progress and the reserved closing window across continuation. When inputs change, a rebuild
uses committed playback from the matching interval and plans the closing with the new inputs.
The scheduler measures a playable closing before checking for duplicates at the end-aligned
playback time. If duplicate avoidance cannot supply the reserved duration, it keeps a playable
closing within that window.

Filler selects the first fitting unused item in source order instead of the longest fit. Independent
stage/slot queues persist versioned membership in selection-value JSON without a schema migration.
Sequential order, seeded shuffle/random order, and weighted order produce cycles without replacement;
weights affect order within each cycle. Deferred oversized items retain their positions, and a new
eligible cycle is appended behind them only after whole-stage-eligible membership is exhausted.
No item is queued twice. A smaller remainder cannot prematurely replenish a cycle, and collision
preference never spends membership. Truncating policies search complete fits first, then consume a
truncated queued item. Legacy policy values remain accepted as whole-item or truncation aliases.
Semantic filler carries deferred members ahead of new ranked sets. Sequence filler composes the
existing leaf queues under independent step cursors. Whole-clip searches may pass over an unfit
turn. Repeating Sequences carry at most one outstanding allocation per oversized step across
cycles, servicing it before active turns when it fits. A turn that fits the full stage prevents
refilling just to fill a smaller remainder. Parent and child progress commit with the emitted
span, including after resuming legacy tail state. Each proposed filler clip searches at most 512
nested Sequence turns across its whole-clip and truncation attempts.
Catalog indexes append to owned arrays, and seeded ordering computes each candidate key once.
Candidate membership indexes are shared within a generation without caching position-dependent fit
or collision results. Speculative filler branches replace borrowed queue arrays before mutation.
Accepted airings commit state only for emitted spans; tail continuation starts from explicit initial
stage progress. Per-segment checkpoints and preview responses carry optional waiting and deferred
Sequence turns. The existing JSON storage accepts prior cursor values.

Each generation indexes other-channel occupancy by media item once and shares that lookup with
speculative filler selection, avoiding full schedule scans for each candidate.
Ordered selection stops when its winner is known; longest-fit selection uses one stable pass.
Speculative branches share untouched cursor records and clone records before mutation. State deltas
skip identical records, and Program cursor fingerprints are cached within each generation.
`node --import tsx scripts/benchmark-filler.ts --database PATH --channel NUMBER --now ISO_INSTANT`
compares three- and seven-day generation against an existing database opened read-only, with no
migrations or commits. Reports contain the fixed clock, input fingerprint, timing, span counts, and
a decision digest instead of media or authentication data. Compare identical input fingerprints;
matching decision digests preserve spans, state, issues, and continuation decisions.

Settings groups global fallback asset management and roll budget-warning tolerance under Filler
Settings, with shared Save and two-step Reset actions for both drafts. Fallback changes are published
before warning settings; a later settings-save failure retains the saved asset and the unsaved
threshold for retry. A defaulted integer playback-settings field,
`fillerShortfallWarningThresholdPercent`, accepts 0–100 and defaults legacy JSON to 80 without a
migration. Pre/mid/post shortfall warnings compare supplied duration at millisecond precision, or
played clip counts, against the resolved budget using a strict percentage comparison. Zero budgets
never warn; 0 disables these warnings and 100 warns for any incomplete budget. Other diagnostics and
tail/fallback behavior remain independent. Materialization reads the value once per pass and previews
once per preparation, forwarding it to worker generation. Changes affect new warnings only: they do
not invalidate fingerprints, regenerate committed coverage, or reset selection state. Stored warnings
remain until their coverage is replaced.

Budgets support fixed duration, clock padding, fixed count, and an inclusive random count of 0–100.
Tail additionally supports remaining-slot budgets. Each clock pad resolves independently at its actual
start in the channel's time zone, including DST transitions; exact boundaries require no filler.
Once-per-slot post-roll clock padding has a budget of up to one configured interval before the
scheduled handoff, capped by available time.
Whole-item policies can stop early, while truncating policies reach time budgets when media is
available. Random quantities use deterministic generation and break identities. Tail continuation
retains remaining quantities or seconds and original stage capacity to avoid resampling,
restarting a budget, or mistaking a continuation remainder for a full eligible cycle. Switching from
tail to fallback checkpoints the fallback budget even when no filler item is currently available,
so recovery resumes that stage independently of an exhausted tail budget.

Migration `0040_filler_presets` moves existing Mid-Rolls into shared storage without changing IDs,
adds pre/post assignments, converts tail policies to protected remaining-slot presets, and seeds
channel tail defaults from existing channel filler. Channel fallback and committed timelines are
preserved. Legacy Mid-Roll endpoints and policy-only tail inputs remain supported. Preset settings are
loaded together for reachable scheduling inputs, with no per-item database queries.

### Mid-roll filler

Mid-roll is opt-in and independent of tail filler. Channel and template defaults inherit into
programmed slots unless a slot disables or overrides them. Breaks use bounded, millisecond-normalized
embedded chapters, offset across multipart files, with a timed fallback only when usable interior
chapter points are absent. Break conditions measure elapsed, remaining, and total playable content
after intro and credit skips. Accepted points retain their source offsets for splitting media.
A probe-version bump refreshes chapters during ordinary rescans.
If output exceeds the 256 KiB ffprobe cap, the first retry omits chapters. If output still exceeds
the cap, a final retry requests only playback facts and stream language and duration tags. A
successful retry flags that chapters were omitted. All attempts retain the output cap, process
timeout, and cancellation. Each retry opens a fresh validated descriptor for the same file identity.

Per-break count budgets consume full Program items; duration budgets reuse tail filler policies.
The default Two-minute breaks preset uses next-fit-only: it follows the Program cursor and ends
each break when the next complete item exceeds the remaining budget, without truncation.
Named presets own budgets, fallback intervals, and guided predicates independently of assignment
Programs and appear as Mid-Rolls in the interface. A combined assignment interface on templates,
channel schedules, and slot overrides uses a native radio group to select one stage editor and highlight its gaps on an illustrative 137-minute movie.
One preset catalog request serves the visual and selected controls. The chapterless example evaluates
the selected mid-roll interval and guided predicate with the shared 256-point bound; quantity budgets
use 30-second example items and random-range midpoints, and clock budgets use a 20:03 start. Inactive
gaps remain visible, while configured and inherited template assignments appear active.
A checkbox enables the assignment and its settings, and unchecking it removes the assignment.
Unchecking a slot override restores inheritance. Two protected built-ins can be duplicated into custom
presets. Typed all/any groups and excluded leaves support numeric comparisons, point intervals, and exact chapter
titles. Conditions contain no executable expressions and allow at most 100 nodes and eight levels.
At most 256 candidate points are retained per item. A longer chapter list sets the chapter-limit
flag and keeps only that many normalized chapters. Speculative expansion uses the 50,000-segment
timeline ceiling.
Unavailable or non-fitting filler shortens a break and resumes content. The diagnostic is recorded
at that break, so later breaks in the same item stay distinct.

Primary selection evaluates actual expanded airing duration against existing fit, drift, and
truncation rules with isolated filler state. Rejected candidates consume neither cursor. Mid-roll has
separate persistent or occurrence-scoped consumers and never recursively decorates filler. Accepted
airings emit through their resolved finish across generation cutoffs; source offsets retain complete
content coverage. Guide reads cap only spans intersecting the requested window, then retrieve companion airing spans
in the same indexed query. Expression indexes support airing lookup and channel history retention;
ended anchors do not displace in-window spans under the guide cap. Complete companion airings can
add bounded edge spans outside the requested window.
Group envelopes survive window retention and present one primary guide/XMLTV entry
with individual spans available in details. Pending application and recovery wait for the full airing.

The unshipped `0039_mid_roll` schema adds presets, nullable template assignments, inherited slot
settings, and timeline grouping without changing released schedules or selection state. Assignments
validate both preset and Program references. Names are case-insensitively unique; built-ins and
referenced presets cannot be deleted. Preset behavior enters scheduling fingerprints and worker cache
identities, while names and descriptions do not affect playback. Catalog and guide loading reuse
batched reads; preset settings require one scoped read only for jobs with assignments, and grouped
details read their airing's spans on demand. The authenticated CRUD API and usage disclosure expose
custom preset management without adding queries to ordinary playback reads.

### Intro and credit markers

Primary library episodes and movies resolve independent Intro and Credits choices from Channel,
Channel Schedule, active Template, selected Program ancestry from outer Sequence to child, and
slot. Inherit keeps the preceding choice, Skip requests markers, and Play keeps the full section.
Both sections play by default. Direct Program assignments omit Template and slot overrides.
Legacy true slot flags migrate to Skip and false flags inherit. Legacy saves retain unchanged
explicit choices, with the old flags mirroring explicit Skip. Omitted skip and filler transition
pairs preserve saved slot choices. An explicit empty pair clears the slot’s choices for both edges.

The scheduler subtracts cached markers at millisecond precision before airing fit, drift,
overlap checks, and filler expansion. Retained spans share an airing and cursor advancement.
Playout uses its existing source offsets, including across multipart items. Previews read cached
markers. Actual generation queues unresolved fit-tested or selected media after a provisional
pass. The background pass can wait up to one second in total for markers and repeat generation
once per affected channel. The pass shares one cache snapshot and refreshes only requested IDs
after successful marker work. Live preparation releases active waits, and a coverage repair that
playout is waiting for admits optional lookups without waiting for results. An ended worker pass
releases its outstanding requests and acknowledgements. Policy edits follow the standard
schedule cutover and preserve the active airing and selection progress.

Segment Leave and Segment Enter preset choices inherit independently through the same scopes.
Explicit None clears the inherited choice. Committed retained spans record the actual skip edges,
including a skip at the start or end of an item. Playout applies each preset only at a realized cut.
Native-resolution rendering uses the indexed geometry for remote media parts and keeps rendered
overlays for different geometries separate.

A private, media-versioned cache resolves each type through IntroDB.app, TheIntroDB.org, and
local evidence. Explicit mid- and post-credit scene chapters and provider scene ranges are excluded
from credit cuts at every tier. Part-relative chapters are offset onto the full media timeline for
multipart items. Cached misses expire after seven days and transient failures have
shorter retry windows. Files and lookup identities invalidate prior results. Clearing an item
cancels its pending work. Provider calls use canonical lookup IDs, fixed hosts, bounded responses
and timeouts, and rate limit backoff. TheIntroDB.org settings keep the optional account key
write-only. Credentials and marker caches are excluded from backups. Local detection uses named
chapters, Chromaprint fingerprints from distinct numbered episodes, and visual credit cues from
descriptor-safe FFmpeg samples. Visual credit cuts require text spread vertically and above the
subtitle region. The cache rechecks older credit cuts and local audio intro cuts that predate these
evidence checks, along with affected multipart results and mapped intro misses.
Local analysis resolves the indexed relative path under the on-disk library's scan root or uses
the saved folder mapping for remote media. It verifies the indexed file fingerprint. Audio peer
selection excludes remote-only episodes before choosing one locally indexed copy per episode. An
intro analysis with fewer than two usable fingerprints from its indexed comparison
cohort is inconclusive when decoding fails and uses the shorter retry window.
For non-container installs, install `fpcalc` on the server PATH to enable audio fingerprinting.

Media details read cached ranges, sources, and manual refresh status on demand. One timeline shows
intro and credits blocks in distinct colors. The cache records the upstream provider or local
evidence used for each result, including embedded chapters, audio fingerprints, and visual credits.
Older generic local intro results retain their source until refreshed. Manual refreshes
share the bounded lookup queue, bypass resolved cache entries, and respect provider backoff.
Successful types publish together against the indexed media version, while inconclusive types
retain their cached results. Refresh status is process-local and recent outcomes are bounded.

Program marker actions resolve saved membership on the scheduling reader, respecting content
exclusions and query limits, eligible Sequence steps, and ready semantic matches. Refresh queues
only marker types without a valid cache entry. A process-local backlog of up to 50,000 items
feeds the existing lookup worker behind scheduling and per-item demand. Clearing a Program
cancels admitted lookups for its items and removes their shared cache rows in one write.
The Program editor counts its items with queued or running lookups and rereads marker counts as
work advances. Unchanged activity uses only the lightweight background activity snapshot.

### Materialization and determinism

Saved channel schedules become durable rolling timelines in SQLite. Guide reads, XMLTV, and local or
worker materialization use `MOIRAI_GUIDE_DAYS` (1–14 local days, default 3), validated at startup and
reported in server capabilities. The stored window keeps one extra local day so that it still covers
the advertised horizon after local midnight, when the scheduled wakeup replenishes the lookahead
day. Shortening the horizon preserves existing commits until they age out; expanding it
appends missing coverage without resetting selection progress. Private Next playout uses two hours of
upcoming coverage and refills with one hour remaining. It includes complete items that intersect the
window and retains a five-minute lookback, or longer when an active worker reports an older cursor.
The publisher includes tomorrow's private file when the window crosses midnight, even with a one-day
public guide. It still uses the wider committed window for upcoming graphics labels and channel-wide
playback requirements.
The private read validates coverage for its playback range and uses the wider committed rows for
context. If coverage is short, a tune can resume after its channel's commit while the materializer
continues the ordered pass. A proven append beyond the private publication and its wider context
refreshes Guide and XMLTV reads independently of the playback generation.
Guide consumers reload capabilities on `system.ready` before their next guide request; failed
capability refreshes remain pending for retry. Each commit atomically
stores:

- concrete timestamped segments;
- bounded media metadata snapshots;
- per-segment selection-state transitions;
- the continuation cursor at the end of the window.

Timeline range reads, ordering, replacement, and cleanup compare integer epoch milliseconds rather
than timestamp text. Matching SQLite expression indexes preserve indexed access without rewriting
stored timestamp strings. The upgrade repairs elapsed prefix gaps shorter than one second when the
first retained segment begins within the window-start second, recording the missing interval as dead
air. Failed checkpoints with retained committed coverage are eligible for the same repair. Retained
media, selection state, shuffle seeds, and pending changes remain intact; the repaired timeline receives
a new revision while retaining its configuration commit timestamp.

Shared time helpers define millisecond duration conversion, source-span subtraction, instant
comparison, and timestamp filter boundaries. Filler budgets, accumulated pre/mid/post-roll durations,
candidate fitting, cross-channel overlap, truncation flags, and serialized tail continuation use
integer milliseconds internally. Public duration fields and saved continuation shapes remain in
seconds; fitting policies, authored limits, and selection-state ownership remain unchanged.

The Channels list confirms a full reset through the channel materialization regeneration endpoint.
The materializer serializes the reset with active generation, clears only that channel’s timeline,
selection state, continuation, guide occurrences, and semantic seed history, and rebuilds its saved
template stack from empty state. A server-managed UUID in the schedule config supplies new randomness
only for programs with an empty authored seed; explicit seeds remain authoritative. Saves retain this
UUID, and legacy configs without it keep their prior behavior until regeneration. No schema migration
or extra normal-read query is needed. Active channel playback stops before reset and resumes from
fresh playout; failures retain the reset state for normal reconciliation rather than restoring history.
Other channels’ history and shared program/template definitions are retained. Apply After Current Item keeps
its existing state-preserving behavior. Channels without a schedule cannot invoke regeneration.

Window rolls preserve overlapping advertised entries and generate only the uncovered tail. Occupancy
and existing-window reads omit media snapshots. Channel generation is pipelined across the scheduling
worker pool so one channel can generate while the previous channel commits, while occupancy from
earlier channels in the same pass still constrains later ones. A restart
therefore does not reset sequential playback or reshuffle established programming.
Recovery or explicit application during dead air retains the elapsed gap up to the replacement
instant, keeping the historical guide contiguous while future programming resumes.
An early handoff at the final midnight resolves incoming next-day programming through the requested
end, including chained handoffs whose actual cursor precedes that end even when their nominal
boundaries lie later. It retains the final item's natural finish and active occurrence state for
continuation. Existing commits whose continuation falls short of their advertised window are repaired
on the next pass.
Filler fitting uses the actual incoming slot boundary, not the requested window cutoff. A filler item
that starts before the cutoff remains committed through its accepted finish. Each committed segment
can retain an internal active-slot checkpoint with its nominal occurrence, primary/filler phase,
primary progress, and deferred boundary warning. Continuation restores that checkpoint only for an
unchanged schedule at the matching cursor, preserving early handoffs across midnight and restarts.
Migration `0018_timeline_continuation` adds a nullable JSON column without changing existing entries
or selection state; older entries without a checkpoint retain the prior cursor-only resume behavior.

Timeline issues aggregate exact bounded occurrence intervals with their template, layer, slot,
program, media, and boundary origin. Partial regeneration preserves occurrences before the replacement
point, clips intervals at replacement and window edges, and replaces later occurrences. All range
comparisons use chronological millisecond timestamps, including fractional-second instants. Guide warnings and
channel schedule diagnostics use this data to open the affected date and editor section. Every
materialized dead-air segment remains visible, including authored no-program intervals, while the UI
distinguishes intentional off-air time from boundary, source, filler, and otherwise unfilled gaps.
When several warnings match a gap, its boundary rejection takes precedence over incidental
skipped-media warnings so the diagnostic action opens the relevant boundary editor.
Channel fallback filler can be reviewed and edited directly from the base schedule inspector.
Draft schedule previews label generated filler spans with an optional stage and show one elapsed-time
marker per continuous break, including fallback, sized to its clipped duration with a two-pixel
minimum and a compact legend. Labels remain optional for stored timeline reads; preview markers do
not infer stages from source Programs or add database reads.
Guide item inspection resolves physical anchor IDs independently of displayed intervals, including
airing remnants after scheduled blocks. Worker queries include only the requested anchor alongside
intersecting spans; lazy identity indexes retain snapshot ownership without extra HTTP or database reads.
Channel-card summaries and warning styling cover the next 24 elapsed hours, excluding finished gaps
and clipping ongoing gaps to their remaining duration. Counts update locally each minute and when
the page becomes visible. Cached guides are reused when their actual returned range covers the
window; otherwise the UI requests the required local dates, including daylight-saving changes.
Resource-limited partial guides show an incomplete preview instead of implying full coverage.

The public detail sample is limited to 50 occurrences per issue and rebuilt for each requested guide
range. A separate persistence-only index retains exact interval counts and boundary origins, allowing
daily rolls and mid-day replacements to partition totals and replenish diagnostic targets without
losing hidden occurrences. Older indexes preserve known origins from their detail samples and expose
unrecoverable origins as unknown rather than guessing an editor target.
Duplicate reports share generation-local identity state and an issue lookup index even after the
detail cap, avoiding repeated scans when large catalogs contain invalid media. Pre-index records retain
unlocated legacy counts conservatively until regeneration or the retained legacy window ages out;
these indexes are not sent to clients.
An aggregate ceiling of 50,000 occurrences spans every issue in a generation or merged commit,
bounding deduplication keys, detail samples, and count records together. Exceeding it rejects the
work with an actionable limit error rather than truncating counts or continuing to allocate storage.
Displaced-slot warnings retain the origin and owning layer of the boundary that permitted the overrun.
Generation records all slots consumed by the final advertised item, including those past the requested
midnight. The commit retains these deferred warnings through its continuation cursor; guide queries
still filter them to their requested range, and subsequent rolls preserve them without inventing
warnings for intervals skipped by an unrelated incremental cursor.
Diagnostics resolve slot/template/channel tail separately from channel fallback, matching source
issues to the applicable filler Program and assignment editor. Migrated empty-slot tail assignments
with `legacyEmptySlots` are filler gaps rather than authored off-air. Disabled tail directs diagnostics
to the template only when no independent channel fallback is configured. Boundary deep links focus their selected control after the editor finishes loading.
Warning popovers remain open while pointer or focus transfers into their diagnostic action; Tab
reaches the action from its badge, a second Tab continues to the next guide control, Shift+Tab returns
to the badge, and Escape closes it and restores badge focus.

Configuration changes remain pending until the next local midnight by default. The schedule editor
can instead apply them after the currently playing item. Expired committed timelines rebuild immediately
from the retained tail or the start of the current local day. Healthy catalog changes rebuild only unlocked
future output. A failure retains the last good timeline and exposes a failed status rather than
committing a partial replacement.
Timeline segments and selection cursors are inserted in bounded batches within the same transaction,
so dense schedules do not exceed SQLite's per-statement parameter limit.
Large scheduling and reconciliation identifier sets use JSON membership queries to avoid per-ID
SQL parameters. Scan conflict and multipart-alias inserts use bounded batches while retaining
transactional rollback. Viewing-preference title lookups use the same membership-query approach.

Preview endpoints return proposed state without committing it. Preview ranges are limited to 14 days
and 50,000 segments per channel; combined guide responses are limited to 200,000 segments. An
oversized combined guide returns the largest complete local-day range within that limit and reports
both the requested and returned day counts. Scheduling runs in a bounded worker pool with two workers
and a 32-request queue by default. Saturation returns `503` with `Retry-After`.

Channel schedule and Quick Setup previews send authored inputs to that same pool. Each worker lazily
opens its own read-only SQLite connection and loads persisted inputs and the scoped catalog in a read
snapshot, releasing the transaction before timeline generation and response projection. Catalogs stay
inside the worker; only the preview result returns to the HTTP thread. Preview caches retain the same
bounded scopes, follow the repository's invalidation revision, and remain separate from catalogs sent
by background generation jobs. Missing semantic preferences are reported as pending without queuing
writes; the existing background service prepares saved-program preferences. Explicitly disabled
workers and in-memory databases use the same preview implementation locally. No schema migration or
additional dependency is required.

Scheduling overview/status, Quick Setup query filtering, Similar Items/Theme ranking, template and
persisted-channel previews also run as compact read jobs. Committed guide projection, guide-template
previews, and XMLTV rendering stay in workers; large guide and overview responses are validated and
serialized there before HTTP delivery. Authentication and input validation remain in routes. Missing
committed coverage still requests authoritative materialization before retrying the read. Draft
semantic preparation is queued by the owning service, never by a read-only worker. Paginated catalog
browsing, genre facets, and source searches use the same read workers and existing bounded queries.
The Channels view requests authored scheduling configuration with
`includeProgramStatuses=false` and starts the guide when runtime capabilities are available. The
Program editor initializes from saved Program definitions, then loads source choices and selected
media in their sections. Quick Setup initializes from libraries, channels, and runtime capabilities.
The browser renders the first committed guide day before the rest of the window. Guide and Channels
share a private snapshot of today's browser response, capped at 32 MiB. Startup verifies it against
durable timeline and presentation inputs. Timeline, template, channel, program metadata, and catalog
updates invalidate it, and a batched background rebuild runs when the scheduling pool can spare a
worker. While the rebuild runs, the scheduler keeps the last free worker available for live tunes.
The local calendar boundary expires the prior day. A miss uses the ordinary committed guide
read, which can also populate the snapshot when only one worker is configured. The guide JSON
endpoint negotiates level-1 gzip, and presentation reuses formatted timestamps and parsed labels.

Programming changes, startup, and reads with missing coverage request materialization. One timer
wakes at the next local midnight, pending application, coverage deadline, or retry. An overdue
channel retries after one minute with exponential backoff up to 15 minutes. Guide and tune repairs
honor those deadlines and can still repair newly missing coverage on other channels. A 30-minute
recovery check compares lightweight checkpoints and input revisions before dispatching a pass.
Background materialization prepares catalogs, fingerprints, selection state, and commits in a worker.
Bulk checkpoints skip future application boundaries before catalog and occupancy work unless
failed-channel or empty-timeline recovery is eligible. Each pass generates only for channels included
in its catalog scope. A channel that becomes due during a pass waits for the next pass and its fresh
catalog. Unchanged, covered channels do not reconstruct selection state. A pass-local canonical
serialization context preserves fingerprint bytes while sharing immutable media, hierarchy, Program,
and semantic inputs across channels. The main process
awaits pending/failed/commit acknowledgements from the dedicated database writer, preserving existing
repository transactions and revision checks. The shared pool retains its ordinary admission limit, reserves
one worker from background work when multiple workers are enabled, and admits background work after
at most three queued interactive dispatches with one worker when no playback jobs are waiting.
Live tune preparation and document jobs take priority over periodic playout, guide, preview, and
materialization work and may use the worker reserved from background work. Periodic playout shares
the background worker allowance. A tune can open an intact publication with current required
inputs and at least five minutes of playable coverage while a refill or optional asset retry runs.
A tune that needs fresh playout promotes already queued preparation for its channel and waits
through activation. Cleanup and later reconciliation can finish after worker launch. Ordinary
admission retains its
configured limit; live jobs can use up to one additional admission per configured worker (at least
one), keeping total accepted work bounded. Running jobs finish without preemption.
Identical reads and previews share a job;
disconnected consumers release queued work only when no other consumer needs it. Running authoritative
work is not cancelled by an HTTP disconnect.

Private playout reads and daily ErsatzTV document generation also use the pool, including fallback-only
output for unassigned channels. Reconciliation reuses intact publications while revisions, effective
fallback, assets, and coverage still match. The timer wakes for the earliest refill or retry deadline
and prioritizes channels closest to exhausting published coverage. Stream metadata reads and audio/video
selection run in the read worker,
memoizing physical paths and effective audio preferences within one preparation. The worker retains
the full committed guide and returns only subtitle/credit spans and inherited preferences needed by
the owning asset service. Document generation reuses that snapshot or reloads against the
authoritative read revision. Publication checks a separate revision for the tuned channel and shared
playback inputs: other channels' timeline changes, scan progress, and embedding progress do not restart
live preparation. Changes to the channel, shared media facts, or Program/credit preferences retain
the preparation retry. The playout service prepares assets, generates documents, and stages files
while the current publication can still serve new tunes. It serializes activation and effective worker
configuration with worker launch. A tune racing a channel edit reloads launch settings for the
new publication. Next reads a stable `current` directory. The publisher preserves
documents whose selectable items are identical, replaces safely distant files atomically, and switches
a staged directory for near-term changes. Recent generations and their assets have a reader grace
period. RTSP overlay callbacks stay available while their documents remain selectable and through
reader grace after retirement. Filesystems that lack atomic directory link replacement use per-file replacement with the same
rolling window. Daily fallback clipping rejects out-of-range
items before constructing Temporal objects, preserving loop phase and exact output. Playout jobs share
the queue limit and shutdown lifecycle, with priority over other queued work.
Missing subtitle and credit assets use a shared queue ordered by airtime with one active operation.
Queued jobs expire when their last known airing ends. Shutdown and channel removal cancel active
sidecar copies and probes before cleaning up their files.
Cold tunes can wait up to 120 ms for optional opening assets. Late assets can be published at a
subsequent item or part boundary while a launched worker's usable selection is held. If a published
snapshot or its VobSub companion is lost, the next publication can omit that optional subtitle.

After startup migrations, one dedicated worker owns runtime mutations for file-backed databases.
The main SQLite connection rejects writes with `query_only`, and computational workers open read-only
connections. Typed, allowlisted commands retain complete scan, timeline, resource, authentication,
saved media-server credential changes, and semantic transactions. The FIFO admits one active command and at most 32 waiting commands;
background producers wait for capacity and excess interactive mutations return `503` with
`Retry-After`. Callers await commits before events or read-cache invalidation. Shutdown drains accepted
commands; unexpected worker failure rejects pending work without replaying uncertain commits and
makes database readiness fail. In-memory test databases retain local writes because their contents
cannot be shared across connections. Disabling scheduling workers does not disable the write owner.

The browser guide worker fetches, parses, and indexes one active authenticated snapshot. The UI holds
compact channel summaries and requests only viewport listings or inspected block segments, retaining
DOM layout and accessible interaction on the main thread. Rolling schedule counts and dead-air totals
are calculated against retained segment indexes in the worker; catalog summaries distinguish pending
and failed queries from loaded empty results. Successful guide responses are accepted before waiting
for materialization status, so a status failure reports an error without invalidating the displayed
guide's listings, previews, or summaries. Superseded responses are discarded; session
clearing releases the snapshot. Filler simulation remains local with a per-simulation preset lookup.

Channel persistence invalidates read caches immediately and defers coalesced change notifications and
playout follow-up beyond its response path. Unassigned channels do not request timeline generation.
The browser adopts the returned resource immediately, retains created IDs after asset failures, and
keeps creation chrome stable for the editor session. Save-stage labels cover persistence and selected
assets only. Guide consumers keep cached entries during refresh, distinguish assigned preparation
from unassigned rows, and expose persistent failures with retry. Timeline completion and reconnect
notifications recover authoritative state.

Responsiveness diagnostics use fixed operation labels without request contents. Debug timings cover
HTTP operations, worker queue/execution, guide reads/computation/serialization, timeline writes, scan
reconciliation, and maintenance. Event-loop delays of at least 250 ms produce a warning at most once
per 30 seconds. Database timings distinguish accepted queue wait, transport, and transaction work,
without changing the container's three-second health-check timeout.

Catalog loading follows program references. It reads whole libraries only for library-query sources,
coalesces identical revision reads, builds reusable indexes, and retains at most 32 cached scopes.
Worker caches distinguish live preview availability from the retained availability used for committed
programming, so alternating preview and background requests cannot reuse the wrong catalog view.

## Guide and IPTV delivery

### Public endpoints

Moirai serves the client-facing outputs directly:

| Endpoint                          | Purpose                        |
| --------------------------------- | ------------------------------ |
| `GET /iptv/channels.m3u`          | IPTV channel playlist          |
| `GET /epg.xml`                    | XMLTV electronic program guide |
| Per-channel HLS URLs from the M3U | Live channel playback          |
| Feed channel logos and artwork    | Images referenced by M3U/XMLTV |

The Guide UI displays copyable channel-playlist and XMLTV URLs derived from `MOIRAI_PUBLIC_URL`.
M3U entries include Channels DVR's `channel-id` from the persistent channel UUID and
`channel-number` from the configured number, using the existing M3U escaping. The UUID remains
stable across renames and renumbering; existing `tvg-id`, `tvg-chno`, XMLTV identifiers, and stream
URL generation remain unchanged.
The Guide timeline fits approximately two elapsed hours on phones (up to 680px), four on tablets
(up to 1220px), and four on desktops; Channels retains its six-hour scale. The Guide week controls
and synchronized time ruler remain sticky during page scrolling, below the mobile app header. The Guide
page channel column uses fixed-width number, unbezeled icon, and name tracks. Guide listings may show
a landscape or poster thumbnail when width allows, using the card artwork variant so stills stay
sharp at listing height. Landscape thumbs are cropped to a square. Listings show vertically centered
title and timespan copy, a 24-hour timespan, and a dimmed fanart wash. At painted widths below 144px,
cards show only the title with reduced padding; below 48px, they become colored strips without copy
or artwork. Cards remain within their elapsed-time spans, clipped at both guide-window edges,
including subpixel items, with small gutters where space permits. Strips retain accessible names,
keyboard access, previews, and click details; grouped listings retain their own focusable control.
Content density uses mounted listing metadata without per-frame measurement.
Guide listings, schedule editors, and previews share 32 curated program gradients selected by a stable
program-ID hash. Opaque white text maintains at least 4.5:1 contrast across the gradients; the fanart
wash is darkened before compositing to preserve that contrast even with bright artwork. Thumbnails
retain their original brightness. Palette expansion can reassign program colors without changing
stored scheduling data.
Channels keeps the compact logo-above-number cell.
On Channels, the edit button covers the full channel cell while warning badges remain independently
interactive; keyboard focus outlines the complete edit target.
The shared guide expands to its full row height and scrolls vertically with the page, while
retaining horizontal timeline scrolling. Guide entry nodes are mounted only for the scrolled elapsed-time
window plus two hours of overscan, including the initial mount. Large lineups mount only nearby
channel and family rows, with measured heights and eight rows of vertical overscan on each side. Small embedded
previews retain all their rows. Focused rows remain mounted, and keyboard navigation reveals the next
channel when needed. Immutable guide snapshots use shallow reactivity; weakly owned per-channel
interval indexes reuse parsed timestamps across route remounts without retaining replaced snapshots.
Calendar geometry is independent of zoom, and listing presentation is derived only for mounted entries.
Guide and Channels request one committed day first, then the remainder of an up-to-seven-day window within the configured horizon,
so the visible range paints before the rest of the week arrives. URL dates outside the configured
horizon fall back to Today with the normal window length, capped by that horizon. Concurrent route
bootstrap reads share an in-flight guide request; explicit refreshes and live changes can supersede it. Combined guide reads select
timeline-segment columns without snapshot, cursor, or playback JSON, omit duplicate `entries` when
the timeline is item-mode, use one time-ordered `starts_at`/`channel_id` limit query, and cache the
assembled guide in-process until timeline, channel, or scheduling events invalidate it.
On both pages, Today centers the now line in the visible timeline when the current guide window
is already selected, without reloading guide data.
Individual media entries share Programs' delayed, cached metadata preview on hover and keyboard
focus, using one preview instance per guide. Clicks retain segment details; guide blocks retain
their actual-items timeline preview. Gaps and entries without media do not request metadata previews.

Guide timeline and compact schedule-preview geometry use elapsed instants across each configured
local date. Daylight-saving transitions therefore render 23-hour and 25-hour days at their actual
width instead of assuming every local day lasts 24 hours.

### Slot guide presentation

Template slots optionally replace individual listings with an authored title and description.
Draft template and layered previews use the same guide projection and expose actual items within blocks.
Block hover and tap reveal a 30-minute timeline crop centered on pointer time, clamped to the block;
keyboard focus uses its midpoint. The floating preview centers on pointer or tap position within
viewport bounds and tracks glowing position and range-boundary markers. Hover previews omit the close button;
keyboard and click/tap presentations retain it. Preview responses include current source-program
names for guide labels; filler and gap labels remain role-based. Crops reuse Guide item styling and preserve actual item identities.
Their playback segments and diagnostics remain unchanged.
An empty title override uses the slot’s current program name, or “No programming” for an empty slot.
A shared presentation projection serves XMLTV and Guide-page entries while retaining original
playback segments and detail targets. Scheduled blocks use effective nominal intervals and take
precedence over intersecting listings; drift blocks follow realized start and finish, including
filler and dead air. Layer overrides split effective occurrences. Displaced scheduled blocks remain
visible; displaced drift blocks are omitted. Guide hover, focus, and tap expose actual intersecting
items with their original airtimes, mounting only items that intersect the magnified time window.

Single-block slots optionally reference immutable custom artwork stored outside the media catalog.
Authenticated uploads accept still PNG, JPEG, or WebP up to 10 MiB and 4096 pixels per dimension;
full decoding strips metadata and normalizes to PNG under the same byte limit. Public UUID-addressed
image URLs serve Guide thumbnails and washes and the XMLTV `block.artwork_url` variable. Standard
XMLTV emits the block icon; authored sources remain unchanged. Image selection and removal remain
local to the editor until Save, and successful uploads survive retries within the open editor.
Recovered selections upload their retained files again because uncommitted references may have expired.
Shared references
support copied slots and templates. Startup and template-write reconciliation remove unreferenced
images after a 24-hour grace period; serialization with template writes protects committed references.
Existing guide JSON needs no migration, and guide reads add no artwork database queries.

Occurrence metadata shares the committed timeline's atomic persistence and rolling retention.
Legacy windows recover associations without replaying selection; ambiguous or structurally pending
legacy occurrences retain individual listings until normal materialization provides metadata.
Guide-only saves invalidate guide output immediately while preserving scheduling fingerprints,
committed media, and selection state. Existing slots default to individual listings. Additive guide
entries preserve the existing schedule-guide segment contract; metadata is read in bounded batches.
DST-converted scheduled blocks are clipped at the next block’s start to prevent overlapping listings.
Projected entries retain the shared guide entry limit, shortening to complete local days when needed,
and occurrence recording is restricted to
the requested window, including early-started content crossing its final boundary.

### XMLTV

The XMLTV document comes only from the committed rolling timeline. It includes every configured
channel, explicit no-programming intervals, bounded metadata snapshots, episode data, and proxied
artwork where available. Each channel uses its assigned Liquid guide template, or the saved default
when none is assigned. Templates have a built-in read-only Standard XMLTV layout and per-type
sources for channel, episode, movie, music video, other, filler, no-programming, and block listings.
The built-in movie and episode layouts emit `Movie` and `Series` listing categories respectively,
alongside media genres, for client content-type classification. Saved custom sources remain authored;
blank tabs inherit the current built-in layout.
Published XMLTV is minified after a successful render. The Guide timeline uses the same per-channel
templates for listing titles and optional subtitles. The Channels timeline keeps program-source
labels. The template editor preview renders the unpublished draft. Invalid live sources fall back to
the built-in layout for that type. Guide and graphics templates use authored Program metadata.
A Program stores up to 16 case-sensitive text fields in its configuration JSON. The renderer
resolves current fields along the committed Program ancestry, with children overriding inherited
values. Older segments fall back to their stored Program ID. Block listings use the assigned
Program and dead air has no metadata. Missing Program fields render as blank in Liquid while
other guide variables stay strict. Save validation and rendering use the same Liquid object behavior.
Interpolation replaces invalid XML text characters before escaping markup. The preview response
includes each referenced Program’s field map once and provides ordered Program IDs for each listing.
The inspector resolves those fields when the listing is opened. Metadata-only edits invalidate
presentation reads and preserve the programming revision and committed selection state.

Channel identifiers use this stable format:

```text
C<channel-number>.<short-channel-id>.moirai.tv
```

For example: `C601.1.a1b2c3d4.moirai.tv`.

Every XMLTV icon URL contains a source or channel version query parameter so clients can refresh
changed artwork without disabling caching. Conditional requests use ETags. Only committed timeline
or channel-presentation, Program metadata, guide-template, or default-template changes invalidate
the cached XMLTV document.

A scheduled channel must have a healthy, contiguous committed window before its guide and playback
are authoritative. Incomplete output returns a retryable unavailable response instead of pretending
the gap is intentional dead air.

### ErsatzTV-Next integration

Moirai owns channel configuration and maps it through a compatibility adapter pinned to ErsatzTV-Next
v0.2.11 revision `b4bb136f39c578f4a81b5f1767b881eaab70d614`. The adapter retains only the channel and
playout schemas used by the integrated worker; vendored files retain upstream MIT attribution.
Generated channel configuration uses schema `0.1.8` and playout uses schema `0.0.8`. Next v0.2.11
accepts channel schemas `0.1.0` through `0.1.8` and playout schemas `0.0.0` through `0.0.8`.
Moirai uses the worker defaults for Vulkan device selection and Vulkan and VideoToolbox
deinterlacing filters.

Deploy Moirai, Next and ErsatzTV FFmpeg together. Earlier workers reject channel schema `0.1.8`.
To roll back, stop Moirai and its workers, restore the previous image or matching native versions,
then restart and retune. Moirai sends fresh channel configuration over standard input at worker
startup. Next v0.2.8 can reuse existing playout. Rollback to v0.2.3 also requires regenerating
playout because that engine rejects `0.0.8`.

The adapter supplies the configured readiness segment count and idle timeout for live workers.
Readiness defaults to three segments, and cache settings use upstream defaults. Still-image graphics
are rendered once at their overlay size, opacity, and pixel format, then reused across items and
channels. Failed renders fall back to the original image. JPEG watermarks preserve the main video's
color range. The cache uses `ersatztv-next` in the system temporary directory. Still images expire
after 30 days without use, and compiled libplacebo shaders expire 30 days after they are written.

The adapter emits explicit transcode mode for concrete audio/video formats. Existing null formats
select copy mode with upstream default codec allowlists and AAC/H.264 transcode fallback for
incompatible items. Copy-mode audio disables loudness normalization in worker configuration only;
stored preferences remain unchanged. Null bit depth becomes 8 at the adapter boundary. No database
migration or rescan is required. The engine includes subtitle cue timing, short-item timeline,
separate-audio seeking, hardware pipeline, and child-process shutdown fixes.

The worker probes HDR10 metadata from containers and, when needed, a bounded first-frame probe
(with a five-second timeout). Existing settings gain QSV HDR10 tone mapping, legacy Intel capability
detection, hardware padding/filter fusion, CUDA/libplacebo optimization, and AMF capability detection
and scaling where supported. The worker also handles display rotation, AAC surround audio, AMF tone
mapping and MPEG-2 decoding, optional VAAPI device/driver selection, and optimized canvas overlay
conversion. Moirai continues to omit probe hints so worker probing remains active.

Next v0.2.11 adds hardware overlays on VideoToolbox, AMF and NVIDIA, and improves VAAPI tone
mapping for HDR sources without mastering metadata. Live canvas graphics still use APNG.
On NVIDIA, 10-bit H.264 encoding uses software and can increase CPU use.

`MOIRAI_DEBUG` enables engine fallback error cards for all channels after a server restart. It defaults
to false, accepts trimmed case-insensitive `true`/`false` or `1`/`0`, treats empty values as false, and
rejects other values at startup. Explicit application configuration overrides the environment.
This flag is independent of `MOIRAI_LOG_LEVEL` and does not replace managed schedule fallback video.
Cards can expose file paths and FFmpeg details to viewers. When the runtime can replace an
executable in place, the playback launcher sanitizes credentials and signed links before FFmpeg
renders a card and suppresses FFmpeg reports for commands that contain those values. A change in
the external schedule window leaves compatible workers running. On other runtimes, workers with
external media in the published playout disable detailed cards and reports.

On runtimes with executable replacement, a tune into live HLS also uses the FFmpeg launcher.
For a signed live HLS primary input with `-shortest`, it limits FFmpeg's stream synchronization
buffer to one second unless Next already supplied a limit. This avoids reading ten seconds
ahead and waiting for a playlist refresh during startup. The channel's output segment count,
canvas read-ahead and the direct FFprobe path without diagnostics are unchanged.

New channels default to Moirai's `Automatic` hardware-acceleration setting. On a cache miss,
Moirai runs bounded one-frame FFmpeg encoder probes for the configured codec, bit depth, and output
dimensions, preferring discrete devices and then platform-integrated backends. The
verified result is converted to a concrete ErsatzTV-Next acceleration value; if no compatible
encoder is found, playback receives `None`. Playback and editor predictions share a bounded private
cache. Conclusive results can be reused for five minutes from the original check. Successful results
can be reused after a restart within that window while the target, FFmpeg executable, and detectable
runtime identity match. Legacy entries without probe times require a fresh check. An uncached check
can overlap private playout preparation. Read-only profile views
predict Automatic acceleration using the server-default FFmpeg. Channel predictions retain their
channel-specific FFmpeg override. Automatic probes support 8-bit and 10-bit targets through 8K UHD, while
explicit backend selections remain available for other configurations. Existing channels that store
`None` are not migrated. Distinct probes share a bounded queue whose eight-second deadline includes
queue time. Indeterminate results and source-sized outputs are not cached, allowing playback to retry
before safely falling back to `None`. Recognized probe failures distinguish missing devices, denied
access, unavailable encoders, and unavailable drivers in the existing prediction detail field.
Explicit VAAPI paths receive a read/write access check; bounded stderr is classified but never
returned verbatim. Unrecognized failures remain inconclusive. Encoding editors expose these
details with installation guidance for DRM group/device mappings and NVIDIA Container Toolkit.

The adapter produces validated, non-overlapping playout documents for each local calendar day. It:

- respects DST-shortened and DST-lengthened days;
- splits media crossing midnight while preserving source offsets;
- maps primary and filler content to a local file when one is visible, and otherwise to a signed loopback HTTP source that does not carry the media-server credential;
- expands multipart logical items into sequential physical playout entries;
- expresses truncation and resumed fragments with millisecond offsets;
- replaces every remaining uncovered interval with channel, global, or bundled fallback video.

### Channel graphics

Channel graphics are the base of an ordered assignment stack. Schedules, Templates, Programs,
slots, and Filler presets can inherit, add, replace, or clear that stack. These assignment editors
use the shared animated form disclosure and load the preset list on demand. Committed segments supply
Template, slot, Program ancestry, and Filler preset identity. Filler resolves its own source Program
and can render text from filler-specific assignments. Indexed schedule fallback uses the same
graphics assignments as other filler media. New committed windows retain filler provenance;
older windows gain it at their normal scheduling refresh boundary.

Segment Leave and Segment Enter presets apply at the outer edges of pre-roll, mid-roll, post-roll,
and tail blocks. Each side inherits from the Channel Schedule through the active Template to the slot,
independently of the filler assignment. Channel fallback has a separate pair. Template and slot
pairs that inherit on both sides are omitted from scheduling fingerprints, preserving existing
committed timelines on upgrade. At a shared cut the skip preset takes priority on each side where
one is selected. If both segments have a choice for the same kind of cut, the segment's own choice
takes priority on its side, including explicit None.
Deletion checks current and upcoming committed cuts as well as authored assignments, so playout
retains the preset through schedule cutover. If a preset is deleted during generation, scheduling
rejects the stale proposal at commit and retries with current settings. The protected black fade
presets cover the output canvas and use the last or first 250 ms of footage, shortened when
needed. Next composites them with its graphics path and can retain hardware processing where that path supports alpha
blending. Source offsets, schedule times, and audio are unchanged.

Graphics presets store versioned YAML with ordered media, shape, text, clock, and weather layers.
An optional `hidden: true` on any layer suppresses its artwork in the editor, rendered previews, and
playout. Hidden attachment targets retain their bounds for visible dependents. Hidden weather and
Custom Layers create no render demand. Live clocks
use bounded, signed loopback alpha streams positioned as Next canvas regions. Clock previews and
streams share a 1024 × 288 pixel badge limit. They advance from the scheduled item time plus the
playback offset. Live rendering ends at the requested window plus a final synchronization frame.
Clocks allow 30 seconds of lead or the startup buffer plus one segment, whichever is larger,
counting video already buffered before the clock opens. Gallery clips render without pacing.
Clock layers that have yet to be prepared are deferred when the graphics budget
expires. Shapes support solid fills and linear and radial gradients with fixed endpoints and up to 16
intermediate color and opacity stops at distinct percentage positions. The gradient strip supports
pointer and keyboard editing. Radial gradients fit the shape's fill bounds and fade from its center
to its edge. The editor and server share the shape SVG renderer, and the server rasterizes the result
to transparent snapshots. Moirai resolves optional rotation, shape skew, and attachment bounds before
playout, retaining Next media-layer ordering and timing. Transformed animated assets and
native transparent VP8/VP9 WebMs use lossless alpha video loops capped at 128 MiB each. WebM
preparation selects libvpx for alpha-tagged streams and keeps the original for the browser.
Other layers that do not need resolved placement retain the native media path. The
collection shows a sample channel layout for each preset. When a card comes into view, it uses the isolated Next preview
process to render a six-second silent MP4 with native fades. The server caches up to 32 clips keyed
by preset source. Gallery fallbacks use still frames for GIF and APNG overlays. The preset editor supports renaming in the titlebar and keeps the scrubbable
preview within the dialog. The visual layer list shows the frontmost layer first and preserves
back-to-front draw order in YAML. The list footer adds, removes, duplicates, and reorders layers. A duplicate
gets a new ID and sits just above the original. The list and settings have separate scroll areas
within the parameters column. A divider separates the inspector from the list, and a bottom-edge
cue appears while more inspector content can be scrolled into view. The inspector groups
layer-specific fields ahead of layout and timing.
Canvas resize handles follow the layer transform and show directional cursors. Resizing adjusts
frame margins or attachment offsets to keep the opposite handle in place within placement limits.
All frame and source anchors accept signed margins from −100% to 100% on both axes. Positive
margins retain their established placement. Negative media offsets use resolved placement, and
canvas streams crop pixels above or left of the output before sending them to Next's unsigned
canvas origins. Rendering and raster limits still use the full authored layer dimensions.
The preview and parameters stack on narrow screens. Visual mode and
the full-width YAML editor share a draft. Existing channels opt in through a nullable preset
assignment. Managed files resolve by stable ID and protected examples use named layers and bundled
artwork. Text templates use bounded Liquid with channel, actual clip, projected Guide listings,
and individual primary airings under `airings`, each with up to eight upcoming entries. Guide
labels reuse the committed slot projection and XMLTV templates. Channel previews read ahead through
the same configured Guide horizon as live playout. The editor samples the scrub
position and live labels sample each published item start. The editor’s nonmodal values inspector
reuses the canvas context and shows all resolved Liquid paths grouped by clip, listing, airing, and
channel. It supports filtering by path or value and copying expressions while scrubbing. The preview
context response includes the selected instant and configured time zone when the committed position
can be resolved. Raw clip and airing fields expose descriptive catalog metadata,
including cast and production credits, ratings and genres, movie editions, episode coordinates,
and music video credits. They use committed catalog snapshots with the existing batched lookup
for absent snapshots or fields introduced after the snapshot was captured. The programming
fingerprint excludes the additional graphics display fields captured in these snapshots. Missing
scalars are null and missing lists are empty. The field picker searches names and descriptions. Program fields
describe the physical clip at
`program.metadata`, Guide listings at `now.program.metadata` and `next.program.metadata`, and
individual main airings at `airings.now.program.metadata` and `airings.next.program.metadata`.
Text preparation reads referenced Program fields in batches within
the existing deadline. Metadata-only edits resynchronize graphics for affected channels.
The preparation worker scopes label work to text
overlays and their lookahead, with budget-limited rendering and retries through normal playout
synchronization. Guide template and channel assignment changes invalidate prepared playout.
Generated transparent images and managed media are published as native Next graphics layers on
committed playout items. The preparation worker batches referenced presets and assets for the
committed window. Percentage overlays on source-sized channels are rasterized against the
selected source track dimensions. Weather layers use the selected Plex or Jellyfin video track's
indexed dimensions for each physical part, reusing the batched stream metadata for playout.
Legacy content timing is scoped to the original physical item. Wall timing uses the broadcast
clock. Once timing can also count back from the scheduled primary media end or use the first or last
primary frame of a resolved slot occurrence. Committed airing and occurrence records retain those
bounds across window changes, with recovery from covered rows for older commits. Each physical
playout piece receives the relevant part of the same appearance, and slot-timed layers appear only
on primary content. The editor and frame preview apply the same reference and clipping rules.
Intro- and credits-timed graphics batch-read current detection results for effective presets in the
playout window. They use the first start or last end of each kind. Offsets follow retained source
coordinates across scheduled splits and inserted filler. A cut that removes the reference edge or
the requested appearance start suppresses the layer for that airing. The publisher submits bounded
missing-marker demand after publishing playable output, even when skipping is disabled. The regular
playout retry incorporates new results. Channel previews use cached markers and the sample preview
uses fixed marker ranges.
Image and video overlays also apply during authored filler rolls. Missing
or over-budget graphics produce a preparation warning while the underlying content remains
playable. Scaled overlays must fit the configured output frame, and video and APNG uploads must pass bounded
decoding before they can be assigned. APNG uploads are identified by their animation control chunk
even when named with a PNG extension. Font uploads and restores use Fontconfig to verify character
coverage. The editor loads managed browser font faces and remeasures text on load. Server text with
custom faces uses a disposable renderer with file-specific family aliases and a five-second process
limit. On macOS, the server selects Fontconfig before the clock preflight when a configuration
is available, allowing Sharp workers to use cached font discovery on cold tunes. An explicit
`PANGOCAIRO_BACKEND` takes precedence.
Software scaling uses accurate bicubic rounding for overlays, main video, and image subtitles.
Timed fades require a positive duration. Selection controls remain usable at zero preview opacity.
Preview samples opacity at the selected timestamp and can show wall-clock layers outside their
scheduled times. RTSP joins inside a ramp apply cycle-relative alpha to the local overlay in the
worker's existing FFmpeg process. Prepared dimensions let the worker skip probing the filtered
source at tune time. When a physical item begins inside an anchored fade, a bounded seekable
alpha snapshot carries the active ramp without changing the primary media source or offsets.
Native fades can still jump when tuning into a ramp inside an otherwise uninterrupted item.
Periodic layers allow up to 4,096 appearances per original physical item. The publisher splits
eligible items with more than 512 possible native fade filters across their active layers,
preserving track offsets, original timing anchors, and guide output. Static playout item
boundaries avoid active native ramps. Live HTTP items stay whole to preserve the playlist
cursor. Items with native animated overlays or subtitle conversion also stay whole to
preserve animation position and avoid rereading the subtitle source. RTSP runs can reconnect
and last at least one minute. Seekable runs last at least four seconds. Publication limits
each original item to 256 runs. If those bounds cannot accommodate the fades, playback
continues with a graphics warning and fewer timed layers. Weather and clock canvases do not
use native fade filters. RTSP chunk IDs identify both boundaries. Recovery checks the failed
chunk's end before restarting a worker. Signed RTSP callbacks select a deterministic graphics
revision, including an empty revision for items without overlays. Superseded revisions remain
available through one callback timeout after publication. A callback that selects an older
revision keeps its snapshot files leased through playback of that item.
Playout uses
immutable snapshots so retiring a managed original cannot invalidate a published item. Each channel
retains up to 512 snapshots. It reclaims expired snapshots at the worker’s completed playout cursor
and removes unreferenced files when idle. Concurrent preparations of matching static artwork
share one build within the same asset library. Each channel keeps its own link or atomic copy.
In-flight work is shared across passes, and completed
snapshots that miss publication remain available until reuse or eviction under the channel cap. The preview
runs a short disposable Next channel with a sample backdrop, optional committed channel metadata
and video-track selection, and temporary graphics files. External previews capture a single frame
through the private HTTP or RTSP transport under a separate deadline, then render the overlay locally.
Live feeds use a current frame and finite external files seek to the committed offset. The
authenticated editable-preview context uses the same committed position resolver and exposes
path-free Liquid values without running Next.

Custom Layers are named Graphics resources with stable preset references and independent
placement. The SQLite writer validates references and blocks deletion while a saved preset uses
the definition. Backups retain definitions and omit origin-bound request headers. Restored
definitions that need headers remain unavailable until reconfigured. Explicit preview and draft
testing run a networkless QuickJS script with path-free graphics context and optional response
text from one bounded GET. The host formats the refresh time in the configured broadcast time zone
before passing it into the sandbox. The HTTP broker uses the same origin, LAN, and DNS rules as Custom
Weather. Static SVG is validated in the disposable worker and rasterized to transparent PNG,
with markup, dimensions, execution, and response size limits. QuickJS isolates the guest
JavaScript. Native SVG decoding runs outside QuickJS in the same worker under the Moirai service
account's OS permissions.

The Custom Layers gallery displays saved previews and supports editing and duplicating layers.
Copies start as new drafts with the source's script and settings. Enter origin-bound request
headers separately for each copy. The administrator catalog API exposes refresh rules, HTTP request
and credential indicators, and distinct saved preset counts, including unassigned presets. Catalog
reads batch preset references and thumbnail metadata and never render samples or contact providers.
Saving commits the definition before scheduling a sample render in a separate slot with up to 16
waiting layers. The slot can reuse one of the eight latest successful draft tests for five minutes
when the session, layer, script, endpoint, and effective headers match. Otherwise it uses the same
sample context and HTTP broker as draft testing. A separate SQLite cache retains at most one
transparent PNG up to 320 × 180 per layer and rejects writes for superseded or deleted revisions.
Backups omit these images. The catalog shows a placeholder for older and restored definitions
until they are saved again.

The Graphics Presets gallery composes cached Custom Layer images as stills through the shared
placement canvas. Cards with visible Custom Layers use the authored timing at the sample instant
and show when artwork is preparing or unavailable. Metadata reads and image delivery use the
thumbnail cache. Cards without visible Custom Layers continue to use the animated sample renderer.
Both Graphics editors use account-scoped browser draft recovery and adopt the saved route after
creation. Custom Layer drafts retain script and display settings plus request re-entry flags.
Endpoint URLs and headers stay in memory while editing and in the saved definition after commit.

The editable canvas queues single-layer PNG renders at committed placement sizes and keeps the
last image visible during resizing. Layout requests reuse the editor's path-free preview values,
cancel superseded work, and use a separate bounded slot from full-frame preview and live playout.

Playout hydrates context for assigned Custom Layers in the existing batched preparation window.
Signed loopback canvases retain original appearance timing across seeks and RTSP joins. A
background coordinator shares GET responses by definition revision, resolves pixels for each
committed item and context, and bounds render concurrency and cached bytes. Each publication starts
warming current and upcoming Custom Layers, including at boot. Idle channels use one of the two
render slots and look ahead at least 60 seconds. When the 128-image or 32 MiB cache fills,
nearer appearances take priority over later ones. Deferred work can resume as playback advances
and older images become eligible for eviction. Opening and
full-opacity rasters use the bounded poster cache. Publication, definition edits, reader demand,
and job completion wake the coordinator. Between those events, it waits for the next appearance,
authored refresh, or context expiry. A tune can join or promote that work before the
worker starts. The first visible frame can wait up to 1.5 seconds for the image and fitted pixels.
Prepared contexts expire after a short lease unless a publication can
expose them. Future contexts use at most three quarters of the cache, leaving room for imminent
items. The layout editor and full-frame preview use the same sample time for Custom Layers. Interval
updates continue at their configured cadence with the channel active or idle. The canvas uses the
last compatible image at the current opacity until a replacement fits the requested frame. When an
appearance opens with a prior image, joins reuse that selection for the rest of the appearance.
The prior and replacement images count toward the cache limits, with live demand prioritized over
idle entries. On refresh failure, the canvas
hides or holds an eligible recent image for up to two minutes. Preview and playout preserve
placement through the built-in 4K profile with separate SVG input and canvas limits. Explicit
previews use their own admission slot and gallery sample clips omit Custom Layers.

Weather layers use frame- or source-relative regions with independent width and height. Browser
and server center and proportionally fit the selected readings, artwork, and visible footer to the
limiting layer edges. Unselected readings and empty rows consume no space. Selected readings
reserve stable slots across updates, with secondary columns reflowing to suit the layer box.
Matching forecast days share row and column alignment. Each artwork slot aligns the poster's
measured subject to a common anchor and fits the visible bounds of the whole loop around it.
Lower Third, Side Rail,
Today Focus, and Corner Card arrange the same selected readings, condition artwork, and attribution
inside the authored box. Their placement, bezel, and captions can be authored separately. The
bundled broadcast presets give the weather layer an authored inset inside the rounded shape bezel
and use slanted shape and text badges around a current conditions bulletin or a single-row forecast
with stacked highs and lows. Current Conditions bounds secondary type relative to the primary reading,
insets the composition, and pins the credit to the lower-left of its box. Side Rail keeps one
reading column, while the other styles fit up to two. Broadcast keeps its temperature and Feels
Like stack left-aligned, with space for icon-led readings to the right of the divider. Lower Third
groups Feels Like below the condition. Forecast highs are larger and bold, and lows use normal weight
at 85% opacity.
Adaptive, Broadcast, Lower Third, and Side Rail
draw thin dividers between neighboring forecast days on the transparent canvas.
The bezel and weather box use percentages of output width and height to stay aligned across
aspect ratios. These layers retain their own timing and opacity when weather data is unavailable.
Existing YAML may retain a weather location name. The displayed location is authored in the badge
text layer. Literal captions use the regular text renderer without preparing Guide context.
Scalable weather samples render at 640 × 360 for gallery clips and editor stills.
The renderer composites transparent day and night loops in a bounded signed loopback APNG stream.
Always-visible current conditions in regions up to 720p and forecasts in regions up to 1080p use
two native Next canvas inputs. The current conditions illustration loops in a fixed slot and can
switch artwork while its input remains open. A forecast groups all illustrations in one artwork
canvas and samples the authored fades at the same times as the readings canvas. Readings use a
two-frame-per-second freshness check during the hold. The two inputs share their opening projection,
including an unavailable reading. They retry a missing opening after one readings interval and
can advance independently from there. The illustration cache keys on its artwork and placement,
so a changed reading alone does not invalidate its animation poses. Both canvases
use the channel's existing overlay filter path. Timed current conditions and regions above the
split limits use a shared canvas.
Clouds and smoke billow in six-second loops. Hurricane bands complete a counterclockwise turn in
six seconds with radius-dependent shear around the eye. Falling particles and storm flashes repeat
within the longer cloud loops at three-second intervals. Storm flashes blend an unlit cloud with
the complete lightning bolt and its glow. Wind filaments, leaves, and dust density follow curved
paths, with local eddies that deform the contour. Dust completes a six-second cycle. Clear, fog,
wind, and temperature extremes use three-second loops. Providers
map explicit conditions into fifteen artwork families while retaining their labels. Gallery clips
render fixture weather to a temporary APNG before encoding so a slow raster cannot replace motion
with a still in the saved clip. The editable browser canvas plays the bundled loops except when reduced motion is
enabled. Static previews and reduced-motion artwork use stills extracted losslessly from the
finished WebP loops. The server-rendered preview allows three seconds per raster stage within
the isolated preview slot.
Weather previews label fixture readings even when a configured source or channel is selected.
Sunrise and sunset use the location's time zone and show its short label at the event time when
the zone differs from the server's configured time zone.
Weather providers preserve distinct rain and snowfall measurements where available. The renderer
draws separate rain and snow icons and preserves a generic amount or rate when supplied by the source.
Display conversion uses centimeters for metric totals, switches metric rates from millimeters to
centimeters per hour at 1 cm/h, and uses inch marks for imperial readings. The formatter keeps zero
and marks a positive reading below a tenth of the display unit as a trace. The shared browser and
native layout keeps secondary values on a single baseline, with smaller unit suffixes. Wide
precipitation readings use a full row inside the forecast tile at its standard layout width.
Preview failures log a classified cause and the failing layer's number and type when available.
Logs omit raw tool output and media paths.
The weather credit draws the official mark and legal address on the transparent canvas.
Per-layer YAML can hide either item independently. Both are enabled by default. The channel
graphics warning identifies sources that are missing or require credentials.
Live overlays sample committed item timing, including RTSP joins, without waiting on the weather
provider. Live feeds do not add weather refresh boundaries. For eligible seekable items, stable
boundaries at the shortest configured refresh interval preserve the primary and track offsets.
The first open of each new window selects cached readings at encode time and briefly shares the
projection with the paired input. Normal freshness cutoffs still apply. The existing chunk cap,
minimum segment size, fade starts, animated media continuity, and subtitle conversion guards can
leave the original playout intact. Placement in native-size external feeds uses cached RTSP hints or dimensions collected
through the signed HTTP transport. The shared external probe queue can measure one HTTP source
during steady playback and cancels the probe when a new tune starts. RTSP metadata collection
waits until playback is idle. The native overlay can publish during reconciliation after dimensions are
available. Regions up to 720p use eight poses per second for current conditions and forecasts of up
to four days. Longer forecasts or regions up to 1080p use four poses per second. An opening frame
uses a ready pose or a still from the first frame of the loop. A cold opening holds that still
until the next pose at the chosen cadence is ready, then advances the decorative phase from the
pose it actually displayed. Full-opacity motion waits use the existing per-pose and rolling
budgets. After motion starts, a ready late pose can advance the held frame while the next pose
is still rendering.
Larger regions use static artwork. Raster dimensions are capped at 4,096 pixels per axis and
centered in the authored weather box. Timed overlays sample each fade and hold at their original
boundaries. Items, existing chunks, and RTSP joins omit weather when their playback window contains
no appearance. Gallery and live APNGs use small transparent hold packets for unchanged frames.
Live weather inputs render the opening frame immediately at the requested offset. They pace
subsequent frames against elapsed time, allowing 30 seconds of read-ahead or the channel's
startup buffer plus one HLS segment, whichever is larger. When Next opens a future item, time
already buffered counts toward that allowance. A full buffer leaves the new input at real-time
pace. Disconnecting cancels pending waits. Offline samples render without this limit.
Live streams share a 24 MiB decoded raster cache and a 32 MiB encoded cache, with 8 MiB reserved for
posters. Once opening posters are ready, idle weather preparation can use the same slot to decode
one WebP loop. The separate 24 MiB animation cache retains current and forecast loops at their
fitted sizes when smaller than the bundled artwork, avoiding repeated resizes during startup.
Full-opacity poses at the fitted size bypass the raster cache so a single pose cannot keep an
evicted loop in memory. Single illustrations use transparent padding to skip blending over an
empty canvas. The animation cache can also retain source-size loops across viewers and output
sizes. New loops can reclaim space from artwork out of demand and unused for 15 seconds.
Playback reads individual poses on a cache miss. Next composites the signed APNG canvas using
the channel's selected pipeline, including VAAPI or Quick Sync where the filter graph supports it.
Up to six renders can run, including up to four animation poses. At most eight distinct
posters can wait for admission. A newly needed poster can wait up to 1.5 seconds. After a miss,
the renderer skips further waits for those readings until a matching frame is ready. The renderer
allows 30 ms per decorative pose and 60 ms of total motion waits per half second of video.
When a pose misses this budget, the renderer holds usable pixels and lets later poses catch up.
It prepares full-opacity posters with known dimensions for committed appearances on air or within two
minutes. It uses one spare raster slot at a time and pauses new poster preparation during tune
startup. Unused prewarmed posters can occupy up to 4 MiB of the existing poster cache.

The weather coordinator consumes published item assignments, including idle channels and eligible
filler on enabled channels. Publication and upcoming appearance deadlines drive discovery of
locations used in the next hour. Weather fetches and posters wake for approaching airtime,
freshness, retries, and available capacity. With no assigned layers, the background timers park.
Custom and weather preparation coalesce closely spaced appearance deadlines.
Hour-ahead refreshes share the configured refresh interval and may use at most two of
the four provider slots. Within 120 seconds of airtime, requests take priority and normally finish
prefetch 50 seconds ahead. During longer appearances it also plans refreshes around cache expiry, allowing for
engine work-ahead and retries. Healthy short-lived readings remain eligible for an early refresh.
Requests at a location share a single in-flight sequence and provider-directed cooldown.
An unchanged or missing product backs off independently of other products. Each location sequence
allows three eight-second attempts with three- and seven-second backoffs, subject to the deadline
and provider retry headers. Fetches are
coalesced across channels. Readings are fresh until the earlier of provider expiry or the configured
refresh interval. Timed overlays recheck the in-memory cache at the freshness cutoff, including
during an appearance. Timed forecasts also redraw
from the held snapshot at the location's local day boundary. An outage can hide the overlay,
show an unavailable message, or show last-known readings until the later of provider expiry or
three hours from the observation. Last-known readings show their timestamp when their observation age
reaches the data source's configured refresh interval. The timestamp uses the weather location's
date and time zone at the observation. Partial responses retain
usable data and retry missing products within the prefetch window. Older responses cannot shorten
fresh coverage for their product. Rate-limited playout diagnostics report why a frame entered
fallback using cache timestamps and any available provider status. Hidden layers with unavailable
sources are omitted from playout to preserve video copy; restoring credentials republishes affected
channels. Per-source refresh intervals default to 60 minutes. Location caches and active requests are
isolated by source ID and invalidated after a committed update.

Named WeatherKit, NOAA, Open-Meteo, OpenWeatherMap, and Custom sources are configured under
Settings → Data Sources and assigned to layers by stable UUID. WeatherKit uses server-only ES256
credentials and on-air attribution links to HTTPS subdomains of apple.com. NOAA discovers local grids
and stations, supports overrides, uses offline solar times, and spaces retries by at least 60 seconds.
Open-Meteo fetches both products from its public or commercial host. OpenWeatherMap fetches the
One Call 4.0 current and daily endpoints in parallel and preserves either valid product. Its daily
forecast keeps scalar rain and snow totals distinct from nested hourly rates. Both report up to
eight location-local dates and
solar times, and use the existing per-layer attribution controls. Custom sources access one fixed HTTPS
or explicitly allowed LAN origin with pinned DNS and same-origin redirects. A memory- and time-bounded
QuickJS helper receives response text and coordinates, with no network or credentials. Custom
sources use the same offline solar calculation as NOAA to fill missing sunrise and sunset values
for each location-local date. An omitted daylight flag follows the sun at the frame timestamp,
including polar daylight and darkness. A held projection reuses its readings across solar events
and local midnight. The weather test is bounded separately from playout and does not populate its
weather data cache. Bundled presets use a
networkless Sample Weather source. Backups retain source IDs and configuration but
exclude provider keys and Custom headers. Restored sources that depended on credentials need their
credentials re-entered before playout requests them. A saved preset prevents deletion of its source.

Playback fallback is separate from authored schedule filler. A channel-specific managed upload wins
over the global managed upload, which wins over Moirai's immutable bundled `dead-air.mp4`. Each
observed continuous gap begins at source offset zero. When the rolling boundary advances inside a
gap, regeneration derives the source offset from the materialized interval start; a guide with no
segments instead uses a fixed epoch anchor. The selected file
is truncated for a shorter gap or looped for a longer gap, with source position preserved when daily
files split at midnight, cross a DST transition, or are regenerated after the rolling window advances.
Moirai supplies stereo 48 kHz silence when fallback video has no audio stream. The
adapter uses bounded local-source fragments so tuning never requires a long seek, while the resulting
daily document still covers every instant without gaps or overlaps.

Each managed scope owns one private asset and metadata pair. Replacements are streamed, probed, and
staged together before the complete active directory is replaced with rollback protection. Startup
restores the prior pair if replacement was interrupted. Uploads must contain exactly one non-artwork video stream,
and that stream must have a measured duration of at least 30 seconds; a longer audio or container
duration cannot satisfy this minimum. The minimum does not constrain authored schedule filler such as
short commercials. New fallback metadata retains the selected video index for explicit playout;
startup validation upgrades older metadata atomically using its existing probe, preserving other values.
Invalid or missing overrides fall through to the next source while remaining visible as management
warnings. Settings owns the global override; each channel editor owns its optional channel override.
Removing either override cannot alter the bundled final fallback. A fallback change briefly restarts
only affected active channel workers after their playout files synchronize; inactive channels remain
stopped. Global fallback changes synchronize every channel, while channel override changes synchronize
only their owning channel without invalidating channel configuration or the EPG. Startup reconciliation
removes managed fallback state owned by deleted channels. Removal keeps the old file available until
affected workers have stopped and their inherited playout has been attempted. Replacement stops affected
workers before the fixed asset path changes. A validated storage change remains committed if later
playout synchronization or restart fails; the failed worker stays stopped and normal synchronization or
the next tune retries recovery.

Moirai writes playout files atomically before an active worker can read them. The standalone
`ersatztv-channel` process starts on demand and writes HLS into a private runtime directory. No separate
`ersatztv` server, `lineup.json`, or lineup reload is required.

An active worker retains its startup normalization and channel settings. Relevant changes mark the
session stale; the Status page provides an explicit restart so the operator chooses when to
interrupt viewers.

The default limit is four concurrent channel workers. Playlist and segment requests refresh the
worker heartbeat. The worker exits after the idle timeout captured at launch, which defaults to
90 seconds and can be set from 15 to 300 seconds in 15-second steps. Older settings and backups
use the default, and an update that omits the timeout preserves its saved value.

At capacity, a new HLS tune can reclaim the longest-idle ready or stale worker after 20 seconds
without a request. Admission reserves the slot for the new tune and waits for the selected worker
to exit before starting another. Pending starts count toward the limit. If no worker is eligible or
shutdown times out, the tune returns the existing retryable capacity response. Child output is
bounded, filenames and paths are validated, and shutdown signals the worker process group.

Active-session status records the concrete encoder observed in each worker's optimized FFmpeg
pipeline. It also retains at most 16 recently active client identities per shared channel worker,
using the direct address and bounded User-Agent visible to Moirai. Client observations expire after
a fixed 90-second observation window and are never persisted. For active workers, one additional
batched timeline query identifies the committed item occupying the current wall-clock position and
uses its captured artwork reference. Now-playing titles include series and episode coordinates for
shows and artist credits for music videos. New media snapshots retain artist credits; older music
snapshots fall back to a catalog join within the same query, without rewriting committed timelines.
Missing metadata is omitted, and movie titles retain their existing presentation.
The Status page shows that poster, advances the item's position
locally, refreshes at its finish boundary, follows playback events, and periodically reads the
non-cacheable status resource so session starts and stops recover even when a live event connection
is interrupted.

When local viewing preferences are enabled, each approximate client and media encounter must remain
active for two minutes before it is recorded. The initial item in a tune session contributes two
points and later items contribute one. Per-item pre-roll, mid-roll, and post-roll spans belong to
the primary airing's encounter, so breaks and resumed content do not earn additional scores. The observer caches
the primary item through the airing's finish; joining during inserted filler requires one anchor
lookup, while joining during primary content requires none. Regenerating a channel drains its
pending observations and clears its cached airing and encounter times before playback resumes. Only media and show references, encounter
type, points, and time are persisted; network addresses and User-Agents are not. Effective scores use a 180-day
half-life, and negligible events are pruned after two years. Administrators can inspect the strongest
decayed preferences from a Current scores dialog on Settings, with artwork, hierarchy labels, and
the catalog plot hover, disable both collection and application, or permanently clear the history
from a two-step control in that dialog. Preference changes affect only timeline days subsequently
appended to the configured committed window.

### Audio stream preferences

Playback settings provide global audio language and title defaults, with independent field overrides
in Channel and content/sequence program configuration. Absent fields inherit from global defaults
through Channel and captured program ancestry; null clears an inherited preference. Legacy settings
default to empty preferences without a database migration; backups preserve the settings record.
Playout preparation reads defaults once alongside snapshot inputs, and settings-change events
invalidate read snapshots and shared publication revisions before normal playout reconciliation.
No preferences preserves worker defaults. Otherwise selection ranks matching
language aliases and case-insensitive substrings across display titles and alternate names. Explicit
title matches may select commentary or audio description. Without a matching title, selection prefers
tracks not marked with either disposition when available, then default disposition, descending channel
count, and stream index. Language filtering retains candidates when there are no language matches. Indexed technical metadata
is fetched in bounded batches only for relevant media. Single-file items use top-level stream facts,
including items stored with one playback part; multipart files select independently from per-part facts.
The playout adapter supplies `tracks.audio.stream_index` alongside existing subtitle selections,
without changing the worker or overriding generated silence. Missing metadata falls back to worker
selection. Channel fallback override files retain their existing behavior. Selection cursor identity
excludes audio preferences, and changes flow through normal playout reconciliation without restarting
the active item. Probe cache version 9 collects alternate names and audio-description flags on the
next normal scan; old metadata remains usable with absent aliases and dispositions and unknown
counts ranked below known counts. No automatic rescan or database
migration is required.

### Development and production engine builds

Native development resolves the channel engine in this order:

1. `MOIRAI_ETV_CHANNEL_PATH`.
2. A checkout selected by `ETV_NEXT_DIR`.
3. The pinned `vendor/ersatztv-next` submodule build.
4. `PATH`.

Native worker builds require Rust 1.99.0, selected by the upstream `rust-toolchain.toml` when using
rustup. The build script runs Cargo from the selected checkout so that toolchain selection applies.
Use ErsatzTV FFmpeg `9.1-2` for native playback. The production image bundles the same version.

Useful commands are:

```sh
npm run etv:setup  # Initialize the pinned development checkout
npm run etv:build  # Build the standalone channel worker
npm run etv:check  # Compare schemas and revision with the selected checkout
npm run etv:sync   # Deliberately refresh the compatibility snapshot
```

Native installations require Node.js 24.22.1 or newer within the Node 24 release line. The development
version in `.nvmrc` and both Docker Node stages select 24.22.1, which includes the October 21, 2026
security fixes. Existing installations must update their local runtime or rebuild and recreate their
container to receive these fixes.

The production image derives from the immutable official ErsatzTV-Next image digest recorded in the
Dockerfile and builds the Node application around its `/app/ersatztv-channel` executable. The pinned
upstream image supports `linux/amd64` and `linux/arm64`; upstream dropped `linux/arm/v7`. Moirai releases
continue to target `linux/amd64`. The development submodule is excluded from the
Docker build context.

The Docker build installs all workspaces for compilation and checks. The final image copies a
separate lockfile-based production install scoped to the server workspace. Local semantic inference
uses the CPU, so the Docker install skips ONNX Runtime's CUDA download and packages only the native
ONNX binaries for the target architecture.

Publishing a GitHub release triggers `.github/workflows/publish-image.yml` to build that tagged
commit for `linux/amd64` and push to `ghcr.io/<owner>/<repository>` using the workflow's scoped
`GITHUB_TOKEN`. Images receive the release tag and its normalized semantic version; stable releases
also update `latest`. Prereleases and tags containing a hyphen leave `latest` unchanged. The Docker
build enforces the production guide review gate. Full application verification and screenshot
refresh remain required release preparation steps documented in `CONTRIBUTING.md`.

Production builds run `security:audit` before documentation approval checks and compilation.
The audit uses better-npm-audit over npm's runtime, development, and optional dependency report.
Every finding at low severity or above blocks the build unless its advisory has an active,
unexpired exception in `.nsprc` with explanatory notes and an expiry date. Unsuccessful audit
requests also block the build. Docker uses this same gate, so production builds require access
to the npm advisory service.
The local `build:docker` script defaults to these gates and a `moirai:local` image for `linux/amd64`.
It streams Docker output and highlights explicit disk-space errors after a failed build.
An explicit `--skip-build-checks` sets the build-stage-only `MOIRAI_SKIP_BUILD_CHECKS=true` argument,
running the ordinary build without audit or approval checks. Dependency installation and compilation
remain required; approval records and dependencies are unchanged. Release workflows retain the gated
default.
The documentation build uses markdown-it 15 and scoped Vite 7.3.8 and Vue plugin 6.1.1 overrides
for VitePress 1.6.4. Vite 7 preserves the initial-page chunks required by this guide.
The Transformers.js 3.8.1 dependency uses a scoped Sharp 0.35.6 override to remove vulnerable
image libraries while retaining ONNX runtime support for Intel macOS development.
Transformers.js 4.3.2 requires ONNX Runtime 1.30.0, whose published Node package omits Darwin x64
binaries despite the upstream platform table. Keep the 3.8.1 / 1.22.0 inference stack until a
compatible published runtime restores this target. TypeScript stays on the 6.0 line because
typescript-eslint and Vue checking require the JavaScript compiler API absent from TypeScript 7.
The direct Undici dependency starts at 8.14.1, including the provider-response process-crash fix.
The web application uses Vite 8 with explicit Chrome/Edge 107, Firefox 104, and Safari 16 build
targets to retain the previous browser compatibility floor.
ONNX Runtime 1.22.0 uses global-agent 4.1.8 for its installer, and js-yaml 3.15.2 uses
argparse 2.0.1, whose legacy API supports the YAML CLI. These scoped overrides remove the
unpatched sprintf-js dependency without changing the model runtime or gray-matter's YAML API.
The server uses Fastify Static 10.1.12 or newer in its 10.x line to resolve a patched glob release.
TypeScript ESLint now accepts minimatch 11 directly. The lockfile selects 11.0.12 for the parser,
ESLint, and glob to include the shared matcher cache fix.

## API and web application

### API boundaries

Fastify exposes a versioned `/api/v1` JSON API. Zod schemas validate domain inputs and outputs.
Expected failures use safe, consistent error bodies. Unexpected failures return a generic message and
request ID; complete diagnostics remain in server logs.

Management routes require one opaque administrator-session cookie by default. Explicit public
exceptions cover authentication entry points, health probes, IPTV delivery, XMLTV, and the bounded
logo and artwork resources referenced by those feeds. Playback status, client identities, logs,
media previews, management reads and writes, and the live-event WebSocket require authentication.
The API does not grant cross-origin browser access. The origin guard checks browser origins on
unsafe requests and WebSocket upgrades against the configured application origins and exact
`MOIRAI_ALLOWED_ORIGINS` entries, with a loopback development exception. Protected writes also
require the authenticated session's `X-Moirai-CSRF` synchronizer token. The generated
OpenAPI security requirements identify both the session cookie and this header on protected writes,
and protected operations document the `401` and applicable `403` failures enforced by the shared
guard.

The same route registrations generate an OpenAPI 3.1 contract for every HTTP operation, including
XMLTV, M3U, HLS, artwork, media preview, and log downloads. The versioned `/api/v1/events` payload
union generates a separate AsyncAPI 3.1 contract. `npm run docs:api` validates both contracts and
writes JSON, YAML, and self-contained HTML to the ignored `dist/api-docs/` directory. Generation uses
inert service dependencies, so it does not open SQLite, scan media, or start playback. Documentation
is a development artifact and is not mounted as a production server route.

The HTTP listener binds before SQLite migrations run. A public bootstrap page reports migration
progress while a worker applies pending Drizzle files so the Node event loop can still answer health
probes. `/api/v1/health/ready` returns 200 during that window with a non-essential `migration` check
so Docker health does not unroute the container. After migrations finish, the full application
replaces the bootstrap listener.

Health endpoints have separate meanings:

- `/api/v1/health` and `/api/v1/health/live` are dependency-free liveness checks.
- `/api/v1/health/startup` reports public migration progress (`migrating`, `ready`, or `failed`).
- `/api/v1/health/ready` checks SQLite and the playback engine as essential, and reports scanner,
  media probe, maintenance, timeline, playout sync, media sources, and resource pressure as
  non-blocking context.
- Readiness returns `503` only when SQLite or the playback engine cannot serve. Background and
  per-channel schedule problems stay in the JSON as degraded, non-essential checks.

Readiness timeline status selects only window and health columns. Long catalog, guide, and
materialization work yields to the event loop so the 3-second Docker probe can run.

Docker uses readiness for its container health check.

### SPA architecture

Vue 3, Vite, Vue Router, and Pinia provide the management SPA. Major views include:

- library configuration, browsing, health, and reconciliation;
- media details and best-effort in-browser file preview; credits distinguish explicit non-acting
  appearances and production jobs from Stars, preserving unknown or mixed acting roles as cast, with
  independently remembered More disclosures;
- channel normalization and artwork;
- a Playback page with collection tabs for reusable encoding profiles, XMLTV guide templates, and music video credit templates;
- a Filler page with collection tabs for Pre-Rolls, Mid-Rolls, Post-Rolls, and Tail Fillers;
- guided Quick Setup for movie, show, and music video channels;
- reusable Programs and daily Templates;
- layered Channel Schedules;
- channel and dedicated EPG guide views;
- administrator account and local fallback credential management;
- playback, status, and log views.

The web UI implements the [Moirai design language](design-language/README.md) through runtime semantic
Sass tokens, a locally bundled licensed Inter font, restrained surface gradients, and consistent
controls. Feature partials retain their layout ownership. The permanent corner scale is 2/4/6/8px for small/control/panel/dialog surfaces,
with circular controls kept round. Named resources use a shared title-bar input bound to the same
draft as their body fields. New drafts and duplicates initially focus the name field. Saved resource
editors initially focus the dialog. Existing validation, Save, Reset, and dismissal rules apply to
name changes. Protected resources display a plain title. The standalone design
reference stays outside builds and the Docker context. Inline two-step actions retain their original
footprint while armed; permanent deletion and unsaved-draft dismissal retain modal confirmation.
The Guide feed strip exposes labeled M3U/XMLTV copy buttons with transient success and persistent
failure feedback, including selectable fallback URLs when copying fails.

Filler and Playback each have one sidebar destination and route-backed collection tabs. These use
ordinary links with current-page semantics and horizontal overflow on narrow screens. Existing
collection and resource editor URLs, contextual help, draft retention, and navigation guards remain
owned by their original views; switching collections does not mount inactive editors.
Page tabs on Filler, Playback, Settings, and Graphics pair decorative Lucide icons with visible
labels. Settings and Graphics render the icons through their shared in-place tab component.

Settings separates Playback, Media Servers, Data Sources, and Backups with accessible in-place tabs. Hidden panels
remain mounted to retain drafts and existing resource polling. Settings sections use `/settings/playback`,
`/settings/media-servers`, `/settings/data-sources`, and `/settings/backups`. The Settings entry route
and supported legacy `tab` links resolve to section URLs and preserve unrelated query values and
fragments. Both retired AI URLs show the in-app 404 page in place.
Guide Template editor tabs retain their validated `tab` query
parameter. Section changes and browser history preserve mounted drafts; tab indicators expose pending
changes and failures. Playback readiness is a compact strip. Saved-value disclosures hide secondary filler
and backup details; Engine details opens a dismissible floating popup without expanding the status
strip. Compact Advanced, help, diagnostics, Program browsing/filter, and template-output disclosures
share the form disclosure transition, focus restoration, and reduced-motion behavior. Playback
capacity, filler, and viewing preferences use separate content groups. Settings card
headings use plain semantic icons without a bezel. Data Sources presents AI Providers above Weather.
The Enable AI switch reflects saved activation independently from the Advanced
disclosure, whose handle shares the provider header with the switch, matching Automatic Backup.
The provider title also toggles optional fields; Provider and API Key stay visible and drafts persist. Failed activation
changes preserve the saved switch state and show an inline error. Weather Sources lists reusable named
providers and opens a type-specific editor with write-only credentials. A single Automatic Backup
disclosure exposes the policy fields and schedule/storage details, with its enable switch and saved
schedule summary available while collapsed. AI Providers has Save and Reset in its card footer.
Playback and Backups have a persistent Save/Reset footer.
Playback saves all scalar fields in one request after publishing any staged fallback. Partial success
preserves the remaining draft for retry. Playback save confirmations appear in the footer beside the
actions and dismiss automatically. Reset discards the associated draft after a two-step
confirmation. Page departure and restore protect drafts across all tabs. Settings help lives in
dedicated Playback, AI, Data Sources, and Backups guide pages and the Media library servers section
of the Settings guide. Card-heading help buttons open focused section topics through the existing
drawer, with full-guide links anchored to the same section; the Settings page header has no redundant
help button. The design-language Settings layout documents the same pattern.

The primary Status navigation item also carries the live IPTV readiness state and active channel
count without a separate sidebar card. Navigation scrolls within the available viewport while the
account and sign-out controls remain accessible in the sidebar footer. Unmatched management paths
render an in-app missing-page view inside the shell. Uncaught Vue render failures use the same
empty-state pattern, with reload and Status actions, without putting the error in the URL.

Status conflicts link directly to the affected program or template, with catalog destinations when
no resource ID is available. Account credential updates use the shared dismissible success toast;
credential errors remain beside the form.

Modal editors, Help, confirmations, and mobile navigation share a focus-trap stack. Only the
active layer owns keyboard focus; surrounding content is inert, and dismissal restores the opener
or a surviving destination. Closed mobile navigation is inert below the existing breakpoint.
Editor guide popovers render in their owning backdrop to remain within its focus boundary while
avoiding clipping by scrolling editor content; standalone guide popovers render at the page root.

Saveable resource drafts register native unload protection only while dirty. Library creation and
Settings also confirm route departure without implicitly saving independent sections. Explicit
sign-out checks active drafts before revoking authentication. Cancelled unloads preserve live events.

Settings loads configuration, engine status, learned history, and fallback metadata independently.
Failures retain contextual retry actions; status polling cannot clear unrelated load or save errors,
and retries preserve drafts belonging to other panels. Unavailable configuration and engine state
are not presented as loaded defaults or zero activity. Account, capacity, and shared encoding fields
reveal schema-based errors after blur and update them during correction. Encoding editors summarize
touched errors beside Save, including when channel encoding controls are collapsed; replacing a draft
clears its interaction history without changing the underlying validation contracts.
New channel forms start video/audio and additional subtitle disclosures closed, independently of
remembered disclosure preferences for existing channels.

### Resource navigation and direct usage

Resource catalogs use the same destination vocabulary as navigation. Library creation shares fields
and the modal lifecycle with library settings, retaining Add and Scan and existing draft protection.
Program, template, and channel-schedule introductions live in their corresponding guide topics.
Restricted Markdown callouts preserve their icon and card presentation in both the guide and Help
drawer. Internal management links use ordinary guarded routes.
Program deletion uses the shared permanent-deletion modal from the catalog, inspector, and editor.
Clipboard successes use dismissible five-second toasts; failures remain in context until retry or
dismissal. Credit-template selectors and contextual Help expose explicit read retry actions.

Saved programs, templates, encoding profiles, credit templates, and guide templates expose Used by in the editor
title bar, left of the close control, with a GitBranch icon and a live reference count. Expanding
it opens a right-side panel that narrows the editor content and can be closed from the panel or
the title-bar control. On narrow screens the open panel replaces the form visually without
unmounting its draft. The closed title-bar control does not displace the form. The sidebar animates
a contained grid-width transition so controls reflow without scaling; reduced motion skips the
animation. Continuous resizing is an intentional UX tradeoff to avoid an abrupt width change. The
authenticated resource-usage endpoint groups direct authored occurrences by owner, with role labels
and bounded pagination (50 resources by default, at most 100). Guide-template usage includes channels
that inherit the current default because they have no assignment. Encoding-profile usage remains the
saved profile id; Custom channels are independent of the encoding default. For reusable resources, three scoped
queries check existence, count owners, and retrieve a page in one read transaction; neither catalog
requests nor playback acquire additional queries. Media detail pages keep a right-edge Used by tab
with the TV icon for direct item selections, ancestor-group membership, and current library-query
matches. Query matching shares the scheduling catalog, filters, ordering, and
item limits; one library catalog serves all relevant queries without per-program database reads.
Membership includes unavailable items and does not guarantee playback. Adding an item to a program
refreshes an open disclosure. A separately paginated Playing at section reads current and upcoming
committed timeline occurrences with channel names and times, including absorbed item aliases. It
never materializes schedules or advances selection state; empty results describe only committed
showings. The media-only TV disclosure is anchored to the app content edge.
Usage does not expand inheritance or downstream channels and does not replace authoritative deletion
checks. Channel references open `/channels/<id>`; older `edit` and `new` query bookmarks redirect with
history replacement. Channel, playback-resource, and filler editors use collection-relative
`/new` and `/<id>` paths; duplication uses `/new?duplicate=<id>`. Library creation uses
`/libraries/new`, and settings use `/libraries/<id>/settings`. Route leave and update guards preserve
unsaved drafts, while accepted navigation retains its requested destination. Channel partial saves
adopt the persisted ID without replacing a pending asset draft. Missing resources are reported only
after a successful catalog read, independently of guide availability.

Route state preserves sorting, filters, hierarchy, pagination, and within-page catalog anchors so
browser back and forward navigation restore the same view. Loaded stores retain prior data when a user
returns to a page; initial empty collections have explicit loading states. Library navigation shows
compact scan-status icons derived from shared library metadata and updated directly by scan events,
without fetching a separate scan history for each library or refreshing on every progress event.

Disclosure and navigation-section expansion preferences are stored per section in browser local storage;
storage failures leave controls usable. Choosing Custom encoding still opens its controls.

Session expiry preserves one internal return destination and leaves authentication pages in place
when further unauthorized requests arrive. Sign-in unwraps older nested authentication destinations
with a bounded depth, preserves the final query encoding, and rejects external return addresses.

Library catalog pages window responsive rows with bounded overscan. Full-width section headings and
unmounted title or genre anchors retain virtual positions so sticky navigation can scroll directly to
them without rendering every card on the page.

The library filter presents genre rules first and defaults to Match all, where each genre can be
neutral, primary, required, or explicitly disallowed. Its contextual facets predict the result of
replacing that genre’s rule with each action. Fixed-width genre controls keep names aligned; counts
below 1,000 remain exact and larger counts display thousands rounded to the nearest hundred, while
accessible labels retain exact totals. Match any accepts either primary or inclusion rules
and shows static library totals; switching to it clears exclusions. Primary genre keys are indexed
on media items, using the first valid source genre unless a Moirai-specific NFO
`<genre primary="true">` marker overrides it. Multiple markers use the first valid marked genre.
An additive migration backfills ordered stored metadata; unknown legacy ordering remains null
until scanning refreshes it. Browse and scheduling filters share these rules. Additional filters
cover title, release and indexed dates, minimum indexed popular and user ratings, actors, and
directors. Items without the selected rating value do not satisfy a minimum-rating filter.

Media preview supports `GET`, `HEAD`, and one HTTP range, which permits scrubbing when the browser
supports the source container and codecs. Moirai does not transcode preview files.

### Bundled user documentation

The `@moirai/docs` VitePress workspace builds a task-oriented, version-matched administrator guide.
The runtime image places its normal `.html` output under the SPA distribution at `/help/`. Help
pages, their contextual manifest, and screenshots are public so setup and recovery guidance remains
available before authentication. Unknown `/help/` paths return the guide's 404 page instead of the
management SPA.

The Vue application maps management routes to stable topic IDs and presents restricted rendered
Markdown in an accessible modal drawer. The public `/help/contextual-help.json` manifest contains the
matching full-page path and review state. Vite development serves the generated manifest and source
screenshots directly from the docs workspace.

The development coordinator builds and bundles the full guide at startup and watches authored guide,
theme, review, and helper inputs for debounced, serialized rebuilds. Generated manifests, review
assets, and build output are excluded from watching. Guide failures leave the application running
and retry after the next input change; API-only development skips this work. Refresh full pages or
reopen contextual help after a completed build. Guide builds do not approve review digests.

Filler administration routes share the `filler.presets` help topic, including mid-roll chapter and
break conditions.

Editors with title-bar naming place contextual help before Reset in the footer, or before Duplicate
in protected views. Explicit topic IDs identify the correct guidance in nested editors. Help immediately receives focus and makes the underlying editor inert;
Tab stays inside the drawer and Escape dismisses only help. Closing help restores its opener without
navigating, saving, or discarding the editor draft.

The guide publisher compares staged screenshots with the current PNGs before writing any changes.
It keeps the original bytes when dimensions and alpha match and each 8-bit RGB channel differs
by at most three levels at every pixel. This prevents encoding noise and small rendering differences
from triggering reviews or accumulating across captures.

Each authored page is hashed from normalized Markdown and every referenced local screenshot. A
versioned registry records explicitly approved digests and timestamps; prose, link, or screenshot
changes therefore return the page to `needs-review`. Drafts remain visible in normal builds with a
warning, while `build:production` and default Docker builds reject any outstanding review. The generated
`/help/review.html` dashboard and `docs:user:review:list` command expose the review queue. Guide
sidebar links show review badges from the same generated manifest, refreshed when the guide builds. The
guide outlines added or changed Markdown blocks and changed images using verified approval diffs.
Initial pages are outlined throughout; unavailable baselines do not produce guessed text highlights.
Removed content remains available in the comparison dashboard. The
dashboard includes in-place Before/After image comparisons, initially showing After, and unified
Markdown text diffs. Build-time Git history lookup verifies each baseline against its approval digest
within the last 100 guide commits; unavailable history is labeled explicitly. Generated comparison
images use content-addressed URLs and are cleared on regeneration. Viewing comparisons never changes
approvals, and builds from source archives remain supported without Git history.

The channel editor’s On/Off draft setting controls M3U and XMLTV publication. Disabled channels
retain their configuration and internal schedules, but public feeds omit their channel entries and
programming. XMLTV checks coverage and budgets segments only for published schedules.
The persisted `enabled` setting defaults to true for new and legacy channel configs.

Channel logos can be safe external HTTP(S) URLs or managed PNG files. Managed uploads support an
unconstrained crop and never upscale beyond the source or channel resolution. Browser and server
limits are 4096 pixels per edge and 10 MiB encoded output; source selection is limited to 25 MiB and
64 megapixels. The server fully decodes and normalizes PNG data before storing it atomically.

Quick Setup presents presets on a normal page; choosing one opens its library step in a
resource-editor modal with a shared close header, scrolling steps, persistent
navigation actions, and draft confirmation for close, backdrop, Escape, and route changes. It can
reuse a compatible library or create one and immediately begin its asynchronous
initial scan. Dynamic queries remain valid while that scan is empty, while explicit item, show, and
season choices appear as the index fills. Library queries show every currently indexed match through
an incrementally loaded, horizontally windowed carousel and refresh the loaded range after
programming-affecting scan events. Quick Setup and the full Program editor share the library catalog's
title, release-year, indexed-date, rating, actor, director, and primary/include/exclude genre filters. Dynamic
queries can order matches by title/episode, indexed date, or release date in either direction and
optionally limit the resulting ordered set before excluding unavailable or unmeasured media, so
playback never substitutes items outside the previewed limit. Programs evaluate those choices
against each refreshed scheduling catalog without per-item queries.
Playback-state identity treats omitted and explicit query defaults equally, preserving legacy
sequential cursors and shuffle progress when a name-only edit saves the newer fields.
Review presents four full-width rows with capped 12-item library and source samples, prepared channel
branding, and a resolved sample day in the server timezone. The sample cards reserve room for their
labels within the horizontal carousels. The read-only Quick Setup preview endpoint
shares resource construction and source validation with creation, runs in the scheduling worker pool,
and persists neither resources nor playback state. Samples remain illustrative while indexing and
randomized playback can change output; preview errors do not block valid creation. Completion morphs
the dialog surface to a compact content-sized layout without scaling text, with immediate sizing for
reduced motion. Both logo preparation paths and server PNG normalization preserve alpha transparency.
Final submission atomically creates a content program, a channel using the saved default encoding
profile, and a direct base program assignment with a persistent cursor and unlimited finish-left
midnight boundary. The program name keeps the requested base when free and otherwise takes the next
unused numeric suffix, matching its case-insensitive uniqueness key; a taken channel number still fails the transaction. A new library remains
independent of that transaction because scanning may already be active. Optional local artwork is
fitted without cropping and uploaded afterward; a failed upload leaves the playable core setup
intact and can be retried from the completion screen.

### Live events

`/api/v1/events` is a bounded, versioned WebSocket stream. It reports:

- connection readiness;
- library, watcher, and scan changes;
- scheduling and committed timeline changes;
- background activity snapshot changes;
- playback changes.

Events are hints, not the source of truth. The SPA reconnects transient failures with backoff and
reloads authoritative REST state after connection. Events are not replayed. Slow clients are
disconnected, payload sizes are bounded, and concurrent live connections are capped. Browser upgrade
origins are validated, and each connection closes with policy code `1008` when its associated
administrator session is revoked or expires. The SPA treats that closure as terminal, clears its
authenticated state, and returns to sign-in instead of reconnecting with stale credentials.
Credential replacement gives the initiating connection private-use close code `4001` so it
reconnects with the replacement cookie, while other sessions revoked by that change receive terminal
`1008`. A local session reaching its previously known deadline is revalidated against its sliding
database expiry before the socket closes. An abnormal connection failure first checks the public
session-state endpoint, so a rejected authenticated upgrade ends stale UI state instead of entering
an unbounded reconnect cycle.

Guide consumers coalesce refreshes for reconnects, channel presentation, scheduling, committed
timeline, and programming-affecting scan events. Watcher-status and playback-session noise does not
invalidate guide data.

### Background activity

The Status dashboard reads an authenticated, in-memory snapshot of library scans, schedule
materialization, and intro and credit marker work. Scan rows reuse throttled scanner progress.
Schedule rows follow actual worker admission and generation and are marked complete after the
materialization write is acknowledged. Marker work shows the active phase and the queue size.
The ten-minute history keeps up to 100 individual outcomes and groups automatic marker checks in
bounded time buckets. It starts fresh when the process restarts. Coalesced WebSocket invalidations
and periodic reads refresh the panel without making it a dependency of playback or job execution.

## Configuration backup and restore

Settings exposes configuration ZIP creation, download, import validation, restore, deletion, and
an enabled-by-default automatic policy: every calendar day at 03:00 in `MOIRAI_TIME_ZONE`, retaining
seven automatic archives. Schedule checkpoints include their timezone; timezone changes and legacy
checkpoints re-anchor to the next local 03:00. Temporary backup-volume failures leave future runs
scheduled. Missed occurrences are skipped. Manual and pre-restore recovery archives
require explicit deletion; upgrade recovery retains only the newest three independently of the
automatic policy. `MOIRAI_BACKUP_DIR` defaults to `<data>/backups`; Docker uses a separate `/backups`
volume. Archive manifests carry category, identity, application version, migration markers, sizes,
and SHA-256 checksums, so listing and retention do not depend on the application database. New stored
and downloaded filenames include a filesystem-safe UTC creation timestamp and the opaque identity;
legacy identity-only archives remain listable, restorable, downloadable, and deletable. Deletion uses
a styled confirmation modal identifying the archive. Damaged archive metadata is reported separately
without blocking healthy backups or automatic retention; unreadable archives remain explicitly deletable.
Stored restores confirm intent before validation, then show progress,
errors, and final replacement review in a focused dialog; imports share the same review dialog.
Workers report four validation stages through status polling: archive integrity, database
reconstruction, configuration and relationships, and managed assets.

The backup domain exports durable catalog identities, configuration, viewing/selection state, and
managed channel, guide, and fallback uploads. It excludes authentication, AI credentials, source
media, generated images/search/embeddings/timelines/playout, logs, and scan history. Shared media-server
definitions and accepted/pending library references round-trip with access tokens blanked; restored
connections require sign-in again. Restore validates source variants and server/provider references
without network requests, including pre-reporting schema upgrades. Logical records prevent deleted
secrets from leaking through raw SQLite pages. Workers perform export, ZIP work, validation, and
historical-schema reconstruction using trusted bundled migrations and bound values.
Archive SQL is never executed. Limits are 64 GiB compressed, 128 GiB expanded, and 100,000 entries;
paths, duplicate members, links, encryption, checksums, and managed asset limits are validated.
Authored template, slot, and boundary payloads are checked against shared scheduling contracts.
Compatibility matches a contiguous bundled journal prefix by timestamp, tolerates older obsolete
markers and historical SQL hashes, and deduplicates identical markers. Conflicting duplicates, gaps,
and newer markers are rejected. Trusted schema reconstruction and exact record-column validation
remain required. Validation errors retain safe archive, schema, record, or asset categories across
workers, with request IDs and bounded diagnostics that exclude raw configuration values.

Capture drains admitted configuration mutations before snapshotting the database and managed files,
then releases protection before compression. A disconnected client’s write remains active until its
handler finishes. Read-only draft schedule previews can run during
capture, including those submitted as POST requests. A confirmed restore requires a retained pre-restore
backup, stops consumers and database writers, preserves destination administrator identities while
invalidating sessions, and replaces configuration through a persisted commit-forward journal.
A committed restore restarts exactly once even if its HTTP response disconnects during preparation
or delivery; failed preparation does not trigger a restart. Interrupted replacement resumes before
migrations or consumers start. Fresh services restart in the same process; derived state is rebuilt.
Managed asset directories retain their roots while their contents are replaced from immutable staging,
so mounted asset volumes remain usable and interrupted copies can be retried. Generated directory
contents are also cleared without removing their roots. Staging and resuming a restore check both
configured paths and resolved symlink destinations for overlaps and reject filesystem roots as
cleanup targets. Deployment settings and media paths are not
remapped.
Upgrade recovery runs before migrations and on version changes; failures warn but do not block
startup. Restore preparation failures leave live configuration unchanged. Known storage errors retain
actionable permission, read-only, capacity, or availability diagnostics across workers and persistent
backup warnings; raw filesystem paths and exception messages are not exposed in API errors. Warning
dismissal is authenticated, CSRF-protected, and persisted. Successful retries clear matching warning
categories, while unrelated operations preserve unresolved warnings; future failures appear again.

## Logging and operations

Server logs are redacted, structured JSONL files beneath the persistent data directory. Defaults are:

| Setting             | Default |
| ------------------- | ------: |
| Retention           | 14 days |
| File rotation       |  10 MiB |
| Total retained size | 200 MiB |

Log and artwork megabyte settings are accepted only when they convert to finite, positive,
safe-integer byte counts. Invalid and overflowing values use their documented defaults.

The Logs view provides bounded search, cursor pagination, live refresh that retains loaded older
pages, one-line request entries, and structured details on demand. Filter changes reset the list. Search and level use the `q` and `level` queries for reload and
history restoration. Failed initial loads remain distinct from successful empty results. It
pairs request-start and request-complete records to show method,
endpoint, source IP, status, and duration together. Routine polling of log-reading endpoints suppresses
only automatic access records; failures and file downloads remain logged. Successful readiness,
playback-status, and AI-generation status polls omit routine access records. Failed polls retain their
completion and error records. Starting and cancelling AI generations retain normal request logs.
AI generation writes start, stage, and terminal entries with provider, timing, counts, usage, and safe
failure categories. It never logs prompts, selected titles, provider text, or API keys.

The server is assembled from domain-owned backup, artwork, guide, media, operations, playback, repository,
route, scanner, and scheduling modules. Persistence remains behind one repository facade, while the
server source root contains composition, bootstrap, configuration, documentation generation, and
cross-cutting primitives. Scheduling views compose focused editor components. Styles are
feature-oriented Sass partials, and automated tests mirror production paths under the root `tests/`
directory.

## Security and deployment assumptions

The first visitor initializes full administrator access with either a singleton local account or a
configured Logto traditional-web application. An OIDC-first installation can add local fallback
credentials later. Anonymous local registration closes atomically after either method initializes
the installation. Until that happens, the instance is intentionally claimable; development binds to
loopback and operators must not expose a new deployment before initialization.

Local passwords are 15 to 256 characters and use salted Argon2id hashes. Authored username spelling
is retained separately from its NFKC-normalized, case-insensitive comparison key. Random local
session tokens are stored only as hashes, expire after 30 inactive days, and travel in HttpOnly,
SameSite cookies that become Secure under HTTPS. Active local sessions retain their unpredictable
bearer while extending the durable and browser inactivity deadlines at most once per day.
Credential changes do not alias the revoked bearer to its replacement; the browser fences overlapping
requests so their stale failures cannot discard the replacement response. Credential changes and
operator-issued, single-use recovery codes atomically persist replacement credentials and their new
session while revoking prior local sessions. Local login and ordinary credential replacement compare
the exact password-hash version that was verified inside the same SQLite transaction, so an
overlapping reset cannot leave access authenticated by superseded credentials. Concurrent attempts to
add the singleton local fallback return a controlled conflict without revoking the losing OIDC
session; recovery authority can still replace the winner. Recovery validates its unpredictable
operator token before admitting memory-hard password work, then consumes that authority atomically.
Login and recovery attempts are throttled per client so a guessed username cannot lock out other
addresses, while current-password verification is bounded per identity. Concurrent memory-hard
password work cannot exceed the native worker-pool capacity. Session persistence retains at most 32
sessions per identity and 1,024 across the installation, evicting and disconnecting the oldest when a
new session crosses either limit. Public resources bypass session resolution. Reverse proxies must be
explicitly trusted by IP or CIDR before forwarded client addresses affect authentication throttles.
Session cookies use the effective HTTPS scheme, including trusted proxy forwarding, with an HTTPS
public URL as a compatibility fallback. A distinct explicitly allowed HTTP address can use an
HTTP session cookie. Logto transaction binding and redirect origins follow canonical configuration.
Management and authentication-sensitive responses prohibit shared caching, and browser responses
deny framing to prevent UI redressing from another origin.

Recovery remains reachable from an authenticated browser so a Logto administrator can replace lost
local credentials. Its single-use token stays in the URL fragment until the initial session-state
request succeeds, preventing a transient bootstrap failure from destroying the reloadable recovery
link.

Logto uses discovery plus Authorization Code flow with PKCE, state, nonce, and a short-lived HttpOnly
browser-binding cookie. Provider subjects are scoped by issuer, provider logout hints are encrypted,
and validated back-channel logout tokens revoke a named provider session or fall back to all sessions
for a subject. Each authorization start captures a durable generation so its callback is rejected when
crossed by logout, while bounded, expiring token fingerprints make provider retries idempotent. OIDC
starts are rate-limited per client, callback exchanges and logout verification each have an
eight-operation concurrency cap, expired redirect state is pruned on insertion, and at most 256 live
transactions are retained globally. Logto-backed Moirai sessions have an absolute 24-hour lifetime
and cannot slide beyond it. They are bound to a hash of the provider endpoint and application ID, so
disabling Logto or changing that application configuration revokes them at the next server start;
rotating only the application secret does not. Any identity accepted by the configured Logto
application receives the same full access; Moirai has no roles or variable permissions.

The public URL remains the OIDC callback and media-delivery origin. A separate management URL owns
browser-facing setup, recovery, callback-return, and post-logout links. It may select another port on
the same scheme and hostname so split Vite development reaches the browser UI without changing cookie
scope or enabling an open redirect. The recovery command uses a bounded Vite-specific probe when no
management variable was supplied. Non-loopback development origins bind Vite externally while its
host allowlist remains restricted to the configured management hostname.

External channel logos must be credential-free HTTP(S) URLs no longer than 2048 characters. Unsafe
stored values are omitted from generated output. Channel numbers cannot be relative path segments
because they participate in public stream paths.

`MOIRAI_PUBLIC_URL` must be reachable by IPTV clients. The UI reports a prominent warning while the
loopback default is in use.

The Docker deployment uses one writable persistent data mapping and read-only media mappings. The
integrated playback worker runs inside the same container and must see each configured playback root.

## Current boundaries and deferred work

The current architecture deliberately does not provide:

- roles or variable administrator permissions;
- media-server providers such as Jellyfin, Emby, or Plex;
- template rotations and seasonal rule types beyond the current predicate stack;
- a network or replicated SQLite deployment;
- browser-preview transcoding;
- arbitrary ErsatzTV filter controls.

These features can be added above the existing provider, calendar-rule, persistence, and adapter
boundaries without making the materialized timeline the editable source of truth.
