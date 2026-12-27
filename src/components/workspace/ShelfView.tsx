import { Button as IconButton, Card, Input } from '@crackrammer/prism-design-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useStore } from '../../stores/createStore.ts';
import {
    batchDeleteLocalBooks,
    batchUpdateLibraryBooks,
    computeShelfBooks,
    deleteLibraryCollection,
    evictLocalCacheForBook,
    libraryStore,
    selectFilteredBooks,
    setActiveWorkspaceTab,
    setLibraryFilters,
} from '../../stores/libraryStore.ts';
import { readerStore, updateReaderPreferences } from '../../stores/readerStore.ts';
import { syncStore } from '../../stores/syncStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type {
    BookFormat,
    CollectionRecord,
    ReadingStatus,
    ShelfColumns,
    UnifiedBookItem,
} from '../../types/index.ts';
import { getShelfGridClass } from '../../utils/format.ts';
import { Badge } from '../ui/Badge.tsx';
import { BookCover } from '../ui/BookCover.tsx';
import { Button } from '../ui/Button.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Select } from '../ui/Select.tsx';
import { BookContextMenu } from './BookContextMenu.tsx';
import { useBookContextTrigger, type BookContextTarget } from './useBookContextTrigger.ts';
import {
    IconCheck,
    IconFolder,
    IconGrid,
    IconList,
    IconPlus,
    IconSearch,
    IconTrash,
} from '../ui/Icons.tsx';

const SHELF_PAGE_SIZE = 60;

export function ShelfView({
    onOpenBook,
    onOpenDetail,
    onOpenImport,
    onOpenCollectionModal,
}: {
    onOpenBook: (bookId: string) => void;
    onOpenDetail: (book: UnifiedBookItem) => void;
    onOpenImport: () => void;
    onOpenCollectionModal: (editing: CollectionRecord | null) => void;
}) {
    const { t } = useI18n();
    const lib = useStore(libraryStore);
    const { preferences } = useStore(readerStore);
    const sync = useStore(syncStore);
    const { sources } = sync;
    const { filters, collections, downloadingIds } = lib;
    const shelfColumns: ShelfColumns = preferences.shelfColumns ?? 3;

    const [selectMode, setSelectMode] = useState(false);
    const [deleteCollectionTarget, setDeleteCollectionTarget] =
        useState<CollectionRecord | null>(null);
    const [confirmEvictOpen, setConfirmEvictOpen] = useState(false);
    const [confirmDeleteLocalOpen, setConfirmDeleteLocalOpen] = useState(false);
    const [contextTarget, setContextTarget] = useState<BookContextTarget | null>(null);
    const { getTriggerProps } = useBookContextTrigger(setContextTarget);

    const unified = useMemo(() => computeShelfBooks(lib), [lib]);
    const filtered = useMemo(() => selectFilteredBooks(unified, filters), [unified, filters]);
    const hasBackendSources = sources.some(s => s.enabled);

    const filterKey = `${JSON.stringify(filters)}`;
    const [selection, setSelection] = useState<{ key: string; ids: string[] }>({ key: filterKey, ids: [] });
    if (selection.key !== filterKey) setSelection({ key: filterKey, ids: [] });
    const setSelectedIds = (ids: string[]) => setSelection({ key: filterKey, ids });
    const selectedBooks = useMemo(() => {
        if (selection.key !== filterKey || !selection.ids.length) return [];
        const ids = new Set(selection.ids);
        return filtered.filter(book => ids.has(book.id));
    }, [filtered, filterKey, selection]);
    const selectedIds = selectedBooks.map(book => book.id);
    const selectedSet = new Set(selectedIds);
    const [windowState, setWindowState] = useState({ key: filterKey, count: SHELF_PAGE_SIZE });
    const visibleCount = windowState.key === filterKey ? windowState.count : SHELF_PAGE_SIZE;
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
                        (prev.key === filterKey ? prev.count : SHELF_PAGE_SIZE) + SHELF_PAGE_SIZE,
                    ),
                }));
            },
            { rootMargin: '240px 0px' },
        );
        observer.observe(el);
        return () => observer.disconnect();
    }, [hasMore, filterKey, filtered.length]);

    const activeCollection = useMemo(
        () => collections.find(c => c.id === filters.collectionId) ?? null,
        [collections, filters.collectionId],
    );

    const toggleSelect = (id: string) => {
        setSelectedIds(selectedSet.has(id) ? selectedIds.filter(item => item !== id) : [...selectedIds, id]);
    };

    const handleBatchStatus = async (readingStatus: ReadingStatus) => {
        if (!selectedIds.length) return;
        await batchUpdateLibraryBooks(selectedIds, { readingStatus });
        pushToast(t('common.save'), 'success');
        setSelectedIds([]);
        setSelectMode(false);
    };

    const evictableSelectedIds = useMemo(
        () => selectedBooks.filter(b => b.hasRemoteCopy && b.hasLocalPayload).map(b => b.id),
        [selectedBooks],
    );

    const deletableLocalSelectedIds = useMemo(
        () => selectedBooks.filter(b => !b.hasRemoteCopy).map(b => b.id),
        [selectedBooks],
    );

    const handleBatchAddCollection = async (collectionId: string) => {
        if (!collectionId || !selectedIds.length) return;
        await batchUpdateLibraryBooks(selectedIds, { addCollectionIds: [collectionId] });
        pushToast(t('common.save'), 'success');
        setSelectedIds([]);
        setSelectMode(false);
    };

    const handleBatchRemoveFromActiveCollection = async () => {
        if (!activeCollection || !selectedIds.length) return;
        await batchUpdateLibraryBooks(selectedIds, {
            removeCollectionIds: [activeCollection.id],
        });
        pushToast(t('common.save'), 'success');
        setSelectedIds([]);
        setSelectMode(false);
    };

    const handleBatchEvict = async () => {
        for (const id of evictableSelectedIds) {
            await evictLocalCacheForBook(id);
        }
        setConfirmEvictOpen(false);
        setSelectedIds([]);
        setSelectMode(false);
    };

    const handleBatchDeleteLocal = async () => {
        if (!deletableLocalSelectedIds.length) return;
        await batchDeleteLocalBooks(deletableLocalSelectedIds);
        pushToast(t('common.delete'), 'info');
        setConfirmDeleteLocalOpen(false);
        setSelectedIds([]);
        setSelectMode(false);
    };

    return (
        <div className="flex flex-col gap-5 relative" data-testid="shelf-view">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                    <h1
                        className="text-2xl font-bold tracking-tight text-[var(--text-primary)] m-0"
                        style={{ fontFamily: 'var(--font-serif)' }}
                    >
                        {t('shelf.title')}
                    </h1>
                    <Badge>{filtered.length}</Badge>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <Button
                        variant={selectMode ? 'primary' : 'secondary'}
                        size="sm"
                        onClick={() => {
                            setSelectMode(s => !s);
                            setSelectedIds([]);
                        }}
                        data-testid="shelf-select-toggle"
                        className="whitespace-nowrap"
                    >
                        {selectMode ? t('shelf.cancelSelect') : t('shelf.select')}
                    </Button>
                    <Button
                        variant="primary"
                        size="sm"
                        onClick={onOpenImport}
                        className="whitespace-nowrap"
                    >
                        <IconPlus size={15} />
                        {t('nav.import')}
                    </Button>
                </div>
            </div>

            {/* Filter Toolbar */}
            <Card className="flex flex-col gap-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3.5 shadow-[var(--shadow-card)]">
                <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 min-w-[180px] w-full sm:w-auto">
                        <IconSearch
                            size={15}
                            className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                        />
                        <Input
                            type="search"
                            nativeAppearance
                            value={filters.query}
                            onChange={e => setLibraryFilters({ query: e.target.value })}
                            placeholder={t('shelf.searchPlaceholder')}
                            data-testid="shelf-search-input"
                            className="w-full h-9 pl-9 pr-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] focus:border-[var(--accent)]"
                        />
                    </div>

                    {sources.length > 0 ? (
                        <Select
                            value={filters.sourceId}
                            onChange={sourceId => setLibraryFilters({ sourceId })}
                            ariaLabel={t('shelf.sourceAll')}
                            testId="shelf-source-filter"
                            size="sm"
                            options={[
                                { value: 'all', label: t('shelf.sourceAll') },
                                { value: 'local', label: t('shelf.sourceLocal') },
                                ...sources.map(src => ({ value: src.id, label: src.name })),
                            ]}
                        />
                    ) : null}

                    <Select<BookFormat | 'all'>
                        value={filters.format}
                        onChange={format => setLibraryFilters({ format })}
                        ariaLabel={t('format.all')}
                        testId="shelf-format-filter"
                        size="sm"
                        options={[
                            { value: 'all', label: t('format.all') },
                            { value: 'txt', label: 'TXT' },
                            { value: 'md', label: 'Markdown' },
                            { value: 'epub', label: 'EPUB' },
                            { value: 'pdf', label: 'PDF' },
                        ]}
                    />

                    <Select<ReadingStatus | 'all'>
                        value={filters.status}
                        onChange={status => setLibraryFilters({ status })}
                        ariaLabel={t('status.all')}
                        testId="shelf-status-filter"
                        size="sm"
                        options={[
                            { value: 'all', label: t('status.all') },
                            { value: 'unread', label: t('status.unread') },
                            { value: 'reading', label: t('status.reading') },
                            { value: 'finished', label: t('status.finished') },
                        ]}
                    />

                    <Select<'recent' | 'title' | 'added' | 'size'>
                        value={filters.sort}
                        onChange={sort => setLibraryFilters({ sort })}
                        ariaLabel="Sort"
                        testId="shelf-sort-filter"
                        size="sm"
                        options={[
                            { value: 'recent', label: t('shelf.sortRecent') },
                            { value: 'title', label: t('shelf.sortTitle') },
                            { value: 'added', label: t('shelf.sortAdded') },
                            { value: 'size', label: t('shelf.sortSize') },
                        ]}
                    />

                    <div className="inline-flex items-center gap-1.5">
                        {filters.viewMode === 'grid' ? (
                            <div
                                data-testid="shelf-columns-switcher"
                                className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5"
                                role="radiogroup"
                                aria-label={t('settings.shelfDensityTitle')}
                            >
                                {([2, 3, 4] as const).map(cols => {
                                    const active = shelfColumns === cols;
                                    return (
                                        <button
                                            key={cols}
                                            type="button"
                                            role="radio"
                                            aria-checked={active}
                                            data-testid={`shelf-cols-${cols}`}
                                            onClick={() =>
                                                void updateReaderPreferences({
                                                    shelfColumns: cols,
                                                })
                                            }
                                            className={`px-2 py-1 rounded-md text-[11px] font-mono tabular-nums cursor-pointer transition-colors ${
                                                active
                                                    ? 'bg-[var(--bg-surface)] text-[var(--accent)] font-semibold shadow-2xs'
                                                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                            }`}
                                        >
                                            {cols}
                                        </button>
                                    );
                                })}
                            </div>
                        ) : null}

                        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                            <IconButton
                                iconOnly
                                icon={<IconGrid size={15} />}
                                onClick={() => setLibraryFilters({ viewMode: 'grid' })}
                                aria-label="Grid view"
                                className={`p-1.5 rounded-md cursor-pointer ${
                                    filters.viewMode === 'grid'
                                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                                        : 'text-[var(--text-muted)]'
                                }`}
                            />
                            <IconButton
                                iconOnly
                                icon={<IconList size={15} />}
                                onClick={() => setLibraryFilters({ viewMode: 'list' })}
                                aria-label="List view"
                                className={`p-1.5 rounded-md cursor-pointer ${
                                    filters.viewMode === 'list'
                                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                                        : 'text-[var(--text-muted)]'
                                }`}
                            />
                        </div>
                    </div>
                </div>

                {/* Collections Strip */}
                <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[var(--border-subtle)]">
                    <button
                        type="button"
                        onClick={() => setLibraryFilters({ collectionId: 'all' })}
                        className={`px-3 py-1 rounded-full text-xs font-medium transition-colors cursor-pointer ${
                            filters.collectionId === 'all'
                                ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                                : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                    >
                        {t('common.all')}
                    </button>

                    {collections.map(col => {
                        const active = filters.collectionId === col.id;
                        return (
                            <button
                                key={col.id}
                                type="button"
                                onClick={() => setLibraryFilters({ collectionId: col.id })}
                                data-testid={`shelf-col-chip-${col.id}`}
                                title={col.name}
                                className={`inline-flex max-w-full min-w-0 items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium transition-colors cursor-pointer ${
                                    active
                                        ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                                        : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                }`}
                            >
                                <IconFolder size={12} className="shrink-0" />
                                <span className="truncate">{col.name}</span>
                            </button>
                        );
                    })}

                    <Button
                        variant="plain"
                        onClick={() => onOpenCollectionModal(null)}
                        data-testid="shelf-new-collection-btn"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs border border-dashed border-[var(--border-strong)] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer"
                    >
                        <IconPlus size={12} />
                        {t('shelf.newCollection')}
                    </Button>

                    {activeCollection ? (
                        <div className="ml-auto flex items-center gap-1">
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => onOpenCollectionModal(activeCollection)}
                            >
                                {t('common.edit')}
                            </Button>
                            <IconButton
                                iconOnly
                                icon={<IconTrash size={14} />}
                                onClick={() => setDeleteCollectionTarget(activeCollection)}
                                aria-label={t('shelf.deleteCollection')}
                                className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                            />
                        </div>
                    ) : null}
                </div>
            </Card>

            {/* Batch Action Bar */}
            {selectMode ? (
                <Card
                    data-testid="shelf-batch-bar"
                    className="rounded-xl bg-[var(--bg-surface)] border border-[var(--accent)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shadow-[var(--shadow-card)]"
                >
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                            {t('shelf.selectedCount', { count: selectedIds.length })}
                        </span>
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={filtered.every(book => selectedSet.has(book.id))}
                            onClick={() => setSelectedIds(filtered.map(b => b.id))}
                            data-testid="shelf-select-all-btn"
                        >
                            {t('shelf.selectAll')}
                        </Button>
                        {selectedIds.length > 0 ? (
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setSelectedIds([])}
                                data-testid="shelf-clear-selection-btn"
                            >
                                {t('shelf.clearSelection')}
                            </Button>
                        ) : null}
                    </div>
                    {selectedIds.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => void handleBatchStatus('unread')}
                                data-testid="batch-mark-unread"
                            >
                                {t('shelf.markUnread')}
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => void handleBatchStatus('reading')}
                            >
                                {t('status.reading')}
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => void handleBatchStatus('finished')}
                                data-testid="batch-mark-finished"
                            >
                                {t('status.finished')}
                            </Button>
                            {activeCollection ? (
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => void handleBatchRemoveFromActiveCollection()}
                                    data-testid="batch-remove-from-collection"
                                >
                                    {t('shelf.removeFromCollection')}
                                </Button>
                            ) : null}
                            {collections.length > 0 ? (
                                <Select
                                    value=""
                                    placeholder={t('shelf.batchAddCol')}
                                    ariaLabel={t('shelf.batchAddCol')}
                                    testId="shelf-batch-col-select"
                                    size="sm"
                                    onChange={val => {
                                        if (val) void handleBatchAddCollection(val);
                                    }}
                                    options={collections.map(c => ({ value: c.id, label: c.name }))}
                                />
                            ) : null}
                            {evictableSelectedIds.length > 0 ? (
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => setConfirmEvictOpen(true)}
                                    data-testid="batch-evict-btn"
                                >
                                    {t('shelf.batchEvict')}
                                </Button>
                            ) : null}
                            {deletableLocalSelectedIds.length > 0 ? (
                                <Button
                                    size="sm"
                                    variant="danger"
                                    onClick={() => setConfirmDeleteLocalOpen(true)}
                                    data-testid="batch-delete-local-btn"
                                >
                                    {t('shelf.batchDeleteLocal')}
                                </Button>
                            ) : null}
                        </div>
                    ) : null}
                </Card>
            ) : null}

            {/* Book Grid or List */}
            {filtered.length === 0 ? (
                <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)] flex flex-col items-center gap-3">
                    <span>{t('shelf.empty')}</span>
                    {hasBackendSources ? (
                        <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setActiveWorkspaceTab('library')}
                            data-testid="shelf-goto-library-btn"
                        >
                            {t('shelf.goToLibrary')}
                        </Button>
                    ) : null}
                </div>
            ) : filters.viewMode === 'grid' ? (
                <div
                    data-testid="shelf-book-grid"
                    data-shelf-columns={shelfColumns}
                    className={getShelfGridClass(shelfColumns)}
                >
                    {visibleBooks.map(book => {
                        const selected = selectedSet.has(book.id);
                        const dlPct = downloadingIds[book.id];
                        const compact = shelfColumns >= 3;
                        return (
                            <div
                                key={book.id}
                                data-testid={`shelf-book-${book.id}`}
                                {...getTriggerProps(book, { disabled: selectMode })}
                                style={{
                                    contentVisibility: 'auto',
                                    containIntrinsicSize: 'auto 260px',
                                }}
                                className={`group flex flex-col ${compact ? 'gap-1.5 p-0.5' : 'gap-2 p-1.5'} rounded-xl transition-colors ${
                                    selected ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]' : ''
                                }`}
                            >
                                <div className="relative">
                                    <button
                                        type="button"
                                        onClick={() =>
                                            selectMode ? toggleSelect(book.id) : onOpenBook(book.id)
                                        }
                                        className="w-full text-left cursor-pointer block transition-transform group-hover:-translate-y-0.5"
                                    >
                                        <BookCover
                                            id={book.id}
                                            remoteRef={book.primaryRemoteRef}
                                            title={book.title}
                                            author={book.author}
                                            format={book.format}
                                            localCoverBlob={book.localCoverBlob}
                                            hasLocalCover={book.hasLocalCover}
                                            hasRemoteCover={book.hasRemoteCover}
                                            updatedAt={book.updatedAt}
                                            compact={compact}
                                        />
                                    </button>
                                    {selectMode ? (
                                        <span
                                            className={`pointer-events-none absolute top-1.5 left-1.5 w-5 h-5 rounded-full flex items-center justify-center border ${
                                                selected
                                                    ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-transparent'
                                                    : 'bg-black/45 text-white border-white/60'
                                            }`}
                                        >
                                            {selected ? <IconCheck size={12} /> : null}
                                        </span>
                                    ) : null}
                                    {dlPct !== undefined ? (
                                        <div className="absolute inset-0 rounded-lg bg-black/55 flex items-center justify-center text-xs font-semibold text-white">
                                            {dlPct}%
                                        </div>
                                    ) : null}
                                </div>

                                <div className="px-0.5 flex items-start justify-between gap-0.5">
                                    <div className="min-w-0 flex-1">
                                        <button
                                            type="button"
                                            onClick={() =>
                                                selectMode ? toggleSelect(book.id) : onOpenBook(book.id)
                                            }
                                            className={`block w-full min-w-0 text-left cursor-pointer hover:text-[var(--accent)] transition-colors ${
                                                shelfColumns === 4 ? 'text-[11px]' : 'text-xs'
                                            } font-semibold text-[var(--text-primary)]`}
                                        >
                                            <span className="block truncate">{book.title}</span>
                                        </button>
                                        {shelfColumns < 4 ? (
                                            <div className="text-[10px] text-[var(--text-muted)] truncate">
                                                {book.author || book.format.toUpperCase()}
                                            </div>
                                        ) : null}
                                        <div className="mt-1 flex items-center gap-1">
                                            <div className="flex-1 h-1 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                                                <div
                                                    className="h-full bg-[var(--accent)]"
                                                    style={{
                                                        width: `${Math.min(
                                                            100,
                                                            Math.round(book.progressPercentage * 100),
                                                        )}%`,
                                                    }}
                                                />
                                            </div>
                                            <span className="text-[9px] text-[var(--text-muted)] tabular-nums">
                                                {Math.round(book.progressPercentage * 100)}%
                                            </span>
                                        </div>
                                    </div>
                                    <Button
                                        variant="plain"
                                        onClick={() => onOpenDetail(book)}
                                        aria-label={t('detail.title')}
                                        data-testid={`shelf-detail-${book.id}`}
                                        className="px-1 py-0.5 rounded text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                                    >
                                        ···
                                    </Button>
                                </div>
                            </div>
                        );
                    })}
                </div>
            ) : (
                <Card className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)] overflow-hidden shadow-[var(--shadow-card)]">
                    {visibleBooks.map(book => {
                        const selected = selectedSet.has(book.id);
                        return (
                            <div
                                key={book.id}
                                data-testid={`shelf-row-${book.id}`}
                                {...getTriggerProps(book, { disabled: selectMode })}
                                className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-[var(--bg-elevated)]/50 transition-colors"
                            >
                                <button
                                    type="button"
                                    onClick={() =>
                                        selectMode ? toggleSelect(book.id) : onOpenBook(book.id)
                                    }
                                    className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                                >
                                    {selectMode ? (
                                        <span
                                            className={`w-5 h-5 rounded-md flex items-center justify-center border shrink-0 ${
                                                selected
                                                    ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-transparent'
                                                    : 'border-[var(--border-strong)]'
                                            }`}
                                        >
                                            {selected ? <IconCheck size={13} /> : null}
                                        </span>
                                    ) : null}
                                    <Badge>{book.format.toUpperCase()}</Badge>
                                    <div className="min-w-0 flex-1">
                                        <div className="text-sm font-medium text-[var(--text-primary)] truncate">
                                            {book.title}
                                        </div>
                                        <div className="text-xs text-[var(--text-muted)] truncate">
                                            {book.author || book.filename}
                                        </div>
                                    </div>
                                </button>

                                <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                                    <Badge className="hidden sm:inline-flex">
                                        {t(`status.${book.readingStatus}`)}
                                    </Badge>
                                    <span className="text-xs text-[var(--text-muted)] tabular-nums w-9 text-right">
                                        {Math.round(book.progressPercentage * 100)}%
                                    </span>
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={() => onOpenDetail(book)}
                                        className="whitespace-nowrap"
                                    >
                                        {t('common.edit')}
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
                                    (prev.key === filterKey ? prev.count : SHELF_PAGE_SIZE) +
                                        SHELF_PAGE_SIZE,
                                ),
                            }))
                        }
                    >
                        {t('common.loading')} ({visibleBooks.length}/{filtered.length})
                    </Button>
                </div>
            ) : null}

            <ConfirmDialog
                open={Boolean(deleteCollectionTarget)}
                title={t('shelf.deleteCollection')}
                message={t('shelf.deleteCollectionConfirm', {
                    name: deleteCollectionTarget?.name ?? '',
                })}
                onCancel={() => setDeleteCollectionTarget(null)}
                onConfirm={async () => {
                    if (deleteCollectionTarget) {
                        await deleteLibraryCollection(deleteCollectionTarget.id);
                        setDeleteCollectionTarget(null);
                    }
                }}
            />

            <ConfirmDialog
                open={confirmEvictOpen}
                title={t('shelf.batchEvict')}
                message={t('detail.evictCache')}
                danger={false}
                onCancel={() => setConfirmEvictOpen(false)}
                onConfirm={handleBatchEvict}
            />

            <ConfirmDialog
                open={confirmDeleteLocalOpen}
                title={t('shelf.batchDeleteLocal')}
                message={t('shelf.batchDeleteConfirm', {
                    count: deletableLocalSelectedIds.length,
                })}
                onCancel={() => setConfirmDeleteLocalOpen(false)}
                onConfirm={handleBatchDeleteLocal}
            />

            <BookContextMenu
                target={contextTarget}
                onClose={() => setContextTarget(null)}
                onOpenBook={onOpenBook}
                onOpenDetail={onOpenDetail}
                onEnterSelectMode={bookId => {
                    setSelectMode(true);
                    setSelectedIds([bookId]);
                }}
            />
        </div>
    );
}
