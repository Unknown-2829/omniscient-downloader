/**
 * Reactive Download & Conversion Queue Manager
 * Supports pause / resume / cancel / retry, concurrency limit, and live speed sparkline history.
 */

import { generateId } from './media-utils.js';
import { createPauseController } from './downloader.js';

export function createQueueManager({ maxConcurrent = 2, onChange } = {}) {
    const jobs = new Map();
    const order = [];
    let activeCount = 0;
    let notifyTimer = null;

    const pruneOutputFiles = () => {
        // Keep at most 3 recent in-memory File/Blob references for 1-click "Convert"
        let kept = 0;
        for (const id of order) {
            const j = jobs.get(id);
            if (j?.outputFile) {
                kept++;
                if (kept > 3) j.outputFile = null;
            }
        }
    };

    const getSnapshot = () => order.map((id) => {
        const j = jobs.get(id);
        if (!j) return null;
        return {
            id: j.id,
            title: j.title,
            url: j.url,
            mode: j.mode,
            format: j.format,
            quality: j.quality,
            status: j.status,
            stage: j.stage,
            percent: j.percent,
            downloaded: j.downloaded,
            totalBytes: j.totalBytes,
            speed: j.speed,
            speedHistory: j.speedHistory,
            eta: j.eta,
            segmentText: j.segmentText,
            error: j.error,
            outputFilename: j.outputFilename,
            hasOutputFile: !!j.outputFile,
            canPause: j.canPause,
            createdAt: j.createdAt
        };
    }).filter(Boolean);

    const emit = (immediate = false) => {
        if (!onChange) return;
        if (immediate) {
            if (notifyTimer) { clearTimeout(notifyTimer); notifyTimer = null; }
            onChange(getSnapshot());
            return;
        }
        if (notifyTimer) return;
        notifyTimer = setTimeout(() => {
            notifyTimer = null;
            onChange(getSnapshot());
        }, 80);
    };

    const pump = () => {
        while (activeCount < maxConcurrent) {
            const nextId = order.find((id) => jobs.get(id)?.status === 'queued');
            if (!nextId) break;
            runJob(jobs.get(nextId));
        }
    };

    const runJob = async (job) => {
        activeCount++;
        job.status = 'running';
        job.error = null;
        job.abortController = new AbortController();
        job.pauseController = createPauseController();
        job.stage = 'Starting...';
        emit(true);

        const update = (patch) => {
            if (job.status === 'cancelled') return;
            Object.assign(job, patch);
            if (typeof patch.speed === 'number' && patch.speed >= 0) {
                job.speedHistory = [...job.speedHistory.slice(-29), patch.speed];
            }
            emit(false);
        };

        try {
            const result = await job.runner({
                signal: job.abortController.signal,
                pauseController: job.pauseController,
                update
            });

            if (job.abortController.signal.aborted) {
                job.status = 'cancelled';
                job.stage = 'Cancelled';
            } else {
                job.status = 'completed';
                job.percent = 100;
                job.speed = 0;
                job.eta = null;
                job.stage = 'Saved';
                if (result?.filename) job.outputFilename = result.filename;
                if (result?.bytes) job.downloaded = result.bytes;
                if (result?.outputFile && (result.outputFile.size || 0) <= 300 * 1024 * 1024) {
                    job.outputFile = result.outputFile;
                    pruneOutputFiles();
                }
            }
        } catch (err) {
            if (err?.name === 'AbortError' || job.abortController.signal.aborted) {
                job.status = 'cancelled';
                job.stage = 'Cancelled';
            } else {
                job.status = 'error';
                job.error = err?.message || 'Job failed';
                job.stage = 'Failed';
            }
        } finally {
            activeCount = Math.max(0, activeCount - 1);
            emit(true);
            pump();
        }
    };

    return {
        setMaxConcurrent(n) {
            maxConcurrent = Math.max(1, Math.min(4, Number(n) || 2));
            pump();
        },
        enqueue({ title, url = '', mode = 'offline', format = 'MP4', quality = '', canPause = true, runner }) {
            const id = generateId();
            const job = {
                id,
                title: title || 'Media Download',
                url,
                mode,
                format: String(format || '').toUpperCase(),
                quality,
                status: 'queued',
                stage: 'Queued',
                percent: 0,
                downloaded: 0,
                totalBytes: 0,
                speed: 0,
                speedHistory: [],
                eta: null,
                segmentText: '',
                error: null,
                outputFilename: '',
                outputFile: null,
                canPause,
                createdAt: Date.now(),
                abortController: null,
                pauseController: null,
                runner
            };
            jobs.set(id, job);
            order.unshift(id);
            emit(true);
            pump();
            return id;
        },
        pause(id) {
            const j = jobs.get(id);
            if (!j || j.status !== 'running' || !j.pauseController) return;
            j.pauseController.pause();
            j.status = 'paused';
            j.stage = 'Paused';
            j.speed = 0;
            emit(true);
        },
        resume(id) {
            const j = jobs.get(id);
            if (!j || j.status !== 'paused' || !j.pauseController) return;
            j.status = 'running';
            j.stage = 'Resuming...';
            j.pauseController.resume();
            emit(true);
        },
        cancel(id) {
            const j = jobs.get(id);
            if (!j) return;
            if (j.status === 'queued') {
                j.status = 'cancelled';
                j.stage = 'Cancelled';
                emit(true);
                return;
            }
            if (j.status === 'running' || j.status === 'paused') {
                j.pauseController?.resume();
                j.abortController?.abort();
                j.status = 'cancelled';
                j.stage = 'Cancelled';
                emit(true);
            }
        },
        retry(id) {
            const j = jobs.get(id);
            if (!j || (j.status !== 'error' && j.status !== 'cancelled')) return;
            j.status = 'queued';
            j.percent = 0;
            j.downloaded = 0;
            j.speed = 0;
            j.speedHistory = [];
            j.eta = null;
            j.error = null;
            j.outputFile = null;
            j.stage = 'Queued';
            emit(true);
            pump();
        },
        remove(id) {
            const j = jobs.get(id);
            if (j && (j.status === 'running' || j.status === 'paused')) {
                j.pauseController?.resume();
                j.abortController?.abort();
            }
            jobs.delete(id);
            const idx = order.indexOf(id);
            if (idx !== -1) order.splice(idx, 1);
            emit(true);
        },
        clearCompleted() {
            for (let i = order.length - 1; i >= 0; i--) {
                const j = jobs.get(order[i]);
                if (j && (j.status === 'completed' || j.status === 'cancelled')) {
                    jobs.delete(order[i]);
                    order.splice(i, 1);
                }
            }
            emit(true);
        },
        getById(id) {
            return jobs.get(id) || null;
        },
        getAll: getSnapshot,
        getCounts() {
            let active = 0;
            let queued = 0;
            let completed = 0;
            for (const j of jobs.values()) {
                if (j.status === 'running' || j.status === 'paused' || j.status === 'muxing') active++;
                else if (j.status === 'queued') queued++;
                else if (j.status === 'completed') completed++;
            }
            return { active, queued, completed, total: jobs.size };
        }
    };
}
