import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { listReadingSessions, saveBookBundle } from '../src/storage/repositories.ts';
import {
    closeReader,
    flushReadingSession,
    hydrateReaderStore,
    markReadingActivity,
    openBookInReader,
    readerStore,
} from '../src/stores/readerStore.ts';
import { startBackgroundSyncLifecycle } from '../src/stores/syncStore.ts';

const { window } = new JSDOM('', { pretendToBeVisual: true });
globalThis.window = window;
globalThis.document = window.document;
await hydrateReaderStore();
startBackgroundSyncLifecycle();

const epoch = 1_700_000_000_000;

function reading(t) {
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    readerStore.setState({ activeBookId: t.name });
    markReadingActivity();
    t.after(async () => {
        await closeReader();
        visibility('visible');
    });

    function visibility(state) {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
        document.dispatchEvent(new window.Event('visibilitychange'));
    }

    return {
        at(seconds, event) {
            now = epoch + seconds * 1000;
            if (event === 'hidden' || event === 'visible') visibility(event);
            else if (event) window.dispatchEvent(new window.Event(event));
        },
        async intervals(bookId = t.name) {
            await flushReadingSession(now, 1);
            const sessions = await listReadingSessions();
            return sessions.filter(s => s.bookId === bookId).reverse().map(s => [
                (s.startedAt - epoch) / 1000, (s.endedAt - epoch) / 1000, s.durationSec,
            ]);
        },
    };
}

test('time spent hidden is excluded even when activity resumes within the idle cap', async t => {
    const { at, intervals } = reading(t);
    at(10, 'hidden');
    at(70, 'visible');
    markReadingActivity();
    at(80);
    assert.deepEqual(await intervals(), [[0, 10, 10], [70, 80, 10]]);
});

test('idle time is capped and showing the book starts a fresh slice without input', async t => {
    const { at, intervals } = reading(t);
    at(150, 'hidden');
    at(220);
    markReadingActivity();
    at(280);
    await flushReadingSession();
    at(420, 'visible');
    at(550);
    assert.deepEqual(await intervals(), [[0, 120, 120], [420, 540, 120]]);
});

test('rapid and duplicate visibility events do not double count or lose short reads', async t => {
    const { at, intervals } = reading(t);
    at(2, 'hidden');
    at(5, 'hidden');
    at(6, 'visible');
    at(7, 'visible');
    at(9, 'hidden');
    at(10, 'visible');
    at(10.5, 'hidden');
    at(50, 'visible');
    at(52);
    assert.deepEqual(await intervals(), [[0, 2, 2], [6, 9, 3], [50, 52, 2]]);
});

test('Android lifecycle and page visibility must both permit reading', async t => {
    const { at, intervals } = reading(t);
    at(6, 'omnireader-pause');
    at(8, 'hidden');
    at(20, 'omnireader-resume');
    at(24, 'visible');
    at(30, 'hidden');
    at(32, 'omnireader-pause');
    at(40, 'visible');
    at(42, 'omnireader-resume');
    at(46);
    assert.deepEqual(await intervals(), [[0, 6, 6], [24, 30, 6], [42, 46, 4]]);
});

test('closing a hidden book never bills the time until close', async t => {
    const { at, intervals } = reading(t);
    at(4, 'hidden');
    at(25);
    await closeReader();
    at(50, 'visible');
    at(55);
    assert.deepEqual(await intervals(), [[0, 4, 4]]);
});

test('switching books in the background starts the new book only when visible', async t => {
    const { at, intervals } = reading(t);
    const id = 'second-book';
    await saveBookBundle(
        { id, format: 'txt', title: 'Second', author: 'Author', size: 4, hasLocalPayload: true, readingStatus: 'reading', collectionIds: [], tags: [] },
        { id, format: 'txt', txtChapters: [{ title: 'Chapter', paragraphs: ['Test'] }], toc: [] },
    );
    at(6, 'hidden');
    at(12);
    assert.equal(await openBookInReader(id), true, readerStore.getState().loadError);
    at(40);
    markReadingActivity();
    at(60, 'visible');
    at(65);
    assert.deepEqual(await intervals(id), [[60, 65, 5]]);
    assert.deepEqual(await intervals(), [[0, 6, 6]]);
});

test('a delayed activity event banks the previous slice up to its idle deadline', async t => {
    const { at, intervals } = reading(t);
    at(150);
    markReadingActivity();
    at(160);
    assert.deepEqual(await intervals(), [[0, 120, 120], [150, 160, 10]]);
});

test('crossing local midnight preserves the total and credits each calendar day', async t => {
    const { at, intervals } = reading(t);
    at(3, 'hidden');
    const midnight = new Date(2026, 9, 4).getTime();
    const offset = (midnight - epoch) / 1000;
    at(offset - 25, 'visible');
    at(offset + 5);
    await intervals();
    const sessions = (await listReadingSessions()).filter(s => s.bookId === t.name && s.endedAt >= midnight);
    assert.deepEqual(sessions.map(s => [s.dateKey, s.durationSec]), [['2026-10-04', 5], ['2026-10-03', 25]]);
});
