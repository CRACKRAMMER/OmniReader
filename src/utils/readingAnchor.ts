import type { ReadingLocator } from '../types/index.ts';

/** Only text ranges use blockProgress as a character offset within a block. */
export function locatorBlockOffset(locator?: ReadingLocator | null): number {
    if (!locator) return 0;
    if (locator.charLength && locator.charLength > 0) return clamp01(locator.blockProgress ?? 0);
    return clamp01(locator.blockOffsetRatio ?? 0);
}

/** Legacy progress records only identify the chapter fraction, not a point inside a paragraph. */
export function locatorBlockIndex(locator?: ReadingLocator | null, explicitBlock?: boolean): number {
    if (!locator) return 0;
    if (!explicitBlock && locator.blockOffsetRatio === undefined &&
        !locator.charLength && !locator.charOffset && locator.blockProgress > 0) return 0;
    return locator.blockIndex;
}

export interface ReadingAnchor {
    chapterIndex: number;
    blockIndex: number;
    /** 0..1 reading offset within the anchored block (handles long paragraphs across pages/modes). */
    blockOffsetRatio: number;
    /** 0..1 fallback reading fraction within the chapter. */
    chapterFraction: number;
    /** Optional heading/element id anchor (Markdown / EPUB). */
    anchor?: string;
}

export interface VerticalPageStop {
    /** Distance from the right edge of the vertical-rl content container in px. */
    start: number;
    /** Clean unclipped visual page width in px (<= viewportWidth). */
    width: number;
}

function clamp01(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.min(1, Math.max(0, value));
}

function getPositiveClientRects(el: HTMLElement): DOMRect[] {
    if (typeof el.getClientRects === 'function') {
        const list = Array.from(el.getClientRects()).filter(r => r.width > 0.5 && r.height > 0.5);
        if (list.length > 0) return list;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5 ? [r] : [];
}

/**
 * Captures the top/rightmost visible `[data-block-index]` element and sub-block offset
 * in a scroll container (or iframe window) so mode switches preserve the exact reading spot.
 * Uses binary search (`O(log N)`) over monotonically ordered blocks.
 */
export function captureScrollBlockAnchor(
    viewportRect: { top: number; left: number; right: number; bottom: number },
    rootEl: HTMLElement,
    chapterIndex: number,
    isVerticalRtl: boolean,
    chapterFraction: number,
): ReadingAnchor {
    const blocks = rootEl.querySelectorAll<HTMLElement>('[data-block-index]');
    const count = blocks.length;
    if (count === 0) {
        return {
            chapterIndex,
            blockIndex: 0,
            blockOffsetRatio: 0,
            chapterFraction: clamp01(chapterFraction),
        };
    }

    const margin = 12;
    const readEdge = isVerticalRtl ? viewportRect.right - margin : viewportRect.top + margin;

    const getVisibleRect = (idx: number): DOMRect | null => {
        const r = blocks[idx].getBoundingClientRect();
        return r.width > 0 || r.height > 0 ? r : null;
    };

    const isAtOrAfterReadEdge = (r: DOMRect): boolean =>
        isVerticalRtl ? r.left <= readEdge : r.bottom >= readEdge;

    let lo = 0;
    let hi = count - 1;
    let candidate = -1;

    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        let rect = getVisibleRect(mid);
        let probe = mid;
        // Skip hidden/empty elements near `mid` without breaking binary search monotonicity
        while (!rect && probe < hi) {
            probe++;
            rect = getVisibleRect(probe);
        }
        if (!rect) {
            hi = mid - 1;
            continue;
        }
        if (isAtOrAfterReadEdge(rect)) {
            candidate = probe;
            hi = mid - 1;
        } else {
            lo = probe + 1;
        }
    }

    // Walk back a couple of siblings if any earlier block overlaps `readEdge` (e.g. floats/wrappers)
    while (candidate > 0) {
        const prevRect = getVisibleRect(candidate - 1);
        if (prevRect && isAtOrAfterReadEdge(prevRect)) {
            candidate--;
        } else {
            break;
        }
    }

    if (candidate >= 0) {
        const el = blocks[candidate];
        const rect = el.getBoundingClientRect();
        const blockIndex = Number(el.getAttribute('data-block-index') ?? '0');
        const passed = isVerticalRtl
            ? Math.max(0, rect.right - readEdge)
            : Math.max(0, readEdge - rect.top);
        const dim = isVerticalRtl ? rect.width : rect.height;
        const ratio = dim > 4 ? clamp01(passed / dim) : 0;
        return {
            chapterIndex,
            blockIndex: Number.isFinite(blockIndex) ? blockIndex : 0,
            blockOffsetRatio: ratio,
            chapterFraction: clamp01(chapterFraction),
        };
    }

    return {
        chapterIndex,
        blockIndex: 0,
        blockOffsetRatio: 0,
        chapterFraction: clamp01(chapterFraction),
    };
}

/**
 * Captures the first visible `[data-block-index]` fragment in a paginated viewport
 * (multi-column horizontal-tb or paged vertical-rl), including the sub-block ratio
 * when a long paragraph splits across multiple pages.
 */
export function capturePaginatedBlockAnchor(
    viewportRect: { top: number; left: number; right: number; bottom: number },
    contentRoot: HTMLElement,
    chapterIndex: number,
    isVerticalRtl: boolean,
    chapterFraction: number,
): ReadingAnchor {
    const blocks = contentRoot.querySelectorAll<HTMLElement>('[data-block-index]');
    const pad = 4;

    for (const el of blocks) {
        const rects = getPositiveClientRects(el);
        if (rects.length === 0) continue;

        let visibleIdx = -1;
        for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            if (r.right > viewportRect.left + pad && r.left < viewportRect.right - pad) {
                visibleIdx = i;
                break;
            }
        }
        if (visibleIdx < 0) continue;

        const blockIndex = Number(el.getAttribute('data-block-index') ?? '0');
        let ratio = 0;

        if (isVerticalRtl) {
            const totalW = rects.reduce((acc, r) => acc + r.width, 0);
            if (totalW > 4) {
                let passedW = 0;
                for (const r of rects) {
                    if (r.left >= viewportRect.right - pad) {
                        passedW += r.width;
                    } else if (r.right > viewportRect.right - pad) {
                        passedW += r.right - (viewportRect.right - pad);
                    }
                }
                ratio = clamp01(passedW / totalW);
            }
        } else {
            const totalH = rects.reduce((acc, r) => acc + r.height, 0);
            if (totalH > 4) {
                let passedH = 0;
                for (const r of rects) {
                    if (r.right <= viewportRect.left + pad) {
                        passedH += r.height;
                    } else if (r.left < viewportRect.left + pad && r.right > viewportRect.left + pad) {
                        // Partially clipped column fragment
                        const frac = (viewportRect.left + pad - r.left) / Math.max(1, r.width);
                        passedH += r.height * clamp01(frac);
                    }
                }
                ratio = clamp01(passedH / totalH);
            }
        }

        return {
            chapterIndex,
            blockIndex: Number.isFinite(blockIndex) ? blockIndex : 0,
            blockOffsetRatio: ratio,
            chapterFraction: clamp01(chapterFraction),
        };
    }

    return {
        chapterIndex,
        blockIndex: 0,
        blockOffsetRatio: 0,
        chapterFraction: clamp01(chapterFraction),
    };
}

/**
 * Transform-invariant paginated anchor capture: computes the first visible `[data-block-index]`
 * for destination page window `[windowStart, windowStart + windowWidth]` measured in `colEl`-local
 * progression coordinates (immune to in-flight CSS transform animations!).
 */
export function capturePaginatedAnchorAtWindow(
    colEl: HTMLElement,
    windowStart: number,
    windowWidth: number,
    chapterIndex: number,
    isVerticalRtl: boolean,
    chapterFraction: number,
): ReadingAnchor {
    const colRect = colEl.getBoundingClientRect();
    const blocks = colEl.querySelectorAll<HTMLElement>('[data-block-index]');
    const count = blocks.length;
    if (count === 0) {
        return {
            chapterIndex,
            blockIndex: 0,
            blockOffsetRatio: 0,
            chapterFraction: clamp01(chapterFraction),
        };
    }

    const winStart = Math.max(0, windowStart);
    const winEnd = winStart + Math.max(1, windowWidth);
    const pad = 4;

    type LocalSpan = { start: number; end: number; weight: number };
    const spanCache = new Map<number, LocalSpan[]>();

    const getLocalSpans = (idx: number): LocalSpan[] => {
        const cached = spanCache.get(idx);
        if (cached) return cached;
        const rects = getPositiveClientRects(blocks[idx]);
        const spans: LocalSpan[] = rects.map(r => {
            if (isVerticalRtl) {
                const start = Math.max(0, colRect.right - r.right);
                const end = Math.max(start, colRect.right - r.left);
                return { start, end, weight: r.width };
            }
            const start = Math.max(0, r.left - colRect.left);
            const end = Math.max(start, r.right - colRect.left);
            return { start, end, weight: r.height };
        });
        spanCache.set(idx, spans);
        return spans;
    };

    const maxSpanEnd = (spans: LocalSpan[]): number => {
        let m = -1;
        for (let i = 0; i < spans.length; i++) {
            if (spans[i].end > m) m = spans[i].end;
        }
        return m;
    };

    // Binary search for the earliest block whose progression end reaches past `winStart + pad`.
    let lo = 0;
    let hi = count - 1;
    let firstCandidate = count;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        let probe = mid;
        let spans = getLocalSpans(probe);
        while (spans.length === 0 && probe < hi) {
            probe++;
            spans = getLocalSpans(probe);
        }
        if (spans.length === 0) {
            hi = mid - 1;
            continue;
        }
        if (maxSpanEnd(spans) > winStart + pad) {
            firstCandidate = probe;
            hi = mid - 1;
        } else {
            lo = probe + 1;
        }
    }

    const scanStart = Math.max(0, firstCandidate - 2);
    for (let i = scanStart; i < count; i++) {
        const localSpans = getLocalSpans(i);
        if (localSpans.length === 0) continue;

        let minStart = Infinity;
        let hasVisible = false;
        for (let j = 0; j < localSpans.length; j++) {
            const s = localSpans[j];
            if (s.start < minStart) minStart = s.start;
            if (s.end > winStart + pad && s.start < winEnd - pad) {
                hasVisible = true;
            }
        }
        if (!hasVisible) {
            if (minStart >= winEnd - pad) break;
            continue;
        }

        const el = blocks[i];
        const blockIndex = Number(el.getAttribute('data-block-index') ?? '0');
        const totalWeight = localSpans.reduce((acc, s) => acc + s.weight, 0);
        let passedWeight = 0;
        if (totalWeight > 4) {
            for (const s of localSpans) {
                if (s.end <= winStart + pad) {
                    passedWeight += s.weight;
                } else if (s.start < winStart + pad && s.end > winStart + pad) {
                    const spanW = Math.max(1, s.end - s.start);
                    passedWeight += s.weight * clamp01((winStart + pad - s.start) / spanW);
                }
            }
        }

        return {
            chapterIndex,
            blockIndex: Number.isFinite(blockIndex) ? blockIndex : 0,
            blockOffsetRatio:
                totalWeight > 4 ? clamp01(passedWeight / totalWeight) : 0,
            chapterFraction: clamp01(chapterFraction),
        };
    }

    return {
        chapterIndex,
        blockIndex: 0,
        blockOffsetRatio: 0,
        chapterFraction: clamp01(chapterFraction),
    };
}

/**
 * Resolves the horizontal distance from the reading start edge of `colEl` for a target block
 * (honoring `blockOffsetRatio` when a long paragraph spans multiple columns/pages).
 */
export function resolvePaginatedElementDistance(
    colEl: HTMLElement,
    targetEl: HTMLElement,
    isVerticalRtl: boolean,
    blockOffsetRatio = 0,
): number {
    const colRect = colEl.getBoundingClientRect();
    const rects = getPositiveClientRects(targetEl);
    if (rects.length === 0) return 0;

    const clampedRatio = clamp01(blockOffsetRatio);
    let chosen = rects[0];

    if (clampedRatio > 0 && rects.length > 1) {
        if (isVerticalRtl) {
            const totalW = rects.reduce((acc, r) => acc + r.width, 0);
            const targetW = totalW * clampedRatio;
            let acc = 0;
            for (const r of rects) {
                chosen = r;
                acc += r.width;
                if (acc >= targetW) break;
            }
        } else {
            const totalH = rects.reduce((acc, r) => acc + r.height, 0);
            const targetH = totalH * clampedRatio;
            let acc = 0;
            for (const r of rects) {
                chosen = r;
                acc += r.height;
                if (acc >= targetH) break;
            }
        }
    }

    if (isVerticalRtl) {
        const within =
            rects.length === 1 && clampedRatio > 0 ? chosen.width * clampedRatio : 0;
        return Math.max(0, colRect.right - chosen.right + within);
    }

    return Math.max(0, chosen.left - colRect.left);
}

/**
 * Scrolls an element container (`div`) precisely to a target block + sub-block offset ratio.
 */
export function scrollElementToBlock(
    container: HTMLElement,
    targetEl: HTMLElement,
    isVerticalRtl: boolean,
    blockOffsetRatio = 0,
): void {
    const containerRect = container.getBoundingClientRect();
    const elRect = targetEl.getBoundingClientRect();
    const ratio = clamp01(blockOffsetRatio);

    if (isVerticalRtl) {
        const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
        const delta = elRect.right - containerRect.right - ratio * elRect.width + 12;
        const nextLeft = Math.max(-maxScroll, Math.min(0, container.scrollLeft + delta));
        container.scrollLeft = Math.round(nextLeft);
    } else {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const delta = elRect.top - containerRect.top + ratio * elRect.height - 12;
        const nextTop = Math.max(0, Math.min(maxScroll, container.scrollTop + delta));
        container.scrollTop = Math.round(nextTop);
    }
}

/**
 * Scrolls an iframe `Window` precisely to a target block + sub-block offset ratio.
 */
export function scrollWindowToBlock(
    win: Window,
    doc: Document,
    targetEl: HTMLElement,
    isVerticalRtl: boolean,
    blockOffsetRatio = 0,
): void {
    const elRect = targetEl.getBoundingClientRect();
    const ratio = clamp01(blockOffsetRatio);

    if (isVerticalRtl) {
        const maxScroll = Math.max(0, doc.documentElement.scrollWidth - win.innerWidth);
        const delta = elRect.right - win.innerWidth - ratio * elRect.width + 12;
        const nextLeft = Math.max(-maxScroll, Math.min(0, win.scrollX + delta));
        win.scrollTo(Math.round(nextLeft), 0);
    } else {
        const maxScroll = Math.max(0, doc.documentElement.scrollHeight - win.innerHeight);
        const delta = elRect.top + ratio * elRect.height - 12;
        const nextTop = Math.max(0, Math.min(maxScroll, win.scrollY + delta));
        win.scrollTo(0, Math.round(nextTop));
    }
}

/**
 * Computes snapped vertical-rl page stops from atomic horizontal line spans
 * (distance from right edge of content) so vertical lines are never sliced in half across pages.
 */
export function computeSnappedVerticalStops(
    spans: ReadonlyArray<readonly [number, number]>,
    totalWidth: number,
    viewportWidth: number,
): VerticalPageStop[] {
    const safeVp = Math.max(120, Math.floor(viewportWidth));
    const safeTotal = Math.max(safeVp, Math.ceil(totalWidth));
    if (safeTotal <= safeVp + 2) {
        return [{ start: 0, width: safeVp }];
    }

    const sortedSpans =
        spans.length > 1
            ? Array.from(spans).sort((a, b) => a[0] - b[0] || a[1] - b[1])
            : spans;
    const spanCount = sortedSpans.length;

    const pages: VerticalPageStop[] = [];
    const minPageWidth = Math.max(48, Math.floor(safeVp * 0.35));
    let cursor = 0;
    let firstRelevantIdx = 0;

    while (cursor < safeTotal - 2 && pages.length < 2000) {
        const idealEnd = cursor + safeVp;
        if (idealEnd >= safeTotal - 1) {
            pages.push({ start: cursor, width: safeVp });
            break;
        }

        const minStart = cursor + minPageWidth;
        // Advance lower pointer past spans that start at or before `minStart` (they can never qualify now or later)
        while (firstRelevantIdx < spanCount && sortedSpans[firstRelevantIdx][0] <= minStart) {
            firstRelevantIdx++;
        }

        let snapEnd = idealEnd;
        for (let i = firstRelevantIdx; i < spanCount; i++) {
            const [s, e] = sortedSpans[i];
            if (s >= idealEnd - 0.5) break;
            if (e > idealEnd + 0.5) {
                snapEnd = s;
                break; // sorted ascending by `s`, so the first crossing span has minimum `s`
            }
        }

        const pageWidth = Math.max(minPageWidth, Math.min(safeVp, Math.floor(snapEnd) - cursor));
        pages.push({ start: cursor, width: pageWidth });
        cursor += pageWidth;
    }

    return pages.length > 0 ? pages : [{ start: 0, width: safeVp }];
}

/**
 * Measures line-box horizontal spans inside a `vertical-rl` content container
 * and returns line-aligned page stops preventing sliced vertical columns.
 */
export function measureVerticalRtlPageStops(
    colEl: HTMLElement,
    viewportWidth: number,
): VerticalPageStop[] {
    const safeVp = Math.max(120, Math.floor(viewportWidth));
    const totalWidth = Math.max(safeVp, Math.ceil(colEl.scrollWidth));
    if (totalWidth <= safeVp + 2) {
        return [{ start: 0, width: safeVp }];
    }

    const doc = colEl.ownerDocument;
    const colRect = colEl.getBoundingClientRect();
    const spans: Array<[number, number]> = [];

    if (typeof doc.createTreeWalker === 'function' && typeof doc.createRange === 'function') {
        const range = doc.createRange();
        const walker = doc.createTreeWalker(colEl, 4 /* NodeFilter.SHOW_TEXT */);
        let node = walker.nextNode();
        while (node) {
            if (node.nodeValue && node.nodeValue.trim().length > 0) {
                try {
                    range.selectNodeContents(node);
                    const rects = range.getClientRects();
                    for (let i = 0; i < rects.length; i++) {
                        const r = rects[i];
                        if (r.width < 1 || r.height < 1 || r.width >= safeVp * 0.82) continue;
                        const s = Math.max(0, colRect.right - r.right);
                        const e = Math.min(totalWidth, colRect.right - r.left);
                        if (e - s >= 1) spans.push([s, e]);
                    }
                } catch {
                    // Ignore transient range errors
                }
            }
            node = walker.nextNode();
        }
    }

    for (const el of colEl.querySelectorAll<HTMLElement>('img, svg, hr, table, pre')) {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || r.width >= safeVp * 0.85) continue;
        const s = Math.max(0, colRect.right - r.right);
        const e = Math.min(totalWidth, colRect.right - r.left);
        if (e - s >= 1) spans.push([s, e]);
    }

    return computeSnappedVerticalStops(spans, totalWidth, safeVp);
}

/**
 * Finds the page index in `pages` that contains `distFromRight`.
 */
export function findVerticalPageIndex(
    pages: ReadonlyArray<VerticalPageStop>,
    distFromRight: number,
): number {
    if (pages.length <= 1) return 0;
    const d = Math.max(0, distFromRight);
    let lo = 0;
    let hi = pages.length - 1;
    let ans = pages.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const p = pages[mid];
        if (d < p.start + p.width - 1) {
            ans = mid;
            hi = mid - 1;
        } else {
            lo = mid + 1;
        }
    }
    return ans;
}
