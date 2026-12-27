import type { SearchHit } from '../types/index.ts';
import { searchBookChapters, type SearchableChapter } from '../utils/search.ts';

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

function hasCjkCharacters(text: string): boolean {
    return CJK_RE.test(text);
}

type RawConverter = (input: string) => string;

let toHansConverter: RawConverter | null = null;
let toHansPromise: Promise<RawConverter> | null = null;

function makeLengthSafeConverter(rawConverter: RawConverter): RawConverter {
    return (text: string): string => {
        if (!text || !CJK_RE.test(text)) return text;
        const fast = rawConverter(text);
        if (fast.length === text.length) return fast;
        const chars = Array.from(text);
        let out = '';
        for (const ch of chars) {
            if (!CJK_RE.test(ch)) {
                out += ch;
                continue;
            }
            const conv = rawConverter(ch);
            out += conv.length === ch.length ? conv : ch;
        }
        return out;
    };
}

// Import ONLY opencc-js/t2cn (~105 KB) inside the worker so Vite never duplicates
// the 1.1 MB opencc-js/cn2t dictionary into a second worker-only chunk. Display
// formatting for zh-Hant hits runs on the main thread (<= 400 short snippets).
async function ensureToHansConverter(): Promise<RawConverter> {
    if (toHansConverter) return toHansConverter;
    if (!toHansPromise) {
        toHansPromise = import('opencc-js/t2cn')
            .then(mod => {
                const Converter = mod.Converter ?? mod.default?.Converter;
                const safe = makeLengthSafeConverter(Converter({ from: 't', to: 'cn' }));
                toHansConverter = safe;
                return safe;
            })
            .finally(() => {
                toHansPromise = null;
            });
    }
    return toHansPromise;
}

type SearchWorkerRequest =
    | { type: 'index'; bookKey: string; chapters: SearchableChapter[] }
    | {
          type: 'search';
          id: number;
          bookKey: string;
          query: string;
          crossScript?: boolean;
          chapters?: SearchableChapter[];
      }
    | { chapters: SearchableChapter[]; query: string; id?: number };

let cachedBookKey = '';
let cachedChapters: SearchableChapter[] = [];
let cachedNormalizedBookKey = '';
let cachedNormalizedBlocks: string[][] = [];
let latestSearchId = 0;

function searchCachedNormalized(
    chapters: SearchableChapter[],
    normalizedBlocks: string[][],
    query: string,
    normalizeQuery: (text: string) => string,
    limit = 400,
): SearchHit[] {
    const clean = query.trim();
    if (!clean) return [];
    const term = normalizeQuery(clean).toLowerCase();
    const hits: SearchHit[] = [];
    const totalChapters = Math.max(1, chapters.length);

    for (let chIdx = 0; chIdx < chapters.length; chIdx++) {
        const ch = chapters[chIdx];
        const normList = normalizedBlocks[chIdx];
        const totalBlocks = Math.max(1, ch.blocks.length);
        for (let i = 0; i < ch.blocks.length; i++) {
            const searchable = normList[i];
            let from = 0;
            while (hits.length < limit) {
                const idx = searchable.indexOf(term, from);
                if (idx < 0) break;
                const block = ch.blocks[i];
                const ctxStart = Math.max(0, idx - 36);
                const ctxEnd = Math.min(block.text.length, idx + clean.length + 52);
                const excerpt = block.text.slice(ctxStart, ctxEnd);
                const pct = Math.min(1, (ch.chapterIndex + (i + idx / Math.max(1, block.text.length)) / totalBlocks) / totalChapters);
                hits.push({
                    id: `hit-${ch.chapterIndex}-${block.blockIndex}-${idx}-${hits.length}`,
                    chapterTitle: ch.chapterTitle,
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

self.onmessage = async (event: MessageEvent<SearchWorkerRequest>) => {
    const data = event.data;
    if ('type' in data && data.type === 'index') {
        cachedBookKey = data.bookKey;
        cachedChapters = data.chapters;
        cachedNormalizedBookKey = '';
        cachedNormalizedBlocks = [];
        return;
    }
    if ('type' in data && data.type === 'search') {
        latestSearchId = Math.max(latestSearchId, data.id);
        if (data.chapters) {
            cachedBookKey = data.bookKey;
            cachedChapters = data.chapters;
            cachedNormalizedBookKey = '';
            cachedNormalizedBlocks = [];
        }
        const chapters = data.bookKey === cachedBookKey ? cachedChapters : (data.chapters ?? []);
        const needsCrossScript = Boolean(data.crossScript) && hasCjkCharacters(data.query);
        if (needsCrossScript) {
            const toHans = await ensureToHansConverter().catch(() => null);
            if (!toHans) {
                self.postMessage({ id: data.id, failed: true });
                return;
            }
            if (data.id < latestSearchId) {
                self.postMessage({ id: data.id, hits: [], cancelled: true });
                return;
            }
            if (
                cachedNormalizedBookKey !== data.bookKey ||
                cachedNormalizedBlocks.length !== chapters.length
            ) {
                cachedNormalizedBlocks = chapters.map(ch =>
                    ch.blocks.map(b => toHans(b.text).toLowerCase()),
                );
                cachedNormalizedBookKey = data.bookKey;
            }
            if (data.id < latestSearchId) {
                self.postMessage({ id: data.id, hits: [], cancelled: true });
                return;
            }
            const hits = searchCachedNormalized(chapters, cachedNormalizedBlocks, data.query, toHans);
            self.postMessage({ id: data.id, hits });
            return;
        }
        if (data.id < latestSearchId) {
            self.postMessage({ id: data.id, hits: [], cancelled: true });
            return;
        }
        const hits = searchBookChapters(chapters, data.query);
        self.postMessage({ id: data.id, hits });
        return;
    }
    const hits = searchBookChapters(data.chapters, data.query);
    self.postMessage({ id: data.id ?? 0, hits });
};
