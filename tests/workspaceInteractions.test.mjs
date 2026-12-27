import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import 'fake-indexeddb/auto';

import { formatAppHash, parseAppHash } from '../src/utils/appRouter.ts';
import {
    isNearbyBookmark,
    navigateReaderTo,
    jumpBackInReader,
    readerStore,
    toggleBookmarkAtCurrent,
    restoreAnnotationEntry,
    resetReaderPreferencesToDefaults,
    updateReaderPreferences,
} from '../src/stores/readerStore.ts';
import {
    libraryStore,
    setCatalogFilters,
    setNotesFilters,
    batchDeleteLocalBooks,
} from '../src/stores/libraryStore.ts';
import {
    getPreferences,
    putBookMeta,
    getBookMeta,
    putReadingProgress,
    getReadingProgress,
    saveBookBundle,
} from '../src/storage/repositories.ts';
import {
    exportLocalBackupSnapshot,
    importLocalBackupSnapshot,
} from '../src/services/localBackup.ts';
import {
    localCoverUrlCache,
    retainLocalCoverUrl,
    releaseLocalCoverUrl,
    resolveLocalCoverUrl,
    invalidateLocalCoverUrlCache,
} from '../src/components/ui/coverUrlCache.ts';
import { parseMarkdownBlocks } from '../src/utils/markdownBlocks.ts';

function relativeLuminance(hex) {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const toLinear = c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hexA, hexB) {
    const la = relativeLuminance(hexA);
    const lb = relativeLuminance(hexB);
    const hi = Math.max(la, lb);
    const lo = Math.min(la, lb);
    return (hi + 0.05) / (lo + 0.05);
}

test('appRouter parses and formats tabs & encoded reader bookIds', () => {
    assert.deepEqual(parseAppHash('#/shelf'), { kind: 'tab', tab: 'shelf' });
    assert.deepEqual(parseAppHash('#/notes'), { kind: 'tab', tab: 'notes' });
    assert.deepEqual(parseAppHash('#/read/sha256%3Aabc%2F123'), {
        kind: 'read',
        bookId: 'sha256:abc/123',
    });
    assert.equal(parseAppHash('#/unknown'), null);
    assert.equal(parseAppHash(''), null);
    assert.equal(formatAppHash({ kind: 'tab', tab: 'stats' }), '#/stats');
    assert.equal(
        formatAppHash({ kind: 'read', bookId: 'sha256:abc/123' }),
        '#/read/sha256%3Aabc%2F123',
    );
});

test('navigateReaderTo explicitBlock=true for block 0 & preserveProgress does not overwrite saved progress', async () => {
    const bookId = `nav_${Date.now()}`;
    const savedLocator = {
        format: 'txt',
        chapterIndex: 2,
        chapterTitle: 'Chapter 3',
        blockIndex: 14,
        charOffset: 0,
        percentage: 0.62,
    };
    await putReadingProgress({
        bookId,
        locator: savedLocator,
        deviceId: 'dev_test',
        deviceName: 'Test',
        updatedAt: Date.now(),
        dirty: false,
    });

    readerStore.setState({
        activeBookId: bookId,
        payload: { format: 'txt', chapters: [], rawText: '' },
        loadError: null,
        currentLocator: savedLocator,
        locationHistory: [],
        navigationCommand: null,
    });

    const firstParaLocator = {
        format: 'txt',
        chapterIndex: 0,
        chapterTitle: 'Chapter 1',
        blockIndex: 0,
        charOffset: 0,
        charLength: 10,
        percentage: 0.01,
    };

    navigateReaderTo(firstParaLocator, {
        recordHistory: true,
        explicitBlock: true,
        preserveProgress: true,
    });

    const st = readerStore.getState();
    assert.equal(st.navigationCommand?.explicitBlock, true);
    assert.equal(st.navigationCommand?.locator.blockIndex, 0);
    assert.equal(st.locationHistory.length, 1);
    assert.equal(st.locationHistory[0].chapterIndex, 2);

    // Saved reading progress in IndexedDB must remain untouched when preserveProgress is true
    const storedAfter = await getReadingProgress(bookId);
    assert.equal(storedAfter?.locator.chapterIndex, 2);
    assert.equal(storedAfter?.locator.percentage, 0.62);

    // Jump back returns to previous reading position
    const jumped = jumpBackInReader();
    assert.equal(jumped, true);
    assert.equal(readerStore.getState().navigationCommand?.locator.chapterIndex, 2);
    assert.equal(readerStore.getState().locationHistory.length, 0);
});

test('toggleBookmarkAtCurrent adds, removes, and restoreAnnotationEntry restores bookmark', async () => {
    const bookId = `bm_${Date.now()}`;
    const locator = {
        format: 'md',
        chapterIndex: 0,
        chapterTitle: 'Intro',
        blockIndex: 3,
        charOffset: 0,
        percentage: 0.25,
        snippet: 'Key paragraph',
    };
    readerStore.setState({
        activeBookId: bookId,
        currentLocator: locator,
        activeBookAnnotations: [],
    });

    const added = await toggleBookmarkAtCurrent();
    assert.equal(added?.action, 'added');
    assert.equal(readerStore.getState().activeBookAnnotations.length, 1);

    const removed = await toggleBookmarkAtCurrent();
    assert.equal(removed?.action, 'removed');
    assert.equal(readerStore.getState().activeBookAnnotations.length, 0);

    await restoreAnnotationEntry(removed.annotation);
    assert.equal(readerStore.getState().activeBookAnnotations.length, 1);
});

test('resetReaderPreferencesToDefaults resets typography while preserving locale & shelfColumns', async () => {
    await updateReaderPreferences({
        locale: 'en',
        shelfColumns: 5,
        fontSize: 28,
        lineHeight: 2.3,
        eyeCareEnabled: true,
        brightness: 0.72,
    });
    await resetReaderPreferencesToDefaults();
    const prefs = readerStore.getState().preferences;
    assert.equal(prefs.locale, 'en');
    assert.equal(prefs.shelfColumns, 5);
    assert.equal(prefs.fontSize, 18);
    assert.equal(prefs.eyeCareEnabled, false);
    assert.equal(prefs.brightness, 1);
});

test('persisted catalog/notes filters and batchDeleteLocalBooks', async () => {
    setCatalogFilters({ query: 'dune', format: 'epub', viewMode: 'list' });
    assert.equal(libraryStore.getState().catalogFilters.query, 'dune');
    assert.equal(libraryStore.getState().catalogFilters.format, 'epub');
    assert.equal(libraryStore.getState().catalogFilters.viewMode, 'list');

    setNotesFilters({ kind: 'bookmark', color: 'amber', query: 'spice' });
    assert.equal(libraryStore.getState().notesFilters.kind, 'bookmark');
    assert.equal(libraryStore.getState().notesFilters.color, 'amber');

    const id1 = `del_1_${Date.now()}`;
    const id2 = `del_2_${Date.now()}`;
    const baseMeta = id => ({
        id,
        contentHash: id,
        filename: `${id}.txt`,
        title: `Book ${id}`,
        author: 'Author',
        description: '',
        format: 'txt',
        size: 120,
        addedAt: Date.now(),
        lastOpenedAt: 0,
        hasLocalPayload: false,
        onShelf: true,
        readingStatus: 'unread',
        collectionIds: [],
        tags: [],
    });
    await putBookMeta(baseMeta(id1));
    await putBookMeta(baseMeta(id2));
    assert.ok(await getBookMeta(id1));
    assert.ok(await getBookMeta(id2));

    const deletedCount = await batchDeleteLocalBooks([id1, id2]);
    assert.equal(deletedCount, 2);
    assert.equal(await getBookMeta(id1), undefined);
    assert.equal(await getBookMeta(id2), undefined);
});

test('theme.css Warm Paper & Warm Ink tokens meet WCAG AA contrast (>= 4.5:1)', () => {
    const css = readFileSync(path.resolve('src/styles/theme.css'), 'utf8');
    // Light Warm Paper: --text-muted #676259 on --bg-canvas #f7f5f0 and --bg-surface #fffefb
    assert.ok(css.includes('--text-muted: #676259'), 'Light --text-muted should be #676259');
    assert.ok(
        contrastRatio('#676259', '#f7f5f0') >= 5.5,
        `Light muted contrast too low: ${contrastRatio('#676259', '#f7f5f0')}`,
    );
    assert.ok(
        contrastRatio('#2f5a4c', '#fffefb') >= 7.0,
        `Light accent contrast too low: ${contrastRatio('#2f5a4c', '#fffefb')}`,
    );
    // Dark Warm Ink: --text-muted #98958c on --bg-canvas #141615 and --bg-surface #1c1f1d
    assert.ok(css.includes('--text-muted: #98958c'), 'Dark --text-muted should be #98958c');
    assert.ok(
        contrastRatio('#98958c', '#1c1f1d') >= 5.5,
        `Dark muted contrast too low: ${contrastRatio('#98958c', '#1c1f1d')}`,
    );
    assert.ok(
        contrastRatio('#8ab8a3', '#1c1f1d') >= 7.0,
        `Dark accent contrast too low: ${contrastRatio('#8ab8a3', '#1c1f1d')}`,
    );
});

const TINY_PNG_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP8z8AAAAMBAQAY3Y2wAAAAAElFTkSuQmCC';

test('clearing wallpaper or resetting defaults deletes wallpaper:current asset and does not resurrect', async () => {
    await updateReaderPreferences({
        backgroundImage: {
            enabled: true,
            dataUrl: TINY_PNG_DATA_URL,
            opacity: 0.25,
            blurPx: 2,
        },
    });
    const hydrated = await getPreferences();
    assert.equal(hydrated.backgroundImage.enabled, true);
    assert.equal(hydrated.backgroundImage.dataUrl, TINY_PNG_DATA_URL);
    assert.equal(hydrated.backgroundImage.assetId, 'wallpaper:current');

    // Sync hydrated state into store, then clear wallpaper (simulating TypographySheet Clear)
    readerStore.setState({ preferences: hydrated });
    await updateReaderPreferences({
        backgroundImage: {
            ...hydrated.backgroundImage,
            enabled: false,
            dataUrl: '',
            assetId: undefined,
        },
    });
    const afterClear = await getPreferences();
    assert.equal(afterClear.backgroundImage.dataUrl, '');
    assert.equal(afterClear.backgroundImage.assetId, undefined);
    assert.equal(afterClear.backgroundImage.enabled, false);

    // Upload again, then Reset defaults must also purge wallpaper:current
    await updateReaderPreferences({
        backgroundImage: {
            enabled: true,
            dataUrl: TINY_PNG_DATA_URL,
            opacity: 0.3,
            blurPx: 1,
        },
    });
    readerStore.setState({ preferences: await getPreferences() });
    await resetReaderPreferencesToDefaults();
    const afterReset = await getPreferences();
    assert.equal(afterReset.backgroundImage.dataUrl, '');
    assert.equal(afterReset.backgroundImage.assetId, undefined);
});

test('local backup export hydrates offloaded wallpaper and import offloads it cleanly', async () => {
    await updateReaderPreferences({
        backgroundImage: {
            enabled: true,
            dataUrl: TINY_PNG_DATA_URL,
            opacity: 0.4,
            blurPx: 3,
        },
    });
    const snapshot = await exportLocalBackupSnapshot();
    assert.equal(snapshot.preferences.backgroundImage.dataUrl, TINY_PNG_DATA_URL);
    assert.equal(snapshot.preferences.backgroundImage.assetId, undefined);

    // Clear locally, then import backup -> wallpaper must be restored and offloaded cleanly
    await resetReaderPreferencesToDefaults();
    assert.equal((await getPreferences()).backgroundImage.dataUrl, '');

    await importLocalBackupSnapshot(snapshot, { forceRestore: true });
    const restored = await getPreferences();
    assert.equal(restored.backgroundImage.enabled, true);
    assert.equal(restored.backgroundImage.dataUrl, TINY_PNG_DATA_URL);
    assert.equal(restored.backgroundImage.assetId, 'wallpaper:current');
});

test('toggleBookmarkAtCurrent never removes bookmarks from other chapters', async () => {
    const bookId = `${Date.now()}`;
    readerStore.setState({
        activeBookId: bookId,
        activeBookAnnotations: [],
        currentLocator: {
            chapterIndex: 10,
            blockIndex: 0,
            charOffset: 0,
            percentage: 0.1,
            chapterTitle: 'Ch 10',
        },
    });
    const ch10 = await toggleBookmarkAtCurrent();
    assert.equal(ch10?.action, 'added');

    // Move to chapter 13 with percentage within 0.015 (e.g., 300-chapter novel)
    const ch13Locator = {
        chapterIndex: 13,
        blockIndex: 0,
        charOffset: 0,
        percentage: 0.11,
        chapterTitle: 'Ch 13',
    };
    assert.equal(isNearbyBookmark(ch10.annotation, ch13Locator), false);
    readerStore.setState({ currentLocator: ch13Locator });
    const ch13 = await toggleBookmarkAtCurrent();
    assert.equal(ch13?.action, 'added');
    assert.equal(readerStore.getState().activeBookAnnotations.length, 2);
});

test('ref-counted coverUrlCache keeps mounted covers alive beyond 128 entries', async () => {
    invalidateLocalCoverUrlCache();
    const revoked = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let seq = 0;
    URL.createObjectURL = () => `blob:test-cover-${++seq}`;
    URL.revokeObjectURL = url => revoked.push(url);
    try {
        const keys = [];
        const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
        for (let i = 0; i < 140; i++) {
            const key = `blob:book-${i}:3:1`;
            keys.push(key);
            retainLocalCoverUrl(key);
            await resolveLocalCoverUrl(key, `book-${i}`, blob);
        }
        // None of the 140 mounted covers should have been revoked
        assert.equal(revoked.length, 0);
        assert.equal(localCoverUrlCache.size, 140);

        // Release first 20 covers -> LRU trims down to 128 by revoking 12 unmounted covers
        for (let i = 0; i < 20; i++) {
            releaseLocalCoverUrl(keys[i]);
        }
        assert.equal(localCoverUrlCache.size, 128);
        assert.equal(revoked.length, 12);
    } finally {
        invalidateLocalCoverUrlCache();
        URL.createObjectURL = origCreate;
        URL.revokeObjectURL = origRevoke;
    }
});

test('saveBookBundle preserves hasLocalCover and markdownBlocks guards ordered lists/frontmatter', async () => {
    const id = `audit_cover_keep_${Date.now()}`;
    const coverBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    await putBookMeta({
        id,
        contentHash: id,
        filename: 'cover.txt',
        title: 'Cover Test',
        author: 'A',
        description: '',
        format: 'txt',
        size: 10,
        addedAt: 1000,
        lastOpenedAt: 0,
        hasLocalPayload: false,
        onShelf: true,
        coverBlob,
        readingStatus: 'unread',
        collectionIds: [],
        tags: [],
        stateUpdatedAt: 1000,
    });
    await saveBookBundle(
        {
            id,
            contentHash: id,
            filename: 'cover.txt',
            title: 'Cover Test',
            author: 'A',
            description: '',
            format: 'txt',
            size: 10,
            addedAt: 1000,
            lastOpenedAt: 0,
            hasLocalPayload: true,
            onShelf: true,
            readingStatus: 'unread',
            collectionIds: [],
            tags: [],
            stateUpdatedAt: 2000,
        },
        { id, format: 'txt', txtChapters: [], toc: [] },
    );
    const saved = await getBookMeta(id);
    assert.equal(saved?.hasLocalCover, true);

    const { blocks } = parseMarkdownBlocks('---\ntitle: Demo\n---\n\n1. Item one\n---\n\nReal Heading\n===\n');
    const headings = blocks.filter(b => b.headingLevel !== undefined);
    assert.deepEqual(
        headings.map(h => h.headingTitle),
        ['Real Heading'],
    );
});
