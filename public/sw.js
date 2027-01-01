/**
 * Omniscient Service Worker
 * Caches app shell for instant offline launch (local convert/HLS/DASH tools).
 * Never intercepts /api/* or cross-origin media streams.
 */

const CACHE_NAME = 'omniscient-shell-v3.1';
const SHELL_ASSETS = [
    '/',
    '/index.html',
    '/manifest.json',
    '/styles/main.css',
    '/js/app.js',
    '/js/icons.js',
    '/js/engine/classifier.js',
    '/js/engine/storage.js',
    '/js/engine/downloader.js',
    '/js/engine/media-utils.js',
    '/js/engine/hls-engine.js',
    '/js/engine/dash-engine.js',
    '/js/engine/ffmpeg-engine.js',
    '/js/engine/queue-manager.js',
    '/js/engine/smart-router.js',
    '/js/engine/history.js',
    '/js/ui/toast.js',
    '/js/ui/modal.js',
    '/js/ui/sparkline.js',
    '/js/ui/ambient.js'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            // Use allSettled so one transient fetch failure does not abort the entire SW install
            .then((cache) => Promise.allSettled(SHELL_ASSETS.map((asset) => cache.add(asset))))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    // Only cache same-origin app shell assets; never touch /api/* or external streams
    if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

    event.respondWith(
        fetch(req)
            .then((res) => {
                if (res && res.ok && res.type === 'basic') {
                    const copy = res.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
                }
                return res;
            })
            .catch(() => caches.match(req).then((cached) => cached || caches.match('/index.html')))
    );
});
