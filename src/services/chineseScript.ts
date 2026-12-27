import { useEffect, useState } from 'react';
import type { TextScriptMode } from '../types/index.ts';

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const SKIP_TAGS = new Set(['CODE', 'PRE', 'SCRIPT', 'STYLE', 'TEXTAREA', 'KBD', 'SAMP']);

type RawConverter = (input: string) => string;

const converterCache = new Map<Exclude<TextScriptMode, 'original'>, RawConverter>();
const inflightLoads = new Map<Exclude<TextScriptMode, 'original'>, Promise<RawConverter>>();

export function hasCjkCharacters(text: string): boolean {
    return CJK_RE.test(text);
}

/**
 * Wrap an OpenCC converter so UTF-16 string length is strictly invariant.
 * This guarantees ReadingLocator `charOffset` / `charLength` highlight offsets
 * remain 100% aligned when switching between `zh-Hans`, `zh-Hant`, and `original`.
 */
export function makeLengthSafeConverter(rawConverter: RawConverter): RawConverter {
    return (text: string): string => {
        if (!text || !CJK_RE.test(text)) return text;
        const fast = rawConverter(text);
        if (fast.length === text.length) return fast;

        // Rare fallback: preserve exact UTF-16 code-unit length character by character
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

const IDENTITY_CONVERTER: RawConverter = text => text;

/**
 * Lazily load and cache the OpenCC character-level converter for the target script.
 * - `zh-Hans`: Traditional -> Simplified (`from: 't', to: 'cn'`) via split `opencc-js/t2cn` chunk
 * - `zh-Hant`: Simplified -> HK/TW Traditional (`from: 'cn', to: 'tw'`) via split `opencc-js/cn2t` chunk
 * - `original`: identity (loads nothing)
 */
export async function ensureScriptConverter(mode: TextScriptMode): Promise<RawConverter> {
    if (mode === 'original') return IDENTITY_CONVERTER;

    const cached = converterCache.get(mode);
    if (cached) return cached;

    const existingPromise = inflightLoads.get(mode);
    if (existingPromise) return existingPromise;

    const loadPromise = (async (): Promise<RawConverter> => {
        if (mode === 'zh-Hans') {
            const mod = await import('opencc-js/t2cn');
            const Converter = mod.Converter ?? mod.default?.Converter;
            const safe = makeLengthSafeConverter(Converter({ from: 't', to: 'cn' }));
            converterCache.set('zh-Hans', safe);
            return safe;
        }
        const mod = await import('opencc-js/cn2t');
        const Converter = mod.Converter ?? mod.default?.Converter;
        const safe = makeLengthSafeConverter(Converter({ from: 'cn', to: 'tw' }));
        converterCache.set('zh-Hant', safe);
        return safe;
    })();

    inflightLoads.set(mode, loadPromise);
    try {
        return await loadPromise;
    } finally {
        inflightLoads.delete(mode);
    }
}

export function getCachedScriptConverter(mode: TextScriptMode): RawConverter | null {
    if (mode === 'original') return IDENTITY_CONVERTER;
    return converterCache.get(mode) ?? null;
}

export async function convertChineseText(text: string, mode: TextScriptMode): Promise<string> {
    if (!text || mode === 'original' || !CJK_RE.test(text)) return text;
    const conv = await ensureScriptConverter(mode);
    return conv(text);
}

/**
 * Convert visible text nodes inside an HTML fragment while skipping code blocks,
 * scripts, and styles. Preserves markup, attributes, and `data-block-index`.
 */
export function convertHtmlTextNodes(html: string, convert: RawConverter): string {
    if (!html || convert === IDENTITY_CONVERTER || !CJK_RE.test(html)) return html;
    if (typeof DOMParser === 'undefined') return html;

    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let current = walker.nextNode();
    while (current) {
        if (current.nodeType === Node.TEXT_NODE) {
            let parent: HTMLElement | null = current.parentElement;
            let skip = false;
            while (parent && parent !== doc.body) {
                if (SKIP_TAGS.has(parent.tagName.toUpperCase())) {
                    skip = true;
                    break;
                }
                parent = parent.parentElement;
            }
            if (!skip) {
                nodes.push(current as Text);
            }
        }
        current = walker.nextNode();
    }
    for (const node of nodes) {
        const val = node.nodeValue;
        if (val && CJK_RE.test(val)) {
            node.nodeValue = convert(val);
        }
    }
    return doc.body.innerHTML;
}

interface HastNode {
    type: string;
    tagName?: string;
    value?: string;
    children?: HastNode[];
}

/**
 * Lightweight rehype plugin for ReactMarkdown that transforms prose text nodes
 * without touching `<code>`, `<pre>`, `<script>`, `<style>`, or link URLs.
 */
export function createRehypeChineseScriptPlugin(convert: RawConverter) {
    return () => (tree: HastNode) => {
        if (convert === IDENTITY_CONVERTER) return;
        const visit = (node: HastNode, insideSkip: boolean) => {
            const nextSkip =
                insideSkip ||
                (node.type === 'element' &&
                    typeof node.tagName === 'string' &&
                    SKIP_TAGS.has(node.tagName.toUpperCase()));
            if (node.type === 'text' && !nextSkip && typeof node.value === 'string') {
                if (CJK_RE.test(node.value)) {
                    node.value = convert(node.value);
                }
                return;
            }
            if (Array.isArray(node.children)) {
                for (const child of node.children) {
                    visit(child, nextSkip);
                }
            }
        };
        visit(tree, false);
    };
}

/**
 * React hook returning a synchronous text converter for the selected `TextScriptMode`.
 * Triggers a clean re-render once the lazy dictionary chunk resolves.
 */
export function useChineseScriptConverter(mode: TextScriptMode): {
    convert: RawConverter;
    ready: boolean;
    revision: number;
} {
    const [revision, setRevision] = useState(0);
    const cached = getCachedScriptConverter(mode);

    useEffect(() => {
        if (mode === 'original' || getCachedScriptConverter(mode)) return;
        let cancelled = false;
        void ensureScriptConverter(mode).then(() => {
            if (!cancelled) {
                setRevision(r => r + 1);
            }
        }).catch(() => {
            // Leave the original text readable if an offline dictionary is missing.
        });
        return () => {
            cancelled = true;
        };
    }, [mode]);

    return {
        convert: cached ?? IDENTITY_CONVERTER,
        ready: cached !== null,
        revision,
    };
}
