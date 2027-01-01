/**
 * Pure-JS DASH (.mpd) Engine
 * Supports:
 *   - MPD XML parsing (AdaptationSets, Representations, video / audio / subtitle tracks)
 *   - SegmentTemplate ($RepresentationID$, $Number$, $Number%05d$, $Time$, $Bandwidth$)
 *   - SegmentTimeline (<S t d r/> including repeat counts)
 *   - SegmentList & SegmentBase (byte-range single-file fMP4)
 *   - VOD clip/trim segment filtering
 *   - Concurrent segment downloading into StreamWriter
 */

import { resolveRelativeUrl, formatBitrate } from './media-utils.js';
import { downloadSegmentsConcurrent, fetchWithRetry } from './downloader.js';

export function parseIsoDuration(str) {
    if (!str) return 0;
    const match = String(str).match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/i);
    if (!match) return 0;
    const days = Number(match[1]) || 0;
    const hours = Number(match[2]) || 0;
    const mins = Number(match[3]) || 0;
    const secs = Number(match[4]) || 0;
    return days * 86400 + hours * 3600 + mins * 60 + secs;
}

function getDirectChildren(el, localName) {
    const out = [];
    if (!el || !el.childNodes) return out;
    for (const node of el.childNodes) {
        if (node.nodeType === 1 && node.localName === localName) {
            out.push(node);
        }
    }
    return out;
}

function getFirstChild(el, localName) {
    return getDirectChildren(el, localName)[0] || null;
}

function getBaseUrl(el, parentBase) {
    const baseNode = getFirstChild(el, 'BaseURL');
    if (!baseNode || !baseNode.textContent) return parentBase;
    return resolveRelativeUrl(parentBase, baseNode.textContent.trim());
}

function expandTemplate(template, vars) {
    return String(template || '').replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0?(\d+)d)?\$/g, (_, key, width) => {
        const val = vars[key];
        if (val === undefined || val === null) return '';
        const str = String(val);
        if (width && /^\d+$/.test(str)) {
            return str.padStart(Number(width), '0');
        }
        return str;
    }).replace(/\$\$/g, '$');
}

function parseByteRangeString(str) {
    if (!str) return null;
    const [s, e] = String(str).split('-').map(Number);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
    return { start: s, end: e };
}

function parseFps(frameRateStr) {
    if (!frameRateStr) return null;
    if (frameRateStr.includes('/')) {
        const [num, den] = frameRateStr.split('/').map(Number);
        if (den > 0) return Math.round(num / den);
    }
    const n = Number(frameRateStr);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function buildSegmentsForRepresentation({ rep, adapt, periodDuration, baseUrl }) {
    const id = rep.getAttribute('id') || '';
    const bandwidth = Number(rep.getAttribute('bandwidth')) || 0;
    const varsBase = { RepresentationID: id, Bandwidth: bandwidth };

    const segTemplate = getFirstChild(rep, 'SegmentTemplate') || getFirstChild(adapt, 'SegmentTemplate');
    const segList = getFirstChild(rep, 'SegmentList') || getFirstChild(adapt, 'SegmentList');
    const segBase = getFirstChild(rep, 'SegmentBase') || getFirstChild(adapt, 'SegmentBase');

    let initUrl = null;
    let initRange = null;
    const segments = [];

    if (segTemplate) {
        const timescale = Number(segTemplate.getAttribute('timescale')) || 1;
        const startNumber = segTemplate.hasAttribute('startNumber')
            ? Number(segTemplate.getAttribute('startNumber'))
            : 1;
        const initTpl = segTemplate.getAttribute('initialization');
        const mediaTpl = segTemplate.getAttribute('media');
        const durationAttr = Number(segTemplate.getAttribute('duration')) || 0;

        if (initTpl) {
            initUrl = resolveRelativeUrl(baseUrl, expandTemplate(initTpl, varsBase));
        } else {
            const initEl = getFirstChild(segTemplate, 'Initialization');
            if (initEl?.getAttribute('sourceURL')) {
                initUrl = resolveRelativeUrl(baseUrl, expandTemplate(initEl.getAttribute('sourceURL'), varsBase));
            }
            if (initEl?.getAttribute('range')) {
                initRange = parseByteRangeString(initEl.getAttribute('range'));
                if (!initUrl) initUrl = baseUrl;
            }
        }

        const timeline = getFirstChild(segTemplate, 'SegmentTimeline');
        if (timeline && mediaTpl) {
            const sNodes = getDirectChildren(timeline, 'S');
            let currentTime = 0;
            let segNumber = startNumber;
            const totalTicks = periodDuration > 0 ? Math.round(periodDuration * timescale) : 0;

            for (let idx = 0; idx < sNodes.length; idx++) {
                const s = sNodes[idx];
                if (s.hasAttribute('t')) {
                    currentTime = Number(s.getAttribute('t')) || 0;
                }
                const d = Number(s.getAttribute('d')) || 0;
                if (d <= 0) continue;

                let r = s.hasAttribute('r') ? Number(s.getAttribute('r')) : 0;
                if (r < 0) {
                    const nextS = sNodes[idx + 1];
                    const endTick = nextS?.hasAttribute('t') ? Number(nextS.getAttribute('t')) : totalTicks;
                    r = endTick > currentTime ? Math.ceil((endTick - currentTime) / d) - 1 : 0;
                }

                const repeatCount = Math.min(r + 1, 20_000);
                for (let k = 0; k < repeatCount; k++) {
                    const url = resolveRelativeUrl(baseUrl, expandTemplate(mediaTpl, {
                        ...varsBase,
                        Number: segNumber,
                        Time: currentTime
                    }));
                    const startSec = currentTime / timescale;
                    const durSec = d / timescale;
                    segments.push({
                        index: segments.length,
                        url,
                        startTime: startSec,
                        endTime: startSec + durSec,
                        duration: durSec,
                        range: null
                    });
                    currentTime += d;
                    segNumber++;
                }
            }
        } else if (durationAttr > 0 && mediaTpl && periodDuration > 0) {
            const segDurSec = durationAttr / timescale;
            const count = Math.min(Math.ceil(periodDuration / segDurSec), 20_000);
            for (let i = 0; i < count; i++) {
                const num = startNumber + i;
                const url = resolveRelativeUrl(baseUrl, expandTemplate(mediaTpl, {
                    ...varsBase,
                    Number: num,
                    Time: i * durationAttr
                }));
                segments.push({
                    index: i,
                    url,
                    startTime: i * segDurSec,
                    endTime: (i + 1) * segDurSec,
                    duration: segDurSec,
                    range: null
                });
            }
        }
    } else if (segList) {
        const timescale = Number(segList.getAttribute('timescale')) || 1;
        const durAttr = Number(segList.getAttribute('duration')) || 0;
        const segDurSec = durAttr > 0 ? durAttr / timescale : 0;

        const initEl = getFirstChild(segList, 'Initialization');
        if (initEl) {
            const src = initEl.getAttribute('sourceURL');
            initUrl = src ? resolveRelativeUrl(baseUrl, src) : baseUrl;
            initRange = parseByteRangeString(initEl.getAttribute('range'));
        }

        const segUrls = getDirectChildren(segList, 'SegmentURL');
        segUrls.forEach((el, idx) => {
            const mediaAttr = el.getAttribute('media');
            const url = mediaAttr ? resolveRelativeUrl(baseUrl, mediaAttr) : baseUrl;
            const range = parseByteRangeString(el.getAttribute('mediaRange'));
            segments.push({
                index: idx,
                url,
                startTime: idx * segDurSec,
                endTime: (idx + 1) * segDurSec,
                duration: segDurSec,
                range
            });
        });
    } else if (segBase) {
        // Single file addressed via BaseURL (optional initialization byte range)
        const initEl = getFirstChild(segBase, 'Initialization');
        if (initEl?.getAttribute('range')) {
            // Note: for single-file SegmentBase, downloading full file directly is cleaner & safer
        }
        segments.push({
            index: 0,
            url: baseUrl,
            startTime: 0,
            endTime: periodDuration || 0,
            duration: periodDuration || 0,
            range: null,
            singleFile: true
        });
    } else {
        segments.push({
            index: 0,
            url: baseUrl,
            startTime: 0,
            endTime: periodDuration || 0,
            duration: periodDuration || 0,
            range: null,
            singleFile: true
        });
    }

    return {
        init: initUrl ? { url: initUrl, range: initRange } : null,
        segments
    };
}

/**
 * Parses a DASH (.mpd) XML manifest.
 */
export function parseDashManifest(xmlText, manifestUrl) {
    if (typeof DOMParser === 'undefined') {
        throw new Error('DOMParser is not available in this environment.');
    }
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    const parseErr = doc.querySelector('parsererror');
    if (parseErr) {
        throw new Error('Invalid DASH (.mpd) XML manifest.');
    }

    const mpd = doc.documentElement;
    if (!mpd || mpd.localName !== 'MPD') {
        throw new Error('Not a valid DASH (.mpd) manifest.');
    }

    const isLive = (mpd.getAttribute('type') || 'static').toLowerCase() === 'dynamic';
    const totalDuration = parseIsoDuration(mpd.getAttribute('mediaPresentationDuration'));
    const mpdBaseUrl = getBaseUrl(mpd, manifestUrl);
    const isDrmProtectionNode = (el) => {
        const scheme = (el.getAttribute('schemeIdUri') || '').toLowerCase();
        // Match Widevine, PlayReady, FairPlay, or CENC protection schemes
        return scheme.includes('edef8ba9-79d6-4ace-a3c8-27dcd51d21ed') ||
            scheme.includes('9a04f079-9840-4286-ab92-e65be0885f95') ||
            scheme.includes('94ce86fb-07ff-4f43-adb8-93d2fa968ca2') ||
            scheme.includes('mp4protection');
    };
    const elementHasDrm = (el) => getDirectChildren(el, 'ContentProtection').some(isDrmProtectionNode);

    const videoTracks = [];
    const audioTracks = [];
    const subtitles = [];

    const periods = getDirectChildren(mpd, 'Period');
    if (periods.length === 0) throw new Error('No <Period> found in DASH manifest.');

    // Prefer the longest content period when multi-period MPDs start with a short bumper/ad
    let period = periods[0];
    if (periods.length > 1) {
        let bestDur = parseIsoDuration(period.getAttribute('duration'));
        for (let p = 1; p < periods.length; p++) {
            const d = parseIsoDuration(periods[p].getAttribute('duration'));
            if (d > bestDur) {
                bestDur = d;
                period = periods[p];
            }
        }
    }

    const periodDuration = parseIsoDuration(period.getAttribute('duration')) || totalDuration;
    const periodBaseUrl = getBaseUrl(period, mpdBaseUrl);

    for (const adapt of getDirectChildren(period, 'AdaptationSet')) {
        const adaptBaseUrl = getBaseUrl(adapt, periodBaseUrl);
        const adaptHasDrm = elementHasDrm(adapt);
        const contentType = (adapt.getAttribute('contentType') || '').toLowerCase();
        const adaptMime = (adapt.getAttribute('mimeType') || '').toLowerCase();
        const lang = adapt.getAttribute('lang') || '';
        const adaptFps = adapt.getAttribute('frameRate');
        const adaptCodecs = adapt.getAttribute('codecs') || '';

        const isVideo = contentType === 'video' || adaptMime.startsWith('video/');
        const isAudio = contentType === 'audio' || adaptMime.startsWith('audio/');
        const isText = contentType === 'text' || adaptMime.includes('vtt') || adaptMime.includes('ttml');

        for (const rep of getDirectChildren(adapt, 'Representation')) {
            const repHasDrm = adaptHasDrm || elementHasDrm(rep);
            const repMime = (rep.getAttribute('mimeType') || adaptMime).toLowerCase();
            const repBaseUrl = getBaseUrl(rep, adaptBaseUrl);
            const id = rep.getAttribute('id') || `${videoTracks.length + audioTracks.length}`;
            const bandwidth = Number(rep.getAttribute('bandwidth')) || 0;
            const width = Number(rep.getAttribute('width')) || Number(adapt.getAttribute('width')) || 0;
            const height = Number(rep.getAttribute('height')) || Number(adapt.getAttribute('height')) || 0;
            const codecs = rep.getAttribute('codecs') || adaptCodecs;
            const fps = parseFps(rep.getAttribute('frameRate') || adaptFps);
            const ext = repMime.includes('webm') ? 'webm' : (isAudio || repMime.startsWith('audio/') ? 'm4a' : 'mp4');

            const { init, segments } = buildSegmentsForRepresentation({
                rep,
                adapt,
                periodDuration,
                baseUrl: repBaseUrl
            });

            if (isVideo || repMime.startsWith('video/') || (height > 0 && !isAudio && !isText)) {
                videoTracks.push({
                    id: `dash-v-${id}`,
                    kind: 'video',
                    width,
                    height,
                    fps,
                    bandwidth,
                    bitrateLabel: formatBitrate(bandwidth),
                    codecs,
                    mimeType: repMime || 'video/mp4',
                    ext,
                    hasDrm: repHasDrm,
                    init,
                    segments,
                    filesize: periodDuration > 0 && bandwidth > 0 ? Math.round((bandwidth / 8) * periodDuration) : 0,
                    label: `${height ? `${height}p${fps && fps > 30 ? fps : ''}` : (formatBitrate(bandwidth) || id)}${repHasDrm ? ' (DRM)' : ''}`
                });
            } else if (isAudio || repMime.startsWith('audio/')) {
                audioTracks.push({
                    id: `dash-a-${id}`,
                    kind: 'audio',
                    lang,
                    bandwidth,
                    bitrateLabel: formatBitrate(bandwidth),
                    codecs,
                    mimeType: repMime || 'audio/mp4',
                    ext: repMime.includes('webm') ? 'webm' : 'm4a',
                    hasDrm: repHasDrm,
                    init,
                    segments,
                    filesize: periodDuration > 0 && bandwidth > 0 ? Math.round((bandwidth / 8) * periodDuration) : 0,
                    label: `${lang ? lang.toUpperCase() + ' • ' : ''}${formatBitrate(bandwidth) || 'Audio'}${repHasDrm ? ' (DRM)' : ''}`
                });
            } else if (isText) {
                subtitles.push({
                    id: `dash-t-${id}`,
                    lang: lang || 'und',
                    name: lang ? lang.toUpperCase() : 'Subtitles',
                    mimeType: repMime,
                    ext: repMime.includes('vtt') ? 'vtt' : 'xml',
                    url: repBaseUrl
                });
            }
        }
    }

    // Put non-DRM tracks ahead of DRM tracks when sorting by resolution/bitrate
    videoTracks.sort((a, b) => (Number(a.hasDrm) - Number(b.hasDrm)) || (b.height - a.height) || (b.bandwidth - a.bandwidth));
    audioTracks.sort((a, b) => (Number(a.hasDrm) - Number(b.hasDrm)) || (b.bandwidth - a.bandwidth));

    const hasDrm = videoTracks.length > 0
        ? videoTracks.every((t) => t.hasDrm)
        : (audioTracks.length > 0 && audioTracks.every((t) => t.hasDrm));

    return {
        type: 'dash',
        url: manifestUrl,
        isLive,
        hasDrm,
        periodCount: periods.length,
        totalDuration: periodDuration,
        videoTracks,
        audioTracks,
        subtitles
    };
}

export async function loadDashManifest(url, signal) {
    const res = await fetchWithRetry(url, { mode: 'cors' }, 2, signal);
    const text = await res.text();
    return parseDashManifest(text, res.url || url);
}

/**
 * Downloads a DASH Representation (video or audio) into a StreamWriter.
 */
export async function downloadDashTrack(track, writer, options = {}) {
    const {
        concurrency = 4,
        retries = 3,
        signal,
        pauseController,
        startTime = 0,
        endTime = null,
        onProgress
    } = options;

    if (track.hasDrm) {
        throw new Error('This DASH track is DRM-protected and cannot be downloaded.');
    }

    let segments = track.segments || [];
    const isSingle = segments.length === 1 && segments[0].singleFile;

    if (!isSingle && (startTime > 0 || (endTime !== null && endTime > startTime))) {
        segments = segments.filter((s) => {
            const matchesStart = s.endTime > startTime;
            const matchesEnd = endTime === null || s.startTime < endTime;
            return matchesStart && matchesEnd;
        });
    }

    if (segments.length === 0) {
        throw new Error('No segments found for the selected DASH track/range.');
    }

    // Write fMP4 init segment first (if separate)
    if (!isSingle && track.init && track.init.url) {
        const headers = track.init.range
            ? { Range: `bytes=${track.init.range.start}-${track.init.range.end}` }
            : {};
        const initRes = await fetchWithRetry(track.init.url, { headers, mode: 'cors' }, retries, signal);
        const initBytes = new Uint8Array(await initRes.arrayBuffer());
        await writer.write(initBytes);
    }

    const result = await downloadSegmentsConcurrent(segments, {
        concurrency: isSingle ? 1 : concurrency,
        retries,
        signal,
        pauseController,
        onSegmentReady: async (data) => {
            await writer.write(data);
        },
        onProgress
    });

    return {
        ...result,
        ext: track.ext || 'mp4',
        mimeType: track.mimeType
    };
}
