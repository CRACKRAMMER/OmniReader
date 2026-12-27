import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { syncWithGoogleDrive } from '../src/providers/cloud/googleDriveSync.ts';
import { syncWithWebDav } from '../src/providers/cloud/webdavSync.ts';
import { loadAllSourceCredentials, saveSourceCredential } from '../src/providers/auth/credentialStore.ts';
import { disconnectGoogleDriveAccount, loadCloudSyncOverview, runGoogleDriveSyncNow, runWebDavSyncNow, saveAndTestWebDavConfig } from '../src/providers/cloud/cloudSyncManager.ts';
import { importBytesAsBook } from '../src/services/bookImporter.ts';
import { resetDbHandleForTests } from '../src/storage/db.ts';
import { exportLocalBackupSnapshot } from '../src/services/localBackup.ts';
import { deleteKv, getKv, listAllAnnotations, listBookMetas, putAnnotation, setKv } from '../src/storage/repositories.ts';

const config = { url: 'https://example.test/cloud/', username: '', syncBookFiles: true };
const bytes = new TextEncoder().encode('# Heading\n\nHello.\n');
const text = value => new TextDecoder().decode(value);

async function emptyLibrary() {
    await resetDbHandleForTests();
    globalThis.indexedDB = new IDBFactory();
}

// Store test files by name, using the same name as the synthetic Drive file ID.
// Only text fixtures are uploaded through the mock multipart parser.
function mockCloud(provider, beforeWrite = () => {}) {
    const files = new Map();
    const writes = [];
    const unavailable = new Map();
    const fetchImpl = async (input, { method, body }) => {
        const url = new URL(input);
        if (method === 'MKCOL') return new Response(null, { status: 201 });
        const query = url.searchParams.get('q');
        if (query) {
            const name = query.match(/name = '([^']+)'/)[1];
            const found = files.has(name) || ['OmniReader', 'books'].includes(name);
            return Response.json({ files: found ? [{ id: name }] : [] });
        }
        let name = decodeURIComponent(url.pathname.split('/').at(-1));
        let payload = body;
        if (url.searchParams.get('uploadType') === 'multipart') {
            const parts = text(body).split('\r\n\r\n');
            name = JSON.parse(parts[1].split('\r\n')[0]).name;
            payload = parts.slice(2).join('\r\n\r\n').split('\r\n--omnireader_')[0];
        }
        if (unavailable.has(name)) return new Response(null, { status: unavailable.get(name) });
        if (method === 'GET') {
            return files.has(name) ? new Response(files.get(name)) : new Response(null, { status: 404 });
        }
        assert.ok(['PUT', 'PATCH', 'POST'].includes(method));
        beforeWrite(name, files);
        writes.push(name);
        files.set(name, payload);
        return Response.json({ id: name });
    };
    const sync = () => provider === 'webdav'
        ? syncWithWebDav({ config, password: '', fetchImpl })
        : syncWithGoogleDrive({
              config: { clientId: 'test', syncBookFiles: true },
              credential: { access_token: '' },
              fetchImpl,
          });
    const index = async () => new Response(files.get('index.json')).json();
    return { files, writes, unavailable, sync, index, fetchImpl };
}

for (const provider of ['webdav', 'gdrive']) {
    test(`${provider} keeps v1 hash entries and restores equal-byte TXT and Markdown independently`, async () => {
        await emptyLibrary();
        const cloud = mockCloud(provider);
        const txt = await importBytesAsBook(bytes, 'demo.txt');
        assert.equal((await cloud.sync()).uploadedBooks, 1);
        const legacy = await cloud.index();
        const hash = txt.contentHash;
        assert.deepEqual(Object.keys(legacy.books), [hash]);
        assert.equal(legacy.books[hash].bookId, txt.id);
        const md = await importBytesAsBook(bytes, 'demo.markdown');
        assert.equal((await cloud.sync()).uploadedBooks, 1);
        const index = await cloud.index();
        assert.deepEqual(index.books[hash], legacy.books[hash]);
        assert.equal(index.books[hash + '.md'].bookId, md.id);

        await emptyLibrary();
        assert.equal((await cloud.sync()).downloadedBooks, 2);
        assert.deepEqual((await listBookMetas()).map(m => m.id).sort(), [md.id, txt.id]);
        const repeated = await cloud.sync();
        assert.equal(repeated.downloadedBooks + repeated.uploadedBooks, 0);
        assert.equal(cloud.writes.filter(name => name === 'index.json').length, 2);
    });

    test(`${provider} reads a v1 digest key without redundant hash or Drive ID`, async () => {
        await emptyLibrary();
        const cloud = mockCloud(provider);
        const txt = await importBytesAsBook(bytes, 'demo.txt');
        await cloud.sync();
        const legacy = await cloud.index();
        const entry = legacy.books[txt.contentHash];
        delete entry.contentHash;
        delete entry.driveFileId;
        cloud.files.set('index.json', JSON.stringify(legacy));
        await emptyLibrary();
        assert.equal((await cloud.sync()).downloadedBooks, 1);
        assert.equal((await listBookMetas())[0].id, txt.id);
        assert.deepEqual(await cloud.index(), legacy);
    });

    test(`${provider} refuses to replace an unreadable or unsupported book index`, async () => {
        await emptyLibrary();
        await importBytesAsBook(bytes, 'demo.txt');
        const cloud = mockCloud(provider);
        for (const broken of [
            '', '{', 'null', '{"schema_version":2,"books":{}}',
            '{"schema_version":1,"books":[]}', '{"schema_version":1,"books":{"bad":null}}',
        ]) {
            cloud.files.set('index.json', broken);
            await assert.rejects(cloud.sync(), /Invalid cloud book index/);
            assert.equal(cloud.files.get('index.json'), broken);
        }
        cloud.unavailable.set('index.json', 503);
        await assert.rejects(cloud.sync(), /503/);
        assert.ok(cloud.writes.every(name => name === 'sync-state-v1.json'));
    });

    test(`${provider} preserves an index changed by another device during file transfer`, async () => {
        await emptyLibrary();
        const changed = JSON.stringify({ schema_version: 1, updated_at: 99, books: {} });
        const cloud = mockCloud(provider, (name, files) => {
            if (name.endsWith('.txt')) files.set('index.json', changed);
        });
        cloud.files.set('index.json', JSON.stringify({ schema_version: 1, updated_at: 1, books: {} }));
        await importBytesAsBook(bytes, 'demo.txt');
        await assert.rejects(cloud.sync(), /changed during sync/);
        assert.equal(cloud.files.get('index.json'), changed);
        assert.equal(cloud.writes.includes('index.json'), false);
    });

    test(`${provider} records successful uploads and retries only failed books`, async () => {
        await emptyLibrary();
        const cloud = mockCloud(provider);
        const txt = await importBytesAsBook(bytes, 'demo.txt');
        const md = await importBytesAsBook(bytes, 'demo.md');
        cloud.unavailable.set(txt.contentHash + '.txt', 507);
        await assert.rejects(cloud.sync(), /1 uploaded, 0 downloaded, 1 failed.*507/);
        assert.deepEqual(Object.values((await cloud.index()).books).map(e => e.bookId), [md.id]);
        cloud.unavailable.clear();
        assert.equal((await cloud.sync()).uploadedBooks, 1);
        assert.equal(Object.keys((await cloud.index()).books).length, 2);
    });

    test(`${provider} reports failed, truncated and unparseable downloads instead of success`, async () => {
        await emptyLibrary();
        const cloud = mockCloud(provider);
        const txt = await importBytesAsBook(bytes, 'demo.txt');
        await cloud.sync();
        await emptyLibrary();
        const key = txt.contentHash + '.txt';
        cloud.unavailable.set(key, 503);
        await assert.rejects(cloud.sync(), /1 failed.*503/);
        cloud.unavailable.clear();
        cloud.files.set(key, 'incomplete');
        await assert.rejects(cloud.sync(), /1 failed.*integrity/);
        cloud.files.set(key, bytes);
        const index = await cloud.index();
        const entry = index.books[txt.contentHash];
        Object.assign(entry, { format: 'epub', filename: 'demo.epub', remoteName: 'demo.epub' });
        delete entry.driveFileId;
        cloud.files.set('index.json', JSON.stringify(index));
        cloud.files.set('demo.epub', bytes);
        await assert.rejects(cloud.sync(), /1 failed/);
        assert.equal((await listBookMetas()).length, 0);
    });
}

test('WebDAV does not advance lastSyncAt after a partial sync', async t => {
    await emptyLibrary();
    const cloud = mockCloud('webdav');
    t.mock.method(globalThis, 'fetch', cloud.fetchImpl);
    const key = 'cloud_webdav_config_v1';
    await setKv(key, { ...config, lastSyncAt: 100 });
    const txt = await importBytesAsBook(bytes, 'demo.txt');
    cloud.unavailable.set(txt.contentHash + '.txt', 507);
    await assert.rejects(runWebDavSyncNow(), /507/);
    assert.equal((await getKv(key)).lastSyncAt, 100);
    cloud.unavailable.clear();
    await runWebDavSyncNow();
    assert.ok((await getKv(key)).lastSyncAt > 100);
});

test('WebDAV uses conditional writes for new and versioned files and surfaces conflicts', async () => {
    await emptyLibrary();
    const cloud = mockCloud('webdav');
    const writes = [];
    const fetchImpl = async (url, init) => {
        if (init.method === 'PUT') {
            writes.push(init.headers);
            if (init.headers['If-Match']) return new Response(null, { status: 412 });
        }
        const res = await cloud.fetchImpl(url, init);
        if (init.method === 'GET' && res.ok) res.headers.set('ETag', '"revision-1"');
        return res;
    };
    const run = () => syncWithWebDav({ config, password: '', fetchImpl });
    await run();
    assert.equal(writes[0]['If-None-Match'], '*');
    await assert.rejects(run(), /412/);
    assert.equal(writes[1]['If-Match'], '"revision-1"');
    assert.equal(cloud.writes.length, 1);
});

for (const provider of ['webdav', 'gdrive']) {
    for (const target of ['sync-state-v1.json', 'index.json']) {
        test(`${provider} detects a replaced ${target} after the server accepts a write`, async () => {
            await emptyLibrary();
            const cloud = mockCloud(provider);
            await importBytesAsBook(bytes, 'sample.txt');
            const fetchImpl = async (input, init) => {
                const result = await cloud.fetchImpl(input, init);
                if (['PUT', 'PATCH', 'POST'].includes(init.method) && cloud.writes.at(-1) === target) {
                    cloud.files.set(target, '{"fromOtherDevice":true}');
                }
                return result;
            };
            const request = provider === 'webdav'
                ? syncWithWebDav({ config, password: '', fetchImpl })
                : syncWithGoogleDrive({
                      config: { clientId: 'test', syncBookFiles: true },
                      credential: { access_token: '' }, fetchImpl,
                  });
            await assert.rejects(request, /changed during sync/);
            assert.equal(cloud.files.get(target), '{"fromOtherDevice":true}');
            assert.equal(cloud.writes.filter(name => name === target).length, 1);
        });
    }
}

test('Drive never chooses an arbitrary state file or creates one from incomplete search results', async () => {
    await emptyLibrary();
    for (const search of [
        { files: [{ id: 'a' }, { id: 'b' }] },
        { files: [], incompleteSearch: true },
        { files: [], nextPageToken: 'more' },
    ]) {
        const cloud = mockCloud('gdrive');
        const fetchImpl = (input, init) => new URL(input).searchParams.get('q')?.includes('sync-state-v1.json')
            ? Response.json(search) : cloud.fetchImpl(input, init);
        await assert.rejects(syncWithGoogleDrive({
            config: { clientId: 'test', syncBookFiles: false },
            credential: { access_token: '' }, fetchImpl,
        }), /ambiguous|incomplete/i);
        assert.deepEqual(cloud.writes, []);
    }
});

test('Drive detects a duplicate created while a new state file is being uploaded', async () => {
    await emptyLibrary();
    const cloud = mockCloud('gdrive');
    const fetchImpl = (input, init) => {
        if (cloud.writes.length && new URL(input).searchParams.get('q')?.includes('sync-state-v1.json')) {
            return Response.json({ files: [{ id: 'sync-state-v1.json' }, { id: 'second' }] });
        }
        return cloud.fetchImpl(input, init);
    };
    await assert.rejects(syncWithGoogleDrive({
        config: { clientId: 'test', syncBookFiles: false },
        credential: { access_token: '' }, fetchImpl,
    }), /ambiguous/i);
    assert.deepEqual(cloud.writes, ['sync-state-v1.json']);
});

test('an in-flight WebDAV sync cannot resurrect or replace settings changed in another tab', async t => {
    const key = 'cloud_webdav_config_v1';
    const cloud = mockCloud('webdav');
    let replacement;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const res = await cloud.fetchImpl(url, init);
        if (init.method === 'PUT') {
            if (replacement) await setKv(key, replacement);
            else await deleteKv(key);
        }
        return res;
    });
    for (replacement of [undefined, { ...config, url: 'https://example.test/other/', lastSyncAt: 101 }]) {
        await emptyLibrary();
        await setKv(key, { ...config, lastSyncAt: 100 });
        const initialWrites = cloud.writes.length;
        await assert.rejects(runWebDavSyncNow(), /connection changed/i);
        assert.deepEqual(cloud.writes.slice(initialWrites), ['sync-state-v1.json']);
        assert.deepEqual(await getKv(key), replacement);
    }
});

for (const outcome of ['disconnected', 'replaced', 'unchanged']) {
    test(`Drive refresh only updates its original connection (account ${outcome})`, async t => {
        await emptyLibrary();
        const key = 'cloud_gdrive_config_v1';
        const id = '__cloud_gdrive__';
        const original = {
            source_id: id, base_url: 'https://www.googleapis.com/drive/v3',
            auth_type: 'oauth2_pkce', access_token: 'expired', refresh_token: 'fixture',
            updated_at: 1, expires_at: 1,
        };
        const settings = { clientId: 'test', syncBookFiles: false };
        const save = entry => saveSourceCredential(entry, { persistWebSession: true, setActiveSync: false });
        await setKv(key, settings);
        await save(original);
        let started, finish;
        const refreshing = new Promise(resolve => { started = resolve; });
        const tokenResponse = new Promise(resolve => { finish = resolve; });
        const cloud = mockCloud('gdrive');
        let queries = 0;
        t.mock.method(globalThis, 'fetch', async (url, init) => {
            if (String(url).endsWith('/token')) {
                started();
                return tokenResponse;
            }
            if (String(url).endsWith('/revoke')) return new Response(null, { status: 200 });
            queries++;
            return cloud.fetchImpl(url, init);
        });
        const pending = runGoogleDriveSyncNow();
        await refreshing;
        if (outcome !== 'unchanged') await disconnectGoogleDriveAccount();
        if (outcome === 'replaced') {
            await save({ ...original, access_token: 'replacement', updated_at: 2 });
            await setKv(key, settings);
        }
        finish(Response.json({ access_token: 'renewed', token_type: 'Bearer', expires_in: 3600 }));
        if (outcome === 'unchanged') {
            await pending;
            assert.ok(queries > 0);
        } else {
            await assert.rejects(pending, /connection changed/i);
            assert.equal(queries, 0);
        }
        const current = (await loadAllSourceCredentials()).credentials.get(id);
        assert.equal((await loadCloudSyncOverview()).gdrive.connected, outcome !== 'disconnected');
        assert.equal(current?.access_token,
            outcome === 'disconnected' ? undefined : outcome === 'replaced' ? 'replacement' : 'renewed');
    });
}

test('changing WebDAV accounts clears an obsolete saved password', async t => {
    await emptyLibrary();
    t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 207 }));
    await saveAndTestWebDavConfig({ ...config, username: 'first', password: 'fixture' });
    assert.ok((await loadCloudSyncOverview()).webdav.hasPassword);
    await saveAndTestWebDavConfig({ ...config, username: 'second', password: '' });
    assert.equal((await loadCloudSyncOverview()).webdav.hasPassword, false);
    assert.equal((await loadAllSourceCredentials()).credentials.has('__cloud_webdav__'), false);
});

for (const provider of ['webdav', 'gdrive']) {
    test(provider + ' never overwrites a damaged remote snapshot with a partial merge', async () => {
        await emptyLibrary();
        const cloud = mockCloud(provider);
        const locator = {chapterIndex: 0, blockIndex: 1, charOffset: 0, blockProgress: 0, percentage: 0.1};
        const note = {
            id: 'note', bookId: 'b', kind: 'bookmark', color: null, locator,
            createdAt: 10, updatedAt: 20, deletedAt: null, quote: 'quote', note: 'keep me', dirty: true,
        };
        await putAnnotation(note);
        const snapshot = await exportLocalBackupSnapshot();
        const originalNotes = await listAllAnnotations();
        const incompleteNotes = Object.keys(snapshot.annotations[0]).filter(key => key !== 'color').map(key => ({
            annotations: [{...snapshot.annotations[0], updatedAt: 30, [key]: undefined}],
        }));
        for (const bad of [{annotations: [{id: 'note', bookId: 'b', locator}]}, ...incompleteNotes,
            {annotations: [{id: 'note', note: 'missing locator'}]}, {reading_progress: {}},
            {reading_progress: [{bookId: 'b', locator}]}, {preferences: {fontSize: 42}},
            {collections: [{id: 'c', name: 'no timestamp'}]},
            {reading_sessions: [{id:'s',bookId:'b',dateKey:'2025-01-01',durationSec:60}]},
            {book_states: [{book_key:'b',reading_status:'unread',collection_ids:[]}]},
            {preferences: {updatedAt: 140}}, {preferences: {unknownPreference: true, updatedAt: 140}},
            ...[0, 1.5, 86401].map(durationSec => ({ reading_sessions: [{
                id: 'session', bookId: 'b', dateKey: '2026-01-01', durationSec, startedAt: 1, endedAt: 20, deviceId: 'device',
            }] })),
            {preferences: {customCss: [], updatedAt: 100}}, {preferences: {fontFamily: 42}},
            {book_states: [{book_key: 'a', reading_status: ['reading']}]},
            {book_states: [{book_key: 'a'}]}, {reading_sessions: [null]}, {collections: [{id:'missing-name'}]},
            {annotations: [{id: 'a', bookId: 'b', kind: 'bookmark', note: 'text', updatedAt: 4, locator: {}}]},
            {collections: [{id:'same', name:'a', updatedAt:1}, {id:'same', name:'b', updatedAt:1}]}]) {
            const original = JSON.stringify({...snapshot, ...bad});
            cloud.files.set('sync-state-v1.json', original);
            await assert.rejects(cloud.sync());
            assert.equal(cloud.files.get('sync-state-v1.json'), original);
            assert.deepEqual(await listAllAnnotations(), originalNotes);
            assert.deepEqual(cloud.writes, []);
        }
    });
}

for (const provider of ['webdav', 'gdrive']) {
    test(provider + ' merges older partial preference formats without resetting local settings', async () => {
        await emptyLibrary();
        const cloud = mockCloud(provider);
        const prefs = { theme: 'dark', readerTheme: 'oled', locale: 'en', customCss: 'p{color:red}', updatedAt: 10 };
        await setKv('reader_preferences', prefs);
        const snapshot = await exportLocalBackupSnapshot();
        cloud.files.set('sync-state-v1.json', JSON.stringify({
            ...snapshot, preferences: { fontSize: 28, updatedAt: 20 },
        }));
        await cloud.sync();
        const local = await getKv('reader_preferences');
        const remote = JSON.parse(text(cloud.files.get('sync-state-v1.json'))).preferences;
        for (const row of [local, remote]) {
            assert.equal(row.fontSize, 28);
            assert.equal(row.theme, prefs.theme);
            assert.equal(row.readerTheme, prefs.readerTheme);
            assert.equal(row.locale, prefs.locale);
            assert.equal(row.customCss, prefs.customCss);
        }
    });
}
