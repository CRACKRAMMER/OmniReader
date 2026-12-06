const CACHE_NAME = 'omnireader-shell-v4';
const MAX_CACHE_ENTRIES = 80;
const APP_SHELL_URLS = [
    '/',
    '/index.html',
    '/favicon.svg',
    '/icon-192.png',
    '/apple-touch-icon.png',
    '/manifest.webmanifest',
];

self.addEventListener('install', event => {
    event.waitUntil(
        caches
            .open(CACHE_NAME)
            .then(cache => cache.addAll(APP_SHELL_URLS).catch(() => undefined))
            .then(() => self.skipWaiting()),
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches
            .keys()
            .then(keys =>
                Promise.all(
                    keys
                        .filter(key => key !== CACHE_NAME && key.startsWith('omnireader-shell-'))
                        .map(key => caches.delete(key)),
                ),
            )
            .then(() => self.clients.claim()),
    );
});

function isBypassPath(pathname) {
    return (
        pathname.startsWith('/protocol/') ||
        pathname.startsWith('/.well-known/') ||
        pathname === '/auth/callback' ||
        pathname.startsWith('/auth/callback/') ||
        pathname.startsWith('/api/') ||
        pathname === '/healthz'
    );
}

function isImmutableStaticPath(pathname) {
    return pathname.startsWith('/assets/') || pathname.startsWith('/pdfjs/');
}

function isRevalidatedShellAsset(pathname) {
    return (
        pathname === '/favicon.svg' ||
        pathname === '/manifest.webmanifest' ||
        pathname === '/icon-192.png' ||
        pathname === '/apple-touch-icon.png'
    );
}

async function trimCache(cache) {
    const keys = await cache.keys();
    if (keys.length <= MAX_CACHE_ENTRIES) return;
    const toEvict = keys.length - MAX_CACHE_ENTRIES;
    for (let i = 0; i < toEvict; i++) {
        const req = keys[i];
        const url = new URL(req.url);
        if (APP_SHELL_URLS.includes(url.pathname)) continue;
        await cache.delete(req);
    }
}

self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    // Never cache OBLP protocol API, discovery, OAuth callbacks, or health checks
    if (isBypassPath(url.pathname)) {
        return;
    }

    if (request.mode === 'navigate') {
        event.respondWith(
            fetch(request)
                .then(response => {
                    const ct = (response.headers.get('content-type') || '').toLowerCase();
                    if (
                        response &&
                        response.status === 200 &&
                        response.type === 'basic' &&
                        ct.includes('text/html')
                    ) {
                        const clone = response.clone();
                        event.waitUntil(
                            caches
                                .open(CACHE_NAME)
                                .then(cache => cache.put('/index.html', clone))
                                .catch(() => undefined),
                        );
                    }
                    return response;
                })
                .catch(async () => {
                    const cache = await caches.open(CACHE_NAME);
                    return (
                        (await cache.match('/index.html')) ||
                        (await cache.match('/')) ||
                        new Response('Offline', { status: 503, statusText: 'Offline' })
                    );
                }),
        );
        return;
    }

    if (isImmutableStaticPath(url.pathname)) {
        event.respondWith(
            caches.open(CACHE_NAME).then(async cache => {
                const cached = await cache.match(request);
                if (cached) return cached;
                const response = await fetch(request);
                if (response && response.status === 200 && response.type === 'basic') {
                    const clone = response.clone();
                    event.waitUntil(
                        cache
                            .put(request, clone)
                            .then(() => trimCache(cache))
                            .catch(() => undefined),
                    );
                }
                return response;
            }),
        );
        return;
    }

    if (isRevalidatedShellAsset(url.pathname)) {
        event.respondWith(
            fetch(request)
                .then(response => {
                    if (response && response.status === 200 && response.type === 'basic') {
                        const clone = response.clone();
                        event.waitUntil(
                            caches
                                .open(CACHE_NAME)
                                .then(cache => cache.put(request, clone))
                                .catch(() => undefined),
                        );
                    }
                    return response;
                })
                .catch(async () => {
                    const cache = await caches.open(CACHE_NAME);
                    return (
                        (await cache.match(request)) ||
                        new Response('Offline', { status: 503, statusText: 'Offline' })
                    );
                }),
        );
    }
});
