import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { buildTxtStructure } from '../src/services/textReader.ts';
import { parseEpub } from '../src/services/epubParser.ts';
import {
    buildInitialLocatorForPayload,
    findFirstReadableChapterIndex,
} from '../src/stores/readerStore.ts';
import {
    resolveBoundaryOverscroll,
    resolveHorizontalSwipe,
    resolveTapAction,
    resolveTapZone,
} from '../src/utils/readerGestures.ts';
import { formatClockTime, readDeviceBattery } from '../src/services/deviceStatus.ts';
import { DEFAULT_READER_PREFERENCES, mergeReaderPreferences } from '../src/storage/repositories.ts';
import {
    isColorDark,
    resolvePdfPageThemeStyle,
    resolveReaderPalette,
} from '../src/utils/readerThemes.ts';

function withDom(fn) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevDOMParser = globalThis.DOMParser;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.DOMParser = dom.window.DOMParser;
    return Promise.resolve()
        .then(() => fn(dom.window))
        .finally(() => {
            globalThis.window = prevWindow;
            globalThis.document = prevDocument;
            globalThis.DOMParser = prevDOMParser;
            dom.window.close();
        });
}

test('buildTxtStructure drops BOM and whitespace-only preface before first heading so chapter 0 is never blank', () => {
    const raw = '\uFEFF\n   \n\r\n第一章 初见\n清晨的阳光照进书房。\n\n第二章 远行\n船只离开港口。';
    const structure = buildTxtStructure(raw);
    assert.equal(structure.chapters.length, 2);
    assert.equal(structure.chapters[0].title, '第一章 初见');
    assert.ok(structure.chapters[0].paragraphs.some(p => p.includes('清晨的阳光')));

    const noHeading = '\n\n   \n清晨的风吹过窗口。\n午后的阳光洒在桌面。';
    const plain = buildTxtStructure(noHeading);
    assert.equal(plain.chapters.length, 1);
    assert.equal(plain.chapters[0].paragraphs[0], '清晨的风吹过窗口。');
});

test('parseEpub skips empty blank spacer spine items and converts single-image SVG cover wrappers to responsive <img>', async () => {
    const zip = new JSZip();
    zip.file(
        'META-INF/container.xml',
        `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    );
    zip.file(
        'OEBPS/content.opf',
        `<?xml version="1.0" encoding="utf-8"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="2.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>Cover Test</dc:title>
          </metadata>
          <manifest>
            <item id="blank" href="blank.xhtml" media-type="application/xhtml+xml"/>
            <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
            <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
            <item id="cover-img" href="images/cover.png" media-type="image/png"/>
          </manifest>
          <spine>
            <itemref idref="blank"/>
            <itemref idref="cover" linear="no"/>
            <itemref idref="ch1"/>
          </spine>
        </package>`,
    );
    zip.file('OEBPS/blank.xhtml', '<html><body>   <div>   </div> </body></html>');
    zip.file(
        'OEBPS/cover.xhtml',
        `<html><head><title>Cover</title></head><body><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 800" width="100%" height="100%"><image width="600" height="800" xlink:href="images/cover.png"/></svg></body></html>`,
    );
    zip.file(
        'OEBPS/ch1.xhtml',
        '<html><head><title>Chapter One</title></head><body><h1>Chapter One</h1><p>Actual reading prose.</p></body></html>',
    );
    zip.file('OEBPS/images/cover.png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));

    const bytes = await zip.generateAsync({ type: 'uint8array' });
    await withDom(async () => {
        const parsed = await parseEpub(bytes.buffer);
        // Blank spacer chapter is dropped completely
        assert.equal(parsed.chapters.length, 2);
        assert.equal(parsed.chapters[0].href, 'OEBPS/cover.xhtml');
        assert.equal(parsed.chapters[0].linear, false);
        // SVG wrapper converted into responsive figure + img preserving data-epub-asset
        assert.match(parsed.chapters[0].html, /<figure[^>]*class="or-epub-cover"/);
        assert.match(parsed.chapters[0].html, /<img[^>]*data-epub-asset="OEBPS\/images\/cover\.png"/);
        assert.equal(parsed.chapters[1].href, 'OEBPS/ch1.xhtml');
        assert.equal(parsed.chapters[1].linear, true);

        // First-open locator prefers the first linear readable chapter (ch1) over non-linear cover
        const payload = {
            id: 'book:epub:test',
            format: 'epub',
            epubChapters: parsed.chapters,
            toc: parsed.toc,
        };
        assert.equal(findFirstReadableChapterIndex(payload), 1);
        const initial = buildInitialLocatorForPayload(payload);
        assert.equal(initial.chapterIndex, 1);
        assert.equal(initial.chapterTitle, 'Chapter One');
    });
});

test('findFirstReadableChapterIndex skips legacy empty chapter 0 in already-cached TXT payloads', () => {
    const legacyPayload = {
        id: 'book:txt:legacy',
        format: 'txt',
        totalParagraphs: 3,
        toc: [],
        txtChapters: [
            { index: 0, title: '正文', startBlock: 0, startCharOffset: 0, paragraphs: ['', '   '] },
            {
                index: 1,
                title: '第一章',
                startBlock: 2,
                startCharOffset: 4,
                paragraphs: ['第一章', '正文开始。'],
            },
        ],
    };
    assert.equal(findFirstReadableChapterIndex(legacyPayload), 1);
    const locator = buildInitialLocatorForPayload(legacyPayload);
    assert.equal(locator.chapterIndex, 1);
    assert.equal(locator.chapterTitle, '第一章');
});

test('3-zone tap, horizontal swipe and boundary overscroll gestures respect direction and toggle', () => {
    assert.equal(resolveTapZone(0.15), 'left');
    assert.equal(resolveTapZone(0.5), 'center');
    assert.equal(resolveTapZone(0.85), 'right');

    // Horizontal LTR
    assert.equal(resolveTapAction(0.2, { isVerticalRtl: false, tapZonesEnabled: true }), 'prev');
    assert.equal(
        resolveTapAction(0.5, { isVerticalRtl: false, tapZonesEnabled: true }),
        'toggle-chrome',
    );
    assert.equal(resolveTapAction(0.8, { isVerticalRtl: false, tapZonesEnabled: true }), 'next');

    // HK/TW Vertical-RL mirrors left/right
    assert.equal(resolveTapAction(0.2, { isVerticalRtl: true, tapZonesEnabled: true }), 'next');
    assert.equal(resolveTapAction(0.8, { isVerticalRtl: true, tapZonesEnabled: true }), 'prev');

    // When tap zones disabled, tapping anywhere toggles chrome
    assert.equal(
        resolveTapAction(0.1, { isVerticalRtl: false, tapZonesEnabled: false }),
        'toggle-chrome',
    );

    // Horizontal swipe requires angle dominance over vertical scroll
    assert.equal(resolveHorizontalSwipe(-80, 10, { isVerticalRtl: false }), 'next');
    assert.equal(resolveHorizontalSwipe(80, 10, { isVerticalRtl: false }), 'prev');
    assert.equal(resolveHorizontalSwipe(-80, 10, { isVerticalRtl: true }), 'prev');
    assert.equal(resolveHorizontalSwipe(-80, 90, { isVerticalRtl: false }), null);
    assert.equal(resolveHorizontalSwipe(-20, 0, { isVerticalRtl: false }), null);

    // Boundary overscroll in scroll mode
    assert.equal(resolveBoundaryOverscroll(-80, 10, { atTop: false, atBottom: true }), 'next');
    assert.equal(resolveBoundaryOverscroll(80, 10, { atTop: true, atBottom: false }), 'prev');
    assert.equal(resolveBoundaryOverscroll(-80, 10, { atTop: false, atBottom: false }), null);
});

test('DEFAULT_READER_PREFERENCES defaults to horizontal swipe paging and mergeReaderPreferences preserves nested statusBar', () => {
    assert.equal(DEFAULT_READER_PREFERENCES.paginationMode, 'paginated-single');
    assert.equal(DEFAULT_READER_PREFERENCES.tapZonesEnabled, true);
    assert.equal(DEFAULT_READER_PREFERENCES.statusBar.enabled, true);
    assert.equal(DEFAULT_READER_PREFERENCES.showSystemStatusBar, false);

    const merged = mergeReaderPreferences({
        theme: 'dark',
        statusBar: { enabled: true, showChapter: false, progressMode: 'book', showClock: true, showBattery: false },
    });
    assert.equal(merged.theme, 'dark');
    assert.equal(merged.statusBar.showChapter, false);
    assert.equal(merged.statusBar.progressMode, 'book');
    assert.equal(merged.statusBar.showBattery, false);

    // Older persisted prefs without statusBar inherit full defaults
    const legacyMerged = mergeReaderPreferences({ theme: 'sepia' });
    assert.equal(legacyMerged.statusBar.enabled, true);
    assert.equal(legacyMerged.statusBar.progressMode, 'both');
});

test('formatClockTime and readDeviceBattery work with Android native bridge', async () => {
    const sampleDate = new Date(2026, 5, 1, 9, 5, 0);
    assert.equal(formatClockTime(sampleDate), '09:05');

    await withDom(async win => {
        win.OmniReaderAndroid = {
            getBatteryInfo: () => JSON.stringify({ level: 78, charging: true }),
        };
        const info = await readDeviceBattery();
        assert.deepEqual(info, { level: 78, charging: true });
    });
});

test('resolvePdfPageThemeStyle adapts PDF pages to light, sepia, dark, OLED, and original-color modes', () => {
    const paperPal = resolveReaderPalette({ theme: 'light', readerTheme: 'paper' });
    const sepiaPal = resolveReaderPalette({ theme: 'sepia', readerTheme: 'sepia' });
    const darkPal = resolveReaderPalette({ theme: 'dark', readerTheme: 'forest' });
    const oledPal = resolveReaderPalette({ theme: 'dark', readerTheme: 'oled' });
    const customDark = resolveReaderPalette({
        theme: 'light',
        readerTheme: 'paper',
        useCustomColors: true,
        customBgColor: '#12151a',
        customTextColor: '#e8eaed',
    });

    assert.equal(paperPal.isDark, false);
    assert.equal(sepiaPal.isDark, false);
    assert.equal(darkPal.isDark, true);
    assert.equal(oledPal.isDark, true);
    assert.equal(customDark.isDark, true);
    assert.equal(isColorDark('#fdf6e3'), false);

    // Original white paper mode ignores theme background/inversion
    const orig = resolvePdfPageThemeStyle(darkPal, false);
    assert.equal(orig.containerBg, '#ffffff');
    assert.equal(orig.canvasBlendMode, 'normal');
    assert.equal(orig.canvasFilter, undefined);

    // Light / Sepia themes tint paper seamlessly via multiply blend
    const sepiaStyle = resolvePdfPageThemeStyle(sepiaPal, true);
    assert.equal(sepiaStyle.containerBg, sepiaPal.bg);
    assert.equal(sepiaStyle.canvasBlendMode, 'multiply');
    assert.equal(sepiaStyle.canvasFilter, undefined);
    assert.equal(sepiaStyle.highlightBlendMode, 'multiply');

    // Dark & OLED themes apply hue-preserving inversion + screen highlights
    const darkStyle = resolvePdfPageThemeStyle(darkPal, true);
    assert.equal(darkStyle.containerBg, darkPal.bg);
    assert.match(darkStyle.canvasFilter ?? '', /invert\(0\.88\)/);
    assert.match(darkStyle.canvasFilter ?? '', /hue-rotate\(180deg\)/);
    assert.equal(darkStyle.highlightBlendMode, 'screen');

    const oledStyle = resolvePdfPageThemeStyle(oledPal, true);
    assert.equal(oledStyle.containerBg, '#000000');
    assert.match(oledStyle.canvasFilter ?? '', /invert\(1\)/);
});
