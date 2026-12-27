import type { ImportedFont } from '../types/index.ts';

const SAFE_FALLBACK_FONT_FAMILY =
    "Georgia, 'Noto Serif SC', 'Source Han Serif SC', 'Noto Serif TC', 'Source Han Serif TC', serif";

const SAFE_DATA_FONT_URL_RE =
    /^data:(?:font\/(?:ttf|otf|woff|woff2|sfnt|truetype|opentype)|application\/(?:x-font-(?:ttf|otf|truetype|opentype|woff|woff2)|font-(?:woff|woff2|sfnt)|vnd\.ms-(?:fontobject|opentype)|octet-stream));base64,[A-Za-z0-9+/=\s]+$/i;

const SAFE_CSS_DATA_URI_RE =
    /^data:(?:image\/(?:png|jpeg|jpg|gif|webp|avif)|font\/(?:ttf|otf|woff|woff2|sfnt|truetype|opentype)|application\/(?:x-font-(?:ttf|otf|truetype|opentype|woff|woff2)|font-(?:woff|woff2|sfnt)|vnd\.ms-(?:fontobject|opentype)));base64,[A-Za-z0-9+/=\s]+$/i;

function stripStyleBreakout(css: string): string {
    let prev = '';
    let cur = css;
    while (cur !== prev) {
        prev = cur;
        cur = cur.replace(/<\/\s*style/gi, '');
    }
    return cur.replace(/</g, '');
}

export function isSafeCssUrlValue(rawUrl: string): boolean {
    const trimmed = rawUrl.trim().replace(/^['"]|['"]$/g, '').trim();
    if (!trimmed) return false;
    if (/^blob:/i.test(trimmed)) return !/[\s"'()<>\\]/.test(trimmed);
    return SAFE_CSS_DATA_URI_RE.test(trimmed);
}

export function isSafeImportedFontDataUrl(dataUrl: string): boolean {
    if (typeof dataUrl !== 'string') return false;
    const trimmed = dataUrl.trim();
    if (!trimmed || /["'()<>\\]/.test(trimmed) || /<\/\s*style/i.test(trimmed)) {
        return false;
    }
    return SAFE_DATA_FONT_URL_RE.test(trimmed);
}

/**
 * Sanitize CSS `font-family` values before interpolating into `<style>` tags.
 * Rejects CSS breakout syntax (`;`, `{`, `}`, `</style`, `url(`, `expression(`).
 */
export function sanitizeFontFamily(raw: string | null | undefined): string {
    if (typeof raw !== 'string') return SAFE_FALLBACK_FONT_FAMILY;
    const cleaned = stripStyleBreakout(raw)
        .replace(/[\r\n\0;{}<>]/g, ' ')
        .trim();
    if (!cleaned || /(?:url\s*\(|expression\s*\(|@import|javascript:)/i.test(cleaned)) {
        return SAFE_FALLBACK_FONT_FAMILY;
    }
    const families = cleaned
        .split(',')
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => {
            const unquoted = part.replace(/^['"]+|['"]+$/g, '').trim();
            if (!unquoted) return '';
            const safeChars = unquoted.replace(/[^a-zA-Z0-9\u00A0-\uFFFF _.-]/g, '').trim();
            if (!safeChars) return '';
            if (/^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace)$/i.test(safeChars)) {
                return safeChars;
            }
            return /\s/.test(safeChars) ? `'${safeChars}'` : safeChars;
        })
        .filter(Boolean);

    return families.length > 0 ? families.join(', ') : SAFE_FALLBACK_FONT_FAMILY;
}

/**
 * Build validated `@font-face` declarations for user-imported local fonts.
 * Prefers lightweight `blob:` URLs (backed by binary IDB `assets`) when present,
 * falling back to validated `data:` URLs for compatibility.
 */
export function buildImportedFontFaceCss(fonts: ImportedFont[]): string {
    return fonts
        .map(f => {
            const safeName = stripStyleBreakout(f.name)
                .replace(/[^a-zA-Z0-9\u00A0-\uFFFF _.-]/g, '')
                .trim();
            if (!safeName) return '';
            const blobCandidate = typeof f.blobUrl === 'string' ? f.blobUrl.trim() : '';
            if (blobCandidate && /^blob:/i.test(blobCandidate) && !/[\s"'()<>\\]/.test(blobCandidate)) {
                return `@font-face { font-family: "${safeName}"; src: url("${blobCandidate}"); font-display: swap; }`;
            }
            if (!isSafeImportedFontDataUrl(f.dataUrl)) return '';
            return `@font-face { font-family: "${safeName}"; src: url("${f.dataUrl.trim()}"); font-display: swap; }`;
        })
        .filter(Boolean)
        .join('\n');
}

function splitCssDeclarations(cssText: string): string[] {
    const result: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    let parenDepth = 0;
    let escaped = false;
    for (let i = 0; i < cssText.length; i++) {
        const ch = cssText[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            current += ch;
            escaped = true;
            continue;
        }
        if (quote) {
            current += ch;
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === '(') {
            parenDepth++;
            current += ch;
            continue;
        }
        if (ch === ')' && parenDepth > 0) {
            parenDepth--;
            current += ch;
            continue;
        }
        if (ch === ';' && parenDepth === 0) {
            result.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    if (current) result.push(current);
    return result;
}

/** Decode CSS backslash escapes (CSS Syntax §4.3.7) and strip CSS comments before security checks. */
function decodeCssForInspection(raw: string): string {
    const unescaped = raw.replace(
        /\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\r\n\f])/g,
        (_full, hex: string | undefined, literal: string | undefined) => {
            if (hex !== undefined) {
                const cp = parseInt(hex, 16);
                if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
                    return '\uFFFD';
                }
                return String.fromCodePoint(cp);
            }
            return literal ?? '';
        },
    );
    return unescaped.replace(/\/\*[\s\S]*?\*\//g, '');
}

const DANGEROUS_CSS_FN_RE = /(?:expression\s*\(|javascript:|@import|image-set\s*\()/i;
const URL_CAPABLE_PROP_RE =
    /^(?:src|background|background-image|list-style|list-style-image|content|cursor|mask|mask-image|border-image|border-image-source|clip-path|filter|shape-outside)$/i;

function sanitizeDeclarationBlock(cssText: string): string {
    const cleaned = stripStyleBreakout(cssText);
    const decls: string[] = [];
    for (const rawDecl of splitCssDeclarations(cleaned)) {
        const idx = rawDecl.indexOf(':');
        if (idx <= 0) continue;
        const prop = rawDecl.slice(0, idx).trim();
        let val = rawDecl.slice(idx + 1).trim();
        if (!prop || !val) continue;
        if (!/^[a-zA-Z-][a-zA-Z0-9_-]*$/.test(prop)) continue;
        if (/^(?:behavior|-moz-binding)$/i.test(prop)) continue;

        const decoded = decodeCssForInspection(val);
        if (DANGEROUS_CSS_FN_RE.test(val) || DANGEROUS_CSS_FN_RE.test(decoded)) continue;

        // Never re-emit decoded escapes as CSS syntax. Local font and image
        // URLs are generated without escapes and checked against the allowlist.
        if (val.includes('\\') && /url\s*\(/i.test(decoded)) continue;

        let blocked = false;
        val = val.replace(/url\(\s*([^)]*?)\s*\)/gi, (full, inner: string) => {
            if (isSafeCssUrlValue(inner)) {
                return full;
            }
            blocked = true;
            return 'none';
        });
        if (blocked && (prop.startsWith('--') || URL_CAPABLE_PROP_RE.test(prop))) {
            continue;
        }
        decls.push(`${prop}: ${val}`);
    }
    return decls.join('; ');
}

function sanitizeFontFaceRule(cssText: string): string {
    const match = cssText.match(/^@font-face\s*\{([\s\S]*)\}\s*$/i);
    if (!match) return '';
    const inner = sanitizeDeclarationBlock(match[1]);
    // Must retain a valid font-family and local/safe src
    if (!/font-family\s*:/i.test(inner) || !/src\s*:/i.test(inner)) return '';
    return `@font-face { ${inner} }`;
}

function splitTopLevelCommas(selectorText: string): string[] {
    const parts: string[] = [];
    let current = '';
    let parenDepth = 0;
    let bracketDepth = 0;
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < selectorText.length; i++) {
        const ch = selectorText[i];
        if (quote) {
            current += ch;
            if (ch === '\\' && i + 1 < selectorText.length) {
                current += selectorText[++i];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === '(') parenDepth++;
        else if (ch === ')' && parenDepth > 0) parenDepth--;
        else if (ch === '[') bracketDepth++;
        else if (ch === ']' && bracketDepth > 0) bracketDepth--;
        if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    if (current) parts.push(current);
    return parts;
}

function scopeSelectors(selectorText: string, scopeSelector: string): string {
    return splitTopLevelCommas(selectorText)
        .map(selector => {
            const trimmed = stripStyleBreakout(selector).trim();
            const rootPseudoMatch = trimmed.match(/^(?:html|body|:root)(:[\s\S]*)$/i);
            if (rootPseudoMatch) {
                return `${scopeSelector}${rootPseudoMatch[1]}`;
            }
            const clean = trimmed.replace(/^(?:html|body|:root)\b\s*/i, '');
            if (!clean) return scopeSelector;
            return `${scopeSelector} ${clean}`;
        })
        .join(', ');
}

function fallbackScopeCss(css: string, scopeSelector: string): string {
    // Strip comments, @import/@charset/@namespace, and </style breakouts
    const stripped = stripStyleBreakout(css)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/@(?:import|charset|namespace)\b[^;]*;/gi, '');

    const out: string[] = [];
    const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = ruleRe.exec(stripped)) !== null) {
        const sel = m[1].trim();
        const body = sanitizeDeclarationBlock(m[2]);
        if (!sel || !body) continue;
        out.push(`${scopeSelectors(sel, scopeSelector)} { ${body} }`);
    }
    return stripStyleBreakout(out.join('\n'));
}

/**
 * Scope user or EPUB CSS strictly inside `.or-reader-scope` (or `.or-epub-body`)
 * while stripping `</style>` breakouts, `@import`, external `url(...)` exfiltration,
 * and legacy CSS script vectors.
 */
export function scopeReaderCss(css: string, scopeSelector = '.or-reader-scope'): string {
    if (!css || !css.trim()) return '';
    const preCleaned = stripStyleBreakout(css).replace(/@(?:import|charset|namespace)\b[^;]*;/gi, '');
    if (!preCleaned.trim()) return '';

    if (typeof CSSStyleSheet === 'undefined') {
        return fallbackScopeCss(preCleaned, scopeSelector);
    }

    let sheet: CSSStyleSheet;
    try {
        sheet = new CSSStyleSheet();
        sheet.replaceSync(preCleaned);
    } catch {
        return fallbackScopeCss(preCleaned, scopeSelector);
    }

    const visit = (rules: CSSRuleList): string =>
        Array.from(rules)
            .map(rule => {
                if (typeof CSSStyleRule !== 'undefined' && rule instanceof CSSStyleRule) {
                    const decls = sanitizeDeclarationBlock(rule.style.cssText);
                    if (!decls) return '';
                    return `${scopeSelectors(rule.selectorText, scopeSelector)}{${decls}}`;
                }
                if (typeof CSSMediaRule !== 'undefined' && rule instanceof CSSMediaRule) {
                    const inner = visit(rule.cssRules);
                    if (!inner.trim()) return '';
                    return `@media ${stripStyleBreakout(rule.conditionText)}{${inner}}`;
                }
                if (typeof CSSSupportsRule !== 'undefined' && rule instanceof CSSSupportsRule) {
                    const inner = visit(rule.cssRules);
                    if (!inner.trim()) return '';
                    return `@supports ${stripStyleBreakout(rule.conditionText)}{${inner}}`;
                }
                if (typeof CSSFontFaceRule !== 'undefined' && rule instanceof CSSFontFaceRule) {
                    return sanitizeFontFaceRule(rule.cssText);
                }
                return '';
            })
            .filter(Boolean)
            .join('\n');

    return stripStyleBreakout(visit(sheet.cssRules));
}
