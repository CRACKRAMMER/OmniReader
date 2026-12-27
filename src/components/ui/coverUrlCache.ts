import { onDbReset } from '../../storage/db.ts';
import { getBookCoverBlob } from '../../storage/repositories.ts';

// Shared ref-counted LRU cache for local cover Object URLs so navigating Desk <-> Shelf
// never recreates or re-decodes blobs, and active mounted <img> elements are never revoked
// underneath large shelves (>128 books).
const MAX_LOCAL_COVER_URLS = 128;
export const localCoverUrlCache = new Map<string, string>();
const localCoverRefCounts = new Map<string, number>();
const localCoverInflight = new Map<string, Promise<string | null>>();

function revokeObjectUrlSafe(url: string | undefined): void {
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
    }
}

function trimLocalCoverCache(): void {
    if (localCoverUrlCache.size <= MAX_LOCAL_COVER_URLS) return;
    for (const [key, url] of Array.from(localCoverUrlCache.entries())) {
        if (localCoverUrlCache.size <= MAX_LOCAL_COVER_URLS) break;
        if ((localCoverRefCounts.get(key) ?? 0) > 0) continue;
        localCoverUrlCache.delete(key);
        revokeObjectUrlSafe(url);
    }
}

function rememberLocalCoverUrl(key: string, url: string): string {
    localCoverUrlCache.delete(key);
    localCoverUrlCache.set(key, url);
    trimLocalCoverCache();
    return url;
}

export function retainLocalCoverUrl(key: string): void {
    if (!key) return;
    localCoverRefCounts.set(key, (localCoverRefCounts.get(key) ?? 0) + 1);
    const existing = localCoverUrlCache.get(key);
    if (existing) {
        // Touch recency without revoking
        localCoverUrlCache.delete(key);
        localCoverUrlCache.set(key, existing);
    }
}

export function releaseLocalCoverUrl(key: string): void {
    if (!key) return;
    const next = (localCoverRefCounts.get(key) ?? 0) - 1;
    if (next <= 0) {
        localCoverRefCounts.delete(key);
        trimLocalCoverCache();
    } else {
        localCoverRefCounts.set(key, next);
    }
}

export function evictLocalCoverUrlByKey(key: string): void {
    localCoverInflight.delete(key);
    const existing = localCoverUrlCache.get(key);
    if (existing) {
        localCoverUrlCache.delete(key);
        revokeObjectUrlSafe(existing);
    }
}

export function invalidateLocalCoverUrlCache(bookId?: string): void {
    for (const key of new Set([...localCoverUrlCache.keys(), ...localCoverInflight.keys()])) {
        if (!bookId || key.startsWith(`blob:${bookId}:`) || key.startsWith(`idb:${bookId}:`)) {
            evictLocalCoverUrlByKey(key);
        }
    }
}

onDbReset(() => {
    invalidateLocalCoverUrlCache();
    localCoverRefCounts.clear();
    localCoverInflight.clear();
});

export async function resolveLocalCoverUrl(
    cacheKey: string,
    bookId: string,
    inlineBlob?: Blob,
): Promise<string | null> {
    const cached = localCoverUrlCache.get(cacheKey);
    if (cached) {
        rememberLocalCoverUrl(cacheKey, cached);
        return cached;
    }
    const inflight = localCoverInflight.get(cacheKey);
    if (inflight) return inflight;

    // Defer even the inline Blob path until the request has been registered.
    const promise: Promise<string | null> = Promise.resolve().then(async () => {
        const blob = inlineBlob ?? (await getBookCoverBlob(bookId));
        if (localCoverInflight.get(cacheKey) !== promise || !blob ||
            typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
            return null;
        }
        return rememberLocalCoverUrl(cacheKey, URL.createObjectURL(blob));
    }).catch(() => null);
    localCoverInflight.set(cacheKey, promise);
    try {
        return await promise;
    } finally {
        if (localCoverInflight.get(cacheKey) === promise) localCoverInflight.delete(cacheKey);
    }
}
