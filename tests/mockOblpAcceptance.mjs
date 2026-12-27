import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { pdfFixture } from './pdfFixture.mjs';

for (const key of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) {
    delete process.env[key];
}
process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

function resolveChromiumExecutable() {
    if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
        return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    }
    try {
        const pinned = chromium.executablePath();
        if (pinned && existsSync(pinned)) return undefined;
    } catch {
        // inspect ms-playwright cache below
    }
    const cacheDir = path.join(homedir(), '.cache', 'ms-playwright');
    if (existsSync(cacheDir)) {
        const dirs = readdirSync(cacheDir)
            .filter(d => d.startsWith('chromium'))
            .sort()
            .reverse();
        for (const dir of dirs) {
            for (const rel of [
                path.join('chrome-linux64', 'chrome'),
                path.join('chrome-headless-shell-linux64', 'chrome-headless-shell'),
            ]) {
                const candidate = path.join(cacheDir, dir, rel);
                if (existsSync(candidate)) return candidate;
            }
        }
    }
    for (const sysPath of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
        if (existsSync(sysPath)) return sysPath;
    }
    return undefined;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../dist');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.wasm': 'application/wasm',
    '.bcmap': 'application/octet-stream',
    '.ttf': 'font/ttf',
    '.woff2': 'font/woff2',
    '.ico': 'image/x-icon',
};

function setCors(res, req) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, Range, If-None-Match, If-Range',
    );
    res.setHeader(
        'Access-Control-Expose-Headers',
        'ETag, Content-Range, Accept-Ranges, Retry-After',
    );
}

function startStaticSpaServer(rootDir) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            try {
                const url = new URL(req.url || '/', 'http://127.0.0.1');
                let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
                if (!rel || rel === 'auth/callback') rel = 'index.html';
                let target = path.resolve(rootDir, rel);
                if (!target.startsWith(rootDir)) {
                    res.writeHead(403);
                    res.end('Forbidden');
                    return;
                }
                let data;
                try {
                    const st = await fs.stat(target);
                    if (st.isDirectory()) target = path.join(target, 'index.html');
                    data = await fs.readFile(target);
                } catch {
                    target = path.join(rootDir, 'index.html');
                    data = await fs.readFile(target);
                }
                const ext = path.extname(target);
                res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
                res.end(data);
            } catch (err) {
                res.writeHead(500);
                res.end(String(err));
            }
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ server, url: `http://127.0.0.1:${addr.port}` });
        });
    });
}

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function startMockPublicCatalogServer() {
    const sampleTxt = Buffer.from('Chapter 1 Public Classics\n\nThis is a read-only public library book served over OBLP v1.\n');
    const hash = sha256Hex(sampleTxt);
    const book = {
        id: 'pub_01',
        book_key: `book:txt:${hash}`,
        content_hash: hash,
        format: 'txt',
        filename: 'public-classic.txt',
        title: 'Public Classic Essay',
        author: 'Open Archive',
        description: 'Read-only shared volume',
        page_count: null,
        size: sampleTxt.byteLength,
        has_cover: false,
        cover_mime: '',
        tags: ['public-domain'],
        visibility: 'public',
        owner_id: 'system_public',
        can_edit: false,
        can_delete: false,
        uploaded_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
    };

    return new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            setCors(res, req);
            if (req.method === 'OPTIONS') {
                res.writeHead(204);
                res.end();
                return;
            }
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            if (url.pathname === '/protocol/v1/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        ok: true,
                        server_name: 'Mock Public Archive',
                        software: 'mock-oblp',
                        version: '1.2.0',
                        server_time: Date.now(),
                        capabilities: ['catalog.read'],
                    }),
                );
                return;
            }
            if (url.pathname === '/.well-known/omnireader') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        protocol: 'omnireader-library',
                        protocol_version: 1,
                        server: {
                            name: 'Mock Public Archive',
                            software: 'mock-oblp',
                            version: '1.0.0',
                            admin_console_url: null,
                        },
                        api_base: '/protocol/v1',
                        limits: { max_upload_bytes: 50_000_000, supported_formats: ['txt', 'md', 'epub', 'pdf'] },
                        capabilities: ['catalog.read'],
                        auth: [{ type: 'bearer_token', label: 'Access Token' }],
                    }),
                );
                return;
            }
            if (req.headers.authorization !== 'Bearer pat_public_reader') {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Invalid PAT' } }));
                return;
            }
            if (url.pathname === '/protocol/v1/auth/me') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        user: { id: 'reader_1', email: 'reader@example.com', name: 'Reader One' },
                        role: 'viewer',
                        permissions: ['books:read'],
                        granted_capabilities: ['catalog.read'],
                        auth_mode: 'bearer_token',
                        session_id: null,
                    }),
                );
                return;
            }
            if (url.pathname === '/protocol/v1/books/exists' && req.method === 'POST') {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const existing = {};
                if (Array.isArray(body.hashes) && body.hashes.includes(book.content_hash)) {
                    existing[book.content_hash] = {
                        id: book.id,
                        book_key: book.book_key,
                        visibility: book.visibility,
                        title: book.title,
                        format: book.format,
                    };
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ existing }));
                return;
            }

            if (url.pathname === '/protocol/v1/books') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        items: [book],
                        total: 1,
                        page: 1,
                        page_size: 200,
                        catalog_version: '1:0',
                        public_catalog_seq: 1,
                        user_catalog_seq: 0,
                        tags: ['public-domain'],
                    }),
                );
                return;
            }
            if (url.pathname === `/protocol/v1/books/${book.id}/content`) {
                res.writeHead(200, {
                    'Content-Type': 'text/plain; charset=utf-8',
                    'Content-Length': String(sampleTxt.byteLength),
                    ETag: `"${hash}"`,
                });
                res.end(sampleTxt);
                return;
            }
            res.writeHead(404);
            res.end();
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ server, url: `http://127.0.0.1:${addr.port}`, book });
        });
    });
}

function startMockOAuthOblpServer() {
    const sampleMd = Buffer.from(
        '# Personal Cloud Study\n\nSynced personal book from Mock OAuth OBLP Server.\n\n## Section Two\n\nSecond markdown section for TOC jump verification.\n',
    );
    const hash = sha256Hex(sampleMd);
    const book = {
        id: 'priv_01',
        book_key: `book:md:${hash}`,
        content_hash: hash,
        format: 'md',
        filename: 'personal-study.md',
        title: 'Personal Cloud Study',
        author: 'Alice',
        description: 'Editable private volume',
        page_count: null,
        size: sampleMd.byteLength,
        has_cover: false,
        cover_mime: '',
        tags: ['notes'],
        visibility: 'private',
        owner_id: 'uid_alice',
        can_edit: true,
        can_delete: true,
        uploaded_at: 1_700_000_100_000,
        updated_at: 1_700_000_100_000,
    };

    const issuedCodes = new Map();
    const syncCalls = [];
    const personalTokens = [];
    const uploadedRequests = [];
    const mockLibraries = [
        {
            id: 'lib_study_pub',
            slug: 'study-pub',
            name: '公开精选',
            description: 'Public shelf',
            visibility: 'public',
            sort_order: 0,
            book_count: 0,
            allow_client_upload: false,
            can_upload: false,
            max_books: 100,
            max_bytes: 209_715_200,
            used_bytes: 0,
        },
        {
            id: 'lib_study_priv',
            slug: 'study-priv',
            name: '私有研读库',
            description: 'Private study shelf',
            visibility: 'private',
            sort_order: 10,
            book_count: 1,
            allow_client_upload: true,
            can_upload: true,
            max_books: 100,
            max_bytes: 209_715_200,
            used_bytes: sampleMd.byteLength,
        },
    ];
    book.library_ids = ['lib_study_priv'];
    const books = [book];
    const bookContents = new Map([[book.id, sampleMd]]);

    return new Promise((resolve, reject) => {
        let baseUrl = '';
        const server = http.createServer(async (req, res) => {
            setCors(res, req);
            if (req.method === 'OPTIONS') {
                res.writeHead(204);
                res.end();
                return;
            }
            const url = new URL(req.url || '/', 'http://127.0.0.1');

            if (url.pathname === '/protocol/v1/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        ok: true,
                        server_name: 'Mock OAuth Study Vault',
                        software: 'mock-citadel-oblp',
                        version: '2.0.0',
                        server_time: Date.now(),
                        capabilities: ['catalog.read', 'catalog.write.private', 'catalog.dedup', 'sync.state'],
                    }),
                );
                return;
            }

            if (url.pathname === '/.well-known/omnireader') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        protocol: 'omnireader-library',
                        protocol_version: 1,
                        server: {
                            name: 'Mock OAuth Study Vault',
                            software: 'mock-citadel-oblp',
                            version: '2.0.0',
                            admin_console_url: `${baseUrl}/admin-stub/`,
                        },
                        api_base: '/protocol/v1',
                        limits: { max_upload_bytes: 50_000_000, supported_formats: ['txt', 'md', 'epub', 'pdf'] },
                        capabilities: [
                            'catalog.read',
                            'catalog.dedup',
                            'catalog.libraries',
                            'catalog.upload.library',
                            'sync.state',
                        ],
                        auth: [
                            {
                                type: 'oauth2_pkce',
                                label: 'Sign in with Mock Citadel',
                                authorize_url: `${baseUrl}/oauth/authorize`,
                                token_url: `${baseUrl}/oauth/token`,
                                client_id: 'omnivault',
                                scopes: ['books:read', 'books:upload_private', 'sync:rw'],
                                supports_signup: true,
                                signup_hint_param: 'screen_hint=signup',
                            },
                        ],
                    }),
                );
                return;
            }

            if (url.pathname === '/oauth/authorize') {
                const redirectUri = url.searchParams.get('redirect_uri');
                const state = url.searchParams.get('state');
                const challenge = url.searchParams.get('code_challenge');
                const method = url.searchParams.get('code_challenge_method');
                assert.equal(method, 'S256', 'OAuth authorize must use PKCE S256');
                assert.ok(challenge && state && redirectUri);
                const code = 'mock_auth_code_123';
                issuedCodes.set(code, { challenge, redirectUri });
                const target = new URL(redirectUri);
                target.searchParams.set('code', code);
                target.searchParams.set('state', state);
                res.writeHead(302, { Location: target.toString() });
                res.end();
                return;
            }

            if (url.pathname === '/oauth/token' && req.method === 'POST') {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
                const code = form.get('code');
                const verifier = form.get('code_verifier');
                const saved = issuedCodes.get(code);
                if (!saved || !verifier) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'invalid_grant' }));
                    return;
                }
                const expected = crypto
                    .createHash('sha256')
                    .update(verifier)
                    .digest('base64')
                    .replace(/\+/g, '-')
                    .replace(/\//g, '_')
                    .replace(/=+$/, '');
                if (expected !== saved.challenge) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE mismatch' }));
                    return;
                }
                issuedCodes.delete(code);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        access_token: 'mock_oauth_at_alice',
                        refresh_token: 'mock_oauth_rt_alice',
                        expires_in: 3600,
                        token_type: 'Bearer',
                    }),
                );
                return;
            }

            if (req.headers.authorization !== 'Bearer mock_oauth_at_alice') {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Unauthorized' } }));
                return;
            }

            if (url.pathname === '/protocol/v1/auth/me') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        user: { id: 'uid_alice', email: 'alice@example.com', name: 'Alice' },
                        role: 'member',
                        permissions: ['books:read', 'sync:rw'],
                        granted_capabilities: ['catalog.read', 'sync.state'],
                        auth_mode: 'oauth2_pkce',
                        session_id: null,
                        can_issue_tokens: true,
                    }),
                );
                return;
            }

            if (url.pathname === '/protocol/v1/libraries') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ libraries: mockLibraries }));
                return;
            }

            if (url.pathname === '/protocol/v1/auth/tokens' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ tokens: personalTokens }));
                return;
            }

            if (url.pathname === '/protocol/v1/auth/tokens' && req.method === 'POST') {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const id = `sess_mock_${personalTokens.length + 1}`;
                const created = {
                    id,
                    user_id: 'uid_alice',
                    device_name: body.device_name || 'Device',
                    platform: body.platform || 'web',
                    scope: body.scope || 'catalog',
                    library_ids: body.library_ids || [],
                    created_at: Date.now(),
                    last_seen_at: Date.now(),
                };
                personalTokens.push(created);
                res.writeHead(201, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        session_id: id,
                        token: `ov2_mock_self_token_${id}`,
                        device_name: created.device_name,
                        platform: created.platform,
                        scope: created.scope,
                        library_ids: created.library_ids,
                        created_at: created.created_at,
                    }),
                );
                return;
            }

            if (url.pathname.startsWith('/protocol/v1/auth/tokens/') && req.method === 'DELETE') {
                const id = decodeURIComponent(url.pathname.slice('/protocol/v1/auth/tokens/'.length));
                const idx = personalTokens.findIndex(t => t.id === id);
                if (idx >= 0) personalTokens.splice(idx, 1);
                res.writeHead(204);
                res.end();
                return;
            }

            if (url.pathname === '/protocol/v1/books/exists' && req.method === 'POST') {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const existing = {};
                const scopedLib = typeof body.library_id === 'string' && body.library_id ? body.library_id : null;
                if (Array.isArray(body.hashes)) {
                    for (const item of books) {
                        if (!body.hashes.includes(item.content_hash)) continue;
                        if (scopedLib && !(item.library_ids || []).includes(scopedLib)) continue;
                        existing[item.content_hash] = {
                            id: item.id,
                            book_key: item.book_key,
                            visibility: item.visibility,
                            title: item.title,
                            format: item.format,
                        };
                    }
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ existing }));
                return;
            }

            if (url.pathname === '/protocol/v1/books/upload' && req.method === 'POST') {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const rawBuf = Buffer.concat(chunks);
                const ct = String(req.headers['content-type'] || '');
                const boundaryMatch = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
                const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]) : '';
                let libraryId = '';
                let filename = 'uploaded.txt';
                let fileBytes = Buffer.alloc(0);
                if (boundary) {
                    const rawStr = rawBuf.toString('latin1');
                    const parts = rawStr.split(`--${boundary}`);
                    for (const part of parts) {
                        const headerEnd = part.indexOf('\r\n\r\n');
                        if (headerEnd < 0) continue;
                        const headerText = part.slice(0, headerEnd);
                        const bodyLatin = part.slice(headerEnd + 4, part.endsWith('\r\n') ? part.length - 2 : part.length);
                        const nameMatch = headerText.match(/name="([^"]+)"/);
                        if (!nameMatch) continue;
                        if (nameMatch[1] === 'library_id') {
                            libraryId = Buffer.from(bodyLatin, 'latin1').toString('utf8').trim();
                        } else if (nameMatch[1] === 'file') {
                            const fnMatch = headerText.match(/filename="([^"]+)"/);
                            if (fnMatch) filename = fnMatch[1];
                            fileBytes = Buffer.from(bodyLatin, 'latin1');
                        }
                    }
                }
                const targetLib = mockLibraries.find(l => l.id === libraryId);
                if (!targetLib || !targetLib.can_upload) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 'forbidden', message: 'Library upload disabled' } }));
                    return;
                }
                const ext = filename.split('.').pop()?.toLowerCase() || 'txt';
                const format = ext === 'markdown' ? 'md' : ext;
                const upHash = sha256Hex(fileBytes);
                uploadedRequests.push({ libraryId, filename, hash: upHash, size: fileBytes.byteLength });
                let existingBook = books.find(b => b.content_hash === upHash);
                if (existingBook) {
                    if (!existingBook.library_ids.includes(libraryId)) {
                        existingBook.library_ids.push(libraryId);
                        targetLib.book_count += 1;
                        targetLib.used_bytes += fileBytes.byteLength;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(existingBook));
                    return;
                }
                const newId = `priv_${String(books.length + 1).padStart(2, '0')}`;
                const createdBook = {
                    id: newId,
                    book_key: `book:${format}:${upHash}`,
                    content_hash: upHash,
                    format,
                    filename,
                    title: filename.replace(/\.[^.]+$/, ''),
                    author: 'Alice',
                    description: '',
                    page_count: null,
                    size: fileBytes.byteLength,
                    has_cover: false,
                    cover_mime: '',
                    tags: [],
                    visibility: targetLib.visibility,
                    owner_id: 'uid_alice',
                    library_ids: [libraryId],
                    can_edit: true,
                    can_delete: true,
                    uploaded_at: Date.now(),
                    updated_at: Date.now(),
                };
                books.push(createdBook);
                bookContents.set(newId, fileBytes);
                targetLib.book_count += 1;
                targetLib.used_bytes += fileBytes.byteLength;
                res.writeHead(201, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(createdBook));
                return;
            }

            if (url.pathname === '/protocol/v1/books') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        items: books,
                        total: books.length,
                        page: 1,
                        page_size: 200,
                        catalog_version: `0:${books.length}`,
                        public_catalog_seq: 0,
                        user_catalog_seq: books.length,
                        tags: ['notes'],
                    }),
                );
                return;
            }

            if (url.pathname.startsWith('/protocol/v1/books/') && url.pathname.endsWith('/content')) {
                const reqId = decodeURIComponent(
                    url.pathname.slice('/protocol/v1/books/'.length, -'/content'.length),
                );
                const payload = bookContents.get(reqId);
                if (payload) {
                    res.writeHead(200, {
                        'Content-Type': 'text/plain; charset=utf-8',
                        'Content-Length': String(payload.byteLength),
                    });
                    res.end(payload);
                    return;
                }
            }

            if (url.pathname === '/protocol/v1/sync' && req.method === 'POST') {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                syncCalls.push(body.since_seq);
                if (body.since_seq === 0) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            head_seq: 5,
                            has_more: true,
                            catalog_version: '0:1',
                            public_catalog_seq: 0,
                            user_catalog_seq: 1,
                            server_time: Date.now(),
                            deltas: {
                                collections: [
                                    {
                                        id: 'col_synced_1',
                                        name: 'Synced Page 1',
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
                    );
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        head_seq: 10,
                        has_more: false,
                        catalog_version: '0:1',
                        public_catalog_seq: 0,
                        user_catalog_seq: 1,
                        server_time: Date.now(),
                        deltas: {
                            collections: [
                                {
                                    id: 'col_synced_2',
                                    name: 'Synced Page 2',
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
                );
                return;
            }

            res.writeHead(404);
            res.end();
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            baseUrl = `http://127.0.0.1:${addr.port}`;
            resolve({ server, url: baseUrl, book, syncCalls, uploadedRequests, mockLibraries });
        });
    });
}

function startMockSplitAuthVaultServer() {
    const samplePub = Buffer.from('# Split Public Book\n\nAnonymous public bookstore volume.\n');
    const pubHash = sha256Hex(samplePub);
    const pubBook = {
        id: 'split_pub_01',
        book_key: `book:md:${pubHash}`,
        content_hash: pubHash,
        format: 'md',
        filename: 'split-public.md',
        title: 'Split Public Book',
        author: 'Open Vault',
        description: 'Anonymous public book',
        page_count: null,
        size: samplePub.byteLength,
        has_cover: false,
        cover_mime: '',
        tags: ['public'],
        visibility: 'public',
        owner_id: 'system_public',
        can_edit: false,
        can_delete: false,
        uploaded_at: 1_700_000_200_000,
        updated_at: 1_700_000_200_000,
    };

    return new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            setCors(res, req);
            if (req.method === 'OPTIONS') {
                res.writeHead(204);
                res.end();
                return;
            }
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const authHeader = req.headers.authorization || '';

            if (url.pathname === '/protocol/v1/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        ok: true,
                        server_name: 'Mock Split OmniVault',
                        software: 'omnivault',
                        version: '1.3.0',
                        server_time: Date.now(),
                        capabilities: ['catalog.read', 'catalog.write.private', 'sync.state'],
                    }),
                );
                return;
            }

            if (url.pathname === '/.well-known/omnireader') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        protocol: 'omnireader-library',
                        protocol_version: 1,
                        server: {
                            name: 'Mock Split OmniVault',
                            software: 'omnivault',
                            version: '1.3.0',
                            admin_console_url: null,
                        },
                        api_base: '/protocol/v1',
                        limits: { max_upload_bytes: 50_000_000, supported_formats: ['txt', 'md', 'epub', 'pdf'] },
                        capabilities: ['catalog.read', 'sync.state'],
                        auth: [
                            { type: 'none', scope: 'public_catalog', label: 'Public Bookstore (Read-Only)' },
                            {
                                type: 'pairing_token',
                                scope: 'catalog',
                                label: 'Private Bookstore',
                                pair_url: '/protocol/v1/auth/sessions',
                            },
                            {
                                type: 'pairing_token',
                                scope: 'sync',
                                label: 'Reading State Sync',
                                pair_url: '/protocol/v1/auth/sessions',
                            },
                        ],
                    }),
                );
                return;
            }

            if (url.pathname === '/protocol/v1/auth/sessions' && req.method === 'POST') {
                if (authHeader === 'Bearer split_sync_pass') {
                    res.writeHead(201, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            session_id: 'sess_sync_1',
                            session_token: 'ov2_sync_tok_1',
                            scope: 'sync',
                            device_name: 'Test Device',
                            platform: 'web',
                            created_at: Date.now(),
                        }),
                    );
                    return;
                }
                if (authHeader === 'Bearer split_cat_pass') {
                    res.writeHead(201, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            session_id: 'sess_cat_1',
                            session_token: 'ov2_cat_tok_1',
                            scope: 'catalog',
                            device_name: 'Test Device',
                            platform: 'web',
                            created_at: Date.now(),
                        }),
                    );
                    return;
                }
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Invalid secret' } }));
                return;
            }

            if (url.pathname === '/protocol/v1/auth/me') {
                if (!authHeader) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            user: { id: 'public_guest', email: null, name: 'Public Reader' },
                            role: 'guest',
                            permissions: ['books:read'],
                            granted_capabilities: ['catalog.read'],
                            auth_mode: 'public_catalog',
                            auth_scope: 'public_catalog',
                            session_id: null,
                        }),
                    );
                    return;
                }
                if (authHeader === 'Bearer ov2_sync_tok_1') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            user: { id: 'local_owner', email: null, name: 'Vault Owner' },
                            role: 'member',
                            permissions: ['sync:rw'],
                            granted_capabilities: ['sync.state'],
                            auth_mode: 'device_session',
                            auth_scope: 'sync',
                            session_id: 'sess_sync_1',
                        }),
                    );
                    return;
                }
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Unauthorized' } }));
                return;
            }

            if (url.pathname === '/protocol/v1/books') {
                if (authHeader === 'Bearer ov2_sync_tok_1') {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 'forbidden', message: 'Sync token cannot read books' } }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        items: [pubBook],
                        total: 1,
                        page: 1,
                        page_size: 200,
                        catalog_version: '1:0',
                        public_catalog_seq: 1,
                        user_catalog_seq: 0,
                        tags: ['public'],
                    }),
                );
                return;
            }

            if (url.pathname === '/protocol/v1/sync' && req.method === 'POST') {
                if (authHeader !== 'Bearer ov2_sync_tok_1') {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 'forbidden', message: 'Sync required' } }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        head_seq: 1,
                        has_more: false,
                        catalog_version: '1:0',
                        public_catalog_seq: 1,
                        user_catalog_seq: 0,
                        server_time: Date.now(),
                        deltas: {
                            collections: [],
                            book_states: [],
                            reading_progress: [],
                            annotations: [],
                            reading_sessions: [],
                            preferences: null,
                        },
                    }),
                );
                return;
            }

            res.writeHead(404);
            res.end();
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ server, url: `http://127.0.0.1:${addr.port}`, pubBook });
        });
    });
}

async function run() {
    const spa = await startStaticSpaServer(DIST_DIR);
    const pubMock = await startMockPublicCatalogServer();
    const oauthMock = await startMockOAuthOblpServer();
    const splitMock = await startMockSplitAuthVaultServer();
    const executablePath = resolveChromiumExecutable();
    const browser = await chromium.launch({ headless: true, executablePath });

    try {
        const context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
        page.on('console', msg => {
            if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
        });

        // 1. Pure offline standalone mode (zero remote sources)
        await page.goto(spa.url, { waitUntil: 'networkidle' });
        await page.getByTestId('desk-view').waitFor();
        // Library tab MUST be hidden when no backend source is connected
        assert.equal(await page.getByTestId('nav-tab-library').count(), 0, 'Online Library tab must be hidden offline');
        assert.equal(await page.locator('select').count(), 0, 'No native <select> elements should render');

        await page.getByTestId('open-import-btn').click();
        await page.getByTestId('import-modal').waitFor();
        const [chooser] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.getByTestId('import-choose-files-btn').click(),
        ]);
        const makeFiller = (label, count) =>
            Array.from(
                { length: count },
                (_, i) =>
                    `${label} 第 ${i + 1} 段：清晨的阳光穿过竹帘洒在书桌上，纸页微微泛着温润的木香，字句在眼底安静铺展，翻页流畅不跳回。`,
            ).join('\n\n');

        await chooser.setFiles([
            {
                name: 'offline-journal.txt',
                mimeType: 'text/plain',
                buffer: Buffer.from(
                    [
                        '第1章 离线开篇',
                        '',
                        'OmniReader works completely offline without any server.',
                        '',
                        '繁體中文測試：臺灣香港圖書館閱讀器與豎排測試。',
                        '',
                        makeFiller('第一章正文', 16),
                        '',
                        '第2章 跨章不回弹',
                        '',
                        makeFiller('第二章正文', 16),
                        '',
                        '第3章 终章验证',
                        '',
                        makeFiller('第三章正文', 6),
                        '',
                    ].join('\n'),
                ),
            },
        ]);
        await page.getByTestId('import-modal').waitFor({ state: 'hidden' });

        // Open offline book in reader, verify default Simplified conversion, decluttered chrome (no fullscreen button),
        // persistent status bar, ZERO-REFLOW center-tap toggle, SINGLE chapter heading, and anti-jump-back chapter switching
        await page.getByTestId('desk-resume-btn').click();
        await page.getByTestId('reader-workspace').waitFor();
        await page.getByText('OmniReader works completely offline').waitFor();
        // Default paginationMode is horizontal swipe paging
        await page.getByTestId('paginated-viewport').waitFor();
        // No fullscreen button or floating controls pill
        assert.equal(await page.getByTestId('reader-btn-immersive').count(), 0);
        assert.equal(await page.getByTestId('reader-show-controls-btn').count(), 0);
        // Single deduplicated chapter heading (never duplicated inside body paragraphs!)
        const txtContentText = (await page.getByTestId('txt-reader-content').textContent()) ?? '';
        assert.equal(
            txtContentText.split('第1章 离线开篇').length - 1,
            1,
            'Chapter heading must appear exactly once in rendered TXT chapter',
        );
        // Dual top & bottom info bars render simultaneously by default (book title + chapter on top; progress + clock on bottom)
        await page.getByTestId('reader-top-info-bar').waitFor();
        await page.getByTestId('reader-bottom-info-bar').waitFor();
        await page.getByTestId('reader-status-book').waitFor();
        const clockTxt = (await page.getByTestId('reader-status-clock').textContent())?.trim() ?? '';
        assert.match(clockTxt, /^\d{2}:\d{2}$/);
        // Default textScript='zh-Hans' converts Traditional Chinese book content to Simplified automatically
        await page.getByText('图书馆阅读器').waitFor();
        assert.equal(
            await page.getByTestId('txt-reader-content').getAttribute('data-writing-direction'),
            'horizontal',
        );

        // Center tap toggles immersive mode on and back off WITH ZERO LAYOUT SHIFT
        const vpBoxBefore = await page.getByTestId('paginated-viewport').boundingBox();
        assert.ok(vpBoxBefore);
        await page.mouse.click(
            vpBoxBefore.x + vpBoxBefore.width * 0.5,
            vpBoxBefore.y + vpBoxBefore.height * 0.5,
        );
        await page.waitForFunction(
            () =>
                document
                    .querySelector('[data-testid="reader-workspace"]')
                    ?.getAttribute('data-immersive') === 'true',
        );
        await page.waitForTimeout(260);
        const vpBoxZen = await page.getByTestId('paginated-viewport').boundingBox();
        assert.ok(vpBoxZen);
        assert.ok(
            Math.abs(vpBoxBefore.height - vpBoxZen.height) <= 1,
            `Reader viewport height must not shift when toggling chrome: before=${vpBoxBefore.height}, zen=${vpBoxZen.height}`,
        );
        // Both top and bottom info bars stay visible in immersive mode
        await page.getByTestId('reader-top-info-bar').waitFor({ state: 'visible' });
        await page.getByTestId('reader-bottom-info-bar').waitFor({ state: 'visible' });
        await page.mouse.click(
            vpBoxZen.x + vpBoxZen.width * 0.5,
            vpBoxZen.y + vpBoxZen.height * 0.5,
        );
        await page.waitForFunction(
            () =>
                document
                    .querySelector('[data-testid="reader-workspace"]')
                    ?.getAttribute('data-immersive') === 'false',
        );

        // Chapter switching regression (Paginated mode): page through Chapter 1 into Chapter 2 and verify NO jump-back!
        let reachedCh2Paginated = false;
        for (let step = 0; step < 30; step++) {
            const chLabel = (await page.getByTestId('reader-status-chapter').textContent()) ?? '';
            if (chLabel.includes('第2章')) {
                reachedCh2Paginated = true;
                break;
            }
            await page.getByTestId('reader-footer-next').click();
            await page.waitForTimeout(80);
        }
        assert.ok(reachedCh2Paginated, 'Paginated next-page must smoothly enter Chapter 2');
        await page.waitForTimeout(450);
        assert.match(
            (await page.getByTestId('reader-status-chapter').textContent()) ?? '',
            /第2章/,
            'Paginated Chapter 2 must NEVER jump back to Chapter 1 after settling',
        );

        // Add a bookmark at current reading position
        await page.getByTestId('reader-add-bookmark-btn').click();

        // Modular split Theme toolbar button opens Reading Settings directly on Themes tab!
        await page.getByTestId('reader-btn-theme').click();
        await page.getByTestId('typography-sheet').waitFor();
        await page.getByTestId('typo-themes-panel').waitFor();
        // Verify zero native <input type="color"> (uses Canvas RGB Color Wheel!)
        assert.equal(
            await page.locator('input[type="color"]').count(),
            0,
            'Custom color picker must use RGB Color Wheel, not native <input type="color">',
        );
        await page.getByTestId('reader-theme-sage').click();
        // Switch to Custom RGB mode (strictly mutually exclusive with preset grid!)
        await page.getByTestId('color-mode-switcher').getByRole('radio', { name: /自定义|Custom/ }).click();
        assert.equal(
            await page.getByTestId('preset-themes-grid').count(),
            0,
            'Preset theme grid must hide when Custom RGB mode is active',
        );
        await page.getByTestId('rgb-color-wheel-canvas').waitFor();
        await page.getByTestId('rgb-color-wheel-hex').fill('#1E242B');
        await page.waitForTimeout(100);
        // Switch back to Presets -> applies preset while remembering tuned custom hex
        await page.getByTestId('color-mode-switcher').getByRole('radio', { name: /预设|Preset/ }).click();
        await page.getByTestId('preset-themes-grid').waitFor();
        await page.getByTestId('reader-theme-paper').click();
        // Switch back to Custom RGB -> remembered #1E242B!
        await page.getByTestId('color-mode-switcher').getByRole('radio', { name: /自定义|Custom/ }).click();
        assert.equal(
            (await page.getByTestId('rgb-color-wheel-hex').inputValue()).toUpperCase(),
            '#1E242B',
            'Custom RGB mode must remember previously tuned custom hex color',
        );
        await page.getByTestId('color-mode-switcher').getByRole('radio', { name: /预设|Preset/ }).click();
        await page.getByTestId('reader-theme-paper').click();

        // Warm Eye-Care filter must NOT use broken mix-blend-mode: multiply
        await page.getByTestId('toggle-eye-care').click();
        await page.getByTestId('reader-eyecare-overlay').waitFor();
        const eyeCareBlend = await page.evaluate(() => {
            const el = document.querySelector('[data-testid="reader-eyecare-overlay"]');
            return el ? getComputedStyle(el).mixBlendMode : '';
        });
        assert.equal(
            eyeCareBlend,
            'normal',
            'Warm eye-care overlay must use normal alpha blend so it visibly warms dark & EPUB modes',
        );
        await page.getByTestId('toggle-eye-care').click();

        // Switch to Tab 1 (Layout): verify presets, collapsible Advanced Mode, wide double-col toggle, script & vertical mode
        const typoSheet = page.getByTestId('typography-sheet');
        await typoSheet.getByRole('radio', { name: /排版|Layout/ }).click();
        assert.equal(await page.locator('select').count(), 0, 'Reading Settings must use custom Select only');
        await page.getByTestId('typo-presets-card').waitFor();
        await page.getByTestId('toggle-wide-double-column').waitFor();
        assert.equal(await page.getByTestId('typo-advanced-panel').count(), 0, 'Advanced panel must start collapsed');
        await page.getByTestId('typo-advanced-toggle').click();
        await page.getByTestId('typo-advanced-panel').waitFor();
        await page.getByTestId('typo-advanced-toggle').click();

        // Test 3-tier quick presets
        await page.getByTestId('preset-line-height').getByRole('radio', { name: /宽松|Relaxed/ }).click();
        await page.getByTestId('preset-line-height').getByRole('radio', { name: /适中|Standard/ }).click();
        await page.getByTestId('preset-paragraph-spacing').getByRole('radio', { name: /紧凑|Compact/ }).click();
        await page.getByTestId('preset-paragraph-spacing').getByRole('radio', { name: /适中|Standard/ }).click();

        // Test Infinite Scroll anti-jump-back across chapters!
        await typoSheet.getByRole('radio', { name: /上下滚动|Scroll/ }).click();
        await page.keyboard.press('Escape');
        await page.getByTestId('typography-sheet').waitFor({ state: 'hidden' });
        await page.getByTestId('txt-scroll-container').waitFor();
        // Scroll from Chapter 2 down into Chapter 3 and verify NO snap-back!
        await page.evaluate(() => {
            const sc = document.querySelector('[data-testid="txt-scroll-container"]');
            if (sc) sc.scrollTop = sc.scrollHeight;
        });
        await page.waitForTimeout(350);
        await page.evaluate(() => {
            const sc = document.querySelector('[data-testid="txt-scroll-container"]');
            if (sc) sc.scrollTop = sc.scrollHeight;
        });
        await page.waitForTimeout(500);
        const scrollChLabel = (await page.getByTestId('reader-status-chapter').textContent()) ?? '';
        assert.match(
            scrollChLabel,
            /第3章/,
            `Infinite scroll must advance to Chapter 3 without snapping back (got "${scrollChLabel}")`,
        );

        // Open Settings via renamed mandatory Settings button & switch back to Paginated
        await page.getByTestId('reader-btn-settings').click();
        await page.getByTestId('typography-sheet').waitFor();
        await typoSheet.getByRole('radio', { name: /左右翻页|Paginated/ }).click();
        // Return to Chapter 1 via LEFT FULL-HEIGHT SLIDE-OUT TOC drawer: verify docked left side, pinned header, unified "搜索" tab label, word count display, auto-close ON/OFF toggle, and NO jump-back pill
        await page.keyboard.press('Escape');
        await page.getByTestId('reader-btn-toc').click();
        await page.getByTestId('reader-drawer').waitFor();
        await page.waitForFunction(
            () => document.querySelector('[data-testid="reader-drawer"]')?.getAttribute('data-state') === 'open',
        );
        assert.equal(
            await page.getByTestId('reader-drawer').getAttribute('data-drawer-variant'),
            'docked',
            'ReaderDrawer must render as a full-height left docked slide-out panel',
        );
        assert.equal(
            await page.getByTestId('reader-drawer').getAttribute('data-drawer-side'),
            'left',
            'ReaderDrawer must render as a left-side panel',
        );
        await page.getByTestId('reader-drawer-pinned-top').waitFor();
        assert.equal(
            (await page.getByTestId('reader-drawer-tab-search').textContent())?.trim(),
            '搜索',
            'Search tab in reader drawer must be named uniformly as "搜索"',
        );
        const firstMetaText = (await page.getByTestId('toc-item-meta').first().textContent())?.trim() ?? '';
        assert.match(
            firstMetaText,
            /字|千字|万字|词|w|ch/,
            `TOC chapter right-side metadata should display word count by default (got "${firstMetaText}")`,
        );
        // Filter TOC chapters inside pinned top bar
        await page.getByTestId('toc-filter-input').fill('第1章');
        assert.equal(await page.getByTestId('reader-drawer').getByText('第2章 跨章不回弹').count(), 0);
        await page.getByTestId('toc-filter-input').fill('');
        // Toggle TOC sort direction (Desc -> Asc)
        await page.getByTestId('toc-sort-toggle').click();
        await page.getByTestId('toc-sort-toggle').click();
        // Default tocAutoClose=true: clicking a chapter jumps AND smoothly closes the drawer without jump-back pill!
        await page.getByTestId('reader-drawer').getByText('第1章 离线开篇').click();
        await page.getByTestId('reader-drawer').waitFor({ state: 'hidden' });
        assert.equal(
            await page.getByTestId('jump-back-pill').count(),
            0,
            'Return-to-previous-location jump-back pill must not be rendered',
        );
        // Verify disabling tocAutoClose + switching tocMetaDisplay in in-reader Reading Settings works live
        await page.getByTestId('reader-btn-settings').click();
        await page.getByTestId('typography-sheet').waitFor();
        await typoSheet.getByRole('radio', { name: /屏幕|Screen/ }).click();
        await page.getByTestId('toggle-toc-auto-close').click();
        await page.getByTestId('select-toc-meta-display').click();
        await page.getByRole('option', { name: /字数 \+ 百分比|Word Count \+ Percentage/ }).click();
        await page.keyboard.press('Escape');
        await page.getByTestId('typography-sheet').waitFor({ state: 'hidden' });

        await page.getByTestId('reader-btn-toc').click();
        await page.getByTestId('reader-drawer').waitFor();
        const combinedMeta = (await page.getByTestId('toc-item-meta').first().textContent())?.trim() ?? '';
        assert.match(combinedMeta, /%$/, `Combined TOC meta mode must include percentage (got "${combinedMeta}")`);
        await page.getByTestId('reader-drawer').getByText('第1章 离线开篇').click();
        await page.waitForTimeout(150);
        assert.equal(
            await page.getByTestId('reader-drawer').isVisible(),
            true,
            'TOC drawer must stay open when tocAutoClose is disabled in settings',
        );
        await page.getByTestId('drawer-close-btn').click();
        await page.getByTestId('reader-drawer').waitFor({ state: 'hidden' });

        // Restore tocAutoClose=true and tocMetaDisplay=wordCount
        await page.getByTestId('reader-btn-settings').click();
        await page.getByTestId('typography-sheet').waitFor();
        await typoSheet.getByRole('radio', { name: /屏幕|Screen/ }).click();
        await page.getByTestId('toggle-toc-auto-close').click();
        await page.getByTestId('select-toc-meta-display').click();
        await page.getByRole('option', { name: /章字数|Word \/ Char Count/ }).click();
        await typoSheet.getByRole('radio', { name: /排版|Layout/ }).click();
        await page.getByTestId('typo-script-section').getByRole('radio', { name: /繁体|Traditional/ }).click();
        await page.getByText('圖書館閱讀器').waitFor();
        // Verify renamed "竖排模式" (never "港澳台竖排")
        await page.getByTestId('typo-direction-section').getByRole('radio', { name: /竖排模式|Vertical/ }).click();
        assert.equal(
            await page.getByTestId('txt-reader-content').getAttribute('data-writing-direction'),
            'vertical-rl',
        );
        // Animation switcher on Tab 1
        await page.getByTestId('typo-animation-section').getByRole('radio', { name: /仿真|Page Curl/ }).click();
        await page.getByTestId('typo-animation-section').getByRole('radio', { name: /平推|Slide/ }).click();
        // Reset back to defaults on Tab 1
        await page.getByTestId('typo-direction-section').getByRole('radio', { name: /横排模式|Horizontal/ }).click();
        await page.getByTestId('typo-script-section').getByRole('radio', { name: /简体|Simplified/ }).click();

        // Tab 3: Screen & Interaction (Dual Top/Bottom Info Bars, 6 customizable slots, Left/Right-Hand tap presets, system bar defaults OFF)
        await typoSheet.getByRole('radio', { name: /屏幕|Screen/ }).click();
        await page.getByTestId('typo-status-bar-section').waitFor();
        assert.equal(
            await page.getByTestId('toggle-system-status-bar').isChecked(),
            false,
            'System status bar toggle must default to OFF (Zen mode only)',
        );
        // Test Dual Top & Bottom Info Bars toggles and customizable Left/Center/Right slots
        await page.getByTestId('info-bar-config-top').waitFor();
        await page.getByTestId('info-bar-config-bottom').waitFor();
        await page.getByTestId('toggle-top-info-bar').click();
        assert.equal(await page.getByTestId('reader-top-info-bar').count(), 0);
        await page.getByTestId('reader-bottom-info-bar').waitFor({ state: 'visible' });
        await page.getByTestId('toggle-top-info-bar').click();
        await page.getByTestId('reader-top-info-bar').waitFor({ state: 'visible' });
        // Customize top center slot via custom Select
        await page.getByTestId('slot-top-center').click();
        await page.getByRole('option', { name: /整书进度|Book Progress/ }).click();
        await page
            .getByTestId('reader-top-info-bar')
            .getByTestId('reader-status-book-progress')
            .waitFor();
        await page.getByTestId('slot-top-center').click();
        await page.getByRole('option', { name: /留空|Empty|None/ }).click();

        // Test 3-Zone Tap Ratio visual editor & Left-Hand / Right-Hand presets
        await page.getByTestId('tap-zone-editor').waitFor();
        await page.getByTestId('tap-zone-preset-lefthand').click();
        assert.equal(await page.getByTestId('tap-zone-left-slider').inputValue(), '50');
        assert.equal(await page.getByTestId('tap-zone-right-slider').inputValue(), '20');
        await page.getByTestId('tap-zone-preset-righthand').click();
        assert.equal(await page.getByTestId('tap-zone-left-slider').inputValue(), '20');
        assert.equal(await page.getByTestId('tap-zone-right-slider').inputValue(), '50');
        await page.getByTestId('tap-zone-preset-balanced').click();

        // Tab 4: Reader Toolbar customizer — mandatory Settings entry cannot be hidden + hideable bottom progress scrubber!
        await typoSheet.getByRole('radio', { name: /工具栏|Toolbar/ }).click();
        await page.getByTestId('reader-toolbar-customizer').waitFor();
        await page.getByTestId('toolbar-pinned-settings').waitFor();
        assert.equal(
            await page.getByTestId('toolbar-hide-settings').count(),
            0,
            'Mandatory Settings toolbar entry must not have a Hide button',
        );
        // Toggle bottom progress scrubber off and back on
        await page.getByTestId('reader-progress-bar-row').waitFor({ state: 'visible' });
        await page.getByTestId('toggle-toolbar-progress-bar').click();
        assert.equal(
            await page.getByTestId('reader-progress-bar-row').count(),
            0,
            'Bottom progress scrubber row must hide when showProgressBar is disabled',
        );
        await page.getByTestId('toggle-toolbar-progress-bar').click();
        await page.getByTestId('reader-progress-bar-row').waitFor({ state: 'visible' });

        await page.getByTestId('toolbar-hide-shortcuts').click();
        assert.equal(await page.getByTestId('reader-btn-shortcuts').count(), 0);
        await page.getByTestId('toolbar-reset-btn').click();
        await page.getByTestId('reader-btn-shortcuts').waitFor();

        // Switch back to Tab 1 before closing
        await typoSheet.getByRole('radio', { name: /排版|Layout/ }).click();
        await page.keyboard.press('Escape');
        await page.getByTestId('typography-sheet').waitFor({ state: 'hidden' });

        // Open keyboard shortcuts dialog via button & dismiss via Escape
        await page.getByTestId('reader-btn-shortcuts').click();
        await page.getByTestId('shortcuts-modal').waitFor({ state: 'visible' });
        await page.keyboard.press('Escape');
        await page.getByTestId('shortcuts-modal').waitFor({ state: 'hidden' });

        await page.getByTestId('reader-exit-btn').click();
        await page.getByTestId('desk-view').waitFor();

        // Verify unified Notes & Bookmarks hub: filter to Bookmarks and edit bookmark label
        await page.getByTestId('nav-tab-notes').click();
        await page.getByTestId('notes-hub-view').waitFor();
        await page.getByTestId('notes-kind-tabs').getByRole('radio', { name: /书签|Bookmarks/ }).click();
        const bmCard = page.locator('[data-annotation-kind="bookmark"]').first();
        await bmCard.waitFor();
        await bmCard.locator('[data-testid^="note-edit-"]').click();
        await bmCard.locator('[data-testid^="note-editor-"]').fill('重要开篇书签');
        await bmCard.locator('[data-testid^="note-save-"]').click();
        await page.getByText('重要开篇书签').waitFor();
        await page.getByTestId('notes-preview-md').click();
        const preview = page.getByTestId('notes-preview-dialog');
        await preview.locator('article').getByText('重要开篇书签', { exact: true }).waitFor();
        assert.match(await preview.locator('article h2').first().innerText(), /Bookmark/);
        assert.equal(await preview.locator('[data-tools]:visible').count(), 0);
        const notesViewport = page.viewportSize();
        await page.setViewportSize({ width: 360, height: 740 });
        const exportPreview = preview.getByTestId('notes-preview-export');
        // A normal click retries until a covering notification expires. Check the first hit directly.
        assert.ok(await exportPreview.evaluate(button => {
            const rect = button.getBoundingClientRect();
            const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return rect.bottom < window.innerHeight / 2 && button.contains(target);
        }), 'Preview export must be reachable above mobile notifications');
        const [notesDownload] = await Promise.all([page.waitForEvent('download'), exportPreview.click()]);
        assert.equal(notesDownload.suggestedFilename(), 'omnireader-notes.md');
        assert.match(await fs.readFile(await notesDownload.path(), 'utf8'), /重要开篇书签/);
        await page.setViewportSize(notesViewport);
        await page.keyboard.press('Escape');
        await preview.waitFor({ state: 'hidden' });
        assert.equal(await page.getByTestId('notes-preview-md').evaluate(el => el === document.activeElement), true);
        await page.getByTestId('nav-tab-desk').click();

        // 2. Mount Mock Public Read-Only OBLP Source (Bearer token) in Redesigned Categorized Settings Page
        await page.getByTestId('open-settings-btn').click();
        await page.getByTestId('settings-modal').waitFor();
        await page.getByTestId('settings-shelf-columns').waitFor();
        await page.getByTestId('settings-tab-sources').click();
        assert.equal(
            await page.getByTestId('source-url-input').inputValue(),
            '',
            'Default book source URL input must be empty when VITE_DEFAULT_SOURCE_URL is unset',
        );
        await page.getByTestId('source-url-input').fill(pubMock.url);
        await page.getByTestId('source-discover-btn').click();
        await page.getByTestId('source-discovered-panel').waitFor();
        await page.getByTestId('source-bearer-token').fill('pat_public_reader');
        await page.getByTestId('source-connect-btn').click();
        await page.getByText('Mock Public Archive').first().waitFor();

        // Close settings via Back button: Online Library tab MUST now appear, while untouched remote book stays out of Shelf!
        await page.getByTestId('settings-back-btn').click();
        await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });
        await page.getByTestId('nav-tab-library').waitFor();
        await page.getByTestId('nav-tab-shelf').click();
        assert.equal(
            await page.getByTestId(`shelf-book-${pubMock.book.book_key}`).count(),
            0,
            'Untouched remote catalog books must not clutter personal Shelf until added or read',
        );

        // Import local PDF -> opens without blocking on cover, follows active theme, toggles original/theme mode,
        // and verifies desktop right-click context menu status update + local deletion
        await page.getByTestId('open-import-btn').click();
        await page.getByTestId('import-modal').waitFor();
        const [pdfChooser] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.getByTestId('import-choose-files-btn').click(),
        ]);
        await pdfChooser.setFiles([
            {
                name: 'theme-check.pdf',
                mimeType: 'application/pdf',
                buffer: pdfFixture(),
            },
        ]);
        await page.getByTestId('import-modal').waitFor({ state: 'hidden' });
        const pdfCard = page
            .locator('[data-testid^="shelf-book-book:"]', { hasText: 'theme-check' })
            .first();
        await pdfCard.waitFor();
        await pdfCard.locator('button').first().click();
        await page.getByTestId('reader-workspace').waitFor();
        await page.getByTestId('pdf-theme-toggle').waitFor();
        assert.equal(
            await page.getByTestId('pdf-theme-toggle').getAttribute('aria-pressed'),
            'true',
            'PDF pages must follow active reader theme by default',
        );
        await page.getByTestId('pdf-theme-toggle').click();
        assert.equal(
            await page.getByTestId('pdf-theme-toggle').getAttribute('aria-pressed'),
            'false',
            'PDF theme toggle must switch to original white paper mode',
        );
        await page.getByTestId('pdf-theme-toggle').click();
        assert.equal(
            await page.getByTestId('pdf-theme-toggle').getAttribute('aria-pressed'),
            'true',
        );
        await page.getByTestId('reader-exit-btn').click();

        // Desktop right-click context menu -> mark finished, then delete temporary PDF via ConfirmDialog
        await pdfCard.click({ button: 'right' });
        await page.getByTestId('book-context-menu').waitFor();
        await page.getByTestId('ctx-action-status-finished').click();
        await page.getByTestId('book-context-menu').waitFor({ state: 'hidden' });
        await pdfCard.click({ button: 'right' });
        await page.getByTestId('book-context-menu').waitFor();
        await page.getByTestId('ctx-action-delete').click();
        await page.getByTestId('book-context-menu').waitFor({ state: 'hidden' });
        await page.getByTestId('confirm-dialog-submit').click();
        await pdfCard.waitFor({ state: 'hidden' });
        // Verify Shelf 2/3/4 column density switcher
        assert.equal(
            await page.getByTestId('shelf-book-grid').getAttribute('data-shelf-columns'),
            '3',
        );
        await page.getByTestId('shelf-cols-4').click();
        assert.equal(
            await page.getByTestId('shelf-book-grid').getAttribute('data-shelf-columns'),
            '4',
        );
        await page.getByTestId('shelf-cols-2').click();
        assert.equal(
            await page.getByTestId('shelf-book-grid').getAttribute('data-shelf-columns'),
            '2',
        );
        await page.getByTestId('shelf-cols-3').click();
        assert.equal(
            await page.getByTestId('shelf-book-grid').getAttribute('data-shelf-columns'),
            '3',
        );

        // Open Online Library, verify Upload button is HIDDEN for read-only source, inspect read-only public book, and open it
        await page.getByTestId('nav-tab-library').click();
        await page.getByTestId('library-catalog-view').waitFor();
        assert.equal(
            await page.getByTestId('library-upload-btn').count(),
            0,
            'Library upload button must remain hidden when no connected source has a writable library',
        );
        await page.getByTestId(`library-book-${pubMock.book.book_key}`).waitFor();
        await page.getByTestId(`library-detail-${pubMock.book.book_key}`).click();
        await page.getByTestId('detail-readonly-notice').waitFor();
        assert.equal(await page.getByTestId('detail-delete-btn').count(), 0, 'Read-only uncached public book must not show delete button');
        await page.getByTestId('detail-open-book').click();
        await page.getByText('read-only public library book served over OBLP v1').waitFor();
        await page.getByTestId('reader-exit-btn').click();

        // 3. Mount Mock OAuth2 PKCE + Sync OBLP Source (full browser redirect roundtrip!)
        await page.getByTestId('open-settings-btn').click();
        await page.getByTestId('settings-tab-sources').click();
        await page.getByTestId('source-url-input').fill(oauthMock.url);
        await page.getByTestId('source-discover-btn').click();
        await page.getByTestId('source-discovered-panel').waitFor();
        assert.equal(
            await page.getByTestId('source-oauth-signup-btn').count(),
            0,
            'OmniReader must not render a separate signup button (keep Sign In only)',
        );

        // Click Sign In -> redirects to mock /oauth/authorize -> redirects back to /auth/callback -> finishes PKCE & sync!
        await Promise.all([
            page.waitForURL(u => u.origin === new URL(spa.url).origin && u.pathname === '/'),
            page.getByTestId('source-oauth-signin-btn').click(),
        ]);

        // Verify Bi-Directionally Linked Source & Sub-Library Dropdowns (书源 ↔ 书库), then add OAuth book to Shelf
        await page.getByTestId('nav-tab-library').click();
        await page.getByTestId('library-catalog-view').waitFor();
        await page.getByTestId('library-directory-selectors').waitFor();
        assert.equal(
            await page.getByTestId('library-source-select').getAttribute('data-select-value'),
            'all',
            'Source dropdown starts at all sources',
        );
        // Pick public sub-library directly while source='all' -> Source dropdown must auto-link to owning OAuth source!
        await page.waitForFunction(
            () => !document.querySelector('[data-testid="library-subdir-select"]')?.hasAttribute('disabled'),
        );
        await page.getByTestId('library-subdir-select').click();
        await page.getByRole('option', { name: /公开精选/ }).click();
        assert.notEqual(
            await page.getByTestId('library-source-select').getAttribute('data-select-value'),
            'all',
            'Selecting a sub-library from "all sources" must bi-directionally link Source dropdown to its owner source',
        );
        assert.equal(
            await page.getByTestId(`library-book-${oauthMock.book.book_key}`).count(),
            0,
            'Book in private sub-library must not appear when filtering by empty public sub-library',
        );
        // Switch sub-library dropdown to private sub-library -> OAuth book appears
        await page.getByTestId('library-subdir-select').click();
        await page.getByRole('option', { name: /私有研读库/ }).click();
        await page.getByTestId(`library-book-${oauthMock.book.book_key}`).waitFor();
        // Switch source dropdown back to all sources -> Sub-library dropdown must automatically reset to 'all'
        await page.getByTestId('library-source-select').click();
        await page.getByRole('option', { name: /全部书源|All Sources/ }).click();
        assert.equal(
            await page.getByTestId('library-subdir-select').getAttribute('data-select-value'),
            'all',
            'Switching Source dropdown must reset Sub-Library dropdown to all',
        );
        await page.getByTestId(`library-add-shelf-${oauthMock.book.book_key}`).click();

        // Mode B Per-Library Opt-In Upload UI verification in Library -> ImportModal
        await page.getByTestId('library-upload-btn').waitFor();
        await page.getByTestId('library-upload-btn').click();
        await page.getByTestId('import-modal').waitFor();
        await page.getByTestId('import-target-library').waitFor();
        assert.equal(
            await page.getByTestId('import-target-library').getAttribute('data-select-value'),
            'lib_study_priv',
            'ImportModal must select writable sub-library lib_study_priv',
        );
        assert.equal(
            await page.getByTestId('import-upload-visibility').count(),
            0,
            'Legacy visibility selector must be hidden for multi-library Mode B sources',
        );
        const quotaCaption = (await page.getByTestId('import-target-quota').textContent()) ?? '';
        assert.match(quotaCaption, /1\/100/, `ImportModal must display quota usage (got "${quotaCaption}")`);
        // Verify read-only sub-library (公开精选) is NOT listed in writable target dropdown
        await page.getByTestId('import-target-library').click();
        assert.equal(
            await page.getByRole('option', { name: /公开精选/ }).count(),
            0,
            'Read-only sub-library must not appear in ImportModal target library dropdown',
        );
        await page.getByRole('option', { name: /私有研读库/ }).click();
        await page.keyboard.press('Escape');
        await page.getByTestId('import-modal').waitFor({ state: 'hidden' });

        // Verify Shelf now has both shelved books & paginated sync collections from OAuth source
        await page.getByTestId('nav-tab-shelf').click();
        await page.getByTestId(`shelf-book-${oauthMock.book.book_key}`).waitFor();
        await page.getByText('Synced Page 1').first().waitFor();
        await page.getByText('Synced Page 2').first().waitFor();
        assert.ok(oauthMock.syncCalls.includes(0) && oauthMock.syncCalls.includes(5), 'Client must paginate through has_more=true');

        // Verify BookDetailDrawer Push-to-Sub-Library (Mode B) for local book offline-journal.txt
        const localOfflineCard = page.locator('[data-testid^="shelf-book-book:txt:"]').filter({ hasText: 'offline-journal' }).first();
        await localOfflineCard.locator('[data-testid^="shelf-detail-"]').click();
        await page.getByTestId('book-detail-drawer').waitFor();
        await page.getByTestId('detail-push-source-box').waitFor();
        assert.equal(
            await page.getByTestId('detail-push-library-select').getAttribute('data-select-value'),
            'lib_study_priv',
            'BookDetailDrawer must default to writable sub-library lib_study_priv',
        );
        assert.equal(
            await page.getByTestId('detail-push-visibility-select').count(),
            0,
            'BookDetailDrawer must hide legacy visibility selector for multi-library sources',
        );
        await page.getByTestId('detail-push-quota').waitFor();
        await page.getByTestId('detail-push-source-btn').click();
        await page.getByTestId('detail-push-source-box').waitFor({ state: 'detached' });
        assert.equal(oauthMock.uploadedRequests.length, 1, 'BookDetailDrawer push must upload once with library_id');
        assert.equal(oauthMock.uploadedRequests[0].libraryId, 'lib_study_priv');
        assert.equal(oauthMock.mockLibraries[1].book_count, 2);
        await page.getByTestId('drawer-close-btn').click();
        await page.getByTestId('book-detail-drawer').waitFor({ state: 'hidden' });

        // Verify custom <Select /> dropdown filters cleanly across mounted sources + local (zero native <select>)
        assert.equal(await page.locator('select').count(), 0, 'Shelf must not render native <select>');
        await page.getByTestId('shelf-source-filter').click();
        await page.getByRole('option', { name: /仅本地已缓存|Local Cached Only/ }).click();
        await page.getByTestId(`shelf-book-${pubMock.book.book_key}`).waitFor(); // cached earlier
        await page.getByTestId('shelf-source-filter').click();
        await page.getByRole('option', { name: /全部书源|All Sources/ }).click();

        // Verify all 4 categories in redesigned full-screen Settings Page + smooth transition data-state
        await page.getByTestId('open-settings-btn').click();
        await page.getByTestId('settings-modal').waitFor();
        await page.waitForFunction(
            () => document.querySelector('[data-testid="settings-modal"]')?.getAttribute('data-state') === 'open',
        );
        assert.equal(await page.locator('select').count(), 0, 'Settings Page must not render native <select>');
        await page.getByTestId('settings-general-appearance').waitFor();
        await page.getByTestId('settings-shelf-columns').waitFor();

        // Category: Reading
        await page.getByTestId('settings-tab-reading').click();
        await page.getByTestId('settings-reading-section').waitFor();
        await page.getByTestId('tap-zone-preset-lefthand').waitFor();
        await page.getByTestId('info-bar-config-top').waitFor();

        // Category 3: Online Bookstores (Separated from Reading Sync!) — verify NO admin console links + Public Bookstore mount
        await page.getByTestId('settings-tab-sources').click();
        assert.equal(
            await page.locator('[data-testid^="source-admin-link-"]').count(),
            0,
            'OmniReader client must NEVER render an Admin Console link on source cards',
        );
        await page.locator('[data-testid^="source-health-"]').first().waitFor();

        // Verify Self-Service Scoped Token Manager on signed-in OAuth source (mint ov2_* token + revoke!)
        const manageTokBtn = page.locator('[data-testid^="source-manage-tokens-"]').first();
        await manageTokBtn.click();
        await page.getByTestId('source-tokens-panel').waitFor();
        await page.getByTestId('self-token-device-input').fill('Spare E-Ink');
        await page.getByTestId('self-token-create-btn').click();
        await page.getByTestId('self-token-minted-value').waitFor();
        const selfMinted = (await page.getByTestId('self-token-minted-value').textContent()).trim();
        assert.ok(selfMinted.startsWith('ov2_'), `Expected self-minted ov2_ token, got ${selfMinted}`);
        await page.getByTestId('self-token-revoke-sess_mock_1').click();
        await page.getByTestId('confirm-dialog-submit').click();
        await page.getByTestId('self-token-row-sess_mock_1').waitFor({ state: 'detached' });
        await manageTokBtn.click();

        // Mount Split-Auth OmniVault Public Bookstore (no password) in Bookstores tab
        await page.getByTestId('source-url-input').fill(splitMock.url);
        await page.getByTestId('source-discover-btn').click();
        await page.getByTestId('source-discovered-panel').waitFor();
        await page.getByTestId('source-public-catalog-hint').waitFor();
        await page.getByTestId('source-connect-btn').click();
        await page.getByText('Mock Split OmniVault').first().waitFor();

        // Category 4: Dedicated Reading Sync tab (Separated from Bookstores!)
        await page.getByTestId('settings-tab-sync').click();
        await page.getByTestId('settings-sync-section').waitFor();
        // Discover the EXACT SAME URL inside Reading Sync tab -> auto-selects sync role, NO duplicate warning!
        await page.getByTestId('source-url-input').fill(splitMock.url);
        await page.getByTestId('source-discover-btn').click();
        await page.getByTestId('source-discovered-panel').waitFor();
        assert.equal(
            await page.getByTestId('duplicate-source-notice').count(),
            0,
            'Mounting Reading Sync on the same URL as Public Bookstore must be allowed',
        );
        await page.getByTestId('source-pairing-secret').fill('split_sync_pass');
        await page.getByTestId('source-connect-btn').click();
        await page.getByTestId('source-discovered-panel').waitFor({ state: 'hidden' });

        // Re-discovering same URL inside Reading Sync tab MUST warn duplicate
        await page.getByTestId('source-url-input').fill(splitMock.url);
        await page.getByTestId('source-discover-btn').click();
        await page.getByTestId('source-discovered-panel').waitFor();
        await page.getByTestId('duplicate-source-notice').waitFor();
        await page.getByTestId('source-discovered-panel').getByRole('button', { name: /取消|Cancel/ }).click();

        await page.getByTestId('settings-cloud-sync-section').waitFor();
        const cloudSyncText =
            (await page.getByTestId('settings-cloud-sync-section').textContent()) ?? '';
        assert.ok(
            !/坚果云|Jianguoyun|Nextcloud|Alist/i.test(cloudSyncText),
            `WebDAV UI must not show parenthetical provider lists (got "${cloudSyncText.slice(0, 120)}")`,
        );

        // Category: Data (Backup, Storage & About)
        await page.getByTestId('settings-tab-data').click();
        await page.getByTestId('settings-backup-section').waitFor();
        await page.getByTestId('settings-storage-section').waitFor();
        const aboutTxt = (await page.getByTestId('settings-about-section').textContent()) ?? '';
        const pkgVersion = JSON.parse(
            await fs.readFile(path.join(process.cwd(), 'package.json'), 'utf8'),
        ).version;
        assert.ok(
            aboutTxt.includes(`v${pkgVersion}`),
            `About section must display current app version v${pkgVersion} (got "${aboutTxt.slice(0, 120)}")`,
        );
        await page.keyboard.press('Escape');
        await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });

        // 4. Mobile 360x800 Viewport Zero-Overflow & Button Width Audit across every major screen
        const assertNoMobileOverflow = async (targetPage, label) => {
            const report = await targetPage.evaluate(() => {
                const vw = window.innerWidth;
                const docOverflow = document.documentElement.scrollWidth - vw;
                const offenders = [];
                for (const el of document.querySelectorAll('button, [role="radio"]')) {
                    const rect = el.getBoundingClientRect();
                    if (rect.width === 0 || rect.height === 0) continue;
                    const style = getComputedStyle(el);
                    if (style.visibility === 'hidden' || style.opacity === '0') continue;
                    if (rect.right > vw + 2 && !el.closest('[data-scroll-x="true"]')) {
                        offenders.push(
                            `right-overflow(${Math.round(rect.right)}>${vw}): "${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30)}"`,
                        );
                    }
                    const card = el.closest('[data-testid^="source-card-"], [data-testid^="note-card-"]');
                    if (card) {
                        const cardRect = card.getBoundingClientRect();
                        if (rect.right > cardRect.right + 1) {
                            offenders.push(
                                `card-border-overflow(${Math.round(rect.right)}>${Math.round(cardRect.right)}): "${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30)}"`,
                            );
                        }
                    }
                    if (el.scrollWidth > el.clientWidth + 2) {
                        offenders.push(
                            `text-x-overflow(${el.scrollWidth}>${el.clientWidth}): "${(el.textContent || '').trim().slice(0, 30)}"`,
                        );
                    }
                    if (el.scrollHeight > el.clientHeight + 2) {
                        offenders.push(
                            `text-y-overflow(${el.scrollHeight}>${el.clientHeight}): "${(el.textContent || '').trim().slice(0, 30)}"`,
                        );
                    }
                }
                for (const urlEl of document.querySelectorAll('[data-testid^="source-url-"]')) {
                    const urlRect = urlEl.getBoundingClientRect();
                    const card = urlEl.closest('[data-testid^="source-card-"]');
                    if (card && urlRect.width > 0) {
                        const cardRect = card.getBoundingClientRect();
                        if (urlRect.width < cardRect.width * 0.72) {
                            offenders.push(
                                `squeezed-source-url(${Math.round(urlRect.width)}<${Math.round(cardRect.width * 0.72)}): "${(urlEl.textContent || '').trim().slice(0, 30)}"`,
                            );
                        }
                    }
                }
                return { docOverflow, offenders };
            });
            assert.ok(
                report.docOverflow <= 1,
                `[${label}] Mobile horizontal page overflow: +${report.docOverflow}px`,
            );
            assert.deepEqual(
                report.offenders,
                [],
                `[${label}] Mobile button overflow detected:\n  ${report.offenders.join('\n  ')}`,
            );
        };

        await page.setViewportSize({ width: 360, height: 800 });
        await page.waitForTimeout(150);

        // Desk (3-col default & 4-col compact)
        await page.getByTestId('mobile-nav-desk').click();
        await page.getByTestId('desk-view').waitFor();
        await assertNoMobileOverflow(page, 'mobile-desk-3col');
        await page.getByTestId('desk-cols-4').click();
        await assertNoMobileOverflow(page, 'mobile-desk-4col');
        await page.getByTestId('desk-cols-3').click();

        // Import Modal
        await page.getByTestId('mobile-import-btn').click();
        await page.getByTestId('import-modal').waitFor();
        await assertNoMobileOverflow(page, 'mobile-import-modal');
        await page.keyboard.press('Escape');

        // Shelf (3-col & 4-col + mobile touch long-press ActionSheet)
        await page.getByTestId('mobile-nav-shelf').click();
        await page.getByTestId('shelf-view').waitFor();
        await assertNoMobileOverflow(page, 'mobile-shelf-3col');
        await page.locator('[data-testid^="shelf-book-book:"]').first().evaluate(el => {
            const rect = el.getBoundingClientRect();
            const touch = new Touch({
                identifier: 1,
                target: el,
                clientX: rect.left + rect.width / 2,
                clientY: rect.top + rect.height / 2,
                pageX: rect.left + rect.width / 2,
                pageY: rect.top + rect.height / 2,
            });
            el.dispatchEvent(
                new TouchEvent('touchstart', {
                    bubbles: true,
                    cancelable: true,
                    touches: [touch],
                    targetTouches: [touch],
                    changedTouches: [touch],
                }),
            );
        });
        await page.getByTestId('book-action-sheet').waitFor({ timeout: 2500 });
        await assertNoMobileOverflow(page, 'mobile-book-action-sheet');
        await page.getByTestId('book-action-sheet-cancel').click();
        await page.getByTestId('book-action-sheet').waitFor({ state: 'hidden' });
        await page.getByTestId('shelf-cols-4').click();
        await assertNoMobileOverflow(page, 'mobile-shelf-4col');
        await page.getByTestId('shelf-cols-3').click();

        // Online Library (5-item mobile nav when connected!)
        await page.getByTestId('mobile-nav-library').click();
        await page.getByTestId('library-catalog-view').waitFor();
        await assertNoMobileOverflow(page, 'mobile-library');

        // Notes & Bookmarks Hub
        await page.getByTestId('mobile-nav-notes').click();
        await page.getByTestId('notes-hub-view').waitFor();
        await assertNoMobileOverflow(page, 'mobile-notes-hub');

        // Stats
        await page.getByTestId('mobile-nav-stats').click();
        await page.getByTestId('stats-view').waitFor();
        await assertNoMobileOverflow(page, 'mobile-stats');

        // Redesigned Full-Screen Categorized Settings Page (all 5 categories!)
        await page.getByTestId('mobile-settings-btn').click();
        await page.getByTestId('settings-modal').waitFor();
        await page.waitForFunction(
            () => document.querySelector('[data-testid="settings-modal"]')?.getAttribute('data-state') === 'open',
        );
        await page.waitForTimeout(280);
        await assertNoMobileOverflow(page, 'mobile-settings-general');
        await page.getByTestId('settings-tab-reading').click();
        await assertNoMobileOverflow(page, 'mobile-settings-reading');
        await page.getByTestId('settings-tab-sources').click();
        await assertNoMobileOverflow(page, 'mobile-settings-sources');
        await page.getByTestId('settings-tab-sync').click();
        await assertNoMobileOverflow(page, 'mobile-settings-sync');
        await page.getByTestId('settings-tab-data').click();
        await assertNoMobileOverflow(page, 'mobile-settings-data');
        await page.getByTestId('settings-back-btn').click();
        await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });

        // Reader + Typography Sheet + Reader Drawer
        await page.getByTestId('mobile-nav-desk').click();
        await page.getByTestId('desk-resume-btn').click();
        await page.getByTestId('reader-workspace').waitFor();
        await assertNoMobileOverflow(page, 'mobile-reader');

        await page.getByTestId('reader-btn-settings').click();
        await page.getByTestId('typography-sheet').waitFor();
        await page.waitForFunction(
            () => document.querySelector('[data-testid="typography-sheet"]')?.getAttribute('data-state') === 'open',
        );
        await page.waitForTimeout(280);
        const mobileTypoSheet = page.getByTestId('typography-sheet');
        await assertNoMobileOverflow(page, 'mobile-typography-sheet-layout');
        await page.getByTestId('typo-advanced-toggle').click();
        await page.getByTestId('typo-advanced-panel').waitFor();
        await assertNoMobileOverflow(page, 'mobile-typography-sheet-advanced');
        await page.getByTestId('typo-advanced-toggle').click();
        await mobileTypoSheet.getByRole('radio', { name: /配色|Theme/ }).click();
        await assertNoMobileOverflow(page, 'mobile-typography-sheet-appearance');
        await page.getByTestId('color-mode-switcher').getByRole('radio', { name: /自定义|Custom/ }).click();
        await page.getByTestId('rgb-color-wheel').waitFor();
        await assertNoMobileOverflow(page, 'mobile-typography-sheet-rgb-wheel');
        await page.getByTestId('color-mode-switcher').getByRole('radio', { name: /预设|Preset/ }).click();
        await mobileTypoSheet.getByRole('radio', { name: /屏幕|Screen/ }).click();
        await assertNoMobileOverflow(page, 'mobile-typography-sheet-screen');
        await mobileTypoSheet.getByRole('radio', { name: /工具栏|Toolbar/ }).click();
        await assertNoMobileOverflow(page, 'mobile-typography-sheet-toolbar');
        await page.keyboard.press('Escape');

        await page.getByTestId('reader-btn-toc').click();
        await page.getByTestId('reader-drawer').waitFor();
        await page.waitForFunction(
            () => document.querySelector('[data-testid="reader-drawer"]')?.getAttribute('data-state') === 'open',
        );
        await page.waitForTimeout(260);
        const drawerBox = await page.getByTestId('reader-drawer-panel').boundingBox();
        assert.ok(
            drawerBox && drawerBox.x <= 1 && drawerBox.width >= 252 && drawerBox.width <= 320 && drawerBox.height >= 795,
            `Mobile left slide-out TOC panel must occupy >70% width & full height flush left (got ${JSON.stringify(drawerBox)})`,
        );
        await assertNoMobileOverflow(page, 'mobile-reader-drawer');
        // Click translucent blurred RIGHT backdrop strip on 360px screen (panel is on the left!) -> smoothly slides out & closes!
        await page.mouse.click(345, 400);
        await page.getByTestId('reader-drawer').waitFor({ state: 'hidden' });
        await page.getByTestId('reader-exit-btn').click();

        // Open multi-chapter TXT book on 360px phone -> verify left slide-out TOC click jumps & auto-closes by default & zero jump-back pill
        await page.getByTestId('mobile-nav-shelf').click();
        await page.getByTestId('shelf-view').getByText('offline-journal').first().click();
        await page.getByTestId('reader-workspace').waitFor();
        await page.getByTestId('reader-btn-toc').click();
        await page.getByTestId('reader-drawer').waitFor();
        await page.getByTestId('reader-drawer').getByText('第2章 跨章不回弹').click();
        await page.getByTestId('reader-drawer').waitFor({ state: 'hidden' });
        assert.match((await page.getByTestId('reader-status-chapter').textContent()) ?? '', /第2章/);
        assert.equal(await page.getByTestId('jump-back-pill').count(), 0);
        await page.getByTestId('reader-exit-btn').click();

        // Also verify Markdown book TOC clicking in left slide-out drawer jumps, auto-closes, and retains active heading highlight on reopen!
        await page.getByTestId('mobile-nav-shelf').click();
        await page.getByTestId(`shelf-book-${oauthMock.book.book_key}`).click();
        await page.getByTestId('reader-workspace').waitFor();
        await page.getByTestId('reader-btn-toc').click();
        await page.getByTestId('reader-drawer').waitFor();
        await page.getByTestId('reader-drawer').getByText('Section Two').click();
        await page.getByTestId('reader-drawer').waitFor({ state: 'hidden' });
        await page.getByTestId('reader-btn-toc').click();
        await page.getByTestId('reader-drawer').waitFor();
        assert.equal(
            await page.getByTestId('toc-item-md-toc-1').getAttribute('data-toc-active'),
            'true',
            'Clicking a Markdown TOC heading must move the active highlight immediately',
        );
        assert.equal(await page.getByTestId('jump-back-pill').count(), 0);
        await page.mouse.click(345, 400);
        await page.getByTestId('reader-drawer').waitFor({ state: 'hidden' });
        await page.getByTestId('reader-exit-btn').click();

        assert.deepEqual(errors, [], `Unexpected browser errors: ${errors.join('; ')}`);
        console.log(
            'PASS: Offline + Multi-Source + Split-Role Mock OBLP v1 + Floating TOC + Mobile 360x800 Border-Containment E2E',
        );
    } finally {
        await browser.close();
        spa.server.close();
        pubMock.server.close();
        oauthMock.server.close();
        splitMock.server.close();
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
