/**
 * Pure-JS HLS (.m3u8) Engine
 * Supports:
 *   - Master playlist parsing (multi-resolution video variants, audio & subtitle groups)
 *   - Media playlist parsing (#EXTINF, #EXT-X-BYTERANGE, #EXT-X-MAP fMP4 init, #EXT-X-KEY AES-128)
 *   - Native WebCrypto AES-128-CBC decryption (RFC 8216 IV handling + key caching)
 *   - VOD clip/trim downloading (downloads only segments inside [startTime, endTime])
 *   - LIVE stream recording (polls manifest, deduplicates sequence numbers, streams to writer)
 */

import { resolveRelativeUrl, formatBitrate } from './media-utils.js';
import { downloadSegmentsConcurrent, fetchWithRetry } from './downloader.js';

/**
 * Parses an HLS attribute list like: BANDWIDTH=1280000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
 */
function parseAttributes(attrStr) {
    const attrs = {};
    const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
    let match;
    while ((match = regex.exec(attrStr)) !== null) {
        const key = match[1].toUpperCase();
        attrs[key] = match[3] !== undefined ? match[3] : match[2].trim();
    }
    return attrs;
}

function parseByteRange(rangeStr, prevEnd) {
    if (!rangeStr) return null;
    const [lenStr, offStr] = rangeStr.split('@');
    const length = Number(lenStr);
    if (!Number.isFinite(length) || length <= 0) return null;
    const start = offStr !== undefined ? Number(offStr) : prevEnd;
    if (!Number.isFinite(start) || start < 0) return null;
    return { start, end: start + length - 1, length };
}

function parseHexIv(ivStr) {
    const hex = String(ivStr || '').replace(/^0x/i, '').padStart(32, '0');
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

function sequenceToIv(seqNum) {
    const out = new Uint8Array(16);
    let n = BigInt(Math.max(0, Math.floor(seqNum)));
    for (let i = 15; i >= 0; i--) {
        out[i] = Number(n & 0xffn);
        n >>= 8n;
    }
    return out;
}

/**
 * Parses an HLS master or media playlist.
 */
export function parseHlsManifest(text, manifestUrl) {
    const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map((l) => l.trim());
    if (!lines.some((l) => l.startsWith('#EXTM3U'))) {
        throw new Error('Not a valid HLS (.m3u8) playlist.');
    }

    const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));

    if (isMaster) {
        const variants = [];
        const audioTracks = [];
        const subtitles = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('#EXT-X-MEDIA:')) {
                const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
                const type = (attrs.TYPE || '').toUpperCase();
                if (type === 'AUDIO' && attrs.URI) {
                    audioTracks.push({
                        groupId: attrs['GROUP-ID'] || 'default',
                        name: attrs.NAME || attrs.LANGUAGE || 'Audio Track',
                        lang: attrs.LANGUAGE || '',
                        isDefault: attrs.DEFAULT === 'YES',
                        url: resolveRelativeUrl(manifestUrl, attrs.URI),
                        channels: attrs.CHANNELS || ''
                    });
                } else if (type === 'SUBTITLES' && attrs.URI) {
                    subtitles.push({
                        groupId: attrs['GROUP-ID'] || 'subs',
                        name: attrs.NAME || attrs.LANGUAGE || 'Subtitles',
                        lang: attrs.LANGUAGE || '',
                        isDefault: attrs.DEFAULT === 'YES',
                        url: resolveRelativeUrl(manifestUrl, attrs.URI),
                        ext: 'vtt'
                    });
                }
            } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
                const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
                // Next non-empty, non-comment line is the variant URL
                let nextUrl = '';
                for (let j = i + 1; j < lines.length; j++) {
                    if (lines[j] && !lines[j].startsWith('#')) {
                        nextUrl = resolveRelativeUrl(manifestUrl, lines[j]);
                        i = j;
                        break;
                    }
                }
                if (!nextUrl) continue;

                let width = 0;
                let height = 0;
                if (attrs.RESOLUTION) {
                    const [w, h] = attrs.RESOLUTION.split('x').map(Number);
                    width = w || 0;
                    height = h || 0;
                }
                const bandwidth = Number(attrs.BANDWIDTH) || Number(attrs['AVERAGE-BANDWIDTH']) || 0;
                const fps = attrs['FRAME-RATE'] ? Math.round(Number(attrs['FRAME-RATE'])) : null;
                const codecs = attrs.CODECS || '';

                variants.push({
                    id: `hls-${variants.length}`,
                    url: nextUrl,
                    width,
                    height,
                    fps,
                    bandwidth,
                    bitrateLabel: formatBitrate(bandwidth),
                    codecs,
                    audioGroup: attrs.AUDIO || null,
                    subtitlesGroup: attrs.SUBTITLES || null,
                    label: height ? `${height}p${fps && fps > 30 ? fps : ''}` : (formatBitrate(bandwidth) || `Stream ${variants.length + 1}`)
                });
            }
        }

        // Deduplicate identical URLs and sort best quality first
        const unique = [];
        const seen = new Set();
        for (const v of variants) {
            if (!seen.has(v.url)) {
                seen.add(v.url);
                unique.push(v);
            }
        }
        unique.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

        return {
            type: 'master',
            url: manifestUrl,
            variants: unique,
            audioTracks,
            subtitles
        };
    }

    // Media playlist
    let mediaSequence = 0;
    let targetDuration = 6;
    let playlistType = '';
    let hasEndList = false;
    let currentKey = null;
    let currentMap = null;
    let pendingDuration = 0;
    let pendingRange = null;
    let prevSegEnd = 0;
    let prevMapEnd = 0;
    let elapsed = 0;
    let discontinuity = false;
    const segments = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;

        if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
            mediaSequence = Number(line.split(':')[1]) || 0;
        } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
            targetDuration = Math.max(1, Number(line.split(':')[1]) || 6);
        } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
            playlistType = line.split(':')[1].trim().toUpperCase();
        } else if (line === '#EXT-X-ENDLIST') {
            hasEndList = true;
        } else if (line === '#EXT-X-DISCONTINUITY') {
            discontinuity = true;
        } else if (line.startsWith('#EXT-X-KEY:')) {
            const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
            const method = (attrs.METHOD || 'NONE').toUpperCase();
            const keyFormat = (attrs.KEYFORMAT || 'identity').toLowerCase();
            if (method === 'NONE') {
                currentKey = null;
            } else if (method === 'AES-128' && keyFormat === 'identity' && attrs.URI) {
                currentKey = {
                    method,
                    url: resolveRelativeUrl(manifestUrl, attrs.URI),
                    iv: attrs.IV || null
                };
            } else {
                // SAMPLE-AES / FairPlay / Widevine / non-identity key format
                currentKey = { method, url: attrs.URI ? resolveRelativeUrl(manifestUrl, attrs.URI) : null, unsupported: true };
            }
        } else if (line.startsWith('#EXT-X-MAP:')) {
            const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
            if (attrs.URI) {
                const range = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, prevMapEnd) : null;
                if (range) prevMapEnd = range.end + 1;
                currentMap = {
                    url: resolveRelativeUrl(manifestUrl, attrs.URI),
                    range,
                    key: currentKey ? { ...currentKey } : null
                };
            }
        } else if (line.startsWith('#EXTINF:')) {
            const durPart = line.slice('#EXTINF:'.length).split(',')[0];
            pendingDuration = Number(durPart) || 0;
        } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
            pendingRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length).trim(), prevSegEnd);
            if (pendingRange) prevSegEnd = pendingRange.end + 1;
        } else if (!line.startsWith('#')) {
            const seq = mediaSequence + segments.length;
            const segUrl = resolveRelativeUrl(manifestUrl, line);
            segments.push({
                index: segments.length,
                sequence: seq,
                url: segUrl,
                duration: pendingDuration,
                startTime: elapsed,
                endTime: elapsed + pendingDuration,
                range: pendingRange,
                key: currentKey ? { ...currentKey } : null,
                map: currentMap ? { ...currentMap } : null,
                discontinuity
            });
            elapsed += pendingDuration;
            pendingDuration = 0;
            pendingRange = null;
            discontinuity = false;
        }
    }

    const hasDrm = segments.some((s) => s.key?.unsupported);
    const isFmp4 = !!currentMap || segments.some((s) => /\.(m4s|mp4|cmfv|cmfa)(\?|$)/i.test(s.url));
    const isLive = !hasEndList && playlistType !== 'VOD';

    return {
        type: 'media',
        url: manifestUrl,
        mediaSequence,
        targetDuration,
        totalDuration: elapsed,
        isLive,
        isFmp4,
        hasDrm,
        isEncrypted: segments.some((s) => s.key?.method === 'AES-128'),
        initMap: currentMap,
        segments
    };
}

/**
 * Fetches and parses an HLS manifest URL.
 */
export async function loadHlsManifest(url, signal) {
    const res = await fetchWithRetry(url, { mode: 'cors' }, 2, signal);
    const text = await res.text();
    return parseHlsManifest(text, res.url || url);
}

/**
 * Creates a cached AES-128-CBC decryptor using native WebCrypto API.
 */
function createAesDecryptor(signal) {
    const keyCache = new Map();

    async function getCryptoKey(keyUrl) {
        if (keyCache.has(keyUrl)) return keyCache.get(keyUrl);
        const promise = (async () => {
            const res = await fetchWithRetry(keyUrl, { mode: 'cors' }, 3, signal);
            const rawKey = await res.arrayBuffer();
            if (rawKey.byteLength !== 16) {
                throw new Error(`Invalid AES-128 key length (${rawKey.byteLength} bytes)`);
            }
            return crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
        })();
        keyCache.set(keyUrl, promise);
        return promise;
    }

    return async function decryptSegment(data, keyInfo, sequence) {
        if (!keyInfo || keyInfo.method !== 'AES-128') return data;
        if (!crypto?.subtle) {
            throw new Error('WebCrypto API is required for AES-128 HLS decryption (use HTTPS or localhost).');
        }
        const key = await getCryptoKey(keyInfo.url);
        const iv = keyInfo.iv ? parseHexIv(keyInfo.iv) : sequenceToIv(sequence);
        const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data);
        return new Uint8Array(decrypted);
    };
}

/**
 * Downloads a VOD HLS media playlist concurrently into a StreamWriter.
 * Supports AES-128 decryption, fMP4 init maps, and [startTime, endTime] segment slicing.
 */
export async function downloadHlsVod(mediaPlaylist, writer, options = {}) {
    const {
        concurrency = 4,
        retries = 3,
        signal,
        pauseController,
        startTime = 0,
        endTime = null,
        onProgress
    } = options;

    if (mediaPlaylist.hasDrm) {
        throw new Error('This HLS stream uses DRM / SAMPLE-AES encryption and cannot be downloaded.');
    }

    let segments = mediaPlaylist.segments || [];
    if (startTime > 0 || (endTime !== null && endTime > startTime)) {
        segments = segments.filter((s) => {
            const matchesStart = s.endTime > startTime;
            const matchesEnd = endTime === null || s.startTime < endTime;
            return matchesStart && matchesEnd;
        });
    }

    if (segments.length === 0) {
        throw new Error('No playable segments found in the selected range.');
    }

    const decrypt = createAesDecryptor(signal);

    // Track current #EXT-X-MAP init segment in commit order so mid-stream discontinuities update cleanly
    const initCache = new Map();
    let lastInitKey = '';

    const writeInitMapIfChanged = async (mapInfo) => {
        if (!mapInfo || !mapInfo.url) return;
        const keyStr = `${mapInfo.url}|${mapInfo.range ? `${mapInfo.range.start}-${mapInfo.range.end}` : ''}|${mapInfo.key?.url || ''}`;
        if (keyStr === lastInitKey) return;
        lastInitKey = keyStr;
        let initBytes = initCache.get(keyStr);
        if (!initBytes) {
            const headers = mapInfo.range ? { Range: `bytes=${mapInfo.range.start}-${mapInfo.range.end}` } : {};
            const initRes = await fetchWithRetry(mapInfo.url, { headers, mode: 'cors' }, retries, signal);
            initBytes = new Uint8Array(await initRes.arrayBuffer());
            if (mapInfo.key?.method === 'AES-128') {
                initBytes = await decrypt(initBytes, mapInfo.key, mediaPlaylist.mediaSequence);
            }
            initCache.set(keyStr, initBytes);
        }
        await writer.write(initBytes);
    };

    // Prime initial map before segment workers start (for streams that share a single init header)
    const initialMap = segments[0].map || mediaPlaylist.initMap;
    if (initialMap && initialMap.url) {
        await writeInitMapIfChanged(initialMap);
    }

    const result = await downloadSegmentsConcurrent(segments, {
        concurrency,
        retries,
        signal,
        pauseController,
        transformSegment: async (data, seg) => {
            if (seg.key?.method === 'AES-128') {
                return decrypt(data, seg.key, seg.sequence);
            }
            return data;
        },
        onSegmentReady: async (data, _idx, seg) => {
            if (seg?.map?.url) {
                await writeInitMapIfChanged(seg.map);
            }
            await writer.write(data);
        },
        onProgress
    });

    return {
        ...result,
        isFmp4: mediaPlaylist.isFmp4,
        ext: mediaPlaylist.isFmp4 ? 'mp4' : 'ts',
        duration: segments.reduce((acc, s) => acc + s.duration, 0)
    };
}

/**
 * Records a live HLS stream into a StreamWriter until stopSignal aborts or stream ends.
 */
export async function recordHlsLive(mediaUrl, writer, options = {}) {
    const { signal, onProgress, retries = 3 } = options;
    const seen = new Set();
    let lastInitKey = '';
    let segmentsRecorded = 0;
    let bytesRecorded = 0;
    let elapsedDuration = 0;
    let lastIsFmp4 = false;
    const startedAt = performance.now();
    const decrypt = createAesDecryptor(signal);

    while (!signal?.aborted) {
        const playlist = await loadHlsManifest(mediaUrl, signal);
        if (playlist.type !== 'media') {
            throw new Error('Expected a media playlist URL for live recording.');
        }
        if (playlist.hasDrm) {
            throw new Error('Live stream is DRM-protected and cannot be recorded.');
        }
        lastIsFmp4 = !!playlist.isFmp4;

        const initKey = playlist.initMap?.url
            ? `${playlist.initMap.url}|${playlist.initMap.range ? `${playlist.initMap.range.start}-${playlist.initMap.range.end}` : ''}`
            : '';
        if (initKey && initKey !== lastInitKey) {
            const headers = playlist.initMap.range
                ? { Range: `bytes=${playlist.initMap.range.start}-${playlist.initMap.range.end}` }
                : {};
            const res = await fetchWithRetry(playlist.initMap.url, { headers, mode: 'cors' }, retries, signal);
            let bytes = new Uint8Array(await res.arrayBuffer());
            if (playlist.initMap.key?.method === 'AES-128') {
                bytes = await decrypt(bytes, playlist.initMap.key, playlist.mediaSequence);
            }
            await writer.write(bytes);
            bytesRecorded += bytes.byteLength;
            lastInitKey = initKey;
        }

        for (const seg of playlist.segments) {
            if (signal?.aborted) break;
            const key = `${seg.sequence}|${seg.url}`;
            if (seen.has(key)) continue;
            seen.add(key);

            try {
                const headers = seg.range ? { Range: `bytes=${seg.range.start}-${seg.range.end}` } : {};
                const res = await fetchWithRetry(seg.url, { headers, mode: 'cors' }, retries, signal);
                let data = new Uint8Array(await res.arrayBuffer());
                if (seg.key?.method === 'AES-128') {
                    data = await decrypt(data, seg.key, seg.sequence);
                }
                await writer.write(data);
                segmentsRecorded++;
                bytesRecorded += data.byteLength;
                elapsedDuration += seg.duration;

                const wallSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
                onProgress?.({
                    segmentsRecorded,
                    bytesRecorded,
                    elapsedDuration,
                    wallSec,
                    speed: bytesRecorded / wallSec,
                    isFmp4: playlist.isFmp4
                });
            } catch (err) {
                if (err?.name === 'AbortError') break;
                // Skip transient single dropped live chunk rather than aborting recording
            }
        }

        // Prevent unbounded Set growth on multi-hour recordings
        if (seen.size > 4000) {
            const recent = Array.from(seen).slice(-1500);
            seen.clear();
            recent.forEach((k) => seen.add(k));
        }

        if (!playlist.isLive) break;

        const waitMs = Math.max(1500, Math.min(playlist.targetDuration * 700, 6000));
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, waitMs);
            signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                resolve();
            }, { once: true });
        });
    }

    return {
        segmentsRecorded,
        bytesRecorded,
        elapsedDuration,
        isFmp4: lastIsFmp4,
        ext: lastIsFmp4 ? 'mp4' : 'ts'
    };
}
