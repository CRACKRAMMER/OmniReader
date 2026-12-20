import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { buildOAuthAuthorizeUrl, generatePkcePair } from '../src/providers/auth/pkce.ts';
import { discoverOblpServer } from '../src/providers/oblp/discovery.ts';
import { OblpV1Provider } from '../src/providers/oblp/oblpProvider.ts';
import { providerRegistry } from '../src/providers/registry.ts';
import { ProtocolApiError } from '../src/providers/types.ts';
import { resetDbHandleForTests } from '../src/storage/db.ts';
import { getSyncCursor, listCollections } from '../src/storage/repositories.ts';
import { syncNow, syncStore } from '../src/stores/syncStore.ts';

async function clearDb() {
    await resetDbHandleForTests();
    await new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase('omnireader_v2');
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () => resolve();
    });
}

test('discoverOblpServer probes subpath first then falls back to root origin', async () => {
    const probed = [];
    const doc = {
        protocol: 'omnireader-library',
        protocol_version: 1,
        server: {
            name: 'Subpath Vault',
            software: 'omnivault',
            version: '2.0.0',
            admin_console_url: 'https://admin.example.com/vault/',
        },
        api_base: '/protocol/v1',
        limits: { max_upload_bytes: 104857600, supported_formats: ['txt', 'md', 'epub', 'pdf'] },
        capabilities: ['catalog.read', 'sync.state'],
        auth: [{ type: 'pairing_token', label: 'Pair', pair_url: '/protocol/v1/auth/sessions' }],
    };

    const fallbackFetch = async url => {
        probed.push(String(url));
        if (String(url) === 'https://books.example.com/sub/.well-known/omnireader') {
            return new Response('Not Found', { status: 404 });
        }
        return new Response(JSON.stringify(doc), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    };

    const res = await discoverOblpServer('https://books.example.com/sub/', fallbackFetch);
    assert.deepEqual(probed, [
        'https://books.example.com/sub/.well-known/omnireader',
        'https://books.example.com/.well-known/omnireader',
    ]);
    assert.equal(res.baseUrl, 'https://books.example.com');
    assert.equal(res.apiBaseUrl, 'https://books.example.com/protocol/v1');
    assert.equal(res.adminConsoleUrl, 'https://admin.example.com/vault/');

    // Direct subpath hit resolves relative api_base under subpath
    const subpathDoc = { ...doc, api_base: './protocol/v1', server: { ...doc.server, admin_console_url: './admin/' } };
    const subpathHit = await discoverOblpServer('https://books.example.com/lib', async () => {
        return new Response(JSON.stringify(subpathDoc), { status: 200 });
    });
    assert.equal(subpathHit.apiBaseUrl, 'https://books.example.com/lib/protocol/v1');
    assert.equal(subpathHit.adminConsoleUrl, 'https://books.example.com/lib/admin/');
});

test('PKCE S256 challenge matches RFC 7636 SHA-256 base64url digest and builds signup authorize URL', async () => {
    const pair = await generatePkcePair();
    assert.equal(pair.codeChallengeMethod, 'S256');
    const expected = crypto
        .createHash('sha256')
        .update(pair.codeVerifier)
        .digest('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    assert.equal(pair.codeChallenge, expected);

    const url = new URL(
        buildOAuthAuthorizeUrl({
            authorizeUrl: 'https://auth.example.com/oauth/authorize',
            clientId: 'omnivault',
            redirectUri: 'https://read.example.com/auth/callback',
            scopes: ['books:read', 'sync:rw'],
            state: pair.state,
            codeChallenge: pair.codeChallenge,
            signup: true,
            signupHintParam: 'screen_hint=signup',
        }),
    );
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('scope'), 'books:read sync:rw');
    assert.equal(url.searchParams.get('screen_hint'), 'signup');
});

test('OblpV1Provider performs single-flight OAuth refresh_token retry on 401 and parses OBLP v1 error envelope', async () => {
    let refreshCalls = 0;
    let updatedToken = '';
    const seenAuthHeaders = [];

    const mockFetch = async (url, init) => {
        const u = String(url);
        if (u === 'https://auth.example.com/oauth/token') {
            refreshCalls++;
            await new Promise(r => setTimeout(r, 15));
            return new Response(
                JSON.stringify({
                    access_token: 'fresh_at_2',
                    refresh_token: 'fresh_rt_2',
                    expires_in: 3600,
                    token_type: 'Bearer',
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        }

        const auth = new Headers(init?.headers).get('Authorization');
        seenAuthHeaders.push(auth);
        if (auth === 'Bearer expired_at_1') {
            return new Response(
                JSON.stringify({
                    error: { code: 'unauthorized', message: 'Access token expired' },
                }),
                { status: 401, headers: { 'Content-Type': 'application/json' } },
            );
        }
        if (u.endsWith('/books/429')) {
            return new Response(
                JSON.stringify({
                    error: { code: 'rate_limited', message: 'Slow down', retry_after_sec: 12 },
                }),
                { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '12' } },
            );
        }
        return new Response(
            JSON.stringify({
                user: { id: 'u1', email: 'u1@example.com', name: 'User 1' },
                role: 'member',
                permissions: ['books:read', 'sync:rw'],
                granted_capabilities: ['catalog.read', 'sync.state'],
                auth_mode: 'oauth2_pkce',
                session_id: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
    };

    const provider = new OblpV1Provider(
        {
            id: 'src_oauth',
            name: 'Citadel Vault',
            kind: 'oblp-v1',
            baseUrl: 'https://vault.example.com',
            apiBaseUrl: 'https://vault.example.com/protocol/v1',
            authType: 'oauth2_pkce',
            oauthConfig: {
                authorizeUrl: 'https://auth.example.com/oauth/authorize',
                tokenUrl: 'https://auth.example.com/oauth/token',
                clientId: 'omnivault',
                scopes: ['books:read', 'sync:rw'],
            },
            capabilities: ['catalog.read', 'sync.state'],
            grantedCapabilities: ['catalog.read', 'sync.state'],
            permissions: ['books:read', 'sync:rw'],
            persistWebSession: true,
            enabled: true,
        },
        {
            source_id: 'src_oauth',
            base_url: 'https://vault.example.com',
            auth_type: 'oauth2_pkce',
            access_token: 'expired_at_1',
            refresh_token: 'rt_1',
            expires_at: Date.now() + 300_000,
            updated_at: 1000,
        },
        {
            fetchImpl: mockFetch,
            callbacks: {
                onCredentialUpdated: cred => {
                    updatedToken = cred.access_token;
                },
            },
        },
    );

    // Trigger two concurrent requests while access token is stale on server
    const [me1, me2] = await Promise.all([provider.getAuthMe(), provider.getAuthMe()]);
    assert.equal(me1.user.id, 'u1');
    assert.equal(me2.user.id, 'u1');
    assert.equal(refreshCalls, 1, 'concurrent 401s must share a single-flight refresh');
    assert.equal(updatedToken, 'fresh_at_2');
    assert.ok(seenAuthHeaders.includes('Bearer fresh_at_2'));

    await assert.rejects(
        () => provider.getBook('429'),
        err =>
            err instanceof ProtocolApiError &&
            err.status === 429 &&
            err.code === 'rate_limited' &&
            err.retryAfterSec === 12,
    );
});

test('syncNow paginates through has_more=true until drained and persists final cursor', async () => {
    await clearDb();
    providerRegistry.clearAll();

    const seenSinceSeq = [];
    const mockFetch = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/sync')) {
            const reqBody = JSON.parse(String(init?.body ?? '{}'));
            seenSinceSeq.push(reqBody.since_seq);
            if (reqBody.since_seq === 0) {
                return new Response(
                    JSON.stringify({
                        head_seq: 10,
                        has_more: true,
                        catalog_version: '1:1',
                        public_catalog_seq: 1,
                        user_catalog_seq: 1,
                        server_time: 10000,
                        deltas: {
                            collections: [
                                {
                                    id: 'col_page1',
                                    name: 'Page 1 Collection',
                                    description: '',
                                    sort_order: 0,
                                    updated_at: 1000,
                                    deleted_at: null,
                                },
                            ],
                            book_states: [],
                            reading_progress: [],
                            annotations: [],
                            reading_sessions: [],
                            preferences: null,
                        },
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            }
            return new Response(
                JSON.stringify({
                    head_seq: 20,
                    has_more: false,
                    catalog_version: '1:1',
                    public_catalog_seq: 1,
                    user_catalog_seq: 1,
                    server_time: 11000,
                    deltas: {
                        collections: [
                            {
                                id: 'col_page2',
                                name: 'Page 2 Collection',
                                description: '',
                                sort_order: 1,
                                updated_at: 2000,
                                deleted_at: null,
                            },
                        ],
                        book_states: [],
                        reading_progress: [],
                        annotations: [],
                        reading_sessions: [],
                        preferences: null,
                    },
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        }
        // Catalog refresh call after sync
        return new Response(
            JSON.stringify({
                items: [],
                total: 0,
                page: 1,
                page_size: 200,
                catalog_version: '1:1',
                public_catalog_seq: 1,
                user_catalog_seq: 1,
                tags: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
    };

    const sourceCfg = {
        id: 'src_paginated',
        name: 'Paginated Vault',
        kind: 'oblp-v1',
        baseUrl: 'http://127.0.0.1:9999',
        apiBaseUrl: 'http://127.0.0.1:9999/protocol/v1',
        authType: 'bearer_token',
        capabilities: ['catalog.read', 'sync.state'],
        grantedCapabilities: ['catalog.read', 'sync.state'],
        permissions: ['books:read', 'sync:rw'],
        persistWebSession: true,
        enabled: true,
    };

    const provider = new OblpV1Provider(
        sourceCfg,
        {
            source_id: 'src_paginated',
            base_url: 'http://127.0.0.1:9999',
            auth_type: 'bearer_token',
            access_token: 'tok_page',
            updated_at: 1000,
        },
        { fetchImpl: mockFetch },
    );

    providerRegistry.register(provider);
    providerRegistry.setActiveSyncSourceId('src_paginated');
    syncStore.setState({
        sources: [sourceCfg],
        activeSyncSourceId: 'src_paginated',
        deviceId: 'dev_test',
        deviceName: 'Test Runner',
    });

    await syncNow();

    assert.deepEqual(seenSinceSeq, [0, 10]);
    assert.equal(await getSyncCursor('src_paginated'), 20);
    assert.equal(syncStore.getState().lastSeq, 20);

    const cols = await listCollections();
    assert.equal(cols.length, 2);
    assert.ok(cols.some(c => c.id === 'col_page1'));
    assert.ok(cols.some(c => c.id === 'col_page2'));
    providerRegistry.clearAll();
});

test('unfinished sync keeps the last good cursor and resumes without claiming success', async t => {
    await clearDb();
    const id = 'partial';
    providerRegistry.clearAll();
    t.after(() => providerRegistry.clearAll());
    let stalled = false;
    let done = false;
    let calls = 0;
    providerRegistry.register({
        sourceId: id,
        isAuthenticated: () => true,
        dispose() {},
        hasCapability: cap => cap === 'sync.state',
        async sync({ since_seq, changes }) {
            calls++;
            if (calls > 1 && calls <= 100) assert.deepEqual(changes, {});
            return {
                head_seq: since_seq + (stalled ? 0 : 1),
                has_more: !done,
                server_time: 300,
                deltas: { collections: [], reading_progress: [], annotations: [], book_states: [], reading_sessions: [] },
            };
        },
    });
    providerRegistry.setActiveSyncSourceId(id);
    syncStore.setState({ activeSyncSourceId: id, deviceId: 'test', lastSyncAt: 100 });
    await assert.rejects(syncNow(), /Sync incomplete|同步未完成/);
    assert.equal(calls, 100);
    assert.equal(await getSyncCursor(id), 100);
    assert.equal(syncStore.getState().lastSeq, 100);
    assert.equal(syncStore.getState().lastSyncAt, 100);
    stalled = true;
    await assert.rejects(syncNow(), /Sync incomplete|同步未完成/);
    assert.equal(calls, 101);
    assert.equal(await getSyncCursor(id), 100);
    assert.equal(syncStore.getState().lastSyncAt, 100);
    assert.ok(syncStore.getState().lastError);
    stalled = false;
    done = true;
    await syncNow();
    assert.equal(await getSyncCursor(id), 101);
    assert.equal(syncStore.getState().lastSyncAt, 300);
    assert.equal(syncStore.getState().lastError, null);
});
