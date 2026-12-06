import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
globalThis.DOMParser = dom.window.DOMParser;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.Node = dom.window.Node;

const {
    convertChineseText,
    convertHtmlTextNodes,
    ensureScriptConverter,
} = await import('../src/services/chineseScript.ts');
const { searchBookChapters } = await import('../src/utils/search.ts');

test('Simplified (default) and Traditional conversion preserve exact UTF-16 string length for highlight alignment', async () => {
    const tradSample = '繁體中文閱讀器測試：臺灣香港豎版排版、圖書館書架與筆記批註！English 123.';
    const simpSample = '简体中文阅读器测试：台湾香港竖版排版、图书馆书架与笔记批注！English 123.';

    const toHans = await ensureScriptConverter('zh-Hans');
    const toHant = await ensureScriptConverter('zh-Hant');
    const orig = await ensureScriptConverter('original');

    const hansOut = toHans(tradSample);
    assert.equal(hansOut.length, tradSample.length);
    assert.ok(hansOut.includes('简体') || hansOut.includes('繁体中文阅读器测试'));
    assert.ok(hansOut.includes('图书馆书架'));
    assert.ok(hansOut.endsWith('English 123.'));

    const hantOut = toHant(simpSample);
    assert.equal(hantOut.length, simpSample.length);
    assert.ok(hantOut.includes('簡體中文閱讀器測試'));
    assert.ok(hantOut.includes('圖書館書架'));
    assert.ok(hantOut.endsWith('English 123.'));

    assert.equal(orig(tradSample), tradSample);
    assert.equal(await convertChineseText(tradSample, 'original'), tradSample);
});

test('convertHtmlTextNodes transforms prose while keeping <code> and <pre> intact', async () => {
    const toHant = await ensureScriptConverter('zh-Hant');
    const html =
        '<p data-block-index="0">阅读器正文支持简繁切换</p><pre><code>const 简体变量 = "阅读器代码不变";</code></pre>';
    const transformed = convertHtmlTextNodes(html, toHant);

    assert.ok(transformed.includes('閱讀器正文支持簡繁切換'));
    assert.ok(transformed.includes('const 简体变量 = "阅读器代码不变";'));
    assert.ok(transformed.includes('data-block-index="0"'));
});

test('cross-script search finds Traditional passages using Simplified query with accurate charOffset', async () => {
    const toHans = await ensureScriptConverter('zh-Hans');
    const toHant = await ensureScriptConverter('zh-Hant');
    const chapters = [
        {
            chapterIndex: 0,
            chapterTitle: '第一章 繁體書房',
            blocks: [
                {
                    blockIndex: 0,
                    text: '這是一段關於臺灣圖書館與閱讀器的長篇測試文字。',
                },
            ],
        },
    ];

    const hits = searchBookChapters(chapters, '图书馆', 20, {
        normalize: toHans,
        formatDisplay: toHant,
    });

    assert.equal(hits.length, 1);
    assert.equal(hits[0].locator.charOffset, 8);
    assert.equal(hits[0].locator.charLength, 3);
    assert.equal(
        chapters[0].blocks[0].text.slice(hits[0].locator.charOffset, hits[0].locator.charOffset + 3),
        '圖書館',
    );
});
