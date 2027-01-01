# ⚡ Omniscient Downloader v2

> **Offline + Online + Smart** media engine — keeps the signature Omniscient dark glassmorphism UI while moving HLS/DASH/Live/Direct downloads, conversion, and audio extraction directly into the user's browser. **Zero third-party downloader APIs.**

---

## 🧠 How Smart Routing Works

```text
User Input (URL or Dropped File)
   │
   ├── Local File dropped? ───────────────► OFFLINE Browser Engine (0 server load)
   │                                         • Instant WAV audio extract (0 KB engine)
   │                                         • Instant VTT ↔ SRT subtitle conversion
   │                                         • FFmpeg WASM: MP4, MKV, WebM, MP3, M4A, OPUS, FLAC, GIF, Trim
   │
   ├── Direct / HLS (.m3u8) / DASH (.mpd)
   │   with CORS open? ───────────────────► OFFLINE Browser Engine (0 server load, 1 download)
   │                                         • Concurrent chunked fetch + retry/backoff + pause/resume
   │                                         • Native WebCrypto AES-128 HLS decryption
   │                                         • Live HLS recorder (OPFS disk streaming — no RAM crash)
   │                                         • Segment-level clip/trim downloads
   │
   └── YouTube / IG / TikTok / X / Reddit
       or CORS-blocked URL? ──────────────► OPTIONAL Online Smart Bridge (Render Docker + WARP)
                                             1. Tries 1-hop Direct Redirect first (0 proxy bandwidth)
                                             2. Falls back to Zero-Disk Live RAM Tunnel (/api/stream)
                                             3. Legacy SSE job fallback (/api/download)
```

---

## ✨ Key Features

- **Zero Third-Party Downloader APIs** — Cobalt / VKR completely removed.
- **Zero External CDN Icons/Fonts** — crisp inline SVG icons + native font stack + PWA shell (`manifest.json` + `sw.js` with Web Share Target).
- **Large File Safe** — adaptive streaming writer: `File System Access API` → `OPFS` → `Blob` fallback.
- **Upgraded Dark Glass UI** — same `#0a0a0f` obsidian canvas, blurred gradient orbs (with dynamic thumbnail tinting!), `#ff2a5f → #8a2be2` gradient, plus:
  - Smart **Fetch**, **Convert**, **Live**, and **Queue** tabs
  - Live URL auto-detect chip, clipboard Paste, global Drag & Drop
  - Format chips with real resolutions, FPS, codec & estimated size
  - Trim / Clip range, subtitle downloader, batch URL queue with **live speed sparkline**, pause/resume/retry
  - Local `localStorage` History (search, export JSON, clear)
  - Non-blocking Toast notifications (zero `alert()` popups)
- **Hardened Smart Bridge (`server.js` v2)**:
  - Non-blocking async `yt-dlp` nightly auto-update
  - `express-rate-limit` wired up + SSRF private-IP guard + RFC 5987 safe filenames
  - 5-minute `/api/info` cache (fast & gentle on Render Free 512 MB)
  - `/api/resolve` (1-hop redirect), `/api/stream` (zero-disk live RAM pipe with immediate child cleanup on abort), `/api/subs`

---

## 📁 Project Structure

```text
├── public/                     # Static App (Cloudflare Pages / Vercel / Render Static)
│   ├── index.html              # Upgraded semantic UI + modals
│   ├── manifest.json           # PWA manifest + Web Share Target
│   ├── sw.js                   # Offline app-shell Service Worker
│   ├── _headers                # Cloudflare Pages COOP/COEP + cache headers
│   ├── styles/main.css         # Signature dark glassmorphism design system
│   └── js/
│       ├── app.js              # Main controller & smart wiring
│       ├── icons.js            # Self-contained SVG icon set
│       ├── engine/             # classifier, smart-router, storage, downloader,
│       │                       # hls-engine, dash-engine, ffmpeg-engine, media-utils,
│       │                       # queue-manager, history
│       └── ui/                 # toast, modal, sparkline, ambient
├── server.js                   # Optional Smart Bridge (yt-dlp + FFmpeg + WARP)
├── logger.js                   # Runtime file/console logger
├── storage.js                  # Optional S3 / Cloudflare R2 helper (legacy job fallback)
├── Dockerfile                  # Render Docker image (Node 24 LTS + Python 3 + FFmpeg + WARP)
├── start.sh                    # Container startup script
├── docker-compose.yml          # Local container setup
├── render.yaml                 # Render Blueprint (healthCheckPath: /api/health)
├── vercel.json                 # Vercel static deployment config
├── .env.example                # Environment variable template
└── package.json                # Dependencies & scripts
```

---

## 🚀 Deployment Options

### Option 1 — Cloudflare Pages (Free, Static, Zero Server Load)
1. Connect this repo in Cloudflare Pages.
2. Build command: *(leave empty)*
3. Output directory: `public`
4. `public/_headers` automatically applies `COOP` / `COEP` headers.
5. *(Optional)* In the app's **Settings → Online Smart Bridge URL**, paste your Render Docker URL to enable YouTube/IG/TikTok/X!

### Option 2 — Vercel (Free, Static)
1. Import this repo in Vercel.
2. `vercel.json` automatically configures `outputDirectory: "public"` and `COOP` / `COEP` headers.

### Option 3 — Render Docker (Full Hybrid: Web UI + Smart Bridge + WARP)
1. Create a **Blueprint** or **Docker Web Service** on Render using `render.yaml` / `Dockerfile`.
2. Health check: `/api/health`.
3. Optionally set `ALLOWED_ORIGINS` if pairing with a separate Cloudflare/Vercel frontend (leave blank to allow any origin).

### Local Development
```bash
npm install
cp .env.example .env
npm run dev
```
Open `http://localhost:3000`.

### Optional Self-Hosted FFmpeg WASM
In-browser conversion (`MP4`, `MKV`, `WebM`, `MP3`, `M4A`, `OPUS`, `FLAC`, `GIF`) lazy-loads FFmpeg WASM on demand:
- First checks `/vendor/ffmpeg/` (`ffmpeg.js`, `ffmpeg-core.js`, `ffmpeg-core.wasm`)
- Then checks your custom URL (e.g. Cloudflare R2) set in **Settings**
- Only fetches from jsDelivr CDN (~31 MB, cached once by browser) if you **explicitly allow it** in Settings or the consent dialog.
- Instant **WAV audio extraction** and **VTT ↔ SRT conversion** work offline with **0 KB** extra download!

---

## 📄 License
MIT License
