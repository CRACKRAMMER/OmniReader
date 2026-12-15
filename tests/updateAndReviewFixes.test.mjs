import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
    checkForAppUpdate,
    compareSemver,
    isTrustedReleaseUrl,
    RELEASES_PAGE_URL,
} from '../src/services/updateChecker.ts';
import {
    applyHighlightsInContainer,
    resolveBlockSelection,
    resolveDomSelection,
} from '../src/utils/domHighlights.ts';
import { buildImportedFontFaceCss, sanitizeFontFamily, scopeReaderCss } from '../src/utils/readerCss.ts';
import { computeActiveReadingSeconds } from '../src/stores/readerStore.ts';

test('compareSemver orders stable, prefixed, and prerelease versions accurately', () => {
    assert.equal(compareSemver('2.1.2', '2.1.1'), 1);
    assert.equal(compareSemver('v2.1.2', '2.1.2'), 0);
    assert.equal(compareSemver('2.1.1', '2.1.2'), -1);
    assert.equal(compareSemver('2.10.0', '2.2.9'), 1);
    assert.equal(compareSemver('2.2.0', '2.2.0-beta.1'), 1);
    assert.equal(compareSemver('2.2.0-beta.2', '2.2.0-beta.1'), 1);
    assert.equal(compareSemver('2.2.0-beta.10', '2.2.0-beta.2'), 1);
});

test('isTrustedReleaseUrl permits only CRACKRAMMER/OmniReader GitHub releases URLs', () => {
    assert.equal(isTrustedReleaseUrl(RELEASES_PAGE_URL), true);
    assert.equal(
        isTrustedReleaseUrl('https://github.com/CRACKRAMMER/OmniReader/releases/tag/v2.1.2'),
        true,
    );
    assert.equal(isTrustedReleaseUrl('https://github.com/other/repo/releases/tag/v9.9.9'), false);
    assert.equal(isTrustedReleaseUrl('http://github.com/CRACKRAMMER/OmniReader/releases'), false);
    assert.equal(isTrustedReleaseUrl('javascript:alert(1)'), false);
});

test('checkForAppUpdate detects updates, up-to-date status, and falls back on untrusted html_url', async () => {
    const mockFetch = async () =>
        new Response(
            JSON.stringify({
                tag_name: 'v2.2.0',
                name: 'OmniReader v2.2.0',
                html_url: 'https://evil.example.com/phishing',
                published_at: '2026-12-16T00:00:00Z',
                body: '## Highlights\n- Fixed **reader** sync bugs\n- Added update checker',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        );

    const updateRes = await checkForAppUpdate('2.1.2', { fetchImpl: mockFetch });
    assert.equal(updateRes.status, 'update-available');
    assert.equal(updateRes.latestVersion, '2.2.0');
    assert.equal(updateRes.releaseUrl, RELEASES_PAGE_URL);
    assert.match(updateRes.notesPreview, /Fixed \*\*reader\*\* sync bugs/);

    const sameRes = await checkForAppUpdate('2.2.0', { fetchImpl: mockFetch });
    assert.equal(sameRes.status, 'up-to-date');
});

test('resolveDomSelection handles Element boundaries from Range.selectNodeContents without shifting to block end', () => {
    const dom = new JSDOM(
        '<div id="root"><p data-block-index="3">Hello <em>beautiful</em> world 2026!</p></div>',
    );
    const { document, window } = dom.window;
    const root = document.getElementById('root');
    const p = root.querySelector('p');

    const blockRes = resolveBlockSelection(root, p, 1, 5, 'Chapter 2', true);
    assert.ok(blockRes);
    assert.equal(blockRes.locator.charOffset, 0);
    assert.equal(blockRes.locator.charLength, p.textContent.length);

    // Re-resolving the live DOM selection (as selectionchange does 95ms later) MUST preserve offset 0 & full length!
    const domRes = resolveDomSelection(root, window.getSelection(), 1, 5, 'Chapter 2');
    assert.ok(domRes);
    assert.equal(domRes.locator.charOffset, 0);
    assert.equal(domRes.locator.charLength, p.textContent.length);

    // Verify highlight application wraps the full paragraph cleanly
    applyHighlightsInContainer(root, 1, [
        {
            id: 'hl-elem',
            bookId: 'b1',
            kind: 'highlight',
            color: 'amber',
            quote: domRes.quote,
            note: '',
            locator: domRes.locator,
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
            dirty: true,
        },
    ]);
    assert.ok(root.querySelectorAll('mark.or-hl').length > 0);
    assert.equal(p.textContent, 'Hello beautiful world 2026!');
});

test('readerCss keeps custom font names & MIME types consistent and preserves :is() commas + pseudo-elements', () => {
    const css = buildImportedFontFaceCss([
        {
            id: 'f1',
            name: 'My Font (2026)[v1]',
            mime: 'font/truetype',
            dataUrl: 'data:font/truetype;base64,AAEAAA==',
        },
    ]);
    assert.match(css, /font-family: "My Font 2026v1"/);
    assert.equal(sanitizeFontFamily('"My Font (2026)[v1]", serif'), "'My Font 2026v1', serif");

    const scoped = scopeReaderCss(':is(h1, h2) { color: red; } body::first-letter { font-size: 2em; }');
    assert.match(scoped, /\.or-reader-scope :is\(h1,\s*h2\)/);
    assert.match(scoped, /\.or-reader-scope::first-letter/);
});

test('computeActiveReadingSeconds enforces idle cap even when sliceStartMs advances past lastActivityMs', () => {
    // Active reading within idle cap
    assert.equal(computeActiveReadingSeconds(10_000, 20_000, 25_000), 15);
    assert.equal(computeActiveReadingSeconds(10_000, 20_000, 500_000), 130);
    // Past idle cap (slice started at 150s, last activity was at 20s -> deadline 140s <= 150s -> 0s!)
    assert.equal(computeActiveReadingSeconds(150_000, 20_000, 180_000), 0);
});
