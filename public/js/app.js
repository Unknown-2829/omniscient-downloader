/**
 * Omniscient Downloader v2 — Main Application Controller
 * Offline-First + Online Smart Hybrid Architecture
 */

import { icon } from './icons.js';
import { classifyUrl, classifyLocalFile, splitBatchUrls } from './engine/classifier.js';
import { createStreamWriter, clearTempOpfsFiles, getStorageEstimate, triggerBlobDownload } from './engine/storage.js';
import { downloadDirectStream } from './engine/downloader.js';
import { loadHlsManifest, downloadHlsVod, recordHlsLive } from './engine/hls-engine.js';
import { downloadDashTrack } from './engine/dash-engine.js';
import {
    getFfmpegSettings,
    saveFfmpegSettings,
    convertMedia,
    muxVideoAndAudio
} from './engine/ffmpeg-engine.js';
import { createQueueManager } from './engine/queue-manager.js';
import {
    getBridgeSettings,
    saveBridgeSettings,
    checkBridgeHealth,
    smartInspectUrl,
    tryBridgeDirectResolve,
    buildBridgeStreamUrl,
    buildBridgeSubtitleUrl,
    isPlaylistUrl,
    fetchBridgePlaylist
} from './engine/smart-router.js';
import { getHistory, addHistoryEntry, removeHistoryEntry, clearHistory, exportHistoryJson } from './engine/history.js';
import {
    escapeHtml,
    sanitizeFilename,
    ensureExtension,
    formatTime,
    parseTimecode,
    formatBytes,
    formatSpeed,
    formatEta,
    vttToSrt,
    srtToVtt,
    extractLocalAudioToWav,
    probeLocalMediaMetadata
} from './engine/media-utils.js';
import { showToast } from './ui/toast.js';
import { openModal, closeModal, bindModalClose } from './ui/modal.js';
import { drawSparkline } from './ui/sparkline.js';
import { applyAmbientTintFromUrl, resetAmbientTint } from './ui/ambient.js';

const $ = (id) => document.getElementById(id);

const state = {
    activeTab: 'fetch',
    bridgeHealth: { online: false, base: '' },
    inspected: null,
    outputKind: 'video', // 'video' | 'audio'
    selectedVariantIdx: 0,
    convertFile: null,
    convertMeta: null,
    convertObjectUrl: null,
    liveAbort: null,
    liveRecording: false,
    previewPlaying: false,
    pendingCdnAction: null,
    inlineJobId: null,
    latestJobs: [],
    liveElapsedText: '00:00',
    liveBytesText: '0 MB',
    advancedOpen: false
};

const LANG_PRIORITY = ['en', 'hi', 'es', 'fr', 'de', 'pt', 'ar', 'ja', 'ko', 'zh', 'ru', 'it', 'tr', 'id', 'bn', 'ur'];
const langDisplayNames = (() => {
    try {
        return new Intl.DisplayNames(['en'], { type: 'language' });
    } catch {
        return null;
    }
})();

function formatSubtitleLabel(sub) {
    const rawLang = String(sub.lang || '').trim();
    const baseCode = rawLang.split(/[-_]/)[0].toLowerCase();
    let readable = rawLang;
    if (langDisplayNames && baseCode) {
        try {
            readable = langDisplayNames.of(rawLang) || langDisplayNames.of(baseCode) || rawLang;
        } catch {
            readable = rawLang;
        }
    }
    const isAuto = /auto/i.test(sub.name || '');
    return `${readable}${isAuto ? ' · Auto' : ''}`;
}

function sortSubtitlesSmart(list = []) {
    return [...list].sort((a, b) => {
        const aAuto = /auto/i.test(a.name || '') ? 1 : 0;
        const bAuto = /auto/i.test(b.name || '') ? 1 : 0;
        if (aAuto !== bAuto) return aAuto - bAuto;
        const aBase = String(a.lang || '').split(/[-_]/)[0].toLowerCase();
        const bBase = String(b.lang || '').split(/[-_]/)[0].toLowerCase();
        const ai = LANG_PRIORITY.indexOf(aBase);
        const bi = LANG_PRIORITY.indexOf(bBase);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return String(a.lang || '').localeCompare(String(b.lang || ''));
    });
}

function updateAdvancedToggleUi() {
    const item = state.inspected;
    const wrap = $('advancedOptionsWrap');
    const btn = $('advancedToggleBtn');
    const panel = $('advancedPanel');
    const summary = $('advancedSummary');
    if (!wrap || !btn || !panel || !summary) return;

    const canTrim = item && !item.isLive;
    const subCount = Array.isArray(item?.subtitles) ? item.subtitles.length : 0;

    if (!canTrim && subCount === 0) {
        wrap.classList.add('hidden');
        return;
    }
    wrap.classList.remove('hidden');
    btn.setAttribute('aria-expanded', String(state.advancedOpen));
    panel.classList.toggle('hidden', !state.advancedOpen);

    const startVal = $('trimStart').value.trim();
    const endVal = $('trimEnd').value.trim();
    const hasTrim = !!(startVal || endVal);
    btn.classList.toggle('has-active-trim', hasTrim);

    const parts = [];
    if (hasTrim) {
        parts.push(`Trim: ${startVal || '00:00'}–${endVal || 'End'}`);
    } else if (canTrim) {
        parts.push('Trim');
    }
    if (subCount > 0) {
        parts.push(`${subCount} subtitle${subCount === 1 ? '' : 's'}`);
    }
    summary.textContent = parts.length ? `· ${parts.join(' · ')}` : '';
}

const MAX_CONVERT_REF_BYTES = 300 * 1024 * 1024;

function updateActivityBar() {
    const bar = $('activityBar');
    const text = $('activityText');
    const actionBtn = $('activityActionBtn');
    if (!bar) return;

    if (state.liveRecording && state.activeTab !== 'live') {
        bar.className = 'activity-bar is-live';
        text.textContent = `Recording live • ${state.liveElapsedText} • ${state.liveBytesText}`;
        actionBtn.textContent = 'Stop';
        actionBtn.classList.remove('hidden');
        return;
    }

    const activeJobs = state.latestJobs.filter((j) => j.status === 'running' || j.status === 'paused' || j.status === 'queued');
    if (activeJobs.length > 0 && state.activeTab !== 'queue') {
        const primary = activeJobs.find((j) => j.status === 'running') || activeJobs[0];
        const pct = primary.percent !== null && primary.percent !== undefined ? ` ${Math.round(primary.percent)}%` : '';
        const spd = primary.speed > 0 ? ` • ${formatSpeed(primary.speed)}` : '';
        const more = activeJobs.length > 1 ? ` (+${activeJobs.length - 1})` : '';
        bar.className = 'activity-bar is-download';
        text.textContent = `${primary.title}${pct}${spd}${more}`;
        actionBtn.classList.add('hidden');
        return;
    }

    bar.className = 'activity-bar hidden';
}

function updateInlineDownloadBox() {
    const box = $('inlineDownloadBox');
    if (!box) return;
    if (!state.inlineJobId) {
        box.classList.add('hidden');
        return;
    }
    const job = state.latestJobs.find((j) => j.id === state.inlineJobId);
    if (!job) {
        box.classList.add('hidden');
        return;
    }
    box.classList.remove('hidden');
    const indeterminate = job.status === 'running' && (job.percent === null || job.percent === undefined);
    const pct = indeterminate ? 40 : Math.max(0, Math.min(100, job.percent || 0));
    $('inlineDownloadStage').textContent = job.status === 'completed'
        ? 'Download complete!'
        : (job.status === 'error' ? (job.error || 'Download failed') : (job.stage || 'Working…'));
    const fill = $('inlineDownloadFill');
    fill.className = `progress-bar-fill${indeterminate ? ' indeterminate' : ''}${job.status === 'completed' ? ' completed' : ''}`;
    fill.style.width = `${pct}%`;
    $('inlineDownloadPercent').textContent = indeterminate ? 'LIVE' : `${Math.round(pct)}%`;
    const meta = [];
    if (job.downloaded > 0) meta.push(job.totalBytes > 0 ? `${formatBytes(job.downloaded)} / ${formatBytes(job.totalBytes)}` : formatBytes(job.downloaded));
    if (job.speed > 0 && job.status === 'running') meta.push(formatSpeed(job.speed));
    if (job.eta && job.status === 'running') meta.push(`ETA ${formatEta(job.eta)}`);
    $('inlineDownloadMeta').textContent = meta.join(' • ') || (job.outputFilename || '');
    $('inlineCancelBtn').classList.toggle('hidden', !(job.status === 'running' || job.status === 'paused' || job.status === 'queued'));
    $('inlineConvertBtn').classList.toggle('hidden', !(job.status === 'completed' && job.hasOutputFile));
}

function sendBlobToConvert(blob, filename) {
    if (!blob) return;
    const cleanName = sanitizeFilename(filename || blob.name || 'download.mp4');
    // Always re-wrap with clean display filename (OPFS temp File.name includes an internal UUID prefix)
    const file = new File([blob], cleanName, { type: blob.type || 'video/mp4' });
    switchTab('convert');
    loadConvertFile(file);
    showToast('Loaded in Convert — pick a format or trim range.', 'info', 3000);
}

const queue = createQueueManager({
    maxConcurrent: getBridgeSettings().maxConcurrentJobs || 2,
    onChange: renderQueue
});

/* ======================== ICON HYDRATION ======================== */
function hydrateIcons(root = document) {
    root.querySelectorAll('[data-icon]').forEach((el) => {
        const name = el.getAttribute('data-icon');
        const size = Number(el.getAttribute('data-icon-size')) || 18;
        el.innerHTML = icon(name, size);
    });
}

/* ======================== TABS ======================== */
function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.mode-tab').forEach((btn) => {
        const active = btn.dataset.tab === tabName;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
        panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    });
    updateActivityBar();
}

/* ======================== ENGINE STATUS ======================== */
async function refreshBridgeHealth(customUrl = null) {
    const pill = $('engineStatusPill');
    const text = $('engineStatusText');
    pill.className = 'status-pill is-checking';
    text.textContent = 'Detecting engine…';

    const health = await checkBridgeHealth(customUrl);
    state.bridgeHealth = health;
    const settings = getBridgeSettings();

    if (settings.routingMode === 'offline-only') {
        pill.className = 'status-pill is-offline';
        text.textContent = 'Device Only';
        pill.title = 'Running locally on your device.';
    } else if (health.online) {
        pill.className = 'status-pill is-hybrid';
        text.textContent = 'Ready';
        pill.title = 'All platforms and local conversion are ready.';
    } else {
        pill.className = 'status-pill is-offline';
        text.textContent = 'Local Mode';
        pill.title = 'Direct links, streams & file conversion ready. Connect a server in Settings for YouTube & social sites.';
    }
    return health;
}

/* ======================== LIVE INPUT CLASSIFIER ======================== */
function updateInputChip() {
    const val = $('urlInput').value.trim();
    const chip = $('inputDetectChip');
    const clearBtn = $('clearUrlBtn');
    const pasteBtn = $('pasteUrlBtn');

    clearBtn.classList.toggle('hidden', !val);
    pasteBtn.classList.toggle('hidden', !!val);

    if (!val) {
        chip.classList.add('hidden');
        return;
    }

    const info = classifyUrl(val);
    if (!info.valid) {
        chip.classList.add('hidden');
        return;
    }

    chip.classList.remove('hidden', 'offline', 'bridge', 'live');
    if (info.kind === 'hls') {
        chip.textContent = 'HLS';
        chip.classList.add('offline');
    } else if (info.kind === 'dash') {
        chip.textContent = 'DASH';
        chip.classList.add('offline');
    } else if (info.kind === 'direct-video' || info.kind === 'direct-audio') {
        chip.textContent = info.ext.toUpperCase();
        chip.classList.add('offline');
    } else if (info.kind === 'platform') {
        chip.textContent = info.platform?.name || 'BRIDGE';
        chip.classList.add('bridge');
    } else {
        chip.textContent = 'AUTO';
    }
}

/* ======================== FETCH / ANALYZE ======================== */
function setFetchLoading(visible, message = 'Detecting best engine…') {
    $('fetchLoading').classList.toggle('hidden', !visible);
    $('fetchLoadingText').textContent = message;
    $('fetchBtn').disabled = visible;
}

function showFetchError(msg) {
    $('fetchErrorText').textContent = msg;
    $('fetchError').classList.remove('hidden');
    $('fetchLoading').classList.add('hidden');
    $('resultCard').classList.add('hidden');
}

function hideFetchError() {
    $('fetchError').classList.add('hidden');
}

async function handleAnalyze(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url) return;

    // Auto-route pasted multi-link lists straight into the Queue!
    const multiUrls = splitBatchUrls(url);
    if (multiUrls.length > 1) {
        $('batchUrlsInput').value = multiUrls.join('\n');
        $('urlInput').value = '';
        updateInputChip();
        switchTab('queue');
        enqueueBatchUrls();
        return;
    }

    // Auto-route playlist links straight to the Queue when backend is connected
    if (isPlaylistUrl(url) && state.bridgeHealth?.online && getBridgeSettings().routingMode !== 'offline-only') {
        hideFetchError();
        stopInlinePreview();
        $('resultCard').classList.add('hidden');
        setFetchLoading(true, 'Loading playlist entries…');
        try {
            const pl = await fetchBridgePlaylist(state.bridgeHealth.base, url);
            setFetchLoading(false);
            if (!Array.isArray(pl.entries) || pl.entries.length === 0) {
                showFetchError('No downloadable items were found in this playlist.');
                return;
            }
            $('batchUrlsInput').value = pl.entries.map((e) => e.url).join('\n');
            $('urlInput').value = '';
            updateInputChip();
            switchTab('queue');
            enqueueBatchUrls();
            if (pl.truncated) {
                showToast(`Loaded first ${pl.entries.length} items from "${pl.title}".`, 'info', 4000);
            }
            return;
        } catch (err) {
            setFetchLoading(false);
            showFetchError(err?.message || 'Failed to load playlist.');
            return;
        }
    }

    state.inlineJobId = null;
    state.advancedOpen = false;
    $('trimStart').value = '';
    $('trimEnd').value = '';
    updateInlineDownloadBox();
    hideFetchError();
    stopInlinePreview();
    $('resultCard').classList.add('hidden');
    setFetchLoading(true, 'Checking your link…');

    try {
        const result = await smartInspectUrl(url, { bridgeHealth: state.bridgeHealth });
        state.inspected = result;
        state.outputKind = result.kind === 'direct-audio' ? 'audio' : 'video';
        state.selectedVariantIdx = 0;

        renderResultCard();
        setFetchLoading(false);
        $('resultCard').classList.remove('hidden');
        $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });

        if (result.engine === 'offline') {
            showToast('Link ready — downloads directly to your device.', 'success', 2600);
        }
    } catch (err) {
        setFetchLoading(false);
        showFetchError(err?.message || 'Failed to analyze link.');
    }
}

function stopInlinePreview() {
    const vid = $('resultVideo');
    if (vid) {
        vid.pause();
        vid.removeAttribute('src');
        vid.load();
        vid.classList.add('hidden');
    }
    state.previewPlaying = false;
}

function renderResultCard() {
    const item = state.inspected;
    if (!item) return;

    // Thumbnail & ambient orb tint
    const thumb = $('resultThumb');
    const placeholder = $('previewPlaceholder');
    resetAmbientTint();
    if (item.thumbnail) {
        thumb.onerror = () => {
            thumb.classList.add('hidden');
            placeholder.classList.remove('hidden');
        };
        thumb.src = item.thumbnail;
        thumb.classList.remove('hidden');
        placeholder.classList.add('hidden');
        applyAmbientTintFromUrl(item.thumbnail);
    } else {
        thumb.classList.add('hidden');
        placeholder.classList.remove('hidden');
        $('previewPlaceholderText').textContent = item.kind === 'direct-audio'
            ? 'Direct Audio Ready'
            : (item.isLive ? 'Live Stream Ready' : 'Stream Ready');
    }

    $('resultEngineBadge').textContent = item.engine === 'offline'
        ? 'DIRECT'
        : (item.extractor ? item.extractor.toUpperCase() : 'READY');
    const durBadge = $('resultDurationBadge');
    if (item.isLive) {
        durBadge.textContent = 'LIVE';
        durBadge.style.background = 'rgba(255,42,95,0.88)';
        durBadge.classList.remove('hidden');
    } else if (item.duration > 0) {
        durBadge.textContent = formatTime(item.duration);
        durBadge.style.background = '';
        durBadge.classList.remove('hidden');
    } else {
        durBadge.classList.add('hidden');
    }

    $('resultTitle').textContent = item.title || 'Media';

    // Meta row
    const metaParts = [];
    if (item.uploader) metaParts.push(`<span class="meta-pill">${escapeHtml(item.uploader)}</span>`);
    if (item.duration > 0) metaParts.push(`<span class="meta-pill">${icon('clock', 13)} ${formatTime(item.duration)}</span>`);
    if (item.contentLength > 0) metaParts.push(`<span class="meta-pill">${formatBytes(item.contentLength)}</span>`);
    if (item.isEncrypted) metaParts.push(`<span class="meta-pill">${icon('lock', 13)} Encrypted</span>`);
    if (item.hasDrm) metaParts.push(`<span class="meta-pill" style="color:var(--danger);">${icon('alert', 13)} Protected</span>`);
    if (item.engine === 'offline') metaParts.push(`<span class="meta-pill" style="color:var(--success);">${icon('shield', 13)} Direct &amp; Private</span>`);
    $('resultMetaRow').innerHTML = metaParts.join('');

    // Sub-mode buttons
    document.querySelectorAll('.sub-mode-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.outputKind === state.outputKind);
    });

    // Live button (works for offline HLS and connected backend live streams)
    $('sendToLiveBtn').classList.toggle('hidden', !item.isLive);
    $('togglePreviewBtn').classList.toggle('hidden', !((item.kind === 'direct-video' || item.kind === 'direct-audio') && item.previewUrl));
    $('trimSection').classList.toggle('hidden', !!item.isLive);

    // Output container options
    const containerSel = $('outputContainerSelect');
    if (state.outputKind === 'audio') {
        containerSel.innerHTML = `
            <option value="mp3">MP3 Audio</option>
            <option value="m4a">M4A (AAC)</option>
            <option value="opus">OPUS Audio</option>
            <option value="wav">WAV (Lossless PCM)</option>
            ${item.engine === 'offline' && item.kind === 'direct-audio' ? '<option value="original" selected>Original Audio</option>' : ''}
        `;
        $('audioBitrateField').classList.remove('hidden');
    } else {
        containerSel.innerHTML = `
            <option value="original">Best (Fastest)</option>
            <option value="mp4">MP4 Video</option>
            <option value="mkv">MKV Video</option>
            <option value="webm">WebM Video</option>
        `;
        $('audioBitrateField').classList.add('hidden');
    }

    // DASH separate audio selector
    const dashAudioField = $('dashAudioField');
    const dashAudioSel = $('dashAudioSelect');
    if (item.kind === 'dash' && state.outputKind === 'video' && item.audioTracks?.length > 0) {
        dashAudioSel.innerHTML = item.audioTracks
            .map((a, i) => `<option value="${i}">${escapeHtml(a.label)}${a.filesize ? ' (~' + formatBytes(a.filesize) + ')' : ''}</option>`)
            .concat('<option value="-1">Video Only (No Audio)</option>')
            .join('');
        dashAudioField.classList.remove('hidden');
    } else {
        dashAudioField.classList.add('hidden');
    }

    // Variants chips
    renderVariantChips();

    // Subtitles (smartly sorted: manual first, then common languages with readable names!)
    const subsSection = $('subsSection');
    const subsList = $('subsList');
    if (Array.isArray(item.subtitles) && item.subtitles.length > 0) {
        const sortedSubs = sortSubtitlesSmart(item.subtitles).slice(0, 12);
        subsList.innerHTML = sortedSubs.map((sub, idx) => `
            <button type="button" class="sub-pill" data-sub-idx="${idx}" title="Download ${(sub.ext || 'vtt').toUpperCase()} subtitles">
                ${icon('subtitles', 13)} ${escapeHtml(formatSubtitleLabel(sub))}
            </button>
        `).join('');
        subsList.querySelectorAll('.sub-pill').forEach((btn) => {
            btn.addEventListener('click', () => downloadSubtitleTrack(item, sortedSubs[Number(btn.dataset.subIdx)]));
        });
        subsSection.classList.remove('hidden');
    } else {
        subsSection.classList.add('hidden');
    }

    updateAdvancedToggleUi();

    // Action hint (respects per-track DASH DRM so non-DRM qualities remain downloadable)
    const hint = $('activeResultHint');
    const selectedList = state.outputKind === 'audio' && item.audioTracks?.length > 0 ? item.audioTracks : (item.variants || []);
    const activeVariant = selectedList[state.selectedVariantIdx] || selectedList[0];
    const isBlockedByDrm = item.hasDrm || !!activeVariant?.hasDrm;
    if (isBlockedByDrm) {
        hint.textContent = item.hasDrm
            ? 'This video is copy-protected and cannot be downloaded.'
            : 'This selected quality is copy-protected. Choose another option.';
        hint.classList.remove('hidden');
        $('downloadActionBtn').disabled = true;
    } else if (item.kind === 'dash' && state.outputKind === 'video' && item.audioTracks?.length > 0) {
        hint.textContent = 'Video and audio will be downloaded together and saved as one file.';
        hint.classList.remove('hidden');
        $('downloadActionBtn').disabled = false;
    } else {
        hint.classList.add('hidden');
        $('downloadActionBtn').disabled = false;
    }

    $('downloadActionText').textContent = item.isLive && item.engine === 'offline' ? 'Record Live Stream' : 'Download Now';
}

function renderVariantChips() {
    const item = state.inspected;
    const container = $('variantChips');
    if (!item) return;

    const list = state.outputKind === 'audio' && item.audioTracks?.length > 0
        ? item.audioTracks
        : (item.variants || []);

    if (state.selectedVariantIdx >= list.length) state.selectedVariantIdx = 0;

    $('variantLabel').textContent = state.outputKind === 'audio' && item.audioTracks?.length > 0
        ? 'Select Audio Stream'
        : 'Select Quality';
    $('variantHint').textContent = `${list.length} option${list.length === 1 ? '' : 's'}`;

    container.innerHTML = list.map((v, idx) => {
        const subParts = [];
        if (v.ext) subParts.push(v.ext.toUpperCase());
        if (v.bitrateLabel) subParts.push(v.bitrateLabel);
        if (v.filesize) subParts.push(`~${formatBytes(v.filesize)}`);
        if (v.vcodec && v.vcodec !== 'none') subParts.push(v.vcodec.split('.')[0]);
        if (v.hasAudio === false && item.engine === 'bridge' && state.outputKind === 'video') subParts.push('+audio');

        return `
            <button type="button" class="format-chip ${idx === state.selectedVariantIdx ? 'selected' : ''}" data-variant-idx="${idx}">
                <span class="chip-title">${escapeHtml(v.label || 'Best')}</span>
                <span class="chip-sub">${escapeHtml(subParts.slice(0, 3).join(' • ') || 'Auto')}</span>
            </button>
        `;
    }).join('');

    container.querySelectorAll('.format-chip').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.selectedVariantIdx = Number(btn.dataset.variantIdx);
            renderVariantChips();
            const selList = state.outputKind === 'audio' && item.audioTracks?.length > 0 ? item.audioTracks : (item.variants || []);
            const v = selList[state.selectedVariantIdx];
            const blocked = item.hasDrm || !!v?.hasDrm;
            $('downloadActionBtn').disabled = blocked;
            if (blocked) {
                $('activeResultHint').textContent = 'This selected quality is copy-protected. Choose another option.';
                $('activeResultHint').classList.remove('hidden');
            } else if (item.kind === 'dash' && state.outputKind === 'video' && item.audioTracks?.length > 0) {
                $('activeResultHint').textContent = 'Video and audio will be downloaded together and saved as one file.';
                $('activeResultHint').classList.remove('hidden');
            } else {
                $('activeResultHint').classList.add('hidden');
            }
        });
    });
}

async function downloadSubtitleTrack(item, sub) {
    try {
        let text = '';
        if (item.engine === 'bridge') {
            const url = buildBridgeSubtitleUrl(item.bridgeBase, { url: item.url, lang: sub.lang, ext: sub.ext || 'vtt' });
            const res = await fetch(url, { mode: 'cors' });
            if (!res.ok) {
                let errMsg = `Error ${res.status}`;
                try {
                    const d = await res.json();
                    if (d.error) errMsg = d.error;
                } catch {}
                throw new Error(errMsg);
            }
            text = await res.text();
        } else if (sub.url) {
            const res = await fetch(sub.url, { mode: 'cors' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            text = await res.text();
        } else {
            throw new Error('Subtitle URL unavailable.');
        }

        const ext = (sub.ext || 'vtt').toLowerCase();
        const filename = sanitizeFilename(`${item.title}_${sub.lang || 'sub'}.${ext}`);
        triggerBlobDownload(new Blob([text], { type: 'text/plain;charset=utf-8' }), filename);
        showToast(`Saved subtitle: ${filename}`, 'success');
    } catch (err) {
        showToast(`Subtitle failed: ${err.message}`, 'error');
    }
}

/* ======================== WASM CONSENT HELPER ======================== */
function requestCdnConsentAndRun(actionFn) {
    state.pendingCdnAction = actionFn;
    openModal($('wasmConsentModal'));
}

/* ======================== ENQUEUE DOWNLOAD ======================== */
function buildDownloadSpec(item, opts = {}) {
    if (!item) return null;

    if (item.isLive && item.engine === 'offline' && item.kind.startsWith('hls')) {
        if (!opts.isBatch) {
            $('liveUrlInput').value = item.url;
            switchTab('live');
            loadLiveVariants(item.url);
        }
        return null;
    }

    const settings = getBridgeSettings();
    const outContainer = opts.outContainer ?? $('outputContainerSelect').value;
    const outputKind = opts.outputKind ?? state.outputKind;
    const audioBitrate = opts.audioBitrate ?? $('audioBitrateSelect').value;
    const startTime = opts.startTime ?? parseTimecode($('trimStart').value);
    const endTime = opts.endTime !== undefined
        ? opts.endTime
        : ($('trimEnd').value.trim() ? parseTimecode($('trimEnd').value.trim()) : null);
    const variantIdx = opts.variantIdx ?? state.selectedVariantIdx;
    const list = outputKind === 'audio' && item.audioTracks?.length > 0 ? item.audioTracks : item.variants;
    const variant = list[variantIdx] || list[0] || {};
    const dashAudioIdx = opts.dashAudioIdx ?? $('dashAudioSelect').value;

    const targetExt = outContainer === 'original'
        ? (outputKind === 'audio' ? (variant.ext || 'm4a') : (variant.ext || item.ext || 'mp4'))
        : outContainer;

    const baseTitle = sanitizeFilename(item.title || 'omniscient-media');
    const finalName = ensureExtension(
        `${baseTitle}${variant.height ? '_' + variant.height + 'p' : ''}`,
        targetExt
    );

    // 1. Offline Direct Media
    if (item.engine === 'offline' && (item.kind === 'direct-video' || item.kind === 'direct-audio')) {
        const needsConvert = outContainer !== 'original' || startTime > 0 || (endTime !== null && endTime > startTime);
        return {
            title: item.title,
            url: item.url,
            mode: needsConvert ? 'offline+convert' : 'offline',
            format: targetExt,
            quality: variant.label || 'Original',
            canPause: true,
            runner: async ({ signal, pauseController, update }) => {
                const srcExt = item.ext || 'mp4';
                const writer = await createStreamWriter(
                    needsConvert ? ensureExtension(baseTitle, srcExt) : finalName,
                    item.contentType || 'application/octet-stream',
                    { preferDiskPicker: !needsConvert && settings.preferDiskPicker, autoSave: !needsConvert }
                );
                try {
                    update({ stage: 'Downloading…' });
                    const dl = await downloadDirectStream(variant.url || item.url, writer, {
                        signal,
                        pauseController,
                        acceptRanges: item.acceptRanges,
                        onProgress: (p) => update({
                            percent: needsConvert ? (p.percent || 0) * 0.65 : (p.percent || 0),
                            downloaded: p.downloaded,
                            totalBytes: p.totalBytes,
                            speed: p.speed,
                            eta: p.eta,
                            stage: 'Downloading…'
                        })
                    });

                    if (!needsConvert) {
                        const saved = await writer.finalize({ returnFile: !settings.preferDiskPicker });
                        if (!saved.savedDirectly && saved.file) {
                            triggerBlobDownload(saved.file, saved.filename);
                        }
                        const keepForConvert = saved.file && saved.file.size <= MAX_CONVERT_REF_BYTES ? saved.file : null;
                        if (saved.cleanup && !keepForConvert) setTimeout(saved.cleanup, 120_000);
                        addHistoryEntry({ title: item.title, filename: saved.filename, url: item.url, format: targetExt, size: saved.bytesWritten, mode: 'offline' });
                        showToast(`Saved ${saved.filename}`, 'success');
                        return { filename: saved.filename, bytes: saved.bytesWritten, outputFile: keepForConvert };
                    }

                    const staged = await writer.finalize({ returnFile: true });
                    update({ status: 'muxing', stage: `Converting to ${targetExt.toUpperCase()}…`, speed: 0, eta: null });
                    const blob = await convertMedia(staged.file, {
                        inputExt: srcExt,
                        outputFormat: targetExt,
                        remuxOnly: outputKind === 'video' && startTime === 0 && !endTime,
                        audioBitrate,
                        startTime,
                        endTime,
                        onStatus: (s) => update({ stage: s }),
                        onProgress: (p) => update({ percent: 65 + p.percent * 0.35, stage: p.stage })
                    });
                    await staged.cleanup?.();
                    triggerBlobDownload(blob, finalName);
                    addHistoryEntry({ title: item.title, filename: finalName, url: item.url, format: targetExt, size: blob.size, mode: 'convert' });
                    showToast(`Converted & saved ${finalName}`, 'success');
                    return { filename: finalName, bytes: blob.size, outputFile: blob.size <= MAX_CONVERT_REF_BYTES ? blob : null };
                } catch (err) {
                    if (err?.code === 'NEEDS_CDN_CONSENT') {
                        requestCdnConsentAndRun(() => showToast('Extra formats enabled — click Retry on the item.', 'success', 4500));
                    }
                    await writer.abort().catch(() => {});
                    throw err;
                }
            }
        };
    }

    // 2. Offline HLS (Master or Media)
    if (item.engine === 'offline' && (item.kind === 'hls-master' || item.kind === 'hls-media')) {
        return {
            title: item.title,
            url: item.url,
            mode: 'offline-hls',
            format: outContainer === 'original' ? 'TS/MP4' : targetExt,
            quality: variant.label || 'Auto',
            canPause: true,
            runner: async ({ signal, pauseController, update }) => {
                update({ stage: 'Loading HLS playlist…' });
                const mediaPlaylist = item.kind === 'hls-media'
                    ? item.manifest
                    : await loadHlsManifest(variant.url, signal);

                if (mediaPlaylist.type !== 'media') {
                    throw new Error('Selected HLS variant did not resolve to a media playlist.');
                }

                const nativeExt = mediaPlaylist.isFmp4 ? 'mp4' : 'ts';
                const wantsRemuxOrConvert = outContainer !== 'original' && !(outContainer === 'mp4' && mediaPlaylist.isFmp4 && outputKind === 'video');
                const saveExt = outContainer === 'original' ? nativeExt : targetExt;
                const saveName = ensureExtension(`${baseTitle}${variant.height ? '_' + variant.height + 'p' : ''}`, saveExt);

                const writer = await createStreamWriter(
                    wantsRemuxOrConvert ? ensureExtension(baseTitle, nativeExt) : saveName,
                    nativeExt === 'mp4' ? 'video/mp4' : 'video/mp2t',
                    { preferDiskPicker: !wantsRemuxOrConvert && settings.preferDiskPicker, autoSave: !wantsRemuxOrConvert }
                );

                try {
                    const dl = await downloadHlsVod(mediaPlaylist, writer, {
                        concurrency: settings.concurrency,
                        signal,
                        pauseController,
                        startTime,
                        endTime,
                        onProgress: (p) => update({
                            percent: wantsRemuxOrConvert ? p.percent * 0.8 : p.percent,
                            downloaded: p.bytesDownloaded,
                            speed: p.speed,
                            eta: p.eta,
                            segmentText: `${p.completed}/${p.total} parts`,
                            stage: 'Downloading stream…'
                        })
                    });

                    if (!wantsRemuxOrConvert) {
                        const saved = await writer.finalize();
                        addHistoryEntry({ title: item.title, filename: saved.filename, url: item.url, format: saveExt, size: saved.bytesWritten, mode: 'offline' });
                        showToast(`Saved ${saved.filename}`, 'success');
                        return { filename: saved.filename, bytes: saved.bytesWritten };
                    }

                    const staged = await writer.finalize({ returnFile: true });
                    update({ stage: `Saving as ${saveExt.toUpperCase()}…`, speed: 0, eta: null });
                    const blob = await convertMedia(staged.file, {
                        inputExt: nativeExt,
                        outputFormat: saveExt,
                        remuxOnly: outputKind === 'video',
                        audioBitrate,
                        onStatus: (s) => update({ stage: s }),
                        onProgress: (p) => update({ percent: 80 + p.percent * 0.2, stage: p.stage })
                    });
                    await staged.cleanup?.();
                    triggerBlobDownload(blob, saveName);
                    addHistoryEntry({ title: item.title, filename: saveName, url: item.url, format: saveExt, size: blob.size, mode: 'offline' });
                    showToast(`Saved ${saveName}`, 'success');
                    return { filename: saveName, bytes: blob.size };
                } catch (err) {
                    if (err?.code === 'NEEDS_CDN_CONSENT') {
                        requestCdnConsentAndRun(() => showToast('Extra formats enabled — click Retry on the item.', 'success', 4500));
                    }
                    await writer.abort().catch(() => {});
                    throw err;
                }
            }
        };
    }

    // 3. Offline DASH (.mpd)
    if (item.engine === 'offline' && item.kind === 'dash') {
        const chosenAudio = outputKind === 'video' && dashAudioIdx !== '-1' && item.audioTracks?.length
            ? item.audioTracks[Number(dashAudioIdx)] || item.audioTracks[0]
            : null;
        return {
            title: item.title,
            url: item.url,
            mode: 'offline-dash',
            format: outContainer === 'original' ? (variant.ext || 'mp4') : targetExt,
            quality: variant.label || 'Auto',
            canPause: true,
            runner: async ({ signal, pauseController, update }) => {
                const isMux = !!chosenAudio && outputKind === 'video';
                const vExt = variant.ext || 'mp4';
                const saveExt = outContainer === 'original' ? (outputKind === 'audio' ? (variant.ext || 'm4a') : vExt) : targetExt;
                const saveName = ensureExtension(`${baseTitle}${variant.height ? '_' + variant.height + 'p' : ''}`, saveExt);

                const vWriter = await createStreamWriter(
                    isMux ? ensureExtension(`${baseTitle}_video`, vExt) : saveName,
                    variant.mimeType || 'video/mp4',
                    { preferDiskPicker: !isMux && settings.preferDiskPicker, autoSave: !isMux }
                );
                let aWriter = null;
                try {
                    await downloadDashTrack(variant, vWriter, {
                        concurrency: settings.concurrency,
                        signal,
                        pauseController,
                        startTime,
                        endTime,
                        onProgress: (p) => update({
                            percent: isMux ? p.percent * 0.55 : p.percent,
                            downloaded: p.bytesDownloaded,
                            speed: p.speed,
                            eta: p.eta,
                            segmentText: `V ${p.completed}/${p.total}`,
                            stage: outputKind === 'audio' ? 'Downloading DASH audio…' : 'Downloading DASH video…'
                        })
                    });

                    if (!isMux) {
                        const saved = await vWriter.finalize();
                        addHistoryEntry({ title: item.title, filename: saved.filename, url: item.url, format: saveExt, size: saved.bytesWritten, mode: 'offline' });
                        showToast(`Saved ${saved.filename}`, 'success');
                        return { filename: saved.filename, bytes: saved.bytesWritten };
                    }

                    const vStaged = await vWriter.finalize({ returnFile: true });
                    aWriter = await createStreamWriter(ensureExtension(`${baseTitle}_audio`, chosenAudio.ext || 'm4a'), chosenAudio.mimeType || 'audio/mp4', { autoSave: false });
                    await downloadDashTrack(chosenAudio, aWriter, {
                        concurrency: settings.concurrency,
                        signal,
                        pauseController,
                        startTime,
                        endTime,
                        onProgress: (p) => update({
                            percent: 55 + p.percent * 0.28,
                            downloaded: vStaged.bytesWritten + p.bytesDownloaded,
                            speed: p.speed,
                            eta: p.eta,
                            segmentText: `A ${p.completed}/${p.total}`,
                            stage: 'Downloading DASH audio track…'
                        })
                    });
                    const aStaged = await aWriter.finalize({ returnFile: true });

                    update({ stage: 'Combining video and audio…', speed: 0, eta: null });
                    const muxExt = saveExt === 'webm' || saveExt === 'mkv' ? saveExt : 'mp4';
                    const muxBlob = await muxVideoAndAudio(vStaged.file, aStaged.file, {
                        videoExt: vExt,
                        audioExt: chosenAudio.ext || 'm4a',
                        outputExt: muxExt,
                        onStatus: (s) => update({ stage: s }),
                        onProgress: (p) => update({ percent: 83 + p.percent * 0.17, stage: p.stage })
                    });
                    await vStaged.cleanup?.();
                    await aStaged.cleanup?.();
                    const outName = ensureExtension(`${baseTitle}${variant.height ? '_' + variant.height + 'p' : ''}`, muxExt);
                    triggerBlobDownload(muxBlob, outName);
                    addHistoryEntry({ title: item.title, filename: outName, url: item.url, format: muxExt, size: muxBlob.size, mode: 'offline' });
                    showToast(`Muxed & saved ${outName}`, 'success');
                    return { filename: outName, bytes: muxBlob.size };
                } catch (err) {
                    if (err?.code === 'NEEDS_CDN_CONSENT') {
                        requestCdnConsentAndRun(() => showToast('Extra formats enabled — click Retry on the item.', 'success', 4500));
                    }
                    await vWriter.abort().catch(() => {});
                    await aWriter?.abort().catch(() => {});
                    throw err;
                }
            }
        };
    }

    // 4. Online Smart Bridge (Direct Redirect first -> Zero-Disk Live RAM Tunnel!)
    const bridgeFormat = outContainer === 'original'
        ? (outputKind === 'audio' ? 'mp3' : 'mp4')
        : outContainer;
    const bridgeName = ensureExtension(`${baseTitle}${variant.height ? '_' + variant.height + 'p' : ''}`, bridgeFormat);

    return {
        title: item.title,
        url: item.url,
        mode: 'smart-bridge',
        format: bridgeFormat,
        quality: variant.label || 'Auto',
        canPause: false,
        runner: async ({ signal, update }) => {
            // Step A: Try direct download link first
            if (startTime === 0 && !endTime) {
                update({ stage: 'Preparing download…', percent: 8 });
                const direct = await tryBridgeDirectResolve(item.bridgeBase, {
                    url: item.url,
                    quality: variant.height || '',
                    format: bridgeFormat,
                    formatId: variant.formatId || ''
                }, signal);

                if (direct && direct.url) {
                    update({ stage: 'Starting download…', percent: 100 });
                    const a = document.createElement('a');
                    a.href = direct.url;
                    a.download = direct.filename || bridgeName;
                    a.target = '_blank';
                    a.rel = 'noopener noreferrer';
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    addHistoryEntry({ title: item.title, filename: direct.filename || bridgeName, url: item.url, format: bridgeFormat, mode: 'online-redirect' });
                    showToast('Download started!', 'success');
                    return { filename: direct.filename || bridgeName, bytes: 0 };
                }
            }

            // Step B: Stream directly from backend
            const streamUrl = buildBridgeStreamUrl(item.bridgeBase, {
                url: item.url,
                quality: variant.height || '',
                format: bridgeFormat,
                formatId: variant.formatId || '',
                audioBitrate: outputKind === 'audio' ? audioBitrate : '',
                startTime,
                endTime,
                title: baseTitle,
                artist: item.uploader || ''
            });

            update({ stage: 'Connecting…', percent: null });
            const writer = await createStreamWriter(bridgeName, 'application/octet-stream', {
                preferDiskPicker: settings.preferDiskPicker,
                autoSave: true
            });

            try {
                const res = await fetch(streamUrl, { mode: 'cors', signal });
                if (!res.ok) {
                    let msg = `Bridge stream error (HTTP ${res.status})`;
                    try {
                        const errData = await res.json();
                        if (errData.error) msg = errData.error;
                    } catch {
                        // Ignore
                    }
                    throw new Error(msg);
                }

                // Try extracting real filename from Content-Disposition
                let outName = bridgeName;
                const cd = res.headers.get('content-disposition') || '';
                const fnStar = cd.match(/filename\*=UTF-8''([^;]+)/i);
                const fnPlain = cd.match(/filename="([^"]+)"/i);
                if (fnStar) outName = sanitizeFilename(decodeURIComponent(fnStar[1]), bridgeName);
                else if (fnPlain) outName = sanitizeFilename(fnPlain[1], bridgeName);

                const totalBytes = Number(res.headers.get('content-length')) || 0;
                const reader = res.body.getReader();
                let downloaded = 0;
                let lastTime = performance.now();
                let lastBytes = 0;
                let speed = 0;

                try {
                    while (true) {
                        if (signal.aborted) {
                            await reader.cancel().catch(() => {});
                            throw new DOMException('Aborted', 'AbortError');
                        }
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value?.byteLength) {
                            await writer.write(value);
                            downloaded += value.byteLength;
                            const now = performance.now();
                            const elapsed = (now - lastTime) / 1000;
                            if (elapsed >= 0.2) {
                                const inst = (downloaded - lastBytes) / elapsed;
                                speed = speed === 0 ? inst : speed * 0.65 + inst * 0.35;
                                lastTime = now;
                                lastBytes = downloaded;
                                update({
                                    downloaded,
                                    totalBytes,
                                    speed,
                                    percent: totalBytes > 0 ? Math.min(99.5, (downloaded / totalBytes) * 100) : null,
                                    stage: 'Downloading…'
                                });
                            }
                        }
                    }
                } finally {
                    reader.releaseLock?.();
                }

                if (downloaded < 256) {
                    throw new Error('Stream ended unexpectedly with empty data.');
                }

                const saved = await writer.finalize({ returnFile: !settings.preferDiskPicker });
                if (!saved.savedDirectly && saved.file) {
                    triggerBlobDownload(saved.file, outName);
                }
                const keepForConvert = saved.file && saved.file.size <= MAX_CONVERT_REF_BYTES ? saved.file : null;
                if (saved.cleanup && !keepForConvert) setTimeout(saved.cleanup, 120_000);
                addHistoryEntry({ title: item.title, filename: outName, url: item.url, format: bridgeFormat, size: saved.bytesWritten, mode: 'online-tunnel' });
                showToast(`Saved ${outName}`, 'success');
                return { filename: outName, bytes: saved.bytesWritten, outputFile: keepForConvert };
            } catch (err) {
                await writer.abort().catch(() => {});
                throw err;
            }
        }
    };
}

/* ======================== CONVERT TAB (100% OFFLINE) ======================== */
async function loadConvertFile(file) {
    const classified = classifyLocalFile(file);
    if (!classified.valid) {
        showToast('Unsupported file type. Drop a video, audio, or subtitle (.srt/.vtt) file.', 'warn');
        return;
    }

    // Instant subtitle conversion shortcut!
    if (classified.kind === 'local-subtitle') {
        const text = await file.text();
        if (classified.ext === 'vtt') {
            const outName = ensureExtension(file.name, 'srt');
            triggerBlobDownload(new Blob([vttToSrt(text)], { type: 'text/plain;charset=utf-8' }), outName);
            showToast(`Converted VTT → SRT: ${outName}`, 'success');
        } else if (classified.ext === 'srt') {
            const outName = ensureExtension(file.name, 'vtt');
            triggerBlobDownload(new Blob([srtToVtt(text)], { type: 'text/vtt;charset=utf-8' }), outName);
            showToast(`Converted SRT → VTT: ${outName}`, 'success');
        } else {
            showToast('Drop a .vtt or .srt file for instant subtitle conversion.', 'info');
        }
        return;
    }

    if (state.convertObjectUrl) URL.revokeObjectURL(state.convertObjectUrl);
    state.convertFile = file;
    const meta = await probeLocalMediaMetadata(file);
    state.convertMeta = meta;
    state.convertObjectUrl = meta.objectUrl;

    $('convertDropzone').classList.add('hidden');
    $('convertFilePanel').classList.remove('hidden');
    $('convertFileName').textContent = file.name;
    const parts = [formatBytes(file.size)];
    if (meta.width && meta.height) parts.push(`${meta.width}×${meta.height}`);
    if (meta.duration > 0) parts.push(formatTime(meta.duration));
    $('convertFileMeta').textContent = parts.join(' • ');
    $('convProgressBox').classList.add('hidden');
    updateConvertControlVisibility();
}

function updateConvertControlVisibility() {
    const fmt = $('convFormatSelect').value;
    const isVideo = ['mp4', 'mkv', 'webm'].includes(fmt);
    const isBitrateAudio = ['mp3', 'm4a', 'opus'].includes(fmt);
    $('convResField').classList.toggle('hidden', !isVideo);
    $('convRemuxRow').classList.toggle('hidden', !isVideo);
    $('convBitrateField').classList.toggle('hidden', !isBitrateAudio);
}

async function runConvertAction(allowCdnOverride = false) {
    const file = state.convertFile;
    if (!file) return;

    const fmt = $('convFormatSelect').value;
    const startTime = parseTimecode($('convTrimStart').value);
    const endRaw = $('convTrimEnd').value.trim();
    const endTime = endRaw ? parseTimecode(endRaw) : null;
    const bitrate = $('convBitrateSelect').value;
    const quality = $('convResSelect').value;
    const remuxOnly = $('convRemuxToggle').checked;

    const progressBox = $('convProgressBox');
    const fill = $('convProgressFill');
    const pctEl = $('convProgressPercent');
    const textEl = $('convProgressText');
    const btn = $('convActionBtn');

    progressBox.classList.remove('hidden');
    btn.disabled = true;
    fill.classList.remove('completed', 'indeterminate');
    fill.style.width = '5%';
    pctEl.textContent = '5%';

    try {
        if (fmt === 'wav-fast') {
            const outName = ensureExtension(file.name, 'wav');
            const res = await extractLocalAudioToWav(file, {
                startTime,
                endTime,
                onProgress: ({ stage, percent }) => {
                    fill.style.width = `${percent}%`;
                    pctEl.textContent = `${Math.round(percent)}%`;
                    textEl.textContent = stage;
                }
            });
            fill.classList.add('completed');
            triggerBlobDownload(res.blob, outName);
            addHistoryEntry({ title: file.name, filename: outName, format: 'WAV', size: res.blob.size, mode: 'convert' });
            showToast(`Saved ${outName}`, 'success');
            return;
        }

        const inExt = (file.name.split('.').pop() || 'mp4').toLowerCase();
        const outName = ensureExtension(file.name, fmt);
        const blob = await convertMedia(file, {
            inputExt: inExt,
            outputFormat: fmt,
            remuxOnly,
            audioBitrate: bitrate,
            videoQuality: quality,
            startTime,
            endTime,
            allowCdnOverride,
            onStatus: (s) => { textEl.textContent = s; },
            onProgress: ({ percent, stage }) => {
                fill.style.width = `${Math.max(4, percent)}%`;
                pctEl.textContent = `${Math.round(percent)}%`;
                textEl.textContent = stage;
            }
        });

        fill.style.width = '100%';
        fill.classList.add('completed');
        pctEl.textContent = '100%';
        textEl.textContent = `Saved ${outName}`;
        triggerBlobDownload(blob, outName);
        addHistoryEntry({ title: file.name, filename: outName, format: fmt.toUpperCase(), size: blob.size, mode: 'convert' });
        showToast(`Converted & saved ${outName}`, 'success');
    } catch (err) {
        if (err && err.code === 'NEEDS_CDN_CONSENT') {
            textEl.textContent = 'Enable extra formats to convert this file.';
            requestCdnConsentAndRun(() => runConvertAction(true));
        } else {
            textEl.textContent = err?.message || 'Conversion failed';
            showToast(`Conversion error: ${err?.message || 'Unknown error'}`, 'error');
        }
    } finally {
        btn.disabled = false;
    }
}

/* ======================== LIVE RECORDER ======================== */
async function loadLiveVariants(url) {
    try {
        const manifest = await loadHlsManifest(url);
        const field = $('liveVariantField');
        const sel = $('liveVariantSelect');
        if (manifest.type === 'master' && manifest.variants.length > 0) {
            sel.innerHTML = manifest.variants.map((v) =>
                `<option value="${escapeHtml(v.url)}">${escapeHtml(v.label)}${v.bitrateLabel ? ' • ' + escapeHtml(v.bitrateLabel) : ''}</option>`
            ).join('');
            field.classList.remove('hidden');
            showToast(`Loaded ${manifest.variants.length} live stream qualities`, 'success');
        } else {
            field.classList.add('hidden');
            showToast('Direct media playlist ready to record.', 'info');
        }
    } catch (err) {
        showToast(`Could not load playlist: ${err.message}`, 'error');
    }
}

async function startLiveRecording() {
    if (state.liveRecording) return;
    const rawUrl = $('liveUrlInput').value.trim();
    if (!rawUrl) {
        showToast('Paste a live .m3u8 stream URL first.', 'warn');
        return;
    }

    let targetUrl = !$('liveVariantField').classList.contains('hidden') && $('liveVariantSelect').value
        ? $('liveVariantSelect').value
        : rawUrl;

    const info = classifyUrl(targetUrl);
    const useBridgeLive = info.valid && info.kind !== 'hls' && state.bridgeHealth?.online && getBridgeSettings().routingMode !== 'offline-only';

    let isFmp4Live = false;
    if (!useBridgeLive) {
        try {
            const check = await loadHlsManifest(targetUrl);
            if (check.type === 'master' && check.variants.length > 0) {
                targetUrl = check.variants[0].url;
                const mediaCheck = await loadHlsManifest(targetUrl);
                isFmp4Live = !!mediaCheck.isFmp4;
            } else {
                isFmp4Live = !!check.isFmp4;
            }
        } catch (err) {
            showToast(`Stream check failed: ${err.message}`, 'error');
            return;
        }
    }

    state.liveRecording = true;
    state.liveAbort = new AbortController();
    $('liveActiveBox').classList.remove('hidden');
    $('liveStartBtn').disabled = true;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const ext = useBridgeLive ? 'mkv' : (isFmp4Live ? 'mp4' : 'ts');
    const filename = `omniscient-live-${stamp}.${ext}`;
    const writer = await createStreamWriter(filename, useBridgeLive ? 'video/x-matroska' : (isFmp4Live ? 'video/mp4' : 'video/mp2t'), {
        preferDiskPicker: getBridgeSettings().preferDiskPicker,
        autoSave: true
    });

    try {
        if (useBridgeLive) {
            const streamUrl = buildBridgeStreamUrl(state.bridgeHealth.base, {
                url: targetUrl,
                format: 'mkv',
                title: `omniscient-live-${stamp}`
            });
            const startedAt = performance.now();
            let bytesRecorded = 0;
            const res = await fetch(streamUrl, { mode: 'cors', signal: state.liveAbort.signal });
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.error || `Server stream error (HTTP ${res.status})`);
            }
            const reader = res.body.getReader();
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value?.byteLength) {
                        await writer.write(value);
                        bytesRecorded += value.byteLength;
                        const wallSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
                        state.liveElapsedText = formatTime(wallSec);
                        state.liveBytesText = formatBytes(bytesRecorded);
                        $('liveElapsed').textContent = state.liveElapsedText;
                        $('liveBytes').textContent = state.liveBytesText;
                        $('liveSegments').textContent = 'LIVE';
                        $('liveSpeed').textContent = formatSpeed(bytesRecorded / wallSec);
                        updateActivityBar();
                    }
                }
            } catch (err) {
                // Treat Stop button abort as clean finish so recorded bytes are saved!
                if (err?.name !== 'AbortError') throw err;
                await reader.cancel().catch(() => {});
            } finally {
                reader.releaseLock?.();
            }
        } else {
            await recordHlsLive(targetUrl, writer, {
                signal: state.liveAbort.signal,
                onProgress: (p) => {
                    state.liveElapsedText = formatTime(p.wallSec);
                    state.liveBytesText = formatBytes(p.bytesRecorded);
                    $('liveElapsed').textContent = state.liveElapsedText;
                    $('liveBytes').textContent = state.liveBytesText;
                    $('liveSegments').textContent = String(p.segmentsRecorded);
                    $('liveSpeed').textContent = formatSpeed(p.speed);
                    updateActivityBar();
                }
            });
        }
        const saved = await writer.finalize();
        if (saved.bytesWritten > 0) {
            addHistoryEntry({ title: `Live Recording (${stamp})`, filename: saved.filename, url: rawUrl, format: ext.toUpperCase(), size: saved.bytesWritten, mode: 'live' });
            showToast(`Live recording saved: ${saved.filename}`, 'success');
        } else {
            showToast('Recording stopped before any segments arrived.', 'warn');
        }
    } catch (err) {
        if (err?.name === 'AbortError') {
            await writer.abort().catch(() => {});
            showToast('Recording stopped before any data arrived.', 'info');
        } else {
            await writer.abort().catch(() => {});
            showToast(`Live recording failed: ${err.message}`, 'error');
        }
    } finally {
        state.liveRecording = false;
        state.liveAbort = null;
        $('liveActiveBox').classList.add('hidden');
        $('liveStartBtn').disabled = false;
        updateActivityBar();
    }
}

/* ======================== QUEUE RENDERING ======================== */
function buildJobActionsHtml(j) {
    const actions = [];
    if (j.status === 'running' && j.canPause) {
        actions.push(`<button type="button" class="job-icon-btn" data-act="pause" data-id="${j.id}" title="Pause">${icon('pause', 14)}</button>`);
    } else if (j.status === 'paused') {
        actions.push(`<button type="button" class="job-icon-btn" data-act="resume" data-id="${j.id}" title="Resume">${icon('play', 14)}</button>`);
    }
    if (j.status === 'running' || j.status === 'paused' || j.status === 'queued') {
        actions.push(`<button type="button" class="job-icon-btn" data-act="cancel" data-id="${j.id}" title="Cancel">${icon('stop', 12)}</button>`);
    }
    if (j.status === 'completed' && j.hasOutputFile) {
        actions.push(`<button type="button" class="job-icon-btn" data-act="convert" data-id="${j.id}" title="Convert or Trim">${icon('scissors', 13)}</button>`);
    }
    if (j.status === 'error' || j.status === 'cancelled') {
        actions.push(`<button type="button" class="job-icon-btn" data-act="retry" data-id="${j.id}" title="Retry">${icon('refresh', 14)}</button>`);
    }
    actions.push(`<button type="button" class="job-icon-btn" data-act="remove" data-id="${j.id}" title="Remove">${icon('trash', 13)}</button>`);
    return actions.join('');
}

function renderQueue(jobs) {
    state.latestJobs = jobs || [];
    const counts = queue.getCounts();
    const badge = $('queueTabBadge');
    const activeTotal = counts.active + counts.queued;
    badge.textContent = String(activeTotal);
    badge.classList.toggle('hidden', activeTotal === 0);
    $('queueSummaryText').textContent = `${jobs.length} item${jobs.length === 1 ? '' : 's'}${counts.active > 0 ? ` • ${counts.active} active` : ''}`;
    updateActivityBar();
    updateInlineDownloadBox();

    const listEl = $('queueList');
    if (!jobs || jobs.length === 0) {
        listEl.innerHTML = '<div class="queue-empty">Nothing here yet. Start a download or paste links above.</div>';
        return;
    }

    // Remove empty placeholder if present
    listEl.querySelector('.queue-empty')?.remove();

    const activeIds = new Set(jobs.map((j) => j.id));
    listEl.querySelectorAll('.job-card').forEach((card) => {
        if (!activeIds.has(card.dataset.jobId)) card.remove();
    });

    // Surgical in-place updates preserve button hover/click events during rapid progress ticks
    jobs.forEach((j, idx) => {
        const indeterminate = (j.status === 'running' && (j.percent === null || j.percent === undefined));
        const pct = indeterminate ? 40 : Math.max(0, Math.min(100, j.percent || 0));
        const pctText = indeterminate ? 'LIVE' : `${Math.round(pct)}%`;
        const metrics = [];
        if (j.downloaded > 0) metrics.push(j.totalBytes > 0 ? `${formatBytes(j.downloaded)} / ${formatBytes(j.totalBytes)}` : formatBytes(j.downloaded));
        if (j.segmentText) metrics.push(j.segmentText);
        if (j.speed > 0 && j.status === 'running') metrics.push(formatSpeed(j.speed));
        if (j.eta && j.status === 'running') metrics.push(`ETA ${formatEta(j.eta)}`);
        const footerText = metrics.join(' • ') || (j.outputFilename || 'Waiting…');
        const actionsKey = `${j.status}|${j.canPause}|${j.hasOutputFile}`;

        let card = listEl.querySelector(`.job-card[data-job-id="${j.id}"]`);
        if (!card) {
            card = document.createElement('div');
            card.className = 'job-card';
            card.dataset.jobId = j.id;
            card.innerHTML = `
                <div class="job-header">
                    <div class="job-title-wrap">
                        <div class="job-title"></div>
                        <div class="job-tags">
                            <span class="tag js-status-tag"></span>
                            <span class="tag js-format-tag"></span>
                            <span class="js-quality-tag"></span>
                            <span class="js-stage-text"></span>
                        </div>
                    </div>
                    <div class="job-actions"></div>
                </div>
                <div class="progress-row">
                    <div class="progress-bar-bg">
                        <div class="progress-bar-fill"></div>
                    </div>
                    <span class="progress-percent"></span>
                </div>
                <div class="job-footer">
                    <span class="js-footer-text"></span>
                    <canvas class="job-sparkline hidden"></canvas>
                </div>
                <div class="job-error-msg hidden"></div>
            `;
            card.querySelector('.job-actions').addEventListener('click', (e) => {
                const btn = e.target.closest('.job-icon-btn');
                if (!btn) return;
                const { act, id } = btn.dataset;
                if (act === 'pause') queue.pause(id);
                else if (act === 'resume') queue.resume(id);
                else if (act === 'cancel') queue.cancel(id);
                else if (act === 'retry') queue.retry(id);
                else if (act === 'remove') queue.remove(id);
                else if (act === 'convert') {
                    const job = queue.getById(id);
                    if (job?.outputFile) sendBlobToConvert(job.outputFile, job.outputFilename);
                }
            });
        }

        // Keep order synced
        const currentAtIdx = listEl.children[idx];
        if (currentAtIdx !== card) {
            listEl.insertBefore(card, currentAtIdx || null);
        }

        card.querySelector('.job-title').textContent = j.title;
        const statusTag = card.querySelector('.js-status-tag');
        statusTag.className = `tag js-status-tag ${j.status}`;
        statusTag.textContent = j.status;
        card.querySelector('.js-format-tag').textContent = j.format;
        card.querySelector('.js-quality-tag').textContent = j.quality || '';
        card.querySelector('.js-stage-text').textContent = j.stage || '';

        const actionsWrap = card.querySelector('.job-actions');
        if (actionsWrap.dataset.key !== actionsKey) {
            actionsWrap.dataset.key = actionsKey;
            actionsWrap.innerHTML = buildJobActionsHtml(j);
        }

        const fill = card.querySelector('.progress-bar-fill');
        fill.className = `progress-bar-fill${indeterminate ? ' indeterminate' : ''}${j.status === 'completed' ? ' completed' : ''}`;
        fill.style.width = `${pct}%`;
        card.querySelector('.progress-percent').textContent = pctText;
        card.querySelector('.js-footer-text').textContent = footerText;

        const errEl = card.querySelector('.job-error-msg');
        if (j.error) {
            errEl.textContent = j.error;
            errEl.classList.remove('hidden');
        } else {
            errEl.classList.add('hidden');
        }

        const spark = card.querySelector('.job-sparkline');
        if (j.speedHistory?.length > 1) {
            spark.classList.remove('hidden');
            drawSparkline(spark, j.speedHistory);
        } else {
            spark.classList.add('hidden');
        }
    });
}

function enqueueBatchUrls() {
    const raw = $('batchUrlsInput').value.trim();
    const urls = splitBatchUrls(raw);
    if (urls.length === 0) {
        showToast('Paste at least one valid http/https URL.', 'warn');
        return;
    }
    const desiredFmt = $('batchFormatSelect').value;

    urls.forEach((u) => {
        const info = classifyUrl(u);
        queue.enqueue({
            title: info.suggestedFilename || u,
            url: u,
            mode: 'smart-batch',
            format: desiredFmt,
            quality: 'Auto',
            canPause: true,
            runner: async ({ signal, pauseController, update }) => {
                const inspected = await smartInspectUrl(u, { bridgeHealth: state.bridgeHealth, signal });
                update({ title: inspected.title || info.suggestedFilename });
                // Isolated overrides prevent Fetch tab trim/container inputs from leaking into batch jobs
                const spec = buildDownloadSpec(inspected, {
                    isBatch: true,
                    outputKind: desiredFmt === 'mp3' ? 'audio' : 'video',
                    outContainer: desiredFmt === 'mp3' ? 'mp3' : 'original',
                    audioBitrate: '192k',
                    startTime: 0,
                    endTime: null,
                    variantIdx: 0,
                    dashAudioIdx: '0'
                });
                if (!spec) throw new Error('Could not initialize job (live streams must be recorded in Live tab).');
                return spec.runner({ signal, pauseController, update });
            }
        });
    });

    $('batchUrlsInput').value = '';
    showToast(`Added ${urls.length} link${urls.length === 1 ? '' : 's'} to Queue`, 'success');
}

/* ======================== HISTORY ======================== */
function renderHistory() {
    const q = ($('historySearchInput').value || '').trim().toLowerCase();
    const items = getHistory().filter((i) =>
        !q || i.title.toLowerCase().includes(q) || i.filename.toLowerCase().includes(q) || i.format.toLowerCase().includes(q)
    );
    const root = $('historyList');
    if (items.length === 0) {
        root.innerHTML = '<div class="queue-empty" style="padding:1.5rem;">No history yet.</div>';
        return;
    }
    root.innerHTML = items.map((i) => `
        <div class="history-item">
            <div class="history-info">
                <div class="history-title">${escapeHtml(i.title)}</div>
                <div class="history-meta">${escapeHtml(i.format)} • ${formatBytes(i.size)} • ${escapeHtml(i.mode)} • ${new Date(i.timestamp).toLocaleString()}</div>
            </div>
            <div class="job-actions">
                ${i.url ? `<button type="button" class="job-icon-btn" data-hist-open="${escapeHtml(i.url)}" title="Re-analyze">${icon('refresh', 13)}</button>` : ''}
                <button type="button" class="job-icon-btn" data-hist-del="${escapeHtml(i.id)}" title="Delete">${icon('trash', 13)}</button>
            </div>
        </div>
    `).join('');

    root.querySelectorAll('[data-hist-open]').forEach((btn) => {
        btn.addEventListener('click', () => {
            closeModal($('historyModal'));
            switchTab('fetch');
            $('urlInput').value = btn.dataset.histOpen;
            updateInputChip();
            handleAnalyze(btn.dataset.histOpen);
        });
    });
    root.querySelectorAll('[data-hist-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
            removeHistoryEntry(btn.dataset.histDel);
            renderHistory();
        });
    });
}

/* ======================== SETTINGS ======================== */
async function populateSettingsModal() {
    const bridge = getBridgeSettings();
    const ff = getFfmpegSettings();
    $('routingModeSelect').value = bridge.routingMode;
    $('bridgeUrlInput').value = bridge.bridgeUrl;
    $('concurrencyInput').value = String(bridge.concurrency);
    $('concurrencyVal').textContent = String(bridge.concurrency);
    $('maxJobsInput').value = String(bridge.maxConcurrentJobs || 2);
    $('maxJobsVal').textContent = String(bridge.maxConcurrentJobs || 2);
    $('diskPickerToggle').checked = !!bridge.preferDiskPicker;
    $('ffmpegBaseInput').value = ff.customBaseUrl;
    $('ffmpegCdnToggle').checked = !!ff.allowCdnFallback;
    $('bridgeTestResult').textContent = state.bridgeHealth.online
        ? 'Connected and ready.'
        : 'Not connected — local downloads & file conversion still work.';

    const est = await getStorageEstimate();
    $('opfsUsageText').textContent = est
        ? `${formatBytes(est.usage)} used of ${formatBytes(est.quota)}`
        : 'Managed automatically by browser.';
}

/* ======================== INIT & EVENTS ======================== */
function init() {
    hydrateIcons();
    bindModalClose($('settingsModal'));
    bindModalClose($('historyModal'));
    bindModalClose($('wasmConsentModal'));

    // Tab switching
    document.querySelectorAll('.mode-tab').forEach((btn) => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Topbar actions
    $('engineStatusPill').addEventListener('click', () => {
        populateSettingsModal();
        openModal($('settingsModal'));
    });
    $('openSettingsBtn').addEventListener('click', () => {
        populateSettingsModal();
        openModal($('settingsModal'));
    });
    $('openHistoryBtn').addEventListener('click', () => {
        renderHistory();
        openModal($('historyModal'));
    });

    // Omni-bar events
    const urlInput = $('urlInput');
    urlInput.addEventListener('input', updateInputChip);
    $('clearUrlBtn').addEventListener('click', () => {
        urlInput.value = '';
        updateInputChip();
        hideFetchError();
        urlInput.focus();
    });
    $('pasteUrlBtn').addEventListener('click', async () => {
        try {
            const text = (await navigator.clipboard.readText()).trim();
            if (text) {
                urlInput.value = text;
                updateInputChip();
                urlInput.focus();
            }
        } catch {
            showToast('Clipboard permission denied — press Ctrl+V instead.', 'info');
            urlInput.focus();
        }
    });
    $('fetchForm').addEventListener('submit', (e) => {
        e.preventDefault();
        handleAnalyze(urlInput.value);
    });

    // Result card controls
    document.querySelectorAll('.sub-mode-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.outputKind = btn.dataset.outputKind;
            state.selectedVariantIdx = 0;
            renderResultCard();
        });
    });
    $('advancedToggleBtn').addEventListener('click', () => {
        state.advancedOpen = !state.advancedOpen;
        updateAdvancedToggleUi();
    });
    $('trimStart').addEventListener('input', updateAdvancedToggleUi);
    $('trimEnd').addEventListener('input', updateAdvancedToggleUi);
    $('resetTrimBtn').addEventListener('click', () => {
        $('trimStart').value = '';
        $('trimEnd').value = '';
        updateAdvancedToggleUi();
    });
    $('togglePreviewBtn').addEventListener('click', () => {
        const item = state.inspected;
        if (!item?.previewUrl) return;
        const vid = $('resultVideo');
        if (state.previewPlaying) {
            stopInlinePreview();
            $('previewPlaceholder').classList.remove('hidden');
            return;
        }
        vid.src = item.previewUrl;
        vid.classList.remove('hidden');
        $('resultThumb').classList.add('hidden');
        $('previewPlaceholder').classList.add('hidden');
        vid.play().catch(() => {});
        state.previewPlaying = true;
    });
    $('sendToLiveBtn').addEventListener('click', () => {
        if (!state.inspected?.url) return;
        $('liveUrlInput').value = state.inspected.url;
        switchTab('live');
        if (state.inspected.engine === 'offline' && state.inspected.kind.startsWith('hls')) {
            loadLiveVariants(state.inspected.url);
        }
    });

    const triggerDownload = (isInline = false) => {
        const spec = buildDownloadSpec(state.inspected);
        if (!spec) return;
        const jobId = queue.enqueue(spec);
        if (isInline) {
            state.inlineJobId = jobId;
            updateInlineDownloadBox();
            showToast(`Downloading: ${spec.title}`, 'info', 2400);
        } else {
            showToast(`Added to queue: ${spec.title}`, 'info', 2400);
        }
    };
    $('downloadActionBtn').addEventListener('click', () => triggerDownload(true));
    $('addToQueueBtn').addEventListener('click', () => triggerDownload(false));

    // Inline progress & cross-tab activity bar controls
    $('inlineOpenQueueBtn').addEventListener('click', () => switchTab('queue'));
    $('inlineCancelBtn').addEventListener('click', () => {
        if (state.inlineJobId) queue.cancel(state.inlineJobId);
    });
    $('inlineConvertBtn').addEventListener('click', () => {
        const job = state.inlineJobId ? queue.getById(state.inlineJobId) : null;
        if (job?.outputFile) sendBlobToConvert(job.outputFile, job.outputFilename);
    });
    $('activityJumpBtn').addEventListener('click', () => {
        switchTab(state.liveRecording ? 'live' : 'queue');
    });
    $('activityActionBtn').addEventListener('click', () => {
        if (state.liveRecording) state.liveAbort?.abort();
    });

    // Convert tab
    const dropzone = $('convertDropzone');
    const fileInput = $('convertFileInput');
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('drag-over'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'));
    dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('drag-over');
        const file = e.dataTransfer?.files?.[0];
        if (file) loadConvertFile(file);
    });
    fileInput.addEventListener('change', () => {
        if (fileInput.files?.[0]) loadConvertFile(fileInput.files[0]);
    });
    $('clearConvertFileBtn').addEventListener('click', () => {
        state.convertFile = null;
        if (state.convertObjectUrl) { URL.revokeObjectURL(state.convertObjectUrl); state.convertObjectUrl = null; }
        fileInput.value = '';
        $('convertFilePanel').classList.add('hidden');
        $('convertDropzone').classList.remove('hidden');
    });
    $('convFormatSelect').addEventListener('change', updateConvertControlVisibility);
    $('convActionBtn').addEventListener('click', () => runConvertAction(false));

    // Live tab
    $('liveInspectBtn').addEventListener('click', () => {
        const u = $('liveUrlInput').value.trim();
        if (u) loadLiveVariants(u);
    });
    $('liveStartBtn').addEventListener('click', startLiveRecording);
    $('liveStopBtn').addEventListener('click', () => state.liveAbort?.abort());

    // Queue tab
    $('batchAddBtn').addEventListener('click', enqueueBatchUrls);
    $('clearCompletedJobsBtn').addEventListener('click', () => queue.clearCompleted());

    // History modal
    $('historySearchInput').addEventListener('input', renderHistory);
    $('exportHistoryBtn').addEventListener('click', () => {
        triggerBlobDownload(new Blob([exportHistoryJson()], { type: 'application/json' }), 'omniscient-history.json');
    });
    $('clearHistoryBtn').addEventListener('click', () => {
        clearHistory();
        renderHistory();
        showToast('Local history cleared.', 'info');
    });

    // Settings modal
    $('concurrencyInput').addEventListener('input', (e) => {
        $('concurrencyVal').textContent = e.target.value;
    });
    $('maxJobsInput').addEventListener('input', (e) => {
        $('maxJobsVal').textContent = e.target.value;
    });
    $('testBridgeBtn').addEventListener('click', async () => {
        const raw = $('bridgeUrlInput').value.trim();
        $('bridgeTestResult').textContent = 'Testing connection…';
        const res = await checkBridgeHealth(raw);
        $('bridgeTestResult').textContent = res.online
            ? '✅ Connected and ready!'
            : `❌ Could not connect to ${raw || window.location.origin}`;
    });
    $('cleanOpfsBtn').addEventListener('click', async () => {
        const removed = await clearTempOpfsFiles();
        showToast(`Cleaned ${removed} temporary browser file${removed === 1 ? '' : 's'}.`, 'success');
        populateSettingsModal();
    });
    $('saveSettingsBtn').addEventListener('click', async () => {
        const saved = saveBridgeSettings({
            routingMode: $('routingModeSelect').value,
            bridgeUrl: $('bridgeUrlInput').value.trim(),
            concurrency: Number($('concurrencyInput').value) || 4,
            maxConcurrentJobs: Number($('maxJobsInput').value) || 2,
            preferDiskPicker: $('diskPickerToggle').checked
        });
        queue.setMaxConcurrent(saved.maxConcurrentJobs);
        saveFfmpegSettings({
            customBaseUrl: $('ffmpegBaseInput').value.trim(),
            allowCdnFallback: $('ffmpegCdnToggle').checked
        });
        closeModal($('settingsModal'));
        await refreshBridgeHealth();
        showToast('Settings saved.', 'success');
    });

    // Extra format consent
    $('confirmWasmCdnBtn').addEventListener('click', () => {
        saveFfmpegSettings({ allowCdnFallback: true });
        closeModal($('wasmConsentModal'));
        const fn = state.pendingCdnAction;
        state.pendingCdnAction = null;
        if (fn) fn();
    });

    // Global drag & drop onto window -> auto-opens Convert tab
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        dragDepth++;
        $('globalDropOverlay').classList.remove('hidden');
    });
    window.addEventListener('dragover', (e) => {
        if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    });
    window.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) $('globalDropOverlay').classList.add('hidden');
    });
    window.addEventListener('drop', (e) => {
        dragDepth = 0;
        $('globalDropOverlay').classList.add('hidden');
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        e.preventDefault();
        switchTab('convert');
        loadConvertFile(file);
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            ['settingsModal', 'historyModal', 'wasmConsentModal'].forEach((id) => {
                if (!$(id).classList.contains('hidden')) closeModal($(id));
            });
        }
    });

    // Web Share Target / query URL auto-fill
    const params = new URLSearchParams(window.location.search);
    const sharedCandidate = params.get('url') || params.get('text') || '';
    const extracted = sharedCandidate.match(/https?:\/\/[^\s]+/i)?.[0];

    // Auto-prune leftover OPFS temp files older than 2 hours from previous closed tabs
    clearTempOpfsFiles(2 * 60 * 60 * 1000).catch(() => {});

    // Check bridge health first, then auto-analyze shared URL if present
    refreshBridgeHealth().then(() => {
        if (extracted) {
            urlInput.value = extracted;
            updateInputChip();
            handleAnalyze(extracted);
        }
    });

    // Register Service Worker for offline PWA shell
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
}

document.addEventListener('DOMContentLoaded', init);
