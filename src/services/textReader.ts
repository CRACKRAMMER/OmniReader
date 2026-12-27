import type { TocItem, TxtChapter } from '../types/index.ts';
import { isDuplicateChapterHeading } from '../utils/chapterHeading.ts';
import { extractMarkdownTocFromBlocks } from '../utils/markdownBlocks.ts';

export { isDuplicateChapterHeading };

function detectBomOrUtf8Encoding(bytes: Uint8Array): string | null {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
        return 'utf-8';
    } catch {
        return null;
    }
}

export function detectTextEncoding(bytes: Uint8Array): string {
    return detectBomOrUtf8Encoding(bytes) ?? 'gb18030';
}

export async function detectTextEncodingAsync(bytes: Uint8Array): Promise<string> {
    const fast = detectBomOrUtf8Encoding(bytes);
    if (fast) return fast;
    // Lazy-load jschardet (~330 KB) ONLY for non-UTF-8 legacy encoded files (GBK/Big5/Shift-JIS).
    try {
        const mod = await import('jschardet');
        const detector = mod.default ?? mod;
        const sample = Array.from(bytes, byte => String.fromCharCode(byte)).join('');
        const detected = detector.detect(sample).encoding?.toLowerCase();
        const encoding =
            detected === 'gb2312' || detected === 'gb18030' ? 'gb18030' : detected || 'gb18030';
        new TextDecoder(encoding);
        return encoding;
    } catch {
        return 'gb18030';
    }
}

/** Stateful decoding preserves multibyte characters split across 64KB chunks. */
export async function decodeTextChunks(
    chunks: AsyncIterable<Uint8Array>,
    onProgress?: (bytes: number) => void,
): Promise<string> {
    let decoder: TextDecoder | undefined;
    const result: string[] = [];
    const initial: Uint8Array[] = [];
    let sampled = 0;
    let size = 0;

    const initialize = async () => {
        const sample = new Uint8Array(sampled);
        let offset = 0;
        for (const chunk of initial) {
            sample.set(chunk, offset);
            offset += chunk.length;
        }
        const encoding = await detectTextEncodingAsync(sample);
        decoder = new TextDecoder(encoding);
        result.push(decoder.decode(sample, { stream: true }));
        initial.length = 0;
    };

    for await (const bytes of chunks) {
        if (decoder) {
            result.push(decoder.decode(bytes, { stream: true }));
        } else {
            initial.push(bytes);
            sampled += bytes.length;
            if (sampled >= 65536) await initialize();
        }
        size += bytes.length;
        onProgress?.(size);
    }

    if (!decoder && sampled) await initialize();
    if (decoder) result.push(decoder.decode());
    return result.join('');
}

export async function* blobChunks(blob: Blob): AsyncGenerator<Uint8Array> {
    for (let start = 0; start < blob.size; start += 65536) {
        yield new Uint8Array(await blob.slice(start, start + 65536).arrayBuffer());
    }
}

const TXT_STRONG_HEADING_PATTERNS = [
    /^\s*第[零一二三四五六七八九十百千万亿\d]+[章段节回部卷篇集](?:\s*[.、：:\s]\s*.*|\s*)$/,
    /^\s*[零一二三四五六七八九十百千万亿]+[章段节回部卷篇集]\s*[.、：:\s]?\s*\S.*$/,
    /^\s*chapter\s+\d+.*$/i,
    /^\s*第?[零一二三四五六七八九十百千万亿\d]+[卷部]\s*.*$/,
];

const TXT_NUMERIC_HEADING_PATTERN = /^\s*\d{1,4}\s*[.、．]\s*\S.*$/;
const SENTENCE_PUNCT_RE = /[。！？；，,;!?]/;

const MAX_PARAGRAPHS_PER_SLICE = 200;

interface DetectedHeading {
    lineNumber: number;
    title: string;
    level: number;
}

export function extractTxtHeadings(lines: string[]): DetectedHeading[] {
    const headings: DetectedHeading[] = [];
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.length >= 100) continue;

        let matched = false;
        for (const pattern of TXT_STRONG_HEADING_PATTERNS) {
            if (pattern.test(trimmed)) {
                const level = trimmed.includes('节') || trimmed.includes('段') ? 1 : 0;
                headings.push({ lineNumber: i, title: trimmed, level });
                matched = true;
                break;
            }
        }
        if (matched) continue;

        // Heuristic guard for numeric headings ("1. Title"): avoid splitting inline numbered lists
        // (e.g., "1. 第一件事，先检查系统设置。" or dense consecutive body items).
        if (TXT_NUMERIC_HEADING_PATTERN.test(trimmed)) {
            if (trimmed.length > 32 || SENTENCE_PUNCT_RE.test(trimmed)) continue;
            const prevNonEmpty = i > 0 ? lines[i - 1].trim() : '';
            const prevWasNumeric =
                prevNonEmpty.length > 0 && TXT_NUMERIC_HEADING_PATTERN.test(prevNonEmpty);
            if (prevWasNumeric) continue;
            // Require either start-of-file or a preceding blank line when inside dense prose
            if (i > 0 && prevNonEmpty.length > 40) continue;
            headings.push({ lineNumber: i, title: trimmed, level: 0 });
        }
    }
    return headings;
}

/**
 * Split arbitrarily large plain-text books into logical chapters (capped at 200 paragraphs
 * per chapter slice) so CSS Multi-column pagination remains sub-5ms per chapter.
 */
export function buildTxtStructure(content: string): {
    chapters: TxtChapter[];
    toc: TocItem[];
    totalParagraphs: number;
} {
    const rawLines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
    const headings = extractTxtHeadings(rawLines);
    const headingByLine = new Map(headings.map(h => [h.lineNumber, h]));

    // Group lines by detected chapter headings first
    interface Section {
        title: string;
        level: number;
        isHeading: boolean;
        paragraphs: string[];
    }

    const sections: Section[] = [];
    let current: Section = { title: '正文', level: 0, isHeading: false, paragraphs: [] };

    for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i];
        const heading = headingByLine.get(i);
        if (heading) {
            const hasMeaningfulContent = current.paragraphs.some(p => p.trim().length > 0);
            if (hasMeaningfulContent || current.isHeading) {
                sections.push(current);
            }
            current = {
                title: heading.title,
                level: heading.level,
                isHeading: true,
                paragraphs: [line],
            };
        } else {
            current.paragraphs.push(line);
        }
    }
    const lastHasContent = current.paragraphs.some(p => p.trim().length > 0);
    if (lastHasContent || current.isHeading || sections.length === 0) {
        sections.push(current);
    }

    // Trim leading blank lines from the opening section so books never open on empty whitespace
    if (sections.length > 0 && sections[0].paragraphs.some(p => p.trim().length > 0)) {
        const firstNonBlank = sections[0].paragraphs.findIndex(p => p.trim().length > 0);
        if (firstNonBlank > 0) {
            sections[0].paragraphs = sections[0].paragraphs.slice(firstNonBlank);
        }
    }

    // Subdivide oversized sections so paginated columns render rapidly
    const chapters: TxtChapter[] = [];
    const tocCandidate: Array<{
        title: string;
        level: number;
        chapterIndex: number;
    }> = [];

    let runningBlock = 0;
    let runningCharOffset = 0;

    for (const section of sections) {
        if (section.paragraphs.length <= MAX_PARAGRAPHS_PER_SLICE) {
            const chapterIndex = chapters.length;
            chapters.push({
                index: chapterIndex,
                title: section.title,
                startBlock: runningBlock,
                startCharOffset: runningCharOffset,
                paragraphs: section.paragraphs,
            });
            if (section.isHeading) {
                tocCandidate.push({ title: section.title, level: section.level, chapterIndex });
            }
            runningBlock += section.paragraphs.length;
            for (const p of section.paragraphs) runningCharOffset += p.length + 1;
        } else {
            for (let start = 0; start < section.paragraphs.length; start += MAX_PARAGRAPHS_PER_SLICE) {
                const slice = section.paragraphs.slice(start, start + MAX_PARAGRAPHS_PER_SLICE);
                const partNo = Math.floor(start / MAX_PARAGRAPHS_PER_SLICE) + 1;
                const chapterIndex = chapters.length;
                const sliceTitle =
                    start === 0 ? section.title : `${section.title} (${partNo})`;
                chapters.push({
                    index: chapterIndex,
                    title: sliceTitle,
                    startBlock: runningBlock,
                    startCharOffset: runningCharOffset,
                    paragraphs: slice,
                });
                if (start === 0 && section.isHeading) {
                    tocCandidate.push({ title: section.title, level: section.level, chapterIndex });
                }
                runningBlock += slice.length;
                for (const p of slice) runningCharOffset += p.length + 1;
            }
        }
    }

    const totalChapters = Math.max(1, chapters.length);
    const toc: TocItem[] = tocCandidate.map((entry, idx) => ({
        id: `txt-toc-${idx}`,
        title: entry.title,
        level: entry.level,
        locator: {
            chapterIndex: entry.chapterIndex,
            blockIndex: 0,
            charOffset: 0,
            blockProgress: 0,
            percentage: entry.chapterIndex / totalChapters,
            chapterTitle: entry.title,
        },
    }));

    return { chapters, toc, totalParagraphs: runningBlock };
}

export function extractMarkdownToc(markdown: string): TocItem[] {
    return extractMarkdownTocFromBlocks(markdown);
}
