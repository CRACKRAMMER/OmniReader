import { fromMarkdown } from 'mdast-util-from-markdown';
import type { TocItem } from '../types/index.ts';

export function markdownBody(markdown: string): { body: string; firstBlock: number } {
    const original = { body: markdown, firstBlock: 0 };
    if (!/^\uFEFF?---[ \t]*\r?\n/.test(markdown)) return original;
    const lines = markdown.split(/\r?\n/);
    const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
    // A pair of thematic breaks around ordinary prose is not metadata.
    if (end <= 1 || !lines.slice(1, end).some(line => /^[\w.-]+\s*:(?:\s|$)/.test(line))) return original;
    // v2.1 rendered the preamble as ordinary Markdown. Reserve those block numbers
    // so annotations and bookmarks keep their original targets after an upgrade.
    const preamble = fromMarkdown(lines.slice(0, end + 1).join('\n'));
    const firstBlock = preamble.children.filter(node => node.type !== 'definition').length;
    return { body: lines.slice(end + 1).join('\n'), firstBlock };
}

export interface MarkdownBlock {
    blockIndex: number;
    text: string;
    headingLevel?: number;
    headingTitle?: string;
    lineIdx: number;
}

const FENCE_RE = /^(`{3,}|~{3,})/;

function parseAtxHeading(trimmed: string): { level: number; title: string } | null {
    let hashes = 0;
    while (hashes < trimmed.length && hashes < 4 && trimmed.charCodeAt(hashes) === 35 /* # */) {
        hashes++;
    }
    if (hashes < 1 || hashes > 3) return null;
    if (hashes >= trimmed.length) return null;
    const sep = trimmed.charCodeAt(hashes);
    if (sep !== 32 /* space */ && sep !== 9 /* tab */) return null;
    let end = trimmed.length;
    while (end > hashes && (trimmed.charCodeAt(end - 1) === 32 || trimmed.charCodeAt(end - 1) === 9)) {
        end--;
    }
    while (end > hashes && trimmed.charCodeAt(end - 1) === 35) {
        end--;
    }
    const title = trimmed.slice(hashes, end).trim();
    if (!title) return null;
    return { level: hashes - 1, title };
}

const SETEXT_H1_RE = /^=+$/;
const SETEXT_H2_RE = /^-+$/;
const HTML_HEADING_RE = /^<h([1-3])(?:\s[^>]*)?>([\s\S]*?)<\/h\1>\s*$/i;

function parseHtmlHeading(trimmed: string): { level: number; title: string } | null {
    const m = HTML_HEADING_RE.exec(trimmed);
    if (!m) return null;
    const title = m[2].replace(/<[^>]+>/g, '').trim();
    if (!title) return null;
    return { level: Number(m[1]) - 1, title };
}

/**
 * Parse top-level Markdown blocks while skipping headings inside fenced code blocks,
 * supporting ATX, Setext (`===`/`---`), and single-line inline HTML `<h1>`–`<h3>` headings
 * so TOC heading indices stay aligned with rendered top-level DOM nodes.
 */
export function parseMarkdownBlocks(markdown: string): { blocks: MarkdownBlock[]; totalLines: number } {
    const { body, firstBlock } = markdownBody(markdown);
    const lines = body.split(/\r?\n/);
    const blocks: MarkdownBlock[] = Array.from({ length: firstBlock }, (_, blockIndex) => ({
        blockIndex, text: '', lineIdx: 0,
    }));
    let currentLines: string[] = [];
    let currentStartLine = 0;
    let inFence: { char: string; len: number } | null = null;

    const flush = () => {
        if (currentLines.length > 0) {
            blocks.push({
                blockIndex: blocks.length,
                text: currentLines.join('\n'),
                lineIdx: currentStartLine,
            });
            currentLines = [];
        }
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (inFence) {
            currentLines.push(line);
            const closeMatch = FENCE_RE.exec(trimmed);
            if (
                closeMatch &&
                closeMatch[1][0] === inFence.char &&
                closeMatch[1].length >= inFence.len &&
                trimmed.slice(closeMatch[1].length).trim() === ''
            ) {
                flush();
                inFence = null;
            }
            continue;
        }

        const openMatch = FENCE_RE.exec(trimmed);
        if (openMatch) {
            flush();
            inFence = { char: openMatch[1][0], len: openMatch[1].length };
            currentStartLine = i;
            currentLines.push(line);
            continue;
        }

        // Setext heading underline (`===` -> h1, `---` -> h2) terminates a non-empty paragraph buffer
        if (
            currentLines.length > 0 &&
            (SETEXT_H1_RE.test(trimmed) || SETEXT_H2_RE.test(trimmed)) &&
            !currentLines[0].trim().startsWith('>') &&
            !/^[-*+]\s/.test(currentLines[0].trim()) &&
            !/^\d+[.)]\s/.test(currentLines[0].trim()) &&
            !(currentStartLine === 0 && currentLines[0].trim() === '---')
        ) {
            const title = currentLines.map(l => l.trim()).join(' ').trim();
            const level = SETEXT_H1_RE.test(trimmed) ? 0 : 1;
            const startLine = currentStartLine;
            currentLines = [];
            if (title) {
                blocks.push({
                    blockIndex: blocks.length,
                    text: title,
                    headingLevel: level,
                    headingTitle: title,
                    lineIdx: startLine,
                });
                continue;
            }
        }

        const heading = parseAtxHeading(trimmed) ?? parseHtmlHeading(trimmed);
        if (heading) {
            flush();
            blocks.push({
                blockIndex: blocks.length,
                text: heading.title,
                headingLevel: heading.level,
                headingTitle: heading.title,
                lineIdx: i,
            });
            continue;
        }

        if (!trimmed) {
            flush();
            continue;
        }

        if (currentLines.length === 0) {
            currentStartLine = i;
        }
        currentLines.push(line);
    }

    flush();
    return { blocks, totalLines: Math.max(1, lines.length) };
}

export function extractMarkdownTocFromBlocks(markdown: string): TocItem[] {
    const { blocks, totalLines } = parseMarkdownBlocks(markdown);
    const toc: TocItem[] = [];
    for (const block of blocks) {
        if (block.headingLevel !== undefined && block.headingTitle) {
            const tocId = `md-toc-${toc.length}`;
            toc.push({
                id: tocId,
                title: block.headingTitle,
                level: block.headingLevel,
                anchor: tocId,
                locator: {
                    chapterIndex: 0,
                    blockIndex: block.blockIndex,
                    charOffset: 0,
                    blockProgress: 0,
                    percentage: block.lineIdx / totalLines,
                    chapterTitle: block.headingTitle,
                    snippet: `#${tocId}`,
                },
            });
        }
    }
    return toc;
}
