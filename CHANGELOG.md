# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [2.1.0] - 2027-01-01

### Added
- `GET /api/playlist` endpoint to expand up to 50 playlist entries via `--flat-playlist` directly into the Queue.
- `POST /api/cancel` endpoint and `MAX_CONCURRENT_LEGACY_JOBS` limit (default `4`) for legacy `/api/download` jobs.
- Zero-disk `title`/`artist` FFmpeg container metadata tagging on `/api/stream` (including ID3v2.3 for MP3).
- Backend live stream recording support in the **Live** tab (`.mkv`), saving recorded bytes cleanly on **Stop & Save**.
- Configurable **Simultaneous Downloads** slider (`1–4`) in Settings wired to `queue.setMaxConcurrent()`.
- Pre-flight DNS SSRF check, IPv4-mapped IPv6 (`::ffff:*`), CGNAT, multicast, and embedded-credential blocking.
- Log URL redaction (`logger.redactUrl`), size-based rotation (`LOG_MAX_BYTES`), and opt-in S3 log sync (`SYNC_LOGS_TO_CLOUD`).
- `inFlightInfo` request deduplication on `/api/info` and `writer.reset()` on all storage writers (`fs-access`, `opfs`, `memory`).
- GitHub Actions server smoke/SSRF tests, Linux `Docker Build Check` job, and `.github/dependabot.yml`.

### Changed
- Upgraded Docker base image to `node:26-slim` and GitHub Actions (`actions/checkout@v7`, `actions/setup-node@v7`).
- Bypassed `youtube-dl-exec`'s GitHub REST API postinstall in Docker (direct release CDN fetch) and CI (`YOUTUBE_DL_SKIP_DOWNLOAD=true`) to prevent cloud IP rate-limit failures.
- Enabled TLS verification in `yt-dlp` by default (opt-out requires `ALLOW_INSECURE_TLS=true`).
- Dropped root privileges to the `node` user in `start.sh` before starting `server.js`.
- Raised `fetchJsonWithYtdlp` timeout from `25s` to `45s` (`/api/resolve` miss refresh `40s`) and extended `/api/info` RAM cache from `5m` to `10m`.
- Preferred H.264 (`avc1`) MP4 streams during `/api/stream` format selection.
- Updated Service Worker cache to `omniscient-shell-v3.1` using `Promise.allSettled` on install.

### Fixed
- File corruption when an origin ignores HTTP `Range` on resume and responds with `200`.
- Missing `#EXT-X-MAP` init-segment switches across `#EXT-X-DISCONTINUITY` boundaries in VOD HLS downloads.
- Overly broad DASH manifest DRM blocking (now evaluated per track; multi-period manifests select the longest period).
- `activeJobs` Map memory leak for unclaimed legacy download jobs (30-minute TTL cleanup).

## [2.0.0] - 2027-01-01

### Highlights
Major rewrite combining a zero-build browser media engine (direct downloads, HLS/DASH parsing, AES-128 decryption, live recording, batch queues, and FFmpeg WASM `0.13.0` conversion) with an upgraded Express 5 + `yt-dlp` + FFmpeg streaming backend.

### Added
- **Client-Side Media Engine (`public/js/engine/`)**
  - **URL & File Classifier (`classifier.js`)**: Detects `.m3u8`/`.m3u`, `.mpd`, 13 video extensions, 9 audio extensions, `.vtt`/`.srt` subtitles, 18 platforms (`YouTube`, `Instagram`, `TikTok`, `X / Twitter`, `Facebook`, `Reddit`, `Snapchat`, `Twitch`, `Vimeo`, `SoundCloud`, `Pinterest`, `Dailymotion`, `Bilibili`, `LinkedIn`, `Threads`, `Spotify`, `Kick`, `Rumble`), bare domains, extensionless streams via `Content-Type`, and multi-link batch pastes.
  - **Concurrent Downloader (`downloader.js`)**: 1–8 configurable parallel workers with ordered commit backpressure, exponential backoff + `Retry-After` handling, HTTP `Range` pause/resume reconnects, and smoothed speed/ETA reporting.
  - **Pure-JS HLS Engine (`hls-engine.js`)**: Master/media playlists, variant/audio/subtitle groups, `#EXT-X-BYTERANGE`, `#EXT-X-MAP` fMP4 init maps (including rotating live init segments), native WebCrypto `AES-128-CBC` decryption with key caching, DRM/`SAMPLE-AES`/FairPlay detection, segment-level trim, and live `.m3u8` recording with bounded sequence dedupe.
  - **Pure-JS DASH Engine (`dash-engine.js`)**: MPD XML parser (`SegmentTemplate` with `$RepresentationID$`/`$Number$`/`$Time$`/`$Bandwidth$`, `SegmentTimeline` `<S t d r/>`, `SegmentList`, `SegmentBase`), Widevine/PlayReady/FairPlay/CENC DRM detection, segment-level trim, and lossless client-side video+audio muxing.
  - **In-Browser Conversion (`media-utils.js`, `ffmpeg-engine.js`)**: Instant Web Audio 16-bit PCM WAV extraction and `VTT ↔ SRT` subtitle conversion with zero extra download; lazy-loaded **FFmpeg WASM `0.13.0`** (`@ffmpeg/core-mt` multi-threaded when `crossOriginIsolated`, recursive ESM Blob bundler, `WORKERFS` mount with 550 MB MEMFS guard) converting/remuxing to `MP4`, `MKV`, `WebM`, `MP3`, `M4A`, `OPUS`, `FLAC`, `WAV`, and `GIF`.
  - **Adaptive Storage (`storage.js`)**: `File System Access API` → `OPFS` → in-memory `Blob` fallback, with automatic cleanup of OPFS temp files older than 2 hours.
  - **Queue & History (`queue-manager.js`, `history.js`)**: Concurrent job queue with pause/resume/cancel/retry, Canvas speed sparklines, 1-click **Convert / Trim** handoff, and `localStorage` history (max 100 entries, search, JSON export, re-analyze).
- **Web UI & PWA (`public/`)**
  - 4-tab responsive layout (**Download**, **Convert**, **Live**, **Queue**) with cross-tab live Activity Bar, inline video/audio preview, collapsible **More options** (Trim + `Intl.DisplayNames`-sorted subtitles), global drag-and-drop overlay, inline SVG icons, Web Share Target (`manifest.json`), and app-shell Service Worker (`sw.js`).
- **Backend API & Streaming (`server.js`)**
  - `/api/health` capability check, `/api/info` with 5-minute RAM cache (200 entries, 8 MB stdout cap) and YouTube `oEmbed` fallback, `/api/resolve` for safe 1-hop CDN redirects, `/api/stream` streaming `yt-dlp` (optionally piped through `ffmpeg` for `mp4`, `webm`, `mp3`, `m4a`, `wav`, `opus`, `flac`, `aac`, plus `--download-sections` trim and transient `403` retry), and `/api/subs` for single subtitle downloads with `429` handling.
  - `express-rate-limit` windows, SSRF checks on literal private/local hosts, RFC 5987 safe `Content-Disposition`, `ALLOWED_ORIGINS` CORS, `COOP`/`COEP` headers, graceful `SIGTERM`/`SIGINT` cleanup.
- **Container & Deployment**
  - `node:24-slim` `Dockerfile` (system `ffmpeg`, `python3`, `cloudflare-warp`, duplicate `ffmpeg-static` removed, `HEALTHCHECK`), hardened `start.sh` (`COOKIES_BASE64`, verified `warp=on|plus` check via `cdn-cgi/trace`, bounded `yt-dlp` nightly update), `docker-compose.yml`, `render.yaml`, `vercel.json`, `public/_headers`.
- **Repository & CI**
  - MIT `LICENSE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, issue/PR templates, and GitHub Actions CI (Node 24 LTS).

### Changed
- Upgraded production dependencies: `express@5.3.0`, `express-rate-limit@8.7.6`, `dotenv@18.0.10`, `cors@2.8.6`, `@aws-sdk/client-s3@3.1200.0`, `ffmpeg-static@5.3.0`, `youtube-dl-exec@3.1.20` (`0` npm audit vulnerabilities).
- Prefer direct `https` formats over `m3u8` during `yt-dlp` format scoring for better streaming reliability.

### Removed
- Third-party downloader API integrations (Cobalt, VKR).
- Legacy monolithic `public/script.js` and `public/style.css`.

## [1.0.0] - 2026-08-23
- Initial clean Node.js architecture with Express backend, `yt-dlp` runner, S3/R2 helper, and web UI.