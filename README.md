<div align="center">

# ⚡ Omniscient Downloader

**Privacy-first, offline-first media downloader & converter — HLS, DASH, Live Streams, Direct URLs, in-browser FFmpeg WASM, and an optional zero-disk `yt-dlp` + Cloudflare WARP bridge.**

[![CI](https://github.com/Unknown-2829/omniscient-downloader/actions/workflows/ci.yml/badge.svg)](https://github.com/Unknown-2829/omniscient-downloader/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-a855f7.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522%20%7C%20Docker%2024%20LTS-10b981.svg)](Dockerfile)
[![FFmpeg WASM](https://img.shields.io/badge/FFmpeg_WASM-0.13.0-ff2a5f.svg)](public/js/engine/ffmpeg-engine.js)
[![Zero 3rd-Party APIs](https://img.shields.io/badge/3rd--Party_APIs-None-38bdf8.svg)](#architecture--smart-routing)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-10b981.svg)](CONTRIBUTING.md)

[Features](#features) • [Architecture](#architecture--smart-routing) • [Quick Start](#quick-start) • [Deploy](#deployment) • [Configuration](#environment-variables) • [API](#api-reference) • [Security](#security--privacy) • [Contributing](#contributing)

</div>

---

## Why Omniscient?

Most web downloaders depend on fragile third-party scraping APIs, save duplicate copies to server disk, track users, or bury simple tasks behind popups. **Omniscient Downloader** takes a clean **Offline + Online + Smart** approach:

- **Zero third-party downloader APIs** (no Cobalt, VKR, or RapidAPI dependencies)
- **Zero trackers, cookies, analytics, or user database** (history stays in your browser's `localStorage`)
- **Offline-first browser engine** handles direct files, HLS (`.m3u8`), DASH (`.mpd`), AES-128 decryption, live recording, and local conversion with **zero server load**
- **Optional zero-disk smart bridge** (`server.js` + `yt-dlp` + `ffmpeg` + Cloudflare WARP) streams YouTube, Instagram, TikTok, X, Reddit, and other platforms directly through RAM without saving to disk
- **Deploy anywhere**: Cloudflare Pages, Vercel, Render (Static or Docker), Railway, Fly.io, or your own VPS

---

## Features

| Tab | What It Does |
| :--- | :--- |
| **Download** | Paste any video, reel, audio, `.m3u8`, or `.mpd` link. Shows real resolutions, file sizes, codecs, inline progress, smart collapsible **More options** (Trim clip + readable prioritized subtitles), and 1-click **Convert / Trim** handoff. |
| **Convert** | Drop any local video, audio, or subtitle file — nothing is uploaded. Instant offline **WAV extraction** and **VTT ↔ SRT** conversion need zero extra download. Convert/remux to **MP4, MKV, WebM, MP3, M4A, OPUS, FLAC, WAV, or GIF** via multi-threaded **FFmpeg WASM 0.13.0**. |
| **Live** | Record live `.m3u8` streams straight to your device (supports rotating `#EXT-X-MAP` init segments & AES-128). Switch tabs anytime — a compact Activity Bar shows live elapsed time & size with quick **Stop**. |
| **Queue** | Paste multiple links at once (or paste a list straight into Download) to batch-download with parallel connections, **Pause / Resume / Cancel / Retry**, live canvas speed sparkline, and 1-click **Convert / Trim** on completed files. |

### Highlights
- **Large File Safe**: Adaptive streaming writer (`File System Access API` → `OPFS` → `Blob` fallback) avoids blowing up tab RAM.
- **PWA Ready**: Installable app shell (`manifest.json` + `sw.js` + Web Share Target) with zero external icon or font CDNs.
- **Clean Responsive UI**: Signature obsidian dark glassmorphism design that works cleanly from `360px` mobile screens to desktop.
- **Smart Auto-Routing**: Auto-detects whether a backend bridge is connected (`/api/health`), switching smoothly between **Ready** (full hybrid) and **Local Mode** (pure browser engine).

---

## Architecture & Smart Routing

```text
User Input (URL or Dropped File)
   │
   ├── Local File dropped? ───────────────► OFFLINE Browser Engine (0 server load)
   │                                         • Instant WAV audio & VTT ↔ SRT
   │                                         • FFmpeg WASM 0.13.0 (multi-threaded)
   │
   ├── Direct / HLS (.m3u8) / DASH (.mpd)
   │   with CORS open? ───────────────────► OFFLINE Browser Engine (0 server load, 1 hop)
   │                                         • Parallel chunks + Range Pause/Resume
   │                                         • WebCrypto AES-128 decrypt + Live recorder
   │                                         • Segment-level clip trimming
   │
   └── Social / CORS-blocked URL? ────────► OPTIONAL Smart Bridge (Render Docker + WARP)
                                             1. /api/resolve → 1-hop CDN redirect (when safe)
                                             2. /api/stream  → Zero-disk live RAM pipe
                                             3. /api/download → Legacy SSE fallback
```

---

## Quick Start

### Local Development (Node.js)
**Prerequisites:** Node.js `>= 22.0.0`, Python 3 (for `yt-dlp`), FFmpeg (optional — bundled via `ffmpeg-static`).

```bash
git clone https://github.com/Unknown-2829/omniscient-downloader.git
cd omniscient-downloader

npm install
cp .env.example .env

npm run dev
```

Open **`http://localhost:3000`**.

### Local Docker Compose (with Cloudflare WARP)

```bash
cp .env.example .env
docker compose up --build
```

### Static-Only Preview
Because `public/` uses pure native ES modules with **zero build step**, you can host `public/` directly on any static host (Cloudflare Pages, Vercel, Netlify, GitHub Pages, or Render Static Site).

---

## Deployment

### Recommended Free Combo
Host the static frontend (`public/`) on **Cloudflare Pages** (instant global CDN, zero cold starts) and pair it with the optional Docker bridge on **Render** by pasting your Render URL into **Settings → Server URL**.

### Option 1 — Render (Full Hybrid Docker, 1-Click Blueprint)
1. Click **New +** → **Blueprint** on [Render](https://render.com) and select this repository (`main` branch).
2. Render automatically reads [`render.yaml`](render.yaml) and [`Dockerfile`](Dockerfile) (`node:24-slim`, system `ffmpeg`, `python3`, `cloudflare-warp`, `healthCheckPath: /api/health`).
3. Leave optional env vars blank unless needed (see [Environment Variables](#environment-variables)).
4. Deploy and check `https://<your-app>.onrender.com/api/health`.

### Option 2 — Cloudflare Pages (Static Frontend)
- **Build command:** *(empty)*
- **Output directory:** `public`
- [`public/_headers`](public/_headers) automatically sets `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` for multi-threaded FFmpeg WASM.

### Option 3 — Vercel (Static Frontend)
- Import this repo directly — [`vercel.json`](vercel.json) automatically sets `outputDirectory: "public"` and `COOP`/`COEP` headers.

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | Server listen port |
| `NODE_ENV` | `development` | Set to `production` in Docker/Render |
| `ALLOWED_ORIGINS` | *(blank = all)* | Comma-separated allowed frontend origins for CORS (recommended in production) |
| `ENABLE_WARP` | `true` | Enable Cloudflare WARP SOCKS5 (`socks5h://`) proxy in Docker |
| `WARP_HOST` / `WARP_PORT` | `127.0.0.1` / `4001` | Local WARP SOCKS5 proxy address |
| `WARP_LICENSE_KEY` | *(optional)* | Optional WARP+ license key |
| `PROXY_URL` / `PROXY_LIST` | *(optional)* | Single rotating proxy or comma-separated proxy list |
| `COOKIES_FILE` | *(optional)* | Path to Netscape `cookies.txt` file |
| `COOKIES_BASE64` | *(optional)* | Base64-encoded `cookies.txt` decoded at Docker boot into `/tmp` (`0600`, never logged) |
| `SKIP_YTDLP_UPDATE` | `false` (`true` in Docker) | Skip `server.js` background `yt-dlp` update (Docker `start.sh` updates on boot) |
| `YTDLP_PLAYER_CLIENT` | *(auto)* | Optional YouTube `player_client` override |
| `YTDLP_REMOTE_COMPONENTS` | *(optional)* | Optional `yt-dlp` `--remote-components` flag |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | `900000` / `180` | General API rate limit per window |
| `DOWNLOAD_LIMIT_WINDOW_MS` / `DOWNLOAD_LIMIT_MAX` | `3600000` / `30` | Stream/subtitle download rate limit per window |
| `S3_*` / `DELETE_FROM_CLOUD_AFTER_DOWNLOAD` | *(optional)* | Optional S3/Cloudflare R2 storage (used only by legacy `/api/download` fallback) |

---

## API Reference

| Endpoint | Method | Description |
| :--- | :---: | :--- |
| `/api/health` | `GET` | Server health, capabilities (`ytdlp`, `ffmpeg`, `warpProxy`, `features`), and version |
| `/api/info?url=...` | `GET` | Extracts title, thumbnail, duration, direct HTTPS video formats, audio tracks, and prioritized subtitles (5-min RAM cache) |
| `/api/resolve?url=...&format=...&quality=...` | `GET` | Returns `{ mode: "redirect", url }` for safe 1-hop direct downloads, or `{ mode: "stream" }` |
| `/api/stream?url=...&format=...&quality=...` | `GET` | Zero-disk live RAM pipe (`yt-dlp` → `ffmpeg` → client) supporting `mp4`, `mkv`, `webm`, `mp3`, `m4a`, `wav`, `opus`, `flac`, `aac`, and `start`/`end` trim |
| `/api/subs?url=...&lang=...&ext=vtt\|srt` | `GET` | Fetches a single subtitle track via temporary OS dir (returns clean `429` when upstream rate-limits) |
| `/api/progress`, `/api/download`, `/api/serve` | `GET` | Legacy SSE fallback download pipeline |

---

## Optional Self-Hosted FFmpeg WASM

In-browser format conversion lazy-loads FFmpeg WASM (`0.13.0`) only when needed:
1. Checks `/vendor/ffmpeg/` on your own host first
2. Then checks any custom URL (e.g. Cloudflare R2) configured in **Settings**
3. Only loads from jsDelivr CDN after explicit user opt-in via the consent modal (cached locally by the browser afterward)

> **Note:** Cloudflare Pages enforces a 25 MB per-file limit, so keeping FFmpeg WASM lazy-loaded or hosted on R2 keeps static deployments fast and compliant.

---

## Project Structure

```text
├── .github/
│   ├── ISSUE_TEMPLATE/     # Bug report & feature request forms
│   ├── PULL_REQUEST_TEMPLATE.md
│   └── workflows/ci.yml    # GitHub Actions syntax, unit, asset & audit CI
├── public/                 # Zero-build static frontend (CF Pages / Vercel / Render)
│   ├── index.html          # Semantic UI & modals
│   ├── manifest.json       # PWA manifest + Web Share Target
│   ├── sw.js               # Offline app-shell Service Worker
│   ├── _headers            # Cloudflare Pages COOP/COEP headers
│   ├── styles/main.css     # Dark glassmorphism design system
│   └── js/
│       ├── app.js          # App controller & cross-tab integration
│       ├── icons.js        # Self-contained SVG icons
│       ├── engine/         # classifier, smart-router, storage, downloader,
│       │                   # hls-engine, dash-engine, ffmpeg-engine, media-utils,
│       │                   # queue-manager, history
│       └── ui/             # toast, modal, sparkline, ambient
├── server.js               # Optional Express 5 zero-disk smart bridge
├── storage.js              # Optional S3 / R2 helper
├── logger.js               # Console & runtime file logger
├── Dockerfile              # Node 24 LTS slim + FFmpeg + Python 3 + WARP
├── start.sh                # Verified WARP boot + yt-dlp update + COOKIES_BASE64
├── docker-compose.yml      # Local container setup
├── render.yaml             # Render Blueprint
├── vercel.json             # Vercel static config
├── .gitattributes          # Enforces LF line endings
└── .env.example            # Environment variable reference
```

---

## Security & Privacy

See [SECURITY.md](SECURITY.md) for the full threat model and vulnerability reporting instructions.

- **No trackers, analytics, cookies, or user accounts.**
- History and settings stay strictly in your browser's `localStorage`.
- `npm audit --omit=dev` passes with **0 vulnerabilities**.
- Only download content you own or have permission to save. Respect copyright laws and each platform's terms of service.

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md) before opening an issue or pull request.

See [CHANGELOG.md](CHANGELOG.md) for release history.

## License

Licensed under the [MIT License](LICENSE) © 2027 [Unknown-2829](https://github.com/Unknown-2829).
