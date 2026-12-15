import { cloudHttpRequest } from '../providers/cloud/nativeHttp.ts';
import { isTauriRuntime } from '../providers/runtime.ts';

export const GITHUB_REPO = 'CRACKRAMMER/OmniReader';
export const RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`;
export const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

export interface UpdateCheckResult {
    status: 'up-to-date' | 'update-available';
    currentVersion: string;
    latestVersion: string;
    releaseUrl: string;
    releaseName: string;
    publishedAt: string | null;
    notesPreview: string;
    checkedAt: number;
}

interface ParsedSemver {
    major: number;
    minor: number;
    patch: number;
    prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
    const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? '';
    if (!cleaned) return null;
    const dashIdx = cleaned.indexOf('-');
    const core = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
    const pre = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
    const parts = core.split('.');
    if (parts.length < 2 || parts.length > 3) return null;
    const major = Number(parts[0]);
    const minor = Number(parts[1]);
    const patch = parts.length === 3 ? Number(parts[2]) : 0;
    if (![major, minor, patch].every(n => Number.isInteger(n) && n >= 0)) {
        return null;
    }
    return {
        major,
        minor,
        patch,
        prerelease: pre ? pre.split('.').filter(Boolean) : [],
    };
}

/**
 * Compare two SemVer version strings (e.g. "2.1.2" vs "v2.1.1").
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    if (!pa || !pb) {
        const na = a.trim().replace(/^v/i, '');
        const nb = b.trim().replace(/^v/i, '');
        if (na === nb) return 0;
        return na > nb ? 1 : -1;
    }
    if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
    if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
    if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

    const aHasPre = pa.prerelease.length > 0;
    const bHasPre = pb.prerelease.length > 0;
    if (!aHasPre && !bHasPre) return 0;
    if (!aHasPre && bHasPre) return 1;
    if (aHasPre && !bHasPre) return -1;

    const len = Math.max(pa.prerelease.length, pb.prerelease.length);
    for (let i = 0; i < len; i++) {
        const idA = pa.prerelease[i];
        const idB = pb.prerelease[i];
        if (idA === undefined) return -1;
        if (idB === undefined) return 1;
        if (idA === idB) continue;
        const numA = /^\d+$/.test(idA) ? Number(idA) : null;
        const numB = /^\d+$/.test(idB) ? Number(idB) : null;
        if (numA !== null && numB !== null) return numA > numB ? 1 : -1;
        if (numA !== null) return -1;
        if (numB !== null) return 1;
        return idA > idB ? 1 : -1;
    }
    return 0;
}

export function isTrustedReleaseUrl(rawUrl: string | null | undefined): boolean {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl.trim());
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') {
            return false;
        }
        const prefix = `/${GITHUB_REPO}/releases`;
        return parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`);
    } catch {
        return false;
    }
}

function summarizeReleaseBody(rawBody: unknown): string {
    if (typeof rawBody !== 'string') return '';
    const cleaned = rawBody
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^\s*[-*]\s+/gm, '• ')
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (cleaned.length <= 360) return cleaned;
    return `${cleaned.slice(0, 357).trimEnd()}…`;
}

export async function checkForAppUpdate(
    currentVersion: string,
    options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<UpdateCheckResult> {
    const cleanCurrent = currentVersion.trim().replace(/^v/i, '') || '0.0.0';
    const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
    };
    if (!options?.fetchImpl && isTauriRuntime()) {
        headers['User-Agent'] = `OmniReader/${cleanCurrent}`;
    }

    const res = await cloudHttpRequest(
        {
            url: LATEST_RELEASE_API_URL,
            method: 'GET',
            headers,
            timeoutMs: options?.timeoutMs ?? 12_000,
        },
        options?.fetchImpl,
    );

    if (res.status === 404) {
        throw new Error('No published release found yet');
    }
    if (res.status === 403 || res.status === 429) {
        throw new Error('GitHub API rate limit reached. Open the Releases page directly.');
    }
    if (!res.ok) {
        throw new Error(`Update check failed (HTTP ${res.status})`);
    }

    let payload: Record<string, unknown>;
    try {
        payload = JSON.parse(res.text()) as Record<string, unknown>;
    } catch {
        throw new Error('Invalid update metadata returned by GitHub');
    }

    const rawTag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
    const latestVersion = rawTag.replace(/^v/i, '');
    if (!latestVersion) {
        throw new Error('Latest release tag is missing');
    }

    const rawHtmlUrl = typeof payload.html_url === 'string' ? payload.html_url.trim() : '';
    const releaseUrl = isTrustedReleaseUrl(rawHtmlUrl) ? rawHtmlUrl : RELEASES_PAGE_URL;
    const releaseName =
        typeof payload.name === 'string' && payload.name.trim()
            ? payload.name.trim()
            : `v${latestVersion}`;
    const publishedAt =
        typeof payload.published_at === 'string' && payload.published_at.trim()
            ? payload.published_at.trim()
            : null;
    const notesPreview = summarizeReleaseBody(payload.body);
    const hasUpdate = compareSemver(latestVersion, cleanCurrent) > 0;

    return {
        status: hasUpdate ? 'update-available' : 'up-to-date',
        currentVersion: cleanCurrent,
        latestVersion,
        releaseUrl,
        releaseName,
        publishedAt,
        notesPreview,
        checkedAt: Date.now(),
    };
}

export async function openReleasesUrl(url: string = RELEASES_PAGE_URL): Promise<void> {
    const safeUrl = isTrustedReleaseUrl(url) ? url.trim() : RELEASES_PAGE_URL;
    if (isTauriRuntime()) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke<void>('open_external_url', { url: safeUrl });
        return;
    }
    if (typeof window !== 'undefined') {
        window.open(safeUrl, '_blank', 'noopener,noreferrer');
    }
}
