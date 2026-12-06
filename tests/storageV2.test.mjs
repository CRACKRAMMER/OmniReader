import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resetDbHandleForTests } from '../src/storage/db.ts';
import {
    addReadingSession,
    applySyncDelta,
    collectDirtySyncBatch,
    countPendingSyncItems,
    evictLocalBookContent,
    getBookMeta,
    getBookPayload,
    getBookResourcesForPaths,
    getPreferences,
    getSyncCursor,
    getSyncedBookStates,
    listAllAnnotations,
    listCollections,
    listReadingSessions,
    putAnnotation,
    putCollection,
    putReadingProgress,
    saveBookBundle,
    savePreferences,
    softDeleteAnnotation,
    softDeleteCollection,
    updateLocalBookState,
} from '../src/storage/repositories.ts';

async function clearStorage() {
    await resetDbHandleForTests();
    await new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase('omnireader_v2');
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () => resolve();
    });
}

test('IDB repositories save/evict book bundle while preserving state, collections, annotations, and sessions', async () => {
    await clearStorage();

    const bookId = 'book:epub:abc123';
    const resMap = new Map([
        ['OPS/cover.svg', { mime: 'image/svg+xml', blob: new Blob(['<svg/>'], { type: 'image/svg+xml' }) }],
    ]);

    await saveBookBundle(
        {
            id: bookId,
            contentHash: 'abc123',
            filename: 'demo.epub',
            title: 'Demo EPUB',
            author: 'Author A',
            description: 'Desc',
            format: 'epub',
            size: 1024,
            hasLocalPayload: true,
            readingStatus: 'reading',
            collectionIds: ['col-1'],
            tags: ['fiction'],
            addedAt: 1000,
            lastOpenedAt: 2000,
            updatedAt: 2000,
            stateDirty: false,
        },
        {
            id: bookId,
            format: 'epub',
            epubChapters: [
                {
                    id: 'ch1',
                    href: 'OPS/ch1.xhtml',
                    title: 'Chapter 1',
                    css: '',
                    html: '<p>Hello world</p>',
                    text: 'Hello world',
                    assetPaths: ['OPS/cover.svg'],
                },
            ],
            toc: [],
        },
        resMap,
    );

    const payload = await getBookPayload(bookId);
    assert.equal(payload?.format, 'epub');
    const resources = await getBookResourcesForPaths(bookId, ['OPS/cover.svg']);
    assert.equal(resources.length, 1);

    await putCollection({
        id: 'col-1',
        name: 'Philosophy',
        description: '',
        sortOrder: 0,
        updatedAt: 2100,
        deletedAt: null,
        dirty: true,
    });

    await putAnnotation({
        id: 'ann-1',
        bookId,
        kind: 'highlight',
        color: 'sage',
        quote: 'Hello',
        note: 'Important',
        locator: { chapterIndex: 0, blockIndex: 0, charOffset: 0, charLength: 5, blockProgress: 0, percentage: 0.1 },
        createdAt: 2200,
        updatedAt: 2200,
        deletedAt: null,
        dirty: true,
    });

    await addReadingSession({
        id: 'sess-1',
        bookId,
        dateKey: '2026-11-14',
        durationSec: 120,
        startedAt: 1000,
        endedAt: 121000,
        deviceId: 'dev-1',
        synced: false,
    });

    await evictLocalBookContent(bookId);
    assert.equal(await getBookPayload(bookId), undefined);
    assert.equal((await getBookResourcesForPaths(bookId, ['OPS/cover.svg'])).length, 0);

    const metaAfterEvict = await getBookMeta(bookId);
    assert.equal(metaAfterEvict?.hasLocalPayload, false);
    assert.equal(metaAfterEvict?.readingStatus, 'reading');
    assert.deepEqual(metaAfterEvict?.collectionIds, ['col-1']);
    assert.equal((await listAllAnnotations()).length, 1);
    assert.equal((await listReadingSessions()).length, 1);

    await softDeleteCollection('col-1');
    assert.equal((await listCollections()).length, 0);
    const metaAfterColDelete = await getBookMeta(bookId);
    assert.deepEqual(metaAfterColDelete?.collectionIds, []);
    assert.equal(metaAfterColDelete?.stateDirty, true);

    await softDeleteAnnotation('ann-1');
    assert.equal((await listAllAnnotations()).length, 0);
    assert.equal((await listAllAnnotations(true))[0].dirty, true);
});

test('collectDirtySyncBatch and applySyncDelta preserve concurrent in-flight edits, merge sessions by max(duration), and store remote-only book_states', async () => {
    await clearStorage();
    const bookId = 'book:txt:def456';
    await saveBookBundle(
        {
            id: bookId,
            contentHash: 'def456',
            filename: 'novel.txt',
            title: 'Novel',
            author: '',
            description: '',
            format: 'txt',
            size: 100,
            hasLocalPayload: true,
            readingStatus: 'unread',
            collectionIds: [],
            tags: [],
            addedAt: 1000,
            lastOpenedAt: 1000,
            updatedAt: 1000,
            stateDirty: false,
        },
        {
            id: bookId,
            format: 'txt',
            txtChapters: [{ index: 0, title: 'Ch1', startBlock: 0, startCharOffset: 0, paragraphs: ['One'] }],
            toc: [],
            totalParagraphs: 1,
        },
    );

    await updateLocalBookState(bookId, { readingStatus: 'reading' });
    await putReadingProgress({
        bookId,
        locator: { chapterIndex: 0, blockIndex: 0, charOffset: 0, blockProgress: 0.2, percentage: 0.2 },
        deviceId: 'local-dev',
        deviceName: 'Laptop',
        updatedAt: 5000,
        dirty: true,
    });
    await addReadingSession({
        id: 'sess-merge',
        bookId,
        dateKey: '2026-11-22',
        durationSec: 60,
        startedAt: 1000,
        endedAt: 61000,
        deviceId: 'local-dev',
        synced: false,
    });
    const prefs = await getPreferences();
    await savePreferences({ ...prefs, fontSize: 22, updatedAt: 5000 }, true);

    assert.equal(await countPendingSyncItems(), 4);
    const batch = await collectDirtySyncBatch();
    assert.equal(batch.payload.book_states?.length, 1);
    assert.equal(batch.payload.reading_progress?.length, 1);
    assert.equal(batch.payload.preferences?.preferences.fontSize, 22);

    // Simulate a newer local edit happening WHILE the network sync request is in flight!
    await putAnnotation({
        id: 'ann-inflight',
        bookId,
        kind: 'bookmark',
        color: null,
        quote: 'Mid-flight bookmark',
        note: '',
        locator: { chapterIndex: 0, blockIndex: 0, charOffset: 0, blockProgress: 0.4, percentage: 0.4 },
        createdAt: 6000,
        updatedAt: 6000,
        deletedAt: null,
        dirty: true,
    });
    await savePreferences({ ...prefs, fontSize: 24, updatedAt: 6500 }, true);

    const { remoteProgressOffer } = await applySyncDelta(
        'src_primary',
        'local-dev',
        bookId,
        {
            head_seq: 42,
            has_more: false,
            catalog_version: '2:1',
            public_catalog_seq: 2,
            user_catalog_seq: 1,
            server_time: 7000,
            deltas: {
                collections: [],
                book_states: [
                    {
                        book_key: 'book:pdf:remoteonly',
                        reading_status: 'finished',
                        collection_ids: ['col-r'],
                        updated_at: 7000,
                    },
                ],
                reading_progress: [
                    {
                        book_key: bookId,
                        locator: { chapterIndex: 0, blockIndex: 0, charOffset: 0, blockProgress: 0.8, percentage: 0.8 },
                        percentage: 0.8,
                        device_id: 'phone-dev',
                        device_name: 'Phone',
                        updated_at: 7000,
                    },
                ],
                annotations: [],
                reading_sessions: [
                    {
                        id: 'sess-merge',
                        book_key: bookId,
                        date_key: '2026-11-22',
                        duration_sec: 145,
                        started_at: 900,
                        ended_at: 145900,
                        device_id: 'local-dev',
                    },
                ],
                preferences: null,
            },
        },
        batch.dirtyKeys,
        batch.sentSnapshotTimestamps,
    );

    assert.equal(remoteProgressOffer?.deviceName, 'Phone');
    assert.equal(remoteProgressOffer?.locator.percentage, 0.8);
    assert.equal(await getSyncCursor('src_primary'), 42);

    // Reading session merged by max(duration_sec) and max(ended_at)
    const sessions = await listReadingSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].durationSec, 145);
    assert.equal(sessions[0].startedAt, 900);
    assert.equal(sessions[0].endedAt, 145900);

    // Remote-only book_state persisted for unified library merge
    const syncedStates = await getSyncedBookStates();
    assert.equal(syncedStates['book:pdf:remoteonly']?.reading_status, 'finished');
    assert.deepEqual(syncedStates['book:pdf:remoteonly']?.collection_ids, ['col-r']);

    // In-flight annotation and newer preferences must still be pending!
    const nextBatch = await collectDirtySyncBatch();
    assert.equal(nextBatch.dirtyKeys.annotationIds.includes('ann-inflight'), true);
    assert.equal(nextBatch.dirtyKeys.preferencesDirty, true);
    assert.equal(nextBatch.dirtyKeys.bookStateIds.length, 0);
});

test('hotPayloadCache accelerates repeated payload reads and invalidates on evict/reset', async () => {
    await clearStorage();

    const makeMeta = id => ({
        id,
        contentHash: id,
        filename: `${id}.txt`,
        title: id,
        author: '',
        description: '',
        format: 'txt',
        size: 16,
        hasLocalPayload: true,
        readingStatus: 'unread',
        collectionIds: [],
        tags: [],
        addedAt: 1000,
        lastOpenedAt: 0,
        updatedAt: 1000,
        stateDirty: false,
    });
    const makePayload = id => ({
        id,
        format: 'txt',
        txtChapters: [{ index: 0, title: id, paragraphs: [`body of ${id}`] }],
        toc: [],
        totalParagraphs: 1,
    });

    await saveBookBundle(makeMeta('book:txt:a'), makePayload('book:txt:a'));
    await saveBookBundle(makeMeta('book:txt:b'), makePayload('book:txt:b'));
    await saveBookBundle(makeMeta('book:txt:c'), makePayload('book:txt:c'));

    // Repeated reads return valid payload from hot LRU or IDB
    const first = await getBookPayload('book:txt:c');
    const second = await getBookPayload('book:txt:c');
    assert.equal(first?.id, 'book:txt:c');
    assert.strictEqual(first, second, 'Repeated hot payload read should return cached in-memory reference');

    // Evicting local content must invalidate hot cache so stale payload is never returned
    await evictLocalBookContent('book:txt:c');
    assert.equal(await getBookPayload('book:txt:c'), undefined);
});
