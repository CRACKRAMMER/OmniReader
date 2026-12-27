import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { importBytesAsBook } from '../src/services/bookImporter.ts';
import { sha256Hex } from '../src/providers/cloud/cloudBookFiles.ts';
import {
    getOriginalBookBytes, getBookMeta, listBookAnnotations, putAnnotation, softDeleteAnnotation,
} from '../src/storage/repositories.ts';
import {
    closeReader, openBookInReader, readerStore, removeAnnotationEntry, restoreAnnotationEntry,
    toggleBookmarkAtCurrent, updateAnnotationEntry,
} from '../src/stores/readerStore.ts';

const bytes = text => new TextEncoder().encode(text);
const book = name => importBytesAsBook(bytes(name), name + '.txt');

test('a remote catalog cannot overwrite a different book by changing the key or format', async () => {
    const local = await book('local');
    const raw = bytes('different');
    const hash = sha256Hex(raw);
    const remote = { book_key: local.id, content_hash: hash, format: 'txt', filename: 'remote.txt', title: 'remote' };
    await assert.rejects(importBytesAsBook(raw, remote.filename, remote), /integrity/i);
    assert.equal((await getBookMeta(local.id)).title, 'local');
    assert.deepEqual(new Uint8Array((await getOriginalBookBytes(local.id)).bytes), bytes('local'));
    remote.book_key = 'book:txt:' + hash;
    await assert.rejects(importBytesAsBook(raw, remote.filename, { ...remote, format: 'md' }), /integrity/i);
    assert.equal((await importBytesAsBook(raw, remote.filename, remote)).id, remote.book_key);
});

test('switching books during a bookmark write never moves or deletes a bookmark in the other book', async () => {
    const a = await book('first');
    const b = await book('second');
    await openBookInReader(a.id);
    await Promise.all([toggleBookmarkAtCurrent(), openBookInReader(b.id)]);
    assert.equal(readerStore.getState().activeBookId, b.id);
    assert.deepEqual(readerStore.getState().activeBookAnnotations, []);
    const result = await toggleBookmarkAtCurrent();
    assert.equal(result?.action, 'added');
    assert.equal(result.annotation.bookId, b.id);
    assert.equal((await listBookAnnotations(a.id)).length, 1);
    await closeReader();
});

test('two concurrent toggles use the latest bookmark and undo cannot duplicate a replacement', async () => {
    const b = await book('double');
    await openBookInReader(b.id);
    const [first, second] = await Promise.all([toggleBookmarkAtCurrent(), toggleBookmarkAtCurrent()]);
    assert.equal(first.action, 'added');
    assert.equal(second.action, 'removed');
    assert.equal((await listBookAnnotations(b.id)).length, 0);
    const third = await toggleBookmarkAtCurrent();
    await restoreAnnotationEntry(second.annotation);
    assert.deepEqual((await listBookAnnotations(b.id)).map(a => a.id), [third.annotation.id]);
    await closeReader();
});

test('edits and undo advance the stored timestamp and cannot overwrite a newer change or deletion', async () => {
    const b = await book('undo');
    await openBookInReader(b.id);
    const { annotation } = await toggleBookmarkAtCurrent();
    const future = { ...annotation, updatedAt: Date.now() + 10000, note: 'remote' };
    await putAnnotation(future);
    await updateAnnotationEntry(future.id, { color: 'blue' });
    const [edited] = await listBookAnnotations(b.id);
    assert.equal(edited.note, 'remote');
    assert.ok(edited.updatedAt > future.updatedAt);
    const deleted = await removeAnnotationEntry(future.id);
    assert.ok(deleted.updatedAt > edited.updatedAt);
    await restoreAnnotationEntry(deleted);
    const [restored] = await listBookAnnotations(b.id);
    assert.ok(restored.updatedAt > deleted.updatedAt);
    await softDeleteAnnotation(future.id);
    await restoreAnnotationEntry(deleted);
    await updateAnnotationEntry(future.id, { note: 'late' });
    assert.equal((await listBookAnnotations(b.id)).length, 0);
    await putAnnotation({ ...future, updatedAt: restored.updatedAt + 100, note: 'latest' });
    await restoreAnnotationEntry(deleted);
    assert.equal((await listBookAnnotations(b.id))[0].note, 'latest');
    await closeReader();
});

test('closing and immediately reopening the same or a different book honors the last action', async () => {
    const a = await book('reopen');
    const b = await book('other');
    const { updateReaderProgress } = await import('../src/stores/readerStore.ts');
    for (const next of [a, b]) {
        await openBookInReader(a.id);
        await updateReaderProgress({ ...readerStore.getState().currentLocator, percentage: 0.31 });
        const [, opened] = await Promise.all([closeReader(), openBookInReader(next.id)]);
        assert.equal(opened, true);
        assert.equal(readerStore.getState().activeBookId, next.id);
        if (next === a) assert.equal(readerStore.getState().currentLocator.percentage, 0.31);
        await closeReader();
    }
});

test('passive layout during a note preview preserves progress until the reader turns a page', async () => {
    const { getReadingProgress } = await import('../src/storage/repositories.ts');
    const { navigateReaderTo, resumeReaderProgress, updateReaderProgress } =
        await import('../src/stores/readerStore.ts');
    const b = await book('preview');
    await openBookInReader(b.id);
    const origin = readerStore.getState().currentLocator;
    await updateReaderProgress({ ...origin, percentage: 0.68 }, true);
    navigateReaderTo(origin, { preserveProgress: true, explicitBlock: true });
    await updateReaderProgress({ ...origin, percentage: 0.03 }, true);
    assert.equal((await getReadingProgress(b.id)).locator.percentage, 0.68);
    assert.equal(readerStore.getState().currentLocator.percentage, 0.03);
    resumeReaderProgress();
    await updateReaderProgress({ ...origin, percentage: 0.08 }, true);
    assert.equal((await getReadingProgress(b.id)).locator.percentage, 0.08);
    await closeReader();
});

test('EPUB search follows rendered block indices including empty and multiline blocks', async () => {
    const { buildSearchableChapters } = await import('../src/services/bookImporter.ts');
    const { searchBookChapters } = await import('../src/utils/search.ts');
    const { locatorBlockOffset } = await import('../src/utils/readingAnchor.ts');
    const text = 'a\nb\n\n01234target';
    const chapters = buildSearchableChapters({
        format: 'epub', epubChapters: [{ text, blockStarts: [0, 4, 5], title: 'test' }],
    });
    assert.deepEqual(chapters[0].blocks.map(b => b.text), ['a\nb', '', '01234target']);
    const [hit] = searchBookChapters(chapters, 'target');
    assert.equal(hit.locator.blockIndex, 2);
    assert.equal(hit.locator.charOffset, 5);
    assert.equal(locatorBlockOffset(hit.locator), 5 / 11);
    assert.equal(locatorBlockOffset({ ...hit.locator, charLength: undefined }), 0);
});

test('search cancels a pending worker when cleared and recovers from worker transport errors', async () => {
    const { runReaderSearch } = await import('../src/stores/readerStore.ts');
    const b = await book('needle');
    await openBookInReader(b.id);
    const oldWindow = globalThis.window;
    const oldWorker = globalThis.Worker;
    globalThis.window = {};
    let mode = 'pending';
    let terminated = 0;
    globalThis.Worker = class extends EventTarget {
        terminate() { terminated++; }
        postMessage(data) {
            if (mode === 'throw') throw new Error('worker unavailable');
            if (data.type !== 'search') return;
            if (mode === 'fail') this.dispatchEvent(new MessageEvent('message', {data:{id:data.id, failed:true}}));
            if (mode === 'messageerror') this.dispatchEvent(new MessageEvent('messageerror'));
        }
    };
    try {
        const pending = runReaderSearch('needle');
        assert.deepEqual(await runReaderSearch(''), []);
        assert.deepEqual(await pending, []);
        for (mode of ['fail', 'throw', 'messageerror']) {
            const result = await runReaderSearch('needle');
            assert.equal(result.length, 1);
            assert.equal(readerStore.getState().isSearching, false);
        }
        assert.equal(terminated, 3);
    } finally {
        if (oldWindow === undefined) delete globalThis.window;
        else globalThis.window = oldWindow;
        if (oldWorker === undefined) delete globalThis.Worker;
        else globalThis.Worker = oldWorker;
        await closeReader();
    }
});

test('PDF search percentages use the same one-based page number as manual paging', async () => {
    const { runReaderSearch } = await import('../src/stores/readerStore.ts');
    readerStore.setState({
        activeBookId: 'pdf', payload: { id: 'pdf', format: 'pdf' }, pdfNumPages: 10,
        pdfPageTexts: Array.from({ length: 10 }, (_, i) => 'text' + i),
    });
    const [hit] = await runReaderSearch('text9');
    assert.equal(hit.locator.percentage, 1);
    await closeReader();
});

test('native imports reject an early EOF without persisting or uploading a partial book', async t => {
    const { importTauriPath } = await import('../src/services/bookImporter.ts');
    const { listBookMetas } = await import('../src/storage/repositories.ts');
    const before = await listBookMetas();
    const original = globalThis.window;
    globalThis.window = { __TAURI_INTERNALS__: {
        invoke: async (cmd, args) => cmd === 'get_file_size'
            ? 100 : new Uint8Array(args.offset ? [] : [65, 66, 67]).buffer,
    } };
    t.after(() => { globalThis.window = original; });
    for (const filename of ['truncated.txt', 'truncated.pdf']) {
        const progress = [];
        await assert.rejects(importTauriPath(filename, value => progress.push(value)), /File size changed/);
        assert.ok(!progress.includes(100));
    }
    assert.deepEqual(await listBookMetas(), before);
});

test('a changed source during parsing cannot install the previous account’s book', async () => {
    const { providerRegistry } = await import('../src/providers/registry.ts');
    const { downloadRemoteBook } = await import('../src/services/bookImporter.ts');
    const raw = bytes('Private file from the original account');
    const hash = sha256Hex(raw);
    const remote = {
        id: 'remote', book_key: 'book:txt:' + hash, content_hash: hash, format: 'txt',
        filename: 'private.txt', title: 'Personal',
    };
    const makeSource = () => ({
        sourceId: 'source', isAuthenticated: () => true, downloadBookContent: async () => raw, dispose() {},
    });
    providerRegistry.register(makeSource());
    try {
        await assert.rejects(downloadRemoteBook('source', remote, pct => {
            if (pct === 85) providerRegistry.register(makeSource());
        }), /changed/);
        assert.equal(await getBookMeta(remote.book_key), undefined);
    } finally {
        providerRegistry.clearAll();
    }
});

test('switching accounts during a batch keeps both files local and cancels uploads', async () => {
    const { providerRegistry } = await import('../src/providers/registry.ts');
    const { importWebFiles } = await import('../src/stores/libraryStore.ts');
    const called = [];
    const errors = [];
    const makeSource = account => ({
        sourceId: 'source', sourceName: account, isAuthenticated: () => true, capabilities: [],
        hasCapability: () => true, dispose() {},
        uploadBook: async file => { called.push([account, file.name]); },
    });
    providerRegistry.register(makeSource('first'));
    try {
        const books = await importWebFiles([
            new File(['Private book one'], 'one.txt'), new File(['Private book two'], 'two.txt'),
        ], {
            uploadSourceId: 'source',
            onProgress: count => { if (count === 1) providerRegistry.register(makeSource('second')); },
            onUploadError: message => errors.push(message),
        });
        assert.deepEqual(called, []);
        assert.equal(errors.length, 2);
        assert.equal(books.length, 2);
        for (const b of books) assert.ok((await getBookMeta(b.id)).hasLocalPayload);
    } finally {
        providerRegistry.clearAll();
    }
});

test('metadata edits follow the displayed copy and cannot move to a replacement source', async () => {
    const { providerRegistry } = await import('../src/providers/registry.ts');
    const {
        libraryStore, computeUnifiedBooks, bookEditTarget, updateBookMetadataAndState,
    } = await import('../src/stores/libraryStore.ts');
    const bookId = 'book:txt:shared';
    const patches = [];
    const remoteCatalogs = {};
    const provider = sourceId => ({
        sourceId, sourceName: sourceId, isAuthenticated: () => true, hasCapability: () => true,
        dispose() {},
        patchBook: async (id, patch) => { patches.push({ id, patch }); },
        listAllBooks: async () => ({ items: remoteCatalogs[sourceId].books, tags: [], catalog_version: '1' }),
    });
    for (const [sourceId, visibility, updated] of [['a', 'private', 100], ['b', 'public', 200]]) {
        const books = [{
            id: sourceId + '-ref', book_key: bookId, format: 'txt', title: sourceId,
            author: '', description: '', can_edit: true, can_delete: true, visibility,
            updated_at: updated, uploaded_at: updated, filename: 'shared.txt', size: 100,
            tags: [sourceId], library_ids: [], has_cover: false,
        }];
        remoteCatalogs[sourceId] = { sourceId, sourceName: sourceId, books, libraries: [], tags: [], catalogVersion: '1' };
        providerRegistry.register(provider(sourceId));
    }
    libraryStore.setState({ remoteCatalogs });
    try {
        const row = computeUnifiedBooks(libraryStore.getState()).find(b => b.id === bookId);
        const target = bookEditTarget(row.primaryRemoteRef);
        assert.equal(target.remoteId, 'a-ref');
        await updateBookMetadataAndState(bookId, { readingStatus: 'reading' }, target);
        assert.deepEqual(patches, []);
        await updateBookMetadataAndState(bookId, { title: 'Edited' }, target);
        assert.deepEqual(patches, [{ id: 'a-ref', patch: { title: 'Edited' } }]);
        providerRegistry.register(provider('a'));
        await assert.rejects(updateBookMetadataAndState(bookId, { title: 'Stale' }, target), /changed/);
        assert.equal(patches.length, 1);
        assert.equal((await getBookMeta(bookId)).title, 'Edited');
    } finally {
        libraryStore.setState({ remoteCatalogs: {} });
        providerRegistry.clearAll();
    }
});
