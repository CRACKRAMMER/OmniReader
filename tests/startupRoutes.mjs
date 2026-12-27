import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const content = Buffer.from('# Waiting for the catalog\n\nThe original chapter is here.\n');
const hash = createHash('sha256').update(content).digest('hex');
const book = {
    id: 'delayed', book_key: 'book:md:' + hash, content_hash: hash,
    format: 'md', filename: 'delayed.md', title: 'Waiting for the catalog', author: 'Example',
    description: '', page_count: null, size: content.byteLength, has_cover: false, cover_mime: '',
    tags: [], visibility: 'public', owner_id: 'public', can_edit: false, can_delete: false,
    uploaded_at: 1700000200000, updated_at: 1700000200000,
};

export async function holdSourceLock(context, url) {
    const owner = await context.newPage();
    await owner.route('**/source-lock', route => route.fulfill({ contentType: 'text/html', body: '<title>Lock</title>' }));
    await owner.goto(url + '/source-lock');
    await owner.evaluate(() => new Promise((resolve, reject) => {
        navigator.locks.request('omnireader-book-sources', () => new Promise(release => {
            window.releaseLock = release;
            resolve();
        })).catch(reject);
    }));
    return {
        waitForReader: () => owner.waitForFunction(async () => (await navigator.locks.query()).pending.some(
            lock => lock.name === 'omnireader-book-sources',
        )),
        release: () => owner.evaluate(async () => {
            window.releaseLock();
            await navigator.locks.request('omnireader-book-sources', () => {});
        }),
    };
}

async function seedSource(page, url) {
    // Set up a returning visitor without starting an extra catalog request in the first document.
    await page.route('**/seed', route => route.fulfill({ contentType: 'text/html', body: '<title>Seed</title>' }));
    await page.goto(url + '/seed');
    await page.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('omnireader_v2', 1);
        req.onerror = () => reject(req.error);
        req.onupgradeneeded = () => {
            const settings = req.result.createObjectStore('kv_settings', { keyPath: 'key' });
            settings.put({ key: 'book_sources_v1', value: [{
                id: 'public', kind: 'oblp-v1', name: 'Public books', baseUrl: location.origin,
                apiBaseUrl: location.origin + '/protocol/v1', authType: 'none', authScope: 'public_catalog',
                capabilities: ['catalog.read'], grantedCapabilities: ['catalog.read'], permissions: [],
                enabled: true, persistWebSession: false,
            }] });
        };
        req.onsuccess = () => { req.result.close(); resolve(); };
    }));
}

export async function verifyRemoteStartupRoutes(browser, url) {
    for (const action of ['direct', 'back', 'forward', 'reselect', 'library-back']) {
        const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US' });
        const page = await context.newPage();
        const target = action === 'library-back' ? '#/library' : '#/read/' + encodeURIComponent(book.book_key);
        const id = name => page.getByTestId(name);
        const errors = [];
        page.on('pageerror', err => errors.push(err.message));
        const catalog = Promise.withResolvers();
        let requests = 0;
        let downloads = 0;
        try {
            await seedSource(page, url);
            await page.route('**/protocol/v1/**', async route => {
                const path = new URL(route.request().url()).pathname.slice('/protocol/v1'.length);
                if (path === '/books') {
                    requests++;
                    await catalog.promise;
                    return route.fulfill({ json: {
                        items: [book], total: 1, page: 1, page_size: 200, catalog_version: '1:0',
                        public_catalog_seq: 1, user_catalog_seq: 0, tags: [],
                    } });
                }
                if (path === '/health') return route.fulfill({ json: { ok: true, capabilities: ['catalog.read'] } });
                if (path === '/libraries') return route.fulfill({ json: { libraries: [] } });
                if (path === '/books/delayed') return route.fulfill({ json: book });
                if (path === '/books/delayed/content') {
                    downloads++;
                    return route.fulfill({ body: content, contentType: 'text/markdown', headers: { etag: '"' + hash + '"' } });
                }
                errors.push('Unexpected request ' + path);
                return route.abort();
            });
            const lock = action === 'library-back' ? await holdSourceLock(context, url) : null;
            if (lock) {
                await page.goto(url + '/' + target);
                await lock.waitForReader();
                assert.equal(await id('nav-tab-library').count(), 0);
            } else {
                await Promise.all([
                    page.waitForRequest(request => new URL(request.url()).pathname === '/protocol/v1/books'),
                    page.goto(url + '/' + target),
                ]);
                await id('nav-tab-library').waitFor();
            }
            if (action !== 'direct') {
                const tab = lock ? 'notes' : 'library';
                await id('nav-tab-' + tab).click();
                await page.waitForURL(url + '/#/' + tab);
                await id(lock ? 'notes-hub-view' : 'library-catalog-view').waitFor();
                await page.evaluate(() => {
                    window.returned = false;
                    window.addEventListener('popstate', () => { window.returned = true; }, { once: true });
                });
                await page.goBack();
                await page.waitForFunction(() => window.returned);
                assert.equal(await page.evaluate(() => location.hash), target);
                if (action === 'forward') await page.goForward();
                if (action === 'reselect') await id('nav-tab-library').click();
            }

            const read = action === 'direct' || action === 'back';
            if (lock) await lock.release();
            if (!read) await page.waitForURL(/#\/library$/);
            assert.equal(downloads, 0);
            catalog.resolve();
            if (read) {
                await id('md-reader-content').getByText('The original chapter is here.').waitFor();
            } else {
                // Wait for the delayed result to render before asserting that no book opened.
                await id('library-catalog-view').getByText(book.title, { exact: true }).first().waitFor();
                assert.equal(await id('reader-exit-btn').count(), 0);
            }
            assert.equal(new URL(page.url()).hash, read ? target : '#/library');
            assert.equal(requests, 1);
            assert.equal(downloads, read ? 1 : 0);
            assert.deepEqual(errors, []);
        } finally {
            catalog.resolve();
            await context.close();
        }
    }
}
