/**
 * Omniscient Smart Router (Offline + Online + Smart)
 *
 * Routing Priority:
 *   1. Local File?               -> OFFLINE Engine (0 server load)
 *   2. Direct / HLS / DASH URL?  -> Probe CORS directly from browser first (0 server load, 1 download)
 *   3. CORS-blocked / Social?    -> Smart Online Bridge (auto-detected same-origin /api or custom Render URL)
 *      - Inside Bridge: Direct Redirect (1 download, 0 proxy BW) -> Live RAM Tunnel (0 disk!) -> Fallback job
 */

import { classifyUrl, extractFilenameFromUrl } from './classifier.js';
import { probeUrlCors } from './downloader.js';
import { loadHlsManifest } from './hls-engine.js';
import { loadDashManifest } from './dash-engine.js';
import { formatBitrate } from './media-utils.js';

const BRIDGE_SETTINGS_KEY = 'omniscient_bridge_settings_v1';

export function getBridgeSettings() {
    try {
        const raw = localStorage.getItem(BRIDGE_SETTINGS_KEY);
        if (raw) {
            return {
                bridgeUrl: '', // Empty = auto-detect same-origin /api
                routingMode: 'smart', // 'smart' | 'offline-only' | 'online-first'
                concurrency: 4,
                maxConcurrentJobs: 2,
                preferDiskPicker: false,
                ...JSON.parse(raw)
            };
        }
    } catch {
        // Ignore
    }
    return {
        bridgeUrl: '',
        routingMode: 'smart',
        concurrency: 4,
        maxConcurrentJobs: 2,
        preferDiskPicker: false
    };
}

export function saveBridgeSettings(partial) {
    const merged = { ...getBridgeSettings(), ...partial };
    if (merged.bridgeUrl) {
        merged.bridgeUrl = merged.bridgeUrl.trim().replace(/\/+$/, '');
    }
    try {
        localStorage.setItem(BRIDGE_SETTINGS_KEY, JSON.stringify(merged));
    } catch {
        // Ignore
    }
    return merged;
}

export function getActiveBridgeBase() {
    const { bridgeUrl } = getBridgeSettings();
    if (bridgeUrl) return bridgeUrl;
    if (typeof window !== 'undefined' && window.location?.origin) {
        return window.location.origin;
    }
    return '';
}

/**
 * Checks whether an Online Smart Bridge (/api/health) is reachable.
 * Never throws; returns structured health info or { online: false }.
 */
export async function checkBridgeHealth(customUrl = null) {
    const base = (customUrl !== null ? customUrl.trim().replace(/\/+$/, '') : getActiveBridgeBase());
    if (!base) return { online: false, base: '' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
        const res = await fetch(`${base}/api/health`, {
            method: 'GET',
            mode: 'cors',
            signal: controller.signal
        });
        clearTimeout(timer);
        if (!res.ok) return { online: false, base, status: res.status };

        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (!ct.includes('application/json')) {
            // Static hosts (Cloudflare Pages / Vercel SPA rewrites) return index.html
            return { online: false, base, staticHost: true };
        }
        const data = await res.json();
        if (data && data.status === 'ok') {
            return { online: true, base, ...data };
        }
        return { online: false, base };
    } catch {
        clearTimeout(timer);
        return { online: false, base };
    }
}

/**
 * Inspects a URL using Smart Routing: tries Offline Client Engine first whenever feasible,
 * then seamlessly routes to the Online Smart Bridge when needed.
 */
export async function smartInspectUrl(rawUrl, { bridgeHealth, signal } = {}) {
    const settings = getBridgeSettings();
    const info = classifyUrl(rawUrl);
    if (!info.valid) {
        throw new Error(info.error || 'Invalid URL');
    }

    const canUseBridge = settings.routingMode !== 'offline-only' && bridgeHealth?.online;
    const preferOnlineFirst = settings.routingMode === 'online-first' && canUseBridge;

    // Helper: inspect HLS directly in browser
    const tryOfflineHls = async (targetUrl) => {
        const manifest = await loadHlsManifest(targetUrl, signal);
        if (manifest.type === 'master') {
            return {
                engine: 'offline',
                kind: 'hls-master',
                url: targetUrl,
                title: info.suggestedFilename || 'HLS Video Stream',
                thumbnail: '',
                duration: 0,
                isLive: false,
                badge: 'OFFLINE HLS',
                previewUrl: targetUrl,
                manifest,
                variants: manifest.variants,
                audioTracks: manifest.audioTracks,
                subtitles: manifest.subtitles
            };
        }
        return {
            engine: 'offline',
            kind: 'hls-media',
            url: targetUrl,
            title: info.suggestedFilename || (manifest.isLive ? 'Live HLS Stream' : 'HLS Video Stream'),
            thumbnail: '',
            duration: manifest.totalDuration || 0,
            isLive: manifest.isLive,
            isEncrypted: manifest.isEncrypted,
            isFmp4: manifest.isFmp4,
            hasDrm: manifest.hasDrm,
            badge: manifest.isLive ? 'LIVE HLS (OFFLINE)' : 'OFFLINE HLS',
            previewUrl: targetUrl,
            manifest,
            variants: [{
                id: 'hls-direct',
                url: targetUrl,
                label: manifest.isFmp4 ? 'Original (fMP4)' : 'Original (TS)',
                height: 0,
                bandwidth: 0,
                bitrateLabel: manifest.isEncrypted ? 'AES-128' : '',
                codecs: ''
            }],
            audioTracks: [],
            subtitles: []
        };
    };

    // Helper: inspect DASH directly in browser
    const tryOfflineDash = async (targetUrl) => {
        const manifest = await loadDashManifest(targetUrl, signal);
        return {
            engine: 'offline',
            kind: 'dash',
            url: targetUrl,
            title: info.suggestedFilename || (manifest.isLive ? 'Live DASH Stream' : 'DASH Video Stream'),
            thumbnail: '',
            duration: manifest.totalDuration || 0,
            isLive: manifest.isLive,
            hasDrm: manifest.hasDrm,
            badge: manifest.isLive ? 'LIVE DASH (OFFLINE)' : 'OFFLINE DASH',
            previewUrl: '',
            manifest,
            variants: manifest.videoTracks,
            audioTracks: manifest.audioTracks,
            subtitles: manifest.subtitles
        };
    };

    // Helper: inspect direct media URL directly in browser
    const tryOfflineDirect = async (targetUrl, probe) => {
        const ext = info.ext || guessExtFromContentType(probe?.contentType) || 'mp4';
        const isAudio = info.kind === 'direct-audio' || (probe?.contentType || '').startsWith('audio/');
        return {
            engine: 'offline',
            kind: isAudio ? 'direct-audio' : 'direct-video',
            url: probe?.finalUrl || targetUrl,
            title: extractFilenameFromUrl(probe?.finalUrl || targetUrl, info.suggestedFilename),
            thumbnail: '',
            duration: 0,
            isLive: false,
            contentType: probe?.contentType || '',
            contentLength: probe?.contentLength || 0,
            acceptRanges: !!probe?.acceptRanges,
            ext,
            badge: isAudio ? 'OFFLINE AUDIO' : 'OFFLINE DIRECT',
            previewUrl: probe?.finalUrl || targetUrl,
            variants: [{
                id: 'direct-orig',
                url: probe?.finalUrl || targetUrl,
                label: `Original (.${ext.toUpperCase()})`,
                ext,
                filesize: probe?.contentLength || 0,
                height: 0
            }],
            audioTracks: [],
            subtitles: []
        };
    };

    // STEP 1: Offline client-side path first (unless user selected online-first)
    if (!preferOnlineFirst && info.canTryOffline) {
        if (info.kind === 'hls') {
            try {
                return await tryOfflineHls(info.url);
            } catch (err) {
                if (!canUseBridge) {
                    throw new Error('This stream could not be loaded directly. Try another link or connect a server in Settings.');
                }
            }
        } else if (info.kind === 'dash') {
            try {
                return await tryOfflineDash(info.url);
            } catch (err) {
                if (!canUseBridge) {
                    throw new Error('This stream could not be loaded directly. Try another link or connect a server in Settings.');
                }
            }
        } else if (info.kind === 'direct-video' || info.kind === 'direct-audio') {
            const probe = await probeUrlCors(info.url, { timeoutMs: 7000 });
            if (probe.ok && probe.corsOk) {
                return await tryOfflineDirect(info.url, probe);
            }
            if (!canUseBridge) {
                throw new Error('This website does not allow direct browser downloads. Connect a server in Settings to download it.');
            }
        } else if (info.kind === 'unknown') {
            // Extensionless URL — probe Content-Type to catch direct CDNs / manifests!
            const probe = await probeUrlCors(info.url, { timeoutMs: 5000 });
            if (probe.ok && probe.corsOk) {
                const ct = probe.contentType || '';
                if (ct.includes('mpegurl') || ct.includes('m3u')) {
                    try { return await tryOfflineHls(probe.finalUrl || info.url); } catch {}
                }
                if (ct.includes('dash+xml')) {
                    try { return await tryOfflineDash(probe.finalUrl || info.url); } catch {}
                }
                if (ct.startsWith('video/') || ct.startsWith('audio/')) {
                    return await tryOfflineDirect(info.url, probe);
                }
            }
        }
    }

    // STEP 2: Smart Online Bridge (YouTube / IG / TikTok / X / CORS-blocked URLs)
    if (!canUseBridge) {
        if (settings.routingMode === 'offline-only') {
            throw new Error(`Device Only Mode is turned on. Switch to Auto Mode in Settings to download from ${info.platform ? info.platform.name : 'this site'}.`);
        }
        throw new Error(
            `${info.platform ? info.platform.name : 'This site'} needs a connected server to download. Add your server URL in Settings, or use a direct video/audio link.`
        );
    }

    const base = bridgeHealth.base || getActiveBridgeBase();
    const res = await fetch(`${base}/api/info?url=${encodeURIComponent(info.normalizedUrl)}`, {
        method: 'GET',
        mode: 'cors',
        signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || `Could not load this link (error ${res.status}).`);
    }

    const variants = Array.isArray(data.formats) && data.formats.length > 0
        ? data.formats.map((f, idx) => ({
            id: f.formatId || `br-${idx}`,
            formatId: f.formatId || '',
            height: f.height || 0,
            fps: f.fps || null,
            ext: f.ext || 'mp4',
            vcodec: f.vcodec || '',
            acodec: f.acodec || '',
            hasAudio: !!f.hasAudio,
            filesize: f.filesize || 0,
            bitrateLabel: f.tbr ? formatBitrate(f.tbr * 1000) : '',
            directUrl: f.directUrl || null,
            label: f.height ? `${f.height}p${f.fps && f.fps > 30 ? f.fps : ''}` : (f.label || 'Best Quality')
        }))
        : [
            { id: 'br-1080', height: 1080, label: '1080p Full HD', ext: 'mp4' },
            { id: 'br-720', height: 720, label: '720p HD', ext: 'mp4' },
            { id: 'br-480', height: 480, label: '480p SD', ext: 'mp4' },
            { id: 'br-360', height: 360, label: '360p', ext: 'mp4' }
        ];

    return {
        engine: 'bridge',
        bridgeBase: base,
        kind: 'platform',
        url: info.normalizedUrl,
        title: data.title || 'Media Video',
        thumbnail: data.thumbnail || '',
        uploader: data.uploader || '',
        extractor: data.extractor || info.platform?.name || '',
        duration: Number(data.duration) || 0,
        isLive: !!data.isLive,
        badge: data.isLive ? 'LIVE (BRIDGE)' : `SMART BRIDGE • ${(data.extractor || info.platform?.name || 'AUTO').toUpperCase()}`,
        platform: info.platform,
        variants,
        audioTracks: Array.isArray(data.audioFormats) ? data.audioFormats : [],
        subtitles: Array.isArray(data.subtitles) ? data.subtitles : []
    };
}

function guessExtFromContentType(ct = '') {
    if (ct.includes('webm')) return 'webm';
    if (ct.includes('matroska') || ct.includes('mkv')) return 'mkv';
    if (ct.includes('quicktime')) return 'mov';
    if (ct.includes('mpeg') && ct.includes('audio')) return 'mp3';
    if (ct.includes('mp4') && ct.includes('audio')) return 'm4a';
    if (ct.includes('wav')) return 'wav';
    if (ct.includes('ogg')) return 'ogg';
    if (ct.includes('flac')) return 'flac';
    if (ct.includes('mp2t')) return 'ts';
    if (ct.includes('mp4')) return 'mp4';
    return '';
}

/**
 * Calls bridge /api/resolve to check if a 1-hop direct CDN redirect is possible
 * (saving 100% of server proxy bandwidth!).
 */
export async function tryBridgeDirectResolve(bridgeBase, { url, quality, format, formatId }, signal) {
    try {
        const params = new URLSearchParams({ url, format: format || 'mp4' });
        if (quality) params.set('quality', String(quality));
        if (formatId) params.set('formatId', formatId);

        const res = await fetch(`${bridgeBase}/api/resolve?${params}`, { mode: 'cors', signal });
        if (!res.ok) return null;
        const data = await res.json();
        if (data && data.mode === 'redirect' && data.url) {
            return data;
        }
        return null;
    } catch {
        return null;
    }
}

export function buildBridgeStreamUrl(bridgeBase, { url, quality, format, formatId, audioBitrate, startTime, endTime, title, artist }) {
    const params = new URLSearchParams({
        url,
        format: format || 'mp4'
    });
    if (quality) params.set('quality', String(quality));
    if (formatId) params.set('formatId', formatId);
    if (audioBitrate) params.set('audioBitrate', String(audioBitrate));
    if (startTime > 0) params.set('start', String(Math.floor(startTime)));
    if (endTime !== null && endTime > startTime) params.set('end', String(Math.ceil(endTime)));
    if (title) params.set('title', title);
    if (artist) params.set('artist', artist);
    return `${bridgeBase}/api/stream?${params.toString()}`;
}

export function isPlaylistUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        const host = parsed.hostname.toLowerCase();
        if (host.includes('youtube.com') || host.includes('youtu.be')) {
            return parsed.pathname.includes('/playlist') || (parsed.searchParams.has('list') && !parsed.searchParams.has('v'));
        }
        return /\/(?:playlists?|sets|albums?)\//i.test(parsed.pathname);
    } catch {
        return false;
    }
}

export async function fetchBridgePlaylist(bridgeBase, url, signal) {
    const res = await fetch(`${bridgeBase}/api/playlist?url=${encodeURIComponent(url)}`, {
        method: 'GET',
        mode: 'cors',
        signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || `Playlist lookup failed (HTTP ${res.status})`);
    }
    return data;
}

export function buildBridgeSubtitleUrl(bridgeBase, { url, lang, ext = 'vtt' }) {
    const params = new URLSearchParams({ url, lang, ext });
    return `${bridgeBase}/api/subs?${params.toString()}`;
}
