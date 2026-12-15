import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import http from 'node:http';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { chromium } from 'playwright';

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

async function run() {
    const spa = await startSpaServer();
    const browser = await chromium.launch({
        headless: true,
        executablePath: resolveChromiumExecutable(),
    });
    const errors = [];

    try {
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

        // 4c. Check for Updates & View Releases UI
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
