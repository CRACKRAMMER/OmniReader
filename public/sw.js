// Vite prepends CACHE_NAME and PRECACHE (path -> integrity) to the production worker.
self.addEventListener('install', event => {
    // addAll is atomic. Missing files and SPA fallbacks must fail the installation.
    const requests = Object.entries(PRECACHE).map(([path, integrity]) =>
        new Request(path, { integrity, cache: 'reload', mode: 'same-origin' }),
    );
    event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(requests)));
    // Keep the current worker and its lazy chunks until the last old tab closes.
});

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys
            .filter(key => key !== CACHE_NAME && key.startsWith('omnireader-shell-'))
            .map(key => caches.delete(key)));
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET' || request.headers.has('Authorization')) return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    // Only serve the app entry and exact build assets. No runtime caching of user requests.
    const entry = url.pathname === '/' || url.pathname === '/index.html';
    if (entry ? request.mode !== 'navigate' : url.search || !Object.hasOwn(PRECACHE, url.pathname)) return;
    const key = entry ? '/' : url.pathname;
    event.respondWith(caches.open(CACHE_NAME).then(async cache =>
        (await cache.match(key)) ?? fetch(request),
    ));
});
