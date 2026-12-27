import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { cloudHttpRequest } from '../src/providers/cloud/nativeHttp.ts';
import {
    resolveLocalCoverUrl, evictLocalCoverUrlByKey, invalidateLocalCoverUrlCache, localCoverUrlCache,
} from '../src/components/ui/coverUrlCache.ts';
import { OblpV1Provider } from '../src/providers/oblp/oblpProvider.ts';

test('native HTTP decodes ArrayBuffer, sliced views and postMessage byte arrays', async t => {
    const previous = globalThis.window;
    t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
    const body = new TextEncoder().encode('中文正文');
    const headers = new TextEncoder().encode(JSON.stringify({status: 207, headers: {etag: 'test'}}));
    const frame = new Uint8Array([0, 0, 0, headers.length, ...headers, ...body]);
    const request = () => cloudHttpRequest({url:'https://example.invalid', method:'GET'});
    let payload;
    globalThis.window = { __TAURI_INTERNALS__: { invoke: async () => payload } };
    for (payload of [frame.buffer, new Uint8Array([1, ...frame]).subarray(1), [...frame]]) {
        const response = await request();
        assert.equal(response.status, 207);
        assert.equal(response.headers.etag, 'test');
        assert.equal(response.text(), '中文正文');
        assert.deepEqual(response.bytes, body);
    }
    for (payload of [[0, 0], [0, 0, 0, 80]]) await assert.rejects(request(), /frame/);
});

test('cover invalidation supersedes both pending and already resolved Blob URLs', async () => {
    const key = 'blob:b:1:0';
    const first = await resolveLocalCoverUrl(key, 'b', new Blob(['a']));
    evictLocalCoverUrlByKey(key);
    const second = await resolveLocalCoverUrl(key, 'b', new Blob(['b']));
    assert.notEqual(first, second);
    assert.equal(await (await fetch(second)).text(), 'b');
    evictLocalCoverUrlByKey(key);
    const obsolete = resolveLocalCoverUrl(key, 'b', new Blob(['c']));
    invalidateLocalCoverUrlCache('b');
    const current = resolveLocalCoverUrl(key, 'b', new Blob(['d']));
    assert.equal(await obsolete, null);
    assert.equal(await current, localCoverUrlCache.get(key));
    assert.equal(await (await fetch(await current)).text(), 'd');
    invalidateLocalCoverUrlCache();
});

test('a late remote cover cannot revoke the newer one', async () => {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const image = text => new Response(text, { headers: { 'Content-Type': 'image/png' } });
    let calls = 0;
    const provider = new OblpV1Provider({id:'s', authType:'none', enabled:true}, null, {
        fetchImpl: async () => {
            if (++calls > 1) return image('new');
            started.resolve();
            return pending.promise;
        },
    });
    const old = provider.loadCoverObjectUrl('b', 1);
    await started.promise;
    const current = await provider.loadCoverObjectUrl('b', 2);
    pending.resolve(image('old'));
    assert.equal(await old, null);
    assert.equal(await (await fetch(current)).text(), 'new');
    provider.dispose();
});
