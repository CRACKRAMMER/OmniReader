export type VerticalNumberKind = 'plain' | 'tcy' | 'upright';

export interface VerticalNumberSegment {
    text: string;
    kind: VerticalNumberKind;
}

const ASCII_DIGIT_RUN_RE = /[0-9]+/g;
const LATIN_OR_UNDERSCORE_RE = /[A-Za-z_]/;
const COMPOUND_SEP_RE = /[.:/,-]/;
const ALNUM_RE = /[0-9A-Za-z]/;
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

const SKIP_VERTICAL_TAGS = new Set([
    'CODE',
    'PRE',
    'SCRIPT',
    'STYLE',
    'TEXTAREA',
    'KBD',
    'SAMP',
    'SVG',
    'MATH',
]);

/**
 * Classifies ASCII digit runs in Chinese vertical-rl prose following publishing rules:
 * - 2-digit standalone integers (e.g. `12`, `第15章`, `3月25日`) -> `'tcy'` (`text-combine-upright: all`)
 * - 1-digit or 3+-digit standalone integers (e.g. `8`, `2026年`, `100%`) -> `'upright'` (`text-orientation: upright`)
 * - Technical/compound tokens (`3.14`, `v2.1.0`, `2026-12-15`, `12:30`, `1,000`, `20km`, `A4`) -> `'plain'` (keep sideways)
 *
 * Strictly invariant in UTF-16 length: joining all segment texts always reproduces the exact input string.
 */
export function segmentVerticalNumbers(text: string): VerticalNumberSegment[] {
    if (!text || !/[0-9]/.test(text)) {
        return text ? [{ text, kind: 'plain' }] : [];
    }

    const segments: VerticalNumberSegment[] = [];
    let lastIndex = 0;
    ASCII_DIGIT_RUN_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = ASCII_DIGIT_RUN_RE.exec(text)) !== null) {
        const start = match.index;
        const token = match[0];
        const end = start + token.length;

        const prev = start > 0 ? text[start - 1] : '';
        const prev2 = start > 1 ? text[start - 2] : '';
        const next = end < text.length ? text[end] : '';
        const next2 = end + 1 < text.length ? text[end + 1] : '';

        const attachedToLatin =
            (prev !== '' && LATIN_OR_UNDERSCORE_RE.test(prev)) ||
            (next !== '' && LATIN_OR_UNDERSCORE_RE.test(next));

        const precededByCompound =
            prev !== '' &&
            COMPOUND_SEP_RE.test(prev) &&
            ((prev2 !== '' && ALNUM_RE.test(prev2)) ||
                (prev === '.' && (prev2 === '' || !CJK_OR_FULLWIDTH_RE.test(prev2))));

        const followedByCompound =
            next !== '' && COMPOUND_SEP_RE.test(next) && next2 !== '' && ALNUM_RE.test(next2);

        const kind: VerticalNumberKind =
            attachedToLatin || precededByCompound || followedByCompound
                ? 'plain'
                : token.length === 2
                  ? 'tcy'
                  : 'upright';

        if (kind === 'plain') {
            continue;
        }

        if (start > lastIndex) {
            segments.push({ text: text.slice(lastIndex, start), kind: 'plain' });
        }
        segments.push({ text: token, kind });
        lastIndex = end;
    }

    if (lastIndex < text.length) {
        segments.push({ text: text.slice(lastIndex), kind: 'plain' });
    }

    return segments;
}

export function classNameForVerticalNumberKind(kind: Exclude<VerticalNumberKind, 'plain'>): string {
    return kind === 'tcy' ? 'or-v-tcy' : 'or-v-upright';
}

function isInsideSkippedVerticalAncestor(el: HTMLElement | null, stopAt: HTMLElement): boolean {
    let cur = el;
    while (cur && cur !== stopAt) {
        if (SKIP_VERTICAL_TAGS.has(cur.tagName.toUpperCase())) return true;
        if (cur.classList.contains('or-v-tcy') || cur.classList.contains('or-v-upright')) {
            return true;
        }
        cur = cur.parentElement;
    }
    return false;
}

/**
 * Decorates ASCII numbers in an HTML fragment with `.or-v-tcy` / `.or-v-upright` spans
 * for vertical-rl rendering while skipping code/pre/svg/math and preserving exact text offsets.
 */
export function decorateVerticalNumbersInHtml(html: string): string {
    if (!html || !/[0-9]/.test(html)) return html;
    if (typeof DOMParser === 'undefined') return html;

    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let current = walker.nextNode();
    while (current) {
        if (
            current.nodeType === Node.TEXT_NODE &&
            current.nodeValue &&
            /[0-9]/.test(current.nodeValue) &&
            !isInsideSkippedVerticalAncestor(current.parentElement, doc.body)
        ) {
            textNodes.push(current as Text);
        }
        current = walker.nextNode();
    }

    for (const node of textNodes) {
        const val = node.nodeValue ?? '';
        const segments = segmentVerticalNumbers(val);
        if (segments.length <= 1 && segments[0]?.kind === 'plain') continue;
        const frag = doc.createDocumentFragment();
        for (const seg of segments) {
            if (seg.kind === 'plain') {
                frag.appendChild(doc.createTextNode(seg.text));
            } else {
                const span = doc.createElement('span');
                span.className = classNameForVerticalNumberKind(seg.kind);
                span.textContent = seg.text;
                frag.appendChild(span);
            }
        }
        node.parentNode?.replaceChild(frag, node);
    }

    return doc.body.innerHTML;
}

interface HastNode {
    type: string;
    tagName?: string;
    value?: string;
    properties?: Record<string, unknown>;
    children?: HastNode[];
}

/**
 * Rehype plugin for ReactMarkdown that wraps standalone vertical-rl numbers
 * in `<span class="or-v-tcy|or-v-upright">` without touching code blocks or links.
 */
export function createRehypeVerticalNumbersPlugin(enabled: boolean) {
    return () => (tree: HastNode) => {
        if (!enabled) return;

        const visit = (node: HastNode, insideSkip: boolean) => {
            const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
            const nextSkip = insideSkip || (node.type === 'element' && SKIP_VERTICAL_TAGS.has(tag));
            if (nextSkip || !Array.isArray(node.children)) return;

            const nextChildren: HastNode[] = [];
            let mutated = false;
            for (const child of node.children) {
                if (child.type === 'text' && typeof child.value === 'string' && /[0-9]/.test(child.value)) {
                    const segs = segmentVerticalNumbers(child.value);
                    if (segs.length > 1 || (segs.length === 1 && segs[0].kind !== 'plain')) {
                        mutated = true;
                        for (const seg of segs) {
                            if (seg.kind === 'plain') {
                                nextChildren.push({ type: 'text', value: seg.text });
                            } else {
                                nextChildren.push({
                                    type: 'element',
                                    tagName: 'span',
                                    properties: {
                                        className: [classNameForVerticalNumberKind(seg.kind)],
                                    },
                                    children: [{ type: 'text', value: seg.text }],
                                });
                            }
                        }
                        continue;
                    }
                }
                visit(child, false);
                nextChildren.push(child);
            }

            if (mutated) {
                node.children = nextChildren;
            }
        };

        visit(tree, false);
    };
}
