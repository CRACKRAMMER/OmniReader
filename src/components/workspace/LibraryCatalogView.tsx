import { Button as IconButton, Card, Input } from '@crackrammer/prism-design-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useStore } from '../../stores/createStore.ts';
import {
    addRemoteBookToShelf,
    computeCatalogBooks,
    ensureBookCachedLocally,
    getWritableLibrariesForSource,
    isSourceClientWritable,
    libraryStore,
    refreshAllRemoteCatalogs,
    refreshSourceCatalog,
    removeRemoteBookFromShelf,
    setCatalogFilters,
    setLibrarySourceFilter,
    setLibrarySubFilter,
} from '../../stores/libraryStore.ts';
import { probeAllSourcesHealth, syncStore } from '../../stores/syncStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type { BookFormat, RemoteLibraryInfo, UnifiedBookItem } from '../../types/index.ts';
import { formatBytes } from '../../utils/format.ts';
import { Badge } from '../ui/Badge.tsx';
import { BookCover } from '../ui/BookCover.tsx';
import { Button } from '../ui/Button.tsx';
import {
    IconBookOpen,
    IconCheck,
    IconDownload,
    IconGrid,
    IconList,
    IconPlus,
    IconSearch,
    IconServer,
    IconSettings,
    IconSync,
} from '../ui/Icons.tsx';
import { Select } from '../ui/Select.tsx';
import { BookContextMenu } from './BookContextMenu.tsx';
import { useBookContextTrigger, type BookContextTarget } from './useBookContextTrigger.ts';

const CATALOG_PAGE_SIZE = 60;

export function LibraryCatalogView({
    onOpenBook,
    onOpenDetail,
    onOpenSettings,
    onOpenImport,
}: {
    onOpenBook: (bookId: string) => void;
    onOpenDetail: (book: UnifiedBookItem) => void;
    onOpenSettings: () => void;
    onOpenImport: (preset?: { sourceId?: string; libraryId?: string }) => void;
}) {
    const { t } = useI18n();
    const lib = useStore(libraryStore);
    const sync = useStore(syncStore);
    const enabledSources = useMemo(
        () => sync.sources.filter(s => s.enabled && s.grantedCapabilities.includes('catalog.read')),
        [sync.sources],
    );
    const hasWritable = useMemo(
        () => enabledSources.some(s => isSourceClientWritable(lib, s)),
        [enabledSources, lib],
    );

    const {
        query,
        format: formatFilter,
        visibility: visibilityFilter,
        tag: tagFilter,
        sort,
        viewMode,
    } = lib.catalogFilters;
    const [refreshing, setRefreshing] = useState(false);
    const [contextTarget, setContextTarget] = useState<BookContextTarget | null>(null);
    const { getTriggerProps } = useBookContextTrigger(setContextTarget);

    const activeSourceId =
        lib.librarySourceFilter !== 'all' &&
        enabledSources.some(s => s.id === lib.librarySourceFilter)
            ? lib.librarySourceFilter
            : 'all';

    const visibleSubLibraries = useMemo(() => {
        const list: Array<{
            key: string;
            sourceId: string;
            sourceName: string;
            library: RemoteLibraryInfo;
        }> = [];
        const sourcesToScan =
            activeSourceId === 'all'
                ? enabledSources
                : enabledSources.filter(s => s.id === activeSourceId);
        for (const src of sourcesToScan) {
            const slice = lib.remoteCatalogs[src.id];
            if (!slice?.libraries?.length) continue;
            for (const library of slice.libraries) {
                list.push({
                    key: `${src.id}::${library.id}`,
                    sourceId: src.id,
                    sourceName: src.name,
                    library,
                });
            }
        }
        return list;
    }, [activeSourceId, enabledSources, lib.remoteCatalogs]);

    const activeSubFilter =
        lib.librarySubFilter !== 'all' &&
        visibleSubLibraries.some(item => item.key === lib.librarySubFilter)
            ? lib.librarySubFilter
            : 'all';

    useEffect(() => {
        const unchecked = enabledSources.some(
            s => !sync.sourceHealth[s.id] || sync.sourceHealth[s.id].status === 'idle',
        );
        if (unchecked) {
            void probeAllSourcesHealth();
        }
    }, [enabledSources, sync.sourceHealth]);

    const catalogBooks = useMemo(
        () => computeCatalogBooks(lib, activeSourceId, activeSubFilter),
        [lib, activeSourceId, activeSubFilter],
    );

    const allTags = useMemo(() => {
        const set = new Set<string>();
        for (const b of catalogBooks) {
            for (const tag of b.tags) {
                if (tag) set.add(tag);
            }
        }
        return Array.from(set).sort((a, b) => a.localeCompare(b));
    }, [catalogBooks]);

    const effectiveTagFilter =
        tagFilter !== 'all' && allTags.includes(tagFilter) ? tagFilter : 'all';

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        const list = catalogBooks.filter(book => {
            if (formatFilter !== 'all' && book.format !== formatFilter) return false;
            if (visibilityFilter !== 'all') {
                const matchingRefs =
                    activeSourceId === 'all'
                        ? book.remoteRefs
                        : book.remoteRefs.filter(r => r.sourceId === activeSourceId);
                if (!matchingRefs.some(r => r.visibility === visibilityFilter)) return false;
            }
            if (effectiveTagFilter !== 'all' && !book.tags.includes(effectiveTagFilter)) return false;
            if (q) {
                const hay =
                    `${book.title} ${book.author} ${book.filename} ${book.tags.join(' ')}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        list.sort((a, b) => {
            if (sort === 'title') return a.title.localeCompare(b.title);
            if (sort === 'added') return b.addedAt - a.addedAt;
            if (sort === 'size') return b.size - a.size;
            return b.updatedAt - a.updatedAt;
        });
        return list;
    }, [catalogBooks, query, formatFilter, visibilityFilter, effectiveTagFilter, sort, activeSourceId]);

    const filterKey = `${activeSourceId}|${activeSubFilter}|${query}|${formatFilter}|${visibilityFilter}|${tagFilter}|${sort}|${viewMode}`;
    const [windowState, setWindowState] = useState({ key: filterKey, count: CATALOG_PAGE_SIZE });
    const visibleCount = windowState.key === filterKey ? windowState.count : CATALOG_PAGE_SIZE;
    const visibleBooks = useMemo(
        () => filtered.slice(0, visibleCount),
        [filtered, visibleCount],
    );
    const hasMore = visibleCount < filtered.length;
    const loadMoreRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        if (!hasMore) return;
        const el = loadMoreRef.current;
        if (!el || typeof IntersectionObserver === 'undefined') return;
        const observer = new IntersectionObserver(
            entries => {
                if (!entries.some(entry => entry.isIntersecting)) return;
                setWindowState(prev => ({
                    key: filterKey,
                    count: Math.min(
                        filtered.length,
                        (prev.key === filterKey ? prev.count : CATALOG_PAGE_SIZE) +
                            CATALOG_PAGE_SIZE,
                    ),
                }));
            },
            { rootMargin: '240px 0px' },
        );
        observer.observe(el);
        return () => observer.disconnect();
    }, [hasMore, filterKey, filtered.length]);

    const handleRefresh = async () => {
        setRefreshing(true);
        try {
            if (activeSourceId === 'all') {
                await Promise.all([refreshAllRemoteCatalogs(), probeAllSourcesHealth()]);
            } else {
                await refreshSourceCatalog(activeSourceId);
            }
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Refresh failed', 'error');
        } finally {
            setRefreshing(false);
        }
    };

    const handleToggleShelf = async (book: UnifiedBookItem) => {
        try {
            if (book.onShelf) {
                await removeRemoteBookFromShelf(book.id);
                pushToast(t('shelf.removedFromShelf'), 'info');
            } else {
                await addRemoteBookToShelf(book.id);
                pushToast(t('shelf.addedToShelf'), 'success');
            }
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Update failed', 'error');
        }
    };

    const handleCacheBook = async (book: UnifiedBookItem) => {
        try {
            await ensureBookCachedLocally(book.id);
            pushToast(t('library.cached'), 'success');
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Download failed', 'error');
        }
    };

    const totalAllCatalogCount = useMemo(
        () => computeCatalogBooks(lib, 'all').length,
        [lib],
    );

    return (
        <div className="flex flex-col gap-5" data-testid="library-catalog-view">
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                    <h1
                        className="text-2xl font-bold tracking-tight text-[var(--text-primary)] m-0 truncate"
                        style={{ fontFamily: 'var(--font-serif)' }}
                    >
                        {t('library.title')}
                    </h1>
                    <Badge>{filtered.length}</Badge>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <Button
                        size="sm"
                        variant="secondary"
                        disabled={refreshing || lib.loading}
                        onClick={() => void handleRefresh()}
                        data-testid="library-refresh-btn"
                        className="whitespace-nowrap"
                    >
                        <IconSync
                            size={14}
                            className={refreshing || lib.loading ? 'animate-spin' : ''}
                        />
                        {t('library.refreshCatalog')}
                    </Button>
                    <Button
                        size="sm"
                        variant="secondary"
                        onClick={onOpenSettings}
                        data-testid="library-manage-sources-btn"
                        className="whitespace-nowrap"
                    >
                        <IconSettings size={14} />
                        {t('library.manageSources')}
                    </Button>
                    {hasWritable ? (
                        <Button
                            size="sm"
                            variant="primary"
                            onClick={() => {
                                const selectedSub =
                                    activeSubFilter !== 'all'
                                        ? visibleSubLibraries.find(item => item.key === activeSubFilter)
                                        : undefined;
                                if (selectedSub?.library.can_upload) {
                                    onOpenImport({
                                        sourceId: selectedSub.sourceId,
                                        libraryId: selectedSub.library.id,
                                    });
                                    return;
                                }
                                const activeSrc =
                                    activeSourceId !== 'all'
                                        ? enabledSources.find(s => s.id === activeSourceId)
                                        : undefined;
                                if (activeSrc && isSourceClientWritable(lib, activeSrc)) {
                                    const firstWritable = getWritableLibrariesForSource(
                                        lib,
                                        activeSrc.id,
                                    )[0];
                                    onOpenImport({
                                        sourceId: activeSrc.id,
                                        libraryId: firstWritable?.id,
                                    });
                                    return;
                                }
                                onOpenImport();
                            }}
                            data-testid="library-upload-btn"
                            className="whitespace-nowrap"
                        >
                            <IconPlus size={14} />
                            {t('library.uploadToSource')}
                        </Button>
                    ) : null}
                </div>
            </div>

            {/* Linked Source (Directory) & Sub-Library (Subdirectory) Dropdowns */}
            <Card
                data-testid="library-directory-selectors"
                className="grid grid-cols-2 gap-2.5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 shadow-[var(--shadow-card)]"
            >
                <div className="flex flex-col gap-1 min-w-0">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] px-0.5 truncate">
                        <IconServer size={12} className="shrink-0" />
                        <span className="truncate">{t('library.sourceSelectLabel')}</span>
                    </span>
                    <Select<string>
                        value={activeSourceId}
                        onChange={val => setLibrarySourceFilter(val)}
                        ariaLabel={t('library.sourceSelectLabel')}
                        testId="library-source-select"
                        className="w-full"
                        options={[
                            {
                                value: 'all',
                                label: `${t('library.allSources')} (${totalAllCatalogCount})`,
                            },
                            ...enabledSources.map(src => {
                                const slice = lib.remoteCatalogs[src.id];
                                const health = sync.sourceHealth[src.id];
                                const statusDesc = src.sessionExpired
                                    ? t('settings.sessionExpired')
                                    : health?.status === 'online' && health.latencyMs
                                      ? t('settings.healthOnline', { ms: health.latencyMs })
                                      : health?.status === 'offline'
                                        ? t('settings.healthOffline')
                                        : undefined;
                                return {
                                    value: src.id,
                                    label: `${src.name} (${slice?.books.length ?? 0})`,
                                    description: statusDesc,
                                };
                            }),
                        ]}
                    />
                </div>

                <div className="flex flex-col gap-1 min-w-0">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] px-0.5 truncate">
                        <IconBookOpen size={12} className="shrink-0" />
                        <span className="truncate">{t('library.subdirSelectLabel')}</span>
                    </span>
                    <Select<string>
                        value={activeSubFilter}
                        onChange={val => setLibrarySubFilter(val)}
                        ariaLabel={t('library.subdirSelectLabel')}
                        testId="library-subdir-select"
                        disabled={visibleSubLibraries.length === 0}
                        placeholder={t('library.allLibraries')}
                        className="w-full"
                        options={[
                            {
                                value: 'all',
                                label:
                                    visibleSubLibraries.length > 0
                                        ? `${t('library.allLibraries')} (${visibleSubLibraries.length})`
                                        : t('library.allLibraries'),
                                description:
                                    visibleSubLibraries.length === 0
                                        ? t('library.noSubLibraries')
                                        : undefined,
                            },
                            ...visibleSubLibraries.map(item => {
                                const visLabel =
                                    item.library.visibility === 'public'
                                        ? t('library.publicBadge')
                                        : t('library.privateBadge');
                                const descParts: string[] = [visLabel];
                                if (item.library.can_upload) {
                                    descParts.push(t('library.writableBadge'));
                                }
                                if (activeSourceId === 'all' && enabledSources.length > 1) {
                                    descParts.push(item.sourceName);
                                }
                                if (item.library.description) {
                                    descParts.push(item.library.description);
                                }
                                return {
                                    value: item.key,
                                    label: `${item.library.name} (${item.library.book_count})`,
                                    description: descParts.join(' · '),
                                };
                            }),
                        ]}
                    />
                </div>
            </Card>

            {/* Filter Toolbar */}
            <Card className="flex flex-wrap items-center gap-2 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3.5 shadow-[var(--shadow-card)]">
                <div className="relative flex-1 min-w-[180px] w-full sm:w-auto">
                    <IconSearch
                        size={15}
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                    />
                    <Input
                        type="search"
                        nativeAppearance
                        value={query}
                        onChange={e => setCatalogFilters({ query: e.target.value })}
                        placeholder={t('shelf.searchPlaceholder')}
                        data-testid="library-search-input"
                        className="w-full h-9 pl-9 pr-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] focus:border-[var(--accent)]"
                    />
                </div>

                <Select<'all' | 'public' | 'private'>
                    value={visibilityFilter}
                    onChange={visibility => setCatalogFilters({ visibility })}
                    ariaLabel={t('library.visAll')}
                    testId="library-visibility-filter"
                    size="sm"
                    options={[
                        { value: 'all', label: t('library.visAll') },
                        { value: 'public', label: t('shelf.badgePublic') },
                        { value: 'private', label: t('shelf.badgePrivate') },
                    ]}
                />

                <Select<BookFormat | 'all'>
                    value={formatFilter}
                    onChange={format => setCatalogFilters({ format })}
                    ariaLabel={t('format.all')}
                    testId="library-format-filter"
                    size="sm"
                    options={[
                        { value: 'all', label: t('format.all') },
                        { value: 'txt', label: 'TXT' },
                        { value: 'md', label: 'Markdown' },
                        { value: 'epub', label: 'EPUB' },
                        { value: 'pdf', label: 'PDF' },
                    ]}
                />

                {allTags.length > 0 ? (
                    <Select<string>
                        value={effectiveTagFilter}
                        onChange={tag => setCatalogFilters({ tag })}
                        ariaLabel="Tag"
                        testId="library-tag-filter"
                        size="sm"
                        options={[
                            { value: 'all', label: t('common.all') },
                            ...allTags.map(tag => ({ value: tag, label: `#${tag}` })),
                        ]}
                    />
                ) : null}

                <Select<'recent' | 'title' | 'added' | 'size'>
                    value={sort}
                    onChange={nextSort => setCatalogFilters({ sort: nextSort })}
                    ariaLabel="Sort"
                    testId="library-sort-filter"
                    size="sm"
                    options={[
                        { value: 'recent', label: t('shelf.sortRecent') },
                        { value: 'title', label: t('shelf.sortTitle') },
                        { value: 'added', label: t('shelf.sortAdded') },
                        { value: 'size', label: t('shelf.sortSize') },
                    ]}
                />

                <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                    <IconButton
                        iconOnly
                        icon={<IconGrid size={15} />}
                        onClick={() => setCatalogFilters({ viewMode: 'grid' })}
                        aria-label="Grid view"
                        className={`p-1.5 rounded-md cursor-pointer ${
                            viewMode === 'grid'
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                                : 'text-[var(--text-muted)]'
                        }`}
                    />
                    <IconButton
                        iconOnly
                        icon={<IconList size={15} />}
                        onClick={() => setCatalogFilters({ viewMode: 'list' })}
                        aria-label="List view"
                        className={`p-1.5 rounded-md cursor-pointer ${
                            viewMode === 'list'
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                                : 'text-[var(--text-muted)]'
                        }`}
                    />
                </div>
            </Card>

            {/* Catalog Items */}
            {filtered.length === 0 ? (
                <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)]">
                    {t('library.empty')}
                </div>
            ) : viewMode === 'grid' ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                    {visibleBooks.map(book => {
                        const dlPct = lib.downloadingIds[book.id];
                        const primaryRef =
                            activeSourceId !== 'all'
                                ? book.remoteRefs.find(r => r.sourceId === activeSourceId) ??
                                  book.primaryRemoteRef
                                : book.primaryRemoteRef;
                        return (
                            <article
                                key={book.id}
                                data-testid={`library-book-${book.id}`}
                                {...getTriggerProps(book)}
                                className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-3 shadow-[var(--shadow-card)] hover:border-[var(--border-strong)] transition-colors"
                            >
                                <div className="flex gap-3 min-w-0">
                                    <button
                                        type="button"
                                        onClick={() => onOpenBook(book.id)}
                                        className="w-20 shrink-0 text-left cursor-pointer relative"
                                    >
                                        <BookCover
                                            id={book.id}
                                            remoteRef={primaryRef}
                                            title={book.title}
                                            author={book.author}
                                            format={book.format}
                                            localCoverBlob={book.localCoverBlob}
                                            hasLocalCover={book.hasLocalCover}
                                            hasRemoteCover={book.hasRemoteCover}
                                            updatedAt={book.updatedAt}
                                            compact
                                        />
                                        {dlPct !== undefined ? (
                                            <div className="absolute inset-0 rounded-xl bg-black/55 flex items-center justify-center text-xs font-semibold text-white">
                                                {dlPct}%
                                            </div>
                                        ) : null}
                                    </button>
                                    <div className="min-w-0 flex-1 flex flex-col gap-1">
                                        <div className="flex items-start justify-between gap-1">
                                            <button
                                                type="button"
                                                onClick={() => onOpenBook(book.id)}
                                                className="text-sm font-semibold text-[var(--text-primary)] line-clamp-2 text-left hover:text-[var(--accent)] cursor-pointer"
                                            >
                                                {book.title}
                                            </button>
                                            <Button
                                                variant="plain"
                                                onClick={() => onOpenDetail(book)}
                                                aria-label={t('detail.title')}
                                                data-testid={`library-detail-${book.id}`}
                                                className="px-1.5 py-0.5 rounded text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                                            >
                                                ···
                                            </Button>
                                        </div>
                                        <div className="text-xs text-[var(--text-muted)] truncate">
                                            {book.author || book.filename}
                                        </div>
                                        <div className="flex flex-wrap gap-1 mt-1">
                                            <Badge>{book.format.toUpperCase()}</Badge>
                                            <Badge>{formatBytes(book.size)}</Badge>
                                            {primaryRef ? (
                                                <Badge
                                                    tone={
                                                        primaryRef.visibility === 'public'
                                                            ? 'neutral'
                                                            : 'accent'
                                                    }
                                                >
                                                    {primaryRef.sourceName} ·{' '}
                                                    {primaryRef.visibility === 'public'
                                                        ? t('shelf.badgePublic')
                                                        : t('shelf.badgePrivate')}
                                                </Badge>
                                            ) : null}
                                        </div>
                                    </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[var(--border-subtle)] mt-auto">
                                    <Button
                                        size="sm"
                                        variant={book.onShelf ? 'secondary' : 'primary'}
                                        onClick={() => void handleToggleShelf(book)}
                                        data-testid={`library-add-shelf-${book.id}`}
                                        className="flex-1 min-w-0 whitespace-nowrap"
                                    >
                                        {book.onShelf ? (
                                            <IconCheck size={13} />
                                        ) : (
                                            <IconPlus size={13} />
                                        )}
                                        <span className="truncate">
                                            {book.onShelf
                                                ? t('library.inShelf')
                                                : t('library.addToShelf')}
                                        </span>
                                    </Button>

                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        disabled={book.hasLocalPayload || dlPct !== undefined}
                                        onClick={() => void handleCacheBook(book)}
                                        data-testid={`library-cache-${book.id}`}
                                        className="whitespace-nowrap"
                                    >
                                        <IconDownload size={13} />
                                        {dlPct !== undefined
                                            ? `${dlPct}%`
                                            : book.hasLocalPayload
                                              ? t('library.cached')
                                              : t('library.downloadCache')}
                                    </Button>

                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={() => onOpenBook(book.id)}
                                        data-testid={`library-read-${book.id}`}
                                        className="whitespace-nowrap"
                                    >
                                        <IconBookOpen size={13} />
                                        {t('library.readNow')}
                                    </Button>
                                </div>
                            </article>
                        );
                    })}
                </div>
            ) : (
                <Card className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)] overflow-hidden shadow-[var(--shadow-card)]">
                    {visibleBooks.map(book => {
                        const dlPct = lib.downloadingIds[book.id];
                        const primaryRef = book.primaryRemoteRef;
                        return (
                            <div
                                key={book.id}
                                data-testid={`library-row-${book.id}`}
                                {...getTriggerProps(book)}
                                className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 px-4 py-3 hover:bg-[var(--bg-elevated)]/40 transition-colors"
                            >
                                <button
                                    type="button"
                                    onClick={() => onOpenBook(book.id)}
                                    className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer group"
                                >
                                    <Badge>{book.format.toUpperCase()}</Badge>
                                    <div className="min-w-0 flex-1">
                                        <span className="block text-sm font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)] truncate">
                                            {book.title}
                                        </span>
                                        <span className="block text-xs text-[var(--text-muted)] truncate">
                                            {book.author || book.filename} · {formatBytes(book.size)}
                                            {primaryRef ? ` · ${primaryRef.sourceName}` : ''}
                                        </span>
                                    </div>
                                </button>
                                <div className="flex items-center gap-1.5 shrink-0">
                                    <Button
                                        size="sm"
                                        variant={book.onShelf ? 'secondary' : 'primary'}
                                        onClick={() => void handleToggleShelf(book)}
                                        className="whitespace-nowrap"
                                    >
                                        {book.onShelf
                                            ? t('library.inShelf')
                                            : t('library.addToShelf')}
                                    </Button>
                                    {!book.hasLocalPayload ? (
                                        <Button
                                            size="sm"
                                            variant="secondary"
                                            disabled={dlPct !== undefined}
                                            onClick={() => void handleCacheBook(book)}
                                            className="whitespace-nowrap"
                                        >
                                            {dlPct !== undefined
                                                ? `${dlPct}%`
                                                : t('library.downloadCache')}
                                        </Button>
                                    ) : null}
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={() => onOpenBook(book.id)}
                                        className="whitespace-nowrap"
                                    >
                                        {t('library.readNow')}
                                    </Button>
                                    <Button
                                        variant="plain"
                                        onClick={() => onOpenDetail(book)}
                                        aria-label={t('detail.title')}
                                        data-testid={`library-row-detail-${book.id}`}
                                        className="px-1.5 py-0.5 rounded text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                                    >
                                        ···
                                    </Button>
                                </div>
                            </div>
                        );
                    })}
                </Card>
            )}

            {hasMore ? (
                <div ref={loadMoreRef} className="flex justify-center py-3">
                    <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                            setWindowState(prev => ({
                                key: filterKey,
                                count: Math.min(
                                    filtered.length,
                                    (prev.key === filterKey ? prev.count : CATALOG_PAGE_SIZE) +
                                        CATALOG_PAGE_SIZE,
                                ),
                            }))
                        }
                    >
                        {t('common.loading')} ({visibleBooks.length}/{filtered.length})
                    </Button>
                </div>
            ) : null}

            <BookContextMenu
                target={contextTarget}
                onClose={() => setContextTarget(null)}
                onOpenBook={onOpenBook}
                onOpenDetail={onOpenDetail}
            />
        </div>
    );
}
