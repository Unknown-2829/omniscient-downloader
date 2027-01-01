<div align="center">

# Omniscient Downloader

**Self-hostable web media downloader, live HLS recorder, and in-browser FFmpeg converter.**

Download videos, audio, playlists, and subtitles from **YouTube, Instagram, TikTok, X**, **HLS (`.m3u8`)**, **DASH (`.mpd`)**, and direct links — or convert and trim local files directly in the browser using **Web Audio** and **FFmpeg WASM `0.13.0`**.

[![CI](https://github.com/Unknown-2829/omniscient-downloader/actions/workflows/ci.yml/badge.svg)](https://github.com/Unknown-2829/omniscient-downloader/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Unknown-2829/omniscient-downloader?color=8a2be2)](https://github.com/Unknown-2829/omniscient-downloader/releases/tag/v2.0.0)
[![License: MIT](https://img.shields.io/badge/License-MIT-a855f7.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-10b981.svg)](package.json)
[![FFmpeg WASM](https://img.shields.io/badge/FFmpeg_WASM-0.13.0-ff2a5f.svg)](public/js/engine/ffmpeg-engine.js)
[![PWA Ready](https://img.shields.io/badge/PWA-Installable-38bdf8.svg)](public/manifest.json)

[Overview](#overview) • [Features](#features) • [Formats & Platforms](#formats--platforms) • [Architecture](#architecture) • [Quick Start](#quick-start) • [API](#api-reference) • [Configuration](#environment-variables) • [Limitations](#known-limitations)

</div>

---

## Overview

Omniscient Downloader combines two pieces that work together or independently:

1. **Zero-build static web app (`public/`)** — Runs entirely in the browser using native ES modules. Handles direct media URLs, HLS (`.m3u8`) and DASH (`.mpd`) streams, AES-128 decryption, live HLS recording, batch queues, subtitle conversion, and local audio/video conversion without requiring a backend server.
2. **Optional Node.js + Express backend (`server.js`)** — Wraps `yt-dlp` and `ffmpeg` (with optional Cloudflare WARP SOCKS5 or custom HTTP/SOCKS proxies and optional S3-compatible storage) to extract and stream media from platforms or CORS-restricted URLs that browsers cannot fetch directly.

There is no user account system, database, analytics, or dependency on third-party downloader APIs (like Cobalt or VKR). Download history and settings are stored locally in the browser's `localStorage`.

---

## Features

### Downloading & Stream Parsing
- **Smart URL & file classifier** — Detects `.m3u8`/`.m3u`, `.mpd`, direct video/audio URLs, subtitle files, extensionless CDN links (via `Content-Type` probe), 18 named platforms, bare domains (auto-adds `https://`), and multi-link pastes (routed automatically to the Queue).
- **Direct file downloader** — Streams files with `AbortController` cancellation, HTTP `Range` pause/resume reconnects (truncating/resetting the writer if an origin ignores `Range` and replies `200`), exponential backoff retries (including `Retry-After` on `429`/`5xx`), and live speed/ETA smoothing.
- **Pure-JS HLS (`.m3u8`) engine**:
  - Master playlist quality variants plus separate audio and subtitle track groups
  - `#EXT-X-BYTERANGE` and fragmented MP4 `#EXT-X-MAP` initialization segments (including rotating init maps on live streams and VOD `#EXT-X-DISCONTINUITY` boundaries)
  - Native **WebCrypto `AES-128-CBC`** decryption with key caching and RFC 8216 sequence IV handling
  - DRM detection (`SAMPLE-AES` and non-`identity` `KEYFORMAT` such as FairPlay)
  - Segment-level clip trimming (`start` / `end` timecodes)
- **Pure-JS DASH (`.mpd`) engine**:
  - Parses `AdaptationSet`, `Representation`, video/audio/subtitle tracks, and ISO-8601 durations (selecting the longest content period in multi-period manifests)
  - Supports `SegmentTemplate` (`$RepresentationID$`, `$Number$`, `$Number%05d$`, `$Time$`, `$Bandwidth$`), `SegmentTimeline` (`<S t d r/>` including negative repeat counts), `SegmentList`, and single-file `SegmentBase`
  - Per-track Widevine, PlayReady, FairPlay, and CENC `ContentProtection` detection (keeps non-DRM qualities selectable)
  - Downloads video and audio tracks concurrently and performs lossless client-side muxing (`-c copy +faststart`)
- **Platform extraction & playlists via `yt-dlp`** — Deduplicates video quality buckets per resolution/FPS (preferring direct `https` and H.264/avc1 MP4 streams), expands playlists (up to 50 items via `/api/playlist`) directly into the Queue, embeds `title`/`artist` container tags on streamed outputs, lists audio tracks and prioritized manual/auto subtitles (formatted with `Intl.DisplayNames`), caches metadata in memory for 10 minutes (200 entries, 8 MB stdout cap), and falls back to YouTube `oEmbed` when extraction fails.
- **1-hop redirect or live pipe** — `/api/resolve` redirects the browser directly to the CDN URL when safe (skipping HLS/DASH and IP-locked hosts such as `googlevideo.com`, `fbcdn.net`, and `cdninstagram.com`). Otherwise `/api/stream` pipes `yt-dlp` (and `ffmpeg` when remuxing/transcoding) straight through RAM to the HTTP response without writing to disk.

### Live Stream Recording
- Records live `.m3u8` playlists directly in the browser with selectable variant quality, or live platform streams (YouTube, Twitch, Kick, etc.) as MKV via the connected backend.
- Tracks elapsed time, saved bytes, segment count, and throughput while deduplicating sequence numbers (bounded cache so multi-hour recordings stay memory-safe).
- Supports AES-128 encrypted and fMP4 live streams (saves `.mp4` for fMP4, `.ts` for MPEG-TS, or `.mkv` via backend); clicking **Stop & Save** finalizes and saves the recorded bytes cleanly.
- Shows a persistent cross-tab **Activity Bar** with elapsed time, size, and quick **Stop** button while browsing other tabs.

### Local Conversion & Trimming
- **Instant offline tools (zero extra download)**:
  - Extract audio from browser-decodable video/audio files to 16-bit PCM **WAV** via Web Audio API (with trim range)
  - Convert subtitles between **WebVTT (`.vtt`)** and **SRT (`.srt`)**
- **Lazy-loaded FFmpeg WASM `0.13.0`**:
  - Automatically uses multi-threaded **`@ffmpeg/core-mt`** when `crossOriginIsolated` (`COOP`/`COEP`) headers are enabled
  - Recursively bundles relative ESM imports into same-origin Blob URLs so module Workers run without cross-origin errors
  - Mounts local `File` inputs via **`WORKERFS`** when available to avoid double-copying large files into JS memory
  - Converts or trims to `MP4`, `MKV`, `WebM`, `MP3`, `M4A`, `OPUS`, `FLAC`, `WAV`, or animated `GIF` (`12 fps`, `480px` Lanczos)
  - **Fast Mode** lossless container remux (`-c copy`, with `aac_adtstoasc` for `.ts → .mp4`)
  - Resolution scaling (`1080p`, `720p`, `480p`, `360p`), audio bitrates (`96k`–`320k`), and exact `-ss`/`-t` clip trimming
- **1-click handoff** — Completed downloads under 300 MB (up to 3 most recent) expose a **Convert / Trim** button straight into the Convert tab.

### Queue, Storage & PWA
- **Batch queue** — 1–4 configurable simultaneous downloads (and 1–8 parallel segment workers per job), pause/resume/cancel/retry controls, in-place DOM updates, and live Canvas speed sparklines.
- **Adaptive large-file writer** — Writes via `File System Access API` (`showSaveFilePicker`, opt-in on Chromium) → **OPFS** (Origin Private File System sandbox disk) → in-memory `Blob` fallback. Auto-prunes stale OPFS temp files older than 2 hours on startup, with manual usage inspection and cleanup in Settings.
- **Local history** — Stores up to 100 entries in `localStorage` with instant search, re-analyze shortcut, delete, and JSON export.
- **Installable PWA & UX** — App-shell Service Worker (`sw.js`, never caches `/api/*` or external media), Web Share Target (`/?url=` / `/?text=`), global drag-and-drop file overlay, inline video/audio preview, collapsible **More options** panel (Trim + Subtitles), self-contained SVG icon set (no FontAwesome or Google Fonts CDN), responsive down to `360px` mobile widths.

---

## Formats & Platforms

### Formats & Protocols

| Category | Supported |
| :--- | :--- |
| **Streaming Protocols** | HLS (`.m3u8`/`.m3u`, VOD + Live, TS & fMP4, byte-range, AES-128-CBC), DASH (`.mpd`, `SegmentTemplate`/`SegmentTimeline`/`SegmentList`/`SegmentBase`) |
| **Direct Video Input** | `mp4`, `m4v`, `webm`, `mkv`, `mov`, `avi`, `flv`, `wmv`, `ogv`, `ts`, `mts`, `3gp` |
| **Direct Audio Input** | `mp3`, `m4a`, `wav`, `ogg`, `oga`, `opus`, `flac`, `aac`, `wma` |
| **Browser Output (FFmpeg WASM)** | Video: `MP4`, `MKV`, `WebM`, `GIF` · Audio: `MP3`, `M4A`, `OPUS`, `FLAC`, `WAV` |
| **Backend Output (`/api/stream`)** | Video: `mp4`, `mkv`, `webm` · Audio: `mp3`, `m4a`, `wav`, `opus`, `flac`, `aac` |
| **Subtitles** | `VTT`, `SRT` (download via `/api/subs` or manifest URL; instant offline `VTT ↔ SRT`) |

### Recognized Platforms
The URL classifier recognizes **18 platforms** out of the box (routed to the backend when connected):

`YouTube` · `Instagram` · `TikTok` · `X / Twitter` · `Facebook` · `Reddit` · `Snapchat` · `Twitch` · `Vimeo` · `SoundCloud` · `Pinterest` · `Dailymotion` · `Bilibili` · `LinkedIn` · `Threads` · `Spotify` · `Kick` · `Rumble`

Any other site supported by your installed `yt-dlp` version also works through the backend bridge. DRM-protected streams (Widevine, PlayReady, FairPlay, `SAMPLE-AES`) are detected and rejected.

---

## Architecture

```text
Input (URL, Multi-Link Batch, Share Target, or Dropped File)
   │
   ├── Local File ────────────────────────► Browser Engine (no server traffic)
   │                                         • Web Audio API → WAV
   │                                         • Pure JS       → VTT ↔ SRT
   │                                         • FFmpeg WASM   → MP4/MKV/WebM/MP3/M4A/OPUS/FLAC/GIF
   │
   ├── Direct / HLS (.m3u8) / DASH (.mpd)
   │   (CORS allowed) ────────────────────► Browser Engine (1 hop, no server traffic)
   │                                         • Parallel chunks + Range Pause/Resume
   │                                         • WebCrypto AES-128 decrypt + Live recorder
   │                                         • Client-side DASH V+A muxing & clip trim
   │                                         • File System Access API → OPFS → Blob
   │
   └── Platform / CORS-blocked URL ───────► Optional Express Backend (server.js)
                                             1. /api/info    → Metadata, formats, subtitles (10m cache)
                                             2. /api/resolve → Direct CDN redirect (when safe)
                                             3. /api/stream  → yt-dlp [| ffmpeg] → HTTP response pipe
                                             4. /api/subs    → Single subtitle track (.vtt/.srt)
                                             5. /api/download + /api/progress + /api/serve (legacy SSE + optional S3)
```

Routing mode is selectable in **Settings**: **Auto (Recommended)**, **Device Only (No Server)**, or **Server First**.

---

## Quick Start

### 1. Run Locally (Frontend + Backend)
**Prerequisites:** Node.js `>= 22.0.0`, Python 3 (for `yt-dlp`). FFmpeg is optional locally (`ffmpeg-static` is included as a fallback; system `ffmpeg` is preferred when present).

```bash
git clone https://github.com/Unknown-2829/omniscient-downloader.git
cd omniscient-downloader

npm install
cp .env.example .env

npm run dev
```

Open `http://localhost:3000`.

### 2. Run with Docker Compose (includes Cloudflare WARP)

```bash
cp .env.example .env
docker compose up --build
```

The container (`node:24-slim`) bundles `python3`, system `ffmpeg` (stripping duplicate `ffmpeg-static`), and `cloudflare-warp` (`socks5h://127.0.0.1:4001`), with `NET_ADMIN` + `/dev/net/tun` and a `512m` memory limit configured in [`docker-compose.yml`](docker-compose.yml).

### 3. Static Frontend Only
`public/` has no build step. Serve it with any static web host (or connect a separately hosted backend by pasting its URL into **Settings → Server URL**):

- **Cloudflare Pages** — build command empty, output directory `public` ([`public/_headers`](public/_headers) sets `COOP`/`COEP`)
- **Vercel** — configured automatically via [`vercel.json`](vercel.json)
- **Render (Docker backend)** — deploy via [`render.yaml`](render.yaml) (`healthCheckPath: /api/health`)

---

## API Reference

| Endpoint | Method | Key Parameters | Behavior |
| :--- | :---: | :--- | :--- |
| `/api/health` | `GET` | — | Returns `{ status, version, ytdlp, ffmpeg, warpProxy, cloudStorage, features, uptime }` |
| `/api/info` | `GET` | `url` | Returns normalized title, thumbnail, uploader, duration, `isLive`, video `formats`, `audioFormats`, and `subtitles` |
| `/api/playlist` | `GET` | `url` | Expands up to 50 playlist entries via `--flat-playlist` |
| `/api/resolve` | `GET` | `url`, `format`, `quality`, `formatId` | Returns `{ mode: "redirect", url, filename, ext }` when a non-IP-locked direct file URL is available, otherwise `{ mode: "stream" }` |
| `/api/stream` | `GET` | `url`, `format`, `quality`, `formatId`, `audioBitrate`, `start`, `end`, `title`, `artist` | Pipes `yt-dlp` (and `ffmpeg` for `mp4`/`webm`/audio transcoding + metadata tags) directly to the response with `X-Omniscient-Mode: live-tunnel` |
| `/api/subs` | `GET` | `url`, `lang`, `ext` (`vtt`\|`srt`) | Downloads one subtitle track via an ephemeral temp dir; returns HTTP `429` if upstream rate-limits |
| `/api/progress` | `GET` | `id` | Legacy SSE progress stream for `/api/download` |
| `/api/download` | `GET` | `url`, `jobId`, `format` (`mp4`\|`mp3`), `quality` | Legacy background download job (uses local `downloads/` or S3 if configured; capped at `MAX_CONCURRENT_LEGACY_JOBS`) |
| `/api/cancel` | `POST` | `jobId` | Cancels an active legacy download job |
| `/api/serve` | `GET` | `tempId`, `filename` | Serves and cleans up a completed legacy job file |

---

## Environment Variables

Copy [`.env.example`](.env.example) to `.env` and adjust as needed.

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | Server listen port |
| `NODE_ENV` | `development` | Set to `production` in Docker/deployment |
| `ALLOWED_ORIGINS` | *(empty = allow all)* | Comma-separated frontend origins allowed by CORS |
| `ENABLE_WARP` | `true` | Start `warp-svc` SOCKS5 proxy inside Docker |
| `WARP_HOST` / `WARP_PORT` | `127.0.0.1` / `4001` | WARP SOCKS5 host and port (`socks5h://` remote DNS) |
| `WARP_LICENSE_KEY` | — | Optional WARP+ license key |
| `PROXY_URL` / `PROXY_LIST` | — | Single proxy URL or comma-separated list (picked randomly per request; overrides WARP) |
| `COOKIES_FILE` | — | Path to a Netscape-format `cookies.txt` file |
| `COOKIES_BASE64` | — | Base64-encoded `cookies.txt` decoded at Docker boot to `/tmp/yt-cookies.txt` (`0600`) |
| `SKIP_YTDLP_UPDATE` | `false` (`true` in Docker) | Skip background `yt-dlp --update-to nightly` inside `server.js` |
| `SKIP_BOOT_YTDLP_UPDATE` | `false` | Skip `yt-dlp` update in `start.sh` |
| `YTDLP_PLAYER_CLIENT` | *(auto)* | Optional YouTube `extractor-args` `player_client` override |
| `YTDLP_REMOTE_COMPONENTS` | — | Optional `yt-dlp --remote-components` value |
| `YTDLP_USER_AGENT` | — | Optional custom `user-agent` header for `yt-dlp` |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | `900000` / `180` | Rate limit window and max requests on `/api/*` |
| `DOWNLOAD_LIMIT_WINDOW_MS` / `DOWNLOAD_LIMIT_MAX` | `3600000` / `30` | Rate limit window and max requests on `/api/stream`, `/api/subs`, `/api/download` |
| `MAX_CONCURRENT_LEGACY_JOBS` | `4` | Max concurrent legacy `/api/download` processes |
| `ALLOW_INSECURE_TLS` | `false` | Set to `true` to pass `--no-check-certificates` to `yt-dlp` (not recommended) |
| `LOG_MAX_BYTES` | `5242880` | Max `logs/app.log` size before rotating to `logs/app.log.1` |
| `SYNC_LOGS_TO_CLOUD` | `false` | Opt-in S3 upload for `logs/app.log` every 30 minutes |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET_NAME` | — | Optional S3/R2/B2/MinIO config for legacy `/api/download` & log sync |
| `S3_REGION`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | `us-east-1` / — / — | Optional S3 endpoint settings |
| `DELETE_FROM_CLOUD_AFTER_DOWNLOAD` | `true` | Delete S3 object after `/api/serve` completes |

---

## Self-Hosted FFmpeg WASM

To keep the repository and static deployments small, FFmpeg WASM (`0.13.0`, ~31 MB) is loaded lazily only when a format conversion or DASH mux needs it:

1. Checks `/vendor/ffmpeg/ffmpeg-core.js` on the same origin first.
2. Checks any custom base URL configured in **Settings → Custom Converter URL**.
3. Prompts the user for consent before loading from `cdn.jsdelivr.net` (cached by the browser afterward).

Note that Cloudflare Pages enforces a 25 MB per-file limit, so host self-hosted WASM files on object storage (e.g. R2) if you want zero CDN fallback.

---

## Known Limitations

- **CORS restrictions in browser-only mode** — Direct downloads, HLS, and DASH streams only run client-side when the remote host sends CORS headers; otherwise a backend bridge is required.
- **DRM content** — Encrypted streams using Widevine, PlayReady, FairPlay, or `SAMPLE-AES` are not supported.
- **In-memory WASM fallback limit** — When `WORKERFS` mounting is unavailable (or for Blob inputs), files larger than `550 MB` are rejected to avoid exhausting browser RAM.
- **Cross-origin isolation required for multi-threading** — `@ffmpeg/core-mt` activates only when `COOP: same-origin` and `COEP: credentialless` headers are served; otherwise single-threaded `@ffmpeg/core` is used.
- **Disk picker availability** — Direct folder save (`showSaveFilePicker`) is only supported on Chromium-based browsers (Chrome/Edge); other browsers use OPFS or Blob download.
- **Backend operational notes**:
  - `ALLOWED_ORIGINS` allows all origins when left unset.
  - `logger.js` strips URL query strings and credentials before writing to `logs/app.log` (rotates at `LOG_MAX_BYTES`, default 5 MB). Cloud log sync is disabled unless `SYNC_LOGS_TO_CLOUD=true`.
  - Pre-flight SSRF checks block literal private/reserved IPv4, IPv6, IPv4-mapped IPv6 (`::ffff:*`), embedded credentials, and hostnames resolving to private IPs; upstream HTTP redirects followed internally by `yt-dlp` are not re-validated.
  - `/api/stream` produces fragmented MP4 (`frag_keyframe+empty_moov+default_base_moof`) for diskless live piping; remux in **Convert → Fast Mode** if an older player requires standard `+faststart` seeking.
  - Inside managed PaaS containers without `NET_ADMIN` / `/dev/net/tun`, `cloudflare-warp` may fail to connect; `start.sh` detects this via `cdn-cgi/trace` and falls back to direct egress or `PROXY_URL`.

---

## Project Structure

```text
├── .github/
│   ├── ISSUE_TEMPLATE/         # Bug report & feature request forms
│   ├── PULL_REQUEST_TEMPLATE.md
│   └── workflows/ci.yml        # Node 24 CI: syntax, SW/HTML checks, unit tests, audit
├── public/                     # Zero-build static frontend & PWA
│   ├── index.html              # 4-tab UI (Download, Convert, Live, Queue) & modals
│   ├── manifest.json           # PWA manifest + Web Share Target
│   ├── sw.js                   # App-shell offline Service Worker
│   ├── _headers                # COOP/COEP headers for static hosts
│   ├── styles/main.css         # Responsive dark glassmorphism stylesheet
│   └── js/
│       ├── app.js              # Main UI controller & workflow wiring
│       ├── icons.js            # Inline SVG icon library
│       ├── engine/
│       │   ├── classifier.js   # URL, platform, playlist & local file classifier
│       │   ├── smart-router.js # Auto routing between browser engine & backend
│       │   ├── downloader.js   # Concurrent fetch, retries, Range pause/resume
│       │   ├── hls-engine.js   # HLS parser, AES-128 WebCrypto, live recorder
│       │   ├── dash-engine.js  # DASH MPD parser & track downloader
│       │   ├── ffmpeg-engine.js# Lazy FFmpeg WASM 0.13.0 wrapper & WORKERFS
│       │   ├── media-utils.js  # WAV encoder, VTT↔SRT, time/size helpers
│       │   ├── queue-manager.js# Job queue with pause/resume/retry & snapshots
│       │   ├── storage.js      # File System Access API / OPFS / Blob writer
│       │   └── history.js      # localStorage history manager
│       └── ui/                 # ambient.js, modal.js, sparkline.js, toast.js
├── server.js                   # Optional Express 5 + yt-dlp + FFmpeg backend
├── storage.js                  # Optional S3-compatible object storage helper
├── logger.js                   # Console + logs/app.log writer (+ optional S3 sync)
├── Dockerfile                  # node:24-slim + Python 3 + FFmpeg + WARP
├── start.sh                    # COOKIES_BASE64, verified WARP boot, yt-dlp update
├── docker-compose.yml          # Local Docker setup with TUN & WARP state volume
├── render.yaml                 # Render Docker Blueprint
├── vercel.json                 # Vercel static config
└── .env.example                # Environment variable reference
```

---

## Contributing & Security

- Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before opening a PR.
- Run `npm run check` and see [`.github/workflows/ci.yml`](.github/workflows/ci.yml) for the automated test suite.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Only download media you own or have permission to save, and respect copyright laws and platform terms of service.

See [CHANGELOG.md](CHANGELOG.md) for release history.

## License

[MIT License](LICENSE) © 2027 [Unknown-2829](https://github.com/Unknown-2829).