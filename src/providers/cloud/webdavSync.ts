import {
    exportLocalBackupSnapshot,
    importLocalBackupSnapshot,
    type LocalBackupSnapshot,
} from '../../services/localBackup.ts';
import { syncCloudBookFiles } from './cloudBookFiles.ts';
import { assertHttpUrl } from '../../utils/urlSafety.ts';
import type {
    CloudSyncResult,
    WebDavSyncConfig,
} from './cloudSyncTypes.ts';
import { bytesToBase64, cloudHttpRequest, snapshotWriteHeaders, utf8ToBytes, verifyCloudSnapshot } from './nativeHttp.ts';

export interface WebDavEntry {
    href: string;
    name: string;
    isCollection: boolean;
    contentLength?: number;
}

export function buildBasicAuthHeader(username: string, password: string): string {
    return `Basic ${bytesToBase64(utf8ToBytes(`${username}:${password}`))}`;
}

export { isSafeRemoteBookName, sanitizeCloudBookFilename, sha256Hex } from './cloudBookFiles.ts';

export function normalizeWebDavFolderUrl(rawUrl: string): string {
    const safe = assertHttpUrl(rawUrl, 'WebDAV URL');
    return safe.endsWith('/') ? safe : `${safe}/`;
}

/**
 * Namespace-agnostic WebDAV PROPFIND XML parser that runs identically in WebView and Node tests.
 */
export function parseWebDavPropfindXml(xml: string): WebDavEntry[] {
    const entries: WebDavEntry[] = [];
    const responseRegex = /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
    let match: RegExpExecArray | null;
    while ((match = responseRegex.exec(xml)) !== null) {
        const block = match[1];
        const hrefMatch = block.match(/<(?:[a-zA-Z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/i);
        if (!hrefMatch) continue;
        const href = hrefMatch[1].trim();
        const isCollection = /<(?:[a-zA-Z0-9_-]+:)?collection\b[^>]*\/?>/i.test(block);
        const lenMatch = block.match(
            /<(?:[a-zA-Z0-9_-]+:)?getcontentlength\b[^>]*>\s*(\d+)\s*<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i,
        );
        const cleanHref = href.replace(/\/+$/, '');
        const lastSeg = cleanHref.split('/').pop() ?? '';
        let decoded = lastSeg;
        try {
            decoded = decodeURIComponent(lastSeg);
        } catch {
            // Keep raw segment if malformed percent-encoding
        }
        entries.push({
            href,
            name: decoded,
            isCollection,
            contentLength: lenMatch ? Number(lenMatch[1]) : undefined,
        });
    }
    return entries;
}

export function sanitizeSnapshotForCloud(snapshot: LocalBackupSnapshot): LocalBackupSnapshot {
    const bg = snapshot.preferences.backgroundImage;
    if (!bg) return snapshot;
    return {
        ...snapshot,
        preferences: {
            ...snapshot.preferences,
            backgroundImage: { enabled: false, dataUrl: '', blurPx: bg.blurPx, opacity: bg.opacity },
        },
    };
}

async function ensureWebDavCollection(
    folderUrl: string,
    authHeader: string,
    fetchImpl?: typeof fetch,
): Promise<void> {
    const res = await cloudHttpRequest(
        {
            url: folderUrl,
            method: 'MKCOL',
            headers: {
                Authorization: authHeader,
            },
        },
        fetchImpl,
    );
    // 201 Created, 200 OK, 301/302 redirect, 405 Method Not Allowed (already exists), 409/204
    if (
        res.status === 201 ||
        res.status === 200 ||
        res.status === 204 ||
        res.status === 405 ||
        res.status === 301 ||
        res.status === 302
    ) {
        return;
    }
    if (res.status === 401 || res.status === 403) {
        throw new Error(`WebDAV authentication failed (HTTP ${res.status})`);
    }
    // Some servers return 409 if already exists or parent missing; probe with PROPFIND to verify.
    const probe = await cloudHttpRequest(
        {
            url: folderUrl,
            method: 'PROPFIND',
            headers: {
                Authorization: authHeader,
                Depth: '0',
            },
        },
        fetchImpl,
    );
    if (!probe.ok && probe.status !== 207) {
        throw new Error(
            `Cannot access or create WebDAV folder (MKCOL ${res.status}, PROPFIND ${probe.status})`,
        );
    }
}

export async function testWebDavConnection(
    config: Pick<WebDavSyncConfig, 'url' | 'username'>,
    password: string,
    fetchImpl?: typeof fetch,
): Promise<{ ok: boolean; entriesCount: number }> {
    const baseUrl = normalizeWebDavFolderUrl(config.url);
    const authHeader = buildBasicAuthHeader(config.username, password);
    const res = await cloudHttpRequest(
        {
            url: baseUrl,
            method: 'PROPFIND',
            headers: {
                Authorization: authHeader,
                Depth: '1',
                'Content-Type': 'application/xml; charset=utf-8',
            },
        },
        fetchImpl,
    );

    if (res.status === 404) {
        await ensureWebDavCollection(baseUrl, authHeader, fetchImpl);
        return { ok: true, entriesCount: 0 };
    }
    if (res.status === 401 || res.status === 403) {
        throw new Error(`WebDAV authentication failed (HTTP ${res.status})`);
    }
    if (!res.ok && res.status !== 207) {
        throw new Error(`WebDAV server responded with HTTP ${res.status}`);
    }
    const entries = parseWebDavPropfindXml(res.text());
    return { ok: true, entriesCount: Math.max(0, entries.length - 1) };
}

export async function syncWithWebDav(params: {
    config: WebDavSyncConfig;
    password: string;
    fetchImpl?: typeof fetch;
    assertConnected?: () => Promise<void>;
    stateHooks?: {
        exportSnapshot: () => Promise<LocalBackupSnapshot>;
        importSnapshot: (raw: unknown) => Promise<{
            collectionsMerged: number;
            progressMerged: number;
            annotationsMerged: number;
            sessionsMerged: number;
        }>;
    };
}): Promise<CloudSyncResult> {
    const baseUrl = normalizeWebDavFolderUrl(params.config.url);
    const authHeader = buildBasicAuthHeader(params.config.username, params.password);
    const exportSnap = params.stateHooks?.exportSnapshot ?? exportLocalBackupSnapshot;
    const importSnap = params.stateHooks?.importSnapshot ??
        ((raw: unknown) => importLocalBackupSnapshot(raw, { source: 'cloud' }));

    await ensureWebDavCollection(baseUrl, authHeader, params.fetchImpl);

    let collectionsMerged = 0;
    let progressMerged = 0;
    let annotationsMerged = 0;
    let sessionsMerged = 0;

    const stateUrl = `${baseUrl}sync-state-v1.json`;
    const readJson = (url: string) => cloudHttpRequest({
        url,
        method: 'GET',
        headers: { Authorization: authHeader, Accept: 'application/json' },
    }, params.fetchImpl);
    const getStateRes = await readJson(stateUrl);

    if (getStateRes.ok && getStateRes.bytes.byteLength > 0) {
        try {
            const parsed: unknown = JSON.parse(getStateRes.text());
            await params.assertConnected?.();
            const merged = await importSnap(parsed);
            collectionsMerged = merged.collectionsMerged;
            progressMerged = merged.progressMerged;
            annotationsMerged = merged.annotationsMerged;
            sessionsMerged = merged.sessionsMerged;
        } catch (err) {
            throw new Error(
                `Failed to merge remote WebDAV state: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    } else if (getStateRes.status !== 404) {
        throw new Error(`WebDAV read failed (HTTP ${getStateRes.status})`);
    }

    const writeJson = async (url: string, original: typeof getStateRes, text: string) => {
        const reload = () => readJson(url);
        const conditions = await snapshotWriteHeaders(original, reload);
        await params.assertConnected?.();
        const result = await cloudHttpRequest({
            url,
            method: 'PUT',
            headers: {
                Authorization: authHeader,
                ...conditions,
                'Content-Type': 'application/json; charset=utf-8',
            },
            body: text,
        }, params.fetchImpl);
        if (!result.ok) throw new Error(`WebDAV write failed (HTTP ${result.status})`);
        await verifyCloudSnapshot(text, reload);
    };
    const mergedSnapshot = sanitizeSnapshotForCloud(await exportSnap());
    await writeJson(stateUrl, getStateRes, JSON.stringify(mergedSnapshot, null, 2));

    let uploadedBooks = 0;
    let downloadedBooks = 0;

    if (params.config.syncBookFiles) {
        await params.assertConnected?.();
        const booksDirUrl = `${baseUrl}books/`;
        await ensureWebDavCollection(booksDirUrl, authHeader, params.fetchImpl);

        const indexUrl = `${booksDirUrl}index.json`;
        const idxRes = await readJson(indexUrl);
        if (!idxRes.ok && idxRes.status !== 404) {
            throw new Error(`WebDAV book index fetch failed (HTTP ${idxRes.status})`);
        }
        ({ uploadedBooks, downloadedBooks } = await syncCloudBookFiles({
            indexText: idxRes.ok ? idxRes.text() : null,
            async upload(remoteName, original) {
                await params.assertConnected?.();
                const result = await cloudHttpRequest({
                    url: booksDirUrl + encodeURIComponent(remoteName),
                    method: 'PUT',
                    headers: {
                        Authorization: authHeader,
                        'Content-Type': original.mime || 'application/octet-stream',
                    },
                    body: original.bytes,
                    timeoutMs: 120_000,
                }, params.fetchImpl);
                if (!result.ok) throw new Error(`WebDAV book upload failed (HTTP ${result.status})`);
            },
            async download(entry) {
                await params.assertConnected?.();
                const result = await cloudHttpRequest({
                    url: booksDirUrl + encodeURIComponent(entry.remoteName),
                    method: 'GET',
                    headers: { Authorization: authHeader },
                    timeoutMs: 120_000,
                }, params.fetchImpl);
                if (!result.ok) throw new Error(`WebDAV book download failed (HTTP ${result.status})`);
                await params.assertConnected?.();
                return result.bytes;
            },
            writeIndex: text => writeJson(indexUrl, idxRes, text),
        }));
    }

    return {
        provider: 'webdav',
        collectionsMerged,
        progressMerged,
        annotationsMerged,
        sessionsMerged,
        uploadedBooks,
        downloadedBooks,
        syncedAt: Date.now(),
    };
}
