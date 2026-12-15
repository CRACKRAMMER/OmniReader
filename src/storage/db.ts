const DB_NAME = 'omnireader_v2';
const DB_VERSION = 1;

export const STORES = {
    BOOK_META: 'book_meta',
    BOOK_PAYLOADS: 'book_payloads',
    BOOK_RESOURCES: 'book_resources',
    READING_PROGRESS: 'reading_progress',
    ANNOTATIONS: 'annotations',
    COLLECTIONS: 'collections',
    READING_SESSIONS: 'reading_sessions',
    KV_SETTINGS: 'kv_settings',
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;
const resetListeners = new Set<() => void>();

export function onDbReset(listener: () => void): void {
    resetListeners.add(listener);
}

function requireIndexedDb(): IDBFactory {
    if (typeof globalThis.indexedDB === 'undefined') {
        throw new Error('IndexedDB is unavailable in this environment');
    }
    return globalThis.indexedDB;
}

export function openV2Database(): Promise<IDBDatabase> {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const request = requireIndexedDb().open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORES.BOOK_META)) {
                const store = db.createObjectStore(STORES.BOOK_META, { keyPath: 'id' });
                store.createIndex('by_lastOpenedAt', 'lastOpenedAt', { unique: false });
            }
            if (!db.objectStoreNames.contains(STORES.BOOK_PAYLOADS)) {
                db.createObjectStore(STORES.BOOK_PAYLOADS, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(STORES.BOOK_RESOURCES)) {
                const store = db.createObjectStore(STORES.BOOK_RESOURCES, {
                    keyPath: ['bookId', 'path'],
                });
                store.createIndex('by_book', 'bookId', { unique: false });
            }
            if (!db.objectStoreNames.contains(STORES.READING_PROGRESS)) {
                db.createObjectStore(STORES.READING_PROGRESS, { keyPath: 'bookId' });
            }
            if (!db.objectStoreNames.contains(STORES.ANNOTATIONS)) {
                const store = db.createObjectStore(STORES.ANNOTATIONS, { keyPath: 'id' });
                store.createIndex('by_book', 'bookId', { unique: false });
            }
            if (!db.objectStoreNames.contains(STORES.COLLECTIONS)) {
                db.createObjectStore(STORES.COLLECTIONS, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(STORES.READING_SESSIONS)) {
                const store = db.createObjectStore(STORES.READING_SESSIONS, { keyPath: 'id' });
                store.createIndex('by_book', 'bookId', { unique: false });
                store.createIndex('by_date', 'dateKey', { unique: false });
            }
            if (!db.objectStoreNames.contains(STORES.KV_SETTINGS)) {
                db.createObjectStore(STORES.KV_SETTINGS, { keyPath: 'key' });
            }
        };
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => {
                db.close();
                dbPromise = null;
            };
            resolve(db);
        };
        request.onerror = () => {
            dbPromise = null;
            reject(request.error ?? new Error('Failed to open IndexedDB omnireader_v2'));
        };
    });
    return dbPromise;
}

export async function resetDbHandleForTests(): Promise<void> {
    for (const fn of resetListeners) {
        try {
            fn();
        } catch {
            // ignore cache clear errors
        }
    }
    if (dbPromise) {
        try {
            const db = await dbPromise;
            db.close();
        } catch {
            // ignore open failure during teardown
        }
        dbPromise = null;
    }
}

export async function runTx<T>(
    storeNames: string | string[],
    mode: IDBTransactionMode,
    executor: (stores: Record<string, IDBObjectStore>) => Promise<T> | T,
): Promise<T> {
    const db = await openV2Database();
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const tx = db.transaction(names, mode);
    const map: Record<string, IDBObjectStore> = {};
    for (const name of names) {
        map[name] = tx.objectStore(name);
    }
    const completion = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    });
    let result: T;
    try {
        result = await executor(map);
    } catch (err) {
        completion.catch(() => {});
        try {
            tx.abort();
        } catch {
            // Transaction may already be finished/aborted
        }
        throw err;
    }
    await completion;
    return result;
}

export function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
}
