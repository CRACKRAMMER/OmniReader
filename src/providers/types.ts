import type {
    AuthMeResponse,
    BookVisibility,
    CatalogBook,
    CreatedPersonalToken,
    PersonalTokenInfo,
    ProtocolCapability,
    RemoteLibraryInfo,
    SyncChangesPayload,
    SyncResponse,
} from '../types/index.ts';

export class ProtocolApiError extends Error {
    readonly status: number;
    readonly code: string;
    readonly retryAfterSec?: number;

    constructor(status: number, message: string, code = 'protocol_error', retryAfterSec?: number) {
        super(message);
        this.name = 'ProtocolApiError';
        this.status = status;
        this.code = code;
        this.retryAfterSec = retryAfterSec;
    }
}

export interface CatalogQuery {
    page?: number;
    page_size?: number;
    q?: string;
    format?: string;
    visibility?: 'all' | 'public' | 'private';
    library_id?: string;
    tag?: string;
    sort?: 'updated' | 'added' | 'title' | 'size';
}

export interface CatalogListResult {
    items: CatalogBook[];
    total: number;
    page: number;
    page_size: number;
    catalog_version: string;
    public_catalog_seq: number;
    user_catalog_seq: number;
    tags: string[];
    format_counts?: Record<string, number>;
    visibility_counts?: { public: number; private: number };
}

export interface SourceHealthProbeResult {
    ok: boolean;
    latencyMs: number;
    serverName?: string;
    version?: string;
    error?: string;
}

export interface ExistingHashMatch {
    id: string;
    book_key: string;
    visibility: BookVisibility;
    title: string;
    format?: string;
}

export interface CatalogProvider {
    readonly sourceId: string;
    readonly sourceName: string;
    readonly baseUrl: string;
    readonly capabilities: ProtocolCapability[];
    readonly grantedCapabilities: ProtocolCapability[];

    isAuthenticated(): boolean;
    hasCapability(cap: ProtocolCapability): boolean;
    getAuthMe(): Promise<AuthMeResponse>;
    checkHealth?(): Promise<SourceHealthProbeResult>;
    checkExistingHashes?(hashes: string[], libraryId?: string): Promise<Record<string, ExistingHashMatch>>;
    listLibraries?(): Promise<RemoteLibraryInfo[]>;
    listPersonalTokens?(): Promise<PersonalTokenInfo[]>;
    createPersonalToken?(input: {
        device_name: string;
        platform?: string;
        scope: 'catalog' | 'sync' | 'all';
        library_ids?: string[];
    }): Promise<CreatedPersonalToken>;
    revokePersonalToken?(sessionId: string): Promise<void>;

    listBooks(query?: CatalogQuery): Promise<CatalogListResult>;
    getBook(remoteId: string): Promise<CatalogBook>;
    downloadBookContent(
        remoteId: string,
        onProgress?: (loaded: number, total: number | null) => void,
    ): Promise<Uint8Array>;
    loadCoverObjectUrl(remoteId: string, cacheBust?: number): Promise<string | null>;
    retainCover?(remoteId: string): void;
    releaseCover?(remoteId: string): void;
    evictCover?(remoteId: string): void;

    uploadBook?(
        file: File | Blob,
        filename: string,
        options?: {
            visibility?: BookVisibility;
            libraryId?: string;
            title?: string;
            author?: string;
            tags?: string[];
            onProgress?: (percent: number) => void;
        },
    ): Promise<CatalogBook>;

    patchBook?(
        remoteId: string,
        patch: {
            title?: string;
            author?: string;
            description?: string;
            tags?: string[];
            visibility?: BookVisibility;
        },
    ): Promise<CatalogBook>;

    deleteBook?(remoteId: string, libraryId?: string): Promise<void>;
    putBookCover?(remoteId: string, blob: Blob): Promise<void>;
    fetchViaProxy?(url: string): Promise<Uint8Array>;

    revokeSession?(): Promise<void>;
    dispose(): void;
}

export interface SyncProvider {
    readonly sourceId: string;
    readonly baseUrl: string;
    isAuthenticated(): boolean;
    sync(body: {
        device_id: string;
        device_name: string;
        since_seq: number;
        limit?: number;
        changes: SyncChangesPayload;
    }): Promise<SyncResponse>;
}
