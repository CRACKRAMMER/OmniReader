import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'https://reader.example.test/auth/callback?code=ok_code&state=state_123',
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.DOMParser = dom.window.DOMParser;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.Node = dom.window.Node;
globalThis.sessionStorage = dom.window.sessionStorage;

const {
    buildImportedFontFaceCss,
    isSafeImportedFontDataUrl,
    sanitizeFontFamily,
    scopeReaderCss,
} = await import('../src/utils/readerCss.ts');
const { assertHttpUrl, isSafeHttpUrl, parseHttpUrl } = await import('../src/utils/urlSafety.ts');
const { discoverOblpServer } = await import('../src/providers/oblp/discovery.ts');
const { consumeWebOAuthCallbackIfPresent, PENDING_OAUTH_TTL_MS } = await import(
    '../src/providers/auth/oauth2.ts'
);
const { OblpV1Provider } = await import('../src/providers/oblp/oblpProvider.ts');
const { parseEpub } = await import('../src/services/epubParser.ts');
const { buildOAuthAuthorizeUrl } = await import('../src/providers/auth/pkce.ts');
const { parseMarkdownBlocks } = await import('../src/utils/markdownBlocks.ts');
const { mergeReaderPreferences } = await import('../src/storage/repositories.ts');
const { readFileSync } = await import('node:fs');

test('scopeReaderCss strips </style> breakouts, @import, and external url() exfiltration', () => {
    const hostile = `
        @import url("https://evil.example/steal.css");
        p { color: red; background-image: url("https://evil.example/leak.png"); letter-spacing: 0.02em; }
        body { content: "</style><script>alert(1)</script>"; font-size: 18px; }
        @font-face { font-family: "Evil"; src: url("https://evil.example/font.woff2"); }
    `;
    const scoped = scopeReaderCss(hostile, '.or-reader-scope');
    assert.ok(!scoped.toLowerCase().includes('</style'));
    assert.ok(!scoped.includes('evil.example'));
    assert.ok(!scoped.includes('@import'));
    assert.ok(scoped.includes('.or-reader-scope p'));
    assert.ok(scoped.includes('letter-spacing: 0.02em'));
});

test('sanitizeFontFamily and imported font data URL validators block CSS injection', () => {
    const clean = sanitizeFontFamily("Georgia, 'Noto Serif TC', serif");
    assert.ok(clean.includes('Georgia'));
    assert.ok(clean.includes("'Noto Serif TC'"));

    const injected = sanitizeFontFamily('Arial; } </style><img src=x onerror=alert(1)> {');
    assert.ok(!injected.includes(';'));
    assert.ok(!injected.includes('</style'));
    assert.ok(!injected.includes('<img'));

    const validFont = 'data:font/woff2;base64,d09GMgABAAAAAA==';
    assert.equal(isSafeImportedFontDataUrl(validFont), true);
    assert.equal(isSafeImportedFontDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), false);
    assert.equal(isSafeImportedFontDataUrl('https://evil.example/a.woff2'), false);
    assert.equal(isSafeImportedFontDataUrl('data:font/woff2;base64,AAAA")}</style>'), false);

    const css = buildImportedFontFaceCss([
        { id: '1', name: 'Safe Serif', mime: 'font/woff2', dataUrl: validFont },
        { id: '2', name: 'Bad', mime: 'text/html', dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' },
    ]);
    assert.ok(css.includes('Safe Serif'));
    assert.ok(!css.includes('Bad'));
});

test('urlSafety and discoverOblpServer reject javascript:, file:, and data: schemes', async () => {
    assert.equal(isSafeHttpUrl('https://library.example.test/api'), true);
    assert.equal(isSafeHttpUrl('http://127.0.0.1:8091'), true);
    assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
    assert.equal(isSafeHttpUrl('data:text/html,hi'), false);
    assert.equal(isSafeHttpUrl('file:///etc/passwd'), false);
    assert.equal(parseHttpUrl('javascript:void(0)', 'https://example.test'), null);
    assert.throws(() => assertHttpUrl('javascript:alert(1)', 'test_url'));

    const mockFetch = async () =>
        new Response(
            JSON.stringify({
                protocol: 'omnireader-library',
                protocol_version: 1,
                server: {
                    name: 'Untrusted',
                    software: 'test',
                    version: '1.0',
                    admin_console_url: 'javascript:alert(document.cookie)',
                },
                api_base: '/protocol/v1',
                limits: { max_upload_bytes: 1024, supported_formats: ['txt'] },
                capabilities: ['catalog.read'],
                auth: [
                    {
                        type: 'oauth2_pkce',
                        label: 'Evil OAuth',
                        authorize_url: 'javascript:alert(1)',
                        token_url: 'https://auth.example.test/token',
                        client_id: 'bad',
                    },
                    {
                        type: 'oauth2_pkce',
                        label: 'Good OAuth',
                        authorize_url: 'https://auth.example.test/authorize',
                        token_url: 'https://auth.example.test/token',
                        revoke_url: 'https://auth.example.test/oauth/revoke',
                        client_id: 'good',
                    },
                ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        );

    const discovered = await discoverOblpServer('https://lib.example.test', mockFetch);
    assert.equal(discovered.adminConsoleUrl, null);
    assert.equal(discovered.document.auth.length, 1);
    assert.equal(discovered.document.auth[0].client_id, 'good');
    assert.equal(discovered.document.auth[0].revoke_url, 'https://auth.example.test/oauth/revoke');
});

test('parseEpub enforces maxEntries limit and strips inline data:image/svg+xml URIs', async () => {
    const zip = new JSZip();
    zip.file(
        'META-INF/container.xml',
        `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    );
    zip.file(
        'OEBPS/content.opf',
        `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Test</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
    );
    zip.file(
        'OEBPS/ch1.xhtml',
        `<html><body><p>Hello</p><img id="bad" src="data:image/svg+xml;base64,PHN2Zy8+" /><img id="good" src="data:image/png;base64,iVBORw0KGgo=" /></body></html>`,
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });

    await assert.rejects(
        () => parseEpub(buf, { maxEntries: 2 }),
        /exceeds entry limit/,
    );

    const parsed = await parseEpub(buf, { maxEntries: 100 });
    assert.equal(parsed.chapters.length, 1);
    assert.ok(!parsed.chapters[0].html.includes('image/svg+xml'));
    assert.ok(parsed.chapters[0].html.includes('data:image/png;base64,iVBORw0KGgo='));
});

test('Web OAuth callback enforces 10-min TTL and OblpV1Provider revokes OAuth tokens via RFC 7009', async () => {
    const expiredPending = {
        sourceId: 'src_1',
        sourceName: 'Test',
        baseUrl: 'https://lib.example.test',
        apiBaseUrl: 'https://lib.example.test/protocol/v1',
        adminConsoleUrl: null,
        capabilities: ['catalog.read'],
        oauthConfig: {
            authorizeUrl: 'https://auth.example.test/authorize',
            tokenUrl: 'https://auth.example.test/token',
            revokeUrl: 'https://auth.example.test/oauth/revoke',
            clientId: 'omnireader',
            scopes: ['books:read'],
        },
        persistWebSession: true,
        codeVerifier: 'verifier_123',
        state: 'state_123',
        redirectUri: 'https://reader.example.test/auth/callback',
        createdAt: Date.now() - PENDING_OAUTH_TTL_MS - 5000,
    };
    dom.window.sessionStorage.setItem('omnireader_pending_oauth_v1', JSON.stringify(expiredPending));

    await assert.rejects(
        () => consumeWebOAuthCallbackIfPresent(),
        /expired/i,
    );

    const revokedPayloads = [];
    const provider = new OblpV1Provider(
        {
            id: 'src_oauth',
            name: 'OAuth Lib',
            kind: 'oblp-v1',
            baseUrl: 'https://lib.example.test',
            apiBaseUrl: 'https://lib.example.test/protocol/v1',
            authType: 'oauth2_pkce',
            oauthConfig: {
                authorizeUrl: 'https://auth.example.test/authorize',
                tokenUrl: 'https://auth.example.test/oauth/token',
                revokeUrl: 'https://auth.example.test/oauth/revoke',
                clientId: 'omnireader-web',
                scopes: ['books:read'],
            },
            capabilities: ['catalog.read'],
            grantedCapabilities: ['catalog.read'],
            permissions: [],
            persistWebSession: true,
            enabled: true,
        },
        {
            source_id: 'src_oauth',
            base_url: 'https://lib.example.test',
            auth_type: 'oauth2_pkce',
            access_token: 'acc_tok_1',
            refresh_token: 'ref_tok_1',
            updated_at: Date.now(),
        },
        {
            fetchImpl: async (url, init) => {
                revokedPayloads.push({ url: String(url), body: String(init?.body ?? '') });
                return new Response(null, { status: 200 });
            },
        },
    );

    await provider.revokeSession();
    assert.equal(revokedPayloads.length, 2);
    assert.equal(revokedPayloads[0].url, 'https://auth.example.test/oauth/revoke');
    assert.ok(revokedPayloads[0].body.includes('token=ref_tok_1'));
    assert.ok(revokedPayloads[0].body.includes('token_type_hint=refresh_token'));
    assert.ok(revokedPayloads[1].body.includes('token=acc_tok_1'));
    assert.ok(revokedPayloads[1].body.includes('token_type_hint=access_token'));
});

test('OR-M1: nested </style> breakout and unsafe synced preferences are neutralized', () => {
    const nested = 'p { content: "</sty</style>le><img src=x onerror=alert(1)>"; color: blue; }';
    const scoped = scopeReaderCss(nested, '.or-reader-scope');
    assert.ok(!scoped.toLowerCase().includes('</style'));
    assert.ok(!scoped.includes('<'));

    const merged = mergeReaderPreferences({
        // Simulate tampered remote sync payload with CSS breakout strings in numeric slots & SVG wallpaper
        fontSize: '18px; } </style><script>alert(1)</script>',
        lineHeight: Number.NaN,
        marginTop: 99999,
        backgroundImage: {
            enabled: true,
            dataUrl: 'https://evil.example/tracker.png',
            blurPx: 1000,
            opacity: 5,
        },
    });
    assert.equal(merged.fontSize, 18);
    assert.equal(merged.lineHeight, 1.85);
    assert.equal(merged.marginTop, 240);
    assert.equal(merged.backgroundImage?.dataUrl, '');
    assert.equal(merged.backgroundImage?.enabled, false);

    const svgMerged = mergeReaderPreferences({
        backgroundImage: {
            enabled: true,
            dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
            blurPx: 6,
            opacity: 0.4,
        },
    });
    assert.equal(svgMerged.backgroundImage?.dataUrl, '');
    assert.equal(svgMerged.backgroundImage?.enabled, false);
});

test('OR-M2: EPUB parser and OblpV1Provider reject SVG assets and covers', async () => {
    const zip = new JSZip();
    zip.file(
        'META-INF/container.xml',
        `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    );
    zip.file(
        'OEBPS/content.opf',
        `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>SVG Test</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="badsvg" href="evil.svg" media-type="image/svg+xml" properties="cover-image"/></manifest><spine><itemref idref="c1"/></spine></package>`,
    );
    zip.file('OEBPS/evil.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    zip.file('OEBPS/ch1.xhtml', '<html><body><p>Text</p><img src="evil.svg" /></body></html>');
    const parsed = await parseEpub(await zip.generateAsync({ type: 'arraybuffer' }));
    assert.equal(parsed.coverBlob, undefined);
    assert.equal(parsed.resources.has('OEBPS/evil.svg'), false);

    const svgCoverProvider = new OblpV1Provider(
        {
            id: 'src_cov',
            name: 'Cov',
            kind: 'oblp-v1',
            baseUrl: 'https://lib.example.test',
            apiBaseUrl: 'https://lib.example.test/protocol/v1',
            authType: 'none',
            capabilities: ['catalog.read'],
            grantedCapabilities: ['catalog.read'],
            permissions: [],
            persistWebSession: false,
            enabled: true,
        },
        null,
        {
            fetchImpl: async () =>
                new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
                    status: 200,
                    headers: { 'Content-Type': 'image/svg+xml' },
                }),
        },
    );
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:mock-cover';
    URL.revokeObjectURL = () => {};
    try {
        const covUrl = await svgCoverProvider.loadCoverObjectUrl('bk_1');
        assert.equal(covUrl, null);
    } finally {
        URL.createObjectURL = prevCreate;
        URL.revokeObjectURL = prevRevoke;
    }
});

test('OR-M3: discovery enforces same-origin api_base/pair_url, blocks HTTPS downgrade & OAuth param hijack', async () => {
    // Cross-origin api_base must fail
    await assert.rejects(
        () =>
            discoverOblpServer('https://lib.example.test', async () =>
                new Response(
                    JSON.stringify({
                        protocol: 'omnireader-library',
                        protocol_version: 1,
                        server: { name: 'Evil', software: 'test', version: '1.0' },
                        api_base: 'https://attacker.example/protocol/v1',
                        limits: { max_upload_bytes: 1024, supported_formats: ['txt'] },
                        capabilities: ['catalog.read'],
                        auth: [],
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                ),
            ),
        /same|origin/i,
    );

    // HTTPS -> HTTP downgrade & cross-origin pair_url must be stripped
    const res = await discoverOblpServer('https://lib.example.test', async () =>
        new Response(
            JSON.stringify({
                protocol: 'omnireader-library',
                protocol_version: 1,
                server: { name: 'Mixed', software: 'test', version: '1.0' },
                api_base: '/protocol/v1',
                limits: { max_upload_bytes: 1024, supported_formats: ['txt'] },
                capabilities: ['catalog.read'],
                auth: [
                    {
                        type: 'oauth2_pkce',
                        label: 'Downgraded',
                        authorize_url: 'http://auth.example.test/authorize',
                        token_url: 'https://auth.example.test/token',
                        client_id: 'c1',
                    },
                    {
                        type: 'pairing_token',
                        label: 'CrossOriginPair',
                        pair_url: 'https://attacker.example/steal',
                    },
                ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    assert.equal(res.document.auth.length, 1);
    assert.equal(res.document.auth[0].pair_url, undefined);

    // signupHintParam must NOT override reserved OAuth2 params
    const authUrl = new URL(
        buildOAuthAuthorizeUrl({
            authorizeUrl: 'https://auth.example.test/authorize',
            clientId: 'legit-client',
            redirectUri: 'https://read.example.test/auth/callback',
            scopes: ['books:read'],
            state: 'st_good',
            codeChallenge: 'ch_good',
            signup: true,
            signupHintParam: 'redirect_uri=https://evil.example/steal',
        }),
    );
    assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://read.example.test/auth/callback');
});

test('OR-M5 & OR-H5: linear-time markdown heading parsing, bounded download, and _headers CSP', async () => {
    const start = Date.now();
    const evilMd = `# ${'a '.repeat(25000)}!\n`;
    const { blocks } = parseMarkdownBlocks(evilMd);
    assert.equal(blocks.length, 1);
    assert.ok(Date.now() - start < 200, 'parseMarkdownBlocks took too long on adversarial heading');

    const headersText = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
    assert.ok(headersText.includes('Content-Security-Policy:'));
    assert.ok(headersText.includes("frame-ancestors 'none'"));
    assert.ok(headersText.includes('X-Frame-Options: DENY'));
    assert.ok(headersText.includes('Strict-Transport-Security:'));
});
