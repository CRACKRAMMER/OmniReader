import { sha256 } from '@noble/hashes/sha2.js';
import { importBytesAsBook, normalizeBookFormat } from '../../services/bookImporter.ts';
import { getOriginalBookBytes, listBookMetas } from '../../storage/repositories.ts';
import type { CloudBookIndexEntry, CloudBookIndexFile } from './cloudSyncTypes.ts';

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

interface CloudBookTransfer {
    /** Only an absent index (WebDAV 404 or no Drive item) can start a new one. */
    indexText: string | null;
    upload: (name: string, original: { bytes: Uint8Array; mime: string }) => Promise<string | void>;
    download: (entry: CloudBookIndexEntry) => Promise<Uint8Array>;
    writeIndex: (text: string) => Promise<void>;
}

function parseIndex(text: string | null): CloudBookIndexFile {
    if (text === null) return { schema_version: 1, updated_at: Date.now(), books: {} };
    const invalid = new Error('Invalid cloud book index. The index was not replaced.');
    let index: CloudBookIndexFile;
    try {
        index = JSON.parse(text);
    } catch {
        throw invalid;
    }
    if (
        index?.schema_version !== 1 ||
        !index.books ||
        typeof index.books !== 'object' ||
        Array.isArray(index.books)
    ) {
        throw invalid;
    }

    for (const [key, entry] of Object.entries(index.books)) {
        if (!entry || !isSafeRemoteBookName(entry.remoteName)) throw invalid;
        const hash = entry.contentHash || key;
        if (
            typeof hash !== 'string' ||
            !/^[a-f0-9]{64}$/.test(hash) ||
            (key !== hash && key !== `${hash}.${entry.format}`) ||
            !['txt', 'md', 'epub', 'pdf'].includes(entry.format) ||
            (entry.driveFileId != null && typeof entry.driveFileId !== 'string')
        ) {
            throw invalid;
        }
        // Retain the v1 reader's fallback for an omitted contentHash.
        entry.contentHash = hash;
    }
    return index;
}

export async function syncCloudBookFiles(transfer: CloudBookTransfer) {
    const index = parseIndex(transfer.indexText);
    const remote = Object.values(index.books);
    const local = (await listBookMetas()).filter(meta => meta.hasLocalPayload);
    // The reader treats identical bytes opened as TXT and Markdown as distinct books.
    const identity = (book: Pick<CloudBookIndexEntry, 'contentHash' | 'format'>) =>
        `${book.contentHash}.${book.format}`;
    const localIds = new Set(local.map(identity));
    const remoteIds = new Set(remote.map(identity));
    let uploadedBooks = 0;
    let downloadedBooks = 0;
    let failed = 0;
    let firstError = '';
    const recordFailure = (error: unknown) => {
        failed++;
        if (!firstError && error instanceof Error) firstError = error.message;
    };

    for (const meta of local) {
        const name = identity(meta);
        if (remoteIds.has(name)) continue;
        try {
            const original = await getOriginalBookBytes(meta.id);
            if (!original || sha256Hex(original.bytes) !== meta.contentHash) {
                throw new Error('Original book bytes unavailable or inconsistent');
            }
            const driveFileId = await transfer.upload(name, original);
            // Keep the original v1 key, using a suffix only for a second format.
            const key = index.books[meta.contentHash] ? name : meta.contentHash;
            index.books[key] = {
                bookId: meta.id,
                contentHash: meta.contentHash,
                format: meta.format,
                filename: meta.filename,
                title: meta.title,
                size: original.bytes.byteLength,
                updatedAt: meta.updatedAt,
                remoteName: name,
                ...(driveFileId ? { driveFileId } : {}),
            };
            remoteIds.add(name);
            uploadedBooks++;
        } catch (error) {
            recordFailure(error);
        }
    }

    // Preserve successful uploads even when another transfer fails.
    if (uploadedBooks) {
        index.updated_at = Date.now();
        await transfer.writeIndex(JSON.stringify(index, null, 2));
    }
    for (const entry of remote) {
        if (localIds.has(identity(entry))) continue;
        try {
            const filename = sanitizeCloudBookFilename(entry.filename, entry.format);
            if (normalizeBookFormat(filename) !== entry.format) {
                throw new Error('Cloud book filename does not match the indexed format');
            }
            const bytes = await transfer.download(entry);
            if (sha256Hex(bytes) !== entry.contentHash) {
                throw new Error('Cloud book failed SHA-256 integrity verification');
            }
            await importBytesAsBook(bytes, filename);
            localIds.add(identity(entry));
            downloadedBooks++;
        } catch (error) {
            recordFailure(error);
        }
    }
    if (failed) {
        throw new Error(
            `Book sync incomplete (${uploadedBooks} uploaded, ${downloadedBooks} downloaded, ${failed} failed). ${firstError}`,
        );
    }
    return { uploadedBooks, downloadedBooks };
}
