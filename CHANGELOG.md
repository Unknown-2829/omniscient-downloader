# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [2.0.0] - 2027-01-01

### Added
- **Offline-First Client Engine** (`public/js/engine/`):
  - Smart URL & local file classifier (Direct, HLS `.m3u8`, DASH `.mpd`, 18+ platforms, multi-link batch detection)
  - Adaptive zero-RAM writer (`File System Access API` → `OPFS` → `Blob` fallback)
  - Concurrent chunked downloader with retry/backoff, `Range` pause/resume, speed & ETA tracking
  - Pure-JS HLS (`.m3u8`) engine with master/media playlists, byte-range, fMP4 `#EXT-X-MAP`, native `WebCrypto` AES-128 decryption, segment-level trim, and Live Stream Recorder
  - Pure-JS DASH (`.mpd`) engine (`SegmentTemplate`, `SegmentTimeline`, `SegmentList`, `SegmentBase`) with lossless video+audio muxing
  - Pure-JS instant offline WAV audio extractor & `VTT ↔ SRT` subtitle converter
  - Lazy-loaded **FFmpeg WASM `0.13.0`** (`@ffmpeg/core-mt` multi-threaded + recursive ESM Blob bundler + `WORKERFS` mount) with explicit user consent before any CDN fallback
  - Queue manager with pause/resume/cancel/retry and live canvas speed sparkline
  - Local `localStorage` history (search, JSON export, clear)
- **Upgraded Dark Glassmorphism UI & PWA**:
  - Integrated **Download**, **Convert**, **Live**, and **Queue** tabs with cross-tab Activity Bar & inline download progress
  - One-click **Convert / Trim** handoff from completed downloads
  - Smart collapsible **More options** panel (Trim + prioritized readable subtitle names)
  - Self-contained SVG icon set (zero external FontAwesome/Google Fonts CDN calls)
  - PWA `manifest.json` (Web Share Target) + offline shell Service Worker (`sw.js`)
  - Responsive mobile layout (`390px+`)
- **Zero-Disk Smart Hybrid Bridge (`server.js` v2)**:
  - `/api/resolve` (1-hop direct CDN redirect when safe)
  - `/api/stream` (zero-disk live RAM pipe with immediate child cleanup on abort & transient `403` retry)
  - `/api/subs` (subtitle track downloader with proper `429` handling)
  - 5-minute `/api/info` cache, `express-rate-limit`, SSRF guards, RFC 5987 safe filenames, `ALLOWED_ORIGINS` CORS, `COOP`/`COEP` headers
  - Graceful `SIGTERM`/`SIGINT` shutdown & non-blocking background `yt-dlp` update
- **Deployment & Linux/Docker Optimizations**:
  - `node:24-slim` LTS Dockerfile (duplicate `ffmpeg-static` binary stripped, 512 MB RAM tuning, `HEALTHCHECK`)
  - Hardened `start.sh` with verified `warp=on|plus` check, `socks5h://` DNS proxying, `COOKIES_BASE64`, `WARP_LICENSE_KEY`, `ENABLE_WARP`
  - Ready-to-use `render.yaml`, `docker-compose.yml`, `vercel.json`, `public/_headers`, `.gitattributes`
- **Open-Source Standards**:
  - `LICENSE` (MIT), `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `CHANGELOG.md`, GitHub issue/PR templates, and GitHub Actions CI

### Changed
- Upgraded backend dependencies: `express@5.3.0`, `express-rate-limit@8.7.6`, `dotenv@18.0.10`, `cors@2.8.6`, `@aws-sdk/client-s3@3.1200.0`, `ffmpeg-static@5.3.0`, `youtube-dl-exec@3.1.20` (`0` npm audit vulnerabilities).
- Prefer direct `https` formats over untested `m3u8` formats for reliable YouTube/Instagram streaming.
- Replaced technical UI jargon with clean, user-friendly labels and non-blocking toasts.

### Removed
- Third-party downloader API integrations (Cobalt, VKR) and legacy blocking `alert()` dialogs.
- Obsolete single-file `public/script.js` and `public/style.css`.

## [1.0.0] - 2026-08-23
- Initial clean Node.js architecture with Express backend, `yt-dlp` engine, S3/R2 helper, and glassmorphism web UI.
