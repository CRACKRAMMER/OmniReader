import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { resetDbHandleForTests } from '../src/storage/db.ts';
import { putReadingProgress, saveBookBundle } from '../src/storage/repositories.ts';
import {
    computeUnifiedBooks,
    createLibraryCollection,
    deleteLibraryCollection,
    hydrateLocalLibrary,
    libraryStore,
    selectFilteredBooks,
} from '../src/stores/libraryStore.ts';
import {
    computeActiveReadingSeconds,
    createHighlightAnnotation,
    formatNotesAsJson,
    formatNotesAsMarkdown,
    jumpBackInReader,
    navigateReaderTo,
    openBookInReader,
    readerStore,
    removeAnnotationEntry,
    updateAnnotationEntry,
} from '../src/stores/readerStore.ts';
import { aggregateReadingStats } from '../src/stores/statsStore.ts';
import {
    applyHighlightsInContainer,
    clearHighlightsInContainer,
    resolveDomSelection,
} from '../src/utils/domHighlights.ts';

async function resetEnv() {
    await resetDbHandleForTests();
    await new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase('omnireader_v2');
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () => resolve();
    });
}

test('libraryStore multi-source unified books, filters, collections, readerStore locationHistory, highlights & export, and statsStore aggregation', async () => {
    await resetEnv();

    const bookId = 'book:txt:storetest';
    await saveBookBundle(
        {
            id: bookId,
            contentHash: 'storetest',
            filename: 'philosophy.txt',
            title: 'Meditations',
            author: 'Marcus',
            description: 'Stoic notes',
            format: 'txt',
            size: 512,
            hasLocalPayload: true,
            readingStatus: 'unread',
            collectionIds: [],
            tags: ['stoicism'],
            addedAt: 1000,
            lastOpenedAt: 0,
            updatedAt: 1000,
            stateDirty: false,
        },
        {
            id: bookId,
            format: 'txt',
            txtChapters: [
                { index: 0, title: 'Book 1', startBlock: 0, startCharOffset: 0, paragraphs: ['First sentence here.'] },
                { index: 1, title: 'Book 2', startBlock: 1, startCharOffset: 21, paragraphs: ['Second chapter sentence.'] },
            ],
            toc: [],
            totalParagraphs: 2,
        },
    );

    // Mount two remote sources (including one overlapping book_key to verify multi-source ref merging)
    libraryStore.setState({
        remoteCatalogs: {
            src_public: {
                sourceId: 'src_public',
                sourceName: 'Public Library',
                catalogVersion: '1:0',
                tags: ['research'],
                books: [
                    {
                        id: 'pub_9',
                        book_key: 'book:pdf:cloudonly',
                        content_hash: 'cloudonly',
                        format: 'pdf',
                        filename: 'paper.pdf',
                        title: 'Cloud Paper',
                        author: 'Researcher',
                        description: '',
                        page_count: 14,
                        size: 4096,
                        has_cover: true,
                        cover_mime: 'image/jpeg',
                        tags: ['research'],
                        visibility: 'public',
                        owner_id: 'system_public',
                        can_edit: false,
                        can_delete: false,
                        uploaded_at: 2000,
                        updated_at: 2000,
                    },
                    {
                        id: 'pub_10',
                        book_key: bookId,
                        content_hash: 'storetest',
                        format: 'txt',
                        filename: 'philosophy.txt',
                        title: 'Meditations (Public)',
                        author: 'Marcus',
                        description: '',
                        page_count: null,
                        size: 512,
                        has_cover: false,
                        cover_mime: '',
                        tags: ['classic'],
                        visibility: 'public',
                        owner_id: 'system_public',
                        can_edit: false,
                        can_delete: false,
                        uploaded_at: 1500,
                        updated_at: 1500,
                    },
                ],
            },
            src_personal: {
                sourceId: 'src_personal',
                sourceName: 'Personal Vault',
                catalogVersion: '1:2',
                tags: ['private'],
                books: [
                    {
                        id: 'priv_22',
                        book_key: bookId,
                        content_hash: 'storetest',
                        format: 'txt',
                        filename: 'philosophy.txt',
                        title: 'Meditations',
                        author: 'Marcus',
                        description: 'Private copy',
                        page_count: null,
                        size: 512,
                        has_cover: false,
                        cover_mime: '',
                        tags: ['annotated'],
                        visibility: 'private',
                        owner_id: 'usr_1',
                        can_edit: true,
                        can_delete: true,
                        uploaded_at: 1600,
                        updated_at: 1600,
                    },
                ],
            },
        },
        syncedBookStates: {
            'book:pdf:cloudonly': {
                book_key: 'book:pdf:cloudonly',
                reading_status: 'finished',
                collection_ids: ['col-cloud'],
                updated_at: 2500,
            },
        },
    });
    await hydrateLocalLibrary();
    // Re-inject syncedBookStates for this unit test since hydrateLocalLibrary reads KV
    libraryStore.setState({
        syncedBookStates: {
            'book:pdf:cloudonly': {
                book_key: 'book:pdf:cloudonly',
                reading_status: 'finished',
                collection_ids: ['col-cloud'],
                updated_at: 2500,
            },
        },
    });

    const unified = computeUnifiedBooks(libraryStore.getState());
    assert.equal(unified.length, 2);
    const localUnified = unified.find(b => b.id === bookId);
    const cloudUnified = unified.find(b => b.id === 'book:pdf:cloudonly');
    assert.equal(localUnified?.hasLocalPayload, true);
    assert.equal(localUnified?.hasRemoteCopy, true);
    assert.equal(localUnified?.remoteRefs.length, 2);
    // Editable private ref should win primaryRemoteRef over read-only public ref
    assert.equal(localUnified?.primaryRemoteRef?.sourceId, 'src_personal');
    assert.equal(localUnified?.primaryRemoteRef?.canEdit, true);
    assert.ok(localUnified?.tags.includes('classic'));
    assert.ok(localUnified?.tags.includes('annotated'));

    assert.equal(cloudUnified?.hasLocalPayload, false);
    assert.equal(cloudUnified?.hasRemoteCopy, true);
    assert.equal(cloudUnified?.readingStatus, 'finished');
    assert.equal(cloudUnified?.primaryRemoteRef?.canEdit, false);

    const filteredPdf = selectFilteredBooks(unified, {
        query: 'paper',
        format: 'pdf',
        status: 'finished',
        collectionId: 'all',
        sourceId: 'src_public',
        sort: 'recent',
        viewMode: 'grid',
    });
    assert.equal(filteredPdf.length, 1);
    assert.equal(filteredPdf[0].id, 'book:pdf:cloudonly');

    const filteredPersonal = selectFilteredBooks(unified, {
        query: '',
        format: 'all',
        status: 'all',
        collectionId: 'all',
        sourceId: 'src_personal',
        sort: 'recent',
        viewMode: 'grid',
    });
    assert.equal(filteredPersonal.length, 1);
    assert.equal(filteredPersonal[0].id, bookId);

    // Create & delete collections (purely local-first; synced via POST /sync)
    const createdCol = await createLibraryCollection('Favorites', 'Best books');
    assert.equal(libraryStore.getState().collections.length, 1);
    assert.equal(createdCol.dirty, true);
    await deleteLibraryCollection(createdCol.id);
    assert.equal(libraryStore.getState().collections.length, 0);

    // Reader open + locationHistory jump-back + highlights CRUD + export
    await openBookInReader(bookId);
    assert.equal(readerStore.getState().activeBookId, bookId);
    assert.equal(readerStore.getState().activeBook?.readingStatus, 'reading');

    navigateReaderTo({
        chapterIndex: 1,
        blockIndex: 0,
        charOffset: 0,
        blockProgress: 0,
        percentage: 0.5,
        chapterTitle: 'Book 2',
    });
    assert.equal(readerStore.getState().locationHistory.length, 1);
    assert.equal(jumpBackInReader(), true);
    assert.equal(readerStore.getState().currentLocator?.chapterIndex, 0);
    assert.equal(readerStore.getState().locationHistory.length, 0);

    const hl = await createHighlightAnnotation({
        quote: 'First sentence',
        color: 'amber',
        note: 'Key stoic quote',
        locator: { chapterIndex: 0, blockIndex: 0, charOffset: 0, charLength: 14, blockProgress: 0, percentage: 0.1, chapterTitle: 'Book 1' },
    });
    assert.ok(hl);
    assert.equal(readerStore.getState().activeBookAnnotations.length, 1);

    await updateAnnotationEntry(hl.id, { color: 'rose', note: 'Updated note' });
    const updatedAnn = readerStore.getState().activeBookAnnotations[0];
    assert.equal(updatedAnn.color, 'rose');
    assert.equal(updatedAnn.note, 'Updated note');

    const bookLookup = new Map(computeUnifiedBooks(libraryStore.getState()).map(b => [b.id, b]));
    const md = formatNotesAsMarkdown(readerStore.getState().allAnnotations, bookLookup);
    assert.ok(md.includes('# Meditations — Marcus'));
    assert.ok(md.includes('> First sentence'));
    assert.ok(md.includes('Updated note'));

    const jsonStr = formatNotesAsJson(readerStore.getState().allAnnotations, bookLookup);
    const parsedJson = JSON.parse(jsonStr);
    assert.equal(parsedJson.version, 2);
    assert.equal(parsedJson.annotations.length, 1);

    await removeAnnotationEntry(hl.id);
    assert.equal(readerStore.getState().activeBookAnnotations.length, 0);

    // Active reading duration tracker caps idle gaps at 120 seconds
    assert.equal(computeActiveReadingSeconds(10_000, 20_000, 25_000), 15);
    assert.equal(computeActiveReadingSeconds(10_000, 20_000, 500_000), 130);

    // Stats aggregation (14-day window & streak)
    const now = new Date(2026, 10, 14, 15, 0, 0).getTime();
    await putReadingProgress({
        bookId,
        locator: { chapterIndex: 0, blockIndex: 0, charOffset: 0, blockProgress: 0.4, percentage: 0.4 },
        deviceId: 'd1',
        deviceName: 'D1',
        updatedAt: now,
        dirty: false,
    });
    const stats = aggregateReadingStats(
        [
            { id: 's1', bookId, dateKey: '2026-11-14', durationSec: 300, startedAt: now - 300_000, endedAt: now, deviceId: 'd1', synced: true },
            { id: 's2', bookId, dateKey: '2026-11-13', durationSec: 180, startedAt: now - 86400_000, endedAt: now - 86400_000, deviceId: 'd1', synced: true },
        ],
        unified,
        now,
    );
    assert.equal(stats.todaySec, 300);
    assert.equal(stats.totalSec, 480);
    assert.equal(stats.streakDays, 2);
    assert.equal(stats.dailySeries.length, 14);
    assert.equal(stats.bookBreakdown[0].bookId, bookId);
});

test('domHighlights resolves browser text selection and paints/clears 4-color marks cleanly', () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"><p data-block-index="0">Hello <em>warm paper</em> reading world.</p></div></body></html>');
    const doc = dom.window.document;
    const root = doc.getElementById('root');
    const p = root.querySelector('p');
    const emText = p.querySelector('em').firstChild;

    const range = doc.createRange();
    range.setStart(emText, 0);
    range.setEnd(emText, 4); // "warm"
    const sel = dom.window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    const resolved = resolveDomSelection(root, sel, 0, 1, 'Ch1');
    assert.ok(resolved);
    assert.equal(resolved.quote, 'warm');
    assert.equal(resolved.locator.blockIndex, 0);
    assert.equal(resolved.locator.charOffset, 6);
    assert.equal(resolved.locator.charLength, 4);

    applyHighlightsInContainer(root, 0, [
        {
            id: 'hl-1',
            bookId: 'book:txt:1',
            kind: 'highlight',
            color: 'amber',
            quote: 'warm',
            note: '',
            locator: resolved.locator,
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
            dirty: false,
        },
    ]);

    const mark = root.querySelector('mark.or-hl[data-annotation-id="hl-1"]');
    assert.ok(mark);
    assert.equal(mark.getAttribute('data-hl-color'), 'amber');
    assert.equal(mark.textContent, 'warm');

    clearHighlightsInContainer(root);
    assert.equal(root.querySelectorAll('mark.or-hl').length, 0);
    assert.equal(p.textContent, 'Hello warm paper reading world.');
    dom.window.close();
});
