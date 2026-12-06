import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

const {
    evictSyncedCloudCaches,
    getBookPayload,
    getLocalStorageSummary,
    getPreferences,
    getReadingProgress,
    listAllAnnotations,
    listCollections,
    listReadingSessions,
    putAnnotation,
    putCollection,
    putReadingProgress,
    addReadingSession,
    saveBookBundle,
    savePreferences,
    DEFAULT_READER_PREFERENCES,
} = await import('../src/storage/repositories.ts');
const { exportLocalBackupSnapshot, importLocalBackupSnapshot } = await import(
    '../src/services/localBackup.ts'
);

test('local backup exports complete reading state and merges non-destructively on import', async () => {
    const bookId = 'book:txt:backup_test_001';
    await putCollection({
        id: 'col_local',
        name: 'Local Shelf',
        description: '',
        sortOrder: 0,
        updatedAt: 1000,
        deletedAt: null,
        dirty: false,
    });
    await putReadingProgress({
        bookId,
        locator: {
            chapterIndex: 2,
            blockIndex: 4,
            charOffset: 0,
            blockProgress: 0.5,
            percentage: 0.5,
        },
        deviceId: 'dev_a',
        deviceName: 'Device A',
        updatedAt: 5000,
        dirty: false,
    });
    await putAnnotation({
        id: 'ann_1',
        bookId,
        kind: 'highlight',
        color: 'amber',
        quote: 'Warm paper reading',
        note: 'Initial note',
        locator: {
            chapterIndex: 0,
            blockIndex: 0,
            charOffset: 0,
            blockProgress: 0,
            percentage: 0.1,
        },
        createdAt: 1000,
        updatedAt: 2000,
        deletedAt: null,
        dirty: false,
    });
    await addReadingSession({
        id: 'rs_1',
        bookId,
        dateKey: '2026-12-01',
        durationSec: 120,
        startedAt: 1000,
        endedAt: 121000,
        deviceId: 'dev_a',
        synced: true,
    });
    await savePreferences(
        {
            ...DEFAULT_READER_PREFERENCES,
            theme: 'sepia',
            textScript: 'zh-Hant',
            writingDirection: 'vertical-rl',
            updatedAt: 3000,
        },
        false,
    );

    const exported = await exportLocalBackupSnapshot();
    assert.equal(exported.schema_version, 1);
    assert.equal(exported.preferences.textScript, 'zh-Hant');
    assert.equal(exported.preferences.writingDirection, 'vertical-rl');

    // Simulate incoming backup: older progress (should NOT overwrite), newer annotation (SHOULD merge),
    // longer session duration (SHOULD take max), and new collection
    const incoming = {
        ...exported,
        collections: [
            ...exported.collections,
            {
                id: 'col_from_backup',
                name: 'Backup Shelf',
                description: 'Restored',
                sortOrder: 1,
                updatedAt: 6000,
                deletedAt: null,
            },
        ],
        reading_progress: [
            {
                bookId,
                locator: {
                    chapterIndex: 0,
                    blockIndex: 0,
                    charOffset: 0,
                    blockProgress: 0.1,
                    percentage: 0.1,
                },
                deviceId: 'dev_old',
                deviceName: 'Old Device',
                updatedAt: 1000, // older than 5000!
            },
        ],
        annotations: [
            {
                ...exported.annotations[0],
                note: 'Updated note from backup',
                updatedAt: 9000,
            },
        ],
        reading_sessions: [
            {
                ...exported.reading_sessions[0],
                durationSec: 360,
                endedAt: 361000,
            },
        ],
    };

    const stats = await importLocalBackupSnapshot(incoming);
    assert.equal(stats.collectionsMerged, 1);
    assert.equal(stats.progressMerged, 0);
    assert.equal(stats.annotationsMerged, 1);
    assert.equal(stats.sessionsMerged, 1);

    const progAfter = await getReadingProgress(bookId);
    assert.equal(progAfter?.locator.percentage, 0.5); // newer local progress preserved!

    const annsAfter = await listAllAnnotations();
    const mergedAnn = annsAfter.find(a => a.id === 'ann_1');
    assert.equal(mergedAnn?.note, 'Updated note from backup');

    const sessionsAfter = await listReadingSessions();
    const mergedSess = sessionsAfter.find(s => s.id === 'rs_1');
    assert.equal(mergedSess?.durationSec, 360);

    const colsAfter = await listCollections();
    assert.ok(colsAfter.some(c => c.id === 'col_from_backup'));

    const prefsAfter = await getPreferences();
    assert.equal(prefsAfter.writingDirection, 'vertical-rl');
});

test('storage cache summary and evictSyncedCloudCaches only clear synced cloud payloads', async () => {
    const cloudBookId = 'book:txt:cloud_cached_001';
    const localOnlyId = 'book:txt:local_only_001';

    await saveBookBundle(
        {
            id: cloudBookId,
            contentHash: 'h1',
            filename: 'cloud.txt',
            title: 'Cloud Book',
            author: '',
            description: '',
            format: 'txt',
            size: 4096,
            hasLocalPayload: true,
            readingStatus: 'reading',
            collectionIds: [],
            tags: [],
            addedAt: 100,
            lastOpenedAt: 200,
            updatedAt: 200,
            stateDirty: false,
        },
        {
            id: cloudBookId,
            format: 'txt',
            txtChapters: [{ index: 0, title: 'Ch1', startBlock: 0, startCharOffset: 0, paragraphs: ['hi'] }],
            toc: [],
            totalParagraphs: 1,
        },
    );

    await saveBookBundle(
        {
            id: localOnlyId,
            contentHash: 'h2',
            filename: 'local.txt',
            title: 'Local Only Book',
            author: '',
            description: '',
            format: 'txt',
            size: 2048,
            hasLocalPayload: true,
            readingStatus: 'unread',
            collectionIds: [],
            tags: [],
            addedAt: 100,
            lastOpenedAt: 0,
            updatedAt: 100,
            stateDirty: false,
        },
        {
            id: localOnlyId,
            format: 'txt',
            txtChapters: [{ index: 0, title: 'Ch1', startBlock: 0, startCharOffset: 0, paragraphs: ['stay'] }],
            toc: [],
            totalParagraphs: 1,
        },
    );

    const remoteIds = new Set([cloudBookId]);
    const before = await getLocalStorageSummary(remoteIds);
    assert.ok(before.evictableCloudBooks >= 1);
    assert.ok(before.evictableCloudBytes >= 4096);

    const cleared = await evictSyncedCloudCaches(remoteIds);
    assert.equal(cleared.evictedCount, 1);
    assert.equal(cleared.freedBytes, 4096);

    assert.equal(await getBookPayload(cloudBookId), undefined);
    assert.ok(await getBookPayload(localOnlyId)); // local-only book payload preserved!
});
