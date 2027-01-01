/**
 * High-Performance Concurrent Fetch & Stream Downloader
 * Features:
 *   - AbortController cancellation
 *   - Pause / Resume controller
 *   - Exponential backoff retries (handles HTTP 429 & transient 5xx)
 *   - Ordered commit buffer so concurrent segments write sequentially with low RAM
 *   - Smoothed live speed & ETA reporting
 *   - CORS probe utility
 */

export function createPauseController() {
    let paused = false;
    let resolvers = [];

    return {
        get isPaused() { return paused; },
        pause() { paused = true; },
        resume() {
            if (!paused) return;
            paused = false;
            const list = resolvers;
            resolvers = [];
            list.forEach((fn) => fn());
        },
        async waitIfPaused(signal) {
            while (paused) {
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                await new Promise((resolve, reject) => {
                    const onAbort = () => {
                        resolvers = resolvers.filter((r) => r !== done);
                        reject(new DOMException('Aborted', 'AbortError'));
                    };
                    const done = () => {
                        signal?.removeEventListener('abort', onAbort);
                        resolve();
                    };
                    resolvers.push(done);
                    signal?.addEventListener('abort', onAbort, { once: true });
                });
            }
        }
    };
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export async function fetchWithRetry(url, options = {}, retries = 3, signal) {
    let attempt = 0;
    let lastError = null;

    while (attempt <= retries) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        try {
            const res = await fetch(url, { ...options, signal });
            if (res.ok || res.status === 206) return res;

            if ((res.status === 429 || res.status >= 500) && attempt < retries) {
                const retryAfter = Number(res.headers.get('Retry-After'));
                const delay = Number.isFinite(retryAfter) && retryAfter > 0
                    ? Math.min(retryAfter * 1000, 10_000)
                    : 400 * Math.pow(2.2, attempt);
                attempt++;
                await sleep(delay, signal);
                continue;
            }
            throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
        } catch (err) {
            if (err && err.name === 'AbortError') throw err;
            lastError = err;
            if (attempt >= retries) break;
            attempt++;
            await sleep(400 * Math.pow(2.2, attempt - 1), signal);
        }
    }
    throw lastError || new Error('Network request failed');
}

/**
 * Probes whether a URL is CORS-accessible directly from the browser.
 */
export async function probeUrlCors(url, { timeoutMs = 6000, fetchTextIfManifest = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        // Use GET with small Range when possible to avoid servers that reject HEAD
        const res = await fetch(url, {
            method: fetchTextIfManifest ? 'GET' : 'HEAD',
            mode: 'cors',
            signal: controller.signal
        });
        clearTimeout(timer);

        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        const contentLength = Number(res.headers.get('content-length')) || 0;
        const acceptRanges = (res.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');
        let text = null;

        if (fetchTextIfManifest && res.ok) {
            text = await res.text();
        }

        return {
            ok: res.ok,
            corsOk: true,
            status: res.status,
            contentType,
            contentLength,
            acceptRanges,
            text,
            finalUrl: res.url || url
        };
    } catch (err) {
        clearTimeout(timer);
        if (err && err.name === 'AbortError') {
            return { ok: false, corsOk: false, timedOut: true, error: 'Connection timed out' };
        }
        // Fallback: if HEAD failed due to CORS/405, retry tiny Range GET
        if (!fetchTextIfManifest) {
            const c2 = new AbortController();
            const t2 = setTimeout(() => c2.abort(), timeoutMs);
            try {
                const res = await fetch(url, {
                    method: 'GET',
                    headers: { Range: 'bytes=0-1' },
                    mode: 'cors',
                    signal: c2.signal
                });
                clearTimeout(t2);
                const contentRange = res.headers.get('content-range') || '';
                const totalMatch = contentRange.match(/\/(\d+)$/);
                const contentLength = totalMatch
                    ? Number(totalMatch[1])
                    : Number(res.headers.get('content-length')) || 0;
                // Cancel body immediately
                res.body?.cancel?.().catch(() => {});
                return {
                    ok: res.ok || res.status === 206,
                    corsOk: true,
                    status: res.status,
                    contentType: (res.headers.get('content-type') || '').toLowerCase(),
                    contentLength,
                    acceptRanges: res.status === 206 || (res.headers.get('accept-ranges') || '').includes('bytes'),
                    finalUrl: res.url || url
                };
            } catch {
                clearTimeout(t2);
            }
        }
        return {
            ok: false,
            corsOk: false,
            corsBlocked: true,
            error: err?.message || 'Blocked by CORS or network error'
        };
    }
}

/**
 * Streams a direct URL straight into a StreamWriter with live speed/ETA & pause/resume.
 */
export async function downloadDirectStream(url, writer, options = {}) {
    const {
        signal,
        pauseController,
        onProgress,
        retries = 2,
        acceptRanges = false
    } = options;

    let downloaded = 0;
    let totalBytes = 0;
    const startTime = performance.now();
    let lastReportTime = startTime;
    let lastReportBytes = 0;
    let smoothedSpeed = 0;

    const report = (force = false) => {
        const now = performance.now();
        const elapsed = (now - lastReportTime) / 1000;
        if (!force && elapsed < 0.15) return;

        const instSpeed = elapsed > 0 ? (downloaded - lastReportBytes) / elapsed : 0;
        smoothedSpeed = smoothedSpeed === 0 ? instSpeed : smoothedSpeed * 0.65 + instSpeed * 0.35;
        lastReportTime = now;
        lastReportBytes = downloaded;

        const remaining = totalBytes > downloaded ? totalBytes - downloaded : 0;
        const eta = smoothedSpeed > 100 && remaining > 0 ? remaining / smoothedSpeed : null;
        const percent = totalBytes > 0 ? Math.min(99.5, (downloaded / totalBytes) * 100) : null;

        onProgress?.({
            downloaded,
            totalBytes,
            percent,
            speed: smoothedSpeed,
            eta,
            elapsedSec: (now - startTime) / 1000
        });
    };

    // Reconnects cleanly with HTTP Range after Pause on range-capable servers
    while (true) {
        if (pauseController) {
            await pauseController.waitIfPaused(signal);
        }
        if (signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const headers = {};
        if (acceptRanges && downloaded > 0) {
            headers.Range = `bytes=${downloaded}-`;
        }

        const res = await fetchWithRetry(url, { headers, mode: 'cors' }, retries, signal);
        if (downloaded === 0) {
            const cl = Number(res.headers.get('content-length')) || 0;
            const cr = res.headers.get('content-range') || '';
            const crMatch = cr.match(/\/(\d+)$/);
            totalBytes = crMatch ? Number(crMatch[1]) : cl;
        } else if (res.status === 200) {
            // Server ignored Range header — truncate/reset writer before restarting from byte 0
            if (typeof writer.reset === 'function') {
                await writer.reset();
            } else {
                throw new Error('Server ignored Range resume header and writer cannot restart cleanly.');
            }
            downloaded = 0;
            const cl = Number(res.headers.get('content-length')) || 0;
            if (cl > 0) totalBytes = cl;
        }

        if (!res.body || !res.body.getReader) {
            const buf = new Uint8Array(await res.arrayBuffer());
            await writer.write(buf);
            downloaded += buf.byteLength;
            totalBytes = totalBytes || downloaded;
            report(true);
            return { downloaded, totalBytes };
        }

        const reader = res.body.getReader();
        let reconnectingAfterPause = false;
        try {
            while (true) {
                if (pauseController?.isPaused) {
                    if (acceptRanges && downloaded > 0) {
                        // Drop idle HTTP connection so keep-alive timeout never breaks long pauses
                        await reader.cancel().catch(() => {});
                        reconnectingAfterPause = true;
                        break;
                    }
                    await pauseController.waitIfPaused(signal);
                }
                if (signal?.aborted) {
                    await reader.cancel().catch(() => {});
                    throw new DOMException('Aborted', 'AbortError');
                }
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                    await writer.write(value);
                    downloaded += value.byteLength;
                    report(false);
                }
            }
        } finally {
            reader.releaseLock?.();
        }

        if (!reconnectingAfterPause) break;
    }

    report(true);
    return { downloaded, totalBytes: totalBytes || downloaded };
}

/**
 * Downloads an ordered list of segment descriptors concurrently while committing
 * bytes to the writer strictly in index order to avoid memory bloat.
 */
export async function downloadSegmentsConcurrent(segments, options = {}) {
    const {
        concurrency = 4,
        retries = 3,
        signal,
        pauseController,
        transformSegment,
        onSegmentReady,
        onProgress
    } = options;

    const total = segments.length;
    if (total === 0) return { bytesDownloaded: 0, completed: 0 };

    const workerCount = Math.max(1, Math.min(concurrency, total, 8));
    let nextIndex = 0;
    let commitIndex = 0;
    let completed = 0;
    let bytesDownloaded = 0;
    let failedError = null;

    // Out-of-order staging map (released immediately when commitIndex advances)
    const pending = new Map();
    let flushing = false;

    const startTime = performance.now();
    let lastReportTime = startTime;
    let lastReportBytes = 0;
    let smoothedSpeed = 0;

    const report = (force = false) => {
        const now = performance.now();
        const elapsed = (now - lastReportTime) / 1000;
        if (!force && elapsed < 0.15) return;

        const instSpeed = elapsed > 0 ? (bytesDownloaded - lastReportBytes) / elapsed : 0;
        smoothedSpeed = smoothedSpeed === 0 ? instSpeed : smoothedSpeed * 0.6 + instSpeed * 0.4;
        lastReportTime = now;
        lastReportBytes = bytesDownloaded;

        const percent = (completed / total) * 100;
        const avgPerSeg = completed > 0 ? bytesDownloaded / completed : 0;
        const estRemainingBytes = avgPerSeg * (total - completed);
        const eta = smoothedSpeed > 100 && estRemainingBytes > 0 ? estRemainingBytes / smoothedSpeed : null;

        onProgress?.({
            completed,
            total,
            percent: Math.min(99.9, percent),
            bytesDownloaded,
            speed: smoothedSpeed,
            eta,
            elapsedSec: (now - startTime) / 1000
        });
    };

    const flushPending = async () => {
        if (flushing) return;
        flushing = true;
        try {
            while (pending.has(commitIndex)) {
                const data = pending.get(commitIndex);
                pending.delete(commitIndex);
                await onSegmentReady(data, commitIndex, segments[commitIndex]);
                commitIndex++;
            }
        } finally {
            flushing = false;
        }
    };

    const worker = async () => {
        while (true) {
            if (failedError || signal?.aborted) return;
            if (pauseController) {
                await pauseController.waitIfPaused(signal);
            }
            // Soft backpressure so out-of-order buffer never eats too much RAM
            while (pending.size >= workerCount * 3 && !failedError && !signal?.aborted) {
                await sleep(40, signal);
            }

            const idx = nextIndex++;
            if (idx >= total) return;
            const seg = segments[idx];

            try {
                const headers = {};
                if (seg.range) {
                    headers.Range = `bytes=${seg.range.start}-${seg.range.end}`;
                }
                const res = await fetchWithRetry(seg.url, { headers, mode: 'cors' }, retries, signal);
                let data = new Uint8Array(await res.arrayBuffer());
                if (transformSegment) {
                    data = await transformSegment(data, seg, idx);
                }
                bytesDownloaded += data.byteLength;
                completed++;
                pending.set(idx, data);
                await flushPending();
                report(false);
            } catch (err) {
                if (err?.name === 'AbortError') return;
                failedError = err;
                throw err;
            }
        }
    };

    try {
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        await flushPending();
    } catch (err) {
        throw failedError || err;
    }

    if (failedError) throw failedError;
    report(true);
    return { bytesDownloaded, completed };
}
