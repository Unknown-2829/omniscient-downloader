/**
 * Pure-JS Media Utilities (zero external dependencies)
 * - Time / Size / Speed / Bitrate formatting
 * - Pure-JS AudioBuffer -> 16-bit PCM WAV encoder (100% offline audio extraction!)
 * - WebVTT <-> SRT subtitle converter
 * - Safe URL resolution & HTML escaping
 * - Media element metadata probe
 */

export function generateId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return 'id-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
}

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function sanitizeFilename(name, fallback = 'omniscient-media') {
    const cleaned = String(name || '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[/\\?%*:|"<>]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
    return cleaned || fallback;
}

export function ensureExtension(name, ext) {
    const cleanExt = String(ext || '').replace(/^\./, '').toLowerCase();
    const base = String(name || 'omniscient-media').replace(/\.[a-z0-9]{2,5}$/i, '');
    return cleanExt ? `${sanitizeFilename(base)}.${cleanExt}` : sanitizeFilename(name);
}

export function formatTime(seconds) {
    const total = Number(seconds);
    if (!Number.isFinite(total) || total <= 0) return '00:00';
    const s = Math.floor(total % 60);
    const m = Math.floor((total / 60) % 60);
    const h = Math.floor(total / 3600);
    if (h > 0) {
        return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function parseTimecode(str) {
    const raw = String(str || '').trim();
    if (!raw) return 0;
    const parts = raw.split(':').map((p) => Number(p.trim()));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
}

export function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '—';
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${Math.round(n)} B`;
}

export function formatSpeed(bytesPerSec) {
    const n = Number(bytesPerSec);
    if (!Number.isFinite(n) || n <= 0) return '0 KB/s';
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(2)} MB/s`;
    return `${Math.max(1, Math.round(n / 1024))} KB/s`;
}

export function formatBitrate(bps) {
    const n = Number(bps);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} Mbps`;
    return `${Math.round(n / 1000)} kbps`;
}

export function formatEta(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return '—';
    if (n < 60) return `${Math.ceil(n)}s`;
    if (n < 3600) {
        const m = Math.floor(n / 60);
        const s = Math.ceil(n % 60);
        return `${m}m ${String(s).padStart(2, '0')}s`;
    }
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    return `${h}h ${m}m`;
}

export function resolveRelativeUrl(baseUrl, targetUrl) {
    if (!targetUrl) return '';
    try {
        return new URL(targetUrl, baseUrl).href;
    } catch {
        return targetUrl;
    }
}

export function concatUint8Arrays(chunks) {
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
    }
    return merged;
}

/**
 * Pure-JS WebVTT -> SRT converter
 */
export function vttToSrt(vttText) {
    const normalized = String(vttText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = normalized.split(/\n{2,}/);
    const out = [];
    let idx = 1;
    for (const block of blocks) {
        const trimmed = block.trim();
        if (!trimmed || /^WEBVTT/i.test(trimmed) || /^NOTE\b/i.test(trimmed) || /^STYLE\b/i.test(trimmed)) {
            continue;
        }
        const lines = trimmed.split('\n');
        const tsIdx = lines.findIndex((l) => l.includes('-->'));
        if (tsIdx === -1) continue;
        const tsLine = lines[tsIdx]
            .split(' ').slice(0, 3).join(' ')
            .replace(/(^|\s)(\d{2}:\d{2}:\d{2})\.(\d{3})(?=\s|$)/g, '$1$2,$3')
            .replace(/(^|\s)(\d{2}:\d{2})\.(\d{3})(?=\s|$)/g, '$100:$2,$3');
        const textLines = lines.slice(tsIdx + 1).map((l) => l.replace(/<[^>]+>/g, ''));
        if (textLines.length > 0) {
            out.push(`${idx++}\n${tsLine}\n${textLines.join('\n')}`);
        }
    }
    return out.join('\n\n') + '\n';
}

/**
 * Pure-JS SRT -> WebVTT converter
 */
export function srtToVtt(srtText) {
    const body = String(srtText || '')
        .replace(/\r\n/g, '\n')
        .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    return `WEBVTT\n\n${body.trim()}\n`;
}

/**
 * Encodes a Web Audio AudioBuffer into a 16-bit PCM WAV Blob (zero deps, instant offline).
 */
export function audioBufferToWavBlob(audioBuffer, { startTime = 0, endTime = null } = {}) {
    const sampleRate = audioBuffer.sampleRate;
    const numChannels = Math.min(2, audioBuffer.numberOfChannels);
    const startSample = Math.max(0, Math.floor(startTime * sampleRate));
    const endSample = endTime !== null && endTime > startTime
        ? Math.min(audioBuffer.length, Math.floor(endTime * sampleRate))
        : audioBuffer.length;
    const frameCount = Math.max(0, endSample - startSample);

    const bytesPerSample = 2;
    const blockAlign = numChannels * bytesPerSample;
    const dataSize = frameCount * blockAlign;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    const writeString = (offset, str) => {
        for (let i = 0; i < str.length; i++) {
            view.setUint8(offset + i, str.charCodeAt(i));
        }
    };

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true);
    writeString(36, 'data');
    view.setUint32(40, dataSize, true);

    const channels = [];
    for (let ch = 0; ch < numChannels; ch++) {
        channels.push(audioBuffer.getChannelData(ch));
    }

    let offset = 44;
    for (let i = startSample; i < endSample; i++) {
        for (let ch = 0; ch < numChannels; ch++) {
            const sample = Math.max(-1, Math.min(1, channels[ch][i]));
            view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
            offset += 2;
        }
    }

    return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Extracts audio from any browser-decodable local video/audio File to WAV 100% offline.
 */
export async function extractLocalAudioToWav(file, { startTime = 0, endTime = null, onProgress } = {}) {
    onProgress?.({ stage: 'Reading file…', percent: 15 });
    const arrayBuffer = await file.arrayBuffer();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error('Web Audio API is not supported in this browser.');

    const ctx = new AudioCtx();
    try {
        onProgress?.({ stage: 'Extracting audio…', percent: 45 });
        const decoded = await ctx.decodeAudioData(arrayBuffer);
        onProgress?.({ stage: 'Saving audio file…', percent: 82 });
        const blob = audioBufferToWavBlob(decoded, { startTime, endTime });
        onProgress?.({ stage: 'Done', percent: 100 });
        return {
            blob,
            duration: (endTime && endTime > startTime ? Math.min(endTime, decoded.duration) : decoded.duration) - startTime,
            sampleRate: decoded.sampleRate,
            channels: decoded.numberOfChannels
        };
    } finally {
        ctx.close().catch(() => {});
    }
}

/**
 * Reads local File duration/dimensions using native HTML5 media element.
 */
export function probeLocalMediaMetadata(file) {
    return new Promise((resolve) => {
        const isAudio = (file.type || '').startsWith('audio/');
        const el = document.createElement(isAudio ? 'audio' : 'video');
        const objectUrl = URL.createObjectURL(file);
        el.preload = 'metadata';
        el.muted = true;

        const finish = (meta) => {
            el.src = '';
            el.removeAttribute('src');
            resolve({ ...meta, objectUrl });
        };

        const timeout = setTimeout(() => finish({ duration: 0, width: 0, height: 0 }), 5000);

        el.onloadedmetadata = () => {
            clearTimeout(timeout);
            finish({
                duration: Number.isFinite(el.duration) ? el.duration : 0,
                width: el.videoWidth || 0,
                height: el.videoHeight || 0
            });
        };
        el.onerror = () => {
            clearTimeout(timeout);
            finish({ duration: 0, width: 0, height: 0 });
        };
        el.src = objectUrl;
    });
}
