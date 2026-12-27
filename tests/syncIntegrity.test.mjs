import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { resetDbHandleForTests } from '../src/storage/db.ts';
import {
    applySyncDelta, collectDirtySyncBatch, countPendingSyncItems, getPreferences,
    getSyncCursor, listCollections, mergeReaderPreferences, putCollection, savePreferences,
    setKv, setSyncCursor,
} from '../src/storage/repositories.ts';
import { importLocalBackupSnapshot, exportLocalBackupSnapshot } from '../src/services/localBackup.ts';
import { syncNow, syncStore, connectBearerSource } from '../src/stores/syncStore.ts';
import { OblpV1Provider } from '../src/providers/oblp/oblpProvider.ts';
import { providerRegistry } from '../src/providers/registry.ts';
import { loadBookSources } from '../src/providers/auth/credentialStore.ts';
import { sanitizeSnapshotForCloud } from '../src/providers/cloud/webdavSync.ts';
import { clearWebDavConfig, runWebDavSyncNow } from '../src/providers/cloud/cloudSyncManager.ts';

const source = {
    id: 'reader-test', name: 'test', kind: 'oblp-v1', baseUrl: 'https://example.invalid',
    apiBaseUrl: 'https://example.invalid/api', enabled: true, authType: 'none',
    capabilities: ['sync.state'], grantedCapabilities: ['sync.state'],
};

test.beforeEach(async () => {
    providerRegistry.clearAll();
    await resetDbHandleForTests();
    globalThis.indexedDB = new IDBFactory();
    syncStore.setState({ activeSyncSourceId: source.id, sources: [source], deviceId: 'test', autoSync: false });
});

const collection = (time, name = 'local') => ({
    id: 'a', name, description: '', sortOrder: 0, updatedAt: time, deletedAt: null, dirty: true,
});
const delta = (deltas = {}) => ({ head_seq: 5, has_more: false, deltas, server_time: Date.now() });

test('a forced restore wins over the previous collection and pending book state at the next sync', async () => {
    const now = Date.now() + 10000;
    await putCollection(collection(now));
    const book = {book_key: 'b', reading_status: 'finished', collection_ids: [], updated_at: now};
    await setKv('synced_book_states_v1', { b: book });
    await importLocalBackupSnapshot({
        schema_version: 1, collections: [collection(now - 100, 'backup')],
        book_states: [{ ...book, reading_status: 'unread', updated_at: now - 100 }],
    }, { forceRestore: true });
    const batch = await collectDirtySyncBatch();
    await applySyncDelta(source.id, 'd', null, delta({
        collections: [{ id: 'a', name: 'local', description: '', sort_order: 0, updated_at: now, deleted_at: null }],
        book_states: [book],
    }), batch.dirtyKeys, batch.sentSnapshotTimestamps);
    assert.equal((await listCollections())[0].name, 'backup');
    const restored = (await exportLocalBackupSnapshot()).book_states[0];
    assert.equal(restored.reading_status, 'unread');
    assert.ok(restored.updated_at > now);
});

const localImage = 'data:image/png;base64,AQID';
const otherImage = 'data:image/png;base64,BAUG';
const prefs = (dataUrl, updatedAt) => mergeReaderPreferences({
    updatedAt, backgroundImage: { enabled: true, dataUrl, opacity: .5, blurPx: 8 },
});
test('even tiny wallpapers stay local, including legacy inline preferences', async () => {
    const now = Date.now();
    await setKv('reader_preferences', prefs(localImage, now));
    await setKv('preferences_dirty', true);
    const backup = await exportLocalBackupSnapshot();
    assert.equal(sanitizeSnapshotForCloud(backup).preferences.backgroundImage.dataUrl, '');
    assert.equal(backup.preferences.backgroundImage.dataUrl, localImage);
    assert.equal((await collectDirtySyncBatch()).payload.preferences.preferences.backgroundImage.dataUrl, '');
    await savePreferences(prefs(localImage, now));
    await applySyncDelta(source.id, 'd', null, delta({
        preferences: {updated_at: now + 1, preferences: prefs(otherImage, now + 1)},
    }));
    assert.equal((await getPreferences()).backgroundImage.dataUrl, localImage);
    await importLocalBackupSnapshot({...await exportLocalBackupSnapshot(), preferences: prefs(otherImage, now + 2)}, {source: 'cloud'});
    assert.equal((await getPreferences()).backgroundImage.dataUrl, localImage);
    await importLocalBackupSnapshot({schema_version: 1, preferences: prefs(otherImage, now + 3)});
    assert.equal((await getPreferences()).backgroundImage.dataUrl, otherImage);
});

test('invalid backup wallpaper is checked before binary offload', async () => {
    await savePreferences(prefs(localImage, 100));
    for (const bad of ['data:image/bmp;base64,BAUG', 'data:image/png;base64,!!!!', 123]) {
        await importLocalBackupSnapshot({schema_version: 1, preferences: {
            ...prefs('', 200), backgroundImage: { enabled: true, dataUrl: bad },
        }}, {forceRestore: true});
        assert.equal((await getPreferences()).backgroundImage.dataUrl, localImage);
    }
});

function useProvider(fetchImpl) {
    const provider = new OblpV1Provider(source, null, {fetchImpl});
    providerRegistry.register(provider);
    providerRegistry.setActiveSyncSourceId(source.id);
    return provider;
}

test('an obsolete sync cannot expire a replacement with the same source ID', async () => {
    const response = Promise.withResolvers();
    const started = Promise.withResolvers();
    useProvider(async () => { started.resolve(); return response.promise; });
    const pending = syncNow();
    await started.promise;
    const replacement = useProvider(async () => Response.json(delta()));
    response.resolve(new Response(null, {status: 401}));
    await pending;
    assert.equal(providerRegistry.getActiveSyncProvider(), replacement);
    assert.ok(!(await loadBookSources())[0]?.sessionExpired);
    assert.equal(syncStore.getState().syncing, false);
});

test('an incomplete or regressing response cannot acknowledge unsent changes or rewind the cursor', async () => {
    await setSyncCursor(source.id, 4);
    await putCollection(collection(10));
    for (const bad of [{deltas:{}}, {...delta(), head_seq:3}, {...delta(), has_more:'false'},
        {...delta(), deltas:[]}, {...delta(), catalog_version:{}}, {...delta(), public_catalog_seq:-1},
        delta({annotations:{}}), delta({preferences:{updated_at:20, preferences:{customCss:42}}}),
        delta({annotations:[{id:'partial', book_key:'b', updated_at:12, locator:{}}]}),
        delta({collections:[{id:'a', name:{}, updated_at:40}]}),
        delta({book_states:[{book_key:'b', reading_status:'unknown', collection_ids:[], updated_at:24}]}),
        delta({reading_progress:[{book_key:'b', locator:[], updated_at:22}]}),
        delta({reading_sessions:[{id:'bad', duration_sec:-1}]}),
        delta({preferences:{updated_at:22, preferences:[]}})]) {
        useProvider(async () => Response.json(bad));
        await assert.rejects(syncNow());
        assert.equal(await getSyncCursor(source.id), 4);
        assert.equal(await countPendingSyncItems(), 1);
    }
});

test('reconnecting verifies the account before replacing the provider and starts a new account at zero', async t => {
    syncStore.setState({ autoSync: true });
    let user = 'one';
    const cursors = [];
    t.mock.method(globalThis, 'fetch', async (url, req) => {
        if (url.endsWith('/auth/me')) {
            if (!user) return new Response(null, {status:401});
            return Response.json({granted_capabilities: ['sync.state'], user: {id:user}, permissions: [], auth_scope:'sync'});
        }
        if (url.endsWith('/sync')) {
            const { since_seq } = JSON.parse(req.body);
            cursors.push(since_seq);
            return Response.json({...delta(), head_seq: since_seq + 1});
        }
        return Response.json({ok:true});
    });
    const login = () => connectBearerSource({
        existingSourceId: source.id, discovered: {...source, document: {server: {name:'Test'}, capabilities: ['sync.state']}},
        accessToken: 'fixture', authScope: 'sync',
    });
    await login();
    await setSyncCursor(source.id, 500);
    const first = providerRegistry.getActiveSyncProvider();
    user = '';
    await assert.rejects(login());
    assert.equal(providerRegistry.getActiveSyncProvider(), first);
    user = 'two';
    await login();
    assert.deepEqual(cursors, [0, 0]);
});

test('disconnecting WebDAV during a download stops both the pending import and any writeback', async t => {
    const response = Promise.withResolvers();
    const began = Promise.withResolvers();
    let writes = 0;
    await setKv('cloud_webdav_config_v1', {url: 'https://example.invalid/cloud/', username: '', syncBookFiles: false});
    t.mock.method(globalThis, 'fetch', async (_, init) => {
        if (init.method === 'MKCOL') return new Response(null, {status:201});
        if (init.method === 'PUT') { writes++; return new Response(null, {status:204}); }
        began.resolve();
        return response.promise;
    });
    const pending = runWebDavSyncNow();
    await began.promise;
    await clearWebDavConfig();
    response.resolve(Response.json({schema_version:1, collections:[collection(10)]}));
    await assert.rejects(pending, /connection changed/i);
    assert.equal(writes, 0);
    assert.deepEqual(await listCollections(), []);
});

test('failed catalog downloads are retried and a delayed response cannot replace a newer catalog', async () => {
    const { libraryStore, refreshSourceCatalog } = await import('../src/stores/libraryStore.ts');
    const { getCatalogVersion } = await import('../src/storage/repositories.ts');
    const catalog = version => ({ catalog_version: version, items: [], tags: [] });
    const provider = {
        sourceId: source.id, sourceName: 'Books', isAuthenticated: () => true,
        hasCapability: () => true, dispose() {}, listAllBooks: async () => catalog('1:1'),
        sync: async () => ({ ...delta(), catalog_version: '1:2' }),
    };
    providerRegistry.register(provider);
    providerRegistry.setActiveSyncSourceId(source.id);
    await refreshSourceCatalog(source.id);
    let calls = 0;
    provider.listAllBooks = async () => {
        if (++calls === 1) throw new Error('temporary failure');
        return catalog('1:2');
    };
    await syncNow();
    assert.equal(await getCatalogVersion(source.id), '1:1');
    await syncNow();
    assert.equal(calls, 2);
    const old = Promise.withResolvers();
    provider.listAllBooks = () => old.promise;
    const slow = refreshSourceCatalog(source.id);
    provider.listAllBooks = async () => catalog('1:4');
    await refreshSourceCatalog(source.id);
    old.resolve(catalog('1:3'));
    await slow;
    assert.equal(await getCatalogVersion(source.id), '1:4');
    assert.equal(libraryStore.getState().remoteCatalogs[source.id].catalogVersion, '1:4');
});

test('native credential errors never report a false save or revive an older web fallback', async () => {
    const { loadAllSourceCredentials, saveSourceCredential, deleteSourceCredential } =
        await import('../src/providers/auth/credentialStore.ts');
    const id = 'native';
    const run = async () => (await loadAllSourceCredentials()).credentials.get(id)?.updated_at;
    const record = version => ({ source_id: id, access_token: crypto.randomUUID(), updated_at: version });
    await setKv('source_credentials_v1', { [id]: record(1) });
    let current;
    let fail = '';
    const original = globalThis.window;
    globalThis.window = { __TAURI_INTERNALS__: { invoke: async (cmd, input) => {
        if (fail === cmd) throw new Error('native unavailable');
        if (cmd === 'get_source_credentials') return { credentials: current ? [current] : [] };
        if (cmd === 'save_source_credential') current = input.entry;
        else if (cmd === 'remove_source_credential') current = undefined;
        else throw new Error('unexpected command');
        return {};
    } } };
    try {
        assert.equal(await run(), 1);
        await saveSourceCredential(record(2));
        fail = 'save_source_credential';
        await assert.rejects(saveSourceCredential(record(3)));
        assert.equal(await run(), 2);
        fail = 'get_source_credentials';
        assert.equal(await run(), undefined);
        fail = 'remove_source_credential';
        await assert.rejects(deleteSourceCredential(id));
        assert.equal(await run(), 2);
        fail = '';
        current = undefined;
        assert.equal(await run(), undefined);
    } finally {
        if (original === undefined) delete globalThis.window;
        else globalThis.window = original;
    }
});

test('another tab advancing the sync cursor while a request is in flight prevents stale acknowledgement', async () => {
    await setSyncCursor(source.id, 4);
    await putCollection(collection(11));
    useProvider(async () => {
        await setSyncCursor(source.id, 7);
        return Response.json(delta());
    });
    await assert.rejects(syncNow());
    assert.equal(await getSyncCursor(source.id), 7);
    assert.equal(await countPendingSyncItems(), 1);
});

test('invalid preference types cannot break the next startup or replace valid settings', async () => {
    const malformed = {
        updatedAt: 200, theme: {}, readerTheme: 'constructor', locale: [], customBgColor: 9,
        fontFamily: null, customCss: { invalid: true }, fontSize: 20,
    };
    const normal = mergeReaderPreferences();
    const restored = mergeReaderPreferences(malformed);
    for (const key of ['theme', 'readerTheme', 'locale', 'customBgColor', 'fontFamily', 'customCss']) {
        assert.equal(restored[key], normal[key], key);
    }
    assert.equal(restored.fontSize, 20);
    await savePreferences({...normal, updatedAt: 100, fontSize: 21}, true);
    await assert.rejects(importLocalBackupSnapshot({schema_version: 1, preferences: malformed}), /preferences/);
    assert.equal((await getPreferences()).fontSize, 21);
});

for (const action of ['removed', 'replaced', 'disabled']) {
    test('a stale tab cannot send pending changes after another tab ' + action + ' its sync source', async () => {
        const { commitSourceChange } = await import('../src/providers/auth/credentialStore.ts');
        const requests = [];
        useProvider(async (url) => {
            requests.push(url);
            return Response.json(delta());
        });
        await commitSourceChange({
            expectedRevision: null, nextRevision: 'other-tab', active: action === 'replaced' ? source.id : null,
            sources: action === 'removed' ? [] : [{ ...source, connectionId: 'second' }],
        });
        await putCollection(collection(40));
        await assert.rejects(syncNow(), /another tab/);
        assert.equal(requests.length, 0);
        assert.equal(await countPendingSyncItems(), 1);
    });
}

test('an old response cannot acknowledge a new connection even when cursors match', async () => {
    const { commitSourceChange } = await import('../src/providers/auth/credentialStore.ts');
    const before = await collectDirtySyncBatch();
    await commitSourceChange({
        expectedRevision: null, nextRevision: 'second-tab', active: source.id,
        sources: [{ ...source, connectionId: 'second' }],
    });
    await assert.rejects(applySyncDelta(
        source.id, 'device', null, delta(), before.dirtyKeys, before.sentSnapshotTimestamps, 0, null,
    ), /another tab/);
    assert.equal(await getSyncCursor(source.id), 0);
    await assert.rejects(commitSourceChange({
        expectedRevision: null, nextRevision: 'first-tab', active: null, sources: [],
    }), /another tab/);
    assert.equal((await loadBookSources())[0].connectionId, 'second');
});

test('malformed saved sources cannot leak into providers or replace the last usable settings', async () => {
    const { hydrateSyncStore } = await import('../src/stores/syncStore.ts');
    const expired = { ...source, id: 'expired', authType: 'pairing_token', sessionExpired: true };
    for (const bad of [
        null,
        { ...expired, grantedCapabilities: undefined },
        { ...expired, grantedCapabilities: 'catalog.read' },
        { ...expired, grantedCapabilities: [{}] },
        { ...expired, capabilities: null },
        { ...expired, permissions: 'books:read' },
    ]) {
        const stored = [{ ...source, id: 'other' }, bad];
        await setKv('book_sources_v1', stored);
        await assert.rejects(hydrateSyncStore(), /invalid saved book source/i);
        assert.deepEqual(providerRegistry.listAll(), []);
        assert.deepEqual(syncStore.getState().sources, [source]);
        assert.deepEqual(await loadBookSources(), stored);
    }
    await setKv('book_sources_v1', [expired]);
    await hydrateSyncStore();
    assert.equal(syncStore.getState().sources[0].sessionExpired, true);
    assert.equal(providerRegistry.listActive().length, 0);
});

test('a previous session credential is ignored when the same source ID is reconnected', async t => {
    const { commitSourceChange } = await import('../src/providers/auth/credentialStore.ts');
    const { hydrateSyncStore } = await import('../src/stores/syncStore.ts');
    const previous = globalThis.sessionStorage;
    const stale = { source_id: source.id, connection_id: 'first', access_token: 'old' };
    const storage = { getItem: () => JSON.stringify({ [source.id]: stale }) };
    Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: storage});
    t.after(() => {
        Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: previous});
    });
    await commitSourceChange({
        expectedRevision: null, nextRevision: 'other-tab', active: source.id,
        sources: [{...source, authType: 'bearer', connectionId: 'second'}],
    });
    await hydrateSyncStore();
    assert.equal(providerRegistry.getActiveSyncProvider(), undefined);
    assert.equal(syncStore.getState().sources[0].sessionExpired, true);
});

test('backup clock skew and an old sync response do not roll back new local edits', async () => {
    const { hydrateLocalLibrary, updateLibraryCollection } = await import('../src/stores/libraryStore.ts');
    const { hydrateReaderStore, readerStore, updateReaderPreferences, updateReaderProgress } =
        await import('../src/stores/readerStore.ts');
    const timestamp = Date.now() + 30000;
    const locator = percentage => ({ chapterIndex: 0, blockIndex: 0, charOffset: 0, blockProgress: percentage, percentage });
    await importLocalBackupSnapshot({
        schema_version: 1,
        collections: [collection(timestamp, 'original')],
        reading_progress: [{ bookId: 'book', locator: locator(0.1), updatedAt: timestamp }],
        preferences: { fontSize: 22, updatedAt: timestamp },
    }, { forceRestore: true });
    await hydrateLocalLibrary();
    await hydrateReaderStore();
    readerStore.setState({ activeBookId: 'book' });
    const batch = await collectDirtySyncBatch();
    await updateLibraryCollection('a', {name: 'edited'});
    await updateReaderProgress({ ...locator(0.7), blockOffsetRatio: 0.513 }, true);
    await updateReaderPreferences({fontSize: 32});
    await applySyncDelta('srv', 'dev', null, delta(), batch.dirtyKeys, batch.sentSnapshotTimestamps);
    assert.equal(await countPendingSyncItems(), 3);
    await applySyncDelta('srv', 'dev', null, { ...delta(batch.payload), head_seq: 6 });
    const result = await exportLocalBackupSnapshot();
    assert.equal(result.collections[0].name, 'edited');
    assert.equal(result.reading_progress[0].locator.percentage, 0.7);
    assert.equal(result.reading_progress[0].locator.blockOffsetRatio, 0.513);
    await importLocalBackupSnapshot(result, { forceRestore: true });
    assert.equal((await exportLocalBackupSnapshot()).reading_progress[0].locator.blockOffsetRatio, 0.513);
    assert.equal(result.preferences.fontSize, 32);
    assert.equal(await countPendingSyncItems(), 3);
    readerStore.setState({ activeBookId: null });
});

test('an automatic request observes the saved toggle, while manual sync remains available', async () => {
    const { updateSyncPreferences, scheduleAutoSync } = await import('../src/stores/syncStore.ts');
    let sent = 0;
    useProvider(async () => { sent++; return Response.json(delta()); });
    await putCollection(collection(30));
    await updateSyncPreferences({autoSync: true});
    scheduleAutoSync();
    await updateSyncPreferences({autoSync: false});
    await syncNow({automatic: true});
    syncStore.setState({autoSync: true});
    await syncNow({automatic: true});
    assert.equal(sent, 0);
    assert.equal(await countPendingSyncItems(), 1);
    await syncNow();
    assert.equal(sent, 1);
    assert.equal(await countPendingSyncItems(), 0);
});

test('uploads respect batch limits, drain server pages first, and only acknowledge sent records', async () => {
    const collections = Array.from({ length: 501 }, (_, n) => ({
        ...collection(100 + n), id: 'test-' + String(n).padStart(3, '0'),
    }));
    await importLocalBackupSnapshot({ schema_version: 1, collections }, { forceRestore: true });
    const requests = [];
    useProvider(async (_url, init) => {
        const { changes, since_seq } = JSON.parse(init.body);
        const ids = changes.collections?.map(c => c.id) ?? [];
        requests.push([since_seq, ids.length]);
        if (requests.length === 1) {
            assert.equal(ids.length, 500);
            assert.ok(!ids.includes('test-500'));
            await putCollection({ ...collections[0], name: 'new edit', updatedAt: Date.now() + 5000 });
            return Response.json({ ...delta(), has_more: true });
        }
        if (requests.length === 2) {
            assert.deepEqual(changes, {});
            return Response.json({ ...delta(), head_seq: 7 });
        }
        if (requests.length === 3) {
            assert.deepEqual(ids, ['test-500']);
            throw new Error('offline');
        }
        assert.deepEqual(ids, ['test-000', 'test-500']);
        return Response.json({ ...delta(), head_seq: 9 });
    });
    await assert.rejects(syncNow(), /offline/);
    assert.equal(await getSyncCursor(source.id), 7);
    assert.equal(syncStore.getState().lastSeq, 7);
    assert.equal(syncStore.getState().pendingCount, 2);
    assert.equal(await countPendingSyncItems(), 2);
    await syncNow();
    assert.equal(await countPendingSyncItems(), 0);
    assert.deepEqual(requests, [[0, 500], [5, 0], [7, 1], [7, 2]]);
});

test('an over-limit name stays pending without blocking valid edits or losing UTF-8 text', async () => {
    const names = [];
    useProvider(async (_url, init) => {
        const {changes} = JSON.parse(init.body);
        names.push(...changes.collections.map(c => c.name));
        return Response.json(delta());
    });
    const full = '读'.repeat(40);
    await putCollection(collection(10, full + '书'));
    await putCollection({ ...collection(20, full), id: 'b' });
    await assert.rejects(syncNow(), /1/);
    assert.equal(syncStore.getState().pendingCount, 1);
    await putCollection({ ...collection(30, 'next'), id: 'c' });
    await assert.rejects(syncNow(), /1/);
    assert.deepEqual(names, [full, 'next']);
    assert.deepEqual((await collectDirtySyncBatch()).payload.collections.map(c => c.name), [full + '书']);
    await putCollection(collection(40, 'fixed'));
    await syncNow();
    assert.equal(await countPendingSyncItems(), 0);
});

test('large histories split below the JSON body limit, including escaped characters', async () => {
    const { splitSyncChanges } = await import('../src/utils/syncBatches.ts');
    const row = {
        book_key: 'b', kind: 'highlight', quote: '文'.repeat(1300), note: '"'.repeat(9900),
        color: null, created_at: 1, updated_at: 2, deleted_at: null,
        locator: { chapterIndex: 0, blockIndex: 0, percentage: 0, blockProgress: 0, charOffset: 0 },
    };
    const annotations = Array.from({ length: 190 }, (_, i) => ({ ...row, id: String(i) }));
    const { batches, skipped } = splitSyncChanges({
        annotations: [...annotations, { ...row, id: 'bad', note: '书'.repeat(3334) }],
        preferences: { updated_at: 1, preferences: { customCss: '文'.repeat(22000) } },
    });
    assert.equal(skipped, 2);
    assert.ok(batches.length > 1);
    for (const changes of batches) {
        const body = { device_name: '\0'.repeat(128), device_id: '\0'.repeat(128), since_seq: 8, limit: 200, changes };
        assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 4 * 1024 * 1024);
    }
    assert.deepEqual(batches.flatMap(b => b.annotations.map(a => a.id)), annotations.map(a => a.id));
});

test('partial preferences retain other local fields and an empty patch cannot acknowledge edits', async () => {
    await savePreferences(mergeReaderPreferences({
        updatedAt: 100, theme: 'dark', readerTheme: 'oled', locale: 'en', customCss: 'p{color:red}',
    }), true);
    useProvider(async () => Response.json(delta({ preferences: { updated_at: 120, preferences: {} } })));
    await assert.rejects(syncNow(), /preferences/);
    assert.equal(await countPendingSyncItems(), 1);
    assert.equal(await getSyncCursor(source.id), 0);
    await applySyncDelta(source.id, 'd', null, delta({ preferences: { updated_at: 150, preferences: { fontSize: 27 } } }));
    const local = await getPreferences();
    assert.equal(local.fontSize, 27);
    assert.equal(local.theme, 'dark');
    assert.equal(local.readerTheme, 'oled');
    assert.equal(local.locale, 'en');
    assert.equal(local.customCss, 'p{color:red}');
});

test('deletions of over-limit items propagate and their echoes preserve local undo content', async () => {
    const { putAnnotation, softDeleteAnnotation, restoreDeletedAnnotation, softDeleteCollection } =
        await import('../src/storage/repositories.ts');
    const sent = [];
    useProvider(async (_url, init) => {
        const { changes } = JSON.parse(init.body);
        sent.push(changes);
        return Response.json({ ...delta(changes), head_seq: sent.length });
    });
    const locator = { chapterIndex: 0, blockIndex: 2, percentage: 0.3, blockProgress: 0.3, charOffset: 0 };
    const initial = {
        id: 'long', bookId: 'book', kind: 'highlight', quote: 'original', note: '', locator, color: 'amber',
        deletedAt: null, createdAt: 1, updatedAt: 2, dirty: true,
    };
    await putCollection(collection(10));
    await putAnnotation(initial);
    await syncNow();
    const long = {
        ...initial, note: '文'.repeat(3400), quote: '字'.repeat(1600),
        locator: { ...locator, snippet: '句'.repeat(3100) }, updatedAt: 20,
    };
    const name = '甲'.repeat(41);
    await putCollection({ ...collection(20, name), description: '乙'.repeat(400) });
    await putAnnotation(long);
    await assert.rejects(syncNow(), /2/);
    await softDeleteCollection('a');
    const deleted = await softDeleteAnnotation('long');
    await syncNow();
    assert.equal(await countPendingSyncItems(), 0);
    const batch = sent.at(-1);
    assert.equal(batch.collections[0].id, 'a');
    assert.ok(batch.collections[0].deleted_at);
    assert.ok(Buffer.byteLength(batch.collections[0].name) <= 120);
    assert.equal(batch.collections[0].description, '');
    assert.equal(batch.annotations[0].id, 'long');
    assert.equal(batch.annotations[0].deleted_at, deleted.deletedAt);
    assert.equal(batch.annotations[0].note, '');
    assert.equal(batch.annotations[0].quote, '');
    assert.ok(Buffer.byteLength(JSON.stringify(batch.annotations[0].locator)) <= 8192);
    assert.equal((await listCollections(true))[0].name, name);
    const restored = await restoreDeletedAnnotation(deleted);
    assert.equal(restored.note, long.note);
    assert.equal(restored.quote, long.quote);
    assert.deepEqual(restored.locator, long.locator);
    assert.equal(await countPendingSyncItems(), 1);
});
