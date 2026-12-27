import type {
    BookFormat,
    BookId,
    BookMeta,
    BookSourceConfig,
    BookVisibility,
    CatalogBook,
    CollectionRecord,
    HighlightColor,
    ReadingProgressRecord,
    ReadingStatus,
    RemoteLibraryInfo,
    RemoteSourceRef,
    UnifiedBookItem,
    UploadTask,
    WorkspaceTab,
} from '../types/index.ts';
import { bookStateTime, type StoredBookState } from '../storage/bookState.ts';
import type { OblpV1Provider } from '../providers/oblp/oblpProvider.ts';
import { providerRegistry } from '../providers/registry.ts';
import { ProtocolApiError, type ExistingHashMatch } from '../providers/types.ts';
import {
    deleteLocalBookRecord,
    evictLocalBookContent,
    getBookMeta,
    getOriginalBookBytes,
    listCollections,
    listReadingProgress,
    loadLocalLibrarySnapshot,
    putCollection,
    setCatalogVersion,
    softDeleteCollection,
    updateLocalBookState,
} from '../storage/repositories.ts';
import { invalidateLocalCoverUrlCache } from '../components/ui/coverUrlCache.ts';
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

export interface CatalogFilters {
    query: string;
    format: BookFormat | 'all';
    visibility: 'all' | 'public' | 'private';
    tag: string;
    sort: 'recent' | 'title' | 'added' | 'size';
    viewMode: 'grid' | 'list';
}

export interface NotesFilters {
    query: string;
    bookFilter: string;
    kindFilter: 'all' | 'bookmark' | 'highlight';
    colorFilter: HighlightColor | 'all';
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
    catalogFilters: CatalogFilters;
    notesFilters: NotesFilters;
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

const DEFAULT_CATALOG_FILTERS: CatalogFilters = {
    query: '',
    format: 'all',
    visibility: 'all',
    tag: 'all',
    sort: 'recent',
    viewMode: 'grid',
};

const DEFAULT_NOTES_FILTERS: NotesFilters = {
    query: '',
    bookFilter: 'all',
    kindFilter: 'all',
    colorFilter: 'all',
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
    catalogFilters: DEFAULT_CATALOG_FILTERS,
    notesFilters: DEFAULT_NOTES_FILTERS,
});

onBackgroundPdfCoverReady((bookId, coverBlob, pageCount) => {
    invalidateLocalCoverUrlCache(bookId);
    libraryStore.setState(prev => {
        const idx = prev.localMetas.findIndex(m => m.id === bookId);
        if (idx < 0) return prev;
        const nextMetas = [...prev.localMetas];
        nextMetas[idx] = {
            ...nextMetas[idx],
            hasLocalCover: true,
            coverBlob: nextMetas[idx].coverBlob ?? coverBlob,
            pageCount: nextMetas[idx].pageCount ?? pageCount,
        };
        return { localMetas: nextMetas };
    });
});

function remoteReference(slice: RemoteCatalogSlice, book: CatalogBook): RemoteSourceRef {
    return {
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
    };
}

function compareRemoteRefs(a: RemoteSourceRef, b: RemoteSourceRef): number {
    if (a.canEdit !== b.canEdit) return a.canEdit ? -1 : 1;
    if (a.visibility !== b.visibility) return a.visibility === 'private' ? -1 : 1;
    return b.updatedAt - a.updatedAt;
}

function pickPrimaryRemoteRef(refs: RemoteSourceRef[]): RemoteSourceRef | undefined {
    return [...refs].sort(compareRemoteRefs)[0];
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
                ref: remoteReference(slice, book),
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
            hasLocalCover: Boolean(local?.hasLocalCover || local?.coverBlob),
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
    const { localMetas, progressList, collections, syncedBookStates } =
        await loadLocalLibrarySnapshot();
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

const catalogRequests = new Map<string, symbol>();

export function removeRemoteCatalog(sourceId: string): void {
    catalogRequests.delete(sourceId);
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

    const revision = providerRegistry.revision;
    const request = Symbol();
    catalogRequests.set(sourceId, request);
    const current = () => catalogRequests.get(sourceId) === request &&
        providerRegistry.get(sourceId) === provider && provider.isAuthenticated();
    try {
        const [res, libraries] = await Promise.all([
            provider.listAllBooks(),
            provider.listLibraries ? provider.listLibraries().catch(() => []) : Promise.resolve([]),
        ]);
        if (!current()) return;
        await setCatalogVersion(sourceId, res.catalog_version, revision);
        if (!current()) return;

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
    } finally {
        if (catalogRequests.get(sourceId) === request) catalogRequests.delete(sourceId);
    }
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

export function setCatalogFilters(patch: Partial<CatalogFilters>): void {
    libraryStore.setState(prev => ({
        catalogFilters: { ...prev.catalogFilters, ...patch },
    }));
}

export function setNotesFilters(patch: Partial<NotesFilters>): void {
    libraryStore.setState(prev => ({
        notesFilters: { ...prev.notesFilters, ...patch },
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

function requireUploadTarget(id: string, expected: OblpV1Provider | null | undefined): OblpV1Provider {
    if (!expected || providerRegistry.get(id) !== expected || !expected.isAuthenticated()) {
        throw new Error('Upload target changed. Choose the book source again.');
    }
    return expected;
}

export async function uploadFileToSource(
    file: File,
    options: {
        sourceId?: string | null;
        libraryId?: string | null;
        visibility?: BookVisibility;
        contentHash?: string;
        expectedProvider?: OblpV1Provider | null;
    } = {},
): Promise<CatalogBook | null> {
    const state = libraryStore.getState();
    const provider = options.sourceId
        ? requireUploadTarget(options.sourceId, options.expectedProvider === undefined
            ? providerRegistry.get(options.sourceId) : options.expectedProvider)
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
        requireUploadTarget(provider.sourceId, provider);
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
        requireUploadTarget(provider.sourceId, provider);
        const uploaded = await provider.uploadBook(file, file.name, {
            libraryId: targetLibraryId,
            visibility: targetLibraryId ? undefined : visibility,
            onProgress: pct => updateUploadTask(taskId, { progress: pct }),
        });
        requireUploadTarget(provider.sourceId, provider);
        updateUploadTask(taskId, { progress: 100, status: 'done' });
        if (/\.pdf$/i.test(file.name) && !uploaded.has_cover && provider.putBookCover) {
            // Never forward an unrelated source's cached or manually selected cover.
            try {
                const { generatePdfCoverBlob } = await import('../services/pdfCover.ts');
                const generated = await generatePdfCoverBlob(new Uint8Array(await file.arrayBuffer()));
                if (generated && providerRegistry.get(provider.sourceId) === provider && provider.isAuthenticated()) {
                    await provider.putBookCover(uploaded.id, generated.blob, true);
                }
            } catch {
                // The original book has been uploaded successfully. A cover is optional.
            }
        }
        if (providerRegistry.get(provider.sourceId) === provider) {
            await refreshSourceCatalog(provider.sourceId).catch(() => {});
        }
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
    uploadProvider?: OblpV1Provider | null;
    uploadSourceId?: string | null;
    libraryId?: string | null;
    visibility?: BookVisibility;
    onUploadError?: (message: string) => void;
    onProgress?: (done: number, total: number) => void;
    onDuplicateCount?: (count: number) => void;
}

function captureUploadProvider(options: ImportUploadOptions): OblpV1Provider | null {
    if (options.uploadProvider !== undefined) return options.uploadProvider;
    return options.uploadSourceId ? providerRegistry.get(options.uploadSourceId) ?? null : null;
}

export async function importWebFiles(
    files: File[],
    options: ImportUploadOptions = {},
): Promise<BookMeta[]> {
    const expectedProvider = captureUploadProvider(options);
    const imported: BookMeta[] = [];
    const existingLocalIds = new Set(
        libraryStore
            .getState()
            .localMetas.filter(m => m.hasLocalPayload)
            .map(m => m.id),
    );
    let duplicateCount = 0;
    try {
        options.onProgress?.(0, files.length);
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const meta = await importWebFile(file);
            if (existingLocalIds.has(meta.id)) {
                duplicateCount += 1;
            } else {
                existingLocalIds.add(meta.id);
            }
            imported.push(meta);
            options.onProgress?.(i + 1, files.length);
            if (options.uploadSourceId) {
                try {
                    await uploadFileToSource(file, {
                        sourceId: options.uploadSourceId,
                        expectedProvider,
                        libraryId: options.libraryId,
                        visibility: options.visibility,
                        contentHash: meta.contentHash,
                    });
                } catch (err) {
                    // Local import already succeeded; upload error recorded in uploadQueue.
                    options.onUploadError?.(err instanceof Error ? err.message : 'Upload failed');
                }
            }
        }
        if (duplicateCount > 0) {
            options.onDuplicateCount?.(duplicateCount);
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
    const expectedProvider = captureUploadProvider(options);
    const imported: BookMeta[] = [];
    const wantUpload = Boolean(options.uploadSourceId);
    const existingLocalIds = new Set(
        libraryStore
            .getState()
            .localMetas.filter(m => m.hasLocalPayload)
            .map(m => m.id),
    );
    let duplicateCount = 0;
    try {
        options.onProgress?.(0, paths.length);
        for (let i = 0; i < paths.length; i++) {
            const path = paths[i];
            const { meta, file } = await importTauriPath(path, undefined, { buildFile: wantUpload });
            if (existingLocalIds.has(meta.id)) {
                duplicateCount += 1;
            } else {
                existingLocalIds.add(meta.id);
            }
            imported.push(meta);
            options.onProgress?.(i + 1, paths.length);
            if (wantUpload && file && options.uploadSourceId) {
                try {
                    await uploadFileToSource(file, {
                        sourceId: options.uploadSourceId,
                        expectedProvider,
                        libraryId: options.libraryId,
                        visibility: options.visibility,
                        contentHash: meta.contentHash,
                    });
                } catch (err) {
                    // Upload failure already surfaced in queue.
                    options.onUploadError?.(err instanceof Error ? err.message : 'Upload failed');
                }
            }
        }
        if (duplicateCount > 0) {
            options.onDuplicateCount?.(duplicateCount);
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
    const expectedProvider = captureUploadProvider(options);
    const { meta, file } = await importBookFromUrl(rawUrl);
    if (options.uploadSourceId) {
        try {
            await uploadFileToSource(file, {
                sourceId: options.uploadSourceId,
                expectedProvider,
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
            if (meta.format === 'pdf' && !targetCatalogBook.has_cover && (meta.hasLocalCover || meta.coverBlob)) {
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

export function findPrimaryCatalogBook(
    state: LibraryState,
    bookId: BookId,
): { sourceId: string; book: CatalogBook } | undefined {
    const matches = Object.values(state.remoteCatalogs).flatMap(slice =>
        slice.books.filter(b => b.book_key === bookId)
            .map(book => ({ sourceId: slice.sourceId, book, ref: remoteReference(slice, book) })),
    );
    return matches.sort((a, b) => compareRemoteRefs(a.ref, b.ref))[0];
}

export function bookEditTarget(ref?: RemoteSourceRef) {
    return ref?.canEdit ? {
        sourceId: ref.sourceId,
        remoteId: ref.remoteId,
        provider: providerRegistry.get(ref.sourceId),
    } : null;
}

type BookEditTarget = ReturnType<typeof bookEditTarget>;

function checkBookEditTarget(bookId: BookId, expected: BookEditTarget): void {
    const current = findPrimaryCatalogBook(libraryStore.getState(), bookId);
    if (expected
        ? !current?.book.can_edit || current.sourceId !== expected.sourceId ||
            current.book.id !== expected.remoteId || !expected.provider?.isAuthenticated() ||
            providerRegistry.get(expected.sourceId) !== expected.provider
        : current?.book.can_edit) {
        throw new Error('The book source changed. Reopen the book details before saving.');
    }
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
    expectedTarget?: BookEditTarget,
): Promise<void> {
    const state = libraryStore.getState();
    const primary = findPrimaryCatalogBook(state, bookId);
    const target = expectedTarget === undefined && primary?.book.can_edit
        ? { sourceId: primary.sourceId, remoteId: primary.book.id, provider: providerRegistry.get(primary.sourceId) }
        : expectedTarget ?? null;
    const existingLocal = await getBookMeta(bookId);
    checkBookEditTarget(bookId, target);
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

        const metadata = {
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.author !== undefined ? { author: patch.author } : {}),
            ...(patch.description !== undefined ? { description: patch.description } : {}),
            ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        };
        if (Object.keys(metadata).length && target?.provider) {
            checkBookEditTarget(bookId, target);
            await target.provider.patchBook(target.remoteId, metadata);
            await refreshSourceCatalog(target.sourceId).catch(() => {});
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
    expectedTarget?: BookEditTarget,
): Promise<void> {
    const state = libraryStore.getState();
    const primary = findPrimaryCatalogBook(state, bookId);
    const target = expectedTarget === undefined && primary?.book.can_edit
        ? { sourceId: primary.sourceId, remoteId: primary.book.id, provider: providerRegistry.get(primary.sourceId) }
        : expectedTarget ?? null;
    const existingLocal = await getBookMeta(bookId);
    checkBookEditTarget(bookId, target);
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
        invalidateLocalCoverUrlCache(bookId);
    }

    if (coverBlob && target?.provider?.putBookCover) {
        checkBookEditTarget(bookId, target);
        await target.provider.putBookCover(target.remoteId, coverBlob, false);
        await refreshSourceCatalog(target.sourceId).catch(() => {});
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
    invalidateLocalCoverUrlCache(bookId);
    await hydrateLocalLibrary();
}

export async function batchDeleteLocalBooks(bookIds: BookId[]): Promise<number> {
    if (bookIds.length === 0) return 0;
    let deleted = 0;
    for (const bookId of bookIds) {
        await deleteLocalBookRecord(bookId);
        invalidateLocalCoverUrlCache(bookId);
        deleted += 1;
    }
    await hydrateLocalLibrary();
    return deleted;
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
            invalidateLocalCoverUrlCache(bookId);
            await hydrateLocalLibrary();
        }
    }
}

export async function deleteBookEverywhere(bookId: BookId): Promise<void> {
    await deleteBookFromRemote(bookId);
    await deleteLocalBookRecord(bookId);
    invalidateLocalCoverUrlCache(bookId);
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
        invalidateLocalCoverUrlCache(bookId);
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
        requireUploadTarget(sourceId, provider);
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
        expectedProvider: provider,
        libraryId: targetLibraryId,
        visibility: opts.visibility ?? 'private',
    });
    if (!uploaded) {
        return { status: 'already_exists' };
    }
    return { status: 'uploaded', book: uploaded };
}
