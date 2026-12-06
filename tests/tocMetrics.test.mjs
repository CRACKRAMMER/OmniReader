import test from 'node:test';
import assert from 'node:assert/strict';
import {
    computeTocChapterMetrics,
    countTextUnits,
    formatTocMetaLabel,
    formatWordUnits,
} from '../src/utils/tocMetrics.ts';
import { extractMarkdownTocFromBlocks } from '../src/utils/markdownBlocks.ts';

test('countTextUnits accurately counts CJK, Latin, and mixed text', () => {
    const zh = countTextUnits('第一章 窗外下着细雨，灯光柔和。');
    assert.equal(zh.cjkCount, 13);
    assert.equal(zh.latinWords, 0);
    assert.equal(zh.total, 13);
    assert.equal(zh.isCjkDominant, true);

    const en = countTextUnits("It's a well-known fact that Pride and Prejudice has 100 chapters.");
    assert.equal(en.cjkCount, 0);
    assert.equal(en.latinWords, 11);
    assert.equal(en.isCjkDominant, false);

    const mixed = countTextUnits('使用 OmniVault 管理多书库');
    assert.equal(mixed.cjkCount, 7);
    assert.equal(mixed.latinWords, 1);
    assert.equal(mixed.total, 8);
    assert.equal(mixed.isCjkDominant, true);
});

test('formatWordUnits formats compact CJK and Latin counts across locales', () => {
    assert.equal(formatWordUnits(680, true, 'zh-CN'), '680字');
    assert.equal(formatWordUnits(3200, true, 'zh-CN'), '3.2千字');
    assert.equal(formatWordUnits(14000, true, 'zh-CN'), '1.4万字');
    assert.equal(formatWordUnits(2400, false, 'zh-CN'), '2.4k词');
    assert.equal(formatWordUnits(2400, false, 'en'), '2.4k w');
    assert.equal(formatWordUnits(800, true, 'en'), '800 ch');
});

test('computeTocChapterMetrics computes TXT, EPUB, Markdown, and PDF metrics accurately', () => {
    // 1. TXT payload
    const txtPayload = {
        id: 'book:txt:1',
        format: 'txt',
        totalParagraphs: 3,
        txtChapters: [
            { index: 0, title: '第一章', startBlock: 0, startCharOffset: 0, paragraphs: ['这是一段中文测试内容。'.repeat(120)] },
            { index: 1, title: '第二章', startBlock: 1, startCharOffset: 100, paragraphs: ['简短结尾'] },
        ],
        toc: [
            {
                id: 'ch-0',
                title: '第一章',
                level: 0,
                locator: { chapterIndex: 0, blockIndex: 0, charOffset: 0, blockProgress: 0, percentage: 0.1 },
            },
            {
                id: 'ch-1',
                title: '第二章',
                level: 0,
                locator: { chapterIndex: 1, blockIndex: 1, charOffset: 100, blockProgress: 0, percentage: 0.85 },
            },
        ],
    };
    const txtMetrics = computeTocChapterMetrics(txtPayload, txtPayload.toc);
    assert.equal(txtMetrics.get('ch-0')?.units, 1200);
    assert.equal(formatTocMetaLabel(txtMetrics.get('ch-0'), 'wordCount', 'zh-CN', 'txt'), '1.2千字');
    assert.equal(formatTocMetaLabel(txtMetrics.get('ch-0'), 'percentage', 'zh-CN', 'txt'), '10%');
    assert.equal(
        formatTocMetaLabel(txtMetrics.get('ch-0'), 'wordCountAndPct', 'zh-CN', 'txt'),
        '1.2千字 · 10%',
    );
    assert.equal(formatTocMetaLabel(txtMetrics.get('ch-0'), 'readingTime', 'zh-CN', 'txt'), '约3分钟');
    assert.equal(formatTocMetaLabel(txtMetrics.get('ch-0'), 'none', 'zh-CN', 'txt'), '');
    assert.equal(formatTocMetaLabel(txtMetrics.get('ch-1'), 'readingTime', 'zh-CN', 'txt'), '<1分钟');

    // 2. Markdown section slicing
    const md = '# Intro\n\nHello world from OmniReader.\n\n# Chapter Two\n\nSecond section has more words here.\n';
    const mdToc = extractMarkdownTocFromBlocks(md);
    const mdMetrics = computeTocChapterMetrics(
        { id: 'book:md:1', format: 'md', markdown: md, toc: mdToc },
        mdToc,
    );
    assert.equal(mdMetrics.get('md-toc-0')?.units, 5); // Intro + Hello world from OmniReader
    assert.equal(mdMetrics.get('md-toc-1')?.units, 8); // Chapter Two + Second section has more words here

    // 3. PDF page label fallback
    const pdfToc = [
        {
            id: 'pdf-0',
            title: 'Preface',
            level: 0,
            locator: { chapterIndex: 11, blockIndex: 0, charOffset: 0, blockProgress: 0, percentage: 0.42 },
        },
    ];
    const pdfMetrics = computeTocChapterMetrics(
        { id: 'book:pdf:1', format: 'pdf', pdfBytes: new Uint8Array(), toc: pdfToc },
        pdfToc,
        [],
    );
    assert.equal(formatTocMetaLabel(pdfMetrics.get('pdf-0'), 'wordCount', 'zh-CN', 'pdf'), '第12页');
    assert.equal(formatTocMetaLabel(pdfMetrics.get('pdf-0'), 'wordCountAndPct', 'en', 'pdf'), 'P.12 · 42%');
});
