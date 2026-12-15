import type {
    BookFormat,
    BookPayload,
    Locale,
    TocItem,
    TocMetaDisplayMode,
} from '../types/index.ts';
import { parseMarkdownBlocks } from './markdownBlocks.ts';

export interface TextUnitCounts {
    total: number;
    cjkCount: number;
    latinWords: number;
    isCjkDominant: boolean;
}

export interface TocChapterMetric {
    units: number;
    isCjkDominant: boolean;
    readingMinutes: number;
    percentage: number;
    pdfPage?: number;
}

function isCjkCodePoint(cp: number): boolean {
    return (
        (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
        (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
        (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
        (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana & Katakana
        (cp >= 0xac00 && cp <= 0xd7af) // Hangul Syllables
    );
}

function isLatinWordCode(code: number): boolean {
    return (
        (code >= 48 && code <= 57) || // 0-9
        (code >= 65 && code <= 90) || // A-Z
        (code >= 97 && code <= 122) || // a-z
        (code >= 0x00c0 && code <= 0x024f && code !== 0x00d7 && code !== 0x00f7) // Latin Extended
    );
}

/**
 * Fast single-pass counter that counts CJK ideographs/kana/hangul individually
 * and Latin/numeric words as single units — accurate for Chinese, English, and mixed books.
 */
export function countTextUnits(text: string): TextUnitCounts {
    let cjkCount = 0;
    let latinWords = 0;
    let inLatinWord = false;

    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (isCjkCodePoint(code)) {
            cjkCount++;
            inLatinWord = false;
        } else if (isLatinWordCode(code)) {
            if (!inLatinWord) {
                latinWords++;
                inLatinWord = true;
            }
        } else if (code === 39 || code === 8217 || code === 45) {
            // Keep contractions/hyphenated words intact when already inside a word
        } else {
            inLatinWord = false;
        }
    }

    const total = cjkCount + latinWords;
    return {
        total,
        cjkCount,
        latinWords,
        isCjkDominant: cjkCount >= latinWords,
    };
}

function flattenToc(items: TocItem[]): TocItem[] {
    const out: TocItem[] = [];
    for (const item of items) {
        out.push(item);
        if (item.children?.length) {
            out.push(...flattenToc(item.children));
        }
    }
    return out;
}

function estimateReadingMinutes(units: number, isCjkDominant: boolean): number {
    if (units <= 0) return 0;
    const rate = isCjkDominant ? 450 : 220;
    return Math.max(1, Math.round(units / rate));
}

export function computeTocChapterMetrics(
    payload: BookPayload | null,
    tocItems: TocItem[],
    pdfPageTexts: string[] = [],
): Map<string, TocChapterMetric> {
    const result = new Map<string, TocChapterMetric>();
    if (!payload || tocItems.length === 0) return result;

    const flat = flattenToc(tocItems);

    if (payload.format === 'txt') {
        const chapterCache = new Map<number, TextUnitCounts>();
        const getCounts = (idx: number): TextUnitCounts => {
            const cached = chapterCache.get(idx);
            if (cached) return cached;
            const ch = payload.txtChapters[idx];
            const counts = ch
                ? countTextUnits(ch.paragraphs.join('\n'))
                : { total: 0, cjkCount: 0, latinWords: 0, isCjkDominant: true };
            chapterCache.set(idx, counts);
            return counts;
        };

        const sortedTxt = [...flat].sort(
            (a, b) => a.locator.chapterIndex - b.locator.chapterIndex,
        );
        for (let i = 0; i < sortedTxt.length; i++) {
            const item = sortedTxt[i];
            const startIdx = Math.max(0, item.locator.chapterIndex);
            let endIdx = payload.txtChapters.length;
            for (let j = i + 1; j < sortedTxt.length; j++) {
                if (sortedTxt[j].locator.chapterIndex > startIdx) {
                    endIdx = sortedTxt[j].locator.chapterIndex;
                    break;
                }
            }
            let total = 0;
            let cjkCount = 0;
            let latinWords = 0;
            for (let sliceIdx = startIdx; sliceIdx < endIdx; sliceIdx++) {
                const c = getCounts(sliceIdx);
                total += c.total;
                cjkCount += c.cjkCount;
                latinWords += c.latinWords;
            }
            const isCjkDominant = cjkCount >= latinWords;
            result.set(item.id, {
                units: total,
                isCjkDominant,
                readingMinutes: estimateReadingMinutes(total, isCjkDominant),
                percentage: item.locator.percentage,
            });
        }
        return result;
    }

    if (payload.format === 'epub') {
        const chapterCache = new Map<number, TextUnitCounts>();
        const getCounts = (idx: number): TextUnitCounts => {
            const cached = chapterCache.get(idx);
            if (cached) return cached;
            const ch = payload.epubChapters[idx];
            const counts = ch
                ? countTextUnits(ch.text || '')
                : { total: 0, cjkCount: 0, latinWords: 0, isCjkDominant: true };
            chapterCache.set(idx, counts);
            return counts;
        };

        const sortedEpub = [...flat].sort(
            (a, b) => a.locator.chapterIndex - b.locator.chapterIndex,
        );
        for (let i = 0; i < sortedEpub.length; i++) {
            const item = sortedEpub[i];
            const startIdx = Math.max(0, item.locator.chapterIndex);
            let endIdx = payload.epubChapters.length;
            for (let j = i + 1; j < sortedEpub.length; j++) {
                if (sortedEpub[j].locator.chapterIndex > startIdx) {
                    endIdx = sortedEpub[j].locator.chapterIndex;
                    break;
                }
            }
            let total = 0;
            let cjkCount = 0;
            let latinWords = 0;
            for (let sliceIdx = startIdx; sliceIdx < endIdx; sliceIdx++) {
                const c = getCounts(sliceIdx);
                total += c.total;
                cjkCount += c.cjkCount;
                latinWords += c.latinWords;
            }
            const isCjkDominant = cjkCount >= latinWords;
            result.set(item.id, {
                units: total,
                isCjkDominant,
                readingMinutes: estimateReadingMinutes(total, isCjkDominant),
                percentage: item.locator.percentage,
            });
        }
        return result;
    }

    if (payload.format === 'md') {
        const { blocks } = parseMarkdownBlocks(payload.markdown);
        const sorted = [...flat].sort((a, b) => a.locator.blockIndex - b.locator.blockIndex);

        for (let i = 0; i < sorted.length; i++) {
            const item = sorted[i];
            const startBlock = Math.max(0, item.locator.blockIndex);
            // Find next heading of equal or higher hierarchy (smaller/equal level), or next heading for leaf items
            let endBlock = blocks.length;
            for (let j = i + 1; j < sorted.length; j++) {
                if (sorted[j].locator.blockIndex > startBlock) {
                    if (sorted[j].level <= item.level || !item.children?.length) {
                        endBlock = sorted[j].locator.blockIndex;
                        break;
                    }
                }
            }
            const sliceText = blocks
                .slice(startBlock, endBlock)
                .map(b => b.text)
                .join('\n');
            const counts = countTextUnits(sliceText);
            result.set(item.id, {
                units: counts.total,
                isCjkDominant: counts.isCjkDominant,
                readingMinutes: estimateReadingMinutes(counts.total, counts.isCjkDominant),
                percentage: item.locator.percentage,
            });
        }
        return result;
    }

    // PDF format: display page number & optional text metrics when extracted
    const sortedPdf = [...flat].sort((a, b) => a.locator.chapterIndex - b.locator.chapterIndex);
    for (let i = 0; i < sortedPdf.length; i++) {
        const item = sortedPdf[i];
        const startPage = Math.max(0, item.locator.chapterIndex);
        let endPage = Math.max(startPage + 1, pdfPageTexts.length);
        for (let j = i + 1; j < sortedPdf.length; j++) {
            if (sortedPdf[j].locator.chapterIndex > startPage) {
                endPage = sortedPdf[j].locator.chapterIndex;
                break;
            }
        }
        const pageSlice =
            pdfPageTexts.length > 0 ? pdfPageTexts.slice(startPage, endPage).join('\n') : '';
        const counts = pageSlice
            ? countTextUnits(pageSlice)
            : { total: 0, cjkCount: 0, latinWords: 0, isCjkDominant: true };
        result.set(item.id, {
            units: counts.total,
            isCjkDominant: counts.isCjkDominant,
            readingMinutes: estimateReadingMinutes(counts.total, counts.isCjkDominant),
            percentage: item.locator.percentage,
            pdfPage: startPage + 1,
        });
    }

    return result;
}

function formatCompactDecimal(n: number): string {
    return n.toFixed(1).replace(/\.0$/, '');
}

export function formatWordUnits(
    units: number,
    isCjkDominant: boolean,
    locale: Locale,
): string {
    if (units <= 0) return '';
    if (locale === 'en') {
        const unitLabel = isCjkDominant ? 'ch' : 'w';
        if (units >= 1000) {
            return `${formatCompactDecimal(units / 1000)}k ${unitLabel}`;
        }
        return `${units} ${unitLabel}`;
    }
    if (isCjkDominant) {
        if (units >= 10_000) {
            return `${formatCompactDecimal(units / 10_000)}万字`;
        }
        if (units >= 1000) {
            return `${formatCompactDecimal(units / 1000)}千字`;
        }
        return `${units}字`;
    }
    if (units >= 1000) {
        return `${formatCompactDecimal(units / 1000)}k词`;
    }
    return `${units}词`;
}

export function formatTocMetaLabel(
    metric: TocChapterMetric | undefined,
    mode: TocMetaDisplayMode,
    locale: Locale,
    format?: BookFormat,
): string {
    if (!metric || mode === 'none') return '';
    const pctText = `${Math.round(metric.percentage * 100)}%`;

    if (mode === 'percentage') {
        return pctText;
    }

    if (format === 'pdf' && metric.pdfPage) {
        const pageLabel = locale === 'en' ? `P.${metric.pdfPage}` : `第${metric.pdfPage}页`;
        if (mode === 'wordCount') return pageLabel;
        if (mode === 'wordCountAndPct') return `${pageLabel} · ${pctText}`;
        if (mode === 'readingTime') {
            if (metric.units <= 0) return pageLabel;
            const fastThreshold = metric.isCjkDominant ? 225 : 110;
            if (metric.units < fastThreshold) return locale === 'en' ? '<1 min' : '<1分钟';
            return locale === 'en'
                ? `~${metric.readingMinutes} min`
                : `约${metric.readingMinutes}分钟`;
        }
    }

    if (mode === 'readingTime') {
        if (metric.units <= 0) return pctText;
        const fastThreshold = metric.isCjkDominant ? 225 : 110;
        if (metric.units < fastThreshold) return locale === 'en' ? '<1 min' : '<1分钟';
        return locale === 'en'
            ? `~${metric.readingMinutes} min`
            : `约${metric.readingMinutes}分钟`;
    }

    const wordLabel = formatWordUnits(metric.units, metric.isCjkDominant, locale);
    if (mode === 'wordCount') {
        return wordLabel || pctText;
    }
    // wordCountAndPct
    return wordLabel ? `${wordLabel} · ${pctText}` : pctText;
}
