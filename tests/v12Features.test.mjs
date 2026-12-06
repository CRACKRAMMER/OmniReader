import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
    computeContrastRatio,
    DEFAULT_READER_TOOLBAR_CONFIG,
    hexToRgb,
    hsvToRgb,
    MANDATORY_TOOLBAR_ACTION,
    normalizeToolbarConfig,
    READER_THEME_PRESETS,
    reorderToolbarItem,
    resolveReaderPalette,
    rgbToHex,
    rgbToHsv,
    setToolbarActionPlacement,
} from '../src/utils/readerThemes.ts';
import {
    DEFAULT_READER_PREFERENCES,
    mergeReaderPreferences,
} from '../src/storage/repositories.ts';
import {
    applyEdgeRubberBand,
    normalizeTapZoneRatios,
    resolveFlickSwipe,
    resolveTapAction,
} from '../src/utils/readerGestures.ts';
import { buildTxtStructure, isDuplicateChapterHeading } from '../src/services/textReader.ts';
import { extractTtsSegments } from '../src/services/ttsService.ts';
import {
    computeCatalogBooks,
    computeShelfBooks,
    getWritableLibrariesForSource,
    isLibraryQuotaFull,
    isMultiLibrarySource,
    isSourceClientWritable,
} from '../src/stores/libraryStore.ts';
import {
    findExistingSourceByBaseUrl,
    resolveEffectiveAuthScope,
} from '../src/stores/syncStore.ts';
import {
    isSafeRemoteBookName,
    parseWebDavPropfindXml,
    sanitizeCloudBookFilename,
    sanitizeSnapshotForCloud,
    syncWithWebDav,
} from '../src/providers/cloud/webdavSync.ts';
import { OblpV1Provider } from '../src/providers/oblp/oblpProvider.ts';
import {
    setNativeReaderActive,
    setNativeScreenBrightness,
    setNativeSuppressSelectionMenu,
    setNativeSystemStatusBarVisible,
    setNativeVolumeKeyPaging,
} from '../src/services/deviceStatus.ts';
import { resolveBlockSelection } from '../src/utils/domHighlights.ts';
import { formatLibraryQuotaParts, getShelfGridClass } from '../src/utils/format.ts';

test('v1.2 reader themes, custom hex overrides, and toolbar customization helpers', () => {
    assert.equal(Object.keys(READER_THEME_PRESETS).length, 6);

    const sage = resolveReaderPalette({ theme: 'light', readerTheme: 'sage', customBgColor: '', customTextColor: '' });
    assert.equal(sage.workspaceTheme, 'light');

    const oled = resolveReaderPalette({ theme: 'dark', readerTheme: 'oled', customBgColor: '', customTextColor: '' });
    assert.equal(oled.workspaceTheme, 'dark');
    assert.equal(oled.bg, '#000000');

    const custom = resolveReaderPalette({
        theme: 'light',
        readerTheme: 'paper',
        customBgColor: '#101418',
        customTextColor: '#e5ecf2',
    });
    assert.equal(custom.bg, '#101418');
    assert.equal(custom.text, '#e5ecf2');

    // Invalid hex falls back safely to preset color
    const invalidCustom = resolveReaderPalette({
        theme: 'sepia',
        readerTheme: 'sepia',
        customBgColor: 'javascript:alert(1)',
        customTextColor: 'not-a-color',
    });
    assert.equal(invalidCustom.bg, READER_THEME_PRESETS.sepia.bg);
    assert.equal(invalidCustom.text, READER_THEME_PRESETS.sepia.text);

    // Toolbar customization
    const base = normalizeToolbarConfig(undefined);
    assert.deepEqual(base.top, DEFAULT_READER_TOOLBAR_CONFIG.top);
    assert.deepEqual(base.bottom, DEFAULT_READER_TOOLBAR_CONFIG.bottom);

    const moved = reorderToolbarItem(base, 'bottom', 'tts', -1);
    assert.equal(moved.bottom.indexOf('tts'), base.bottom.indexOf('tts') - 1);

    const hidden = setToolbarActionPlacement(base, 'shortcuts', 'hidden');
    assert.ok(!hidden.top.includes('shortcuts') && !hidden.bottom.includes('shortcuts'));
    const movedToBottom = setToolbarActionPlacement(hidden, 'shortcuts', 'bottom');
    assert.ok(movedToBottom.bottom.includes('shortcuts'));

    const swapped = setToolbarActionPlacement(base, 'tts', 'top');
    assert.ok(swapped.top.includes('tts'));
    assert.ok(!swapped.bottom.includes('tts'));

    // mergeReaderPreferences preserves nested v1.2 fields & maps legacy theme
    const merged = mergeReaderPreferences({
        theme: 'dark',
        marginHorizontal: 36,
        backgroundImage: { dataUrl: 'data:image/jpeg;base64,abc', blurPx: 8, opacity: 0.4 },
    });
    assert.equal(merged.readerTheme, 'forest');
    assert.equal(merged.marginLeft, 36);
    assert.equal(merged.marginRight, 36);
    assert.equal(merged.backgroundImage.blurPx, 8);
    assert.equal(merged.infiniteScroll, true);
    assert.equal(merged.volumeKeyPaging, true);
});

test('Shelf vs Library separation keeps untouched remote books in Library until added', () => {
    const remotePublic = {
        id: 'rem_1',
        book_key: 'book:txt:aaa',
        content_hash: 'aaa',
        format: 'txt',
        filename: 'remote-a.txt',
        title: 'Remote Unadded Book',
        author: 'Author A',
        description: '',
        page_count: null,
        size: 1024,
        has_cover: false,
        cover_mime: '',
        tags: [],
        visibility: 'public',
        owner_id: 'system_public',
        can_edit: false,
        can_delete: false,
        uploaded_at: 1000,
        updated_at: 1000,
    };

    const remoteShelved = {
        ...remotePublic,
        id: 'rem_2',
        book_key: 'book:txt:bbb',
        content_hash: 'bbb',
        filename: 'remote-b.txt',
        title: 'Remote Added To Shelf',
    };

    const state = {
        localMetas: [
            {
                id: 'book:md:local1',
                contentHash: 'local1',
                filename: 'local.md',
                title: 'Pure Local Book',
                author: '',
                description: '',
                format: 'md',
                size: 512,
                hasLocalPayload: true,
                onShelf: true,
                readingStatus: 'unread',
                collectionIds: [],
                tags: [],
                addedAt: 2000,
                lastOpenedAt: 0,
                updatedAt: 2000,
                stateDirty: false,
            },
            {
                id: 'book:txt:bbb',
                contentHash: 'bbb',
                filename: 'remote-b.txt',
                title: 'Remote Added To Shelf',
                author: 'Author A',
                description: '',
                format: 'txt',
                size: 1024,
                hasLocalPayload: false,
                onShelf: true,
                readingStatus: 'unread',
                collectionIds: [],
                tags: [],
                addedAt: 2100,
                lastOpenedAt: 0,
                updatedAt: 2100,
                stateDirty: false,
            },
        ],
        remoteCatalogs: {
            src_1: {
                sourceId: 'src_1',
                sourceName: 'Vault One',
                books: [remotePublic, remoteShelved],
                tags: [],
                catalogVersion: '2:0',
            },
        },
        syncedBookStates: {},
        progressMap: {},
    };

    const shelf = computeShelfBooks(state);
    const catalog = computeCatalogBooks(state, 'all');

    assert.equal(catalog.length, 2);
    assert.deepEqual(
        shelf.map(b => b.id).sort(),
        ['book:md:local1', 'book:txt:bbb'],
    );
    assert.equal(catalog.find(b => b.id === 'book:txt:aaa')?.onShelf, false);
    assert.equal(catalog.find(b => b.id === 'book:txt:bbb')?.onShelf, true);
});

test('WebDAV PROPFIND XML parser and sync roundtrip merge remote state and strip large wallpapers', async () => {
    const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
    <D:multistatus xmlns:D="DAV:">
      <D:response>
        <D:href>/OmniReader/</D:href>
        <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
      </D:response>
      <D:response>
        <D:href>/OmniReader/sync-state-v1.json</D:href>
        <D:propstat><D:prop><D:getcontentlength>4321</D:getcontentlength></D:prop></D:propstat>
      </D:response>
    </D:multistatus>`;

    const parsed = parseWebDavPropfindXml(sampleXml);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].isCollection, true);
    assert.equal(parsed[1].name, 'sync-state-v1.json');
    assert.equal(parsed[1].contentLength, 4321);

    // Mock WebDAV HTTP server in memory
    const storage = new Map();
    storage.set(
        'https://dav.example.com/OmniReader/sync-state-v1.json',
        JSON.stringify({
            schema_version: 1,
            app: 'OmniReader',
            exported_at: 1000,
            preferences: mergeReaderPreferences({ readerTheme: 'sage' }),
            collections: [],
            book_states: [],
            reading_progress: [],
            annotations: [],
            reading_sessions: [],
        }),
    );

    const mockFetch = async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        assert.ok(init?.headers?.Authorization?.startsWith('Basic '));
        if (method === 'MKCOL') {
            return new Response(null, { status: 201 });
        }
        if (method === 'GET') {
            const val = storage.get(url);
            if (!val) return new Response('Not Found', { status: 404 });
            return new Response(val, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'PUT') {
            const text =
                init?.body instanceof ArrayBuffer
                    ? new TextDecoder().decode(new Uint8Array(init.body))
                    : String(init?.body ?? '');
            storage.set(url, text);
            return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 405 });
    };

    let importedRemote = null;
    const hugeWallpaper = 'data:image/jpeg;base64,' + 'A'.repeat(6000);
    const localSnap = sanitizeSnapshotForCloud({
        schema_version: 1,
        app: 'OmniReader',
        exported_at: 2000,
        preferences: mergeReaderPreferences({
            backgroundImage: { dataUrl: hugeWallpaper, blurPx: 4, opacity: 0.3 },
        }),
        collections: [],
        book_states: [],
        reading_progress: [],
        annotations: [],
        reading_sessions: [],
    });
    assert.equal(localSnap.preferences.backgroundImage.dataUrl, '');

    const res = await syncWithWebDav({
        config: {
            url: 'https://dav.example.com/OmniReader',
            username: 'alice',
            syncBookFiles: false,
        },
        password: 'app-password',
        fetchImpl: mockFetch,
        stateHooks: {
            importSnapshot: async raw => {
                importedRemote = raw;
                return {
                    collectionsMerged: 1,
                    progressMerged: 2,
                    annotationsMerged: 3,
                    sessionsMerged: 1,
                };
            },
            exportSnapshot: async () => ({
                schema_version: 1,
                app: 'OmniReader',
                exported_at: 3000,
                preferences: mergeReaderPreferences({
                    readerTheme: 'forest',
                    backgroundImage: { dataUrl: hugeWallpaper, blurPx: 6, opacity: 0.25 },
                }),
                collections: [],
                book_states: [],
                reading_progress: [],
                annotations: [],
                reading_sessions: [],
            }),
        },
    });

    assert.equal(res.provider, 'webdav');
    assert.equal(res.progressMerged, 2);
    assert.equal(res.annotationsMerged, 3);
    assert.equal(importedRemote.preferences.readerTheme, 'sage');

    const written = JSON.parse(storage.get('https://dav.example.com/OmniReader/sync-state-v1.json'));
    assert.equal(written.preferences.readerTheme, 'forest');
    assert.equal(written.preferences.backgroundImage.dataUrl, '');
});

test('OblpV1Provider checkHealth fallback and checkExistingHashes work across v1.1 and v1.2 servers', async () => {
    const baseConfig = {
        id: 'src_health',
        name: 'Health Vault',
        kind: 'oblp-v1',
        baseUrl: 'https://vault.test',
        apiBaseUrl: 'https://vault.test/protocol/v1',
        authType: 'bearer_token',
        capabilities: ['catalog.read'],
        grantedCapabilities: ['catalog.read'],
        permissions: ['books:read'],
        adminConsoleUrl: null,
        persistWebSession: true,
        enabled: true,
    };
    const cred = {
        source_id: 'src_health',
        base_url: 'https://vault.test',
        auth_type: 'bearer_token',
        access_token: 'tok_123',
        refresh_token: null,
        expires_at: null,
        session_id: null,
        updated_at: Date.now(),
    };

    // v1.2 server with /protocol/v1/health and /protocol/v1/books/exists
    const p12 = new OblpV1Provider(baseConfig, cred, {
        fetchImpl: async input => {
            const url = String(input);
            if (url.endsWith('/protocol/v1/health')) {
                return new Response(
                    JSON.stringify({ ok: true, server_name: 'OmniVault', version: '1.2.0' }),
                    { status: 200 },
                );
            }
            if (url.endsWith('/protocol/v1/books/exists')) {
                return new Response(
                    JSON.stringify({
                        existing: {
                            abc123: {
                                id: 'bk_1',
                                book_key: 'book:txt:abc123',
                                visibility: 'private',
                                title: 'Cached Book',
                            },
                        },
                    }),
                    { status: 200 },
                );
            }
            return new Response('', { status: 404 });
        },
    });
    const h12 = await p12.checkHealth();
    assert.equal(h12.ok, true);
    assert.equal(h12.version, '1.2.0');
    const exists = await p12.checkExistingHashes(['ABC123', 'def456']);
    assert.equal(exists.abc123.id, 'bk_1');

    // Legacy v1.1 server without /health or /exists falls back gracefully
    const p11 = new OblpV1Provider(baseConfig, cred, {
        fetchImpl: async input => {
            const url = String(input);
            if (url.endsWith('/.well-known/omnireader')) {
                return new Response(
                    JSON.stringify({ server: { name: 'Legacy Vault', version: '1.1.0' } }),
                    { status: 200 },
                );
            }
            return new Response('', { status: 404 });
        },
    });
    const h11 = await p11.checkHealth();
    assert.equal(h11.ok, true);
    assert.equal(h11.version, '1.1.0');
    const exists11 = await p11.checkExistingHashes(['abc123']);
    assert.deepEqual(exists11, {});
});

test('Android native bridge wrappers and resolveBlockSelection work cleanly', () => {
    const calls = [];
    const prevWindow = globalThis.window;
    globalThis.window = {
        OmniReaderAndroid: {
            setReaderActive: v => calls.push(['reader', v]),
            setVolumeKeyPaging: v => calls.push(['vol', v]),
            setScreenBrightness: v => calls.push(['bright', v]),
            setSystemStatusBarVisible: v => calls.push(['status', v]),
            setSuppressSystemSelectionMenu: v => calls.push(['sel', v]),
        },
    };
    try {
        setNativeReaderActive(true);
        setNativeVolumeKeyPaging(false);
        setNativeScreenBrightness(0.65);
        setNativeSystemStatusBarVisible(false);
        setNativeSuppressSelectionMenu(true);
        assert.deepEqual(calls, [
            ['reader', true],
            ['vol', false],
            ['bright', 0.65],
            ['status', false],
            ['sel', true],
        ]);
    } finally {
        globalThis.window = prevWindow;
    }

    const dom = new JSDOM(
        '<div id="root"><p data-block-index="4">  Hello paragraph highlight world!  </p></div>',
    );
    const root = dom.window.document.getElementById('root');
    const p = dom.window.document.querySelector('p');
    const resolved = resolveBlockSelection(root, p, 2, 5, 'Chapter 3', false);
    assert.ok(resolved);
    assert.equal(resolved.quote, 'Hello paragraph highlight world!');
    assert.equal(resolved.locator.chapterIndex, 2);
    assert.equal(resolved.locator.blockIndex, 4);
    assert.equal(resolved.locator.charOffset, 0);
    assert.ok(resolved.locator.charLength >= resolved.quote.length);
});

test('v1.2.1 mandatory Settings toolbar invariant, legacy typography migration, and Zen status bar default', () => {
    assert.equal(DEFAULT_READER_PREFERENCES.showSystemStatusBar, false);
    assert.equal(MANDATORY_TOOLBAR_ACTION, 'settings');
    assert.ok(DEFAULT_READER_TOOLBAR_CONFIG.bottom.includes('settings'));

    // Legacy 'typography' action migrates cleanly to 'settings'
    const migrated = normalizeToolbarConfig({
        top: ['bookmark', 'search'],
        bottom: ['toc', 'typography', 'theme'],
    });
    assert.ok(migrated.bottom.includes('settings'));
    assert.ok(!migrated.bottom.includes('typography'));

    // Missing 'settings' is automatically re-inserted into bottom bar
    const repaired = normalizeToolbarConfig({ top: ['bookmark'], bottom: ['toc'] });
    assert.ok(repaired.bottom.includes('settings'));

    // Attempting to hide 'settings' is rejected; moving between top and bottom is allowed
    const cannotHide = setToolbarActionPlacement(migrated, 'settings', 'hidden');
    assert.ok(cannotHide.bottom.includes('settings'));

    const movedTop = setToolbarActionPlacement(migrated, 'settings', 'top');
    assert.ok(movedTop.top.includes('settings'));
    assert.ok(!movedTop.bottom.includes('settings'));
});

test('v1.2.1 velocity flick swipe physics and rubber-band damping', () => {
    // Fast short flick (|vx| >= 0.32 px/ms, >= 18px) commits cleanly
    assert.equal(resolveFlickSwipe(-36, 4, -0.65, 400, { isVerticalRtl: false }), 'next');
    assert.equal(resolveFlickSwipe(36, 3, 0.65, 400, { isVerticalRtl: false }), 'prev');
    // Vertical RTL mirrors direction
    assert.equal(resolveFlickSwipe(-36, 2, -0.65, 400, { isVerticalRtl: true }), 'prev');
    // Slow short drag cancels
    assert.equal(resolveFlickSwipe(-40, 4, -0.05, 400, { isVerticalRtl: false }), null);
    // Slow deep drag (> 22% width) commits
    assert.equal(resolveFlickSwipe(-100, 8, -0.05, 400, { isVerticalRtl: false }), 'next');
    // Vertical scroll gesture is ignored
    assert.equal(resolveFlickSwipe(-60, 90, -0.8, 400, { isVerticalRtl: false }), null);
    // Edge rubber-band tracks 1:1 when canTravel, damps at absolute book boundary
    assert.equal(applyEdgeRubberBand(100, 400, true), 100);
    assert.ok(applyEdgeRubberBand(100, 400, false) < 40);
    assert.ok(applyEdgeRubberBand(-100, 400, false) > -40);
    assert.equal(applyEdgeRubberBand(0, 400, false), 0);
});

test('v1.2.1 TXT heading deduplication, false-chapter prevention, and TTS title deduplication', () => {
    assert.equal(isDuplicateChapterHeading('第1章 开篇', '第1章 开篇'), true);
    assert.equal(isDuplicateChapterHeading('第1章  开篇', '第1章 开篇'), true);
    assert.equal(isDuplicateChapterHeading('第1章 开篇', '正文第一句。'), false);

    // Inline numbered sentences with punctuation must NOT split into fake chapters
    const raw = [
        '第1章 开端',
        '这是第一章的正文第一段。',
        '1. 首先检查行囊，确认地图与干粮都已备齐。',
        '2. 其次观察天色，决定出发的时辰。',
        '第2章 旅途',
        '第二章的正文内容从这里开始。',
    ].join('\n');
    const structure = buildTxtStructure(raw);
    assert.equal(structure.chapters.length, 2);
    assert.equal(structure.chapters[0].title, '第1章 开端');
    assert.equal(structure.chapters[1].title, '第2章 旅途');
    assert.ok(structure.chapters[0].paragraphs.some(p => p.includes('首先检查行囊')));

    // TTS extracts chapter heading once (no duplicate title playback)
    const ttsSegments = extractTtsSegments(
        {
            id: 'book:txt:tts',
            format: 'txt',
            txtChapters: structure.chapters,
            toc: structure.toc,
            totalParagraphs: structure.totalParagraphs,
        },
        0,
    );
    assert.equal(ttsSegments[0], '第1章 开端');
    assert.equal(
        ttsSegments.filter(s => s === '第1章 开端').length,
        1,
        'TTS must not speak chapter heading twice',
    );
});

test('v1.2.1 customizable 3-zone tap ratios, status bar position, RGB wheel math, exclusive color modes, and WebDAV path safety', () => {
    // Custom asymmetric tap ratios (e.g. Right-Hand 20 / 30 / 50) + guaranteed >=10% center
    const rh = normalizeTapZoneRatios(0.2, 0.5);
    assert.deepEqual(rh, { left: 0.2, center: 0.3, right: 0.5 });
    assert.equal(
        resolveTapAction(0.15, { tapZonesEnabled: true, leftRatio: 0.2, rightRatio: 0.5 }),
        'prev',
    );
    assert.equal(
        resolveTapAction(0.35, { tapZonesEnabled: true, leftRatio: 0.2, rightRatio: 0.5 }),
        'toggle-chrome',
    );
    assert.equal(
        resolveTapAction(0.55, { tapZonesEnabled: true, leftRatio: 0.2, rightRatio: 0.5 }),
        'next',
    );
    const clamped = normalizeTapZoneRatios(0.7, 0.7);
    assert.ok(clamped.center >= 0.1);
    assert.ok(clamped.left + clamped.right <= 0.9001);

    // Status bar top/bottom position defaults & persistence
    assert.equal(DEFAULT_READER_PREFERENCES.statusBar.position, 'bottom');
    const mergedTop = mergeReaderPreferences({
        statusBar: {
            enabled: true,
            position: 'top',
            showChapter: true,
            progressMode: 'both',
            showClock: true,
            showBattery: true,
        },
        tapZoneLeftRatio: 0.2,
        tapZoneRightRatio: 0.5,
    });
    assert.equal(mergedTop.statusBar.position, 'top');
    assert.equal(mergedTop.tapZoneLeftRatio, 0.2);
    assert.equal(mergedTop.tapZoneRightRatio, 0.5);

    // Strict mutual exclusion: Preset ignores saved customBgColor/customTextColor until useCustomColors=true
    const presetPal = resolveReaderPalette({
        theme: 'light',
        readerTheme: 'sage',
        useCustomColors: false,
        customBgColor: '#112233',
        customTextColor: '#ddeeff',
    });
    assert.equal(presetPal.bg, READER_THEME_PRESETS.sage.bg);
    assert.equal(presetPal.text, READER_THEME_PRESETS.sage.text);

    const customPal = resolveReaderPalette({
        theme: 'light',
        readerTheme: 'sage',
        useCustomColors: true,
        customBgColor: '#112233',
        customTextColor: '#ddeeff',
    });
    assert.equal(customPal.bg, '#112233');
    assert.equal(customPal.text, '#ddeeff');

    // Legacy persisted custom colors automatically infer useCustomColors=true
    const legacyCustom = mergeReaderPreferences({ customBgColor: '#123456' });
    assert.equal(legacyCustom.useCustomColors, true);

    // RGB <-> HSV <-> HEX roundtrip + WCAG contrast ratio
    const sampleHex = '#2f5a4c';
    const rgb = hexToRgb(sampleHex);
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    const backRgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
    assert.equal(rgbToHex(backRgb.r, backRgb.g, backRgb.b), sampleHex);
    assert.ok(computeContrastRatio('#000000', '#ffffff') >= 20.9);
    assert.equal(computeContrastRatio('#888888', '#888888'), 1);

    // WebDAV remote book name & filename traversal guards
    assert.equal(isSafeRemoteBookName('a1b2c3d4.epub'), true);
    assert.equal(isSafeRemoteBookName('../secret.txt'), false);
    assert.equal(isSafeRemoteBookName('dir/book.epub'), false);
    assert.equal(isSafeRemoteBookName('payload.exe'), false);
    assert.equal(sanitizeCloudBookFilename('../../evil/book.epub', 'epub'), '._._evil_book.epub');
    assert.equal(sanitizeCloudBookFilename('bad\u0000name', 'txt'), 'badname.txt');
});

test('v1.2.1 simultaneous top & bottom info bars, left-hand tap preset, and 2/3/4 column shelf density', () => {
    // Dual top + bottom bars enabled by default, top center left clear for camera punch-hole
    assert.deepEqual(DEFAULT_READER_PREFERENCES.statusBar.topBar, {
        enabled: true,
        left: 'bookTitle',
        center: 'none',
        right: 'chapterTitle',
    });
    assert.deepEqual(DEFAULT_READER_PREFERENCES.statusBar.bottomBar, {
        enabled: true,
        left: 'chapterProgress',
        center: 'bookProgress',
        right: 'clockBattery',
    });

    // Legacy single-bar migrations
    const legacyDisabled = mergeReaderPreferences({
        statusBar: {
            enabled: false,
            position: 'bottom',
            showChapter: true,
            progressMode: 'both',
            showClock: true,
            showBattery: true,
        },
    });
    assert.equal(legacyDisabled.statusBar.topBar.enabled, false);
    assert.equal(legacyDisabled.statusBar.bottomBar.enabled, false);

    const legacyTopOnly = mergeReaderPreferences({
        statusBar: {
            enabled: true,
            position: 'top',
            showChapter: true,
            progressMode: 'book',
            showClock: true,
            showBattery: false,
        },
    });
    assert.equal(legacyTopOnly.statusBar.topBar.enabled, true);
    assert.equal(legacyTopOnly.statusBar.bottomBar.enabled, false);
    assert.equal(legacyTopOnly.statusBar.topBar.left, 'chapterTitle');
    assert.equal(legacyTopOnly.statusBar.topBar.center, 'bookProgress');
    assert.equal(legacyTopOnly.statusBar.topBar.right, 'clock');

    // Explicit dual-bar config preserved & invalid slots fall back safely
    const customDual = mergeReaderPreferences({
        statusBar: {
            ...DEFAULT_READER_PREFERENCES.statusBar,
            topBar: {
                enabled: true,
                left: 'bookProgress',
                center: 'clock',
                right: 'battery',
            },
            bottomBar: {
                enabled: true,
                left: 'invalid-slot',
                center: 'bookTitle',
                right: 'none',
            },
        },
    });
    assert.deepEqual(customDual.statusBar.topBar, {
        enabled: true,
        left: 'bookProgress',
        center: 'clock',
        right: 'battery',
    });
    assert.equal(customDual.statusBar.bottomBar.left, 'chapterProgress');
    assert.equal(customDual.statusBar.bottomBar.center, 'bookTitle');
    assert.equal(customDual.statusBar.bottomBar.right, 'none');

    // Left-hand tap preset (50 / 30 / 20)
    const lh = normalizeTapZoneRatios(0.5, 0.2);
    assert.deepEqual(lh, { left: 0.5, center: 0.3, right: 0.2 });
    assert.equal(
        resolveTapAction(0.45, { tapZonesEnabled: true, leftRatio: 0.5, rightRatio: 0.2 }),
        'prev',
    );
    assert.equal(
        resolveTapAction(0.65, { tapZonesEnabled: true, leftRatio: 0.5, rightRatio: 0.2 }),
        'toggle-chrome',
    );
    assert.equal(
        resolveTapAction(0.85, { tapZonesEnabled: true, leftRatio: 0.5, rightRatio: 0.2 }),
        'next',
    );

    // Shelf density defaults to 3, accepts 2 | 3 | 4, and falls back on invalid values
    assert.equal(DEFAULT_READER_PREFERENCES.shelfColumns, 3);
    assert.equal(mergeReaderPreferences({ shelfColumns: 2 }).shelfColumns, 2);
    assert.equal(mergeReaderPreferences({ shelfColumns: 4 }).shelfColumns, 4);
    assert.equal(mergeReaderPreferences({ shelfColumns: 99 }).shelfColumns, 3);
    assert.match(getShelfGridClass(2), /grid-cols-2/);
    assert.match(getShelfGridClass(3), /grid-cols-3/);
    assert.match(getShelfGridClass(4), /grid-cols-4/);
});

test('v1.2.1 hideable bottom progress scrubber & split-role source mounting helpers', () => {
    // Progress scrubber defaults to true and persists false across reorder/placement changes
    assert.equal(DEFAULT_READER_TOOLBAR_CONFIG.showProgressBar, true);
    const hiddenBar = normalizeToolbarConfig({
        top: ['bookmark'],
        bottom: ['toc', 'settings'],
        showProgressBar: false,
    });
    assert.equal(hiddenBar.showProgressBar, false);
    assert.equal(reorderToolbarItem(hiddenBar, 'bottom', 'settings', -1).showProgressBar, false);
    assert.equal(setToolbarActionPlacement(hiddenBar, 'bookmark', 'bottom').showProgressBar, false);
    assert.equal(mergeReaderPreferences({ toolbarConfig: hiddenBar }).toolbarConfig.showProgressBar, false);

    // Split-role duplicate detection allows mounting Public Bookstore + Reading Sync on the exact same URL
    const sameUrl = 'https://vault.example.com';
    const existing = [
        {
            id: 'src_pub',
            name: 'Public Shelf',
            kind: 'oblp-v1',
            baseUrl: sameUrl,
            apiBaseUrl: `${sameUrl}/protocol/v1`,
            authType: 'none',
            authScope: 'public_catalog',
            capabilities: ['catalog.read'],
            grantedCapabilities: ['catalog.read'],
            permissions: ['books:read'],
            persistWebSession: true,
            enabled: true,
        },
    ];
    assert.equal(resolveEffectiveAuthScope(existing[0]), 'public_catalog');
    assert.equal(findExistingSourceByBaseUrl(sameUrl, 'public_catalog', existing)?.id, 'src_pub');
    assert.equal(findExistingSourceByBaseUrl(sameUrl, 'catalog', existing), undefined);
    assert.equal(findExistingSourceByBaseUrl(sameUrl, 'sync', existing), undefined);
});

test('Mode B per-library upload gating, quota helpers, and scoped provider requests', async () => {
    const v14Source = {
        id: 'src_v14',
        name: 'Vault v1.4',
        kind: 'oblp-v1',
        baseUrl: 'https://library.example.com',
        apiBaseUrl: 'https://library.example.com/protocol/v1',
        authType: 'oauth2_pkce',
        capabilities: ['catalog.read', 'catalog.dedup', 'catalog.libraries', 'catalog.upload.library', 'sync.state'],
        grantedCapabilities: ['catalog.read', 'catalog.dedup', 'sync.state'],
        permissions: ['books:read', 'sync:rw'],
        persistWebSession: true,
        enabled: true,
    };
    const legacySource = {
        ...v14Source,
        id: 'src_legacy',
        capabilities: ['catalog.read', 'catalog.write.private'],
        grantedCapabilities: ['catalog.read', 'catalog.write.private'],
    };

    assert.equal(isMultiLibrarySource(v14Source), true);
    assert.equal(isMultiLibrarySource(legacySource), false);

    // v1.4 source with all libraries allow_client_upload=false -> NOT writable
    const readOnlyState = {
        remoteCatalogs: {
            src_v14: {
                sourceId: 'src_v14',
                sourceName: 'Vault v1.4',
                books: [],
                libraries: [
                    {
                        id: 'lib_pub',
                        slug: 'pub',
                        name: 'Public',
                        description: '',
                        visibility: 'public',
                        sort_order: 0,
                        book_count: 10,
                        allow_client_upload: false,
                        can_upload: false,
                        max_books: 100,
                        max_bytes: 209715200,
                        used_bytes: 1024,
                    },
                ],
                tags: [],
                catalogVersion: '1:0',
            },
        },
    };
    assert.equal(isSourceClientWritable(readOnlyState, v14Source), false);
    assert.equal(getWritableLibrariesForSource(readOnlyState, 'src_v14').length, 0);
    // Legacy source without catalog.libraries still honors grantedCapabilities
    assert.equal(isSourceClientWritable(readOnlyState, legacySource), true);

    // Enable can_upload on one library -> only that library is returned
    const writableLib = {
        id: 'lib_team',
        slug: 'team',
        name: 'Team Shelf',
        description: '',
        visibility: 'private',
        sort_order: 10,
        book_count: 100,
        allow_client_upload: true,
        can_upload: true,
        max_books: 100,
        max_bytes: 209715200,
        used_bytes: 1048576,
    };
    const writableState = {
        remoteCatalogs: {
            src_v14: {
                ...readOnlyState.remoteCatalogs.src_v14,
                libraries: [...readOnlyState.remoteCatalogs.src_v14.libraries, writableLib],
            },
        },
    };
    assert.equal(isSourceClientWritable(writableState, v14Source), true);
    assert.deepEqual(
        getWritableLibrariesForSource(writableState, 'src_v14').map(l => l.id),
        ['lib_team'],
    );
    assert.equal(isLibraryQuotaFull(writableLib), true);
    assert.equal(
        isLibraryQuotaFull({ ...writableLib, book_count: 10, max_books: 0, max_bytes: 0 }),
        false,
    );
    assert.deepEqual(formatLibraryQuotaParts(writableLib, '∞'), {
        books: '100/100',
        bytes: '1.00 MB/200.00 MB',
    });
    assert.deepEqual(
        formatLibraryQuotaParts({ ...writableLib, book_count: 3, max_books: 0, max_bytes: 0, used_bytes: 512 }, '∞'),
        { books: '3/∞', bytes: '512 B/∞' },
    );

    // OblpV1Provider sends library_id in /books/exists, /books/upload, and /books/:id DELETE
    const calls = [];
    const provider = new OblpV1Provider(
        v14Source,
        {
            source_id: v14Source.id,
            auth_type: 'oauth2_pkce',
            access_token: 'tok_test',
            updated_at: Date.now(),
        },
        {
            fetchImpl: async (input, init) => {
                calls.push({ url: String(input), method: init?.method, body: init?.body });
                if (String(input).endsWith('/books/exists')) {
                    return new Response(JSON.stringify({ existing: {} }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                if (String(input).endsWith('/books/upload')) {
                    return new Response(JSON.stringify({ id: 'b_new', book_key: 'book:txt:abc' }), {
                        status: 201,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                return new Response(null, { status: 204 });
            },
        },
    );

    await provider.checkExistingHashes(['abc123'], 'lib_team');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].body), { hashes: ['abc123'], library_id: 'lib_team' });

    const blob = new Blob(['hello'], { type: 'text/plain' });
    await provider.uploadBook(blob, 'note.txt', { libraryId: 'lib_team', visibility: 'public' });
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].body.get('library_id'), 'lib_team');
    assert.equal(calls[1].body.get('visibility'), null);

    await provider.deleteBook('b_new', 'lib_team');
    assert.equal(calls[2].method, 'DELETE');
    assert.ok(calls[2].url.endsWith('/books/b_new?library_id=lib_team'));
});
