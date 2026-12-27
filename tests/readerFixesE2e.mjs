import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import http from 'node:http';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { chromium } from 'playwright';
import { holdSourceLock, verifyRemoteStartupRoutes } from './startupRoutes.mjs';
import { verifyWorkspaceLayers } from './workspaceLayers.mjs';

function resolveChromiumExecutable() {
    if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
        return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    }
    try {
        const pinned = chromium.executablePath();
        if (pinned && existsSync(pinned)) return undefined;
    } catch {
        // fallback to cache or system chromium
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

const TINY_PNG_BYTES = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
]);

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.wasm': 'application/wasm',
};

async function startSpaServer() {
    const server = http.createServer(async (req, res) => {
        const reqPath = (req.url || '/').split('?')[0];
        let filePath = path.join(DIST_DIR, reqPath === '/' ? 'index.html' : reqPath);
        try {
            const stat = await fs.stat(filePath);
            if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
        } catch {
            filePath = path.join(DIST_DIR, 'index.html');
        }
        try {
            const data = await fs.readFile(filePath);
            const ext = path.extname(filePath).toLowerCase();
            res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
            res.end(data);
        } catch {
            res.writeHead(404);
            res.end('Not found');
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    return { server, url: `http://127.0.0.1:${addr.port}` };
}

async function buildSevenChapterImageEpub() {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip');
    zip.file(
        'META-INF/container.xml',
        '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
    );
    const chapterCount = 7;
    const manifestItems = [
        '<item id="nav" href="nav.xhtml" properties="nav"/>',
        '<item id="img0" href="pic.png" media-type="image/png"/>',
    ];
    const spineItems = [];
    const navItems = [];
    for (let c = 0; c < chapterCount; c++) {
        manifestItems.push(`<item id="ch${c}" href="ch${c}.xhtml"/>`);
        spineItems.push(`<itemref idref="ch${c}"/>`);
        navItems.push(`<li><a href="ch${c}.xhtml">第${c + 1}章 连续卷轴测试</a></li>`);
        const paras = Array.from(
            { length: 28 },
            (_, p) =>
                `<p>第${c + 1}章第${p + 1}段：记录于2026年3月5日，共12次测试，版本v2.1.0，圆周率3.14，日期2026-12-15。${'墨迹在纸页间静静流淌，翻阅章节时不该回弹。'.repeat(4)}</p>`,
        ).join('');
        zip.file(
            `OPS/ch${c}.xhtml`,
            `<html><head><title>第${c + 1}章 连续卷轴测试</title></head><body><h1>第${c + 1}章 连续卷轴测试</h1><img src="pic.png" alt="fig"/>${paras}<pre><code>const n = 12;</code></pre></body></html>`,
        );
    }
    zip.file(
        'OPS/book.opf',
        `<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>七章带图EPUB测试</dc:title><dc:creator>测试</dc:creator></metadata><manifest>${manifestItems.join('')}</manifest><spine>${spineItems.join('')}</spine></package>`,
    );
    zip.file(
        'OPS/nav.xhtml',
        `<html xmlns:epub="http://www.idpf.org/ops"><nav epub:type="toc"><ol>${navItems.join('')}</ol></nav></html>`,
    );
    zip.file('OPS/pic.png', TINY_PNG_BYTES);
    return Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
}

function buildSevenChapterTxt() {
    const chunks = [];
    for (let c = 1; c <= 7; c++) {
        chunks.push(`第${c}章 连续长卷`);
        for (let p = 1; p <= 34; p++) {
            chunks.push(
                `第${c}章第${p}段：于2026年3月5日写下第12条笔记，达成99%目标，另有3.14与v2.1.0。${'温润纸感书房里的每一行文字都应当稳稳锚定在当前视野。'.repeat(4)}`,
            );
        }
    }
    return Buffer.from(chunks.join('\n\n'), 'utf8');
}

function buildLongMarkdown() {
    const sections = ['# 第12章 2026年3月5日总览\n'];
    for (let s = 1; s <= 6; s++) {
        sections.push(`\n## 第${s}节 细读验证\n`);
        for (let p = 1; p <= 12; p++) {
            sections.push(
                `\n第${s}节第${p}段：共有12个要点、2026年记录与3.14精度，以及v2.1.0发布。${'在Markdown文档里增删划线高亮时，滚动视口绝不能跳回顶部。'.repeat(4)}\n`,
            );
        }
        sections.push('\n```js\nconst keepSideways = 12;\nconst year = 2026;\n```\n');
    }
    return Buffer.from(sections.join('\n'), 'utf8');
}

async function importLocalFile(page, name, mimeType, buffer) {
    await page.getByTestId('open-import-btn').click();
    await page.getByTestId('import-modal').waitFor();
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.getByTestId('import-choose-files-btn').click(),
    ]);
    await chooser.setFiles({ name, mimeType, buffer });
    await page.getByTestId('import-modal').waitFor({ state: 'hidden', timeout: 15000 });
}

async function openLayoutSettings(page) {
    const sheet = page.getByTestId('typography-sheet');
    if (!(await sheet.isVisible().catch(() => false))) {
        await page.getByTestId('reader-btn-settings').click();
        await sheet.waitFor();
    }
    await sheet.getByRole('radio', { name: /排版|Layout/ }).click();
    return sheet;
}

async function closeSettings(page) {
    const sheet = page.getByTestId('typography-sheet');
    if (await sheet.isVisible().catch(() => false)) {
        await page.keyboard.press('Escape');
        await sheet.waitFor({ state: 'hidden' });
    }
}

// Exercise the existing Select inside settings without connecting to a real source.
async function verifySourceControls(page, width, count) {
    const id = name => page.getByTestId(name);
    const server = new URL(page.url()).origin;
    const discovery = server + '/.well-known/omnireader';
    const auth = [
        { type: 'pairing_token', pair_url: '/pair' },
        { type: 'bearer_token' },
        { type: 'none' },
        { type: 'pairing_token', scope: 'catalog', pair_url: '/pair' },
        { type: 'bearer_token', scope: 'catalog' },
        { type: 'none', scope: 'public_catalog' },
    ];
    await page.route(discovery, route => route.fulfill({
        json: {
            protocol: 'omnireader-library',
            protocol_version: 1,
            server: { name: 'Test Library', software: 'mock', version: '1' },
            api_base: '/protocol/v1',
            capabilities: ['catalog.read'],
            auth: auth.slice(0, count),
        },
    }));
    await page.setViewportSize({ width, height: 800 });
    await id('mobile-settings-btn').click();
    await id('settings-tab-sources').click();
    await id('source-url-input').fill(server);
    await id('source-discover-btn').click();
    const trigger = id('source-auth-method-select');
    const list = id('source-auth-method-select-listbox');
    await verifyMaskedInput(id('source-pairing-secret'), id('source-connect-btn'));
    await trigger.click();
    await list.waitFor();
    assert.equal(await list.getByRole('option').count(), count);
    assert.equal((await list.boundingBox()).width === width, width < 640 && count > 5);
    await list.getByRole('option').nth(1).click();
    await list.waitFor({ state: 'hidden' });
    assert.equal(await trigger.getAttribute('data-select-value'), 'bearer_token:');
    assert.ok(await trigger.evaluate(el => el === document.activeElement));
    const field = id('source-bearer-token');
    await verifyMaskedInput(field, id('source-connect-btn'));
    const back = () => page.evaluate(() =>
        !window.dispatchEvent(new Event('omnireader-back', { cancelable: true })),
    );
    await trigger.click();
    await list.waitFor();
    await page.keyboard.press('Escape');
    await list.waitFor({ state: 'hidden' });
    assert.ok(await trigger.evaluate(el => el === document.activeElement));
    await trigger.click();
    await list.waitFor();
    assert.ok(await back());
    await list.waitFor({ state: 'hidden' });
    assert.equal(await id('settings-modal').getAttribute('data-state'), 'open');
    assert.ok(await trigger.evaluate(el => el === document.activeElement));
    await trigger.click();
    await list.waitFor();
    const target = await id('settings-back-btn').boundingBox();
    if (count === 6) await page.touchscreen.tap(target.x + 4, target.y + 4);
    else await page.mouse.click(target.x + 4, target.y + 4);
    await list.waitFor({ state: 'hidden' });
    assert.equal(await id('settings-modal').getAttribute('data-state'), 'open',
        'Outside click reached settings back button');
    assert.ok(await trigger.evaluate(el => el === document.activeElement));
    assert.equal(await field.inputValue(), 'sample');
    assert.ok(await back());
    await id('settings-modal').waitFor({ state: 'hidden' });
    await page.unroute(discovery);
}

async function verifyMaskedInput(field, next) {
    await field.waitFor();
    assert.equal(await field.getAttribute('type'), 'password');
    assert.equal(await field.locator('..').locator('button').count(), 0);
    await field.fill('sample');
    await field.press('Tab');
    assert.ok(await next.evaluate(el => el === document.activeElement));
    // Observe native submit without handing the synthetic form to a provider.
    await field.evaluate(el => {
        el.form.addEventListener('submit', event => {
            event.preventDefault();
            event.stopPropagation();
            el.dataset.submitted = event.submitter?.dataset.testid;
        }, { once: true });
    });
    await field.press('Enter');
    assert.equal(await field.getAttribute('data-submitted'),
        await field.evaluate(el => el.form.querySelector('button[type="submit"]').dataset.testid));
}

async function verifySelectHandoff(page) {
    const id = name => page.getByTestId(name);
    const format = id('shelf-format-filter');
    const status = id('shelf-status-filter');
    const back = () => page.evaluate(() =>
        !window.dispatchEvent(new Event('omnireader-back', { cancelable: true })),
    );
    for (const width of [360, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await id(width === 360 ? 'mobile-nav-shelf' : 'nav-tab-shelf').click();
        await format.press('ArrowDown');
        await id('shelf-format-filter-listbox').waitFor();
        await page.keyboard.press('Tab');
        assert.ok(await status.evaluate(el => el === document.activeElement));
        assert.equal(await page.getByRole('listbox').count(), 0);
        await page.keyboard.press('ArrowDown');
        await id('shelf-status-filter-listbox').waitFor();
        // A direct focus change can also open another menu without a Tab event.
        await format.press('ArrowDown');
        await id('shelf-format-filter-listbox').waitFor();
        assert.equal(await page.getByRole('listbox').count(), 1);
        assert.ok(await back());
        await id('shelf-format-filter-listbox').waitFor({ state: 'hidden' });
        assert.ok(await id('shelf-view').isVisible());
        assert.ok(await format.evaluate(el => el === document.activeElement));
        assert.ok(await back());
        await id('shelf-view').waitFor({ state: 'hidden' });
    }
}

async function verifySettingsControls(page) {
    const appearance = page.getByTestId('settings-general-appearance');
    const themes = appearance.getByRole('radiogroup').first().getByRole('radio');
    await themes.first().press('Home');
    for (const [index, theme] of ['light', 'sepia', 'dark'].entries()) {
        if (index) await page.keyboard.press('ArrowRight');
        await page.locator(`html[data-theme="${theme}"]`).waitFor();
        assert.equal(await themes.nth(index).getAttribute('aria-checked'), 'true');
        assert.ok(await themes.nth(index).evaluate(el => el === document.activeElement));
        assert.equal(await themes.nth(index).evaluate(el => el.offsetHeight), 27);
    }
    await page.keyboard.press('Tab');
    const languages = appearance.getByRole('radiogroup').nth(1).getByRole('radio');
    assert.ok(await languages.first().evaluate(el => el === document.activeElement));
    await page.keyboard.press('End');
    await page.locator('html[lang="en"]').waitFor();
    const density = page.getByTestId('settings-shelf-columns').getByRole('radio');
    await density.first().press('End');
    assert.equal(await density.last().getAttribute('aria-checked'), 'true');
    await page.getByTestId('settings-tab-sync').click();
    const cloud = page.getByTestId('settings-cloud-sync-section');
    await page.getByTestId('webdav-url-input').fill('https://example.org/books');
    const password = page.getByTestId('webdav-password-input');
    await verifyMaskedInput(password, page.getByTestId('webdav-sync-books-checkbox'));
    await cloud.getByRole('radio', { name: 'Google Drive' }).click();
    await page.getByTestId('cloud-gdrive-panel').waitFor();
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.getByTestId('webdav-url-input').inputValue(), 'https://example.org/books');
    assert.equal(await password.inputValue(), 'sample');
    assert.equal(await page.getByTestId('webdav-save-test-btn').getAttribute('type'), 'submit');
    await page.keyboard.press('Escape');
    await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('html[lang="en"][data-theme="dark"]').waitFor();
    await page.getByTestId('open-settings-btn').click();
    assert.equal(await density.last().getAttribute('aria-checked'), 'true');
    await density.nth(1).click();
    await themes.first().click();
    await languages.first().click();
    await page.keyboard.press('Escape');
    await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('[data-pd-root]').count(), 1);
}

// Hold the lazy renderer until the user has already navigated to a heading.
// The short document keeps both headings on the same spread.
async function verifyDelayedMarkdownToc(browser, url) {
    const context = await browser.newContext({
        viewport: { width: 1280, height: 820 },
        serviceWorkers: 'block',
    });
    const page = await context.newPage();
    const id = name => page.getByTestId(name);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    try {
        await page.route('**/MdRenderer-*.js', async route => {
            await gate;
            await route.continue();
        });
        await page.goto(url);
        const content = Buffer.from('# First\n\nShort text.\n\n## Section Two\n\nMore text.\n');
        await importLocalFile(page, 'lazy-toc.md', 'text/markdown', content);
        await page.setViewportSize({ width: 360, height: 800 });
        await id('mobile-nav-shelf').click();
        await id('shelf-view').getByText('lazy-toc').first().click();
        await id('reader-btn-toc').click();
        const second = id('toc-item-md-toc-1');
        await second.click();
        await id('reader-drawer').waitFor({ state: 'hidden' });
        assert.equal(await id('md-reader-content').count(), 0);
        release();
        await id('md-reader-content').waitFor();
        await id('reader-btn-toc').click();
        await second.waitFor();
        assert.equal(await second.getAttribute('data-toc-active'), 'true');
        await page.setViewportSize({ width: 375, height: 800 });
        await page.evaluate(() => new Promise(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        assert.equal(await second.getAttribute('data-toc-active'), 'true');
        await id('toc-item-md-toc-0').click();
        await id('reader-drawer').waitFor({ state: 'hidden' });
        await id('reader-btn-toc').click();
        assert.equal(await id('toc-item-md-toc-0').getAttribute('data-toc-active'), 'true');
    } finally {
        release();
        await context.close();
    }
}

async function verifyPdfKeyboardControls(browser, url) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const id = name => page.getByTestId(name);
    const slider = id('reader-progress-scrubber');
    const expectPage = async number => {
        await id('pdf-zoom-bar').getByText(`${number} / 10`).waitFor();
        assert.equal(await slider.inputValue(), String(number));
    };
    try {
        await page.setContent('<style>article{break-after:page}</style>' +
            Array.from({ length: 10 }, (_, i) => `<article>Example page ${i + 1}</article>`).join(''));
        const pdf = await page.pdf();
        await page.goto(url);
        await importLocalFile(page, 'keyboard.pdf', 'application/pdf', pdf);
        await id('nav-tab-shelf').click();
        await id('shelf-view').getByText('keyboard').first().click();
        const volumeDown = () => page.evaluate(() =>
            window.dispatchEvent(new CustomEvent('omnireader-volume-key', { detail: 'down' })),
        );
        await expectPage(1);
        await page.keyboard.press('Space');
        await expectPage(2);
        for (const [key, number] of [['ArrowLeft', 1], ['ArrowRight', 2], ['End', 10], ['ArrowLeft', 9], ['Home', 1]]) {
            await slider.press(key);
            await expectPage(number);
            assert.equal(await id('reader-progress-pct').textContent(), `${number * 10}%`);
        }

        // A focused control keeps its native Space action instead of turning the page.
        await id('reader-btn-toc').press('Space');
        await id('reader-drawer').waitFor();
        await volumeDown();
        await page.keyboard.press('Escape');
        await id('reader-drawer').waitFor({ state: 'hidden' });
        await id('reader-btn-settings').press('Space');
        await id('typography-sheet').waitFor();
        await volumeDown();
        await closeSettings(page);
        await expectPage(1);
        await id('reader-exit-btn').press('Space');
        await id('reader-workspace').waitFor({ state: 'hidden' });
    } finally {
        await page.close();
    }
}

async function verifyTtsContinuation(browser, url) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const id = name => page.getByTestId(name);
    const spoken = () => page.evaluate(() => window.spoken.map(utter => utter.text));
    const finishChapter = () => page.evaluate(() => {
        // Each fixture chapter has a heading followed by one paragraph.
        window.spoken.at(-1).dispatchEvent(new Event('end'));
        window.spoken.at(-1).dispatchEvent(new Event('end'));
    });
    try {
        await page.clock.install({ time: new Date('2025-01-01T00:00:00Z') });
        await page.addInitScript(() => {
            window.spoken = [];
            Object.defineProperty(window, 'speechSynthesis', {
                value: {
                    getVoices: () => [],
                    cancel() {},
                    speak(utter) { window.spoken.push(utter); },
                },
            });
        });
        await page.goto(url);
        const txt = Array.from({ length: 5 }, (_, i) =>
            `第${i + 1}章 连续长卷\n\n这一章有这一段简单的文字。`).join('\n\n');
        await importLocalFile(page, 'listen.txt', 'text/plain', Buffer.from(txt));
        await id('nav-tab-shelf').click();
        await id('shelf-view').getByText('listen').first().click();
        await id('txt-chapter-heading').first().waitFor();
        await page.keyboard.press('r');
        await id('tts-play-pause-btn').click();
        await page.keyboard.press('f');
        await id('tts-mini-pill').waitFor();
        await page.getByRole('button', { name: /展开朗读条|Expand TTS/ }).click();
        await id('tts-control-bar').waitFor();
        assert.equal((await spoken()).length, 1, 'Expanding the player must not restart speech');
        await page.clock.pauseAt(new Date('2025-01-01T00:05:00Z'));
        await finishChapter();
        await page.clock.runFor(350);
        assert.equal((await spoken()).length, 3);
        assert.match((await spoken()).at(-1), /第2章/);
        await id('tts-stop-btn').click();
        await page.keyboard.press('Escape');
        await id('tts-control-bar').waitFor({ state: 'hidden' });
        await page.keyboard.press('r');
        await id('tts-control-bar').waitFor();
        await page.evaluate(() => window.dispatchEvent(
            new CustomEvent('omnireader-volume-key', { detail: 'down' }),
        ));
        await page.clock.runFor(350);
        assert.equal((await spoken()).length, 3, 'Reopening TTS must stay silent');
        await id('reader-footer-next').click();
        await page.clock.runFor(350);
        assert.equal((await spoken()).length, 3, 'Manual navigation must stay silent');

        await id('tts-play-pause-btn').click();
        assert.match((await spoken()).at(-1), /第3章/);
        await finishChapter();
        await page.clock.runFor(50);
        await id('tts-stop-btn').click();
        await page.clock.runFor(350);
        assert.equal((await spoken()).length, 5, 'Stop must cancel a scheduled continuation');
    } finally {
        await page.close();
    }
}

async function verifyEpubPreview(browser, url) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const id = name => page.getByTestId(name);
    const savedPercent = () => page.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('omnireader_v2');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            const rows = await new Promise((resolve, reject) => {
                const request = db.transaction('reading_progress').objectStore('reading_progress').getAll();
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            return rows[0]?.locator.percentage;
        } finally {
            db.close();
        }
    });
    try {
        await page.goto(url);
        await importLocalFile(page, 'preview.epub', 'application/epub+zip', await buildSevenChapterImageEpub());
        await id('nav-tab-shelf').click();
        await id('shelf-view').getByText('七章带图EPUB测试').first().click();
        await id('epub-reader-iframe').waitFor();
        const sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /滚动|Scroll/ }).click();
        await closeSettings(page);
        const frame = id('epub-reader-iframe');
        const firstChapter = frame.contentFrame().locator('[data-epub-chapter="0"]');
        await firstChapter.waitFor();
        await firstChapter.locator('img').first().dispatchEvent('click');
        const image = id('image-lightbox-img');
        await image.waitFor();
        await image.evaluate(el => el.decode());
        for (const [key, scale] of [['+', 1.75], ['+', 2.5], ['-', 1.75], ['0', 1]]) {
            await page.keyboard.press(key);
            await page.waitForFunction(expected => {
                const el = document.querySelector('[data-testid="image-lightbox-img"]');
                return el && Math.abs(el.getBoundingClientRect().width - el.naturalWidth * expected) < 0.1;
            }, scale);
        }
        await page.keyboard.press('Escape');
        await image.waitFor({ state: 'hidden' });
        await id('reader-add-bookmark-btn').click();
        const scrubber = await id('reader-progress-scrubber').boundingBox();
        await page.mouse.click(scrubber.x + scrubber.width * 0.66, scrubber.y + scrubber.height / 2);
        await frame.contentFrame().locator('[data-epub-chapter="4"]').waitFor();
        await id('reader-exit-btn').click();
        await id('nav-tab-notes').click();
        await page.locator('[data-testid^=note-edit-]').first().click();
        const editor = page.locator('[data-testid^=note-editor-]').first();
        await editor.fill('Draft kept while checking the chapter');
        await page.locator('[data-testid^=note-jump-]').first().click();
        await id('reader-jump-back-pill').waitFor();
        await frame.contentFrame().locator('[data-epub-chapter="0"]').waitFor();
        assert.ok(await savedPercent() > 0.5, 'Opening the bookmark must preserve the previous reading position');
        const bounds = await frame.boundingBox();
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, 650);
        await page.waitForFunction(() => {
            const percent = parseInt(document.querySelector('[data-testid="reader-progress-pct"]')?.textContent);
            return percent > 0 && percent < 12;
        });
        await id('reader-exit-btn').click();
        await id('notes-hub-view').waitFor();
        assert.equal(await editor.inputValue(), 'Draft kept while checking the chapter');
        await page.locator('[data-testid^=note-save-]').first().click();
        await editor.waitFor({ state: 'hidden' });
        const saved = await savedPercent();
        assert.ok(saved > 0 && saved < 0.12, 'Scrolling inside the EPUB must resume saving progress');

        await id('nav-tab-shelf').click();
        await id('shelf-view').getByText('七章带图EPUB测试').first().click();
        await frame.contentFrame().locator('[data-epub-chapter="0"]').waitFor();
        await page.evaluate(() => {
            window.forwardedKeys = 0;
            window.addEventListener('keydown', e => {
                if (e.key === 'PageDown') window.forwardedKeys++;
            });
        });
        await frame.contentFrame().locator('body').press('PageDown');
        assert.equal(await page.evaluate(() => window.forwardedKeys), 1, 'Forward each reading key only once');
    } finally {
        await page.close();
    }
}

async function verifyLongParagraphPosition(browser, url) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const id = name => page.getByTestId(name);
    try {
        await page.goto(url);
        const text = 'Chapter 1\n\n' + 'Alpha '.repeat(4200) + '\n\nChapter 2\nkept';
        await importLocalFile(page, 'long-paragraph.txt', 'text/plain', Buffer.from(text));
        await id('nav-tab-shelf').click();
        const open = () => id('shelf-view').getByText('long-paragraph', { exact: true }).first().click();
        await open();
        const sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /滚动|Scroll/ }).click();
        await closeSettings(page);
        const container = id('txt-scroll-container');
        await container.waitFor();
        await container.evaluate(el => el.scrollTop = 5600);
        await page.waitForFunction(() => parseInt(document.querySelector('[data-testid="reader-progress-pct"]')?.textContent) > 10);
        await id('reader-exit-btn').click();
        await open();
        await container.waitFor();
        await page.waitForFunction(() => {
            const scroll = document.querySelector('[data-testid="txt-scroll-container"]');
            return scroll && Math.abs(scroll.scrollTop - 5600) < 10;
        });
    } finally {
        await page.close();
    }
}

async function verifyShelfAndReadingHistory(browser, url) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const page = await context.newPage();
    const id = name => page.getByTestId(name);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    try {
        await page.goto(url);
        const paragraphs = Array.from({ length: 200 }, (_, i) => i + ' ' + 'one two three '.repeat(16));
        const markdown = [
            '---\ntitle: Metadata\n---', '# Overview', '[Jump inside](#details)',
            ...paragraphs, '<h2 id="details">End section</h2>',
        ].join('\n\n');
        await importLocalFile(page, 'longform.md', 'text/markdown', Buffer.from(markdown));
        await importLocalFile(page, 'another.txt', 'text/plain', Buffer.from('Another book'));
        await id('nav-tab-shelf').click();
        await id('shelf-select-toggle').click();
        await id('shelf-search-input').fill('another');
        await id('shelf-select-all-btn').click();
        await id('batch-delete-local-btn').waitFor();
        await id('shelf-search-input').fill('longform');
        await id('batch-delete-local-btn').waitFor({ state: 'hidden' });
        assert.equal(await id('shelf-select-all-btn').isDisabled(), false);
        await id('shelf-select-toggle').click();
        await id('shelf-search-input').fill('');
        const open = () => id('shelf-view').getByText('longform', { exact: true }).first().click();
        await open();
        const link = id('md-reader-content').getByText('Jump inside');
        await link.waitFor();
        assert.deepEqual(await page.locator('[data-md-toc-id]').allTextContents(), ['Overview', 'End section']);
        await link.click();
        await page.waitForFunction(() => parseInt(document.querySelector('[data-testid="reader-progress-pct"]')?.textContent) > 90);
        assert.match(new URL(page.url()).hash, /^#\/read\//);
        const bounds = await id('reader-progress-scrubber').boundingBox();
        await page.mouse.click(bounds.x + bounds.width * 0.60, bounds.y + bounds.height / 2);
        const inMiddle = () => page.waitForFunction(() => {
            const percent = parseInt(document.querySelector('[data-testid="reader-progress-pct"]')?.textContent);
            return percent > 48 && percent < 75;
        });
        await inMiddle();
        await id('reader-footer-next').click();
        await id('reader-exit-btn').click();
        await open();
        await id('md-reader-content').waitFor();
        await inMiddle();
        await page.evaluate(() => {
            const hash = location.hash;
            history.replaceState({}, '', '#/shelf');
            dispatchEvent(new PopStateEvent('popstate'));
            history.replaceState({}, '', hash);
            dispatchEvent(new PopStateEvent('popstate'));
        });
        await id('md-reader-content').waitFor();
        await inMiddle();
        assert.match(new URL(page.url()).hash, /^#\/read\//);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
}

async function verifyLocalStartupRoutes(browser, url) {
    const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US' });
    const page = await context.newPage();
    const id = name => page.getByTestId(name);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
        await page.goto(url);
        await importLocalFile(page, 'offline.md', 'text/markdown', Buffer.from('# Local\n\nRead offline.'));
        await id('nav-tab-shelf').click();
        await id('shelf-view').getByText('offline', { exact: true }).first().click();
        await id('md-reader-content').waitFor();
        await page.waitForURL(/#\/read\//);
        const bookUrl = page.url();

        // Another tab may still be refreshing sources. Local links must work immediately.
        const lock = await holdSourceLock(context, url);
        await page.reload();
        await lock.waitForReader();
        await id('md-reader-content').waitFor();
        await id('reader-exit-btn').click();
        await id('nav-tab-shelf').click();
        await page.waitForURL(/#\/shelf$/);
        await page.reload();
        await id('shelf-view').waitFor();
        await id('nav-tab-notes').click();
        await page.waitForURL(/#\/notes$/);
        // Back must preserve a pending destination until the source lock is released.
        for (const hash of ['#/library', '#/read/pending']) {
            await page.evaluate(hash => history.replaceState({}, '', hash), hash);
            await page.reload();
            await id('nav-tab-notes').click();
            await page.waitForURL(/#\/notes$/);
            await page.evaluate(() => {
                window.returned = false;
                window.addEventListener('popstate', () => { window.returned = true; }, { once: true });
            });
            await page.goBack();
            await page.waitForFunction(() => window.returned);
            assert.equal(await page.evaluate(() => location.hash), hash);
            await page.goForward();
            await page.waitForURL(/#\/notes$/);
        }
        await lock.release();
        await id('notes-hub-view').waitFor();
        assert.equal(new URL(page.url()).hash, '#/notes');
        assert.equal(await id('reader-exit-btn').count(), 0);

        // A damaged expired connection must not blank the workspace or disable local history.
        await page.evaluate(() => new Promise((resolve, reject) => {
            const req = indexedDB.open('omnireader_v2');
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction('kv_settings', 'readwrite');
                tx.objectStore('kv_settings').put({ key: 'book_sources_v1', value: [{
                    id: 'expired', name: 'Private test source', kind: 'oblp-v1',
                    baseUrl: location.origin, apiBaseUrl: location.origin + '/protocol/v1',
                    authType: 'pairing_token', capabilities: ['catalog.read'], permissions: [],
                    enabled: true, sessionExpired: true, persistWebSession: false,
                }] });
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onabort = () => reject(tx.error);
            };
        }));
        await page.evaluate(href => history.replaceState({}, '', href), bookUrl);
        await page.reload();
        await page.getByText(/部分服务未能启动|some services did not start/).first().waitFor();
        assert.doesNotMatch(await page.locator('body').innerText(), /Private test source/);
        await id('md-reader-content').waitFor();
        await id('reader-exit-btn').click();
        await id('nav-tab-notes').click();
        await page.waitForURL(/#\/notes$/);
        await page.goBack();
        await page.waitForURL(/#\/desk$/);
        await page.goForward();
        await id('notes-hub-view').waitFor();
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
}

async function verifyLibraryStartup(browser, url) {
    const errors = [];
    const blank = async (context, version) => {
        const owner = await context.newPage();
        await owner.route('**/seed', route => route.fulfill({ contentType: 'text/html', body: '<title>test</title>' }));
        await owner.goto(url + '/seed');
        await owner.evaluate(v => new Promise((resolve, reject) => {
            const req = indexedDB.open('omnireader_v2', v);
            req.onupgradeneeded = () => req.result.createObjectStore('probe').put('preserved', 1);
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
                window.heldDb = req.result;
                resolve();
            };
        }), version);
        return owner;
    };
    const readProbe = page => page.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('omnireader_v2');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
            const db = req.result;
            const item = db.transaction('probe').objectStore('probe').get(1);
            item.onerror = () => reject(item.error);
            item.onsuccess = () => resolve([db.version, item.result]);
            db.close();
        };
    }));

    for (const version of [3, 1]) {
        const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US' });
        try {
            const owner = await blank(context, version);
            const page = await context.newPage();
            page.on('pageerror', err => errors.push(err.message));
            await page.goto(url);
            const notice = page.getByTestId(version === 1 ? 'library-open-blocked' : 'library-open-error');
            await notice.or(page.getByTestId('open-import-btn')).first().waitFor();
            assert.equal(await page.getByTestId('open-import-btn').count(), 0);
            assert.ok(await notice.isVisible());
            if (version === 1) {
                assert.match(await notice.innerText(), /close/i);
                const waiting = await context.newPage();
                waiting.on('pageerror', err => errors.push(err.message));
                await waiting.goto(url + '/#/shelf');
                await waiting.getByRole('status').first().waitFor();
                assert.equal(await waiting.getByTestId('open-import-btn').count(), 0);
                await owner.close();
                await page.getByTestId('open-import-btn').waitFor();
                await waiting.getByTestId('shelf-view').waitFor();
                assert.equal(await notice.count(), 0);
                assert.deepEqual(await readProbe(page), [2, 'preserved']);
                assert.deepEqual(await readProbe(waiting), [2, 'preserved']);
            } else {
                assert.match(await notice.innerText(), /data/i);
                assert.deepEqual(await readProbe(page), [3, 'preserved']);
            }
        } finally {
            await context.close();
        }
    }

    // Abort a real upgrade after schema changes have been queued, then use the visible retry.
    const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US' });
    try {
        const holder = await blank(context, 1);
        await holder.close();
        const retry = await context.newPage();
        retry.on('pageerror', err => errors.push(err.message));
        await retry.addInitScript(() => {
            if (sessionStorage.getItem('aborted')) return;
            const open = IDBFactory.prototype.open;
            IDBFactory.prototype.open = function (...args) {
                const request = open.apply(this, args);
                if (args[0] === 'omnireader_v2' && args[1] === 2) {
                    request.addEventListener('upgradeneeded', () => {
                        const tx = request.transaction;
                        tx.objectStore('probe').get(1).onsuccess = () => {
                            sessionStorage.setItem('aborted', 'yes');
                            tx.abort();
                        };
                    });
                }
                return request;
            };
        });
        await retry.goto(url + '/#/shelf');
        const notice = retry.getByTestId('library-open-error');
        await notice.waitFor();
        assert.equal(await retry.evaluate(() => sessionStorage.getItem('aborted')), 'yes');
        assert.equal(await retry.getByTestId('open-import-btn').count(), 0);
        assert.deepEqual(await readProbe(retry), [1, 'preserved']);
        await notice.getByRole('button', { name: 'Retry' }).click();
        await retry.getByTestId('shelf-view').waitFor();
        assert.deepEqual(await readProbe(retry), [2, 'preserved']);
    } finally {
        await context.close();
    }

    const page = await browser.newPage({
        serviceWorkers: 'block', locale: 'zh-CN', viewport: { width: 320, height: 568 },
    });
    page.on('pageerror', err => errors.push(err.message));
    try {
        await page.addInitScript(() => {
            if (sessionStorage.getItem('retry')) return;
            sessionStorage.setItem('retry', '1');
            Object.defineProperty(window, 'indexedDB', {
                get() { throw new DOMException('private storage detail', 'SecurityError'); },
            });
        });
        await page.goto(url);
        const notice = page.getByTestId('library-open-error');
        await notice.waitFor();
        assert.match(await notice.innerText(), /书库/);
        assert.doesNotMatch(await notice.innerText(), /private storage detail/);
        assert.equal(await page.getByTestId('mobile-import-btn').count(), 0);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await notice.getByRole('button', { name: '重试' }).click();
        await page.getByTestId('mobile-import-btn').waitFor();
        assert.equal(await notice.count(), 0);
    } finally {
        await page.close();
    }
    assert.deepEqual(errors, []);
}

async function run() {
    const spa = await startSpaServer();
    const browser = await chromium.launch({
        headless: true,
        executablePath: resolveChromiumExecutable(),
    });
    const errors = [];

    try {
        await verifyLibraryStartup(browser, spa.url);
        await verifyLocalStartupRoutes(browser, spa.url);
        await verifyRemoteStartupRoutes(browser, spa.url);
        await verifyEpubPreview(browser, spa.url);
        await verifyLongParagraphPosition(browser, spa.url);
        await verifyShelfAndReadingHistory(browser, spa.url);
        await verifyPdfKeyboardControls(browser, spa.url);
        await verifyTtsContinuation(browser, spa.url);
        await verifyDelayedMarkdownToc(browser, spa.url);
        const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
        const page = await context.newPage();
        page.on('pageerror', err => errors.push(`pageerror: ${err.message}`));
        page.on('console', msg => {
            if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
        });

        await page.goto(spa.url, { waitUntil: 'networkidle' });
        await page.getByTestId('open-import-btn').waitFor();

        // Import all 3 regression fixtures
        const epubBuf = await buildSevenChapterImageEpub();
        const txtBuf = buildSevenChapterTxt();
        const mdBuf = buildLongMarkdown();

        await importLocalFile(page, 'seven-chapter-images.epub', 'application/epub+zip', epubBuf);
        await importLocalFile(page, 'seven-chapter-scroll.txt', 'text/plain', txtBuf);
        await importLocalFile(page, 'long-md-notes.md', 'text/markdown', mdBuf);

        // ============================================================
        // 1. EPUB Infinite Scroll (with images in every chapter!) + Mode Switching + Vertical-RL Numbers
        // ============================================================
        await page.getByTestId('nav-tab-shelf').click();
        await page.getByTestId('shelf-view').getByText('七章带图EPUB测试').first().click();
        await page.getByTestId('epub-reader-iframe').waitFor();
        await page.waitForTimeout(350);

        // Switch to Scroll mode (infiniteScroll is enabled by default)
        let sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /滚动|Scroll/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(400);

        const epubFrameEl = await page.getByTestId('epub-reader-iframe').elementHandle();
        assert.ok(epubFrameEl, 'EPUB iframe element missing');
        const epubFrame = await epubFrameEl.contentFrame();
        assert.ok(epubFrame, 'EPUB iframe contentFrame missing');

        // Stamp epoch on iframe window to prove passive cross-chapter scrolling NEVER reloads iframe!
        await epubFrame.evaluate(() => {
            window.__orEpoch = 42;
        });

        // Scroll step-by-step across chapters 0 -> 5 (crossing image chapters AND MAX_INFINITE_EPUB_WINDOW=4 trim!)
        let maxSeenChapter = 0;
        let lastTopCh = 0;
        for (let step = 0; step < 34; step++) {
            const state = await epubFrame.evaluate(() => {
                window.scrollBy(0, Math.round(window.innerHeight * 0.92));
                const arts = Array.from(document.querySelectorAll('[data-epub-chapter]'));
                let active = 0;
                for (const a of arts) {
                    if (a.getBoundingClientRect().bottom >= 36) {
                        active = Number(a.getAttribute('data-epub-chapter'));
                        break;
                    }
                    active = Number(a.getAttribute('data-epub-chapter'));
                }
                return {
                    epoch: window.__orEpoch,
                    scrollY: window.scrollY,
                    active,
                    mounted: arts.map(a => Number(a.getAttribute('data-epub-chapter'))),
                };
            });
            await page.waitForTimeout(90);
            assert.equal(
                state.epoch,
                42,
                `EPUB iframe reloaded unexpectedly during infinite scroll at step ${step} (mounted=${JSON.stringify(state.mounted)})`,
            );
            assert.ok(
                state.active >= lastTopCh,
                `EPUB infinite scroll jumped backwards from chapter ${lastTopCh} to ${state.active} at step ${step}`,
            );
            lastTopCh = state.active;
            if (state.active > maxSeenChapter) maxSeenChapter = state.active;
            if (maxSeenChapter >= 5) break;
        }
        assert.ok(
            maxSeenChapter >= 5,
            `Expected EPUB infinite scroll to smoothly reach chapter >= 5 (crossed trim threshold), got ${maxSeenChapter}`,
        );

        // Now capture current reading position inside EPUB (middle of chapter >= 5) and switch Scroll -> Paginated -> Next -> Scroll!
        const epubBeforeModeSwitch = await epubFrame.evaluate(() => {
            const arts = Array.from(document.querySelectorAll('[data-epub-chapter]'));
            const activeArt = arts.find(a => a.getBoundingClientRect().bottom >= 36) ?? arts[0];
            const chIdx = Number(activeArt.getAttribute('data-epub-chapter'));
            // Ensure we are well into the chapter (not block 0)
            const targetBlock = activeArt.querySelector('[data-block-index="14"]');
            if (targetBlock) {
                const top = targetBlock.getBoundingClientRect().top + window.scrollY - 12;
                window.scrollTo(0, top);
            }
            return { chIdx, targetBlockText: targetBlock?.textContent?.slice(0, 20) ?? '' };
        });
        await page.waitForTimeout(250);

        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /翻页|Paginated/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(450);

        const epubFrameAfterPag = await (await page.getByTestId('epub-reader-iframe').elementHandle()).contentFrame();
        const epubPagState = await epubFrameAfterPag.evaluate(() => {
            const cols = document.getElementById('or-epub-columns');
            const art = document.querySelector('[data-epub-chapter]');
            const chIdx = Number(art?.getAttribute('data-epub-chapter') ?? -1);
            const transform = cols?.style.transform ?? '';
            return { chIdx, transform };
        });
        assert.equal(
            epubPagState.chIdx,
            epubBeforeModeSwitch.chIdx,
            `EPUB Scroll->Paginated lost chapter index: expected ${epubBeforeModeSwitch.chIdx}, got ${epubPagState.chIdx}`,
        );
        assert.notEqual(
            epubPagState.transform,
            'translate3d(-0px, 0, 0)',
            `EPUB Scroll->Paginated jumped to page 0! transform=${epubPagState.transform}`,
        );
        assert.notEqual(
            epubPagState.transform,
            'translate3d(0px, 0, 0)',
            `EPUB Scroll->Paginated jumped to page 0! transform=${epubPagState.transform}`,
        );

        // Switch EPUB Paginated -> Scroll and verify it does NOT jump back to scrollY=0!
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /滚动|Scroll/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(450);

        const epubFrameBackScroll = await (await page.getByTestId('epub-reader-iframe').elementHandle()).contentFrame();
        const epubBackScrollState = await epubFrameBackScroll.evaluate(() => {
            const arts = Array.from(document.querySelectorAll('[data-epub-chapter]'));
            const activeArt = arts.find(a => a.getBoundingClientRect().bottom >= 36) ?? arts[0];
            const chIdx = Number(activeArt?.getAttribute('data-epub-chapter') ?? -1);
            return { chIdx, scrollY: window.scrollY };
        });
        assert.equal(
            epubBackScrollState.chIdx,
            epubBeforeModeSwitch.chIdx,
            `EPUB Paginated->Scroll lost chapter index`,
        );
        assert.ok(
            epubBackScrollState.scrollY > 150,
            `EPUB Paginated->Scroll jumped back to top (scrollY=${epubBackScrollState.scrollY})`,
        );

        // Verify EPUB Vertical-RL numbers decoration & code skipping
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /竖排|Vertical/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(450);
        const epubVertFrame = await (await page.getByTestId('epub-reader-iframe').elementHandle()).contentFrame();
        const epubVertNums = await epubVertFrame.evaluate(() => ({
            tcyCount: document.querySelectorAll('.or-v-tcy').length,
            uprightCount: document.querySelectorAll('.or-v-upright').length,
            codeWrapped: document.querySelectorAll('code .or-v-tcy, code .or-v-upright').length,
            tcySample: Array.from(document.querySelectorAll('.or-v-tcy')).slice(0, 5).map(e => e.textContent),
        }));
        assert.ok(epubVertNums.tcyCount > 0, 'EPUB vertical-rl must wrap 2-digit numbers in .or-v-tcy');
        assert.ok(epubVertNums.uprightCount > 0, 'EPUB vertical-rl must wrap 1/3+ digit numbers in .or-v-upright');
        assert.equal(epubVertNums.codeWrapped, 0, 'EPUB vertical-rl must skip <code> blocks');

        // Restore horizontal before next book
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /横排|Horizontal/ }).click();
        await closeSettings(page);
        await page.getByTestId('reader-exit-btn').click();

        // ============================================================
        // 2. TXT Infinite Scroll (7 chapters, crosses MAX_INFINITE_WINDOW=5 trim) + Scroll<->Paginated + Font-size reflow + Vertical-RL
        // ============================================================
        await page.getByTestId('nav-tab-shelf').click();
        await page.getByTestId('shelf-view').getByText('seven-chapter-scroll').first().click();
        await page.getByTestId('txt-scroll-container').waitFor();
        await page.waitForTimeout(300);

        let txtMaxCh = 0;
        let txtPrevCh = 0;
        for (let step = 0; step < 75; step++) {
            const st = await page.evaluate(() => {
                const sc = document.querySelector('[data-testid="txt-scroll-container"]');
                sc.scrollTop += Math.round(sc.clientHeight * 0.92);
                const secs = Array.from(sc.querySelectorAll('section[data-chapter-index]'));
                const top = sc.getBoundingClientRect().top + 36;
                let active = 0;
                for (const s of secs) {
                    if (s.getBoundingClientRect().bottom >= top) {
                        active = Number(s.getAttribute('data-chapter-index'));
                        break;
                    }
                    active = Number(s.getAttribute('data-chapter-index'));
                }
                return {
                    scrollTop: sc.scrollTop,
                    active,
                    mounted: secs.map(s => Number(s.getAttribute('data-chapter-index'))),
                };
            });
            await page.waitForTimeout(80);
            assert.ok(
                st.active >= txtPrevCh,
                `TXT infinite scroll jumped backwards from ch ${txtPrevCh} to ch ${st.active} at step ${step}`,
            );
            txtPrevCh = st.active;
            if (st.active > txtMaxCh) txtMaxCh = st.active;
            if (txtMaxCh >= 5) break;
        }
        assert.ok(txtMaxCh >= 5, `TXT infinite scroll must smoothly reach chapter >= 5, got ${txtMaxCh}`);

        // Position at paragraph 18 of active chapter in TXT infinite scroll
        const txtAnchorBefore = await page.evaluate(() => {
            const sc = document.querySelector('[data-testid="txt-scroll-container"]');
            const secs = Array.from(sc.querySelectorAll('section[data-chapter-index]'));
            const top = sc.getBoundingClientRect().top + 36;
            const activeSec = secs.find(s => s.getBoundingClientRect().bottom >= top) ?? secs[0];
            const chIdx = Number(activeSec.getAttribute('data-chapter-index'));
            const p18 = activeSec.querySelector('[data-block-index="18"]');
            if (p18) {
                sc.scrollTop += p18.getBoundingClientRect().top - sc.getBoundingClientRect().top - 12;
            }
            return { chIdx, scrollTop: sc.scrollTop };
        });
        await page.waitForTimeout(250);

        // Switch TXT Scroll -> Paginated
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /翻页|Paginated/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(350);

        const txtPag1 = await page.evaluate(() => {
            const vp = document.querySelector('[data-testid="paginated-viewport"]');
            const cols = vp?.querySelector('[style*="translate3d"]');
            const heading = document.querySelector('[data-testid="txt-chapter-heading"]')?.textContent ?? '';
            return { heading, transform: cols?.style.transform ?? '' };
        });
        assert.match(
            txtPag1.heading,
            new RegExp(`第${txtAnchorBefore.chIdx + 1}章`),
            `TXT Scroll->Paginated lost active chapter (expected 第${txtAnchorBefore.chIdx + 1}章, got ${txtPag1.heading})`,
        );
        assert.notEqual(
            txtPag1.transform,
            'translate3d(0px, 0, 0)',
            `TXT Scroll->Paginated jumped to page 0! transform=${txtPag1.transform}`,
        );

        // Change font size while in paginated mode (Bug 4) -> must NOT reset to page 0!
        sheet = await openLayoutSettings(page);
        const fontSlider = sheet.locator('input[type="range"]').first();
        await fontSlider.fill('24');
        await fontSlider.dispatchEvent('change');
        await closeSettings(page);
        await page.waitForTimeout(350);

        const txtAfterFontResize = await page.evaluate(() => {
            const vp = document.querySelector('[data-testid="paginated-viewport"]');
            const cols = vp?.querySelector('[style*="translate3d"]');
            return cols?.style.transform ?? '';
        });
        assert.notEqual(
            txtAfterFontResize,
            'translate3d(0px, 0, 0)',
            `Changing font size in paginated mode reset to page 0! transform=${txtAfterFontResize}`,
        );

        // Switch TXT Paginated -> Scroll -> must NOT reset to chapter start!
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /滚动|Scroll/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(350);

        const txtBackScroll = await page.evaluate(() => {
            const sc = document.querySelector('[data-testid="txt-scroll-container"]');
            const secs = Array.from(sc.querySelectorAll('section[data-chapter-index]'));
            const top = sc.getBoundingClientRect().top + 36;
            const activeSec = secs.find(s => s.getBoundingClientRect().bottom >= top) ?? secs[0];
            const chIdx = Number(activeSec?.getAttribute('data-chapter-index') ?? -1);
            const firstVisibleBlock = Array.from(activeSec.querySelectorAll('[data-block-index]')).find(
                b => b.getBoundingClientRect().bottom >= sc.getBoundingClientRect().top + 12,
            );
            return {
                chIdx,
                scrollTop: sc.scrollTop,
                blockIndex: Number(firstVisibleBlock?.getAttribute('data-block-index') ?? -1),
            };
        });
        assert.equal(txtBackScroll.chIdx, txtAnchorBefore.chIdx);
        assert.ok(
            txtBackScroll.blockIndex >= 10,
            `TXT Paginated->Scroll jumped back toward chapter start (blockIndex=${txtBackScroll.blockIndex}, scrollTop=${txtBackScroll.scrollTop})`,
        );

        // Switch TXT to Vertical-RL Paginated -> verify TCY + upright numbers + non-zero page preservation
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /翻页|Paginated/ }).click();
        await sheet.getByRole('radio', { name: /竖排|Vertical/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(350);

        const txtVert = await page.evaluate(() => ({
            tcy: Array.from(document.querySelectorAll('.or-v-tcy')).slice(0, 6).map(e => e.textContent),
            upright: Array.from(document.querySelectorAll('.or-v-upright')).slice(0, 6).map(e => e.textContent),
        }));
        assert.ok(txtVert.tcy.includes('12') && txtVert.tcy.includes('99'), `TXT vertical TCY missing: ${JSON.stringify(txtVert)}`);
        assert.ok(txtVert.upright.includes('2026'), `TXT vertical upright missing 2026: ${JSON.stringify(txtVert)}`);

        // Restore horizontal + scroll for Markdown test
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /横排|Horizontal/ }).click();
        await sheet.getByRole('radio', { name: /滚动|Scroll/ }).click();
        await closeSettings(page);
        await page.getByTestId('reader-exit-btn').click();

        // ============================================================
        // 3. Markdown Scroll Highlight Stability (Bug 5) + Mode Switch + Vertical-RL Numbers
        // ============================================================
        await page.getByTestId('nav-tab-shelf').click();
        await page.getByTestId('shelf-view').getByText('long-md-notes').first().click();
        await page.getByTestId('md-scroll-container').waitFor();
        await page.waitForTimeout(300);

        // Scroll halfway down Markdown document
        const mdBeforeHl = await page.evaluate(() => {
            const sc = document.querySelector('[data-testid="md-scroll-container"]');
            sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.52);
            return sc.scrollTop;
        });
        await page.waitForTimeout(250);

        // Select text in a visible paragraph & click amber highlight button -> scrollTop MUST NOT jump back to 0!
        await page.evaluate(() => {
            const sc = document.querySelector('[data-testid="md-scroll-container"]');
            const top = sc.getBoundingClientRect().top + 40;
            const p = Array.from(sc.querySelectorAll('p[data-block-index]')).find(
                el => el.getBoundingClientRect().top >= top && (el.textContent ?? '').length > 20,
            );
            if (!p || !p.firstChild) throw new Error('No visible Markdown paragraph found');
            const range = document.createRange();
            range.setStart(p.firstChild, 0);
            range.setEnd(p.firstChild, 8);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        });
        await page.getByTestId('selection-popover').waitFor();
        await page.getByTestId('hl-swatch-amber').click();
        await page.waitForTimeout(350);

        const mdAfterHl = await page.evaluate(
            () => document.querySelector('[data-testid="md-scroll-container"]').scrollTop,
        );
        assert.ok(
            Math.abs(mdAfterHl - mdBeforeHl) < 40,
            `Markdown highlight jumped scrollTop from ${mdBeforeHl} to ${mdAfterHl}`,
        );

        // Switch Markdown Scroll -> Paginated -> Vertical-RL -> verify position kept & numbers formatted & code skipped!
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /翻页|Paginated/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(350);

        const mdPagTransform = await page.evaluate(() => {
            const vp = document.querySelector('[data-testid="paginated-viewport"]');
            const cols = vp?.querySelector('[style*="translate3d"]');
            return cols?.style.transform ?? '';
        });
        assert.notEqual(
            mdPagTransform,
            'translate3d(0px, 0, 0)',
            `Markdown Scroll->Paginated jumped to page 0! transform=${mdPagTransform}`,
        );

        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /竖排|Vertical/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(350);

        const mdVertNums = await page.evaluate(() => ({
            tcyCount: document.querySelectorAll('[data-testid="md-reader-content"] .or-v-tcy').length,
            uprightCount: document.querySelectorAll('[data-testid="md-reader-content"] .or-v-upright').length,
            codeWrapped: document.querySelectorAll('[data-testid="md-reader-content"] code .or-v-tcy, [data-testid="md-reader-content"] code .or-v-upright').length,
        }));
        assert.ok(mdVertNums.tcyCount > 0, 'Markdown vertical-rl must wrap 2-digit numbers in .or-v-tcy');
        assert.ok(mdVertNums.uprightCount > 0, 'Markdown vertical-rl must wrap 1/3+ digit numbers in .or-v-upright');
        assert.equal(mdVertNums.codeWrapped, 0, 'Markdown vertical-rl must skip <code> blocks');

        // ============================================================
        // 4. Full Review Regressions: EPUB Vertical-RL Scroll + Initial Scroll Restore + Update Checker UI
        // ============================================================
        // Reset direction back to horizontal & scroll mode, exit to shelf
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /横排|Horizontal/ }).click();
        await sheet.getByRole('radio', { name: /滚动|Scroll/ }).click();
        await closeSettings(page);
        await page.getByTestId('reader-exit-btn').click();

        // 4a. TXT Initial Scroll Restore on Reopen (Bug #1 from full code review)
        await page.getByTestId('nav-tab-shelf').click();
        await page.getByTestId('shelf-view').getByText('seven-chapter-scroll').first().click();
        await page.getByTestId('txt-scroll-container').waitFor();
        await page.waitForTimeout(350);

        const savedTxtScrollTop = await page.evaluate(() => {
            const sc = document.querySelector('[data-testid="txt-scroll-container"]');
            sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.45);
            return sc.scrollTop;
        });
        assert.ok(savedTxtScrollTop > 200, `Expected TXT scrollTop > 200, got ${savedTxtScrollTop}`);
        await page.waitForTimeout(450);

        // Exit & reopen same TXT book -> MUST restore near savedTxtScrollTop (NOT jump back to 0!)
        await page.getByTestId('reader-exit-btn').click();
        await page.getByTestId('nav-tab-shelf').click();
        await page.getByTestId('shelf-view').getByText('seven-chapter-scroll').first().click();
        await page.getByTestId('txt-scroll-container').waitFor();
        await page.waitForTimeout(450);

        const restoredTxtScrollTop = await page.evaluate(
            () => document.querySelector('[data-testid="txt-scroll-container"]')?.scrollTop ?? 0,
        );
        assert.ok(
            restoredTxtScrollTop > 120,
            `TXT initial scroll restore dropped back to top! saved=${savedTxtScrollTop}, restored=${restoredTxtScrollTop}`,
        );
        sheet = await openLayoutSettings(page);
        const tabs = sheet.getByRole('radiogroup').first().getByRole('radio');
        assert.equal(await sheet.getByRole('radiogroup').first().locator('[tabindex="0"]').count(), 1);
        await tabs.first().press('End');
        assert.equal(await tabs.last().getAttribute('aria-checked'), 'true');
        await page.keyboard.press('Home');
        await page.keyboard.press('ArrowRight');
        await page.getByTestId('typo-themes-panel').waitFor();
        await page.keyboard.press('ArrowLeft');
        assert.equal(await tabs.first().getAttribute('aria-checked'), 'true');
        await closeSettings(page);
        assert.equal(
            await page.getByTestId('txt-scroll-container').evaluate(el => el.scrollTop),
            restoredTxtScrollTop,
            'Arrow keys in the layout panel must not turn pages',
        );
        await page.getByTestId('reader-exit-btn').click();

        // 4b. EPUB Vertical-RL Scroll Mode (Bug #2 from full code review: html vs body dual scroll container)
        await page.getByTestId('nav-tab-shelf').click();
        await page.getByTestId('shelf-view').getByText('七章带图EPUB测试').first().click();
        await page.getByTestId('epub-reader-iframe').waitFor();
        await page.waitForTimeout(350);

        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /滚动|Scroll/ }).click();
        await sheet.getByRole('radio', { name: /竖排|Vertical/ }).click();
        await closeSettings(page);
        await page.waitForTimeout(450);

        const epubVertScrollFrame = await (
            await page.getByTestId('epub-reader-iframe').elementHandle()
        ).contentFrame();
        const epubVertMetrics = await epubVertScrollFrame.evaluate(() => {
            const maxScroll = document.documentElement.scrollWidth - window.innerWidth;
            window.scrollTo(-Math.min(400, Math.max(0, maxScroll)), 0);
            return {
                scrollWidth: document.documentElement.scrollWidth,
                innerWidth: window.innerWidth,
                maxScroll,
                scrollXAfter: window.scrollX,
            };
        });
        assert.ok(
            epubVertMetrics.maxScroll > 100,
            `EPUB vertical-rl scroll must overflow documentElement (maxScroll=${epubVertMetrics.maxScroll})`,
        );
        assert.ok(
            Math.abs(epubVertMetrics.scrollXAfter) > 50,
            `EPUB vertical-rl window.scrollTo failed (scrollX=${epubVertMetrics.scrollXAfter})`,
        );

        // Restore horizontal mode before exiting
        sheet = await openLayoutSettings(page);
        await sheet.getByRole('radio', { name: /横排|Horizontal/ }).click();
        await closeSettings(page);
        await page.getByTestId('reader-exit-btn').click();

        // 4c. Settings keyboard navigation, theme changes and form state
        await page.getByTestId('open-settings-btn').click();
        await verifySettingsControls(page);

        // 4d. Check for Updates & View Releases UI
        await page.route('https://api.github.com/repos/CRACKRAMMER/OmniReader/releases/latest', route =>
            route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    tag_name: 'v9.9.9',
                    name: 'OmniReader v9.9.9',
                    html_url: 'https://github.com/CRACKRAMMER/OmniReader/releases/tag/v9.9.9',
                    published_at: '2026-12-20T00:00:00Z',
                    body: '## What is New\n- Amazing new feature',
                }),
            }),
        );
        await page.getByTestId('open-settings-btn').click();
        await page.getByTestId('settings-modal').waitFor();
        await page.getByTestId('settings-tab-data').click();
        await page.getByTestId('check-updates-btn').waitFor();
        await page.getByTestId('open-releases-btn').waitFor();
        await page.getByTestId('check-updates-btn').click();
        await page.getByTestId('update-check-result').waitFor();
        const updateStatus = await page
            .getByTestId('update-check-result')
            .getAttribute('data-update-status');
        assert.equal(updateStatus, 'update-available', 'Expected update-available banner for v9.9.9');
        await page.getByTestId('download-update-btn').waitFor();

        const dialogs = await browser.newPage({
            viewport: { width: 400, height: 700 },
            serviceWorkers: 'block',
        });
        dialogs.on('pageerror', err => errors.push(err.message));
        await dialogs.goto(spa.url);
        await verifyWorkspaceLayers(dialogs);
        await dialogs.close();

        const controls = await browser.newPage({ hasTouch: true, serviceWorkers: 'block' });
        controls.on('pageerror', err => errors.push(err.message));
        await controls.goto(spa.url);
        for (const width of [639, 640]) {
            for (const count of [5, 6]) await verifySourceControls(controls, width, count);
        }
        await verifySelectHandoff(controls);
        await controls.close();

        assert.deepEqual(errors, [], `Unexpected browser errors: ${errors.join('; ')}`);
        console.log(
            'PASS: Reader Stability + Full Review Regression + Update Checker E2E',
        );
    } finally {
        await browser.close();
        spa.server.close();
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
