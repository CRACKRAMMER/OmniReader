import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

import { scopeReaderCss } from '../src/utils/readerCss.ts';
import { extractMarkdownTocFromBlocks, parseMarkdownBlocks } from '../src/utils/markdownBlocks.ts';
import {
    applySyncDelta,
    getPreferences,
    savePreferences,
    getReadingProgress,
    getSyncedBookStates,
} from '../src/storage/repositories.ts';
import { importLocalBackupSnapshot } from '../src/services/localBackup.ts';
import {
    deleteSourceCredential,
    loadAllSourceCredentials,
    saveSourceCredential,
} from '../src/providers/auth/credentialStore.ts';
import { OblpV1Provider } from '../src/providers/oblp/oblpProvider.ts';
import { mergeReaderPreferences } from '../src/storage/repositories.ts';

test('scopeReaderCss blocks CSS backslash escapes in custom properties and url()', () => {
    const evilCustomProp = `p { --x: u\\72 l("https://evil.example/leak"); background-image: var(--x); color: red; }`;
    const scoped = scopeReaderCss(evilCustomProp);
    assert.ok(!scoped.includes('evil.example'), `escaped url leaked in: ${scoped}`);
    assert.ok(!scoped.includes('--x:'), `unsafe custom prop definition was not stripped: ${scoped}`);
    assert.ok(scoped.includes('color'), `safe declaration should survive: ${scoped}`);

    const evilDirect = `p { background-image: u\\72 l("https://evil.example/direct"); font-size: 16px; }`;
    const scopedDirect = scopeReaderCss(evilDirect);
    assert.ok(!scopedDirect.includes('evil.example'), `direct escaped url leaked: ${scopedDirect}`);
    assert.ok(scopedDirect.includes('font-size'));

    const evilImageSet = `p { --img: image-se\\74 ("https://evil.example/a.png" 1x); }`;
    const scopedSet = scopeReaderCss(evilImageSet);
    assert.ok(!scopedSet.includes('evil.example'));
});

test('markdownBlocks extracts Setext and inline HTML headings in DOM order', () => {
    const md = [
        'Setext Main Title',
        '=================',
        '',
        'Intro paragraph.',
        '',
        'Setext Sub',
        '----------',
        '',
        '<h3>Inline HTML Heading</h3>',
        '',
        '# ATX Heading After',
        '',
        '```md',
        'Ignored Title',
        '=============',
        '# Ignored ATX',
        '```',
    ].join('\n');

    const { blocks } = parseMarkdownBlocks(md);
    const toc = extractMarkdownTocFromBlocks(md);
    assert.equal(toc.length, 4);
    assert.deepEqual(
        toc.map(t => ({ id: t.id, level: t.level, title: t.title })),
        [
            { id: 'md-toc-0', level: 0, title: 'Setext Main Title' },
            { id: 'md-toc-1', level: 1, title: 'Setext Sub' },
            { id: 'md-toc-2', level: 2, title: 'Inline HTML Heading' },
            { id: 'md-toc-3', level: 0, title: 'ATX Heading After' },
        ],
    );
    assert.ok(blocks.length >= 5);
});

test('two-device round-trip sync preserves local custom wallpaper even when remote coerced enabled:false', async () => {
    const wallpaper = `data:image/png;base64,${'A'.repeat(6000)}`;
    const t1 = Date.now() + 10_000;
    await savePreferences(
        mergeReaderPreferences({
            fontSize: 18,
            backgroundImage: { enabled: true, dataUrl: wallpaper, blurPx: 8, opacity: 0.4 },
            updatedAt: t1,
        }),
        false,
    );

    // Simulate Device B receiving stripped wallpaper, coercing enabled:false, editing fontSize, and syncing back
    const t2 = t1 + 5_000;
    await applySyncDelta('src_wallpaper_test', 'dev-a', null, {
        head_seq: 2,
        has_more: false,
        server_time: t2,
        deltas: {
            preferences: {
                updated_at: t2,
                preferences: {
                    fontSize: 22,
                    backgroundImage: { enabled: false, dataUrl: '', blurPx: 8, opacity: 0.4 },
                },
            },
        },
    });

    const after = await getPreferences();
    assert.equal(after.fontSize, 22);
    assert.equal(after.backgroundImage.enabled, true);
    assert.equal(after.backgroundImage.dataUrl, wallpaper);
});

test('importLocalBackupSnapshot sanitizes malformed locators and blocks __proto__ keys', async () => {
    const ts = Date.now() + 50_000;
    await importLocalBackupSnapshot({
        schema_version: 1,
        book_states: [
            { book_key: '__proto__', reading_status: 'finished', collection_ids: [], updated_at: ts },
            { book_key: 'constructor', reading_status: 'finished', collection_ids: [], updated_at: ts },
            { book_key: 'bk_safe_1', reading_status: 'reading', collection_ids: ['c1'], updated_at: ts },
        ],
        reading_progress: [
            {
                bookId: 'bk_safe_1',
                locator: {
                    chapterIndex: Number.NaN,
                    blockIndex: -5,
                    charOffset: 'bad',
                    percentage: 99,
                },
                updatedAt: ts,
            },
        ],
    });

    const synced = await getSyncedBookStates();
    assert.equal(Object.hasOwn(synced, '__proto__'), false);
    assert.equal(Object.hasOwn(synced, 'constructor'), false);
    assert.equal(synced.bk_safe_1?.reading_status, 'reading');

    const prog = await getReadingProgress('bk_safe_1');
    assert.ok(prog);
    assert.equal(prog.locator.chapterIndex, 0);
    assert.equal(prog.locator.blockIndex, 0);
    assert.equal(prog.locator.charOffset, 0);
    assert.equal(prog.locator.percentage, 1);
});

test('concurrent saveSourceCredential calls do not clobber each other in IDB', async () => {
    await Promise.all([
        saveSourceCredential({
            source_id: 'src_atomic_1',
            base_url: 'https://a.example',
            auth_type: 'bearer_token',
            access_token: 'tok-a',
            updated_at: 1,
        }),
        saveSourceCredential({
            source_id: 'src_atomic_2',
            base_url: 'https://b.example',
            auth_type: 'bearer_token',
            access_token: 'tok-b',
            updated_at: 2,
        }),
    ]);

    const { credentials } = await loadAllSourceCredentials();
    assert.equal(credentials.get('src_atomic_1')?.access_token, 'tok-a');
    assert.equal(credentials.get('src_atomic_2')?.access_token, 'tok-b');
    await Promise.all([
        deleteSourceCredential('src_atomic_1'),
        deleteSourceCredential('src_atomic_2'),
    ]);
});

test('disposed OblpV1Provider ignores in-flight OAuth refresh completion', async () => {
    let resolveTokenFetch;
    const tokenFetched = new Promise(resolve => {
        resolveTokenFetch = resolve;
    });
    let credUpdatedCalls = 0;
    let unauthorizedCalls = 0;

    const provider = new OblpV1Provider(
        {
            id: 'src_disposed',
            name: 'Disposed Test',
            kind: 'oblp-v1',
            baseUrl: 'https://lib.example.test',
            apiBaseUrl: 'https://lib.example.test/protocol/v1',
            authType: 'oauth2_pkce',
            oauthConfig: {
                authorizeUrl: 'https://auth.example.test/authorize',
                tokenUrl: 'https://auth.example.test/token',
                clientId: 'cli',
                scopes: ['books:read'],
            },
            capabilities: ['catalog.read'],
            grantedCapabilities: ['catalog.read'],
            permissions: [],
            persistWebSession: true,
            enabled: true,
        },
        {
            source_id: 'src_disposed',
            base_url: 'https://lib.example.test',
            auth_type: 'oauth2_pkce',
            access_token: 'old-access',
            refresh_token: 'old-refresh',
            expires_at: Date.now() - 10_000,
            updated_at: 1,
        },
        {
            fetchImpl: async url => {
                if (String(url).includes('/token')) {
                    await tokenFetched;
                    return new Response(
                        JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }),
                        { status: 200, headers: { 'Content-Type': 'application/json' } },
                    );
                }
                return new Response('Unauthorized', { status: 401 });
            },
            callbacks: {
                onCredentialUpdated: async () => {
                    credUpdatedCalls++;
                },
                onUnauthorized: () => {
                    unauthorizedCalls++;
                },
            },
        },
    );

    const reqPromise = provider.getAuthMe().catch(() => {});
    // Dispose provider while refresh is still in-flight
    provider.dispose();
    resolveTokenFetch();
    await reqPromise;

    assert.equal(credUpdatedCalls, 0);
    assert.equal(unauthorizedCalls, 0);
});

test('Markdown front matter keeps v2.1 block numbers without polluting search or the table of contents', () => {
    const markdown = '---\ntitle: Intro\n---\n\n# Start\n\nalpha\n\nbravo\n\ncarol\n\n# End';
    const {blocks} = parseMarkdownBlocks(markdown);
    assert.equal(blocks[3].text, 'alpha');
    assert.ok(!blocks.some(block => block.text.includes('Intro')));
    assert.deepEqual(extractMarkdownTocFromBlocks(markdown).map(item => item.title), ['Start', 'End']);
});
