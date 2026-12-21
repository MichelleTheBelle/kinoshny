// Service worker «Киношного»: кэширует публичную статику для работы офлайн.
// Персональные данные (снимок Кинопоиска) лежат в IndexedDB, а films-data.js /
// ratings-data.js и /api/ не кэшируются, чтобы не показывать устаревшие данные.
const CACHE_NAME = 'kinoshny-shell-v6';
const SHELL_ASSETS = [
    './',
    './index.html',
    './ratings.html',
    './extension.html',
    './manifest.webmanifest',
    './css/ui.css',
    './utils.js',
    './logic/core.js',
    './logic/films.js',
    './logic/forecast.js',
    './logic/snapshot.js',
    './js/ui.js',
    './js/theme.js',
    './js/server-client.js',
    './js/snapshot-store.js',
    './js/data-source.js',
    './js/snapshot-ui.js',
    './js/pwa.js',
    './js/films-page.js',
    './js/ratings-page.js',
    './icons/icon.svg',
    './icons/icon-192.png',
    './icons/icon-512.png'
];
const SHELL_PATHS = new Set(SHELL_ASSETS
    .filter(item => item !== './')
    .map(item => new URL(item, self.registration.scope).pathname));

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(SHELL_ASSETS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

async function handleNavigation(request) {
    try {
        const response = await fetch(request);
        if (response && response.ok) return response;
    } catch {
        // офлайн — отдаём сохранённую страницу
    }

    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;

    const url = new URL(request.url);
    let fallbackPage = './index.html';
    if (/\/ratings(?:\.html)?$/.test(url.pathname)) {
        fallbackPage = './ratings.html';
    } else if (/\/extension(?:\.html)?$/.test(url.pathname)) {
        fallbackPage = './extension.html';
    }
    const fallback = await caches.match(fallbackPage);
    return fallback || new Response('Нет подключения к интернету.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
}

async function handleAsset(request) {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;

    try {
        const response = await fetch(request);
        if (response && response.ok && response.type === 'basic') {
            const cache = await caches.open(CACHE_NAME);
            cache.put(request, response.clone());
        }
        return response;
    } catch {
        return new Response('', { status: 504 });
    }
}

self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    if (request.mode === 'navigate') {
        event.respondWith(handleNavigation(request));
        return;
    }

    if (url.pathname.startsWith(new URL('./api/', self.registration.scope).pathname)) return;

    const relative = url.pathname.startsWith(self.registration.scope)
        ? url.pathname
        : url.pathname;

    if (SHELL_PATHS.has(relative)) {
        event.respondWith(handleAsset(request));
    }
});
