import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'vite';
import { pdfFixture } from './pdfFixture.mjs';

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const context = await browser.newContext();
context.setDefaultTimeout(30000);

try {
    const server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } });
    const url = server.resolvedUrls.local[0];
    try {
        const first = await context.newPage();
        await first.goto(url);
        await first.waitForFunction(() => navigator.serviceWorker.controller !== null);
        await first.close();
    } finally {
        await server.close();
    }

    // No book has been opened online. Start a new tab with both the origin and network down.
    await context.setOffline(true);
    const page = await context.newPage();
    const id = name => page.getByTestId(name);
    const response = await page.goto(url);
    assert.ok(response.fromServiceWorker());
    const cachedPaths = await page.evaluate(async () => {
        const cache = await caches.open((await caches.keys()).find(name => name.startsWith('omnireader-shell-')));
        return (await cache.keys()).map(request => new URL(request.url).pathname);
    });
    for (const file of ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js', 'LICENSE_OPENJPEG', 'LICENSE_JBIG2']) {
        assert.ok(cachedPaths.includes('/pdfjs/wasm/' + file), file);
    }
    assert.ok(!cachedPaths.some(path => path.includes('/quickjs-eval.')));
    await id('open-import-btn').click();
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        id('import-choose-files-btn').click(),
    ]);
    await chooser.setFiles([
        { name: 'offline.md', mimeType: 'text/markdown', buffer: Buffer.from('# Offline\n\nLocal paragraph') },
        { name: 'paper.pdf', mimeType: 'application/pdf', buffer: pdfFixture() },
    ]);
    await id('import-modal').waitFor({ state: 'hidden' });
    await id('nav-tab-shelf').click();
    const openBook = title => page.locator('[data-testid^="shelf-book-book:"]', { hasText: title })
        .locator('button').first().click();
    await openBook('offline');
    await id('md-reader-content').getByText('Local paragraph').waitFor();
    await id('reader-exit-btn').click();
    await openBook('paper');
    await id('pdf-page-0').getByText('OmniReader PDF page 1').waitFor();
    await id('reader-footer-next').click();
    await id('pdf-page-1').getByText(/中文/).waitFor();
    console.log('PASS: PWA offline launch, first import, Markdown and PDF with Chinese CMap');
} finally {
    await browser.close();
}
