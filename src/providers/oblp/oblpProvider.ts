import type {
    AuthMeResponse,
    BookSourceConfig,
    BookVisibility,
    CatalogBook,
    CreatedPersonalToken,
    PersonalTokenInfo,
    ProtocolCapability,
    RemoteLibraryInfo,
    SourceCredentialEntry,
    SyncChangesPayload,
    SyncResponse,
} from '../../types/index.ts';
import { refreshOAuthToken, revokeOAuthToken } from '../auth/oauth2.ts';
import { parseHttpUrl } from '../../utils/urlSafety.ts';
import { detectClientPlatform } from '../runtime.ts';
import {
    ProtocolApiError,
    type CatalogListResult,
    type CatalogProvider,
    type CatalogQuery,
    type ExistingHashMatch,
    type SourceHealthProbeResult,
    type SyncProvider,
} from '../types.ts';

const MAX_COVER_CACHE_ENTRIES = 512;
const TOKEN_PREEMPTIVE_REFRESH_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 105 * 1024 * 1024;
const MAX_COVER_BYTES = 12 * 1024 * 1024;
const SAFE_COVER_IMAGE_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/gif',
    'image/webp',
    'image/avif',
]);

async function readBoundedResponseBytes(
    res: Response,
    maxBytes: number,
    onProgress?: (loaded: number, total: number | null) => void,
): Promise<Uint8Array> {
    const cl = res.headers.get('Content-Length');
    const total = cl ? Number(cl) : null;
    if (total !== null && Number.isFinite(total) && total > maxBytes) {
        throw new ProtocolApiError(413, `Remote file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB size limit`);
    }
    if (!res.body) {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > maxBytes) {
            throw new ProtocolApiError(413, `Remote file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB size limit`);
        }
        onProgress?.(buf.byteLength, total || buf.byteLength);
        return buf;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
                loaded += value.byteLength;
                if (loaded > maxBytes) {
                    await reader.cancel().catch(() => {});
                    throw new ProtocolApiError(
                        413,
                        `Remote file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB size limit`,
                    );
                }
                chunks.push(value);
                onProgress?.(loaded, total);
            }
        }
    } finally {
        reader.releaseLock();
    }
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

export interface OblpPairingResult {
    session_id: string;
    session_token: string;
    device_name: string;
    platform: string;
    created_at: number;
}

export interface OblpProviderCallbacks {
    assertCurrent?: () => Promise<void>;
    onUnauthorized?: (sourceId: string) => void;
    onCredentialUpdated?: (credential: SourceCredentialEntry) => void | Promise<void>;
}

function parseProtocolError(
    status: number,
    rawBody: string,
    retryAfterHeader?: string | null,
): ProtocolApiError {
    let code = status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'protocol_error';
    let message = `HTTP ${status}`;
    let retryAfterSec: number | undefined;

    if (retryAfterHeader) {
        const parsedSec = Number(retryAfterHeader);
        if (Number.isFinite(parsedSec) && parsedSec > 0) {
            retryAfterSec = parsedSec;
        }
    }

    if (rawBody) {
        try {
            const body = JSON.parse(rawBody) as {
                error?:
                    | string
                    | {
                          code?: string;
                          message?: string;
                          retry_after_sec?: number;
                      };
            };
            if (typeof body.error === 'string' && body.error) {
                message = body.error;
            } else if (body.error && typeof body.error === 'object') {
                if (typeof body.error.code === 'string' && body.error.code) {
                    code = body.error.code;
                }
                if (typeof body.error.message === 'string' && body.error.message) {
                    message = body.error.message;
                }
                if (typeof body.error.retry_after_sec === 'number') {
                    retryAfterSec = body.error.retry_after_sec;
                }
            }
        } catch {
            // Keep HTTP status fallback
        }
    }

    return new ProtocolApiError(status, message, code, retryAfterSec);
}

export class OblpV1Provider implements CatalogProvider, SyncProvider {
    private config: BookSourceConfig;
    private credential: SourceCredentialEntry | null;
    private readonly fetchImpl: typeof fetch;
    private readonly hasCustomFetch: boolean;
    private readonly callbacks: OblpProviderCallbacks;

    // LRU map: most-recently-used entries are moved to the end.
    private readonly coverCache = new Map<string, { key: string; url: string }>();
    private readonly coverInflight = new Map<string, { key: string; promise: Promise<string | null> }>();
    private refreshInFlight: Promise<SourceCredentialEntry | null> | null = null;

    constructor(
        config: BookSourceConfig,
        credential: SourceCredentialEntry | null,
        options: {
            fetchImpl?: typeof fetch;
            callbacks?: OblpProviderCallbacks;
        } = {},
    ) {
        this.config = config;
        this.credential = credential;
        this.hasCustomFetch = Boolean(options.fetchImpl);
        this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
        this.callbacks = options.callbacks ?? {};
    }

    get sourceId(): string {
        return this.config.id;
    }

    get sourceName(): string {
        return this.config.name;
    }

    get baseUrl(): string {
        return this.config.baseUrl;
    }

    get apiBaseUrl(): string {
        return this.config.apiBaseUrl;
    }

    get capabilities(): ProtocolCapability[] {
        return this.config.capabilities;
    }

    get grantedCapabilities(): ProtocolCapability[] {
        return this.config.grantedCapabilities;
    }

    getConfig(): BookSourceConfig {
        return this.config;
    }

    getCredential(): SourceCredentialEntry | null {
        return this.credential;
    }

    updateConfig(next: BookSourceConfig): void {
        this.config = next;
    }

    updateCredential(next: SourceCredentialEntry | null): void {
        if (this.credential?.access_token !== next?.access_token) {
            this.clearCoverCache();
        }
        this.credential = next;
    }

    isAuthenticated(): boolean {
        if (!this.config.enabled || this.config.sessionExpired) return false;
        if (this.config.authType === 'none') return true;
        return Boolean(this.credential?.access_token);
    }

    hasCapability(cap: ProtocolCapability): boolean {
        if (!this.config.capabilities.includes(cap)) return false;
        if (this.config.grantedCapabilities.length > 0) {
            return this.config.grantedCapabilities.includes(cap);
        }
        return true;
    }

    private canRefreshOAuth(): boolean {
        return Boolean(
            this.config.authType === 'oauth2_pkce' &&
                this.config.oauthConfig?.tokenUrl &&
                this.config.oauthConfig?.clientId &&
                this.credential?.refresh_token,
        );
    }

    private async ensureFreshToken(): Promise<string> {
        if (this.config.authType === 'none') return '';
        if (!this.credential?.access_token) {
            throw new ProtocolApiError(401, 'Book source is not authenticated', 'unauthorized');
        }
        if (
            this.canRefreshOAuth() &&
            this.credential.expires_at &&
            Date.now() >= this.credential.expires_at - TOKEN_PREEMPTIVE_REFRESH_MS
        ) {
            const refreshed = await this.refreshAccessToken();
            if (refreshed?.access_token) {
                return refreshed.access_token;
            }
        }
        return this.credential.access_token;
    }

    private async refreshAccessToken(): Promise<SourceCredentialEntry | null> {
        if (this.disposed || !this.canRefreshOAuth()) return null;
        if (this.refreshInFlight) return this.refreshInFlight;

        const oauth = this.config.oauthConfig!;
        const current = this.credential!;

        this.refreshInFlight = (async () => {
            try {
                await this.callbacks.assertCurrent?.();
                if (this.disposed) return null;
                const token = await refreshOAuthToken({
                    tokenUrl: oauth.tokenUrl,
                    clientId: oauth.clientId,
                    refreshToken: current.refresh_token!,
                    fetchImpl: this.fetchImpl,
                });
                if (this.disposed) return null;
                const next: SourceCredentialEntry = {
                    ...current,
                    access_token: token.access_token,
                    refresh_token: token.refresh_token ?? current.refresh_token,
                    expires_at: token.expires_at,
                    updated_at: Date.now(),
                };
                await this.callbacks.onCredentialUpdated?.(next);
                if (this.disposed) return null;
                this.credential = next;
                return next;
            } catch {
                return null;
            } finally {
                this.refreshInFlight = null;
            }
        })();

        return this.refreshInFlight;
    }

    private buildEndpointUrl(path: string): string {
        if (/^https?:\/\//i.test(path)) return path;
        const suffix = path.startsWith('/') ? path : `/${path}`;
        return `${this.config.apiBaseUrl}${suffix}`;
    }

    private async requestRaw(
        path: string,
        init: RequestInit & { overrideToken?: string; skipAuth?: boolean; retried?: boolean; canSend?: () => Promise<boolean> } = {},
    ): Promise<Response> {
        const { overrideToken, skipAuth, retried, canSend, headers: customHeaders, ...rest } = init;
        const headers = new Headers(customHeaders);

        if (!skipAuth) {
            const token = overrideToken ?? (await this.ensureFreshToken());
            if (token) {
                headers.set('Authorization', `Bearer ${token}`);
            }
        }
        if (
            rest.body &&
            !(rest.body instanceof FormData) &&
            !(rest.body instanceof Blob) &&
            !(rest.body instanceof Uint8Array)
        ) {
            if (!headers.has('Content-Type')) {
                headers.set('Content-Type', 'application/json');
            }
        }

        await this.callbacks.assertCurrent?.();
        if (this.disposed) throw new Error('Book source disconnected');
        if (canSend && !await canSend()) throw new Error('Sync paused');
        const res = await this.fetchImpl(this.buildEndpointUrl(path), {
            ...rest,
            headers,
        });

        await this.callbacks.assertCurrent?.();
        if (res.status === 401 && !overrideToken && !skipAuth && !retried && !this.disposed && this.canRefreshOAuth()) {
            const refreshed = await this.refreshAccessToken();
            if (refreshed?.access_token && !this.disposed) {
                return this.requestRaw(path, { ...init, retried: true });
            }
        }

        if (!res.ok) {
            const rawText = await res.text().catch(() => '');
            const err = parseProtocolError(res.status, rawText, res.headers.get('Retry-After'));
            await this.callbacks.assertCurrent?.();
            if (res.status === 401 && !overrideToken && !skipAuth && !this.disposed) {
                this.config = { ...this.config, sessionExpired: true };
                this.callbacks.onUnauthorized?.(this.config.id);
            }
            throw err;
        }
        return res;
    }

    private async requestJson<T>(
        path: string,
        init: RequestInit & { overrideToken?: string; skipAuth?: boolean; canSend?: () => Promise<boolean> } = {},
    ): Promise<T> {
        const res = await this.requestRaw(path, init);
        if (res.status === 204) return undefined as T;
        return (await res.json()) as T;
    }

    async pairWithSecret(
        masterSecret: string,
        deviceName: string,
        platform = detectClientPlatform(),
    ): Promise<OblpPairingResult> {
        const pairPath = this.config.pairUrl
            ? new URL(
                  this.config.pairUrl,
                  this.config.baseUrl.endsWith('/') ? this.config.baseUrl : `${this.config.baseUrl}/`,
              ).toString()
            : '/auth/sessions';

        return this.requestJson<OblpPairingResult>(pairPath, {
            method: 'POST',
            overrideToken: masterSecret.trim(),
            body: JSON.stringify({
                device_name: deviceName.trim() || 'OmniReader Device',
                platform,
            }),
        });
    }

    async getAuthMe(): Promise<AuthMeResponse> {
        return this.requestJson<AuthMeResponse>('/auth/me', { method: 'GET' });
    }

    async listLibraries(): Promise<RemoteLibraryInfo[]> {
        if (!this.config.capabilities.includes('catalog.libraries')) {
            return [];
        }
        try {
            const res = await this.requestJson<{ libraries?: RemoteLibraryInfo[] }>('/libraries', {
                method: 'GET',
            });
            return Array.isArray(res?.libraries) ? res.libraries : [];
        } catch (err) {
            if (err instanceof ProtocolApiError && (err.status === 404 || err.status === 405)) {
                return [];
            }
            throw err;
        }
    }

    async listPersonalTokens(): Promise<PersonalTokenInfo[]> {
        const res = await this.requestJson<{ tokens?: PersonalTokenInfo[] }>('/auth/tokens', {
            method: 'GET',
        });
        return Array.isArray(res?.tokens) ? res.tokens : [];
    }

    async createPersonalToken(input: {
        device_name: string;
        platform?: string;
        scope: 'catalog' | 'sync' | 'all';
        library_ids?: string[];
    }): Promise<CreatedPersonalToken> {
        return this.requestJson<CreatedPersonalToken>('/auth/tokens', {
            method: 'POST',
            body: JSON.stringify({
                device_name: input.device_name.trim(),
                platform: input.platform || detectClientPlatform(),
                scope: input.scope,
                library_ids: input.library_ids ?? [],
            }),
        });
    }

    async revokePersonalToken(sessionId: string): Promise<void> {
        await this.requestRaw(`/auth/tokens/${encodeURIComponent(sessionId)}`, {
            method: 'DELETE',
        });
    }

    async checkHealth(): Promise<SourceHealthProbeResult> {
        const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const elapsed = () =>
            Math.max(
                1,
                Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started),
            );
        try {
            const res = await this.requestJson<{
                ok?: boolean;
                server_name?: string;
                version?: string;
            }>('/health', { method: 'GET', skipAuth: true });
            return {
                ok: res?.ok !== false,
                latencyMs: elapsed(),
                serverName: res?.server_name,
                version: res?.version,
            };
        } catch (err) {
            // Backward compatibility with pre-v1.2 OBLP servers without `/protocol/v1/health`
            if (err instanceof ProtocolApiError && (err.status === 404 || err.status === 405)) {
                try {
                    const wellKnownUrl = `${this.config.baseUrl.replace(/\/+$/, '')}/.well-known/omnireader`;
                    const fallbackRes = await this.fetchImpl(wellKnownUrl, { method: 'GET' });
                    if (fallbackRes.ok) {
                        const doc = (await fallbackRes.json().catch(() => null)) as {
                            server?: { name?: string; version?: string };
                        } | null;
                        return {
                            ok: true,
                            latencyMs: elapsed(),
                            serverName: doc?.server?.name,
                            version: doc?.server?.version,
                        };
                    }
                    return {
                        ok: false,
                        latencyMs: elapsed(),
                        error: `HTTP ${fallbackRes.status}`,
                    };
                } catch (fallbackErr) {
                    return {
                        ok: false,
                        latencyMs: elapsed(),
                        error: fallbackErr instanceof Error ? fallbackErr.message : 'Unreachable',
                    };
                }
            }
            return {
                ok: false,
                latencyMs: elapsed(),
                error: err instanceof Error ? err.message : 'Unreachable',
            };
        }
    }

    async checkExistingHashes(
        hashes: string[],
        libraryId?: string,
    ): Promise<Record<string, ExistingHashMatch>> {
        const cleaned = Array.from(
            new Set(
                hashes
                    .map(h => h.trim().toLowerCase().replace(/^sha256:/, ''))
                    .filter(Boolean),
            ),
        );
        if (cleaned.length === 0) return {};
        try {
            const payload = libraryId ? { hashes: cleaned, library_id: libraryId } : { hashes: cleaned };
            const res = await this.requestJson<{ existing?: Record<string, ExistingHashMatch> }>(
                '/books/exists',
                {
                    method: 'POST',
                    body: JSON.stringify(payload),
                },
            );
            return res?.existing ?? {};
        } catch (err) {
            if (err instanceof ProtocolApiError && (err.status === 404 || err.status === 405)) {
                return {};
            }
            throw err;
        }
    }

    async revokeSession(): Promise<void> {
        if (this.config.authType === 'pairing_token') {
            await this.requestRaw('/auth/sessions/current', { method: 'DELETE' });
            return;
        }
        if (this.config.authType === 'oauth2_pkce' && this.config.oauthConfig && this.credential) {
            const explicitRevoke = this.config.oauthConfig.revokeUrl;
            const derivedRevoke = !explicitRevoke && this.config.oauthConfig.tokenUrl
                ? parseHttpUrl('/oauth/revoke', this.config.oauthConfig.tokenUrl)?.toString()
                : undefined;
            const revokeUrl = explicitRevoke || derivedRevoke;
            if (!revokeUrl) return;

            const clientId = this.config.oauthConfig.clientId;
            if (this.credential.refresh_token) {
                await revokeOAuthToken({
                    revokeUrl,
                    clientId,
                    token: this.credential.refresh_token,
                    tokenTypeHint: 'refresh_token',
                    fetchImpl: this.fetchImpl,
                }).catch(() => {});
            }
            if (this.credential.access_token) {
                await revokeOAuthToken({
                    revokeUrl,
                    clientId,
                    token: this.credential.access_token,
                    tokenTypeHint: 'access_token',
                    fetchImpl: this.fetchImpl,
                }).catch(() => {});
            }
        }
    }

    async listBooks(query: CatalogQuery = {}): Promise<CatalogListResult> {
        const sp = new URLSearchParams();
        if (query.page !== undefined) sp.set('page', String(query.page));
        if (query.page_size !== undefined) sp.set('page_size', String(query.page_size));
        if (query.q) sp.set('q', query.q);
        if (query.format) sp.set('format', query.format);
        if (query.visibility) sp.set('visibility', query.visibility);
        if (query.library_id) sp.set('library_id', query.library_id);
        if (query.tag) sp.set('tag', query.tag);
        if (query.sort) sp.set('sort', query.sort);
        const qs = sp.toString();
        return this.requestJson<CatalogListResult>(`/books${qs ? `?${qs}` : ''}`, {
            method: 'GET',
        });
    }

    async listAllBooks(): Promise<{
        items: CatalogBook[];
        tags: string[];
        catalog_version: string;
        public_catalog_seq: number;
        user_catalog_seq: number;
    }> {
        const items: CatalogBook[] = [];
        let page = 1;
        let tags: string[] = [];
        let catalog_version = '0:0';
        let public_catalog_seq = 0;
        let user_catalog_seq = 0;
        while (true) {
            const res = await this.listBooks({ page, page_size: 200 });
            items.push(...res.items);
            tags = res.tags ?? tags;
            catalog_version = res.catalog_version ?? catalog_version;
            public_catalog_seq = res.public_catalog_seq ?? public_catalog_seq;
            user_catalog_seq = res.user_catalog_seq ?? user_catalog_seq;
            if (items.length >= res.total || res.items.length === 0) break;
            page++;
            if (page > 200) break;
        }
        return { items, tags, catalog_version, public_catalog_seq, user_catalog_seq };
    }

    async getBook(remoteId: string): Promise<CatalogBook> {
        return this.requestJson<CatalogBook>(`/books/${encodeURIComponent(remoteId)}`, {
            method: 'GET',
        });
    }

    async uploadBook(
        file: File | Blob,
        filename: string,
        options: {
            visibility?: BookVisibility;
            libraryId?: string;
            title?: string;
            author?: string;
            tags?: string[];
            onProgress?: (percent: number) => void;
            signal?: AbortSignal;
        } = {},
    ): Promise<CatalogBook> {
        const buildForm = () => {
            const form = new FormData();
            form.append('file', file, filename);
            if (options.libraryId) {
                form.append('library_id', options.libraryId);
            } else if (options.visibility) {
                form.append('visibility', options.visibility);
            }
            if (options.title) form.append('title', options.title);
            if (options.author) form.append('author', options.author);
            if (options.tags?.length) form.append('tags', JSON.stringify(options.tags));
            return form;
        };

        if (!this.hasCustomFetch && typeof XMLHttpRequest !== 'undefined') {
            const uploadOnce = async (retried: boolean): Promise<CatalogBook> => {
                const token = await this.ensureFreshToken();
                await this.callbacks.assertCurrent?.();
                if (this.disposed) throw new Error('Book source disconnected');
                const url = this.buildEndpointUrl('/books/upload');
                const form = buildForm();
                return new Promise<CatalogBook>((resolve, reject) => {
                    const xhr = new XMLHttpRequest();
                    xhr.open('POST', url, true);
                    if (token) {
                        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
                    }
                    const onAbort = () => xhr.abort();
                    if (options.signal) {
                        if (options.signal.aborted) {
                            reject(new Error('Upload canceled'));
                            return;
                        }
                        options.signal.addEventListener('abort', onAbort, { once: true });
                    }
                    xhr.upload.onprogress = evt => {
                        if (evt.lengthComputable && evt.total > 0) {
                            options.onProgress?.(
                                Math.min(100, Math.round((evt.loaded / evt.total) * 100)),
                            );
                        }
                    };
                    xhr.onload = () => {
                        options.signal?.removeEventListener('abort', onAbort);
                        if (xhr.status >= 200 && xhr.status < 300) {
                            options.onProgress?.(100);
                            try {
                                resolve(JSON.parse(xhr.responseText) as CatalogBook);
                            } catch {
                                reject(new ProtocolApiError(xhr.status, 'Invalid server response'));
                            }
                            return;
                        }
                        if (xhr.status === 401 && !retried && !this.disposed && this.canRefreshOAuth()) {
                            void this.refreshAccessToken().then(refreshed => {
                                if (refreshed?.access_token && !this.disposed) {
                                    void uploadOnce(true).then(resolve, reject);
                                } else {
                                    if (!this.disposed) {
                                        this.callbacks.onUnauthorized?.(this.config.id);
                                    }
                                    reject(
                                        parseProtocolError(
                                            xhr.status,
                                            xhr.responseText,
                                            xhr.getResponseHeader('Retry-After'),
                                        ),
                                    );
                                }
                            });
                            return;
                        }
                        const err = parseProtocolError(
                            xhr.status,
                            xhr.responseText,
                            xhr.getResponseHeader('Retry-After'),
                        );
                        if (xhr.status === 401 && !this.disposed) {
                            this.callbacks.onUnauthorized?.(this.config.id);
                        }
                        reject(err);
                    };
                    xhr.onerror = () => {
                        options.signal?.removeEventListener('abort', onAbort);
                        reject(new ProtocolApiError(0, 'Network error while uploading book'));
                    };
                    xhr.onabort = () => {
                        options.signal?.removeEventListener('abort', onAbort);
                        reject(new Error('Upload canceled'));
                    };
                    xhr.send(form);
                });
            };
            return uploadOnce(false);
        }

        const res = await this.requestRaw('/books/upload', {
            method: 'POST',
            body: buildForm(),
            signal: options.signal,
        });
        options.onProgress?.(100);
        return (await res.json()) as CatalogBook;
    }

    async patchBook(
        remoteId: string,
        patch: {
            title?: string;
            author?: string;
            description?: string;
            tags?: string[];
            visibility?: BookVisibility;
        },
    ): Promise<CatalogBook> {
        return this.requestJson<CatalogBook>(`/books/${encodeURIComponent(remoteId)}`, {
            method: 'PATCH',
            body: JSON.stringify(patch),
        });
    }

    async deleteBook(remoteId: string, libraryId?: string): Promise<void> {
        const qs = libraryId ? `?library_id=${encodeURIComponent(libraryId)}` : '';
        await this.requestRaw(`/books/${encodeURIComponent(remoteId)}${qs}`, {
            method: 'DELETE',
        });
        this.evictCover(remoteId);
    }

    async downloadBookContent(
        remoteId: string,
        onProgress?: (loaded: number, total: number | null) => void,
    ): Promise<Uint8Array> {
        const res = await this.requestRaw(`/books/${encodeURIComponent(remoteId)}/content`, {
            method: 'GET',
        });
        return readBoundedResponseBytes(res, MAX_DOWNLOAD_BYTES, onProgress);
    }

    private disposed = false;
    private coverRefCounts = new Map<string, number>();

    private trimCoverCache(): void {
        if (this.coverCache.size <= MAX_COVER_CACHE_ENTRIES) return;
        for (const [oldestKey, oldest] of Array.from(this.coverCache.entries())) {
            if (this.coverCache.size <= MAX_COVER_CACHE_ENTRIES) break;
            if ((this.coverRefCounts.get(oldestKey) ?? 0) > 0) continue;
            if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(oldest.url);
            }
            this.coverCache.delete(oldestKey);
        }
    }

    retainCover(remoteId: string): void {
        this.coverRefCounts.set(remoteId, (this.coverRefCounts.get(remoteId) ?? 0) + 1);
        const existing = this.coverCache.get(remoteId);
        if (existing) {
            this.coverCache.delete(remoteId);
            this.coverCache.set(remoteId, existing);
        }
    }

    releaseCover(remoteId: string): void {
        const next = (this.coverRefCounts.get(remoteId) ?? 0) - 1;
        if (next <= 0) {
            this.coverRefCounts.delete(remoteId);
            this.trimCoverCache();
        } else {
            this.coverRefCounts.set(remoteId, next);
        }
    }

    private touchCoverCache(remoteId: string, entry: { key: string; url: string }): void {
        if (this.coverCache.has(remoteId)) {
            this.coverCache.delete(remoteId);
        }
        this.coverCache.set(remoteId, entry);
        // Keep a generous ref-counted LRU window (512) so mounted covers during large-catalog scrolling aren't revoked underneath <img>
        this.trimCoverCache();
    }

    evictCover(remoteId: string): void {
        this.coverInflight.delete(remoteId);
        const existing = this.coverCache.get(remoteId);
        if (existing) {
            if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(existing.url);
            }
            this.coverCache.delete(remoteId);
        }
    }

    clearCoverCache(): void {
        for (const entry of this.coverCache.values()) {
            if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(entry.url);
            }
        }
        this.coverCache.clear();
        this.coverRefCounts.clear();
        this.coverInflight.clear();
    }

    async loadCoverObjectUrl(remoteId: string, cacheBust = 0): Promise<string | null> {
        if (
            !this.isAuthenticated() ||
            typeof URL === 'undefined' ||
            typeof URL.createObjectURL !== 'function'
        ) {
            return null;
        }
        const cacheKey = `${this.config.id}::${remoteId}::${cacheBust}`;
        const existing = this.coverCache.get(remoteId);
        if (existing?.key === cacheKey) {
            this.touchCoverCache(remoteId, existing);
            return existing.url;
        }
        const inflight = this.coverInflight.get(remoteId);
        if (inflight?.key === cacheKey) return inflight.promise;

        const promise: Promise<string | null> = Promise.resolve().then(async () => {
            try {
                const res = await this.requestRaw(
                    `/books/${encodeURIComponent(remoteId)}/cover`,
                    { method: 'GET' },
                );
                const contentType = (res.headers.get('Content-Type') ?? '')
                    .split(';')[0]
                    .trim()
                    .toLowerCase();
                if (!SAFE_COVER_IMAGE_MIMES.has(contentType)) {
                    return null;
                }
                const bytes = await readBoundedResponseBytes(res, MAX_COVER_BYTES);
                const safeCopy = new Uint8Array(bytes.byteLength);
                safeCopy.set(bytes);
                const blob = new Blob([safeCopy], { type: contentType });
                if (this.disposed || this.coverInflight.get(remoteId)?.promise !== promise) return null;
                const objUrl = URL.createObjectURL(blob);
                const prev = this.coverCache.get(remoteId);
                if (prev) URL.revokeObjectURL(prev.url);
                this.touchCoverCache(remoteId, { key: cacheKey, url: objUrl });
                return objUrl;
            } catch {
                return null;
            } finally {
                if (this.coverInflight.get(remoteId)?.promise === promise) this.coverInflight.delete(remoteId);
            }
        });

        this.coverInflight.set(remoteId, { key: cacheKey, promise });
        return promise;
    }

    async putBookCover(remoteId: string, blob: Blob, ifEmpty = true): Promise<void> {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        await this.requestRaw(
            `/books/${encodeURIComponent(remoteId)}/cover?if_empty=${ifEmpty ? 'true' : 'false'}`,
            {
                method: 'PUT',
                headers: {
                    'Content-Type': blob.type || 'image/jpeg',
                },
                body: bytes,
            },
        );
        this.evictCover(remoteId);
    }

    async sync(body: {
        device_id: string;
        device_name: string;
        since_seq: number;
        limit?: number;
        changes: SyncChangesPayload;
    }, canSend?: () => Promise<boolean>): Promise<SyncResponse> {
        return this.requestJson<SyncResponse>('/sync', {
            canSend,
            method: 'POST',
            body: JSON.stringify(body),
        });
    }

    async fetchViaProxy(url: string): Promise<Uint8Array> {
        const res = await this.requestRaw('/fetch', {
            method: 'POST',
            body: JSON.stringify({ url }),
        });
        return readBoundedResponseBytes(res, MAX_DOWNLOAD_BYTES);
    }

    dispose(): void {
        this.disposed = true;
        this.clearCoverCache();
    }
}
