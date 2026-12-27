export const DB_NAME = 'omnireader_v2';
export const DB_VERSION = 2;

export const STORES = {
    BOOK_META: 'book_meta',
    BOOK_COVERS: 'book_covers',
    BOOK_PAYLOADS: 'book_payloads',
    BOOK_RESOURCES: 'book_resources',
    READING_PROGRESS: 'reading_progress',
    ANNOTATIONS: 'annotations',
    COLLECTIONS: 'collections',
    READING_SESSIONS: 'reading_sessions',
    KV_SETTINGS: 'kv_settings',
    ASSETS: 'assets',
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;
const resetListeners = new Set<() => void>();
const blockedListeners = new Set<() => void>();

export function onDatabaseBlocked(listener: () => void): () => void {
    blockedListeners.add(listener);
    return () => { blockedListeners.delete(listener); };
}

export function onDbReset(listener: () => void): void {
    resetListeners.add(listener);
}

function requireIndexedDb(): IDBFactory {
    if (typeof globalThis.indexedDB === 'undefined') {
        throw new Error('IndexedDB is unavailable in this environment');
    }
    return globalThis.indexedDB;
}

function ensureIndex(
    store: IDBObjectStore,
    name: string,
    keyPath: string | string[],
    options?: IDBIndexParameters,
): void {
    if (!store.indexNames.contains(name)) {
        store.createIndex(name, keyPath, options);
    }
}

export function openV2Database(): Promise<IDBDatabase> {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const request = requireIndexedDb().open(DB_NAME, DB_VERSION);
        // The same request continues once all connections using the older schema close.
        request.onblocked = () => {
            for (const listener of blockedListeners) listener();
        };
        request.onupgradeneeded = event => {
            const db = request.result;
            const tx = request.transaction!;
            const oldVersion = event.oldVersion;

            const bookMetaStore = !db.objectStoreNames.contains(STORES.BOOK_META)
                ? db.createObjectStore(STORES.BOOK_META, { keyPath: 'id' })
                : tx.objectStore(STORES.BOOK_META);
            ensureIndex(bookMetaStore, 'by_lastOpenedAt', 'lastOpenedAt', { unique: false });
            ensureIndex(bookMetaStore, 'by_stateDirtyFlag', 'stateDirtyFlag', { unique: false });

            const bookCoversStore = !db.objectStoreNames.contains(STORES.BOOK_COVERS)
                ? db.createObjectStore(STORES.BOOK_COVERS, { keyPath: 'bookId' })
                : tx.objectStore(STORES.BOOK_COVERS);

            if (!db.objectStoreNames.contains(STORES.BOOK_PAYLOADS)) {
                db.createObjectStore(STORES.BOOK_PAYLOADS, { keyPath: 'id' });
            }

            if (!db.objectStoreNames.contains(STORES.BOOK_RESOURCES)) {
                const store = db.createObjectStore(STORES.BOOK_RESOURCES, {
                    keyPath: ['bookId', 'path'],
                });
                store.createIndex('by_book', 'bookId', { unique: false });
            }

            const progressStore = !db.objectStoreNames.contains(STORES.READING_PROGRESS)
                ? db.createObjectStore(STORES.READING_PROGRESS, { keyPath: 'bookId' })
                : tx.objectStore(STORES.READING_PROGRESS);
            ensureIndex(progressStore, 'by_dirtyFlag', 'dirtyFlag', { unique: false });

            const annStore = !db.objectStoreNames.contains(STORES.ANNOTATIONS)
                ? db.createObjectStore(STORES.ANNOTATIONS, { keyPath: 'id' })
                : tx.objectStore(STORES.ANNOTATIONS);
            ensureIndex(annStore, 'by_book', 'bookId', { unique: false });
            ensureIndex(annStore, 'by_dirtyFlag', 'dirtyFlag', { unique: false });

            const colStore = !db.objectStoreNames.contains(STORES.COLLECTIONS)
                ? db.createObjectStore(STORES.COLLECTIONS, { keyPath: 'id' })
                : tx.objectStore(STORES.COLLECTIONS);
            ensureIndex(colStore, 'by_dirtyFlag', 'dirtyFlag', { unique: false });

            const sessStore = !db.objectStoreNames.contains(STORES.READING_SESSIONS)
                ? db.createObjectStore(STORES.READING_SESSIONS, { keyPath: 'id' })
                : tx.objectStore(STORES.READING_SESSIONS);
            ensureIndex(sessStore, 'by_book', 'bookId', { unique: false });
            ensureIndex(sessStore, 'by_date', 'dateKey', { unique: false });
            ensureIndex(sessStore, 'by_unsyncedFlag', 'unsyncedFlag', { unique: false });

            if (!db.objectStoreNames.contains(STORES.KV_SETTINGS)) {
                db.createObjectStore(STORES.KV_SETTINGS, { keyPath: 'key' });
            }

            if (!db.objectStoreNames.contains(STORES.ASSETS)) {
                db.createObjectStore(STORES.ASSETS, { keyPath: 'id' });
            }

            // Lossless v1 -> v2 in-place migration:
            // 1. Move inline `book_meta.coverBlob` into `book_covers` so cold start metadata stays small.
            // 2. Backfill sparse numeric `dirtyFlag` / `stateDirtyFlag` / `unsyncedFlag` for O(1) index sync counts.
            if (oldVersion > 0 && oldVersion < 2) {
                const metaCursor = bookMetaStore.openCursor();
                metaCursor.onsuccess = () => {
                    const cursor = metaCursor.result;
                    if (!cursor) return;
                    const rec = cursor.value as Record<string, unknown>;
                    let changed = false;
                    if (rec.coverBlob instanceof Blob) {
                        bookCoversStore.put({
                            bookId: rec.id,
                            blob: rec.coverBlob,
                            updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : Date.now(),
                        });
                        delete rec.coverBlob;
                        rec.hasLocalCover = true;
                        changed = true;
                    }
                    if (rec.stateDirty === true && rec.stateDirtyFlag !== 1) {
                        rec.stateDirtyFlag = 1;
                        changed = true;
                    }
                    if (changed) {
                        cursor.update(rec);
                    }
                    cursor.continue();
                };

                const backfillDirty = (store: IDBObjectStore) => {
                    const c = store.openCursor();
                    c.onsuccess = () => {
                        const cursor = c.result;
                        if (!cursor) return;
                        const rec = cursor.value as Record<string, unknown>;
                        if (rec.dirty === true && rec.dirtyFlag !== 1) {
                            rec.dirtyFlag = 1;
                            cursor.update(rec);
                        }
                        cursor.continue();
                    };
                };
                backfillDirty(progressStore);
                backfillDirty(annStore);
                backfillDirty(colStore);

                const sessCursor = sessStore.openCursor();
                sessCursor.onsuccess = () => {
                    const cursor = sessCursor.result;
                    if (!cursor) return;
                    const rec = cursor.value as Record<string, unknown>;
                    if (!rec.synced && rec.unsyncedFlag !== 1) {
                        rec.unsyncedFlag = 1;
                        cursor.update(rec);
                    }
                    cursor.continue();
                };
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
