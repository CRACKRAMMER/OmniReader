import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import 'fake-indexeddb/auto';

import {
    DB_NAME,
    DB_VERSION,
    STORES,
    openV2Database,
    reqToPromise,
    resetDbHandleForTests,
    runTx,
} from '../src/storage/db.ts';
import {
    collectDirtySyncBatch,
    countPendingSyncItems,
    getBookCoverBlob,
    getBookMeta,
    getPreferences,
    loadLocalLibrarySnapshot,
    loadReaderBootstrapSnapshot,
    savePreferences,
} from '../src/storage/repositories.ts';
import { importLocalBackupSnapshot } from '../src/services/localBackup.ts';
import { createStore, shallowEqual } from '../src/stores/createStore.ts';
import {
    computeSnappedVerticalStops,
    findVerticalPageIndex,
} from '../src/utils/readingAnchor.ts';

async function deleteTestDb() {
    await resetDbHandleForTests();
    return new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = () => resolve(undefined);
        req.onerror = () => reject(req.error);
        req.onblocked = () => resolve(undefined);
    });
}

test('IDB v1 -> v2 migration offloads covers, backfills sparse dirty flags, and keeps O(1) pending counts exact', async () => {
    assert.equal(DB_VERSION, 2);
    await deleteTestDb();

    // 1. Seed a legacy v1 database directly using raw IndexedDB
    const coverBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const coverBlob = new Blob([coverBytes], { type: 'image/png' });

    await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            const bm = db.createObjectStore(STORES.BOOK_META, { keyPath: 'id' });
            bm.createIndex('by_lastOpened', 'lastOpenedAt');
            bm.createIndex('by_status', 'readingStatus');
            db.createObjectStore(STORES.BOOK_PAYLOADS, { keyPath: 'id' });
            const br = db.createObjectStore(STORES.BOOK_RESOURCES, { keyPath: 'id' });
            br.createIndex('by_book', 'bookId');
            const rp = db.createObjectStore(STORES.READING_PROGRESS, { keyPath: 'bookId' });
            rp.createIndex('by_dirty', 'dirty');
            const an = db.createObjectStore(STORES.ANNOTATIONS, { keyPath: 'id' });
            an.createIndex('by_book', 'bookId');
            an.createIndex('by_dirty', 'dirty');
            const co = db.createObjectStore(STORES.COLLECTIONS, { keyPath: 'id' });
            co.createIndex('by_dirty', 'dirty');
            const rs = db.createObjectStore(STORES.READING_SESSIONS, { keyPath: 'id' });
            rs.createIndex('by_date', 'dateKey');
            rs.createIndex('by_book', 'bookId');
            rs.createIndex('by_synced', 'synced');
            db.createObjectStore(STORES.KV_SETTINGS, { keyPath: 'key' });
        };
        req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction(
                [
                    STORES.BOOK_META,
                    STORES.READING_PROGRESS,
                    STORES.ANNOTATIONS,
                    STORES.COLLECTIONS,
                    STORES.READING_SESSIONS,
                ],
                'readwrite',
            );
            tx.objectStore(STORES.BOOK_META).put({
                id: 'bk_v1_migrated',
                title: 'Legacy Book',
                author: 'Author',
                format: 'epub',
                filename: 'legacy.epub',
                size: 1024,
                addedAt: 1000,
                lastOpenedAt: 2000,
                updatedAt: 2000,
                readingStatus: 'reading',
                collectionIds: [],
                tags: [],
                onShelf: true,
                hasLocalPayload: true,
                hasRemoteCopy: false,
                remoteRefs: [],
                stateDirty: true,
                coverBlob,
            });
            tx.objectStore(STORES.READING_PROGRESS).put({
                bookId: 'bk_v1_migrated',
                locator: {
                    chapterIndex: 1,
                    blockIndex: 2,
                    charOffset: 0,
                    blockProgress: 0.4,
                    percentage: 0.25,
                },
                deviceId: 'dev1',
                deviceName: 'Test',
                updatedAt: 3000,
                dirty: true,
            });
            tx.objectStore(STORES.ANNOTATIONS).put({
                id: 'ann_v1',
                bookId: 'bk_v1_migrated',
                kind: 'highlight',
                color: 'amber',
                quote: 'Quote',
                note: 'Note',
                locator: {
                    chapterIndex: 1,
                    blockIndex: 2,
                    charOffset: 0,
                    blockProgress: 0.4,
                    percentage: 0.25,
                },
                createdAt: 3000,
                updatedAt: 3000,
                deletedAt: null,
                dirty: true,
            });
            tx.objectStore(STORES.COLLECTIONS).put({
                id: 'col_v1',
                name: 'Legacy Shelf',
                description: '',
                sortOrder: 0,
                updatedAt: 3000,
                deletedAt: null,
                dirty: true,
            });
            tx.objectStore(STORES.READING_SESSIONS).put({
                id: 'rs_v1',
                bookId: 'bk_v1_migrated',
                dateKey: '2026-12-20',
                durationSec: 120,
                startedAt: 1000,
                endedAt: 121000,
                deviceId: 'dev1',
                synced: false,
            });
            tx.oncomplete = () => {
                db.close();
                resolve(undefined);
            };
            tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
    });

    // 2. Open via v2 `openV2Database()` and verify migration invariants
    const db = await openV2Database();
    assert.equal(db.version, 2);
    assert.ok(db.objectStoreNames.contains(STORES.BOOK_COVERS));
    assert.ok(db.objectStoreNames.contains(STORES.ASSETS));

    const migratedMeta = await getBookMeta('bk_v1_migrated');
    assert.ok(migratedMeta);
    assert.equal(migratedMeta.hasLocalCover, true);
    assert.equal(migratedMeta.coverBlob, undefined, 'inline coverBlob must be stripped from book_meta');

    const migratedCover = await getBookCoverBlob('bk_v1_migrated');
    assert.ok(migratedCover instanceof Blob, 'cover blob must be moved into book_covers store');
    assert.equal(migratedCover.size, coverBytes.byteLength);

    // 3. O(1) indexed pending counts & dirty sync batch
    const pendingCount = await countPendingSyncItems();
    assert.equal(pendingCount, 5, '1 book_state + 1 progress + 1 annotation + 1 collection + 1 session');

    const batch = await collectDirtySyncBatch();
    assert.equal(batch.payload.book_states.length, 1);
    assert.equal(batch.payload.reading_progress.length, 1);
    assert.equal(batch.payload.annotations.length, 1);
    assert.equal(batch.payload.collections.length, 1);
    assert.equal(batch.payload.reading_sessions.length, 1);

    // 4. Parallel bootstrap snapshot helpers return full data
    const libSnap = await loadLocalLibrarySnapshot();
    assert.equal(libSnap.localMetas.length, 1);
    assert.equal(libSnap.collections.length, 1);
    const readerSnap = await loadReaderBootstrapSnapshot();
    assert.equal(readerSnap.allAnnotations.length, 1);
});

test('binary asset offloading for wallpaper + localBackup flag backfill and wallpaper preservation', async () => {
    await deleteTestDb();
    const prefs = await getPreferences();
    const samplePngDataUrl =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    await savePreferences({
        ...prefs,
        backgroundImage: {
            ...prefs.backgroundImage,
            enabled: true,
            dataUrl: samplePngDataUrl,
        },
        updatedAt: 5000,
    });

    // Verify wallpaper binary is stored in STORES.ASSETS and stripped from raw KV_SETTINGS
    const { rawKv, assetRow } = await runTx([STORES.KV_SETTINGS, STORES.ASSETS], 'readonly', async s => {
        const kv = await reqToPromise(s[STORES.KV_SETTINGS].get('reader_preferences'));
        const asset = await reqToPromise(s[STORES.ASSETS].get('wallpaper:current'));
        return { rawKv: kv, assetRow: asset };
    });
    assert.ok(assetRow?.blob instanceof Blob, 'wallpaper must be offloaded to STORES.ASSETS');
    assert.equal(rawKv?.value?.backgroundImage?.dataUrl, '', 'raw KV entry must not keep huge base64');
    assert.equal(rawKv?.value?.backgroundImage?.assetId, 'wallpaper:current');

    // Hydrating preferences restores usable dataUrl
    const hydrated = await getPreferences();
    assert.equal(hydrated.backgroundImage.enabled, true);
    assert.ok(hydrated.backgroundImage.dataUrl.startsWith('data:image/png;base64,'));

    // Importing a newer cloud/backup snapshot without wallpaper dataUrl must preserve local wallpaper
    // AND set sparse dirty flags so countPendingSyncItems sees the imported records
    await importLocalBackupSnapshot({
        schema_version: 1,
        app: 'OmniReader',
        exported_at: 9000,
        preferences: {
            ...prefs,
            fontSize: 21,
            backgroundImage: {
                ...prefs.backgroundImage,
                enabled: false,
                dataUrl: '',
            },
            updatedAt: 9000,
        },
        collections: [
            {
                id: 'col_backup',
                name: 'From Backup',
                description: '',
                sortOrder: 0,
                updatedAt: 9000,
                deletedAt: null,
            },
        ],
        book_states: [],
        reading_progress: [],
        annotations: [],
        reading_sessions: [],
    });

    const afterImport = await getPreferences();
    assert.equal(afterImport.fontSize, 21);
    assert.equal(afterImport.backgroundImage.enabled, true);
    assert.ok(afterImport.backgroundImage.dataUrl.startsWith('data:image/png;base64,'));
    const pending = await countPendingSyncItems();
    assert.ok(pending >= 2, `expected preferences_dirty + imported collection pending, got ${pending}`);
});

test('shallowEqual and createStore selector semantics', () => {
    assert.equal(shallowEqual({ a: 1, b: 'x' }, { a: 1, b: 'x' }), true);
    assert.equal(shallowEqual({ a: 1, b: 'x' }, { a: 1, b: 'y' }), false);
    assert.equal(shallowEqual({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(shallowEqual(NaN, NaN), true);

    const store = createStore({ count: 0, unrelated: 'a' });
    let notifications = 0;
    const unsub = store.subscribe(() => {
        notifications++;
    });
    store.setState({ count: 1 });
    assert.equal(store.getState().count, 1);
    assert.equal(notifications, 1);
    unsub();
});

test('computeSnappedVerticalStops O(S log S + P) & binary-search findVerticalPageIndex', () => {
    const spans = [];
    for (let i = 0; i < 2000; i++) {
        spans.push([i * 22, i * 22 + 18]);
    }
    const t0 = performance.now();
    const pages = computeSnappedVerticalStops(spans, 44000, 380);
    const elapsedMs = performance.now() - t0;
    assert.ok(pages.length > 100);
    assert.ok(elapsedMs < 250, `Expected fast O(S log S + P) stop calculation, took ${elapsedMs}ms`);

    // Every page stop must avoid splitting any span strictly inside its boundary
    for (let i = 0; i < pages.length - 1; i++) {
        const boundary = pages[i].start + pages[i].width;
        assert.equal(pages[i + 1].start, boundary);
        for (const [s, e] of spans) {
            assert.ok(
                !(s < boundary - 0.5 && e > boundary + 0.5),
                `Page boundary ${boundary} sliced span [${s}, ${e}]`,
            );
        }
    }

    // Verify binary search matches linear scan on all boundaries
    for (const probe of [0, 10, 360, 380, 1500, 22000, 43990, 50000]) {
        const idx = findVerticalPageIndex(pages, probe);
        let expected = pages.length - 1;
        for (let i = 0; i < pages.length; i++) {
            if (Math.max(0, probe) < pages[i].start + pages[i].width - 1) {
                expected = i;
                break;
            }
        }
        assert.equal(idx, expected, `findVerticalPageIndex mismatch at probe=${probe}`);
    }
});

test('Service worker verifies resources before cache reuse', async () => {
    const swSrc = await fs.readFile(path.resolve('public/sw.js'), 'utf8');
    assert.ok(swSrc.includes('crypto.subtle.digest'), 'SW must verify SHA-256 before reusing cached assets');
    assert.ok(swSrc.includes('FETCH_CONCURRENCY'), 'SW must cap parallel precache fetches');
});
