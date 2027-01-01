/**
 * Lazy-Loaded Client-Side FFmpeg WASM Engine
 *
 * Key Fixes & Optimizations:
 *   - Same-origin Blob-bundled classWorkerURL (fixes Cross-Origin Worker SecurityError from CDN!)
 *   - Auto-selects multi-threaded @ffmpeg/core-mt when window.crossOriginIsolated is true
 *   - Safe WORKERFS mount for File inputs (zero JS-heap double-copy when supported) + RAM guard
 *   - Safe duration (-t) trimming after -ss input seek
 *   - Zero hidden third-party dependency: /vendor/ffmpeg -> custom URL -> explicit opt-in CDN
 */

import { generateId } from './media-utils.js';

const SETTINGS_KEY = 'omniscient_ffmpeg_settings_v1';
const LOCAL_BASE = '/vendor/ffmpeg';
const CDN_FFMPEG_PKG = 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/esm';
const CDN_CORE_ST = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm';
const CDN_CORE_MT = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.6/dist/esm';

let ffmpegInstance = null;
let loadedSource = null;
let loadPromise = null;

export function getFfmpegSettings() {
    try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        if (raw) return { customBaseUrl: '', allowCdnFallback: false, ...JSON.parse(raw) };
    } catch {
        // Ignore
    }
    return { customBaseUrl: '', allowCdnFallback: false };
}

export function saveFfmpegSettings(partial) {
    const merged = { ...getFfmpegSettings(), ...partial };
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
    } catch {
        // Ignore
    }
    return merged;
}

export function isFfmpegLoaded() {
    return !!ffmpegInstance;
}

export function getFfmpegLoadedSource() {
    return loadedSource;
}

async function checkBaseExists(baseUrl) {
    const clean = baseUrl.replace(/\/+$/, '');
    try {
        const res = await fetch(`${clean}/ffmpeg-core.js`, { method: 'HEAD' });
        return res.ok;
    } catch {
        return false;
    }
}

async function fetchText(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
    return res.text();
}

async function fetchAsBlobUrl(url, mimeType) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
    const buf = await res.arrayBuffer();
    return URL.createObjectURL(new Blob([buf], { type: mimeType }));
}

function makeJsBlobUrl(code) {
    return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
}

/**
 * Recursively fetches a remote ES module and rewrites every relative import/export
 * (`./*.js`) into a same-origin Blob URL so dynamic imports and module Workers
 * never fail with missing sub-modules (e.g. ./utils.js) or cross-origin SecurityError.
 */
async function bundleEsmToBlobUrl(entryUrl, cache = new Map()) {
    const resolvedEntry = new URL(entryUrl).href;
    if (cache.has(resolvedEntry)) return cache.get(resolvedEntry);

    // Reserve promise slot to avoid duplicate fetches on shared deps (const.js / errors.js)
    const promise = (async () => {
        let source = await fetchText(resolvedEntry);
        const relSpecifiers = new Set();
        const importRe = /((?:from|import)\s+)(["'])(\.\.?\/[^"']+\.js)\2/g;
        let match;
        while ((match = importRe.exec(source)) !== null) {
            relSpecifiers.add(match[3]);
        }

        const replacements = new Map();
        await Promise.all(
            Array.from(relSpecifiers).map(async (spec) => {
                const depUrl = new URL(spec, resolvedEntry).href;
                // Keep worker.js lazy URL untouched when only referenced in new URL("./worker.js", import.meta.url)
                if (spec === './worker.js') return;
                const depBlobUrl = await bundleEsmToBlobUrl(depUrl, cache);
                replacements.set(spec, depBlobUrl);
            })
        );

        source = source.replace(importRe, (full, prefix, quote, spec) => {
            const mapped = replacements.get(spec);
            return mapped ? `${prefix}${quote}${mapped}${quote}` : full;
        });

        return makeJsBlobUrl(source);
    })();

    cache.set(resolvedEntry, promise);
    return promise;
}

/**
 * Ensures FFmpeg WASM is loaded. Throws { code: 'NEEDS_CDN_CONSENT' } if local assets
 * are absent and user has not explicitly opted into CDN loading yet.
 */
export async function ensureFfmpeg({ onStatus, allowCdnOverride = false } = {}) {
    if (ffmpegInstance) return ffmpegInstance;
    if (loadPromise) return loadPromise;

    loadPromise = (async () => {
        const settings = getFfmpegSettings();
        const useMt = !!globalThis.crossOriginIsolated;
        let chosenCoreBase = null;
        let chosenPkgBase = null;
        let sourceLabel = '';
        let isLocal = false;

        onStatus?.('Preparing converter…');

        if (await checkBaseExists(LOCAL_BASE)) {
            chosenCoreBase = LOCAL_BASE;
            chosenPkgBase = LOCAL_BASE;
            sourceLabel = 'Self-hosted (/vendor/ffmpeg)';
            isLocal = true;
        } else if (settings.customBaseUrl && (await checkBaseExists(settings.customBaseUrl))) {
            const custom = settings.customBaseUrl.replace(/\/+$/, '');
            chosenCoreBase = custom;
            chosenPkgBase = custom;
            sourceLabel = `Custom Host (${new URL(custom).hostname})`;
        } else if (settings.allowCdnFallback || allowCdnOverride) {
            chosenCoreBase = useMt ? CDN_CORE_MT : CDN_CORE_ST;
            chosenPkgBase = CDN_FFMPEG_PKG;
            sourceLabel = useMt ? 'jsDelivr CDN (Multi-threaded)' : 'jsDelivr CDN (Single-threaded)';
        } else {
            const err = new Error('Self-hosted FFmpeg WASM assets were not found at /vendor/ffmpeg/.');
            err.code = 'NEEDS_CDN_CONSENT';
            throw err;
        }

        onStatus?.('Loading converter…');

        let FFmpeg;
        let classWorkerURL;
        if (isLocal) {
            const mod = await import(/* @vite-ignore */ `${chosenPkgBase}/index.js`);
            FFmpeg = mod.FFmpeg;
            classWorkerURL = `${chosenPkgBase}/worker.js`;
        } else {
            const bundleCache = new Map();
            const [indexUrl, workerBlobUrl] = await Promise.all([
                bundleEsmToBlobUrl(`${chosenPkgBase}/index.js`, bundleCache),
                bundleEsmToBlobUrl(`${chosenPkgBase}/worker.js`, bundleCache)
            ]);
            const mod = await import(/* @vite-ignore */ indexUrl);
            FFmpeg = mod.FFmpeg;
            classWorkerURL = workerBlobUrl;
        }

        const ff = new FFmpeg();
        onStatus?.('Downloading converter once (~31 MB)…');

        const coreURL = await fetchAsBlobUrl(`${chosenCoreBase}/ffmpeg-core.js`, 'text/javascript');
        const wasmURL = await fetchAsBlobUrl(`${chosenCoreBase}/ffmpeg-core.wasm`, 'application/wasm');
        const loadCfg = { coreURL, wasmURL, classWorkerURL };

        if (useMt && !isLocal) {
            try {
                loadCfg.workerURL = await fetchAsBlobUrl(`${chosenCoreBase}/ffmpeg-core.worker.js`, 'text/javascript');
            } catch {
                // Fall back to single-threaded core if MT worker unavailable
                loadCfg.coreURL = await fetchAsBlobUrl(`${CDN_CORE_ST}/ffmpeg-core.js`, 'text/javascript');
                loadCfg.wasmURL = await fetchAsBlobUrl(`${CDN_CORE_ST}/ffmpeg-core.wasm`, 'application/wasm');
            }
        }

        onStatus?.('Starting converter…');
        await ff.load(loadCfg);

        ffmpegInstance = ff;
        loadedSource = sourceLabel;
        return ff;
    })();

    try {
        return await loadPromise;
    } catch (err) {
        loadPromise = null;
        throw err;
    }
}

const MIME_BY_EXT = {
    mp4: 'video/mp4',
    mkv: 'video/x-matroska',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    opus: 'audio/ogg',
    ogg: 'audio/ogg',
    flac: 'audio/flac',
    gif: 'image/gif',
    ts: 'video/mp2t'
};

/**
 * Mounts a File via WORKERFS (avoids copying multi-hundred-MB files into JS heap!)
 * or falls back cleanly to writeFile for Blobs / older runtimes.
 */
async function stageInput(ff, fileOrBlob, fallbackName) {
    if (fileOrBlob instanceof File && typeof ff.mount === 'function' && typeof ff.createDir === 'function') {
        const mountDir = `/mnt_${generateId().slice(0, 6)}`;
        try {
            await ff.createDir(mountDir);
            await ff.mount('WORKERFS', { files: [fileOrBlob] }, mountDir);
            return {
                inputPath: `${mountDir}/${fileOrBlob.name}`,
                cleanup: async () => {
                    await ff.unmount?.(mountDir).catch(() => {});
                    await ff.deleteDir?.(mountDir).catch(() => {});
                }
            };
        } catch {
            await ff.deleteDir?.(mountDir).catch(() => {});
        }
    }

    // Soft RAM guard for in-memory MEMFS copy
    const sizeMb = (fileOrBlob.size || 0) / (1024 * 1024);
    if (sizeMb > 550) {
        throw new Error(`File is ${Math.round(sizeMb)} MB — too large for browser in-memory WASM copy. Try a smaller file or clip.`);
    }

    const bytes = new Uint8Array(await fileOrBlob.arrayBuffer());
    await ff.writeFile(fallbackName, bytes);
    return {
        inputPath: fallbackName,
        cleanup: async () => {
            await ff.deleteFile(fallbackName).catch(() => {});
        }
    };
}

function appendTrimArgs(args, startTime, endTime) {
    const start = Number(startTime) > 0 ? Number(startTime) : 0;
    const end = endTime !== null && Number(endTime) > start ? Number(endTime) : null;
    if (start > 0) args.push('-ss', String(start));
    if (end !== null) {
        // Use duration (-t) after input seek (-ss) so trim length is always exact!
        args.push('-t', String(end - start));
    }
}

/**
 * Lossless mux of separate video + audio files into MP4/MKV/WebM (no re-encode).
 */
export async function muxVideoAndAudio(videoBlob, audioBlob, options = {}) {
    const {
        videoExt = 'mp4',
        audioExt = 'm4a',
        outputExt = 'mp4',
        startTime = 0,
        endTime = null,
        onProgress,
        onStatus,
        allowCdnOverride = false
    } = options;

    const ff = await ensureFfmpeg({ onStatus, allowCdnOverride });
    const id = generateId().slice(0, 8);
    const outName = `out-${id}.${outputExt}`;

    const handleProgress = ({ progress }) => {
        if (Number.isFinite(progress)) {
            onProgress?.({ percent: Math.min(99, Math.max(0, progress * 100)), stage: 'Muxing video + audio…' });
        }
    };
    ff.on('progress', handleProgress);

    let vStage = null;
    let aStage = null;
    try {
        onStatus?.('Preparing files…');
        vStage = await stageInput(ff, videoBlob, `in-v-${id}.${videoExt}`);
        aStage = await stageInput(ff, audioBlob, `in-a-${id}.${audioExt}`);

        const args = [];
        appendTrimArgs(args, startTime, endTime);
        args.push('-i', vStage.inputPath, '-i', aStage.inputPath);
        args.push('-c', 'copy', '-shortest');
        if (outputExt === 'mp4' || outputExt === 'm4a') {
            args.push('-movflags', '+faststart');
        }
        args.push(outName);

        onStatus?.('Combining video and audio…');
        const code = await ff.exec(args);
        if (code !== 0) {
            throw new Error(`FFmpeg mux exited with code ${code}`);
        }

        const outData = await ff.readFile(outName);
        onProgress?.({ percent: 100, stage: 'Done' });
        return new Blob([outData], { type: MIME_BY_EXT[outputExt] || 'application/octet-stream' });
    } finally {
        ff.off?.('progress', handleProgress);
        await vStage?.cleanup();
        await aStage?.cleanup();
        await ff.deleteFile(outName).catch(() => {});
    }
}

/**
 * Remuxes or converts any media Blob/File to MP4, MKV, WebM, MP3, M4A, WAV, OPUS, FLAC, AAC, or GIF.
 */
export async function convertMedia(inputBlob, options = {}) {
    const {
        inputExt = 'mp4',
        outputFormat = 'mp4',
        remuxOnly = false,
        audioBitrate = '192k',
        videoQuality = 'auto',
        startTime = 0,
        endTime = null,
        onProgress,
        onStatus,
        allowCdnOverride = false
    } = options;

    const ff = await ensureFfmpeg({ onStatus, allowCdnOverride });
    const id = generateId().slice(0, 8);
    const cleanInExt = String(inputExt || 'mp4').replace(/^\./, '').toLowerCase();
    const outExt = String(outputFormat || 'mp4').toLowerCase();
    const outName = `out-${id}.${outExt}`;

    const handleProgress = ({ progress }) => {
        if (Number.isFinite(progress)) {
            onProgress?.({
                percent: Math.min(99, Math.max(0, progress * 100)),
                stage: remuxOnly ? 'Remuxing…' : `Converting to ${outExt.toUpperCase()}…`
            });
        }
    };
    ff.on('progress', handleProgress);

    let staged = null;
    try {
        onStatus?.('Loading file…');
        staged = await stageInput(ff, inputBlob, `in-${id}.${cleanInExt}`);

        const args = [];
        const hasStart = Number(startTime) > 0;
        if (hasStart) args.push('-ss', String(startTime));
        args.push('-i', staged.inputPath);
        if (endTime !== null && Number(endTime) > (hasStart ? Number(startTime) : 0)) {
            args.push('-t', String(Number(endTime) - (hasStart ? Number(startTime) : 0)));
        }

        const isAudioOut = ['mp3', 'm4a', 'wav', 'opus', 'ogg', 'flac', 'aac'].includes(outExt);

        if (remuxOnly && !isAudioOut && outExt !== 'gif') {
            args.push('-c', 'copy');
            if (cleanInExt === 'ts' && outExt === 'mp4') {
                args.push('-bsf:a', 'aac_adtstoasc');
            }
            if (outExt === 'mp4') args.push('-movflags', '+faststart');
        } else if (outExt === 'mp3') {
            args.push('-vn', '-c:a', 'libmp3lame', '-b:a', audioBitrate);
        } else if (outExt === 'm4a' || outExt === 'aac') {
            args.push('-vn', '-c:a', 'aac', '-b:a', audioBitrate);
        } else if (outExt === 'opus' || outExt === 'ogg') {
            args.push('-vn', '-c:a', 'libopus', '-b:a', audioBitrate);
        } else if (outExt === 'wav') {
            args.push('-vn', '-c:a', 'pcm_s16le');
        } else if (outExt === 'flac') {
            args.push('-vn', '-c:a', 'flac');
        } else if (outExt === 'gif') {
            args.push('-vf', 'fps=12,scale=480:-1:flags=lanczos', '-loop', '0');
        } else if (outExt === 'webm') {
            if (videoQuality !== 'auto') args.push('-vf', `scale=-2:${videoQuality}`);
            args.push('-c:v', 'libvpx', '-b:v', '1.5M', '-c:a', 'libvorbis', '-deadline', 'realtime', '-cpu-used', '4');
        } else {
            if (videoQuality !== 'auto') args.push('-vf', `scale=-2:${videoQuality}`);
            args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-c:a', 'aac', '-b:a', audioBitrate);
            if (outExt === 'mp4') args.push('-movflags', '+faststart');
        }

        args.push(outName);
        onStatus?.(`Converting to ${outExt.toUpperCase()}…`);
        const code = await ff.exec(args);
        if (code !== 0) {
            throw new Error(`FFmpeg conversion exited with code ${code}`);
        }

        const outData = await ff.readFile(outName);
        onProgress?.({ percent: 100, stage: 'Done' });
        return new Blob([outData], { type: MIME_BY_EXT[outExt] || 'application/octet-stream' });
    } finally {
        ff.off?.('progress', handleProgress);
        await staged?.cleanup();
        await ff.deleteFile(outName).catch(() => {});
    }
}
