import type { TocItem } from '../types/index.ts';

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

/**
 * Parse top-level Markdown blocks while skipping headings inside fenced code blocks,
 * keeping TOC heading block indices aligned with both search hits and rendered top-level DOM nodes.
 */
export function parseMarkdownBlocks(markdown: string): { blocks: MarkdownBlock[]; totalLines: number } {
    const lines = markdown.split(/\r?\n/);
    const blocks: MarkdownBlock[] = [];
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

        const heading = parseAtxHeading(trimmed);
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
