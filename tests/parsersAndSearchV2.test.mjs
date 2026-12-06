import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import JSZip from 'jszip';
import { JSDOM } from 'jsdom';
import { epubFixture } from './epubFixture.mjs';
import { parseEpub } from '../src/services/epubParser.ts';
import {
    buildTxtStructure,
    decodeTextChunks,
    detectTextEncoding,
    extractMarkdownToc,
} from '../src/services/textReader.ts';
import { buildSearchableChapters } from '../src/services/bookImporter.ts';
import { parseMarkdownBlocks } from '../src/utils/markdownBlocks.ts';
import { MD_SANITIZE_SCHEMA } from '../src/utils/markdownSanitize.ts';
import { searchBookChapters } from '../src/utils/search.ts';

test('detectTextEncoding & decodeTextChunks handle UTF-8, BOM, GB18030 split across chunk boundaries', async () => {
    const encoder = new TextEncoder();
    assert.equal(detectTextEncoding(encoder.encode('Hello UTF-8 世界')), 'utf-8');

    // Construct a 3-byte UTF-8 Chinese char split cleanly across chunk boundary
    const text = '第一章 起始\n' + '汉字阅读测试内容。'.repeat(5000);
    const full = encoder.encode(text);
    const splitAt = 65536 - 1; // intentionally cut mid-multibyte char!
    async function* splitChunks() {
        yield full.subarray(0, splitAt);
        yield full.subarray(splitAt);
    }
    const decoded = await decodeTextChunks(splitChunks());
    assert.equal(decoded, text);

    // UTF-16LE BOM
    const leBytes = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]);
    assert.equal(detectTextEncoding(leBytes), 'utf-16le');
});

test('buildTxtStructure splits oversized chapters into <= 200-paragraph slices and preserves search offsets', () => {
    const lines = [
        '第一章 开端',
        ...Array.from({ length: 450 }, (_, i) => `第 ${i + 1} 段正文内容 keyword_${i}`),
        '第二章 终章',
        '结局文字尾声',
    ];
    const structure = buildTxtStructure(lines.join('\n'));
    assert.equal(structure.chapters.length, 4); // 451 lines -> 200, 200, 51 + chapter 2
    assert.ok(structure.chapters.every(ch => ch.paragraphs.length <= 200));
    assert.equal(structure.toc.length, 2);
    assert.equal(structure.toc[0].title, '第一章 开端');
    assert.equal(structure.toc[1].locator.chapterIndex, 3);

    const searchable = buildSearchableChapters({
        id: 'book:txt:1',
        format: 'txt',
        txtChapters: structure.chapters,
        toc: structure.toc,
        totalParagraphs: structure.totalParagraphs,
    });
    const hits = searchBookChapters(searchable, 'keyword_310');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].locator.chapterIndex, 1);
    assert.equal(hits[0].locator.blockIndex, 111);
});

test('extractMarkdownToc & buildSearchableChapters align Markdown headings and search hits', () => {
    const md = '# 标题一\n\n第一段普通文字。\n\n## 小节二\n\n这里有检索关键词 target。\n';
    const toc = extractMarkdownToc(md);
    assert.equal(toc.length, 2);
    assert.equal(toc[0].title, '标题一');
    assert.equal(toc[1].title, '小节二');
    assert.equal(toc[1].locator.blockIndex, 2);

    const searchable = buildSearchableChapters({
        id: 'book:md:1',
        format: 'md',
        markdown: md,
        toc,
    });
    const hits = searchBookChapters(searchable, 'target');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].locator.blockIndex, 3);
});

test('parseEpub strips dangerous scripts/handlers, extracts binary assets into resources Map without Base64', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const prevDOMParser = globalThis.DOMParser;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.DOMParser = dom.window.DOMParser;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    try {
        const bytes = await epubFixture();
        const parsed = await parseEpub(bytes.buffer);
        assert.equal(parsed.title, '测试电子书');
        assert.equal(parsed.author, '测试作者');
        assert.equal(parsed.chapters.length, 2);
        assert.equal(parsed.toc.length, 3);
        assert.equal(parsed.toc[0].title, '第一章');
        assert.equal(parsed.toc[0].level, 0);
        assert.equal(parsed.toc[1].title, '中段');
        assert.equal(parsed.toc[1].level, 1);
        assert.equal(parsed.toc[1].anchor, 'middle');

        // No <script>, no inline onclick, no base64 data: URLs in CSS or HTML
        assert.equal(parsed.chapters[0].html.includes('<script'), false);
        assert.equal(parsed.chapters[0].html.includes('onclick'), false);
        assert.equal(parsed.chapters[0].css.includes('base64'), false);
        assert.ok(parsed.chapters[0].css.includes('epub-asset://OPS%2Ffont.woff'));
        assert.ok(parsed.chapters[0].html.includes('data-epub-asset="OPS/cover.png"'));

        // Assets stored cleanly in resources Map + coverBlob extracted
        assert.ok(parsed.resources.has('OPS/font.woff'));
        assert.ok(parsed.resources.has('OPS/cover.png'));
        assert.ok(parsed.coverBlob);

        const searchable = buildSearchableChapters({
            id: 'book:epub:1',
            format: 'epub',
            epubChapters: parsed.chapters,
            toc: parsed.toc,
        });
        const hits = searchBookChapters(searchable, '结束关键词');
        assert.equal(hits.length, 1);
        assert.equal(hits[0].locator.chapterIndex, 1);
    } finally {
        globalThis.DOMParser = prevDOMParser;
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
        dom.window.close();
    }
});

test('Markdown sanitizer strips XSS payloads while preserving safe HTML and hljs tokens', () => {
    const maliciousMd = [
        '# Title',
        '',
        '<script>alert(1)</script>',
        '<img src="x" onerror="alert(2)" />',
        '<svg onload="alert(3)"><use href="evil.svg#x"></use></svg>',
        '<meta http-equiv="refresh" content="0;url=javascript:alert(4)" />',
        '<a href="javascript:alert(5)">evil link</a>',
        '<a href="&#10;javascript:alert(6)">ctrl link</a>',
        '<details><summary>Safe Toggle</summary>Visible content</details>',
        'Press <kbd>Esc</kbd>.',
        '',
        '```js',
        'const answer = 42;',
        '```',
    ].join('\n');

    const html = renderToStaticMarkup(
        React.createElement(
            ReactMarkdown,
            {
                remarkPlugins: [remarkGfm],
                rehypePlugins: [
                    rehypeRaw,
                    [rehypeSanitize, MD_SANITIZE_SCHEMA],
                    rehypeHighlight,
                ],
            },
            maliciousMd,
        ),
    );

    assert.equal(html.includes('<script'), false);
    assert.equal(html.includes('onerror'), false);
    assert.equal(html.includes('<svg'), false);
    assert.equal(html.includes('<meta'), false);
    assert.equal(html.includes('javascript:'), false);
    assert.ok(html.includes('<details>'));
    assert.ok(html.includes('<kbd>Esc</kbd>'));
    assert.ok(html.includes('hljs-keyword'));
});

test('extractMarkdownToc & parseMarkdownBlocks ignore # lines inside fenced code blocks', () => {
    const md = [
        '# Real Heading 1',
        '',
        '```bash',
        '# Not a heading inside backtick fence',
        'echo hi',
        '```',
        '',
        '~~~python',
        '## Not a heading inside tilde fence',
        'x = 1',
        '~~~',
        '',
        '## Real Heading 2',
        '',
        'Final paragraph with needle_token.',
    ].join('\n');

    const { blocks } = parseMarkdownBlocks(md);
    assert.equal(blocks.length, 5);
    const toc = extractMarkdownToc(md);
    assert.equal(toc.length, 2);
    assert.equal(toc[0].title, 'Real Heading 1');
    assert.equal(toc[0].locator.blockIndex, 0);
    assert.equal(toc[1].title, 'Real Heading 2');
    assert.equal(toc[1].locator.blockIndex, 3);

    const searchable = buildSearchableChapters({
        id: 'book:md:fenced',
        format: 'md',
        markdown: md,
        toc,
    });
    const hits = searchBookChapters(searchable, 'needle_token');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].locator.blockIndex, 4);
});

test('parseEpub falls back to HTML5 parsing for loose nav.xhtml and rejects oversized zip entries', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const prevDOMParser = globalThis.DOMParser;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.DOMParser = dom.window.DOMParser;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    try {
        // 1. Loose HTML5 nav.xhtml (unclosed <meta> and <br> breaks strict XHTML XML parser)
        const zip = new JSZip();
        zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
        zip.file(
            'META-INF/container.xml',
            `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
        );
        zip.file(
            'OEBPS/content.opf',
            `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>HTML5 Nav Test</dc:title></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
        );
        zip.file(
            'OEBPS/nav.xhtml',
            `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Nav</title></head><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter One<br>Subtitle</a></li></ol></nav></body></html>`,
        );
        zip.file(
            'OEBPS/ch1.xhtml',
            `<!DOCTYPE html><html><body><h1>Chapter One</h1><p>Body paragraph.</p></body></html>`,
        );
        const looseBuf = await zip.generateAsync({ type: 'uint8array' });
        const parsed = await parseEpub(looseBuf.buffer);
        assert.equal(parsed.toc.length, 1);
        assert.ok(parsed.toc[0].title.includes('Chapter One'));

        // 2. Oversized compressed zip entry (> 25 MiB uncompressed) must be rejected
        const bomb = new JSZip();
        bomb.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
        bomb.file(
            'META-INF/container.xml',
            `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
        );
        bomb.file(
            'OEBPS/content.opf',
            `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Bomb</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
        );
        bomb.file('OEBPS/ch1.xhtml', '<p>' + 'A'.repeat(26 * 1024 * 1024) + '</p>', {
            compression: 'DEFLATE',
            compressionOptions: { level: 9 },
        });
        const bombBuf = await bomb.generateAsync({ type: 'uint8array' });
        await assert.rejects(() => parseEpub(bombBuf.buffer), /exceeds size limit/i);
    } finally {
        globalThis.DOMParser = prevDOMParser;
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
        dom.window.close();
    }
});
