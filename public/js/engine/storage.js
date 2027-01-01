/**
 * Adaptive Zero-RAM Client Storage Writer
 * Priority:
 *   1. File System Access API (showSaveFilePicker) — streams straight to user disk
 *   2. OPFS (Origin Private File System) — handles multi-GB files inside browser sandbox disk
 *   3. In-memory Blob chunks fallback — works everywhere
 */

import { generateId, sanitizeFilename } from './media-utils.js';

export function supportsFileSystemAccess() {
    return typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function';
}

export function supportsOPFS() {
    return typeof navigator !== 'undefined' &&
        navigator.storage &&
        typeof navigator.storage.getDirectory === 'function';
}

export async function getStorageEstimate() {
    try {
        if (navigator.storage && navigator.storage.estimate) {
            const est = await navigator.storage.estimate();
            return {
                usage: est.usage || 0,
                quota: est.quota || 0,
                available: Math.max(0, (est.quota || 0) - (est.usage || 0))
            };
        }
    } catch {
        // Ignore
    }
    return null;
}

export function triggerBlobDownload(blob, filename) {
    const safeName = sanitizeFilename(filename, 'omniscient-download');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName;
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Delay revoke so mobile Safari/Chrome finish reading the object URL
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function saveBytesToDisk(bytesOrBlob, filename, mimeType = 'application/octet-stream') {
    const blob = bytesOrBlob instanceof Blob
        ? bytesOrBlob
        : new Blob([bytesOrBlob], { type: mimeType });
    triggerBlobDownload(blob, filename);
}

/**
 * Cleans up leftover temporary OPFS files (optionally only those older than maxAgeMs).
 */
export async function clearTempOpfsFiles(maxAgeMs = 0) {
    if (!supportsOPFS()) return 0;
    let removed = 0;
    const cutoff = maxAgeMs > 0 ? Date.now() - maxAgeMs : Infinity;
    try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('omniscient-tmp', { create: true });
        for await (const [name, handle] of dir.entries()) {
            if (maxAgeMs > 0 && handle.kind === 'file') {
                try {
                    const f = await handle.getFile();
                    if (f.lastModified > cutoff) continue;
                } catch {
                    continue;
                }
            }
            await dir.removeEntry(name).catch(() => {});
            removed++;
        }
    } catch {
        // Ignore
    }
    return removed;
}

/**
 * Creates a streaming file writer that avoids blowing up tab RAM for large videos.
 */
export async function createStreamWriter(filename, mimeType = 'application/octet-stream', options = {}) {
    const safeName = sanitizeFilename(filename, 'omniscient-media');
    const { preferDiskPicker = false, autoSave = true } = options;

    // 1. Direct File System Access API (only when explicitly triggered from user click)
    if (preferDiskPicker && supportsFileSystemAccess()) {
        try {
            const ext = safeName.includes('.') ? '.' + safeName.split('.').pop() : '.mp4';
            const handle = await window.showSaveFilePicker({
                suggestedName: safeName,
                types: [{
                    description: 'Media File',
                    accept: { [mimeType]: [ext] }
                }]
            });
            const writable = await handle.createWritable();
            let bytesWritten = 0;

            return {
                mode: 'fs-access',
                filename: handle.name || safeName,
                get bytesWritten() { return bytesWritten; },
                async write(chunk) {
                    const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
                    await writable.write(data);
                    bytesWritten += data.byteLength;
                },
                async writeAt(position, chunk) {
                    const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
                    await writable.write({ type: 'write', position, data });
                    if (position + data.byteLength > bytesWritten) bytesWritten = position + data.byteLength;
                },
                async reset() {
                    if (typeof writable.truncate === 'function') await writable.truncate(0);
                    if (typeof writable.seek === 'function') await writable.seek(0);
                    bytesWritten = 0;
                },
                async finalize() {
                    await writable.close();
                    return { savedDirectly: true, filename: handle.name || safeName, bytesWritten, mode: 'fs-access' };
                },
                async abort() {
                    await writable.abort().catch(() => {});
                }
            };
        } catch (err) {
            // User cancelled save dialog or browser denied; fall through or rethrow cancellation
            if (err && err.name === 'AbortError') {
                throw err;
            }
        }
    }

    // 2. Origin Private File System (OPFS) — sandbox disk, zero RAM bloat
    if (supportsOPFS()) {
        try {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle('omniscient-tmp', { create: true });
            const tmpName = `${generateId()}-${safeName}`;
            const fileHandle = await dir.getFileHandle(tmpName, { create: true });
            if (typeof fileHandle.createWritable === 'function') {
                const writable = await fileHandle.createWritable();
                let bytesWritten = 0;

                const cleanup = async () => {
                    await dir.removeEntry(tmpName).catch(() => {});
                };

                return {
                    mode: 'opfs',
                    filename: safeName,
                    get bytesWritten() { return bytesWritten; },
                    async write(chunk) {
                        const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
                        await writable.write(data);
                        bytesWritten += data.byteLength;
                    },
                    async writeAt(position, chunk) {
                        const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
                        await writable.write({ type: 'write', position, data });
                        if (position + data.byteLength > bytesWritten) bytesWritten = position + data.byteLength;
                    },
                    async reset() {
                        if (typeof writable.truncate === 'function') await writable.truncate(0);
                        if (typeof writable.seek === 'function') await writable.seek(0);
                        bytesWritten = 0;
                    },
                    async finalize({ returnFile = false } = {}) {
                        await writable.close();
                        const file = await fileHandle.getFile();
                        if (returnFile) {
                            return { savedDirectly: false, file, filename: safeName, bytesWritten: file.size, mode: 'opfs', cleanup };
                        }
                        if (autoSave) {
                            triggerBlobDownload(file, safeName);
                            // Keep temporary file briefly so browser finishes reading blob reference
                            setTimeout(cleanup, 120_000);
                        } else {
                            await cleanup();
                        }
                        return { savedDirectly: autoSave, file: null, filename: safeName, bytesWritten: file.size, mode: 'opfs', cleanup };
                    },
                    async abort() {
                        await writable.abort().catch(() => {});
                        await cleanup();
                    }
                };
            }
        } catch {
            // Fall through to Blob chunks
        }
    }

    // 3. In-memory Blob chunks fallback
    const chunks = [];
    let bytesWritten = 0;

    return {
        mode: 'memory',
        filename: safeName,
        get bytesWritten() { return bytesWritten; },
        async write(chunk) {
            const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            chunks.push(data);
            bytesWritten += data.byteLength;
        },
        async writeAt(position, chunk) {
            // Sequential fallback when writeAt isn't supported
            const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            chunks.push(data);
            bytesWritten += data.byteLength;
        },
        async reset() {
            chunks.length = 0;
            bytesWritten = 0;
        },
        async finalize({ returnFile = false } = {}) {
            const blob = new Blob(chunks, { type: mimeType });
            chunks.length = 0;
            if (returnFile) {
                return { savedDirectly: false, file: blob, filename: safeName, bytesWritten: blob.size, mode: 'memory', cleanup: async () => {} };
            }
            if (autoSave) {
                triggerBlobDownload(blob, safeName);
            }
            return { savedDirectly: autoSave, file: null, filename: safeName, bytesWritten: blob.size, mode: 'memory', cleanup: async () => {} };
        },
        async abort() {
            chunks.length = 0;
        }
    };
}
