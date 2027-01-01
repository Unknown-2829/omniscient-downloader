/**
 * Client-side Download & Conversion History (localStorage, zero server DB)
 */

const STORAGE_KEY = 'omniscient_history_v2';
const MAX_ITEMS = 100;

export function getHistory() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export function addHistoryEntry(entry) {
    try {
        const list = getHistory();
        const item = {
            id: entry.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            title: String(entry.title || entry.filename || 'Media'),
            filename: String(entry.filename || 'download'),
            url: entry.url || '',
            format: String(entry.format || '').toUpperCase(),
            quality: entry.quality || '',
            size: Number(entry.size) || 0,
            mode: entry.mode || 'offline', // 'offline' | 'online-redirect' | 'online-tunnel' | 'convert' | 'live'
            thumbnail: entry.thumbnail || '',
            timestamp: Date.now()
        };
        const updated = [item, ...list.filter((i) => i.id !== item.id)].slice(0, MAX_ITEMS);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        return updated;
    } catch {
        return getHistory();
    }
}

export function removeHistoryEntry(id) {
    try {
        const updated = getHistory().filter((i) => i.id !== id);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        return updated;
    } catch {
        return getHistory();
    }
}

export function clearHistory() {
    try {
        localStorage.removeItem(STORAGE_KEY);
    } catch {
        // Ignore
    }
    return [];
}

export function exportHistoryJson() {
    return JSON.stringify(getHistory(), null, 2);
}
