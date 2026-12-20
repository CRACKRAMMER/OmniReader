import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { bookIdentity, createBookHasher } from '../src/services/bookIdentity.ts';
import { importWebFile } from '../src/services/bookImporter.ts';
import { exportLocalBackupSnapshot, importLocalBackupSnapshot } from '../src/services/localBackup.ts';
import {
    applySyncDelta, collectDirtySyncBatch, getBookMeta, updateLocalBookState, putBookMeta, getSyncedBookStates, deleteLocalBookRecord,
    EMPTY_DIRTY_KEYS, EMPTY_SENT_TIMESTAMPS,
} from '../src/storage/repositories.ts';
import { batchUpdateLibraryBooks, hydrateLocalLibrary, computeUnifiedBooks, libraryStore } from '../src/stores/libraryStore.ts';

const file = name => new File([name], name + '.txt');
function state(name) {
    return {
        book_key: bookIdentity('txt', createBookHasher().update(new TextEncoder().encode(name)).digest()),
        reading_status: 'finished',
        collection_ids: ['favorites'],
        updated_at: 12345,
    };
}

test('batch collection edits keep reading status, including on disk and in exported records', async () => {
    const { id } = await importWebFile(file('group'));
    await updateLocalBookState(id, { readingStatus: 'finished' });
    await hydrateLocalLibrary();
    await batchUpdateLibraryBooks([id], { addCollectionIds: ['favorites'] });
    const meta = await getBookMeta(id);
    assert.equal(meta.readingStatus, 'finished');
    assert.deepEqual(meta.collectionIds, ['favorites']);
    const snapshot = await exportLocalBackupSnapshot();
    assert.equal(snapshot.book_states.find(s => s.book_key === id).reading_status, 'finished');
    await batchUpdateLibraryBooks([id], { removeCollectionIds: ['favorites'] });
    assert.equal((await getBookMeta(id)).readingStatus, 'finished');
});

for (const first of ['backup', 'file']) {
    test('restore keeps reading state and a pending change when starting with ' + first, async () => {
        const saved = state(first);
        const snapshot = { schema_version: 1, book_states: [saved] };
        if (first === 'file') await importWebFile(file(first));
        assert.equal((await importLocalBackupSnapshot(snapshot)).bookStatesMerged, 1);
        if (first === 'backup') await importWebFile(file(first));
        await updateLocalBookState(saved.book_key, { title: 'Renamed' });
        assert.equal((await getBookMeta(saved.book_key)).readingStatus, 'finished');
        const batch = await collectDirtySyncBatch();
        assert.deepEqual(batch.payload.book_states.find(s => s.book_key === saved.book_key), saved);
        assert.deepEqual((await exportLocalBackupSnapshot()).book_states.find(s => s.book_key === saved.book_key), saved);
        await updateLocalBookState(saved.book_key, { readingStatus: 'unread' });
        assert.equal((await importLocalBackupSnapshot(snapshot)).bookStatesMerged, 0);
        assert.equal((await getBookMeta(saved.book_key)).readingStatus, 'unread');
    });
}

test('file arrival and cover updates never win over a reading edit or hide edits made in flight', async t => {
    const saved = state('cover');
    const id = saved.book_key;
    await importWebFile(file('cover'));
    await updateLocalBookState(id, { coverBlob: new Blob(['cover']) });
    const sync = (items, batch) => applySyncDelta('source', 'device', null,
        { head_seq: 2, deltas: { book_states: items } },
        batch?.dirtyKeys ?? EMPTY_DIRTY_KEYS, batch?.sentSnapshotTimestamps ?? EMPTY_SENT_TIMESTAMPS);
    await sync([saved]);
    assert.equal((await getBookMeta(id)).readingStatus, 'finished');
    t.mock.method(Date, 'now', () => 50000);
    await updateLocalBookState(id, { readingStatus: 'reading' });
    const sent = await collectDirtySyncBatch();
    await updateLocalBookState(id, { readingStatus: 'unread' });
    await sync(sent.payload.book_states, sent);
    assert.equal((await getBookMeta(id)).readingStatus, 'unread');
    assert.equal((await getBookMeta(id)).stateDirty, true);
});

test('a legacy manual unread reset beats older synced state on upgrade and after re-import', async () => {
    const saved = state('legacy');
    const id = saved.book_key;
    await importWebFile(file('legacy'));
    await applySyncDelta('source', 'device', null, { head_seq: 3, deltas: { book_states: [saved] } },
        EMPTY_DIRTY_KEYS, EMPTY_SENT_TIMESTAMPS);
    const old = await getBookMeta(id);
    delete old.stateUpdatedAt;
    await putBookMeta({
        ...old, readingStatus: 'unread', collectionIds: [], addedAt: 100, updatedAt: 15000, stateDirty: false,
    });
    await hydrateLocalLibrary();
    const book = computeUnifiedBooks(libraryStore.getState()).find(b => b.id === id);
    assert.equal(book.readingStatus, 'unread');
    assert.deepEqual(book.collectionIds, []);
    const exported = (await exportLocalBackupSnapshot()).book_states.find(b => b.book_key === id);
    assert.equal(exported.reading_status, 'unread');
    assert.equal(exported.updated_at, 15000);
    await updateLocalBookState(id, { readingStatus: 'reading' });
    const sent = await collectDirtySyncBatch();
    await applySyncDelta('source', 'device', null, { head_seq: 4, deltas: {} },
        sent.dirtyKeys, sent.sentSnapshotTimestamps);
    assert.equal((await getSyncedBookStates())[id].reading_status, 'reading');
    await deleteLocalBookRecord(id);
    await importWebFile(file('legacy'));
    assert.equal((await getBookMeta(id)).readingStatus, 'reading');
    assert.equal((await getBookMeta(id)).stateDirty, false);
});
