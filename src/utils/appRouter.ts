import type { WorkspaceTab } from '../types/index.ts';

export type AppRoute =
    | { kind: 'tab'; tab: WorkspaceTab }
    | { kind: 'read'; bookId: string };

const VALID_TABS = new Set<WorkspaceTab>(['desk', 'shelf', 'library', 'notes', 'stats']);

export function parseAppHash(rawHash: string): AppRoute | null {
    const cleaned = rawHash.replace(/^#\/?/, '').trim();
    if (!cleaned) return null;
    if (cleaned.startsWith('read/')) {
        const rawId = cleaned.slice(5);
        if (!rawId) return null;
        try {
            return { kind: 'read', bookId: decodeURIComponent(rawId) };
        } catch {
            return { kind: 'read', bookId: rawId };
        }
    }
    const seg = cleaned.split(/[/?]/)[0] as WorkspaceTab;
    if (VALID_TABS.has(seg)) {
        return { kind: 'tab', tab: seg };
    }
    return null;
}

export function formatAppHash(route: AppRoute): string {
    if (route.kind === 'read') {
        return `#/read/${encodeURIComponent(route.bookId)}`;
    }
    return `#/${route.tab}`;
}

export function syncRouteToHistory(route: AppRoute, mode: 'push' | 'replace' = 'push'): void {
    if (typeof window === 'undefined' || typeof window.history === 'undefined') return;
    const targetHash = formatAppHash(route);
    if (window.location.hash === targetHash) return;
    try {
        const nextUrl = `${window.location.pathname}${window.location.search}${targetHash}`;
        if (mode === 'replace') {
            window.history.replaceState({ orRoute: route }, '', nextUrl);
        } else {
            window.history.pushState({ orRoute: route }, '', nextUrl);
        }
    } catch {
        // Ignore history restrictions in opaque/sandboxed frames
    }
}
