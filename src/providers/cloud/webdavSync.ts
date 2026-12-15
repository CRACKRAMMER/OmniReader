import { sha256 } from '@noble/hashes/sha2.js';
import {
    exportLocalBackupSnapshot,
    importLocalBackupSnapshot,
    type LocalBackupSnapshot,
} from '../../services/localBackup.ts';
import { importBytesAsBook } from '../../services/bookImporter.ts';
import { getOriginalBookBytes, listBookMetas } from '../../storage/repositories.ts';
import { assertHttpUrl } from '../../utils/urlSafety.ts';
import type {
    CloudBookIndexFile,
    CloudSyncResult,
    WebDavSyncConfig,
} from './cloudSyncTypes.ts';
import { bytesToBase64, cloudHttpRequest, utf8ToBytes } from './nativeHttp.ts';

export interface WebDavEntry {
    href: string;
    name: string;
    isCollection: boolean;
    contentLength?: number;
}

export function buildBasicAuthHeader(username: string, password: string): string {
    return `Basic ${bytesToBase64(utf8ToBytes(`${username}:${password}`))}`;
}

const SAFE_REMOTE_BOOK_RE = /^[a-z0-9._-]+\.(?:txt|md|markdown|epub|pdf)$/i;

export function sha256Hex(bytes: Uint8Array): string {
    const digest = sha256(bytes);
    let hex = '';
    for (let i = 0; i < digest.length; i++) {
        hex += digest[i].toString(16).padStart(2, '0');
    }
    return hex;
}

export function isSafeRemoteBookName(name: unknown): name is string {
    if (typeof name !== 'string') return false;
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 180) return false;
    if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return false;
    return SAFE_REMOTE_BOOK_RE.test(trimmed);
}

export function sanitizeCloudBookFilename(raw: unknown, fallbackFormat: string): string {
    const ext = ['txt', 'md', 'markdown', 'epub', 'pdf'].includes(fallbackFormat)
        ? fallbackFormat
        : 'txt';
    if (typeof raw !== 'string') return `book.${ext}`;
    const base = raw
        .replace(/[/\\]+/g, '_')
        .replace(/\.\.+/g, '.')
        .replace(/\p{Cc}/gu, '')
        .trim();
    if (!base) return `book.${ext}`;
    return /\.(?:txt|md|markdown|epub|pdf)$/i.test(base) ? base : `${base}.${ext}`;
}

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
    if (bg?.dataUrl && bg.dataUrl.length > 4096) {
        return {
            ...snapshot,
            preferences: {
                ...snapshot.preferences,
                backgroundImage: {
                    ...bg,
                    dataUrl: '',
                },
            },
        };
    }
    return snapshot;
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
    const importSnap = params.stateHooks?.importSnapshot ?? importLocalBackupSnapshot;

    await ensureWebDavCollection(baseUrl, authHeader, params.fetchImpl);

    let collectionsMerged = 0;
    let progressMerged = 0;
    let annotationsMerged = 0;
    let sessionsMerged = 0;

    const stateUrl = `${baseUrl}sync-state-v1.json`;
    const getStateRes = await cloudHttpRequest(
        {
            url: stateUrl,
            method: 'GET',
            headers: { Authorization: authHeader, Accept: 'application/json' },
        },
        params.fetchImpl,
    );

    if (getStateRes.ok && getStateRes.bytes.byteLength > 0) {
        try {
            const parsed: unknown = JSON.parse(getStateRes.text());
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

    const mergedSnapshot = sanitizeSnapshotForCloud(await exportSnap());
    const putStateRes = await cloudHttpRequest(
        {
            url: stateUrl,
            method: 'PUT',
            headers: {
                Authorization: authHeader,
                'Content-Type': 'application/json; charset=utf-8',
            },
            body: JSON.stringify(mergedSnapshot, null, 2),
        },
        params.fetchImpl,
    );
    if (!putStateRes.ok && putStateRes.status !== 201 && putStateRes.status !== 204) {
        throw new Error(`WebDAV write failed (HTTP ${putStateRes.status})`);
    }

    let uploadedBooks = 0;
    let downloadedBooks = 0;

    if (params.config.syncBookFiles) {
        const booksDirUrl = `${baseUrl}books/`;
        await ensureWebDavCollection(booksDirUrl, authHeader, params.fetchImpl);

        const indexUrl = `${booksDirUrl}index.json`;
        let remoteIndex: CloudBookIndexFile = {
            schema_version: 1,
            updated_at: Date.now(),
            books: {},
        };

        const idxRes = await cloudHttpRequest(
            {
                url: indexUrl,
                method: 'GET',
                headers: { Authorization: authHeader, Accept: 'application/json' },
            },
            params.fetchImpl,
        );
        if (!idxRes.ok && idxRes.status !== 404) {
            throw new Error(`WebDAV book index fetch failed (HTTP ${idxRes.status})`);
        }
        if (idxRes.ok && idxRes.bytes.byteLength > 0) {
            try {
                const parsed = JSON.parse(idxRes.text()) as CloudBookIndexFile;
                if (parsed?.books && typeof parsed.books === 'object') {
                    remoteIndex = parsed;
                }
            } catch {
                // Start with empty index if corrupt
            }
        }

        const localMetas = await listBookMetas();
        const localByHash = new Map(
            localMetas.filter(m => m.hasLocalPayload && m.contentHash).map(m => [m.contentHash, m]),
        );

        let indexChanged = false;

        // Upload local books missing on WebDAV
        for (const [hash, meta] of localByHash.entries()) {
            if (remoteIndex.books[hash]) continue;
            const orig = await getOriginalBookBytes(meta.id);
            if (!orig) continue;
            const remoteName = `${hash}.${meta.format}`;
            const putBookRes = await cloudHttpRequest(
                {
                    url: `${booksDirUrl}${encodeURIComponent(remoteName)}`,
                    method: 'PUT',
                    headers: {
                        Authorization: authHeader,
                        'Content-Type': orig.mime || 'application/octet-stream',
                    },
                    body: orig.bytes,
                    timeoutMs: 120_000,
                },
                params.fetchImpl,
            );
            if (putBookRes.ok || putBookRes.status === 201 || putBookRes.status === 204) {
                remoteIndex.books[hash] = {
                    bookId: meta.id,
                    contentHash: hash,
                    format: meta.format,
                    filename: meta.filename,
                    title: meta.title,
                    size: orig.bytes.byteLength,
                    updatedAt: meta.updatedAt,
                    remoteName,
                };
                uploadedBooks++;
                indexChanged = true;
            }
        }

        // Download remote books missing locally
        for (const [hash, entry] of Object.entries(remoteIndex.books)) {
            if (localByHash.has(hash)) continue;
            if (!isSafeRemoteBookName(entry?.remoteName)) continue;
            const dlRes = await cloudHttpRequest(
                {
                    url: `${booksDirUrl}${encodeURIComponent(entry.remoteName)}`,
                    method: 'GET',
                    headers: { Authorization: authHeader },
                    timeoutMs: 120_000,
                },
                params.fetchImpl,
            );
            if (dlRes.ok && dlRes.bytes.byteLength > 0) {
                const expectedHash = (entry.contentHash || hash || '').trim().toLowerCase();
                if (!/^[a-f0-9]{64}$/.test(expectedHash) || sha256Hex(dlRes.bytes) !== expectedHash) {
                    continue;
                }
                const safeFilename = sanitizeCloudBookFilename(entry.filename, entry.format);
                try {
                    await importBytesAsBook(dlRes.bytes, safeFilename);
                    downloadedBooks++;
                } catch {
                    // Skip corrupted/unparseable book without miscounting download
                }
            }
        }

        if (indexChanged) {
            remoteIndex.updated_at = Date.now();
            const putIdxRes = await cloudHttpRequest(
                {
                    url: indexUrl,
                    method: 'PUT',
                    headers: {
                        Authorization: authHeader,
                        'Content-Type': 'application/json; charset=utf-8',
                    },
                    body: JSON.stringify(remoteIndex, null, 2),
                },
                params.fetchImpl,
            );
            if (!putIdxRes.ok && putIdxRes.status !== 201 && putIdxRes.status !== 204) {
                throw new Error(`WebDAV book index upload failed (HTTP ${putIdxRes.status})`);
            }
        }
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
