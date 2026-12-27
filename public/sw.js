// Vite prepends CACHE_NAME and PRECACHE (path -> integrity) to the production worker.
const PRECACHE_PREFIX = 'omnireader-shell-';
const FETCH_CONCURRENCY = 6;

async function computeSha256Integrity(response) {
    const buf = await response.clone().arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    const bytes = new Uint8Array(digest);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)));
    }
    return `sha256-${btoa(binary)}`;
}

async function installIncrementalPrecache() {
    const targetCache = await caches.open(CACHE_NAME);
    const allKeys = await caches.keys();
    const priorCaches = await Promise.all(
        allKeys
            .filter(key => key !== CACHE_NAME && key.startsWith(PRECACHE_PREFIX))
            .map(key => caches.open(key)),
    );

    const toFetch = [];
    for (const [path, expectedIntegrity] of Object.entries(PRECACHE)) {
        // 1. Resume check: already present & verified in current target cache?
        const existing = await targetCache.match(path);
        if (existing) {
            try {
                if ((await computeSha256Integrity(existing)) === expectedIntegrity) {
                    continue;
                }
            } catch {
                // Re-fetch if unreadable
            }
        }
        // 2. Lossless incremental reuse from previous shell caches (cryptographically verified).
        let reused = false;
        for (const prev of priorCaches) {
            const hit = await prev.match(path);
            if (!hit) continue;
            try {
                if ((await computeSha256Integrity(hit)) === expectedIntegrity) {
                    await targetCache.put(path, hit);
                    reused = true;
                    break;
                }
            } catch {
                // Ignore corrupted prior entry and fetch fresh
            }
        }
        if (!reused) {
            toFetch.push([path, expectedIntegrity]);
        }
    }

    // 3. Fetch only changed/missing assets with bounded concurrency. Any failure aborts install atomically.
    let cursor = 0;
    const worker = async () => {
        while (cursor < toFetch.length) {
            const idx = cursor++;
            const [path, integrity] = toFetch[idx];
            const req = new Request(path, { integrity, cache: 'reload', mode: 'same-origin' });
            const res = await fetch(req);
            if (!res.ok || res.type !== 'basic') {
                throw new Error(`Precache fetch failed for ${path}: HTTP ${res.status}`);
            }
            await targetCache.put(path, res);
        }
    };
    const workers = Array.from(
        { length: Math.min(FETCH_CONCURRENCY, toFetch.length) },
        () => worker(),
    );
    await Promise.all(workers);
}

self.addEventListener('install', event => {
    event.waitUntil(installIncrementalPrecache());
    // Keep the current worker and its lazy chunks until the last old tab closes.
});

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(
            keys
                .filter(key => key !== CACHE_NAME && key.startsWith(PRECACHE_PREFIX))
                .map(key => caches.delete(key)),
        );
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
    event.respondWith(
        caches.open(CACHE_NAME).then(async cache => (await cache.match(key)) ?? fetch(request)),
    );
});
