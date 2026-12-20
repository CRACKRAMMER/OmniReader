import type {
    BookFormat,
    BookId,
    BookMeta,
    BookSourceConfig,
    BookVisibility,
    CatalogBook,
    CollectionRecord,
    ReadingProgressRecord,
    ReadingStatus,
    RemoteLibraryInfo,
    RemoteSourceRef,
    UnifiedBookItem,
    UploadTask,
    WorkspaceTab,
} from '../types/index.ts';
import { bookStateTime, type StoredBookState } from '../storage/bookState.ts';
import { providerRegistry } from '../providers/registry.ts';
import { ProtocolApiError, type ExistingHashMatch } from '../providers/types.ts';
import {
    deleteLocalBookRecord,
    evictLocalBookContent,
    getBookMeta,
    getOriginalBookBytes,
    getSyncedBookStates,
    listBookMetas,
    listCollections,
    listReadingProgress,
    putCollection,
    setCatalogVersion,
    softDeleteCollection,
    updateLocalBookState,
} from '../storage/repositories.ts';
import {
    downloadRemoteBook,
    importBookFromUrl,
    importTauriPath,
    importWebFile,
    onBackgroundPdfCoverReady,
} from '../services/bookImporter.ts';
import { createStore } from './createStore.ts';
import { notifyPendingChanged, notifySyncNeeded } from './storeBridge.ts';

export interface RemoteCatalogSlice {
    sourceId: string;
    sourceName: string;
    books: CatalogBook[];
    libraries: RemoteLibraryInfo[];
    tags: string[];
    catalogVersion: string;
}

export interface LibraryFilters {
    query: string;
    format: BookFormat | 'all';
    status: ReadingStatus | 'all';
    collectionId: string | 'all';
    sourceId: string | 'all' | 'local';
    sort: 'recent' | 'title' | 'added' | 'size';
    viewMode: 'grid' | 'list';
}

export interface LibraryState {
    initialized: boolean;
    loading: boolean;
    activeTab: WorkspaceTab;
    librarySourceFilter: string;
    librarySubFilter: string;
    localMetas: BookMeta[];
    remoteCatalogs: Record<string, RemoteCatalogSlice>;
    syncedBookStates: Record<BookId, StoredBookState>;
    progressMap: Record<BookId, ReadingProgressRecord>;
    collections: CollectionRecord[];
    uploadQueue: UploadTask[];
    downloadingIds: Record<BookId, number>;
    filters: LibraryFilters;
}

const DEFAULT_FILTERS: LibraryFilters = {
    query: '',
    format: 'all',
    status: 'all',
    collectionId: 'all',
    sourceId: 'all',
    sort: 'recent',
    viewMode: 'grid',
};

export const libraryStore = createStore<LibraryState>({
    initialized: false,
    loading: false,
    activeTab: 'desk',
    librarySourceFilter: 'all',
    librarySubFilter: 'all',
    localMetas: [],
    remoteCatalogs: {},
    syncedBookStates: {},
    progressMap: {},
    collections: [],
    uploadQueue: [],
    downloadingIds: {},
    filters: DEFAULT_FILTERS,
});

onBackgroundPdfCoverReady((bookId, coverBlob, pageCount) => {
    libraryStore.setState(prev => {
        const idx = prev.localMetas.findIndex(m => m.id === bookId);
        if (idx < 0) return prev;
        const nextMetas = [...prev.localMetas];
        nextMetas[idx] = {
            ...nextMetas[idx],
            coverBlob: nextMetas[idx].coverBlob ?? coverBlob,
            pageCount: nextMetas[idx].pageCount ?? pageCount,
        };
        return { localMetas: nextMetas };
    });
});

function pickPrimaryRemoteRef(refs: RemoteSourceRef[]): RemoteSourceRef | undefined {
    if (refs.length === 0) return undefined;
    const sorted = [...refs].sort((a, b) => {
        if (a.canEdit !== b.canEdit) return a.canEdit ? -1 : 1;
        if (a.visibility !== b.visibility) return a.visibility === 'private' ? -1 : 1;
        return b.updatedAt - a.updatedAt;
    });
    return sorted[0];
}

export function computeUnifiedBooks(
    state: Pick<LibraryState, 'localMetas' | 'remoteCatalogs' | 'syncedBookStates' | 'progressMap'>,
): UnifiedBookItem[] {
    const localMap = new Map(state.localMetas.map(m => [m.id, m]));
    const remoteByKey = new Map<
        BookId,
        Array<{ slice: RemoteCatalogSlice; book: CatalogBook; ref: RemoteSourceRef }>
    >();

    for (const slice of Object.values(state.remoteCatalogs)) {
        for (const book of slice.books) {
            const list = remoteByKey.get(book.book_key) ?? [];
            list.push({
                slice,
                book,
                ref: {
                    sourceId: slice.sourceId,
                    sourceName: slice.sourceName,
                    remoteId: book.id,
                    visibility: book.visibility,
                    ownerId: book.owner_id,
                    libraryIds: book.library_ids,
                    canEdit: book.can_edit,
                    canDelete: book.can_delete,
                    hasRemoteCover: book.has_cover,
                    updatedAt: book.updated_at,
                },
            });
            remoteByKey.set(book.book_key, list);
        }
    }

    const allIds = new Set<BookId>([...localMap.keys(), ...remoteByKey.keys()]);
    const items: UnifiedBookItem[] = [];

    for (const id of allIds) {
        const local = localMap.get(id);
        const remoteEntries = remoteByKey.get(id) ?? [];
        if (!local && remoteEntries.length === 0) continue;

        const remoteRefs = remoteEntries.map(e => e.ref);
        const primaryRemoteRef = pickPrimaryRemoteRef(remoteRefs);
        const primaryEntry = primaryRemoteRef
            ? remoteEntries.find(
                  e =>
                      e.ref.sourceId === primaryRemoteRef.sourceId &&
                      e.ref.remoteId === primaryRemoteRef.remoteId,
              )
            : undefined;
        const primaryBook = primaryEntry?.book;

        const progress = state.progressMap[id];
        const syncedState = state.syncedBookStates[id];

        const useLocalState = Boolean(
            local && (!syncedState || local.stateDirty || bookStateTime(local) >= syncedState.updated_at),
        );
        const readingStatus: ReadingStatus = useLocalState
            ? (local!.readingStatus ?? syncedState?.reading_status ?? 'unread')
            : (syncedState?.reading_status ?? local?.readingStatus ?? 'unread');
        const collectionIds = useLocalState
            ? local!.collectionIds
            : (syncedState?.collection_ids ?? local?.collectionIds ?? []);

        const preferRemoteMeta = Boolean(
            primaryBook && (!local || primaryBook.updated_at >= local.updatedAt),
        );

        const mergedTags = Array.from(
            new Set<string>([
                ...(local?.tags ?? []),
                ...remoteEntries.flatMap(e => e.book.tags ?? []),
            ]),
        );

        const explicitlyRemoved = local?.onShelf === false && !local.hasLocalPayload;
        const onShelf = explicitlyRemoved
            ? false
            : Boolean(
                  local?.hasLocalPayload ||
                      local?.onShelf === true ||
                      (local && remoteEntries.length === 0) ||
                      Boolean(progress) ||
                      (syncedState &&
                          (syncedState.reading_status !== 'unread' ||
                              syncedState.collection_ids.length > 0)),
              );

        items.push({
            id,
            title:
                (preferRemoteMeta ? primaryBook?.title : local?.title) ||
                local?.title ||
                primaryBook?.title ||
                local?.filename ||
                primaryBook?.filename ||
                'Untitled',
            author:
                (preferRemoteMeta ? primaryBook?.author : local?.author) ||
                primaryBook?.author ||
                local?.author ||
                '',
            description:
                (preferRemoteMeta ? primaryBook?.description : local?.description) ||
                primaryBook?.description ||
                local?.description ||
                '',
            filename: primaryBook?.filename || local?.filename || '',
            format: local?.format ?? primaryBook!.format,
            size: local?.size ?? primaryBook!.size,
            pageCount: primaryBook?.page_count ?? local?.pageCount,
            hasLocalPayload: Boolean(local?.hasLocalPayload),
            hasRemoteCopy: remoteRefs.length > 0,
            onShelf,
            remoteRefs,
            primaryRemoteRef,
            hasRemoteCover: remoteRefs.some(r => r.hasRemoteCover),
            localCoverBlob: local?.coverBlob,
            readingStatus,
            collectionIds,
            tags: mergedTags,
            progressPercentage: progress ? progress.locator.percentage : 0,
            addedAt: local?.addedAt ?? primaryBook?.uploaded_at ?? 0,
            lastOpenedAt: local?.lastOpenedAt ?? 0,
            updatedAt: Math.max(
                local?.updatedAt ?? 0,
                primaryBook?.updated_at ?? 0,
                syncedState?.updated_at ?? 0,
            ),
            metadataError: primaryBook?.metadata_error || undefined,
        });
    }

    return items;
}

export function computeShelfBooks(
    state: Pick<LibraryState, 'localMetas' | 'remoteCatalogs' | 'syncedBookStates' | 'progressMap'>,
): UnifiedBookItem[] {
    return computeUnifiedBooks(state).filter(book => book.onShelf !== false);
}

export function computeCatalogBooks(
    state: Pick<LibraryState, 'localMetas' | 'remoteCatalogs' | 'syncedBookStates' | 'progressMap'>,
    sourceIdFilter = 'all',
    librarySubFilter = 'all',
): UnifiedBookItem[] {
    let subSourceId: string | null = null;
    let subLibraryId: string | null = null;
    if (librarySubFilter && librarySubFilter !== 'all') {
        const sepIdx = librarySubFilter.indexOf('::');
        if (sepIdx > 0) {
            subSourceId = librarySubFilter.slice(0, sepIdx);
            subLibraryId = librarySubFilter.slice(sepIdx + 2);
        } else {
            subLibraryId = librarySubFilter;
        }
    }

    return computeUnifiedBooks(state).filter(book => {
        if (!book.hasRemoteCopy) return false;
        if (
            sourceIdFilter !== 'all' &&
            !book.remoteRefs.some(r => r.sourceId === sourceIdFilter)
        ) {
            return false;
        }
        if (subLibraryId) {
            return book.remoteRefs.some(
                r =>
                    (!subSourceId || r.sourceId === subSourceId) &&
                    Array.isArray(r.libraryIds) &&
                    r.libraryIds.includes(subLibraryId!),
            );
        }
        return true;
    });
}

export function selectFilteredBooks(
    books: UnifiedBookItem[],
    filters: LibraryFilters,
): UnifiedBookItem[] {
    const q = filters.query.trim().toLowerCase();
    const filtered = books.filter(book => {
        if (filters.format !== 'all' && book.format !== filters.format) return false;
        if (filters.status !== 'all' && book.readingStatus !== filters.status) return false;
        if (filters.collectionId !== 'all' && !book.collectionIds.includes(filters.collectionId)) {
            return false;
        }
        if (filters.sourceId === 'local') {
            if (!book.hasLocalPayload) return false;
        } else if (filters.sourceId !== 'all') {
            if (!book.remoteRefs.some(r => r.sourceId === filters.sourceId)) return false;
        }
        if (q) {
            const hay = `${book.title} ${book.author} ${book.filename} ${book.tags.join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    filtered.sort((a, b) => {
        if (filters.sort === 'title') {
            return a.title.localeCompare(b.title);
        }
        if (filters.sort === 'added') {
            return b.addedAt - a.addedAt;
        }
        if (filters.sort === 'size') {
            return b.size - a.size;
        }
        const aRecent = a.lastOpenedAt || a.updatedAt || a.addedAt;
        const bRecent = b.lastOpenedAt || b.updatedAt || b.addedAt;
        return bRecent - aRecent;
    });

    return filtered;
}

export async function hydrateLocalLibrary(): Promise<void> {
    const [localMetas, progressList, collections, syncedBookStates] = await Promise.all([
        listBookMetas(),
        listReadingProgress(),
        listCollections(),
        getSyncedBookStates(),
    ]);
    const progressMap: Record<BookId, ReadingProgressRecord> = {};
    for (const p of progressList) {
        progressMap[p.bookId] = p;
    }
    libraryStore.setState({
        initialized: true,
        localMetas,
        progressMap,
        collections,
        syncedBookStates,
    });
}

export async function refreshProgressMapFromStorage(): Promise<void> {
    const progressList = await listReadingProgress();
    const progressMap: Record<BookId, ReadingProgressRecord> = {};
    for (const p of progressList) {
        progressMap[p.bookId] = p;
    }
    libraryStore.setState({ progressMap });
}

export async function refreshCollectionsFromStorage(): Promise<void> {
    const collections = await listCollections();
    libraryStore.setState({ collections });
}

export function removeRemoteCatalog(sourceId: string): void {
    libraryStore.setState(prev => {
        const next = { ...prev.remoteCatalogs };
        delete next[sourceId];
        return {
            remoteCatalogs: next,
            librarySourceFilter:
                prev.librarySourceFilter === sourceId ? 'all' : prev.librarySourceFilter,
            filters:
                prev.filters.sourceId === sourceId
                    ? { ...prev.filters, sourceId: 'all' }
                    : prev.filters,
        };
    });
}

export async function refreshSourceCatalog(sourceId: string): Promise<void> {
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.isAuthenticated() || !provider.hasCapability('catalog.read')) {
        removeRemoteCatalog(sourceId);
        return;
    }

    const [res, libraries] = await Promise.all([
        provider.listAllBooks(),
        provider.listLibraries ? provider.listLibraries().catch(() => []) : Promise.resolve([]),
    ]);
    // Guard against source removal or revocation while the catalog request was in flight
    if (providerRegistry.get(sourceId) !== provider || !provider.isAuthenticated()) {
        return;
    }
    await setCatalogVersion(sourceId, res.catalog_version);

    libraryStore.setState(prev => ({
        remoteCatalogs: {
            ...prev.remoteCatalogs,
            [sourceId]: {
                sourceId,
                sourceName: provider.sourceName,
                books: res.items,
                libraries,
                tags: res.tags,
                catalogVersion: res.catalog_version,
            },
        },
    }));
}

export async function refreshAllRemoteCatalogs(): Promise<void> {
    const providers = providerRegistry
        .listActive()
        .filter(p => p.hasCapability('catalog.read'));
    if (providers.length === 0) {
        libraryStore.setState({ remoteCatalogs: {} });
        return;
    }

    libraryStore.setState({ loading: true });
    try {
        await Promise.allSettled(providers.map(p => refreshSourceCatalog(p.sourceId)));
    } finally {
        libraryStore.setState({ loading: false });
    }
}

export function setActiveWorkspaceTab(tab: WorkspaceTab): void {
    libraryStore.setState({ activeTab: tab });
}

export function setLibrarySourceFilter(sourceId: string): void {
    const nextSource = sourceId || 'all';
    libraryStore.setState(prev => ({
        librarySourceFilter: nextSource,
        librarySubFilter: prev.librarySourceFilter === nextSource ? prev.librarySubFilter : 'all',
    }));
}

export function setLibrarySubFilter(subFilter: string): void {
    const nextSub = subFilter || 'all';
    if (nextSub === 'all') {
        libraryStore.setState({ librarySubFilter: 'all' });
        return;
    }
    const sepIdx = nextSub.indexOf('::');
    if (sepIdx > 0) {
        const ownerSourceId = nextSub.slice(0, sepIdx);
        libraryStore.setState({
            librarySourceFilter: ownerSourceId,
            librarySubFilter: nextSub,
        });
        return;
    }
    libraryStore.setState({ librarySubFilter: nextSub });
}

export function setLibraryFilters(patch: Partial<LibraryFilters>): void {
    libraryStore.setState(prev => ({
        filters: { ...prev.filters, ...patch },
    }));
}

function updateUploadTask(id: string, patch: Partial<UploadTask>): void {
    libraryStore.setState(prev => ({
        uploadQueue: prev.uploadQueue.map(task => (task.id === id ? { ...task, ...patch } : task)),
    }));
}

export function isMultiLibrarySource(source: Pick<BookSourceConfig, 'capabilities'>): boolean {
    return (
        source.capabilities.includes('catalog.libraries') ||
        source.capabilities.includes('catalog.upload.library')
    );
}

export function getWritableLibrariesForSource(
    state: Pick<LibraryState, 'remoteCatalogs'>,
    sourceId: string,
): RemoteLibraryInfo[] {
    const libs = state.remoteCatalogs[sourceId]?.libraries ?? [];
    return libs.filter(lib => Boolean(lib.can_upload));
}

export function isSourceClientWritable(
    state: Pick<LibraryState, 'remoteCatalogs'>,
    source: BookSourceConfig,
): boolean {
    if (!source.enabled || source.sessionExpired) return false;
    if (isMultiLibrarySource(source)) {
        return getWritableLibrariesForSource(state, source.id).length > 0;
    }
    return (
        source.grantedCapabilities.includes('catalog.write.private') ||
        source.grantedCapabilities.includes('catalog.write.public')
    );
}

export function isLibraryQuotaFull(lib: RemoteLibraryInfo): boolean {
    const booksFull = Boolean(lib.max_books && lib.max_books > 0 && lib.book_count >= lib.max_books);
    const bytesFull = Boolean(
        lib.max_bytes && lib.max_bytes > 0 && (lib.used_bytes ?? 0) >= lib.max_bytes,
    );
    return booksFull || bytesFull;
}

export async function uploadFileToSource(
    file: File,
    options: {
        sourceId?: string | null;
        libraryId?: string | null;
        visibility?: BookVisibility;
        contentHash?: string;
    } = {},
): Promise<CatalogBook | null> {
    const state = libraryStore.getState();
    const provider = options.sourceId
        ? providerRegistry.get(options.sourceId)
        : providerRegistry.getWritableProviders()[0];
    if (!provider || !provider.isAuthenticated()) {
        if (options.sourceId) {
            throw new Error('Target book source is not connected');
        }
        return null;
    }

    const writableLibs = getWritableLibrariesForSource(state, provider.sourceId);
    const isMultiLib =
        provider.capabilities.includes('catalog.libraries') ||
        provider.capabilities.includes('catalog.upload.library') ||
        (state.remoteCatalogs[provider.sourceId]?.libraries?.length ?? 0) > 0;

    let targetLibraryId: string | undefined;
    if (isMultiLib) {
        const chosen = options.libraryId
            ? writableLibs.find(l => l.id === options.libraryId)
            : writableLibs[0];
        if (!chosen) {
            if (options.sourceId) {
                throw new Error('No writable library is available on the selected book source');
            }
            return null;
        }
        targetLibraryId = chosen.id;
    } else {
        const hasLegacyWrite =
            provider.hasCapability('catalog.write.private') ||
            provider.hasCapability('catalog.write.public');
        if (!hasLegacyWrite) {
            if (options.sourceId) {
                throw new Error('Selected book source does not grant upload permission');
            }
            return null;
        }
    }

    const visibility: BookVisibility =
        options.visibility === 'public' && provider.hasCapability('catalog.write.public')
            ? 'public'
            : 'private';

    if (options.contentHash && provider.checkExistingHashes) {
        const existingMap = await provider
            .checkExistingHashes([options.contentHash], targetLibraryId)
            .catch(() => ({}) as Record<string, ExistingHashMatch>);
        if (existingMap[options.contentHash.toLowerCase()]) {
            await refreshSourceCatalog(provider.sourceId).catch(() => {});
            return null;
        }
    }

    const taskId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    libraryStore.setState(prev => ({
        uploadQueue: [
            ...prev.uploadQueue.slice(-6),
            {
                id: taskId,
                filename: file.name,
                sourceId: provider.sourceId,
                progress: 0,
                status: 'uploading',
            },
        ],
    }));

    try {
        const uploaded = await provider.uploadBook(file, file.name, {
            libraryId: targetLibraryId,
            visibility: targetLibraryId ? undefined : visibility,
            onProgress: pct => updateUploadTask(taskId, { progress: pct }),
        });
        updateUploadTask(taskId, { progress: 100, status: 'done' });
        await refreshSourceCatalog(provider.sourceId).catch(() => {});
        return uploaded;
    } catch (err) {
        if (err instanceof ProtocolApiError && err.status === 409) {
            updateUploadTask(taskId, { progress: 100, status: 'done' });
            await refreshSourceCatalog(provider.sourceId).catch(() => {});
            return null;
        }
        const message = err instanceof Error ? err.message : 'Upload failed';
        updateUploadTask(taskId, { status: 'error', error: message });
        throw err;
    }
}

export function clearFinishedUploads(): void {
    libraryStore.setState(prev => ({
        uploadQueue: prev.uploadQueue.filter(t => t.status === 'uploading' || t.status === 'queued'),
    }));
}

export interface ImportUploadOptions {
    uploadSourceId?: string | null;
    libraryId?: string | null;
    visibility?: BookVisibility;
    onUploadError?: (message: string) => void;
}

export async function importWebFiles(
    files: File[],
    options: ImportUploadOptions = {},
): Promise<BookMeta[]> {
    const imported: BookMeta[] = [];
    try {
        for (const file of files) {
            const meta = await importWebFile(file);
            imported.push(meta);
            if (options.uploadSourceId) {
                try {
                    const uploaded = await uploadFileToSource(file, {
                        sourceId: options.uploadSourceId,
                        libraryId: options.libraryId,
                        visibility: options.visibility,
                        contentHash: meta.contentHash,
                    });
                    const provider = providerRegistry.get(options.uploadSourceId);
                    if (
                        uploaded &&
                        provider &&
                        meta.format === 'pdf' &&
                        meta.coverBlob &&
                        !uploaded.has_cover
                    ) {
                        await provider.putBookCover(uploaded.id, meta.coverBlob, true).catch(() => {});
                    }
                } catch (err) {
                    // Local import already succeeded; upload error recorded in uploadQueue.
                    options.onUploadError?.(err instanceof Error ? err.message : 'Upload failed');
                }
            }
        }
        return imported;
    } finally {
        if (imported.length > 0) {
            await hydrateLocalLibrary();
        }
    }
}

export async function importTauriPaths(
    paths: string[],
    options: ImportUploadOptions = {},
): Promise<BookMeta[]> {
    const imported: BookMeta[] = [];
    const wantUpload = Boolean(options.uploadSourceId);
    try {
        for (const path of paths) {
            const { meta, file } = await importTauriPath(path, undefined, { buildFile: wantUpload });
            imported.push(meta);
            if (wantUpload && file && options.uploadSourceId) {
                try {
                    const uploaded = await uploadFileToSource(file, {
                        sourceId: options.uploadSourceId,
                        libraryId: options.libraryId,
                        visibility: options.visibility,
                        contentHash: meta.contentHash,
                    });
                    const provider = providerRegistry.get(options.uploadSourceId);
                    if (
                        uploaded &&
                        provider &&
                        meta.format === 'pdf' &&
                        meta.coverBlob &&
                        !uploaded.has_cover
                    ) {
                        await provider.putBookCover(uploaded.id, meta.coverBlob, true).catch(() => {});
                    }
                } catch (err) {
                    // Upload failure already surfaced in queue.
                    options.onUploadError?.(err instanceof Error ? err.message : 'Upload failed');
                }
            }
        }
        return imported;
    } finally {
        if (imported.length > 0) {
            await hydrateLocalLibrary();
        }
    }
}

export async function importUrlToLibrary(
    rawUrl: string,
    options: ImportUploadOptions = {},
): Promise<BookMeta> {
    const { meta, file } = await importBookFromUrl(rawUrl);
    if (options.uploadSourceId) {
        try {
            await uploadFileToSource(file, {
                sourceId: options.uploadSourceId,
                libraryId: options.libraryId,
                visibility: options.visibility,
                contentHash: meta.contentHash,
            });
        } catch (err) {
            // Local import succeeded.
            options.onUploadError?.(err instanceof Error ? err.message : 'Upload failed');
        }
    }
    await hydrateLocalLibrary();
    return meta;
}

const inflightBookDownloads = new Map<BookId, Promise<BookMeta>>();

export async function ensureBookCachedLocally(
    bookId: BookId,
    options?: { forceRedownload?: boolean },
): Promise<BookMeta> {
    const local = await getBookMeta(bookId);
    if (local?.hasLocalPayload && !options?.forceRedownload) {
        return local;
    }

    const existingPromise = inflightBookDownloads.get(bookId);
    if (existingPromise) {
        return existingPromise;
    }

    const state = libraryStore.getState();
    let targetSourceId: string | null = null;
    let targetCatalogBook: CatalogBook | undefined;

    for (const slice of Object.values(state.remoteCatalogs)) {
        const provider = providerRegistry.get(slice.sourceId);
        if (!provider || !provider.isAuthenticated()) continue;
        const found = slice.books.find(b => b.book_key === bookId);
        if (found) {
            targetSourceId = slice.sourceId;
            targetCatalogBook = found;
            break;
        }
    }

    if (!targetSourceId || !targetCatalogBook) {
        throw new Error('Book content is not available locally or on any connected book source');
    }

    libraryStore.setState(prev => ({
        downloadingIds: { ...prev.downloadingIds, [bookId]: 5 },
    }));

    const task = (async () => {
        try {
            const meta = await downloadRemoteBook(targetSourceId, targetCatalogBook, pct => {
                libraryStore.setState(prev => ({
                    downloadingIds: { ...prev.downloadingIds, [bookId]: pct },
                }));
            });
            await hydrateLocalLibrary();
            if (meta.format === 'pdf' && !targetCatalogBook.has_cover && meta.coverBlob) {
                await refreshSourceCatalog(targetSourceId).catch(() => {});
            }
            return meta;
        } finally {
            inflightBookDownloads.delete(bookId);
            libraryStore.setState(prev => {
                const next = { ...prev.downloadingIds };
                delete next[bookId];
                return { downloadingIds: next };
            });
        }
    })();

    inflightBookDownloads.set(bookId, task);
    return task;
}

function findPrimaryCatalogBook(
    state: LibraryState,
    bookId: BookId,
): { sourceId: string; book: CatalogBook } | undefined {
    const matches: Array<{ sourceId: string; book: CatalogBook }> = [];
    for (const slice of Object.values(state.remoteCatalogs)) {
        for (const b of slice.books) {
            if (b.book_key === bookId) {
                matches.push({ sourceId: slice.sourceId, book: b });
            }
        }
    }
    matches.sort((a, b) => {
        if (a.book.can_edit !== b.book.can_edit) return a.book.can_edit ? -1 : 1;
        return b.book.updated_at - a.book.updated_at;
    });
    return matches[0];
}

export async function updateBookMetadataAndState(
    bookId: BookId,
    patch: {
        title?: string;
        author?: string;
        description?: string;
        tags?: string[];
        readingStatus?: ReadingStatus;
        collectionIds?: string[];
    },
): Promise<void> {
    const state = libraryStore.getState();
    const existingLocal = await getBookMeta(bookId);
    const primary = findPrimaryCatalogBook(state, bookId);
    const syncedState = state.syncedBookStates[bookId];

    let wroteLocal = false;
    try {
        if (existingLocal || primary) {
            const fallback = primary
                ? {
                      contentHash: primary.book.content_hash,
                      filename: primary.book.filename,
                      title: primary.book.title,
                      author: primary.book.author,
                      description: primary.book.description,
                      format: primary.book.format,
                      size: primary.book.size,
                      pageCount: primary.book.page_count ?? undefined,
                      stateUpdatedAt: syncedState?.updated_at ?? 0,
                      stateDirty: syncedState?.pendingRestore,
                      readingStatus: syncedState?.reading_status ?? 'unread',
                      collectionIds: syncedState?.collection_ids ?? [],
                      tags: primary.book.tags,
                      addedAt: primary.book.uploaded_at,
                      lastOpenedAt: 0,
                  }
                : undefined;
            await updateLocalBookState(bookId, patch, fallback);
            wroteLocal = true;
        }

        const hasMetadataPatch =
            patch.title !== undefined ||
            patch.author !== undefined ||
            patch.description !== undefined ||
            patch.tags !== undefined;

        if (hasMetadataPatch && primary && primary.book.can_edit) {
            const provider = providerRegistry.get(primary.sourceId);
            if (provider?.isAuthenticated()) {
                await provider.patchBook(primary.book.id, {
                    title: patch.title,
                    author: patch.author,
                    description: patch.description,
                    tags: patch.tags,
                });
                await refreshSourceCatalog(primary.sourceId).catch(() => {});
            }
        }
    } finally {
        if (wroteLocal) {
            await hydrateLocalLibrary();
            notifyPendingChanged();
            notifySyncNeeded();
        }
    }
}

export async function updateBookCustomCover(
    bookId: BookId,
    coverBlob: Blob | undefined,
): Promise<void> {
    const state = libraryStore.getState();
    const existingLocal = await getBookMeta(bookId);
    const primary = findPrimaryCatalogBook(state, bookId);
    const syncedState = state.syncedBookStates[bookId];

    if (existingLocal || primary) {
        const fallback = primary
            ? {
                  contentHash: primary.book.content_hash,
                  filename: primary.book.filename,
                  title: primary.book.title,
                  author: primary.book.author,
                  description: primary.book.description,
                  format: primary.book.format,
                  size: primary.book.size,
                  pageCount: primary.book.page_count ?? undefined,
                  stateUpdatedAt: syncedState?.updated_at ?? 0,
                  stateDirty: syncedState?.pendingRestore,
                  readingStatus: syncedState?.reading_status ?? 'unread',
                  collectionIds: syncedState?.collection_ids ?? [],
                  tags: primary.book.tags,
                  addedAt: primary.book.uploaded_at,
                  lastOpenedAt: 0,
              }
            : undefined;
        await updateLocalBookState(bookId, { coverBlob }, fallback);
    }

    if (coverBlob && primary && primary.book.can_edit) {
        const provider = providerRegistry.get(primary.sourceId);
        if (provider?.isAuthenticated() && provider.putBookCover) {
            await provider.putBookCover(primary.book.id, coverBlob, false).catch(() => {});
            await refreshSourceCatalog(primary.sourceId).catch(() => {});
        }
    }

    await hydrateLocalLibrary();
}

export async function batchUpdateLibraryBooks(
    bookIds: BookId[],
    patch: {
        readingStatus?: ReadingStatus;
        addCollectionIds?: string[];
        removeCollectionIds?: string[];
    },
): Promise<void> {
    const state = libraryStore.getState();
    const unifiedMap = new Map(computeUnifiedBooks(state).map(b => [b.id, b]));

    for (const bookId of bookIds) {
        const item = unifiedMap.get(bookId);
        if (!item) continue;
        let nextCols = [...item.collectionIds];
        if (patch.removeCollectionIds?.length) {
            nextCols = nextCols.filter(id => !patch.removeCollectionIds!.includes(id));
        }
        if (patch.addCollectionIds?.length) {
            for (const cid of patch.addCollectionIds) {
                if (!nextCols.includes(cid)) nextCols.push(cid);
            }
        }
        const primary = findPrimaryCatalogBook(state, bookId);
        await updateLocalBookState(
            bookId,
            {
                ...(patch.readingStatus !== undefined ? { readingStatus: patch.readingStatus } : {}),
                ...(patch.addCollectionIds?.length || patch.removeCollectionIds?.length
                    ? { collectionIds: nextCols } : {}),
            },
            primary
                ? {
                      contentHash: primary.book.content_hash,
                      filename: primary.book.filename,
                      title: primary.book.title,
                      author: primary.book.author,
                      description: primary.book.description,
                      format: primary.book.format,
                      size: primary.book.size,
                      stateUpdatedAt: state.syncedBookStates[bookId]?.updated_at ?? 0,
                      readingStatus: item.readingStatus,
                      collectionIds: item.collectionIds,
                      tags: primary.book.tags,
                  }
                : undefined,
        );
    }

    await hydrateLocalLibrary();
    notifyPendingChanged();
    notifySyncNeeded();
}

export async function createLibraryCollection(
    name: string,
    description = '',
): Promise<CollectionRecord> {
    const clean = name.trim();
    if (!clean) throw new Error('Collection name is required');
    const now = Date.now();
    const record: CollectionRecord = {
        id: `col_${now}_${Math.random().toString(36).slice(2, 7)}`,
        name: clean,
        description: description.trim(),
        sortOrder: libraryStore.getState().collections.length,
        updatedAt: now,
        deletedAt: null,
        dirty: true,
    };

    await putCollection(record);
    await refreshCollectionsFromStorage();
    notifyPendingChanged();
    notifySyncNeeded();
    return record;
}

export async function updateLibraryCollection(
    id: string,
    patch: { name?: string; description?: string },
): Promise<void> {
    const current = libraryStore.getState().collections.find(c => c.id === id);
    if (!current) return;
    const now = Date.now();
    const updated: CollectionRecord = {
        ...current,
        name: patch.name !== undefined ? patch.name.trim() : current.name,
        description: patch.description !== undefined ? patch.description.trim() : current.description,
        updatedAt: now,
        dirty: true,
    };
    await putCollection(updated);
    await refreshCollectionsFromStorage();
    notifyPendingChanged();
    notifySyncNeeded();
}

export async function deleteLibraryCollection(id: string): Promise<void> {
    await softDeleteCollection(id);
    libraryStore.setState(prev => ({
        filters:
            prev.filters.collectionId === id
                ? { ...prev.filters, collectionId: 'all' }
                : prev.filters,
    }));
    await hydrateLocalLibrary();
    notifyPendingChanged();
    notifySyncNeeded();
}

export async function evictLocalCacheForBook(bookId: BookId): Promise<void> {
    await evictLocalBookContent(bookId);
    await hydrateLocalLibrary();
}

export async function removeBookLocalRecord(bookId: BookId): Promise<void> {
    await deleteLocalBookRecord(bookId);
    await hydrateLocalLibrary();
}

export async function deleteBookFromRemote(
    bookId: BookId,
    sourceId?: string,
    libraryId?: string,
): Promise<void> {
    const state = libraryStore.getState();
    const targets: Array<{ sourceId: string; remoteId: string }> = [];

    for (const slice of Object.values(state.remoteCatalogs)) {
        if (sourceId && slice.sourceId !== sourceId) continue;
        for (const b of slice.books) {
            if (b.book_key === bookId && b.can_delete) {
                targets.push({ sourceId: slice.sourceId, remoteId: b.id });
            }
        }
    }

    for (const target of targets) {
        const provider = providerRegistry.get(target.sourceId);
        if (!provider?.isAuthenticated()) {
            throw new Error('Book source session expired; sign in before deleting remote copy');
        }
        await provider.deleteBook(target.remoteId, libraryId);
        await refreshSourceCatalog(target.sourceId).catch(() => {});
    }

    // If no remote copies remain and there is no local cached payload, remove the orphaned local BookMeta
    // so the shelf is never left with an unopenable ghost book.
    const remainingRemote = Object.values(libraryStore.getState().remoteCatalogs).some(slice =>
        slice.books.some(b => b.book_key === bookId),
    );
    if (!remainingRemote) {
        const localMeta = await getBookMeta(bookId);
        if (localMeta && !localMeta.hasLocalPayload) {
            await deleteLocalBookRecord(bookId);
            await hydrateLocalLibrary();
        }
    }
}

export async function deleteBookEverywhere(bookId: BookId): Promise<void> {
    await deleteBookFromRemote(bookId);
    await deleteLocalBookRecord(bookId);
    await hydrateLocalLibrary();
}

export async function addRemoteBookToShelf(bookId: BookId): Promise<void> {
    const state = libraryStore.getState();
    const primary = findPrimaryCatalogBook(state, bookId);
    const existing = await getBookMeta(bookId);
    const syncedState = state.syncedBookStates[bookId];
    if (!existing && !primary) return;

    const fallback = primary
        ? {
              contentHash: primary.book.content_hash,
              filename: primary.book.filename,
              title: primary.book.title,
              author: primary.book.author,
              description: primary.book.description,
              format: primary.book.format,
              size: primary.book.size,
              pageCount: primary.book.page_count ?? undefined,
              stateUpdatedAt: syncedState?.updated_at ?? 0,
              stateDirty: syncedState?.pendingRestore,
              readingStatus: syncedState?.reading_status ?? 'unread',
              collectionIds: syncedState?.collection_ids ?? [],
              tags: primary.book.tags,
              addedAt: Date.now(),
              lastOpenedAt: 0,
              onShelf: true,
          }
        : undefined;
    await updateLocalBookState(bookId, { onShelf: true }, fallback);
    await hydrateLocalLibrary();
}

export async function removeRemoteBookFromShelf(bookId: BookId): Promise<void> {
    const state = libraryStore.getState();
    const primary = findPrimaryCatalogBook(state, bookId);
    const existing = await getBookMeta(bookId);
    if (existing?.hasLocalPayload && primary) {
        await evictLocalBookContent(bookId);
    }
    if (primary) {
        const syncedState = state.syncedBookStates[bookId];
        await updateLocalBookState(
            bookId,
            { onShelf: false },
            {
                contentHash: primary.book.content_hash,
                filename: primary.book.filename,
                title: primary.book.title,
                author: primary.book.author,
                description: primary.book.description,
                format: primary.book.format,
                size: primary.book.size,
                pageCount: primary.book.page_count ?? undefined,
                stateUpdatedAt: syncedState?.updated_at ?? 0,
                stateDirty: syncedState?.pendingRestore,
                readingStatus: syncedState?.reading_status ?? 'unread',
                collectionIds: syncedState?.collection_ids ?? [],
                tags: primary.book.tags,
                onShelf: false,
            },
        );
    } else if (existing) {
        await deleteLocalBookRecord(bookId);
    }
    await hydrateLocalLibrary();
}

export async function pushLocalBookToSource(
    bookId: BookId,
    sourceId: string,
    visibilityOrOptions:
        | BookVisibility
        | { visibility?: BookVisibility; libraryId?: string | null } = 'private',
): Promise<{ status: 'uploaded' | 'already_exists'; book?: CatalogBook | ExistingHashMatch }> {
    const opts =
        typeof visibilityOrOptions === 'string'
            ? { visibility: visibilityOrOptions }
            : visibilityOrOptions;
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.isAuthenticated()) {
        throw new Error('Target book source is not connected');
    }
    const meta = await getBookMeta(bookId);
    if (!meta || !meta.hasLocalPayload) {
        throw new Error('Book file is not cached locally');
    }

    const targetLibraryId = opts.libraryId || undefined;
    if (provider.checkExistingHashes && meta.contentHash) {
        const existingMap = await provider
            .checkExistingHashes([meta.contentHash], targetLibraryId)
            .catch(() => ({}) as Record<string, ExistingHashMatch>);
        const found = existingMap[meta.contentHash.toLowerCase()];
        if (found) {
            await refreshSourceCatalog(sourceId).catch(() => {});
            return { status: 'already_exists', book: found };
        }
    }

    const original = await getOriginalBookBytes(bookId);
    if (!original) {
        throw new Error(
            'Original file bytes are unavailable for this book. Re-import the source file to upload.',
        );
    }
    const rawCopy = new Uint8Array(original.bytes.byteLength);
    rawCopy.set(original.bytes);
    const file = new File([rawCopy], original.filename, { type: original.mime });
    const uploaded = await uploadFileToSource(file, {
        sourceId,
        libraryId: targetLibraryId,
        visibility: opts.visibility ?? 'private',
    });
    if (uploaded && meta.format === 'pdf' && meta.coverBlob && !uploaded.has_cover && provider.putBookCover) {
        await provider.putBookCover(uploaded.id, meta.coverBlob, true).catch(() => {});
    }
    if (!uploaded) {
        return { status: 'already_exists' };
    }
    return { status: 'uploaded', book: uploaded };
}
