/**
 * Strict HTTP(S) URL validation helpers to prevent `javascript:`, `data:`,
 * `file:`, or malformed scheme injection from untrusted discovery documents
 * or external links.
 */

export function parseHttpUrl(raw: string | null | undefined, base?: string): URL | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = base ? new URL(trimmed, base.endsWith('/') ? base : `${base}/`) : new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

export function assertHttpUrl(raw: string | null | undefined, label: string, base?: string): string {
    const parsed = parseHttpUrl(raw, base);
    if (!parsed) {
        throw new Error(`Invalid ${label}: only http:// and https:// URLs are allowed`);
    }
    return parsed.toString();
}

export function isSafeHttpUrl(raw: string | null | undefined): boolean {
    return parseHttpUrl(raw) !== null;
}
