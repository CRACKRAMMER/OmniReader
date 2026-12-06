import type { BookFormat, BookId } from '../../types/index.ts';

export type CloudSyncProviderKind = 'gdrive' | 'webdav';

export interface WebDavSyncConfig {
    url: string;
    username: string;
    syncBookFiles: boolean;
    lastSyncAt?: number | null;
}

export interface GoogleDriveSyncConfig {
    clientId: string;
    email?: string;
    displayName?: string;
    syncBookFiles: boolean;
    lastSyncAt?: number | null;
}

export interface CloudBookIndexEntry {
    bookId: BookId;
    contentHash: string;
    format: BookFormat;
    filename: string;
    title: string;
    size: number;
    updatedAt: number;
    remoteName: string;
    driveFileId?: string;
}

export interface CloudBookIndexFile {
    schema_version: 1;
    updated_at: number;
    books: Record<string, CloudBookIndexEntry>;
}

export interface CloudSyncResult {
    provider: CloudSyncProviderKind;
    collectionsMerged: number;
    progressMerged: number;
    annotationsMerged: number;
    sessionsMerged: number;
    uploadedBooks: number;
    downloadedBooks: number;
    syncedAt: number;
}
