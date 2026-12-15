import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
    applyHighlightsInContainer,
    clearHighlightsInContainer,
    resolveDomSelection,
} from '../src/utils/domHighlights.ts';
import { resolveVerticalBoundaryOverscroll } from '../src/utils/readerGestures.ts';
import {
    computeSnappedVerticalStops,
    findVerticalPageIndex,
} from '../src/utils/readingAnchor.ts';
import {
    createRehypeVerticalNumbersPlugin,
    decorateVerticalNumbersInHtml,
    segmentVerticalNumbers,
} from '../src/utils/verticalTypography.ts';

test('vertical-rl number segmentation follows Chinese publishing standard and preserves exact UTF-16 length', () => {
    const samples = [
        '第8章 2026年3月5日',
        '第12章 12月25日 达成99%目标',
        '公元1000年至2026年共1026年',
        '圆周率约3.14，版本v2.1.0，日期2026-12-15，时间12:30，金额1,000元，距离20km，纸张A4',
        '（12）「8」1、开篇第一句',
    ];

    for (const s of samples) {
        const segs = segmentVerticalNumbers(s);
        assert.equal(
            segs.map(seg => seg.text).join(''),
            s,
            `UTF-16 invariant broken for: ${s}`,
        );
    }

    const ch12 = segmentVerticalNumbers('第12章 2026年3月5日 99%');
    assert.deepEqual(
        ch12.filter(s => s.kind !== 'plain'),
        [
            { text: '12', kind: 'tcy' },
            { text: '2026', kind: 'upright' },
            { text: '3', kind: 'upright' },
            { text: '5', kind: 'upright' },
            { text: '99', kind: 'tcy' },
        ],
    );

    const technical = segmentVerticalNumbers('3.14 v2.1.0 2026-12-15 12:30 1,000 20km A4 HTTP2 id_12');
    assert.deepEqual(
        technical.filter(s => s.kind !== 'plain'),
        [],
        'Technical/compound numbers and Latin-attached tokens must remain sideways plain',
    );
});

test('decorateVerticalNumbersInHtml skips code/pre and keeps domHighlights UTF-16 offsets 100% aligned', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const prevDOMParser = globalThis.DOMParser;
    const prevNodeFilter = globalThis.NodeFilter;
    const prevNode = globalThis.Node;
    globalThis.DOMParser = dom.window.DOMParser;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.Node = dom.window.Node;

    try {
        const raw =
            '<p data-block-index="0">第12章记录了2026年3月5日和3.14与v2.1.0。</p><pre><code>const x = 12; const y = 2026;</code></pre>';
        const decorated = decorateVerticalNumbersInHtml(raw);
        dom.window.document.body.innerHTML = decorated;

        const p = dom.window.document.querySelector('p');
        const code = dom.window.document.querySelector('code');
        assert.ok(p && code);

        assert.equal(p.textContent, '第12章记录了2026年3月5日和3.14与v2.1.0。');
        assert.deepEqual(
            Array.from(p.querySelectorAll('.or-v-tcy')).map(el => el.textContent),
            ['12'],
        );
        assert.deepEqual(
            Array.from(p.querySelectorAll('.or-v-upright')).map(el => el.textContent),
            ['2026', '3', '5'],
        );
        assert.equal(code.querySelectorAll('.or-v-tcy, .or-v-upright').length, 0);

        // Apply a highlight spanning right across `<span class="or-v-tcy">12</span>` and `<span class="or-v-upright">2026</span>`
        const ann = {
            id: 'ann_v_1',
            bookId: 'b1',
            kind: 'highlight',
            color: 'amber',
            quote: '12章记录了2026',
            note: '',
            locator: {
                chapterIndex: 0,
                blockIndex: 0,
                charOffset: 1,
                charLength: 10,
                blockProgress: 0,
                percentage: 0,
            },
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
            dirty: false,
        };
        applyHighlightsInContainer(dom.window.document.body, 0, [ann]);
        const highlightedText = Array.from(p.querySelectorAll('mark.or-hl'))
            .map(m => m.textContent)
            .join('');
        assert.equal(highlightedText, '12章记录了2026');
        assert.equal(p.querySelector('.or-v-tcy')?.textContent, '12');

        // Verify selection resolution inside decorated DOM still computes exact UTF-16 charOffset
        const tcyTextNode = p.querySelector('.or-v-tcy')?.firstChild?.firstChild ?? p.querySelector('.or-v-tcy')?.firstChild;
        assert.ok(tcyTextNode);
        const range = dom.window.document.createRange();
        range.setStart(tcyTextNode, 0);
        range.setEnd(tcyTextNode, 2);
        const fakeSel = {
            isCollapsed: false,
            rangeCount: 1,
            getRangeAt: () => range,
            toString: () => '12',
        };
        const resolved = resolveDomSelection(dom.window.document.body, fakeSel, 0, 1, 'Ch 1');
        assert.ok(resolved);
        assert.equal(resolved.locator.charOffset, 1);
        assert.equal(resolved.locator.charLength, 2);

        clearHighlightsInContainer(dom.window.document.body);
        assert.equal(p.querySelectorAll('mark.or-hl').length, 0);
        assert.equal(p.textContent, '第12章记录了2026年3月5日和3.14与v2.1.0。');
    } finally {
        globalThis.DOMParser = prevDOMParser;
        globalThis.NodeFilter = prevNodeFilter;
        globalThis.Node = prevNode;
    }
});

test('createRehypeVerticalNumbersPlugin wraps prose digits and skips code/pre', () => {
    const tree = {
        type: 'root',
        children: [
            {
                type: 'element',
                tagName: 'p',
                children: [{ type: 'text', value: '第12章于2026年发布v2.1.0' }],
            },
            {
                type: 'element',
                tagName: 'pre',
                children: [
                    {
                        type: 'element',
                        tagName: 'code',
                        children: [{ type: 'text', value: 'const n = 12;' }],
                    },
                ],
            },
        ],
    };

    createRehypeVerticalNumbersPlugin(true)()(tree);
    const pChildren = tree.children[0].children;
    assert.equal(pChildren.length, 5);
    assert.deepEqual(pChildren[1].properties.className, ['or-v-tcy']);
    assert.equal(pChildren[1].children[0].value, '12');
    assert.deepEqual(pChildren[3].properties.className, ['or-v-upright']);
    assert.equal(pChildren[3].children[0].value, '2026');
    assert.equal(pChildren[4].value, '年发布v2.1.0');

    // Code block untouched
    const codeChildren = tree.children[1].children[0].children;
    assert.equal(codeChildren.length, 1);
    assert.equal(codeChildren[0].type, 'text');
    assert.equal(codeChildren[0].value, 'const n = 12;');
});

test('computeSnappedVerticalStops avoids slicing vertical lines across page breaks', () => {
    // 16 vertical columns, each 36px wide, starting at 24px padding
    const spans = Array.from({ length: 16 }, (_, i) => [24 + i * 36, 24 + (i + 1) * 36]);
    const totalWidth = 24 + 16 * 36 + 24; // 624px
    const viewportWidth = 400; // column 10 spans [384, 420], straddling 400!

    const stops = computeSnappedVerticalStops(spans, totalWidth, viewportWidth);
    assert.equal(stops.length, 2);
    assert.deepEqual(stops[0], { start: 0, width: 384 });
    assert.deepEqual(stops[1], { start: 384, width: 400 });

    // Column 9 [348, 384) lands on page 0; column 10 [384, 420) lands cleanly on page 1
    assert.equal(findVerticalPageIndex(stops, 348), 0);
    assert.equal(findVerticalPageIndex(stops, 384), 1);
    assert.equal(findVerticalPageIndex(stops, 500), 1);
});

test('resolveVerticalBoundaryOverscroll handles RTL horizontal boundary chapter switching', () => {
    assert.equal(
        resolveVerticalBoundaryOverscroll(90, 5, { atStart: false, atEnd: true }),
        'next',
    );
    assert.equal(
        resolveVerticalBoundaryOverscroll(-90, 5, { atStart: true, atEnd: false }),
        'prev',
    );
    assert.equal(
        resolveVerticalBoundaryOverscroll(90, 5, { atStart: false, atEnd: false }),
        null,
    );
    assert.equal(
        resolveVerticalBoundaryOverscroll(40, 2, { atStart: false, atEnd: true }),
        null,
    );
    assert.equal(
        resolveVerticalBoundaryOverscroll(80, 75, { atStart: false, atEnd: true }),
        null,
    );
});
