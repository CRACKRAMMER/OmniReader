import {
    exportLocalBackupSnapshot,
    importLocalBackupSnapshot,
} from '../../services/localBackup.ts';
import { syncCloudBookFiles } from './cloudBookFiles.ts';
import type { SourceCredentialEntry } from '../../types/index.ts';
import {
    exchangeOAuthCode,
    PENDING_OAUTH_TTL_MS,
    refreshOAuthToken,
    runNativeOAuthFlow,
    type OAuthTokenResult,
} from '../auth/oauth2.ts';
import { buildOAuthAuthorizeUrl, generatePkcePair, parseOAuthCallbackUrl } from '../auth/pkce.ts';
import { isTauriRuntime } from '../runtime.ts';
import type {
    CloudSyncResult,
    GoogleDriveSyncConfig,
} from './cloudSyncTypes.ts';
import { cloudHttpRequest, snapshotWriteHeaders, utf8ToBytes, verifyCloudSnapshot } from './nativeHttp.ts';
import { sanitizeSnapshotForCloud } from './webdavSync.ts';

const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_DRIVE_API = 'https://www.googleapis.com/drive/v3';
const GOOGLE_DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/drive.file', 'openid', 'email'];
const PENDING_GDRIVE_OAUTH_KEY = 'omnireader_pending_gdrive_oauth_v1';

interface PendingWebGoogleOAuth {
    clientId: string;
    codeVerifier: string;
    state: string;
    redirectUri: string;
    createdAt: number;
}

export function getDefaultGoogleDriveClientId(): string {
    try {
        const meta = import.meta as unknown as { env?: Record<string, string | undefined> };
        return (meta.env?.VITE_GOOGLE_DRIVE_CLIENT_ID ?? '').trim();
    } catch {
        return '';
    }
}

export async function startGoogleDriveAuth(
    clientId: string,
): Promise<OAuthTokenResult | null> {
    const trimmed = clientId.trim();
    if (!trimmed) {
        throw new Error('Google OAuth Client ID is required');
    }

    if (isTauriRuntime()) {
        return runNativeOAuthFlow({
            oauthConfig: {
                authorizeUrl: GOOGLE_AUTHORIZE_URL,
                tokenUrl: GOOGLE_TOKEN_URL,
                clientId: trimmed,
                scopes: GOOGLE_SCOPES,
            },
            extraAuthorizeParams: {
                access_type: 'offline',
                prompt: 'consent',
            },
        });
    }

    const pkce = await generatePkcePair();
    const redirectUri = `${window.location.origin}/auth/callback`;
    const pending: PendingWebGoogleOAuth = {
        clientId: trimmed,
        codeVerifier: pkce.codeVerifier,
        state: pkce.state,
        redirectUri,
        createdAt: Date.now(),
    };
    sessionStorage.setItem(PENDING_GDRIVE_OAUTH_KEY, JSON.stringify(pending));
    const url = new URL(
        buildOAuthAuthorizeUrl({
            authorizeUrl: GOOGLE_AUTHORIZE_URL,
            clientId: trimmed,
            redirectUri,
            scopes: GOOGLE_SCOPES,
            state: pkce.state,
            codeChallenge: pkce.codeChallenge,
        }),
    );
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    window.location.assign(url.toString());
    return null;
}

export async function consumePendingWebGoogleDriveCallback(): Promise<{
    clientId: string;
    token: OAuthTokenResult;
} | null> {
    if (typeof window === 'undefined' || typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(PENDING_GDRIVE_OAUTH_KEY);
    if (!raw) return null;

    let pending: PendingWebGoogleOAuth;
    try {
        pending = JSON.parse(raw) as PendingWebGoogleOAuth;
    } catch {
        sessionStorage.removeItem(PENDING_GDRIVE_OAUTH_KEY);
        return null;
    }

    const current = new URL(window.location.href);
    if (!current.searchParams.has('code') && !current.searchParams.has('error')) {
        return null;
    }

    const parsed = parseOAuthCallbackUrl(window.location.href);

    // If another OAuth flow (e.g. OBLP) owns this callback state, leave URL untouched for it.
    if (parsed.state && parsed.state !== pending.state) {
        if (Date.now() - pending.createdAt > PENDING_OAUTH_TTL_MS) {
            sessionStorage.removeItem(PENDING_GDRIVE_OAUTH_KEY);
        }
        return null;
    }

    sessionStorage.removeItem(PENDING_GDRIVE_OAUTH_KEY);
    window.history.replaceState({}, document.title, '/');

    if (Date.now() - pending.createdAt > PENDING_OAUTH_TTL_MS) {
        throw new Error('Google Drive sign-in expired. Please try again.');
    }

    if (parsed.error) {
        throw new Error(parsed.errorDescription || parsed.error);
    }
    if (!parsed.code || parsed.state !== pending.state) {
        throw new Error('Google Drive OAuth state mismatch');
    }

    const token = await exchangeOAuthCode({
        tokenUrl: GOOGLE_TOKEN_URL,
        clientId: pending.clientId,
        code: parsed.code,
        redirectUri: pending.redirectUri,
        codeVerifier: pending.codeVerifier,
    });
    return { clientId: pending.clientId, token };
}

export async function ensureFreshGoogleAccessToken(
    clientId: string,
    credential: SourceCredentialEntry,
    onTokenUpdated?: (next: SourceCredentialEntry) => Promise<void>,
    fetchImpl?: typeof fetch,
): Promise<string> {
    if (
        credential.expires_at &&
        credential.refresh_token &&
        Date.now() >= credential.expires_at - 60_000
    ) {
        const refreshed = await refreshOAuthToken({
            tokenUrl: GOOGLE_TOKEN_URL,
            clientId,
            refreshToken: credential.refresh_token,
            fetchImpl,
        });
        const next: SourceCredentialEntry = {
            ...credential,
            access_token: refreshed.access_token,
            refresh_token: refreshed.refresh_token ?? credential.refresh_token,
            expires_at: refreshed.expires_at,
            updated_at: Date.now(),
        };
        await onTokenUpdated?.(next);
        return next.access_token;
    }
    return credential.access_token;
}

export async function fetchGoogleDriveAccountInfo(
    accessToken: string,
    fetchImpl?: typeof fetch,
): Promise<{ email?: string; displayName?: string }> {
    const res = await cloudHttpRequest(
        {
            url: `${GOOGLE_DRIVE_API}/about?fields=user(emailAddress,displayName)`,
            method: 'GET',
            headers: { Authorization: `Bearer ${accessToken}` },
        },
        fetchImpl,
    );
    if (!res.ok) {
        throw new Error(`Google Drive API error (HTTP ${res.status})`);
    }
    const parsed = JSON.parse(res.text()) as {
        user?: { emailAddress?: string; displayName?: string };
    };
    return {
        email: parsed.user?.emailAddress,
        displayName: parsed.user?.displayName,
    };
}

function escapeDriveQuery(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function findDriveItem(
    accessToken: string,
    name: string,
    options: { parentId?: string; folder?: boolean } = {},
    fetchImpl?: typeof fetch,
): Promise<string | null> {
    const clauses = [`name = '${escapeDriveQuery(name)}'`, 'trashed = false'];
    if (options.parentId) {
        clauses.push(`'${escapeDriveQuery(options.parentId)}' in parents`);
    }
    if (options.folder) {
        clauses.push(`mimeType = 'application/vnd.google-apps.folder'`);
    }
    const q = encodeURIComponent(clauses.join(' and '));
    const res = await cloudHttpRequest(
        {
            url: `${GOOGLE_DRIVE_API}/files?q=${q}&fields=files(id),nextPageToken,incompleteSearch&pageSize=5`,
            method: 'GET',
            headers: { Authorization: `Bearer ${accessToken}` },
        },
        fetchImpl,
    );
    if (!res.ok) {
        throw new Error(`Google Drive search failed (HTTP ${res.status})`);
    }
    const parsed = JSON.parse(res.text()) as {
        files?: Array<{ id: string }>;
        incompleteSearch?: boolean;
        nextPageToken?: string;
    };
    if (parsed.incompleteSearch || parsed.nextPageToken || !Array.isArray(parsed.files)) {
        throw new Error('Google Drive search is incomplete. Retry before syncing.');
    }
    if (parsed.files.length === 0) return null;
    const id = parsed.files[0]?.id;
    if (parsed.files.length !== 1 || typeof id !== 'string' || !id) {
        throw new Error(`Ambiguous Google Drive results for "${name}". Check for duplicates before syncing.`);
    }
    return id;
}

async function ensureDriveFolder(
    accessToken: string,
    name: string,
    parentId?: string,
    fetchImpl?: typeof fetch,
): Promise<string> {
    const existing = await findDriveItem(accessToken, name, { parentId, folder: true }, fetchImpl);
    if (existing) return existing;

    const meta: Record<string, unknown> = {
        name,
        mimeType: 'application/vnd.google-apps.folder',
    };
    if (parentId) meta.parents = [parentId];

    const res = await cloudHttpRequest(
        {
            url: `${GOOGLE_DRIVE_API}/files?fields=id`,
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json; charset=utf-8',
            },
            body: JSON.stringify(meta),
        },
        fetchImpl,
    );
    if (!res.ok) {
        throw new Error(`Failed to create Google Drive folder "${name}" (HTTP ${res.status})`);
    }
    const parsed = JSON.parse(res.text()) as { id: string };
    if (!parsed.id || await findDriveItem(accessToken, name, { parentId, folder: true }, fetchImpl) !== parsed.id) {
        throw new Error('Google Drive folder changed during sync. Retry to merge the latest changes.');
    }
    return parsed.id;
}

async function downloadDriveFile(
    accessToken: string,
    fileId: string,
    fetchImpl?: typeof fetch,
) {
    const res = await cloudHttpRequest(
        {
            url: `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`,
            method: 'GET',
            headers: { Authorization: `Bearer ${accessToken}` },
            timeoutMs: 120_000,
        },
        fetchImpl,
    );
    if (!res.ok) {
        throw new Error(`Google Drive download failed (HTTP ${res.status})`);
    }
    return res;
}

function buildMultipartRelatedBody(
    boundary: string,
    metadata: Record<string, unknown>,
    contentType: string,
    payload: Uint8Array,
): Uint8Array {
    const head = utf8ToBytes(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(
            metadata,
        )}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
    );
    const tail = utf8ToBytes(`\r\n--${boundary}--`);
    const combined = new Uint8Array(head.byteLength + payload.byteLength + tail.byteLength);
    combined.set(head, 0);
    combined.set(payload, head.byteLength);
    combined.set(tail, head.byteLength + payload.byteLength);
    return combined;
}

async function upsertDriveFile(
    accessToken: string,
    params: {
        existingId?: string | null;
        conditions?: Record<string, string>;
        name: string;
        parentId: string;
        mimeType: string;
        bytes: Uint8Array;
    },
    fetchImpl?: typeof fetch,
): Promise<string> {
    if (params.existingId) {
        const res = await cloudHttpRequest(
            {
                url: `${GOOGLE_DRIVE_UPLOAD}/files/${encodeURIComponent(params.existingId)}?uploadType=media&fields=id`,
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': params.mimeType,
                    ...params.conditions,
                },
                body: params.bytes,
                timeoutMs: 120_000,
            },
            fetchImpl,
        );
        if (!res.ok) {
            throw new Error(`Google Drive update failed (HTTP ${res.status})`);
        }
        return params.existingId;
    }

    const boundary = `omnireader_${Date.now().toString(36)}`;
    const body = buildMultipartRelatedBody(
        boundary,
        { name: params.name, parents: [params.parentId] },
        params.mimeType,
        params.bytes,
    );
    const res = await cloudHttpRequest(
        {
            url: `${GOOGLE_DRIVE_UPLOAD}/files?uploadType=multipart&fields=id`,
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body,
            timeoutMs: 120_000,
        },
        fetchImpl,
    );
    if (!res.ok) {
        throw new Error(`Google Drive upload failed (HTTP ${res.status})`);
    }
    const parsed = JSON.parse(res.text()) as { id: string };
    return parsed.id;
}

export async function syncWithGoogleDrive(params: {
    config: GoogleDriveSyncConfig;
    credential: SourceCredentialEntry;
    assertConnected?: () => Promise<void>;
    onTokenUpdated?: (next: SourceCredentialEntry) => Promise<void>;
    fetchImpl?: typeof fetch;
}): Promise<CloudSyncResult> {
    let activeCred = params.credential;
    let accessToken = await ensureFreshGoogleAccessToken(
        params.config.clientId,
        activeCred,
        async next => {
            await params.onTokenUpdated?.(next);
            activeCred = next;
        },
        params.fetchImpl,
    );

    let midSyncRefreshPromise: Promise<string> | null = null;
    const withDriveAuthRetry = async <T>(fn: (token: string) => Promise<T>): Promise<T> => {
        await params.assertConnected?.();
        try {
            return await fn(accessToken);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!/\bHTTP 401\b/.test(msg) || !activeCred.refresh_token) {
                throw err;
            }
            if (!midSyncRefreshPromise) {
                midSyncRefreshPromise = (async () => {
                    const refreshed = await refreshOAuthToken({
                        tokenUrl: GOOGLE_TOKEN_URL,
                        clientId: params.config.clientId,
                        refreshToken: activeCred.refresh_token!,
                        fetchImpl: params.fetchImpl,
                    });
                    const next: SourceCredentialEntry = {
                        ...activeCred,
                        access_token: refreshed.access_token,
                        refresh_token: refreshed.refresh_token ?? activeCred.refresh_token,
                        expires_at: refreshed.expires_at,
                        updated_at: Date.now(),
                    };
                    await params.onTokenUpdated?.(next);
                    activeCred = next;
                    accessToken = next.access_token;
                    return accessToken;
                })().finally(() => {
                    midSyncRefreshPromise = null;
                });
            }
            const nextToken = await midSyncRefreshPromise;
            await params.assertConnected?.();
            return fn(nextToken);
        }
    };

    const rootFolderId = await withDriveAuthRetry(tok =>
        ensureDriveFolder(tok, 'OmniReader', undefined, params.fetchImpl),
    );

    let collectionsMerged = 0;
    let progressMerged = 0;
    let annotationsMerged = 0;
    let sessionsMerged = 0;

    const stateFileId = await withDriveAuthRetry(tok =>
        findDriveItem(tok, 'sync-state-v1.json', { parentId: rootFolderId }, params.fetchImpl),
    );
    const readFile = (id: string) =>
        withDriveAuthRetry(tok => downloadDriveFile(tok, id, params.fetchImpl));
    const writeJson = async (
        name: string, parentId: string, existingId: string | null,
        original: Awaited<ReturnType<typeof readFile>> | null, text: string,
    ) => {
        const lookup = () =>
            withDriveAuthRetry(tok => findDriveItem(tok, name, { parentId }, params.fetchImpl));
        if (!existingId && await lookup()) {
            throw new Error('Google Drive file created during sync. Retry to merge the latest changes.');
        }
        const conditions = existingId && original
            ? await snapshotWriteHeaders(original, () => readFile(existingId))
            : undefined;
        const id = await withDriveAuthRetry(tok =>
            upsertDriveFile(tok, {
                name, parentId, existingId, conditions,
                mimeType: 'application/json',
                bytes: utf8ToBytes(text),
            }, params.fetchImpl),
        );
        // Drive permits duplicate names, including two concurrent first writes.
        if (!id || await lookup() !== id) {
            throw new Error('Google Drive file changed during sync. Retry to merge the latest changes.');
        }
        await verifyCloudSnapshot(text, () => readFile(id));
    };
    const stateFile = stateFileId ? await readFile(stateFileId) : null;
    if (stateFile) {
        const parsed: unknown = JSON.parse(stateFile.text());
        await params.assertConnected?.();
        const merged = await importLocalBackupSnapshot(parsed, { source: 'cloud' });
        collectionsMerged = merged.collectionsMerged;
        progressMerged = merged.progressMerged;
        annotationsMerged = merged.annotationsMerged;
        sessionsMerged = merged.sessionsMerged;
    }

    const snapshot = sanitizeSnapshotForCloud(await exportLocalBackupSnapshot());
    await writeJson('sync-state-v1.json', rootFolderId, stateFileId, stateFile, JSON.stringify(snapshot, null, 2));

    let uploadedBooks = 0;
    let downloadedBooks = 0;

    if (params.config.syncBookFiles) {
        const booksFolderId = await withDriveAuthRetry(tok =>
            ensureDriveFolder(tok, 'books', rootFolderId, params.fetchImpl),
        );
        const indexFileId = await withDriveAuthRetry(tok =>
            findDriveItem(tok, 'index.json', { parentId: booksFolderId }, params.fetchImpl),
        );
        const indexFile = indexFileId ? await readFile(indexFileId) : null;
        ({ uploadedBooks, downloadedBooks } = await syncCloudBookFiles({
            indexText: indexFile?.text() ?? null,
            async upload(remoteName, original) {
                const id = await withDriveAuthRetry(tok =>
                    upsertDriveFile(tok, {
                        name: remoteName,
                        parentId: booksFolderId,
                        mimeType: original.mime || 'application/octet-stream',
                        bytes: original.bytes,
                    }, params.fetchImpl),
                );
                if (!id) throw new Error('Google Drive book upload did not return an ID');
                return id;
            },
            async download(entry) {
                const id = entry.driveFileId ?? await withDriveAuthRetry(tok =>
                    findDriveItem(tok, entry.remoteName, { parentId: booksFolderId }, params.fetchImpl),
                );
                if (!id) throw new Error('Google Drive book is missing');
                const file = await readFile(id);
                await params.assertConnected?.();
                return file.bytes;
            },
            writeIndex: text => writeJson('index.json', booksFolderId, indexFileId, indexFile, text),
        }));
    }

    return {
        provider: 'gdrive',
        collectionsMerged,
        progressMerged,
        annotationsMerged,
        sessionsMerged,
        uploadedBooks,
        downloadedBooks,
        syncedAt: Date.now(),
    };
}
