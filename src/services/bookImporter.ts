import { bookStateTime } from '../storage/bookState.ts';
import { bytesToHex } from '@noble/hashes/utils.js';
import type {
    BookFormat,
    BookId,
    BookMeta,
    BookPayload,
    CatalogBook,
} from '../types/index.ts';
import type { OblpV1Provider } from '../providers/oblp/oblpProvider.ts';
import { providerRegistry } from '../providers/registry.ts';
import { isTauriRuntime } from '../providers/runtime.ts';
import {
    getBookCoverBlob,
    getBookMeta,
    getSyncedBookStates,
    ORIGINAL_BOOK_RESOURCE_PATH,
    patchExistingBook,
    saveBookBundle,
} from '../storage/repositories.ts';
import { extractMarkdownTocFromBlocks, parseMarkdownBlocks } from '../utils/markdownBlocks.ts';
import type { SearchableChapter } from '../utils/search.ts';
import { bookIdentity, createBookHasher } from './bookIdentity.ts';

const MAX_BOOK_BYTES = 100 * 1024 * 1024; // 100 MiB guard
const TAURI_READ_CHUNK = 4 * 1024 * 1024; // 4 MiB chunks for fast desktop native reads

type PdfCoverReadyListener = (bookId: BookId, coverBlob: Blob, pageCount: number) => void;
const pdfCoverReadyListeners = new Set<PdfCoverReadyListener>();

export function onBackgroundPdfCoverReady(listener: PdfCoverReadyListener): () => void {
    pdfCoverReadyListeners.add(listener);
    return () => {
        pdfCoverReadyListeners.delete(listener);
    };
}

function scheduleBackgroundPdfCover(
    bookId: BookId,
    pdfBytes: Uint8Array,
    remoteContext?: { source: OblpV1Provider; remoteBook: CatalogBook },
): void {
    if (typeof document === 'undefined') return;
    void (async () => {
        try {
            const { generatePdfCoverBlob } = await import('./pdfCover.ts');
            const generated = await generatePdfCoverBlob(pdfBytes);
            if (!generated) return;
            const nextMeta = await patchExistingBook(bookId, latest => ({
                ...latest,
                pageCount: latest.pageCount ?? generated.pageCount,
                ...(latest.hasLocalCover || latest.coverBlob ? {} : { coverBlob: generated.blob }),
            }));
            if (!nextMeta) return;
            const effectiveCover = await getBookCoverBlob(bookId);
            if (effectiveCover) {
                for (const fn of pdfCoverReadyListeners) {
                    fn(bookId, effectiveCover, nextMeta.pageCount ?? generated.pageCount);
                }
            }
            if (remoteContext?.remoteBook.can_edit && !remoteContext.remoteBook.has_cover) {
                const { source, remoteBook } = remoteContext;
                if (providerRegistry.get(source.sourceId) === source && source.isAuthenticated()) {
                    // A concurrent manual cover edit is local. Only offer the generated image.
                    await source.putBookCover(remoteBook.id, generated.blob, true).catch(() => {});
                }
            }
        } catch {
            // Cover generation is optional and non-fatal.
        }
    })();
}

export function normalizeBookFormat(filename: string): BookFormat {
    const ext = filename.split('.').pop()?.trim().toLowerCase() ?? '';
    if (ext === 'txt') return 'txt';
    if (ext === 'md' || ext === 'markdown') return 'md';
    if (ext === 'epub') return 'epub';
    if (ext === 'pdf') return 'pdf';
    throw new Error(`Unsupported book format: .${ext || 'unknown'}`);
}

export function stripExtensionTitle(filename: string): string {
    return filename.replace(/\.(txt|md|markdown|epub|pdf)$/i, '').trim() || filename;
}

export function inferFilenameFromUrl(rawUrl: string): string {
    const parsed = new URL(rawUrl);
    const segment = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? '');
    if (segment && /\.(txt|md|markdown|epub|pdf)$/i.test(segment)) {
        return segment;
    }
    throw new Error('URL path must end with .txt, .md, .markdown, .epub, or .pdf');
}

function epubSearchBlocks(chapter: { text: string; html: string; blockStarts?: number[] }) {
    const { text, blockStarts } = chapter;
    if (blockStarts?.length) {
        return blockStarts.map((start, blockIndex) => ({
            blockIndex,
            text: text.slice(start, blockIndex + 1 < blockStarts.length ? blockStarts[blockIndex + 1] - 1 : undefined),
        }));
    }
    // Older imports have the same block IDs in their sanitized HTML. A newline
    // alone is ambiguous because a single preformatted block may contain many.
    if (chapter.html && typeof document !== 'undefined') {
        const inert = document.createElement('template');
        inert.innerHTML = chapter.html;
        const blocks = Array.from(inert.content.querySelectorAll('[data-block-index]'), node => ({
            blockIndex: Number(node.getAttribute('data-block-index')),
            text: node.textContent ?? '',
        }));
        if (blocks.length) return blocks;
    }
    return [{ blockIndex: 0, text }];
}

export function buildSearchableChapters(
    payload: BookPayload,
    pdfPageTexts?: string[],
): SearchableChapter[] {
    if (payload.format === 'txt') {
        return payload.txtChapters.map(ch => ({
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            blocks: ch.paragraphs.map((text, blockIndex) => ({ blockIndex, text })),
        }));
    }
    if (payload.format === 'md') {
        const { blocks } = parseMarkdownBlocks(payload.markdown);
        return [
            {
                chapterIndex: 0,
                chapterTitle: 'Document',
                blocks: blocks.map(b => ({ blockIndex: b.blockIndex, text: b.text })),
            },
        ];
    }
    if (payload.format === 'epub') {
        return payload.epubChapters.map((ch, idx) => ({
            chapterIndex: idx,
            chapterTitle: ch.title,
            blocks: epubSearchBlocks(ch),
        }));
    }
    if (!pdfPageTexts?.length) return [];
    return pdfPageTexts.map((text, idx) => ({
        chapterIndex: idx,
        chapterTitle: `Page ${idx + 1}`,
        blocks: [{ blockIndex: 0, text }],
    }));
}

async function bytesToText(
    bytes: Uint8Array,
    onProgress?: (loaded: number) => void,
): Promise<string> {
    const { decodeTextChunks } = await import('./textReader.ts');
    async function* singleChunks() {
        const step = 65536;
        for (let i = 0; i < bytes.byteLength; i += step) {
            yield bytes.subarray(i, Math.min(bytes.byteLength, i + step));
        }
    }
    return decodeTextChunks(singleChunks(), onProgress);
}

interface ParsedBundle {
    meta: BookMeta;
    payload: BookPayload;
    resources?: Map<string, { mime: string; blob: Blob }>;
}

async function buildBundleFromParsedBytes(params: {
    id: BookId;
    contentHash: string;
    filename: string;
    format: BookFormat;
    size: number;
    textContent?: string;
    binaryBytes?: Uint8Array;
    originalBlob?: Blob;
    remoteBook?: CatalogBook;
    isNewImport?: boolean;
}): Promise<ParsedBundle> {
    const [existing, syncedStates] = await Promise.all([
        getBookMeta(params.id),
        getSyncedBookStates(),
    ]);
    const syncedState = syncedStates[params.id];
    const useSynced = syncedState && (!existing || syncedState.updated_at > bookStateTime(existing));
    const now = Date.now();

    let title = params.remoteBook?.title || existing?.title || stripExtensionTitle(params.filename);
    let author = params.remoteBook?.author || existing?.author || '';
    let description = params.remoteBook?.description || existing?.description || '';
    const pageCount = params.remoteBook?.page_count ?? existing?.pageCount;
    let coverBlob = existing?.coverBlob ?? (existing?.hasLocalCover ? await getBookCoverBlob(params.id) : undefined);
    let resources: Map<string, { mime: string; blob: Blob }> | undefined;
    let payload: BookPayload;

    if (params.format === 'txt') {
        const { buildTxtStructure } = await import('./textReader.ts');
        const structure = buildTxtStructure(params.textContent ?? '');
        payload = {
            id: params.id,
            format: 'txt',
            txtChapters: structure.chapters,
            toc: structure.toc,
            totalParagraphs: structure.totalParagraphs,
        };
        if (params.originalBlob) {
            resources = new Map([
                [
                    ORIGINAL_BOOK_RESOURCE_PATH,
                    { mime: 'text/plain; charset=utf-8', blob: params.originalBlob },
                ],
            ]);
        }
    } else if (params.format === 'md') {
        const md = params.textContent ?? '';
        payload = {
            id: params.id,
            format: 'md',
            markdown: md,
            toc: extractMarkdownTocFromBlocks(md),
        };
        if (params.originalBlob) {
            resources = new Map([
                [
                    ORIGINAL_BOOK_RESOURCE_PATH,
                    { mime: 'text/markdown; charset=utf-8', blob: params.originalBlob },
                ],
            ]);
        }
    } else if (params.format === 'epub') {
        const { parseEpub } = await import('./epubParser.ts');
        const raw = params.binaryBytes!;
        const buf =
            raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
                ? (raw.buffer as ArrayBuffer)
                : raw.slice().buffer;
        const epub = await parseEpub(buf);
        if (!existing && epub.title && !params.remoteBook?.title) title = epub.title;
        if (!existing && epub.author && !params.remoteBook?.author) author = epub.author;
        if (!existing && epub.description && !params.remoteBook?.description) description = epub.description;
        if (epub.coverBlob && !coverBlob) coverBlob = epub.coverBlob;
        resources = new Map(epub.resources);
        const rawCopy = new Uint8Array(raw.byteLength);
        rawCopy.set(raw);
        resources.set(ORIGINAL_BOOK_RESOURCE_PATH, {
            mime: 'application/epub+zip',
            blob: params.originalBlob ?? new Blob([rawCopy], { type: 'application/epub+zip' }),
        });
        payload = {
            id: params.id,
            format: 'epub',
            epubChapters: epub.chapters,
            toc: epub.toc,
        };
    } else {
        const storedBytes = params.binaryBytes!;
        payload = {
            id: params.id,
            format: 'pdf',
            pdfBytes: storedBytes,
            toc: [],
        };
    }

    const meta: BookMeta = {
        id: params.id,
        contentHash: params.contentHash,
        filename: params.filename,
        title,
        author,
        description,
        format: params.format,
        size: params.size,
        pageCount,
        hasLocalPayload: true,
        onShelf: params.isNewImport ? true : (existing?.onShelf ?? true),
        ...(coverBlob ? { coverBlob } : {}),
        readingStatus: useSynced ? syncedState.reading_status : existing?.readingStatus ?? 'unread',
        collectionIds: useSynced ? syncedState.collection_ids : existing?.collectionIds ?? [],
        stateUpdatedAt: useSynced ? syncedState.updated_at : existing ? bookStateTime(existing) : 0,
        tags: params.remoteBook?.tags ?? existing?.tags ?? [],
        addedAt: existing?.addedAt ?? now,
        lastOpenedAt: existing?.lastOpenedAt ?? (params.isNewImport ? now : 0),
        updatedAt: Math.max(
            existing?.updatedAt ?? 0,
            params.remoteBook?.updated_at ?? 0,
            syncedState?.updated_at ?? 0,
            now,
        ),
        stateDirty: useSynced ? Boolean(syncedState.pendingRestore) : existing?.stateDirty ?? false,
    };

    return { meta, payload, resources };
}

export async function importWebFile(
    file: File,
    onProgress?: (pct: number) => void,
): Promise<BookMeta> {
    if (file.size > MAX_BOOK_BYTES) {
        throw new Error('Book exceeds 100 MiB size limit');
    }
    const format = normalizeBookFormat(file.name);
    const hasher = createBookHasher();

    if (format === 'txt' || format === 'md') {
        const { blobChunks, decodeTextChunks } = await import('./textReader.ts');
        async function* hashedChunks() {
            for await (const chunk of blobChunks(file)) {
                hasher.update(chunk);
                yield chunk;
            }
        }
        const text = await decodeTextChunks(hashedChunks(), loaded => {
            if (file.size > 0) onProgress?.(Math.min(85, Math.round((loaded / file.size) * 85)));
        });
        const digest = hasher.digest();
        const bundle = await buildBundleFromParsedBytes({
            id: bookIdentity(format, digest),
            contentHash: bytesToHex(digest),
            filename: file.name,
            format,
            size: file.size,
            textContent: text,
            originalBlob: file,
            isNewImport: true,
        });
        await saveBookBundle(bundle.meta, bundle.payload, bundle.resources);
        onProgress?.(100);
        return bundle.meta;
    }

    const buffer = await file.arrayBuffer();
    const view = new Uint8Array(buffer);
    hasher.update(view);
    onProgress?.(55);
    const digest = hasher.digest();
    const bundle = await buildBundleFromParsedBytes({
        id: bookIdentity(format, digest),
        contentHash: bytesToHex(digest),
        filename: file.name,
        format,
        size: file.size,
        binaryBytes: view,
        isNewImport: true,
    });
    await saveBookBundle(bundle.meta, bundle.payload, bundle.resources);
    if (format === 'pdf' && !bundle.meta.coverBlob) {
        scheduleBackgroundPdfCover(bundle.meta.id, view);
    }
    onProgress?.(100);
    return bundle.meta;
}

function toUint8Chunk(raw: ArrayBuffer | Uint8Array | number[]): Uint8Array {
    if (raw instanceof Uint8Array) return raw;
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    return new Uint8Array(raw);
}

export async function importTauriPath(
    path: string,
    onProgress?: (pct: number) => void,
    options: { buildFile?: boolean } = {},
): Promise<{ meta: BookMeta; file?: File }> {
    if (!isTauriRuntime()) {
        throw new Error('Path import is only available inside the Tauri native runtime');
    }
    const { invoke } = await import('@tauri-apps/api/core');
    const filename = path.split(/[/\\]/).filter(Boolean).pop() ?? 'book.txt';
    const format = normalizeBookFormat(filename);
    const size = await invoke<number>('get_file_size', { path });
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Book file is empty or has an invalid size');
    if (size > MAX_BOOK_BYTES) {
        throw new Error('Book exceeds 100 MiB size limit');
    }

    const needFileForUpload = options.buildFile ?? true;
    const hasher = createBookHasher();
    const uploadBlobs: Blob[] = [];
    let offset = 0;

    async function* streamTauriChunks() {
        while (offset < size) {
            const length = Math.min(TAURI_READ_CHUNK, size - offset);
            const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('read_file_bytes', {
                path,
                offset,
                length,
            });
            const chunk = toUint8Chunk(raw);
            if (!chunk.byteLength || chunk.byteLength > length) {
                throw new Error('File size changed during import. Please select the file again.');
            }
            hasher.update(chunk);
            if (format === 'txt' || format === 'md') uploadBlobs.push(new Blob([chunk.slice()]));
            offset += chunk.byteLength;
            if (size > 0) {
                onProgress?.(Math.min(80, Math.round((offset / size) * 80)));
            }
            yield chunk;
        }
    }

    let bundle: ParsedBundle;
    let file: File | undefined;

    if (format === 'txt' || format === 'md') {
        const { decodeTextChunks } = await import('./textReader.ts');
        const text = await decodeTextChunks(streamTauriChunks());
        const digest = hasher.digest();
        const originalBlob = new Blob(uploadBlobs);
        bundle = await buildBundleFromParsedBytes({
            id: bookIdentity(format, digest),
            contentHash: bytesToHex(digest),
            filename,
            format,
            size,
            textContent: text,
            originalBlob,
            isNewImport: true,
        });
        if (needFileForUpload) {
            file = new File(uploadBlobs, filename);
        }
    } else {
        const finalBytes = new Uint8Array(size);
        let cursor = 0;
        for await (const chunk of streamTauriChunks()) {
            finalBytes.set(chunk, cursor);
            cursor += chunk.byteLength;
        }
        const digest = hasher.digest();
        bundle = await buildBundleFromParsedBytes({
            id: bookIdentity(format, digest),
            contentHash: bytesToHex(digest),
            filename,
            format,
            size: finalBytes.byteLength,
            binaryBytes: finalBytes,
            isNewImport: true,
        });
        if (needFileForUpload) {
            file = new File([finalBytes], filename);
        }
    }

    await saveBookBundle(bundle.meta, bundle.payload, bundle.resources);
    if (format === 'pdf' && !bundle.meta.coverBlob && bundle.payload.format === 'pdf') {
        scheduleBackgroundPdfCover(bundle.meta.id, bundle.payload.pdfBytes);
    }
    onProgress?.(100);
    return { meta: bundle.meta, file };
}

export async function importBytesAsBook(
    bytes: Uint8Array,
    filename: string,
    remoteBook?: CatalogBook,
    onProgress?: (pct: number) => void,
    sourceId?: string,
): Promise<BookMeta> {
    const source = sourceId ? providerRegistry.get(sourceId) : undefined;
    const revision = sourceId ? providerRegistry.revision : undefined;
    if (bytes.byteLength > MAX_BOOK_BYTES) {
        throw new Error('Book exceeds 100 MiB size limit');
    }
    const format = normalizeBookFormat(filename);
    const hasher = createBookHasher();
    hasher.update(bytes);
    const digest = hasher.digest();
    const computedId = bookIdentity(format, digest);
    const contentHash = bytesToHex(digest);
    const expectedRemoteHash = remoteBook?.content_hash?.trim().toLowerCase() ?? '';
    if (
        (expectedRemoteHash && contentHash !== expectedRemoteHash) ||
        (remoteBook && remoteBook.book_key !== computedId) ||
        (remoteBook?.format && remoteBook.format !== format)
    ) {
        throw new Error('Downloaded book failed SHA-256 integrity verification');
    }

    onProgress?.(40);
    let bundle: ParsedBundle;
    if (format === 'txt' || format === 'md') {
        const text = await bytesToText(bytes);
        const rawCopy = new Uint8Array(bytes.byteLength);
        rawCopy.set(bytes);
        bundle = await buildBundleFromParsedBytes({
            id: computedId,
            contentHash,
            filename,
            format,
            size: bytes.byteLength,
            textContent: text,
            originalBlob: new Blob([rawCopy]),
            remoteBook,
            isNewImport: !remoteBook,
        });
    } else {
        bundle = await buildBundleFromParsedBytes({
            id: computedId,
            contentHash,
            filename,
            format,
            size: bytes.byteLength,
            binaryBytes: bytes,
            remoteBook,
            isNewImport: !remoteBook,
        });
    }

    if (sourceId && (!source || providerRegistry.get(sourceId) !== source || !source.isAuthenticated())) {
        throw new Error('Book source changed during download');
    }
    await saveBookBundle(bundle.meta, bundle.payload, bundle.resources, revision);
    if (format === 'pdf' && !bundle.meta.coverBlob) {
        scheduleBackgroundPdfCover(bundle.meta.id, bytes, source && remoteBook ? { source, remoteBook } : undefined);
    }
    onProgress?.(100);
    return bundle.meta;
}

export async function importBookFromUrl(
    rawUrl: string,
    onProgress?: (pct: number) => void,
): Promise<{ meta: BookMeta; file: File }> {
    const parsed = new URL(rawUrl.trim());
    const filename = inferFilenameFromUrl(parsed.toString());
    let bytes: Uint8Array;

    if (parsed.protocol === 'ftp:') {
        const proxyProvider = providerRegistry.getProxyFetchProvider();
        if (!proxyProvider) {
            throw new Error('FTP imports require a connected book source with proxy fetch support');
        }
        onProgress?.(20);
        bytes = await proxyProvider.fetchViaProxy(parsed.toString());
    } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        onProgress?.(20);
        const res = await fetch(parsed.toString());
        if (!res.ok) {
            throw new Error(`Failed to fetch URL: HTTP ${res.status}`);
        }
        const cl = res.headers.get('Content-Length');
        if (cl && Number(cl) > MAX_BOOK_BYTES) {
            throw new Error('Book exceeds 100 MiB size limit');
        }
        if (res.body) {
            const reader = res.body.getReader();
            const chunks: Uint8Array[] = [];
            let loaded = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        loaded += value.byteLength;
                        if (loaded > MAX_BOOK_BYTES) {
                            await reader.cancel().catch(() => {});
                            throw new Error('Book exceeds 100 MiB size limit');
                        }
                        chunks.push(value);
                    }
                }
            } finally {
                reader.releaseLock();
            }
            bytes = new Uint8Array(loaded);
            let offset = 0;
            for (const c of chunks) {
                bytes.set(c, offset);
                offset += c.byteLength;
            }
        } else {
            bytes = new Uint8Array(await res.arrayBuffer());
            if (bytes.byteLength > MAX_BOOK_BYTES) {
                throw new Error('Book exceeds 100 MiB size limit');
            }
        }
    } else {
        throw new Error('Only HTTP, HTTPS, and FTP book URLs are supported');
    }

    onProgress?.(60);
    const meta = await importBytesAsBook(bytes, filename, undefined, pct => {
        onProgress?.(60 + Math.round(pct * 0.4));
    });
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return { meta, file: new File([copy], filename) };
}

export async function downloadRemoteBook(
    sourceId: string,
    remoteBook: CatalogBook,
    onProgress?: (pct: number) => void,
): Promise<BookMeta> {
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.isAuthenticated()) {
        throw new Error('Book source is not connected');
    }
    const bytes = await provider.downloadBookContent(remoteBook.id, (loaded, total) => {
        if (total && total > 0) {
            onProgress?.(Math.min(75, Math.round((loaded / total) * 75)));
        }
    });
    if (providerRegistry.get(sourceId) !== provider) throw new Error('Book source changed');
    return importBytesAsBook(
        bytes,
        remoteBook.filename,
        remoteBook,
        pct => {
            onProgress?.(75 + Math.round(pct * 0.25));
        },
        sourceId,
    );
}
