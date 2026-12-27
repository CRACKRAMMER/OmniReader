import type { SearchHit } from '../types/index.ts';

export interface SearchableBlock {
    blockIndex: number;
    text: string;
}

export interface SearchableChapter {
    chapterIndex: number;
    chapterTitle: string;
    blocks: SearchableBlock[];
}

export interface SearchOptions {
    /** Optional 1:1 length-preserving normalizer (e.g. Traditional -> Simplified for cross-script matching). */
    normalize?: (text: string) => string;
    /** Optional display converter for excerpts & chapter titles. */
    formatDisplay?: (text: string) => string;
}

export function searchBookChapters(
    chapters: SearchableChapter[],
    query: string,
    limit = 400,
    options: SearchOptions = {},
): SearchHit[] {
    const clean = query.trim();
    if (!clean) return [];
    const normalize = options.normalize ?? ((s: string) => s);
    const formatDisplay = options.formatDisplay ?? ((s: string) => s);
    const term = normalize(clean).toLowerCase();
    const hits: SearchHit[] = [];
    const totalChapters = Math.max(1, chapters.length);

    for (const ch of chapters) {
        const totalBlocks = Math.max(1, ch.blocks.length);
        const displayChapterTitle = formatDisplay(ch.chapterTitle);
        for (let i = 0; i < ch.blocks.length; i++) {
            const block = ch.blocks[i];
            const searchable = normalize(block.text).toLowerCase();
            let from = 0;
            while (hits.length < limit) {
                const idx = searchable.indexOf(term, from);
                if (idx < 0) break;
                const ctxStart = Math.max(0, idx - 36);
                const ctxEnd = Math.min(block.text.length, idx + clean.length + 52);
                const rawExcerpt = block.text.slice(ctxStart, ctxEnd);
                const excerpt = formatDisplay(rawExcerpt);
                const pct = Math.min(
                    1,
                    (ch.chapterIndex + (i + idx / Math.max(1, block.text.length)) / totalBlocks) / totalChapters,
                );
                hits.push({
                    id: `hit-${ch.chapterIndex}-${block.blockIndex}-${idx}-${hits.length}`,
                    chapterTitle: displayChapterTitle,
                    excerpt,
                    matchStart: idx - ctxStart,
                    matchLength: clean.length,
                    locator: {
                        chapterIndex: ch.chapterIndex,
                        blockIndex: block.blockIndex,
                        charOffset: idx,
                        charLength: clean.length,
                        blockProgress: block.text.length ? idx / block.text.length : 0,
                        percentage: pct,
                        chapterTitle: ch.chapterTitle,
                        snippet: excerpt.slice(0, 180),
                    },
                });
                from = idx + term.length;
            }
            if (hits.length >= limit) return hits;
        }
    }
    return hits;
}
