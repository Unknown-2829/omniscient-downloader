try {
    require('dotenv').config({ quiet: true });
} catch (e) {}

const express = require('express');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');
const { spawn, execSync, execFile } = require('child_process');
const logger = require('./logger');
const storage = require('./storage');

// Resolve yt-dlp binary (from youtube-dl-exec or system PATH)
let youtubedl = null;
let ytdlpPath = null;
try {
    youtubedl = require('youtube-dl-exec');
    ytdlpPath = youtubedl.constants ? youtubedl.constants.YOUTUBE_DL_PATH : null;
} catch (e) {
    logger.warn(`youtube-dl-exec not available: ${e.message}`);
}
if (!ytdlpPath || !fs.existsSync(ytdlpPath)) {
    try {
        execSync('yt-dlp --version', { stdio: 'ignore' });
        ytdlpPath = 'yt-dlp';
        logger.info('Using system yt-dlp binary');
    } catch {
        ytdlpPath = null;
    }
}

// Resolve ffmpeg binary (prefer system ffmpeg, fallback to ffmpeg-static)
let ffmpegPath = null;
try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    ffmpegPath = 'ffmpeg';
    logger.info('Using system ffmpeg');
} catch {
    try {
        const ffmpegStatic = require('ffmpeg-static');
        if (ffmpegStatic && fs.existsSync(ffmpegStatic)) {
            ffmpegPath = ffmpegStatic;
            logger.info(`Using ffmpeg-static: ${ffmpegPath}`);
        }
    } catch {
        logger.warn('No ffmpeg binary found — stream merging may be unavailable');
    }
}

// Ensure binary execution permissions (Linux/Docker)
try {
    if (ffmpegPath && ffmpegPath !== 'ffmpeg' && fs.existsSync(ffmpegPath)) {
        fs.chmodSync(ffmpegPath, 0o755);
    }
    if (ytdlpPath && ytdlpPath !== 'yt-dlp' && fs.existsSync(ytdlpPath)) {
        fs.chmodSync(ytdlpPath, 0o755);
    }
} catch {}

// Non-blocking background yt-dlp update (never blocks Render health checks!)
function updateYtdlpAsync() {
    if (!ytdlpPath || ytdlpPath === 'yt-dlp') return;
    if (process.env.SKIP_YTDLP_UPDATE === 'true') return;
    logger.info('Checking for yt-dlp nightly updates in background...');
    const child = spawn(ytdlpPath, ['--update-to', 'nightly'], { stdio: 'ignore' });
    const killer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
    }, 45_000);
    child.on('close', (code) => {
        clearTimeout(killer);
        if (code === 0) logger.info('yt-dlp updated in background');
        else logger.warn(`yt-dlp background update exited with code ${code} (continuing with current binary)`);
    });
    child.on('error', () => clearTimeout(killer));
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const WARP_HOST = process.env.WARP_HOST || '127.0.0.1';
const WARP_PORT = Number(process.env.WARP_PORT) || 4001;
const INFO_CACHE_TTL_MS = 10 * 60 * 1000;
const INFO_CACHE_MAX = 200;
const LEGACY_JOB_TTL_MS = 30 * 60 * 1000;
const MAX_CONCURRENT_LEGACY_JOBS = Math.max(1, Number(process.env.MAX_CONCURRENT_LEGACY_JOBS) || 4);
const MAX_PLAYLIST_ITEMS = 50;

app.set('trust proxy', 1);

// Flexible CORS so static frontends (Cloudflare Pages / Vercel) can pair with Render Bridge
const allowedOriginsEnv = (process.env.ALLOWED_ORIGINS || '').trim();
const allowedOrigins = allowedOriginsEnv
    ? allowedOriginsEnv.split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean)
    : null;

app.use(cors({
    origin: (origin, cb) => {
        if (!allowedOrigins || !origin) return cb(null, true);
        if (allowedOrigins.includes(origin)) return cb(null, true);
        return cb(new Error('Origin not allowed by CORS'));
    },
    exposedHeaders: ['Content-Disposition', 'Content-Length', 'X-Omniscient-Mode']
}));

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Cross-origin isolation headers so FFmpeg WASM multi-threading works even on Render directly
app.use((req, res, next) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
});

// Rate limiting (wired from .env.example config)
const generalLimiter = rateLimit({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
    max: Number(process.env.RATE_LIMIT_MAX) || 180,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down and try again shortly.' }
});

const downloadLimiter = rateLimit({
    windowMs: Number(process.env.DOWNLOAD_LIMIT_WINDOW_MS) || 60 * 60 * 1000,
    max: Number(process.env.DOWNLOAD_LIMIT_MAX) || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Download limit reached for this window. Please try again later.' }
});

app.use('/api', generalLimiter);
app.use(express.static(path.join(__dirname, 'public')));

// Active SSE, child processes & legacy job tracking
const progressClients = new Map();
const activeJobs = new Map();
const activeChildren = new Set();
const infoCache = new Map(); // normalizedUrl -> { ts, data, rawInfo }
const inFlightInfo = new Map(); // normalizedUrl -> Promise<{ data, rawInfo }>
const MAX_INFO_STDOUT_BYTES = 8 * 1024 * 1024; // 8 MB RAM guard for Render Free 512 MB

const ALLOWED_FORMATS = new Set(['mp4', 'mkv', 'webm', 'mp3', 'm4a', 'wav', 'opus', 'flac', 'aac']);
const AUDIO_FORMATS = new Set(['mp3', 'm4a', 'wav', 'opus', 'flac', 'aac']);
const ALLOWED_BITRATES = new Set(['96k', '128k', '192k', '256k', '320k']);
const FORMAT_ID_RE = /^[A-Za-z0-9._+-]{1,40}$/;
const LANG_RE = /^[A-Za-z0-9_-]{1,20}$/;

const IP_LOCKED_HOST_PATTERNS = [
    /\.googlevideo\.com$/i,
    /\.fbcdn\.net$/i,
    /\.cdninstagram\.com$/i
];

function isPrivateIPv4(ip) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark range
    if (a >= 224) return true; // Multicast & reserved
    return false;
}

function extractMappedIPv4(ipv6) {
    const lower = ipv6.toLowerCase();
    // Dotted form: ::ffff:127.0.0.1
    const dotted = lower.match(/^(?:0+:){0,5}ffff:(\d+\.\d+\.\d+\.\d+)$/) || lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return dotted[1];
    // Hex form produced by Node URL parser: ::ffff:7f00:1
    const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
        const hi = parseInt(hex[1], 16);
        const lo = parseInt(hex[2], 16);
        return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
    return null;
}

function isPrivateIP(addr) {
    const host = String(addr || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    if (net.isIPv4(host)) return isPrivateIPv4(host);
    if (net.isIPv6(host)) {
        const clean = host.split('%')[0];
        if (clean === '::' || clean === '::1') return true;
        const mapped = extractMappedIPv4(clean);
        if (mapped) return isPrivateIPv4(mapped);
        if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80') || clean.startsWith('ff')) return true;
        if (clean.startsWith('2001:db8:')) return true;
        return false;
    }
    return false;
}

function isPrivateOrBlockedHost(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
    if (net.isIP(host)) return isPrivateIP(host);
    return false;
}

function validateExternalUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return { ok: false, error: 'URL is required' };
    if (rawUrl.length > 2048) return { ok: false, error: 'URL is too long' };
    let parsed;
    try {
        parsed = new URL(rawUrl.trim());
    } catch {
        return { ok: false, error: 'Invalid URL format' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'Only http:// and https:// URLs are allowed' };
    }
    if (parsed.username || parsed.password) {
        return { ok: false, error: 'Embedded URL credentials are not allowed' };
    }
    if (isPrivateOrBlockedHost(parsed.hostname)) {
        return { ok: false, error: 'Private or local network URLs are blocked' };
    }
    return { ok: true, url: normalizeUrl(parsed.href), parsed };
}

async function validateAndResolveExternalUrl(rawUrl) {
    const sync = validateExternalUrl(rawUrl);
    if (!sync.ok) return sync;
    const host = sync.parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (net.isIP(host)) return sync;
    // Block hostnames that resolve to loopback/private/metadata IPs (guards against DNS rebinding)
    try {
        const records = await dns.promises.lookup(host, { all: true, verbatim: true });
        if (records.some((r) => isPrivateIP(r.address))) {
            return { ok: false, error: 'Private or local network URLs are blocked' };
        }
    } catch {
        // Defer transient DNS resolution errors when an external proxy resolves remotely
    }
    return sync;
}

function normalizeUrl(inputUrl) {
    try {
        const parsed = new URL(inputUrl);
        if (parsed.hostname.includes('youtu.be')) {
            const videoId = parsed.pathname.slice(1).split('/')[0];
            if (videoId) return `https://www.youtube.com/watch?v=${videoId}`;
        }
        if (parsed.hostname.includes('youtube.com')) {
            const m = parsed.pathname.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/);
            if (m) return `https://www.youtube.com/watch?v=${m[1]}`;
            const videoId = parsed.searchParams.get('v');
            if (videoId && !parsed.pathname.includes('/playlist')) {
                return `https://www.youtube.com/watch?v=${videoId}`;
            }
        }
    } catch {}
    return inputUrl;
}

function extractVideoId(url) {
    try {
        const parsed = new URL(url);
        if (parsed.hostname.includes('youtu.be')) return parsed.pathname.slice(1).split('/')[0] || null;
        if (parsed.hostname.includes('youtube.com')) {
            const m = parsed.pathname.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/);
            if (m) return m[1];
            return parsed.searchParams.get('v');
        }
    } catch {}
    return null;
}

function sanitizeFilename(name, fallback = 'omniscient-media') {
    const cleaned = String(name || '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[/\\?%*:|"<>]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 150);
    return cleaned || fallback;
}

function setContentDisposition(res, filename) {
    const safe = sanitizeFilename(filename, 'download.mp4');
    const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
}

function isProxyAlive(host = WARP_HOST, port = WARP_PORT, timeoutMs = 1500) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        const timer = setTimeout(() => {
            socket.destroy();
            resolve(false);
        }, timeoutMs);
        socket.connect(port, host, () => {
            clearTimeout(timer);
            socket.destroy();
            resolve(true);
        });
        socket.on('error', () => {
            clearTimeout(timer);
            resolve(false);
        });
    });
}

const WARP_VERIFY_TTL_MS = 60_000;
const WARP_ROTATE_COOLDOWN_MS = 60_000;
let warpVerifyCache = { ts: 0, verified: false, mode: 'off' };
let lastWarpRotateAt = 0;
let warpRotateInFlight = null;

function hasCustomProxyEnv() {
    return !!((process.env.PROXY_URL && process.env.PROXY_URL.trim()) || (process.env.PROXY_LIST && process.env.PROXY_LIST.trim()));
}

function hasCookiesFile() {
    return !!(process.env.COOKIES_FILE && fs.existsSync(process.env.COOKIES_FILE.trim()));
}

function isYoutubeUrl(url) {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return host === 'youtu.be' || host.endsWith('.youtube.com') || host === 'youtube.com' || host.endsWith('.youtube-nocookie.com');
    } catch {
        return false;
    }
}

function isBotGateError(msg) {
    return /Sign in to confirm|not a bot/i.test(String(msg || ''));
}

function checkWarpVerified(force = false) {
    if (!force && Date.now() - warpVerifyCache.ts < WARP_VERIFY_TTL_MS) {
        return Promise.resolve({ verified: warpVerifyCache.verified, mode: warpVerifyCache.mode });
    }
    return isProxyAlive().then((alive) => {
        if (!alive) {
            warpVerifyCache = { ts: Date.now(), verified: false, mode: 'off' };
            return { verified: false, mode: 'off' };
        }
        return new Promise((resolve) => {
            execFile(
                'curl',
                ['-fsS', '--max-time', '3', '-x', `socks5h://${WARP_HOST}:${WARP_PORT}`, 'https://www.cloudflare.com/cdn-cgi/trace'],
                { timeout: 4500 },
                (err, stdout) => {
                    if (err) {
                        warpVerifyCache = { ts: Date.now(), verified: false, mode: 'off' };
                        return resolve({ verified: false, mode: 'off' });
                    }
                    const match = String(stdout || '').match(/^warp=(on|plus)$/m);
                    const verified = !!match;
                    const mode = match ? match[1] : 'off';
                    warpVerifyCache = { ts: Date.now(), verified, mode };
                    resolve({ verified, mode });
                }
            );
        });
    });
}

function runWarpCli(args, timeoutMs = 6000) {
    return new Promise((resolve) => {
        execFile('warp-cli', ['--accept-tos', ...args], { timeout: timeoutMs }, (err) => {
            resolve(!err);
        });
    });
}

function rotateWarpIp() {
    if (process.env.ENABLE_WARP === 'false' || hasCustomProxyEnv()) return Promise.resolve(false);
    if (warpRotateInFlight) return warpRotateInFlight;
    if (Date.now() - lastWarpRotateAt < WARP_ROTATE_COOLDOWN_MS) return Promise.resolve(false);

    lastWarpRotateAt = Date.now();
    warpRotateInFlight = (async () => {
        try {
            const disconnected = await runWarpCli(['disconnect'], 5000);
            if (!disconnected) {
                logger.warn('[WARP] Rotation skipped (warp-cli unavailable or socket denied).');
                return false;
            }
            await new Promise((r) => setTimeout(r, 1000));
            const connected = await runWarpCli(['connect'], 6000);
            if (!connected) {
                logger.warn('[WARP] Reconnect command failed after rotation attempt.');
                return false;
            }
            for (let i = 0; i < 6; i++) {
                await new Promise((r) => setTimeout(r, 1200));
                const check = await checkWarpVerified(true);
                if (check.verified) {
                    logger.info(`[WARP] Rotated egress IP (warp=${check.mode}).`);
                    return true;
                }
            }
            logger.warn('[WARP] Rotation did not verify active routing yet.');
            return false;
        } catch {
            return false;
        } finally {
            warpRotateInFlight = null;
        }
    })();
    return warpRotateInFlight;
}

function getSelectedProxy(proxyAlive) {
    if (process.env.PROXY_URL && process.env.PROXY_URL.trim()) {
        return process.env.PROXY_URL.trim();
    }
    if (process.env.PROXY_LIST && process.env.PROXY_LIST.trim()) {
        const list = process.env.PROXY_LIST.split(',').map((s) => s.trim()).filter(Boolean);
        if (list.length > 0) return list[Math.floor(Math.random() * list.length)];
    }
    if (proxyAlive) return `socks5h://${WARP_HOST}:${WARP_PORT}`;
    return null;
}

function buildCommonYtdlpArgs(url, proxyUrl, { allowPlaylist = false, playerClientOverride = '' } = {}) {
    const args = [
        '--no-warnings',
        '--geo-bypass',
        '--socket-timeout', '15',
        '--js-runtimes', 'node'
    ];
    if (!allowPlaylist) {
        args.push('--no-playlist');
    }
    if (process.env.ALLOW_INSECURE_TLS === 'true') {
        args.push('--no-check-certificates');
    }
    if (process.env.YTDLP_REMOTE_COMPONENTS) {
        args.push('--remote-components', process.env.YTDLP_REMOTE_COMPONENTS.trim());
    }
    const client = (process.env.YTDLP_PLAYER_CLIENT && process.env.YTDLP_PLAYER_CLIENT.trim()) || playerClientOverride;
    if (client && isYoutubeUrl(url)) {
        args.push('--extractor-args', `youtube:player_client=${client}`);
    }
    if (process.env.YTDLP_USER_AGENT) {
        args.push('--add-header', `user-agent:${process.env.YTDLP_USER_AGENT.trim()}`);
    }
    if (hasCookiesFile()) {
        args.push('--cookies', process.env.COOKIES_FILE.trim());
    }
    if (proxyUrl) {
        args.push('--proxy', proxyUrl);
    }
    if (ffmpegPath && ffmpegPath !== 'ffmpeg') {
        args.push('--ffmpeg-location', ffmpegPath);
    }
    return args;
}

function killChildSafely(child) {
    if (!child || child.killed) return;
    activeChildren.delete(child);
    try { child.kill('SIGTERM'); } catch {}
    const timer = setTimeout(() => {
        try { if (!child.killed) child.kill('SIGKILL'); } catch {}
    }, 2000);
    if (timer.unref) timer.unref();
}

function getCachedInfo(url) {
    const hit = infoCache.get(url);
    if (!hit) return null;
    if (Date.now() - hit.ts > INFO_CACHE_TTL_MS) {
        infoCache.delete(url);
        return null;
    }
    return hit;
}

function setCachedInfo(url, data, rawInfo) {
    if (infoCache.size >= INFO_CACHE_MAX) {
        const oldestKey = infoCache.keys().next().value;
        if (oldestKey) infoCache.delete(oldestKey);
    }
    infoCache.set(url, { ts: Date.now(), data, rawInfo });
}

function fetchJsonWithYtdlp(url, proxyUrl, timeoutMs = 45_000, opts = {}) {
    return new Promise((resolve, reject) => {
        if (!ytdlpPath) return reject(new Error('yt-dlp binary not available'));
        const args = [...buildCommonYtdlpArgs(url, proxyUrl, opts), '--dump-single-json', '--skip-download', url];
        const child = spawn(ytdlpPath, args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
        activeChildren.add(child);
        let stdout = '';
        let stdoutBytes = 0;
        let stderr = '';
        let abortedForSize = false;
        const timer = setTimeout(() => {
            killChildSafely(child);
            reject(new Error('Info lookup timed out'));
        }, timeoutMs);

        child.stdout.on('data', (chunk) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_INFO_STDOUT_BYTES) {
                abortedForSize = true;
                killChildSafely(child);
                return;
            }
            stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk) => {
            if (stderr.length < 4096) stderr += chunk.toString();
        });
        child.on('error', (err) => {
            clearTimeout(timer);
            activeChildren.delete(child);
            reject(err);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            activeChildren.delete(child);
            if (abortedForSize) return reject(new Error('Media metadata response exceeded size limit'));
            if (code !== 0) {
                const lines = stderr.split('\n').filter((l) => l.trim());
                const errLine = lines.find((l) => /ERROR|Unable|Sign in|Private|Unavailable/i.test(l)) || lines[lines.length - 1] || `yt-dlp exit ${code}`;
                return reject(new Error(errLine));
            }
            try {
                resolve(JSON.parse(stdout));
            } catch {
                reject(new Error('Failed to parse media metadata'));
            }
        });
    });
}

function normalizeYtdlpInfo(info, videoId) {
    const rawFormats = Array.isArray(info.formats) ? info.formats : [];

    // Deduplicate best video representation per resolution+fps bucket
    const videoBuckets = new Map();
    const audioList = [];

    for (const f of rawFormats) {
        if (!f || !f.format_id) continue;
        const hasVideo = f.vcodec && f.vcodec !== 'none';
        const hasAudio = f.acodec && f.acodec !== 'none';
        const filesize = Number(f.filesize || f.filesize_approx) || 0;

        const proto = String(f.protocol || '').toLowerCase();
        const isHls = proto.includes('m3u8');
        const isDirectHttp = proto === 'https' || proto === 'http';

        if (hasVideo && f.height && f.height >= 144) {
            const fps = f.fps ? Math.round(f.fps) : 30;
            const key = `${f.height}p${fps > 30 ? fps : ''}`;
            const score =
                (isDirectHttp ? 600 : (isHls ? -400 : 0)) +
                (hasAudio ? 400 : 0) +
                (f.ext === 'mp4' ? 200 : 0) +
                (String(f.vcodec).startsWith('avc1') ? 100 : 0) +
                (filesize > 0 ? 50 : 0) +
                (Number(f.tbr) || 0) * 0.01;
            const existing = videoBuckets.get(key);
            if (!existing || score > existing._score) {
                videoBuckets.set(key, {
                    _score: score,
                    formatId: String(f.format_id),
                    height: Number(f.height),
                    fps,
                    ext: f.ext || 'mp4',
                    protocol: proto,
                    vcodec: f.vcodec || '',
                    acodec: hasAudio ? f.acodec : 'none',
                    hasAudio: !!hasAudio,
                    filesize,
                    tbr: Number(f.tbr) || 0,
                    label: key
                });
            }
        } else if (hasAudio && !hasVideo && !isHls) {
            audioList.push({
                formatId: String(f.format_id),
                ext: f.ext === 'webm' ? 'opus' : (f.ext || 'm4a'),
                acodec: f.acodec || '',
                bitrateLabel: f.abr ? `${Math.round(f.abr)} kbps` : (f.tbr ? `${Math.round(f.tbr)} kbps` : 'Audio'),
                abr: Number(f.abr || f.tbr) || 0,
                filesize,
                label: `${f.ext === 'webm' ? 'OPUS' : (f.ext || 'M4A').toUpperCase()} • ${f.abr ? Math.round(f.abr) + ' kbps' : 'Best'}`
            });
        }
    }

    const formats = Array.from(videoBuckets.values())
        .sort((a, b) => (b.height - a.height) || (b.fps - a.fps))
        .map(({ _score, ...clean }) => clean);

    audioList.sort((a, b) => b.abr - a.abr);
    const audioFormats = audioList.slice(0, 6);

    // Subtitles (manual first, then original/popular languages for auto-captions)
    const subtitles = [];
    const seenLang = new Set();
    const preferredOrder = [
        info.language ? String(info.language).split(/[-_]/)[0].toLowerCase() : '',
        'en', 'hi', 'es', 'fr', 'de', 'pt', 'ar', 'ja', 'ko', 'zh', 'ru', 'it', 'tr', 'id', 'bn', 'ur'
    ].filter(Boolean);
    const rankLang = (lang) => {
        const base = String(lang || '').split(/[-_]/)[0].toLowerCase();
        const exact = preferredOrder.indexOf(lang.toLowerCase());
        if (exact !== -1) return exact;
        const idx = preferredOrder.indexOf(base);
        return idx !== -1 ? idx + 0.5 : 999;
    };
    const collectSubs = (dict, isAuto) => {
        if (!dict || typeof dict !== 'object') return;
        const entriesSorted = Object.entries(dict)
            .filter(([lang]) => LANG_RE.test(lang) && !seenLang.has(lang))
            .sort(([a], [b]) => rankLang(a) - rankLang(b));
        for (const [lang, entries] of entriesSorted) {
            if (isAuto && rankLang(lang) >= 999 && subtitles.length >= 6) continue;
            const list = Array.isArray(entries) ? entries : [];
            const preferred = list.find((e) => e.ext === 'vtt') || list.find((e) => e.ext === 'srt') || list[0];
            if (!preferred) continue;
            seenLang.add(lang);
            subtitles.push({
                lang,
                name: isAuto ? `${lang} (auto)` : lang,
                ext: preferred.ext === 'srt' ? 'srt' : 'vtt'
            });
            if (subtitles.length >= 10) break;
        }
    };
    collectSubs(info.subtitles, false);
    collectSubs(info.automatic_captions, true);

    return {
        title: info.title || 'Media Video',
        thumbnail: info.thumbnail || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : ''),
        uploader: info.uploader || info.channel || '',
        extractor: info.extractor_key || info.extractor || '',
        duration: Number(info.duration) || 0,
        isLive: !!info.is_live,
        formats: formats.length > 0 ? formats : [
            { formatId: '', height: 1080, fps: 30, ext: 'mp4', hasAudio: false, label: '1080p' },
            { formatId: '', height: 720, fps: 30, ext: 'mp4', hasAudio: false, label: '720p' },
            { formatId: '', height: 480, fps: 30, ext: 'mp4', hasAudio: false, label: '480p' }
        ],
        audioFormats,
        subtitles
    };
}

function isDirectRedirectSafe(rawFormatUrl) {
    if (!rawFormatUrl || typeof rawFormatUrl !== 'string') return false;
    try {
        const parsed = new URL(rawFormatUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        if (parsed.pathname.toLowerCase().endsWith('.m3u8') || parsed.pathname.toLowerCase().endsWith('.mpd')) return false;
        if (IP_LOCKED_HOST_PATTERNS.some((re) => re.test(parsed.hostname))) return false;
        return true;
    } catch {
        return false;
    }
}

/* ======================== ROUTES ======================== */

function clampQuality(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.max(144, Math.min(4320, Math.round(n)));
}

function clampSeconds(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(86_400 * 7, Math.floor(n));
}

function cleanMetadataTag(raw, maxLen = 180) {
    return String(raw || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

// GET /api/health
app.get('/api/health', async (req, res) => {
    const proxyAlive = await isProxyAlive();
    const warpCheck = proxyAlive ? await checkWarpVerified() : { verified: false, mode: 'off' };
    res.json({
        status: 'ok',
        version: '2.1.0',
        ytdlp: !!ytdlpPath,
        ffmpeg: !!ffmpegPath,
        warpProxy: proxyAlive,
        warpVerified: warpCheck.verified,
        warpMode: warpCheck.mode,
        proxyConfigured: hasCustomProxyEnv(),
        hasCookies: hasCookiesFile(),
        cloudStorage: storage.isCloudEnabled(),
        features: ['info', 'playlist', 'resolve', 'stream', 'subs', 'job', 'cancel'],
        uptime: Math.round(process.uptime())
    });
});

// GET /api/playlist — expands up to MAX_PLAYLIST_ITEMS entries using --flat-playlist
app.get('/api/playlist', async (req, res) => {
    const check = await validateAndResolveExternalUrl(req.query.url);
    if (!check.ok) return res.status(400).json({ error: check.error });
    if (!ytdlpPath) return res.status(503).json({ error: 'yt-dlp binary not available' });

    const proxyAlive = await isProxyAlive();
    const proxyUrl = getSelectedProxy(proxyAlive);

    const runFlat = (useProxy) => new Promise((resolve, reject) => {
        const args = [
            ...buildCommonYtdlpArgs(check.url, useProxy, { allowPlaylist: true }),
            '--flat-playlist',
            '--playlist-end', String(MAX_PLAYLIST_ITEMS),
            '--dump-single-json',
            '--skip-download',
            check.url
        ];
        const child = spawn(ytdlpPath, args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
        activeChildren.add(child);
        let stdout = '';
        let stdoutBytes = 0;
        let stderr = '';
        let aborted = false;
        const timer = setTimeout(() => {
            aborted = true;
            killChildSafely(child);
            reject(new Error('Playlist lookup timed out'));
        }, 25_000);
        child.stdout.on('data', (chunk) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_INFO_STDOUT_BYTES) {
                aborted = true;
                killChildSafely(child);
                return;
            }
            stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk) => { if (stderr.length < 2048) stderr += chunk.toString(); });
        child.on('error', (err) => { clearTimeout(timer); activeChildren.delete(child); reject(err); });
        child.on('close', (code) => {
            clearTimeout(timer);
            activeChildren.delete(child);
            if (aborted) return reject(new Error('Playlist response exceeded limit'));
            if (code !== 0) return reject(new Error(stderr.split('\n').filter(Boolean).pop() || `yt-dlp exit ${code}`));
            try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Failed to parse playlist metadata')); }
        });
    });

    try {
        let raw;
        try {
            raw = await runFlat(proxyUrl);
        } catch (err) {
            if (proxyUrl) raw = await runFlat(null);
            else throw err;
        }
        const rawEntries = Array.isArray(raw.entries) ? raw.entries : [];
        const entries = rawEntries.slice(0, MAX_PLAYLIST_ITEMS).map((e) => {
            let entryUrl = e.url || e.webpage_url || '';
            if (entryUrl && !/^https?:\/\//i.test(entryUrl) && e.id && String(raw.extractor_key || '').toLowerCase().includes('youtube')) {
                entryUrl = `https://www.youtube.com/watch?v=${e.id}`;
            }
            if (!entryUrl || !validateExternalUrl(entryUrl).ok) return null;
            return {
                title: String(e.title || 'Media Item').slice(0, 180),
                url: entryUrl,
                duration: Number(e.duration) || 0
            };
        }).filter(Boolean);
        return res.json({
            title: raw.title || 'Playlist',
            count: entries.length,
            truncated: rawEntries.length >= MAX_PLAYLIST_ITEMS || (Number(raw.playlist_count) || 0) > MAX_PLAYLIST_ITEMS,
            entries
        });
    } catch (err) {
        logger.error(`Playlist lookup failed for ${logger.redactUrl(check.url)}: ${err.message}`);
        return res.status(502).json({ error: 'Failed to load playlist entries.' });
    }
});

// GET /api/info
app.get('/api/info', async (req, res) => {
    const check = await validateAndResolveExternalUrl(req.query.url);
    if (!check.ok) return res.status(400).json({ error: check.error });

    const url = check.url;
    const videoId = extractVideoId(url);
    const cached = getCachedInfo(url);
    if (cached) {
        return res.json(cached.data);
    }

    let botBlocked = false;
    if (ytdlpPath) {
        try {
            let pending = inFlightInfo.get(url);
            if (!pending) {
                pending = (async () => {
                    const proxyAlive = await isProxyAlive();
                    const proxyUrl = getSelectedProxy(proxyAlive);
                    let rawInfo;
                    try {
                        rawInfo = await fetchJsonWithYtdlp(url, proxyUrl);
                    } catch (err) {
                        logger.error(`yt-dlp info error (proxy=${!!proxyUrl}): ${err.message}`);
                        if (isBotGateError(err.message) && isYoutubeUrl(url)) {
                            // Rotate WARP once (cooldown-gated) & try alternate client before giving up
                            const rotated = proxyUrl && !hasCustomProxyEnv() ? await rotateWarpIp() : false;
                            const tryAltClient = !process.env.YTDLP_PLAYER_CLIENT;
                            if (rotated || tryAltClient) {
                                try {
                                    rawInfo = await fetchJsonWithYtdlp(url, proxyUrl, 35_000, {
                                        playerClientOverride: tryAltClient ? 'web_embedded' : ''
                                    });
                                } catch (errAlt) {
                                    if (isBotGateError(errAlt.message)) botBlocked = true;
                                    throw errAlt;
                                }
                            } else {
                                botBlocked = true;
                                throw err;
                            }
                        } else if (proxyUrl) {
                            rawInfo = await fetchJsonWithYtdlp(url, null);
                        } else {
                            throw err;
                        }
                    }
                    const data = normalizeYtdlpInfo(rawInfo, videoId);
                    setCachedInfo(url, data, rawInfo);
                    return { data, rawInfo };
                })().finally(() => {
                    inFlightInfo.delete(url);
                });
                inFlightInfo.set(url, pending);
            }
            const result = await pending;
            return res.json(result.data);
        } catch (err) {
            if (isBotGateError(err.message)) botBlocked = true;
            logger.error(`yt-dlp info retry error: ${err.message}`);
        }
    }

    // YouTube oEmbed fallback
    if (videoId) {
        try {
            const oRes = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
            if (oRes.ok) {
                const oData = await oRes.json();
                const fallback = {
                    title: oData.title || 'YouTube Video',
                    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                    uploader: oData.author_name || '',
                    extractor: 'YouTube',
                    duration: 0,
                    isLive: false,
                    botBlocked,
                    formats: [
                        { formatId: '', height: 1080, fps: 30, ext: 'mp4', hasAudio: false, label: '1080p' },
                        { formatId: '', height: 720, fps: 30, ext: 'mp4', hasAudio: false, label: '720p' },
                        { formatId: '', height: 480, fps: 30, ext: 'mp4', hasAudio: false, label: '480p' },
                        { formatId: '', height: 360, fps: 30, ext: 'mp4', hasAudio: false, label: '360p' }
                    ],
                    audioFormats: [],
                    subtitles: []
                };
                return res.json(fallback);
            }
        } catch {}
    }

    return res.status(502).json({ error: 'Failed to extract media info. The link may be private, geo-restricted, or unsupported.' });
});

// GET /api/resolve — tries 1-hop Direct Redirect (saves 100% of server proxy bandwidth!)
app.get('/api/resolve', async (req, res) => {
    const check = await validateAndResolveExternalUrl(req.query.url);
    if (!check.ok) return res.status(400).json({ error: check.error });

    const format = ALLOWED_FORMATS.has(String(req.query.format || '').toLowerCase())
        ? String(req.query.format).toLowerCase()
        : 'mp4';
    const quality = clampQuality(req.query.quality);
    const formatId = req.query.formatId && FORMAT_ID_RE.test(String(req.query.formatId)) ? String(req.query.formatId) : '';

    let cached = getCachedInfo(check.url);
    // Refresh cache on miss so 1-hop direct redirect isn't skipped after 5 min TTL
    if (!cached && ytdlpPath && !AUDIO_FORMATS.has(format)) {
        try {
            const proxyAlive = await isProxyAlive();
            const proxyUrl = getSelectedProxy(proxyAlive);
            const rawInfo = await fetchJsonWithYtdlp(check.url, proxyUrl, 40_000);
            const data = normalizeYtdlpInfo(rawInfo, extractVideoId(check.url));
            setCachedInfo(check.url, data, rawInfo);
            cached = { data, rawInfo };
        } catch {
            return res.json({ mode: 'stream' });
        }
    }
    if (!cached || !cached.rawInfo || !Array.isArray(cached.rawInfo.formats)) {
        return res.json({ mode: 'stream' });
    }

    // Only safe for direct muxed video or direct audio without transcoding
    if (format === 'mp3' || format === 'wav' || format === 'flac') {
        return res.json({ mode: 'stream' });
    }

    const candidates = cached.rawInfo.formats;
    let match = null;
    if (formatId) {
        match = candidates.find((f) => String(f.format_id) === formatId);
    }
    if (!match && AUDIO_FORMATS.has(format)) {
        match = candidates.find((f) => f.vcodec === 'none' && f.acodec !== 'none' && f.ext === format);
    }
    if (!match && !AUDIO_FORMATS.has(format)) {
        const muxed = candidates
            .filter((f) => f.vcodec !== 'none' && f.acodec !== 'none' && (!quality || (f.height || 0) <= quality))
            .sort((a, b) => (b.height || 0) - (a.height || 0));
        match = muxed[0] || null;
    }

    if (match && match.url && match.acodec !== 'none' && isDirectRedirectSafe(match.url)) {
        const ext = match.ext || format;
        const filename = `${sanitizeFilename(cached.data.title)}.${ext}`;
        return res.json({
            mode: 'redirect',
            url: match.url,
            filename,
            ext
        });
    }

    return res.json({ mode: 'stream' });
});

function formatFriendlyStreamError(rawErr, fallbackMsg, ctx = {}) {
    const text = String(rawErr || '');
    const proxyActive = !!ctx.proxyActive;
    const cookiesActive = !!ctx.cookiesActive;
    if (/3436169992|HTTP Error 403|403: Forbidden/i.test(text)) {
        return 'The source temporarily blocked this download (403). Please retry shortly or configure COOKIES_BASE64 / PROXY_URL on the server.';
    }
    if (/HTTP Error 429|Too Many Requests/i.test(text)) {
        return 'Too many requests to the source right now. Please wait a minute and try again.';
    }
    if (isBotGateError(text)) {
        if (cookiesActive) {
            return 'YouTube rejected the session / cookies (expired or IP-flagged). Refresh COOKIES_BASE64 or use a residential PROXY_URL.';
        }
        if (proxyActive) {
            return 'YouTube blocked the server and WARP IP for bot verification. Retry shortly, or add COOKIES_BASE64 / a residential PROXY_URL on the server.';
        }
        return 'YouTube asked for sign-in / bot verification. Enable WARP proxy, COOKIES_BASE64, or a residential PROXY_URL on the server.';
    }
    if (/Private video|Members-only/i.test(text)) {
        return 'This video is private or members-only and cannot be downloaded.';
    }
    return text.split('\n').filter(Boolean).pop() || fallbackMsg;
}

// GET /api/stream — Zero-Disk Live RAM Tunnel (Cobalt-style: yt-dlp -> stdout -> HTTP response!)
app.get('/api/stream', downloadLimiter, async (req, res) => {
    const check = await validateAndResolveExternalUrl(req.query.url);
    if (!check.ok) return res.status(400).json({ error: check.error });
    if (!ytdlpPath) return res.status(503).json({ error: 'yt-dlp engine is unavailable on this server.' });

    const format = ALLOWED_FORMATS.has(String(req.query.format || '').toLowerCase())
        ? String(req.query.format).toLowerCase()
        : 'mp4';
    const isAudio = AUDIO_FORMATS.has(format);
    const quality = clampQuality(req.query.quality);
    const formatId = req.query.formatId && FORMAT_ID_RE.test(String(req.query.formatId)) ? String(req.query.formatId) : '';
    const audioBitrate = ALLOWED_BITRATES.has(String(req.query.audioBitrate || '')) ? String(req.query.audioBitrate) : '192k';
    const startSec = clampSeconds(req.query.start);
    const endSec = clampSeconds(req.query.end);
    const title = sanitizeFilename(req.query.title || 'omniscient-media');
    const metaTitle = cleanMetadataTag(req.query.title || '');
    const metaArtist = cleanMetadataTag(req.query.artist || '');
    const filename = `${title}${quality && !isAudio ? '_' + quality + 'p' : ''}.${format}`;

    const proxyAlive = await isProxyAlive();
    const proxyUrl = getSelectedProxy(proxyAlive);

    logger.info(`[Stream] ${format.toUpperCase()} ${quality ? quality + 'p' : 'audio'} proxy=${!!proxyUrl} url=${logger.redactUrl(check.url)}`);

    let closed = false;
    let currentYtdlp = null;
    let currentFf = null;

    const cleanup = () => {
        if (closed) return;
        closed = true;
        killChildSafely(currentYtdlp);
        killChildSafely(currentFf);
    };
    res.on('close', () => {
        if (!res.writableEnded) cleanup();
    });

    const startHeaders = () => {
        if (res.headersSent) return;
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('X-Omniscient-Mode', 'live-tunnel');
        setContentDisposition(res, filename);
    };

    const runStreamAttempt = (useProxy, allowNoProxyFallback, useFormatId = true, allowTransientRetry = true, playerClientOverride = '', allowBotRetry = true) => {
        if (closed) return;
        const args = [
            ...buildCommonYtdlpArgs(check.url, useProxy, { playerClientOverride }),
            '--quiet', '--no-progress',
            '--retries', '5',
            '--fragment-retries', '5',
            '--retry-sleep', 'linear=1::2'
        ];

        if (startSec > 0 || (endSec > startSec)) {
            const s = startSec > 0 ? startSec : 0;
            const e = endSec > s ? endSec : 'inf';
            args.push('--download-sections', `*${s}-${e}`);
        }

        const effectiveFormatId = useFormatId ? formatId : '';
        if (isAudio) {
            const selector = effectiveFormatId
                ? `${effectiveFormatId}/bestaudio[protocol^=http]/bestaudio/best`
                : 'bestaudio[protocol^=http]/bestaudio/best';
            args.push('-f', selector, '-o', '-', check.url);
        } else {
            let selector;
            if (format === 'mp4') {
                const h = quality ? `[height<=${quality}]` : '';
                const baseFallback =
                    `bestvideo[ext=mp4][vcodec^=avc1][protocol^=http]${h}+bestaudio[ext=m4a][protocol^=http]/` +
                    `bestvideo[ext=mp4][protocol^=http]${h}+bestaudio[ext=m4a][protocol^=http]/` +
                    `bestvideo[protocol^=http]${h}+bestaudio[protocol^=http]/` +
                    `best[ext=mp4][protocol^=http]${h}/` +
                    `bestvideo${h}+bestaudio/best${h}/best`;
                selector = effectiveFormatId
                    ? `${effectiveFormatId}+bestaudio[ext=m4a][protocol^=http]/${effectiveFormatId}+bestaudio[protocol^=http]/${baseFallback}`
                    : baseFallback;
            } else if (format === 'webm') {
                const h = quality ? `[height<=${quality}]` : '';
                const baseFallback =
                    `bestvideo[ext=webm][protocol^=http]${h}+bestaudio[ext=webm][protocol^=http]/` +
                    `bestvideo[protocol^=http]${h}+bestaudio[protocol^=http]/` +
                    `best[ext=webm]${h}/bestvideo${h}+bestaudio/best${h}/best`;
                selector = effectiveFormatId
                    ? `${effectiveFormatId}+bestaudio[ext=webm][protocol^=http]/${baseFallback}`
                    : baseFallback;
            } else {
                const h = quality ? `[height<=${quality}]` : '';
                const baseFallback =
                    `bestvideo[protocol^=http]${h}+bestaudio[protocol^=http]/` +
                    `bestvideo${h}+bestaudio/best${h}/best`;
                selector = effectiveFormatId
                    ? `${effectiveFormatId}+bestaudio[protocol^=http]/${effectiveFormatId}+bestaudio/${baseFallback}`
                    : baseFallback;
            }
            args.push('-f', selector, '--merge-output-format', format === 'webm' ? 'webm' : 'mkv', '-o', '-', check.url);
        }

        const needFfmpegPipe = !!ffmpegPath && (isAudio || format === 'mp4' || format === 'webm');
        const ytdlpProc = spawn(ytdlpPath, args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
        currentYtdlp = ytdlpProc;
        activeChildren.add(ytdlpProc);
        let ytdlpErr = '';
        let ffErr = '';
        let failureHandled = false;

        ytdlpProc.stderr.on('data', (d) => {
            if (ytdlpErr.length < 1500) ytdlpErr += d.toString();
        });

        const handlePreHeaderFailure = (fallbackMsg) => {
            if (failureHandled || res.headersSent || closed) return;
            failureHandled = true;
            activeChildren.delete(ytdlpProc);
            const combined = `${ytdlpErr}\n${ffErr}`.trim();

            if (effectiveFormatId && /Requested format is not available/i.test(ytdlpErr)) {
                logger.warn(`[Stream] formatId=${effectiveFormatId} rejected; retrying with resilient selector...`);
                runStreamAttempt(useProxy, allowNoProxyFallback, false, allowTransientRetry, playerClientOverride, allowBotRetry);
                return;
            }
            if (isBotGateError(combined) && isYoutubeUrl(check.url)) {
                if (allowBotRetry && !process.env.YTDLP_PLAYER_CLIENT) {
                    logger.warn('[Stream] Bot verification detected; attempting WARP rotation (if eligible) and alternate client...');
                    (async () => {
                        if (useProxy && !hasCustomProxyEnv()) await rotateWarpIp();
                        if (!closed && !res.headersSent) {
                            runStreamAttempt(useProxy, false, false, false, 'web_embedded', false);
                        }
                    })();
                    return;
                }
                logger.error(`[Stream] Bot gate blocked: ${combined.slice(0, 220)}`);
                res.status(502).json({
                    error: formatFriendlyStreamError(ytdlpErr || ffErr, fallbackMsg, {
                        proxyActive: !!useProxy || proxyAlive,
                        cookiesActive: hasCookiesFile()
                    })
                });
                cleanup();
                return;
            }
            if (allowNoProxyFallback) {
                logger.warn(`[Stream] Proxy attempt failed before headers; retrying direct...`);
                runStreamAttempt(null, false, useFormatId, allowTransientRetry, playerClientOverride, allowBotRetry);
                return;
            }
            // Retry once on transient HTTP 403 / AVERROR_HTTP_FORBIDDEN (3436169992)
            if (allowTransientRetry && /3436169992|HTTP Error 403|403: Forbidden/i.test(combined)) {
                logger.warn(`[Stream] Transient 403 detected; retrying once after 800ms...`);
                killChildSafely(currentYtdlp);
                killChildSafely(currentFf);
                setTimeout(() => {
                    if (!closed && !res.headersSent) runStreamAttempt(useProxy, false, false, false, playerClientOverride, false);
                }, 800);
                return;
            }
            logger.error(`[Stream] Failed: ${combined.slice(0, 300) || fallbackMsg}`);
            res.status(502).json({
                error: formatFriendlyStreamError(ytdlpErr || ffErr, fallbackMsg, {
                    proxyActive: !!useProxy || proxyAlive,
                    cookiesActive: hasCookiesFile()
                })
            });
            cleanup();
        };

        if (needFfmpegPipe) {
            const ffArgs = ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0'];
            if (isAudio) {
                ffArgs.push('-vn');
                if (metaTitle) ffArgs.push('-metadata', `title=${metaTitle}`);
                if (metaArtist) ffArgs.push('-metadata', `artist=${metaArtist}`);
                if (format === 'mp3') ffArgs.push('-c:a', 'libmp3lame', '-b:a', audioBitrate, '-id3v2_version', '3', '-f', 'mp3');
                else if (format === 'm4a') ffArgs.push('-c:a', 'aac', '-b:a', audioBitrate, '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4');
                else if (format === 'aac') ffArgs.push('-c:a', 'aac', '-b:a', audioBitrate, '-f', 'adts');
                else if (format === 'opus') ffArgs.push('-c:a', 'libopus', '-b:a', audioBitrate, '-f', 'ogg');
                else if (format === 'wav') ffArgs.push('-c:a', 'pcm_s16le', '-f', 'wav');
                else if (format === 'flac') ffArgs.push('-c:a', 'flac', '-f', 'flac');
            } else if (format === 'mp4') {
                if (metaTitle) ffArgs.push('-metadata', `title=${metaTitle}`);
                if (metaArtist) ffArgs.push('-metadata', `artist=${metaArtist}`);
                ffArgs.push('-c', 'copy', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4');
            } else if (format === 'webm') {
                ffArgs.push('-c', 'copy', '-f', 'webm');
            }
            ffArgs.push('pipe:1');

            const ffProc = spawn(ffmpegPath, ffArgs);
            currentFf = ffProc;
            activeChildren.add(ffProc);
            ytdlpProc.stdout.pipe(ffProc.stdin);
            ffProc.stdin.on('error', () => {});
            ffProc.stderr.on('data', (d) => {
                if (ffErr.length < 1500) ffErr += d.toString();
            });

            ffProc.stdout.on('data', (chunk) => {
                if (closed) return;
                startHeaders();
                if (!res.write(chunk)) {
                    ffProc.stdout.pause();
                    res.once('drain', () => ffProc?.stdout?.resume());
                }
            });
            ffProc.on('close', (code) => {
                activeChildren.delete(ffProc);
                if (!res.headersSent && !closed) {
                    return handlePreHeaderFailure(`Stream failed (ffmpeg exit ${code})`);
                }
                if (!res.writableEnded) res.end();
            });
            ffProc.on('error', (err) => {
                activeChildren.delete(ffProc);
                logger.error(`[Stream] ffmpeg error: ${err.message}`);
                if (!res.headersSent && !closed) res.status(500).json({ error: 'Stream processor error' });
                cleanup();
            });
        } else {
            ytdlpProc.stdout.on('data', (chunk) => {
                if (closed) return;
                startHeaders();
                if (!res.write(chunk)) {
                    ytdlpProc.stdout.pause();
                    res.once('drain', () => ytdlpProc?.stdout?.resume());
                }
            });
            ytdlpProc.on('close', (code) => {
                activeChildren.delete(ytdlpProc);
                if (!res.headersSent && !closed) {
                    return handlePreHeaderFailure(`Stream failed (yt-dlp exit ${code})`);
                }
                if (!res.writableEnded) res.end();
            });
        }

        ytdlpProc.on('error', (err) => {
            activeChildren.delete(ytdlpProc);
            logger.error(`[Stream] yt-dlp spawn error: ${err.message}`);
            if (!res.headersSent && !closed) res.status(500).json({ error: 'Failed to launch yt-dlp' });
            cleanup();
        });
    };

    runStreamAttempt(proxyUrl, !!proxyUrl);
});

// GET /api/subs — streams a single subtitle track (.vtt / .srt) from temporary OS directory
app.get('/api/subs', downloadLimiter, async (req, res) => {
    const check = await validateAndResolveExternalUrl(req.query.url);
    if (!check.ok) return res.status(400).json({ error: check.error });
    if (!ytdlpPath) return res.status(503).json({ error: 'yt-dlp unavailable' });

    const lang = LANG_RE.test(String(req.query.lang || '')) ? String(req.query.lang) : 'en';
    const ext = req.query.ext === 'srt' ? 'srt' : 'vtt';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-sub-'));
    const proxyAlive = await isProxyAlive();
    const proxyUrl = getSelectedProxy(proxyAlive);

    const args = [
        ...buildCommonYtdlpArgs(check.url, proxyUrl),
        '--skip-download',
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs', lang,
        '--sub-format', ext,
        '--convert-subs', ext,
        '-o', path.join(tmpDir, 'sub.%(ext)s'),
        check.url
    ];

    const cleanup = () => fs.rm(tmpDir, { recursive: true, force: true }, () => {});
    const child = spawn(ytdlpPath, args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    activeChildren.add(child);
    let subErr = '';
    child.stderr.on('data', (d) => {
        if (subErr.length < 1500) subErr += d.toString();
    });
    const timer = setTimeout(() => killChildSafely(child), 25_000);

    child.on('close', () => {
        clearTimeout(timer);
        activeChildren.delete(child);
        try {
            const files = fs.readdirSync(tmpDir);
            const subFile = files.find((f) => f.endsWith(`.${ext}`) || f.endsWith('.vtt') || f.endsWith('.srt'));
            if (!subFile) {
                cleanup();
                if (/429|Too Many Requests/i.test(subErr)) {
                    return res.status(429).json({ error: 'Subtitles are temporarily rate-limited by this site. Please try again shortly.' });
                }
                return res.status(404).json({ error: 'Subtitle track not found.' });
            }
            const content = fs.readFileSync(path.join(tmpDir, subFile), 'utf8');
            cleanup();
            res.setHeader('Content-Type', ext === 'vtt' ? 'text/vtt; charset=utf-8' : 'text/plain; charset=utf-8');
            setContentDisposition(res, `subtitle_${lang}.${ext}`);
            return res.send(content);
        } catch (err) {
            cleanup();
            return res.status(500).json({ error: err.message });
        }
    });
    child.on('error', () => {
        clearTimeout(timer);
        cleanup();
        return res.status(500).json({ error: 'Failed to fetch subtitle' });
    });
});

/* ======================== LEGACY SSE JOB FALLBACK ======================== */
function sendProgress(jobId, data) {
    const client = progressClients.get(jobId);
    if (client) client.write(`data: ${JSON.stringify(data)}\n\n`);
}

const activeLegacyChildren = new Map(); // jobId -> ChildProcess

function runYtdlpJob(args, jobId) {
    return new Promise((resolve, reject) => {
        if (!ytdlpPath) return reject(new Error('yt-dlp binary not found'));
        const child = spawn(ytdlpPath, args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
        activeChildren.add(child);
        activeLegacyChildren.set(jobId, child);
        let stderrBuffer = '';
        child.stdout.on('data', (data) => {
            for (const line of data.toString().split('\n')) {
                const match = line.match(/\[download\]\s+([\d.]+)%/);
                if (match) {
                    const sizeMatch = line.match(/of\s+(~?\s*[\d.]+\s*\w+)/);
                    const speedMatch = line.match(/at\s+([\d.]+\s*\w+\/s)/);
                    const etaMatch = line.match(/ETA\s+([\d:]+)/);
                    sendProgress(jobId, {
                        type: 'progress',
                        percent: parseFloat(match[1]),
                        totalSize: sizeMatch ? sizeMatch[1] : 'Calculating...',
                        speed: speedMatch ? speedMatch[1] : 'Processing...',
                        eta: etaMatch ? etaMatch[1] : null
                    });
                }
                if (line.includes('[Merger]') || line.includes('[ExtractAudio]')) {
                    sendProgress(jobId, { type: 'merging' });
                }
            }
        });
        child.stderr.on('data', (data) => { stderrBuffer += data.toString(); });
        child.on('close', (code) => {
            activeChildren.delete(child);
            activeLegacyChildren.delete(jobId);
            if (code === 0) resolve();
            else {
                const lines = stderrBuffer.split('\n').filter((l) => l.trim());
                reject(new Error(lines.find((l) => /ERROR|Unable|Sign in/i.test(l)) || `yt-dlp exit ${code}`));
            }
        });
        child.on('error', (err) => {
            activeChildren.delete(child);
            activeLegacyChildren.delete(jobId);
            reject(err);
        });
    });
}

app.post('/api/cancel', (req, res) => {
    const jobId = String((req.body && req.body.jobId) || req.query.jobId || '').trim();
    if (!jobId) return res.status(400).json({ error: 'jobId is required' });
    const child = activeLegacyChildren.get(jobId);
    if (!child) return res.status(404).json({ error: 'Job not active' });
    killChildSafely(child);
    activeLegacyChildren.delete(jobId);
    sendProgress(jobId, { type: 'cancelled' });
    return res.json({ cancelled: true, jobId });
});

app.get('/api/progress', (req, res) => {
    const { id } = req.query;
    if (!id) return res.status(400).json({ error: 'Job ID required' });
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    progressClients.set(id, res);
    res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
        clearInterval(heartbeat);
        progressClients.delete(id);
    });
});

app.get('/api/download', downloadLimiter, async (req, res) => {
    const check = await validateAndResolveExternalUrl(req.query.url);
    const { jobId } = req.query;
    if (!check.ok || !jobId) return res.status(400).json({ error: check.error || 'jobId is required' });
    if (activeLegacyChildren.size >= MAX_CONCURRENT_LEGACY_JOBS) {
        return res.status(429).json({ error: 'Server is busy with other downloads. Please try again shortly.' });
    }

    const format = req.query.format === 'mp3' ? 'mp3' : 'mp4';
    const quality = clampQuality(req.query.quality);
    const tempId = crypto.randomBytes(8).toString('hex');
    const downloadsDir = path.join(__dirname, 'downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });

    res.json({ success: true, message: 'Download initiated' });

    try {
        const proxyAlive = await isProxyAlive();
        const proxyUrl = getSelectedProxy(proxyAlive);
        const args = [
            ...buildCommonYtdlpArgs(check.url, proxyUrl),
            '--retries', '8',
            '--fragment-retries', '8',
            '--concurrent-fragments', '8',
            '--newline'
        ];
        if (format === 'mp3') {
            args.push('--extract-audio', '--audio-format', 'mp3', '--audio-quality', '0', '-o', path.join(downloadsDir, `${tempId}---%(title)s.%(ext)s`));
        } else {
            const fmtSel = quality ? `bestvideo[height<=${quality}]+bestaudio/best[height<=${quality}]/best` : 'bestvideo+bestaudio/best';
            args.push('--format', fmtSel, '--merge-output-format', 'mp4', '-o', path.join(downloadsDir, `${tempId}---%(title)s_(${quality || 'HD'}p).%(ext)s`));
        }
        args.push(check.url);

        await runYtdlpJob(args, jobId);
        const files = fs.readdirSync(downloadsDir);
        const downloadedFile = files.find((f) => f.startsWith(`${tempId}---`));
        if (!downloadedFile) throw new Error('Download completed but output file was not found.');

        const localPath = path.join(downloadsDir, downloadedFile);
        const downloadName = downloadedFile.replace(/^[a-f0-9]+---/, '');

        if (storage.isCloudEnabled()) {
            const s3Key = `downloads/${tempId}/${downloadName}`;
            await storage.uploadFile(localPath, s3Key);
            try { fs.unlinkSync(localPath); } catch {}
            activeJobs.set(tempId, { s3Key, filename: downloadName, localPath: null, createdAt: Date.now() });
        } else {
            activeJobs.set(tempId, { s3Key: null, filename: downloadName, localPath, createdAt: Date.now() });
        }
        sendProgress(jobId, { type: 'ready', filename: downloadName, tempId });
    } catch (err) {
        logger.error(`[Job ${jobId}] failed: ${err.message}`);
        sendProgress(jobId, { type: 'error', message: err.message });
    }
});

app.get('/api/serve', async (req, res) => {
    const { tempId, filename } = req.query;
    const jobMeta = tempId ? activeJobs.get(tempId) : null;
    if (!jobMeta) return res.status(404).json({ error: 'File expired or not found.' });
    const displayName = sanitizeFilename(filename || jobMeta.filename || 'download.mp4');

    if (jobMeta.s3Key) {
        try {
            const stream = await storage.downloadStream(jobMeta.s3Key);
            res.setHeader('Content-Type', 'application/octet-stream');
            setContentDisposition(res, displayName);
            stream.pipe(res);
            stream.on('end', async () => {
                if (process.env.DELETE_FROM_CLOUD_AFTER_DOWNLOAD === 'true') {
                    try { await storage.deleteFile(jobMeta.s3Key); } catch {}
                }
                activeJobs.delete(tempId);
            });
            return;
        } catch (err) {
            logger.error(`Cloud serve error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to stream from cloud storage' });
        }
    }

    if (!jobMeta.localPath || !fs.existsSync(jobMeta.localPath)) {
        return res.status(404).json({ error: 'Local file expired or not found.' });
    }
    res.download(jobMeta.localPath, displayName, () => {
        setTimeout(() => {
            try { if (fs.existsSync(jobMeta.localPath)) fs.unlinkSync(jobMeta.localPath); } catch {}
            activeJobs.delete(tempId);
        }, 30_000).unref?.();
    });
});

// Cleanup stale local fallback files and activeJobs map entries older than 30 min
setInterval(() => {
    const now = Date.now();
    for (const [id, meta] of activeJobs.entries()) {
        if (now - (meta.createdAt || 0) > LEGACY_JOB_TTL_MS) {
            if (meta.localPath) {
                try { if (fs.existsSync(meta.localPath)) fs.unlinkSync(meta.localPath); } catch {}
            }
            activeJobs.delete(id);
        }
    }
    const dir = path.join(__dirname, 'downloads');
    if (!fs.existsSync(dir)) return;
    try {
        for (const f of fs.readdirSync(dir)) {
            if (f === '.gitkeep') continue;
            const fp = path.join(dir, f);
            try {
                if (now - fs.statSync(fp).mtimeMs > LEGACY_JOB_TTL_MS) fs.unlinkSync(fp);
            } catch {}
        }
    } catch {}
}, 10 * 60 * 1000).unref?.();

const server = app.listen(PORT, () => {
    logger.info(`Omniscient Downloader v2.1.0 listening on port ${PORT}`);
    updateYtdlpAsync();
});

const shutdown = (sig) => {
    logger.info(`Received ${sig}, closing server and ${activeChildren.size} child process(es)...`);
    for (const child of activeChildren) {
        killChildSafely(child);
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref?.();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
