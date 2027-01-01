/**
 * Smart URL & Local File Classifier
 * Detects Direct Media, HLS (.m3u8), DASH (.mpd), Live streams, Social platforms, and Local files.
 */

const DIRECT_VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mkv', 'mov', 'avi', 'flv', 'wmv', 'ogv', 'ts', 'mts', '3gp']);
const DIRECT_AUDIO_EXTS = new Set(['mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'flac', 'aac', 'wma']);
const SUBTITLE_EXTS = new Set(['vtt', 'srt', 'ass', 'ssa']);

const PLATFORMS = [
    { id: 'youtube', name: 'YouTube', color: '#ff2e2e', hosts: ['youtube.com', 'youtu.be', 'music.youtube.com', 'youtube-nocookie.com'] },
    { id: 'instagram', name: 'Instagram', color: '#e1306c', hosts: ['instagram.com', 'instagr.am'] },
    { id: 'tiktok', name: 'TikTok', color: '#00f2fe', hosts: ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'] },
    { id: 'twitter', name: 'X / Twitter', color: '#1da1f2', hosts: ['twitter.com', 'x.com', 't.co', 'fxtwitter.com', 'vxtwitter.com'] },
    { id: 'facebook', name: 'Facebook', color: '#1877f2', hosts: ['facebook.com', 'fb.watch', 'fb.com'] },
    { id: 'reddit', name: 'Reddit', color: '#ff4500', hosts: ['reddit.com', 'redd.it', 'v.redd.it'] },
    { id: 'snapchat', name: 'Snapchat', color: '#fffc00', hosts: ['snapchat.com', 'story.snapchat.com'] },
    { id: 'twitch', name: 'Twitch', color: '#9146ff', hosts: ['twitch.tv', 'clips.twitch.tv'] },
    { id: 'vimeo', name: 'Vimeo', color: '#1ab7ea', hosts: ['vimeo.com', 'player.vimeo.com'] },
    { id: 'soundcloud', name: 'SoundCloud', color: '#ff7700', hosts: ['soundcloud.com', 'on.soundcloud.com'] },
    { id: 'pinterest', name: 'Pinterest', color: '#e60023', hosts: ['pinterest.com', 'pin.it'] },
    { id: 'dailymotion', name: 'Dailymotion', color: '#00d2f3', hosts: ['dailymotion.com', 'dai.ly'] },
    { id: 'bilibili', name: 'Bilibili', color: '#00a1d6', hosts: ['bilibili.com', 'b23.tv'] },
    { id: 'linkedin', name: 'LinkedIn', color: '#0a66c2', hosts: ['linkedin.com', 'lnkd.in'] },
    { id: 'threads', name: 'Threads', color: '#f0f0f5', hosts: ['threads.net', 'threads.com'] },
    { id: 'spotify', name: 'Spotify', color: '#1db954', hosts: ['open.spotify.com', 'spotify.link'] },
    { id: 'kick', name: 'Kick', color: '#53fc18', hosts: ['kick.com'] },
    { id: 'rumble', name: 'Rumble', color: '#85c742', hosts: ['rumble.com'] }
];

export function getExtensionFromPath(pathname = '') {
    const clean = pathname.split('?')[0].split('#')[0];
    const lastSeg = clean.split('/').pop() || '';
    const dot = lastSeg.lastIndexOf('.');
    if (dot === -1 || dot === lastSeg.length - 1) return '';
    return lastSeg.slice(dot + 1).toLowerCase();
}

export function extractFilenameFromUrl(rawUrl, fallback = 'omniscient-media') {
    try {
        const parsed = new URL(rawUrl);
        const seg = decodeURIComponent(parsed.pathname.split('/').pop() || '').trim();
        if (seg && seg.length > 0 && seg.length < 180) {
            return seg.replace(/[/\\?%*:|"<>]/g, '_');
        }
    } catch {
        // Ignore parse error
    }
    return fallback;
}

export function extractYouTubeId(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
        if (host === 'youtu.be') {
            return parsed.pathname.slice(1).split('/')[0] || null;
        }
        if (host.includes('youtube.com') || host.includes('youtube-nocookie.com')) {
            const v = parsed.searchParams.get('v');
            if (v) return v;
            const match = parsed.pathname.match(/^\/(?:shorts|live|embed|v)\/([^/?#]+)/);
            if (match) return match[1];
        }
    } catch {
        // Ignore
    }
    return null;
}

export function normalizeMediaUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return '';
    try {
        const parsed = new URL(trimmed);
        const ytId = extractYouTubeId(trimmed);
        if (ytId && !parsed.pathname.includes('/playlist')) {
            return `https://www.youtube.com/watch?v=${ytId}`;
        }
        return parsed.href;
    } catch {
        return trimmed;
    }
}

export function detectPlatform(rawUrl) {
    try {
        const host = new URL(rawUrl).hostname.replace(/^www\./, '').replace(/^m\./, '').toLowerCase();
        for (const platform of PLATFORMS) {
            if (platform.hosts.some((h) => host === h || host.endsWith('.' + h))) {
                return platform;
            }
        }
    } catch {
        // Ignore
    }
    return null;
}

/**
 * Classifies a URL string into an actionable engine kind.
 */
export function classifyUrl(rawUrl) {
    let input = String(rawUrl || '').trim();
    if (!input) return { valid: false, kind: 'empty', error: 'Paste a valid URL or drop a media file.' };

    // Auto-prepend https:// for bare domains like youtube.com/watch?v=...
    if (!/^[a-z][a-z0-9+.-]*:/i.test(input) && /^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#]|$)/i.test(input)) {
        input = `https://${input}`;
    }

    let parsed;
    try {
        parsed = new URL(input);
    } catch {
        return { valid: false, kind: 'invalid', error: 'Invalid URL format. Include https:// or http://' };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { valid: false, kind: 'invalid', error: 'Only http:// and https:// links are supported.' };
    }

    const ext = getExtensionFromPath(parsed.pathname);
    const fullLower = parsed.href.toLowerCase();
    const platform = detectPlatform(parsed.href);
    const normalizedUrl = normalizeMediaUrl(parsed.href);

    // 1. HLS manifest detection
    if (
        ext === 'm3u8' ||
        ext === 'm3u' ||
        /[?&](?:format|type)=m3u8/i.test(fullLower) ||
        /\/manifest\(format=m3u8/i.test(fullLower)
    ) {
        return {
            valid: true,
            kind: 'hls',
            label: 'HLS Stream (.m3u8)',
            badge: 'OFFLINE FIRST',
            url: parsed.href,
            normalizedUrl: parsed.href,
            ext: 'm3u8',
            platform,
            canTryOffline: true,
            suggestedFilename: extractFilenameFromUrl(parsed.href, 'hls-stream').replace(/\.m3u8?$/i, '')
        };
    }

    // 2. DASH manifest detection
    if (
        ext === 'mpd' ||
        /[?&](?:format|type)=mpd/i.test(fullLower) ||
        /\/manifest\(format=mpd/i.test(fullLower)
    ) {
        return {
            valid: true,
            kind: 'dash',
            label: 'DASH Stream (.mpd)',
            badge: 'OFFLINE FIRST',
            url: parsed.href,
            normalizedUrl: parsed.href,
            ext: 'mpd',
            platform,
            canTryOffline: true,
            suggestedFilename: extractFilenameFromUrl(parsed.href, 'dash-stream').replace(/\.mpd$/i, '')
        };
    }

    // 3. Direct video file
    if (DIRECT_VIDEO_EXTS.has(ext)) {
        return {
            valid: true,
            kind: 'direct-video',
            label: `Direct Video (.${ext.toUpperCase()})`,
            badge: 'OFFLINE FIRST',
            url: parsed.href,
            normalizedUrl: parsed.href,
            ext,
            platform,
            canTryOffline: true,
            suggestedFilename: extractFilenameFromUrl(parsed.href, `video.${ext}`)
        };
    }

    // 4. Direct audio file
    if (DIRECT_AUDIO_EXTS.has(ext)) {
        return {
            valid: true,
            kind: 'direct-audio',
            label: `Direct Audio (.${ext.toUpperCase()})`,
            badge: 'OFFLINE FIRST',
            url: parsed.href,
            normalizedUrl: parsed.href,
            ext,
            platform,
            canTryOffline: true,
            suggestedFilename: extractFilenameFromUrl(parsed.href, `audio.${ext}`)
        };
    }

    // 5. Known social/media platform
    if (platform) {
        return {
            valid: true,
            kind: 'platform',
            label: platform.name,
            badge: 'SMART BRIDGE',
            url: parsed.href,
            normalizedUrl,
            ext: '',
            platform,
            videoId: platform.id === 'youtube' ? extractYouTubeId(parsed.href) : null,
            canTryOffline: false,
            suggestedFilename: `${platform.id}-media`
        };
    }

    // 6. Unknown webpage or extensionless direct CDN URL (Smart probe!)
    return {
        valid: true,
        kind: 'unknown',
        label: 'Smart Detect',
        badge: 'AUTO ROUTE',
        url: parsed.href,
        normalizedUrl: parsed.href,
        ext: '',
        platform: null,
        canTryOffline: true,
        suggestedFilename: extractFilenameFromUrl(parsed.href, 'omniscient-media')
    };
}

/**
 * Classifies a local File object dropped by the user.
 */
export function classifyLocalFile(file) {
    const ext = getExtensionFromPath(file.name);
    const mime = (file.type || '').toLowerCase();
    const isAudio = mime.startsWith('audio/') || DIRECT_AUDIO_EXTS.has(ext);
    const isVideo = mime.startsWith('video/') || DIRECT_VIDEO_EXTS.has(ext);
    const isSubtitle = SUBTITLE_EXTS.has(ext);
    const isPlaylist = ext === 'm3u8' || ext === 'mpd';

    let kind = 'local-video';
    if (isSubtitle) kind = 'local-subtitle';
    else if (isPlaylist) kind = 'local-playlist';
    else if (isAudio && !isVideo) kind = 'local-audio';

    return {
        valid: isVideo || isAudio || isSubtitle || isPlaylist,
        kind,
        ext,
        mime,
        name: file.name,
        size: file.size,
        file
    };
}

/**
 * Splits a multi-line / pasted batch text into unique valid URLs.
 */
export function splitBatchUrls(rawText) {
    const seen = new Set();
    const urls = [];
    const tokens = String(rawText || '').split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
    for (const token of tokens) {
        if (/^https?:\/\//i.test(token) && !seen.has(token)) {
            seen.add(token);
            urls.push(token);
        }
    }
    return urls;
}

export { PLATFORMS };
