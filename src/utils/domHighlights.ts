import type { AnnotationRecord, HighlightColor, ReadingLocator } from '../types/index.ts';

export interface SelectionResolution {
    locator: ReadingLocator;
    quote: string;
    rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
}

function getBlockElement(node: Node | null, root: HTMLElement): HTMLElement | null {
    let cur: Node | null = node;
    while (cur && cur !== root) {
        if (cur.nodeType === 1 && (cur as HTMLElement).hasAttribute('data-block-index')) {
            return cur as HTMLElement;
        }
        cur = cur.parentNode;
    }
    return null;
}

/** Compute UTF-16 character offset within a block element's text content up to `(targetNode, targetOffset)`. */
function utf16OffsetWithinBlock(block: HTMLElement, targetNode: Node, targetOffset: number): number {
    if (targetNode.nodeType === 3) {
        const doc = block.ownerDocument;
        const walker = doc.createTreeWalker(block, 4 /* NodeFilter.SHOW_TEXT */);
        let offset = 0;
        let node: Node | null;
        while ((node = walker.nextNode())) {
            if (node === targetNode) {
                return offset + Math.min(Math.max(0, targetOffset), (node.textContent ?? '').length);
            }
            offset += (node.textContent ?? '').length;
        }
        return offset;
    }

    // Element boundary (e.g. Range.selectNodeContents, triple-click, or inline element boundary)
    let offset = 0;
    let found = false;
    const walk = (cur: Node): void => {
        if (found) return;
        if (cur === targetNode) {
            const limit = Math.min(Math.max(0, targetOffset), cur.childNodes.length);
            for (let i = 0; i < limit; i++) {
                offset += (cur.childNodes[i].textContent ?? '').length;
            }
            found = true;
            return;
        }
        if (cur.nodeType === 3) {
            offset += (cur.textContent ?? '').length;
            return;
        }
        for (let i = 0; i < cur.childNodes.length; i++) {
            walk(cur.childNodes[i]);
            if (found) return;
        }
    };
    walk(block);
    return offset;
}

export function resolveDomSelection(
    root: HTMLElement,
    selection: Selection | null,
    chapterIndex: number,
    totalChapters: number,
    chapterTitle?: string,
): SelectionResolution | null {
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
        return null;
    }

    const rawText = selection.toString().trim();
    if (!rawText) return null;

    const startBlock = getBlockElement(range.startContainer, root);
    const endBlock = getBlockElement(range.endContainer, root);
    const targetBlock = startBlock ?? endBlock;
    if (!targetBlock) return null;

    const blockIndex = Number(targetBlock.getAttribute('data-block-index') ?? '0');
    const blockLen = (targetBlock.textContent ?? '').length;
    let charOffset: number;
    let charLength: number;
    if (!startBlock && endBlock) {
        charOffset = 0;
        const endOffset = utf16OffsetWithinBlock(endBlock, range.endContainer, range.endOffset);
        charLength = Math.max(1, endOffset);
    } else if (startBlock && endBlock && startBlock === endBlock) {
        charOffset = utf16OffsetWithinBlock(targetBlock, range.startContainer, range.startOffset);
        const endOffset = utf16OffsetWithinBlock(targetBlock, range.endContainer, range.endOffset);
        charLength = Math.max(1, endOffset - charOffset);
    } else {
        charOffset = utf16OffsetWithinBlock(targetBlock, range.startContainer, range.startOffset);
        charLength = Math.max(1, blockLen - charOffset);
    }

    const rect =
        typeof range.getBoundingClientRect === 'function'
            ? range.getBoundingClientRect()
            : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    const totalBlocks = Math.max(1, root.querySelectorAll('[data-block-index]').length);
    const chapterSpan = 1 / Math.max(1, totalChapters);
    const percentage = Math.min(
        1,
        Math.max(0, chapterIndex * chapterSpan + (blockIndex / totalBlocks) * chapterSpan),
    );

    return {
        quote: rawText.slice(0, 1200),
        rect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
        },
        locator: {
            chapterIndex,
            blockIndex,
            charOffset,
            charLength,
            blockProgress: blockLen > 0 ? charOffset / blockLen : 0,
            percentage,
            chapterTitle,
            snippet: rawText.slice(0, 240),
        },
    };
}

/**
 * Selects an entire `[data-block-index]` paragraph element and returns a SelectionResolution
 * spanning its full text (used for mobile paragraph long-press and "Expand to Paragraph").
 */
export function resolveBlockSelection(
    root: HTMLElement,
    blockEl: HTMLElement,
    chapterIndex: number,
    totalChapters: number,
    chapterTitle?: string,
    selectInDom = true,
): SelectionResolution | null {
    if (!root.contains(blockEl)) return null;
    const rawText = (blockEl.textContent ?? '').trim();
    if (!rawText) return null;
    const fullLen = (blockEl.textContent ?? '').length;
    const blockIndex = Number(blockEl.getAttribute('data-block-index') ?? '0');

    if (selectInDom) {
        try {
            const doc = blockEl.ownerDocument;
            const win = doc.defaultView;
            const range = doc.createRange();
            range.selectNodeContents(blockEl);
            const sel = win?.getSelection();
            if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
            }
        } catch {
            // Ignore selection errors in headless/synthetic DOMs
        }
    }

    const rect =
        typeof blockEl.getBoundingClientRect === 'function'
            ? blockEl.getBoundingClientRect()
            : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    const totalBlocks = Math.max(1, root.querySelectorAll('[data-block-index]').length);
    const chapterSpan = 1 / Math.max(1, totalChapters);
    const percentage = Math.min(
        1,
        Math.max(0, chapterIndex * chapterSpan + (blockIndex / totalBlocks) * chapterSpan),
    );

    return {
        quote: rawText.slice(0, 1200),
        rect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
        },
        locator: {
            chapterIndex,
            blockIndex,
            charOffset: 0,
            charLength: Math.max(1, fullLen),
            blockProgress: 0,
            percentage,
            chapterTitle,
            snippet: rawText.slice(0, 240),
        },
    };
}

export function findSelectedBlockElement(
    root: HTMLElement,
    selection: Selection | null,
): HTMLElement | null {
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.startContainer)) return null;
    return getBlockElement(range.startContainer, root) ?? getBlockElement(range.endContainer, root);
}

export function clearHighlightsInContainer(root: HTMLElement): void {
    const marks = Array.from(root.querySelectorAll('mark.or-hl'));
    for (const mark of marks) {
        const parent = mark.parentNode;
        if (!parent) continue;
        while (mark.firstChild) {
            parent.insertBefore(mark.firstChild, mark);
        }
        parent.removeChild(mark);
        parent.normalize();
    }
}

export function applyHighlightsInContainer(
    root: HTMLElement,
    chapterIndex: number,
    annotations: AnnotationRecord[],
): void {
    clearHighlightsInContainer(root);
    const highlights = annotations.filter(
        a =>
            a.deletedAt === null &&
            a.kind === 'highlight' &&
            a.locator.chapterIndex === chapterIndex &&
            (a.locator.charLength ?? 0) > 0,
    );
    if (!highlights.length) return;

    const doc = root.ownerDocument;
    for (const ann of highlights) {
        if (!Number.isInteger(ann.locator.blockIndex) || ann.locator.blockIndex < 0) continue;
        const block = root.querySelector<HTMLElement>(`[data-block-index="${ann.locator.blockIndex}"]`);
        if (!block) continue;

        const targetStart = Math.max(0, ann.locator.charOffset);
        const targetEnd = targetStart + Math.max(1, ann.locator.charLength ?? 1);
        const color: HighlightColor = ann.color ?? 'amber';

        // Collect text nodes with cumulative offsets first before mutating DOM
        const walker = doc.createTreeWalker(block, 4 /* NodeFilter.SHOW_TEXT */);
        const segments: Array<{ node: Text; start: number; end: number }> = [];
        let cursor = 0;
        let current: Node | null;
        while ((current = walker.nextNode())) {
            const textNode = current as Text;
            const len = textNode.length;
            const segEnd = cursor + len;
            if (segEnd > targetStart && cursor < targetEnd) {
                segments.push({ node: textNode, start: cursor, end: segEnd });
            }
            cursor = segEnd;
            if (cursor >= targetEnd) break;
        }

        for (const seg of segments) {
            const localStart = Math.max(0, targetStart - seg.start);
            const localEnd = Math.min(seg.node.length, targetEnd - seg.start);
            if (localEnd <= localStart) continue;

            let targetText = seg.node;
            if (localStart > 0) {
                targetText = targetText.splitText(localStart);
            }
            if (localEnd - localStart < targetText.length) {
                targetText.splitText(localEnd - localStart);
            }

            const mark = doc.createElement('mark');
            mark.className = 'or-hl';
            mark.dataset.hlColor = color;
            mark.dataset.annotationId = ann.id;
            if (ann.note) mark.dataset.hasNote = 'true';
            targetText.parentNode?.insertBefore(mark, targetText);
            mark.appendChild(targetText);
        }
    }
}
