---
id: operations.configuration
title: Configuration reference
description: Understand the environment settings most operators need to change.
contextual: false
---

# Configuration reference

Most installations need only a few environment values:

| Setting | What it controls |
| --- | --- |
| `MOIRAI_PUBLIC_URL` | HTTP or HTTPS origin that IPTV clients use for playlists, guide data, artwork, and streams. |
| `MOIRAI_MANAGEMENT_URL` | Browser origin when the management interface uses a different port. |
| `MOIRAI_DATA_DIR` | Persistent database, artwork cache, logs, and playback working files. |
| `MOIRAI_BACKUP_DIR` | Dedicated directory for configuration ZIPs; can use a separate writable Docker mount. Host bind mounts need [folder ownership and permissions](/getting-started/docker#bind-mount-permissions-on-linux) that allow the container user to read, write, and search the directory. |
| `MOIRAI_PLAYBACK_STREAM_DIR` | Folder for generated playback/transcode output. Defaults to `streams` inside the data directory (`/data/streams` in Docker). An absolute path can point to a separate writable mount. |
| `MOIRAI_TIME_ZONE` | Local time zone used for guide dates, schedule boundaries, and automatic backups. |
| `MOIRAI_LOG_LEVEL` | Amount of server detail retained in logs. |
| `MOIRAI_TRUST_PROXY` | Narrow IP addresses or networks allowed to supply forwarded request details. |
| `MOIRAI_ALLOWED_ORIGINS` | Extra exact browser origins for local administration, such as a tailnet address. |

The supplied image listens on port 3000 and stores state under `/data`. Media folders need separate read-only mounts. You can also [map a writable transcode folder](/getting-started/docker) separately from persistent application data. Hardware acceleration devices and their owning group IDs must also be passed into the container explicitly.

Keep secrets such as `MOIRAI_LOGTO_APP_SECRET` outside version control. Trust only reverse proxies you control. An overly broad `MOIRAI_TRUST_PROXY` lets clients influence the client address and scheme Moirai uses for authentication.

## Set environment values

With Docker Compose, add settings under the service's `environment` section. A value in a host `.env` file reaches the container only when the Compose file references it or loads it through `env_file`. Recreate the container after changing its configuration with `docker compose up -d`.

For a local checkout, `npm run dev` loads the root `.env` file. A built local server can load it with `node --env-file-if-exists=.env apps/server/dist/main.js`; `npm start` does not load it automatically. Values already exported in the shell take precedence.

## All environment settings

These are the application defaults. The Docker image overrides `MOIRAI_HOST` to `0.0.0.0`, `MOIRAI_DATA_DIR` to `/data`, and `MOIRAI_ETV_CHANNEL_PATH` to `/app/ersatztv-channel`. The repository's source-build Compose file also sets `MOIRAI_MAX_EXPLICIT_MEDIA_ITEMS` to `500` unless overridden; the application default is `5000`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MOIRAI_HOST` | `127.0.0.1` | Server bind address |
| `MOIRAI_PORT` | `3000` | Server port |
| `MOIRAI_PUBLIC_URL` | `http://127.0.0.1:<MOIRAI_PORT>` | HTTP(S) origin that viewers can reach; paths are not supported |
| `MOIRAI_MANAGEMENT_URL` | `MOIRAI_PUBLIC_URL` | Browser UI origin; may differ only by port for split development servers |
| `MOIRAI_WEB_PORT` | `5173` | Development-only Vite server port; unused by production serving |
| `MOIRAI_WEB_HOST` | Derived | Optional Vite bind address for development |
| `MOIRAI_TRUST_PROXY` | Unset | Comma-separated proxy IPs/CIDRs trusted to report the original client address, host, and scheme |
| `MOIRAI_ALLOWED_ORIGINS` | Unset | Comma-separated exact HTTP(S) origins allowed for browser administration |
| `MOIRAI_LOGTO_ENDPOINT` | Unset | Logto tenant origin; enables Logto only when all three Logto values are set |
| `MOIRAI_LOGTO_APP_ID` | Unset | Traditional-web application ID issued by Logto |
| `MOIRAI_LOGTO_APP_SECRET` | Unset | Traditional-web application secret; never returned or logged |
| `MOIRAI_LOG_LEVEL` | `info` | Structured server log level |
| `MOIRAI_LOG_DIR` | `<data>/logs` | Rotating structured server log directory |
| `MOIRAI_GUIDE_DAYS` | `3` | Guide and XMLTV horizon in local calendar days, including today; accepts 1–14. One extra day is generated internally. |
| `MOIRAI_LOG_RETENTION_DAYS` | `14` | Maximum age of retained JSONL logs |
| `MOIRAI_LOG_MAX_MB` | `200` | Maximum total retained log size |
| `MOIRAI_LOG_FILE_MAX_MB` | `10` | Rotation size for an individual log file |
| `MOIRAI_TIME_ZONE` | Host time zone | IANA time zone used for guides, schedules, and automatic backups |
| `MOIRAI_DATA_DIR` | `./data` | SQLite, artwork cache, and persistent application data |
| `MOIRAI_BACKUP_DIR` | `<data>/backups` (`/backups` in Docker) | Configuration ZIPs with independent automatic, manual, pre-restore, and upgrade recovery retention |
| `MOIRAI_ARTWORK_CACHE_MAX_MB` | `2048` | Maximum persistent artwork cache size |
| `MOIRAI_ARTWORK_CACHE_MAX_ENTRY_MB` | `25` | Maximum size of one cached image |
| `MOIRAI_ARTWORK_TRANSFORM_CONCURRENCY` | `4` | Maximum concurrent artwork renders |
| `MOIRAI_FFPROBE_PATH` | `ffprobe` | ffprobe executable used for technical media inspection |
| `MOIRAI_MEDIA_PROBE_CONCURRENCY` | `2` | Maximum concurrent media probe processes |
| `MOIRAI_MEDIA_PROBE_TIMEOUT_MS` | `15000` | Deadline for inspecting one media file |
| `MOIRAI_SCHEDULING_WORKERS` | `2` | Schedule and catalog workers; `0` runs this work on the main thread |
| `MOIRAI_SCHEDULING_WORKER_QUEUE` | `32` | Ordinary queued/in-flight jobs; live tunes have additional reserved capacity described below |
| `MOIRAI_MAX_EXPLICIT_MEDIA_ITEMS` | `5000` | Maximum items in one selected-items program; accepts `1`–`25000` |
| `MOIRAI_SCAN_CANCEL_GRACE_MS` | `5000` | Wait limit for cancelled native filesystem work |
| `MOIRAI_SHUTDOWN_DEADLINE_MS` | `10000` | Production graceful-shutdown deadline |
| `MOIRAI_SCAN_HISTORY_RETENTION_DAYS` | `30` | Maximum completed scan-history age |
| `MOIRAI_SCAN_HISTORY_MAX_PER_LIBRARY` | `2000` | Maximum completed scans retained per library |
| `MOIRAI_ETV_CHANNEL_PATH` | Auto-detected | Standalone `ersatztv-channel` executable |
| `MOIRAI_PLAYBACK_STREAM_DIR` | `<data>/streams` | Ephemeral HLS worker output |
| `MOIRAI_PLAYBACK_PLAYOUT_DIR` | `<data>/playout` | Private validated daily playout documents |
| `MOIRAI_PLAYOUT_SYNC_INTERVAL_SECONDS` | `60` | Seconds between playback schedule updates |
| `MOIRAI_PLAYBACK_READY_TIMEOUT_MS` | `30000` | Base deadline for a new HLS worker to become ready. Moirai adds time for a channel buffer above three segments and a bounded grace period for external live input. |
| `MOIRAI_PLAYBACK_STOP_GRACE_MS` | `5000` | Grace before a channel worker is force-stopped |
| `ETV_NEXT_DIR` | Unset | Optional alternate developer checkout for Next |

`MOIRAI_DEBUG` also enables extra diagnostics when set to `1` or `true`; it is off by default.

Use an IANA time zone such as `America/New_York` for `MOIRAI_TIME_ZONE` when the server's default does not match your schedule. In Docker, set it explicitly for predictable local schedule times.

Relative `MOIRAI_DATA_DIR` and explicit `MOIRAI_LOG_DIR` paths resolve from the project root. Relative stream and playout paths resolve inside `MOIRAI_DATA_DIR`. Keep the data directory persistent and use container paths for media libraries and playback roots.

`MOIRAI_PUBLIC_URL` and `MOIRAI_MANAGEMENT_URL` must use the same scheme and hostname; only their ports may differ. Development normally uses port 5173 for the browser and port 3000 for the API. The development command selects the browser return address automatically unless `MOIRAI_MANAGEMENT_URL` is set.

Use `MOIRAI_ALLOWED_ORIGINS` to add browser addresses for local admin setup, sign-in, and live updates. List each HTTP or HTTPS origin separately, including its scheme and any non-default port. A trailing slash is optional. The list accepts origins only, so omit paths, credentials, queries, fragments, and wildcards. See [Access Moirai over Tailscale](/getting-started/access#access-moirai-over-tailscale) for examples.

If you use both HTTP and HTTPS for administration, prefer separate hostnames. Browsers share cookies across ports on the same hostname. After you sign in over HTTPS, an HTTP sign-in on the same hostname can appear to succeed but leave you signed out, even when the two addresses use different ports.

Configure all three Logto values together or leave all three unset. See [Set up Logto](/getting-started/access) for provider settings and callback URLs.

For `MOIRAI_TRUST_PROXY`, use the immediate proxy's IP address as Moirai sees it. In Docker this can be a bridge address rather than `127.0.0.1`. Multiple entries are comma-separated, and CIDRs and the `loopback`, `linklocal`, and `uniquelocal` groups are also accepted. The proxy must overwrite client-supplied forwarded headers with the original client address and browser-facing host and scheme. Moirai uses the forwarded client address for sign-in rate limits and the forwarded scheme to set `Secure` on HTTPS session cookies, including when the IPTV URL uses HTTP.

## Local playback tools

`MOIRAI_ETV_CHANNEL_PATH` selects a prebuilt channel worker. Otherwise Moirai checks `ETV_NEXT_DIR`, the pinned development submodule's build, and then `PATH`. The management UI remains available without the worker, but playback is unavailable. The Docker image already includes the worker and media inspection tools.

`MOIRAI_WEB_PORT` and `MOIRAI_WEB_HOST` apply only to local development. For a non-loopback development hostname, the web server binds all interfaces but accepts only the configured hostname. `MOIRAI_WEB_HOST` can override the bind address.

## Local similarity model

Similar Items Programs use `BAAI/bge-small-en-v1.5` locally on the CPU. Every server build packages the pinned ONNX model, tokenizer, and license in `apps/server/dist/embedding-model`. Container images include that complete server build. Native deployments should copy the entire server `dist` directory, including the model folder. Changing `MOIRAI_DATA_DIR` does not change the bundled model location.

One background worker prepares the library, releases the model after a minute without work, and suspends under system resource pressure. English descriptions give the best results with this model. If the bundle is incomplete, Similar Items may show an error while the rest of Moirai remains available; rebuild or reinstall may be needed to fix it.

## Media library servers

In **Settings**, use **Media Servers** to add or edit shared Plex, Jellyfin, and Emby connections. Use the **Server** and **Authentication** cards to enter its address and sign in with username/password (Jellyfin or Emby), a Plex link code, or a direct token/API key. **Test connection** checks edited values without saving them. Editing lets you rename it, replace its credential, or change local folder mappings for all libraries using it. Deleting a server is available only when no accepted or pending library source uses it. See [Libraries and scanning](/libraries/managing-libraries) for connection and credential details.

## AI content selection

AI content selection is provided as a means of initially generating content lists using just a general idea rather than making explicit choices. It's disabled by default because it needs a configured AI provider, API key, and established budget to use.

In **Settings**, open **AI provider**, choose one of the common providers or Custom, enter the provider’s API key if applicable, and save. Moirai checks the connection once to verify functioning setting values.

Each provider keeps its own key and preferences. Switching providers changes new generations immediately; a generation already running keeps the settings it started with. Turn off the **Enable AI** switch to hide it from new Programs while retaining saved keys, or use **Forget key** to erase one provider’s key. Keys are stored in an owner-readable-only file under `MOIRAI_DATA_DIR` and are never shown again in Settings.

Moirai currently recommends `gpt-6.1-sol` for OpenAI, `claude-sonnet-5-5` for Anthropic, `grok-4.7` for xAI, and `deepseek/deepseek-v4-pro-0813` for OpenRouter, which will all change over time as new models are released. Leave the custom model field empty to follow the current recommendation. Expand the **AI provider** advanced settings to enter a custom model ID to keep using an older model instead.

**Advanced** offers web research for OpenAI, Anthropic, xAI, OpenRouter, and Custom, off by default. Basic matching uses library details and the model’s existing knowledge while web research lets the model check promising titles when those details do not show whether they fit (e.g., whether an episode is set on Halloween). This often finds more good matches but can take longer and cost more. The selected model and account must support the search tool for that endpoint.

**Custom** accepts a model ID, endpoint URL, and mode and response settings; web research requires a compatible search tool in the chosen API format. A Custom key is optional for local servers.

Non-search generation reviews up to 1,000 candidates in limited batches, validates provider references, and keeps usable reviewed matches even if final refinement fails. Different models can return anywhere from a few to many suitable titles. Generation can take up to five minutes but generally completes more quickly. Saved or cancelled generations may still incur provider charges.

Browser reloads do not cancel generation. The server retains completed results for one hour, holds at most 32 jobs, and permits two active jobs. Restarting the server clears these jobs. In **Advanced**, set the web research time limit to 5, 7, 10, or 15 minutes for the selected provider; it defaults to 7 minutes. No new searches start after three minutes, but research already running may use the remaining time. Web research also has a limited call budget; provider billing and timing can vary.

Prior to requesting any full model calls, Moirai uses local matching and model-assisted discovery to shortlist movie, other-media, or episode candidates. Filesystem information is never sent to the provider.

### Choose a model and manage costs

Start with a lower-cost model that supports your chosen endpoint and search settings. For OpenAI, `gpt-6.1-sol` is a reasonable starting point: it supports Responses and web search at lower token rates than `gpt-6-astra`. Compare selections on several familiar prompts, especially requirements that depend on details missing from plot summaries. A more expensive model is worth using only when its results justify the extra cost for your library. Other compatible providers can be used with the same approach; model names, capabilities, and prices are provider-specific.

For reference, these are OpenAI's standard short-context rates as of October 12, 2026, per million tokens:

| Model | Uncached input | Output |
| --- | ---: | ---: |
| `gpt-6.1-sol` | $2 | $10 |
| `gpt-6-astra` | $10 | $50 |

Check [current OpenAI pricing](https://developers.openai.com/api/docs/pricing) and [model capabilities](https://developers.openai.com/api/docs/models/gpt-6.1-sol) before choosing.

OpenAI web search adds $0.01 per billable call plus search-content tokens charged at the model's rates. For example, 100,000 uncached input tokens, 9,000 output tokens, and ten billable searches would cost about **$0.39 with Sol** or **$1.55 with Astra** at those rates. These are estimates, not spending caps; cache writes, service tiers, long-context pricing, and provider billing details can change the total.

To target about $0.50 per generation, try the lower-cost model first while preserving candidate coverage. Keep search enabled for nuanced requirements that metadata cannot reliably establish; disable it for simpler requests when model knowledge and library metadata are sufficient. Local embeddings help rank candidates without paid embedding API calls, but they cannot recover facts absent from their source metadata. Better and more detailed metadata is the best cost-saver.

Saving and playback do not incur generation charges. Generating again does, and failed or cancelled requests may still be billed for work already performed.
