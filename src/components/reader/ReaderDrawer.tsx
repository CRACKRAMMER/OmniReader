import { Button as IconButton, Form, Input } from '@crackrammer/prism-design-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useChineseScriptConverter } from '../../services/chineseScript.ts';
import { useStore } from '../../stores/createStore.ts';
import {
    formatNotesAsJson,
    formatNotesAsMarkdown,
    navigateReaderTo,
    readerStore,
    removeAnnotationEntry,
    restoreAnnotationEntry,
    runReaderSearch,
    setReaderDrawerTab,
    type ReaderDrawerTab,
} from '../../stores/readerStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type {
    AnnotationRecord,
    BookFormat,
    Locale,
    TocItem,
    TocMetaDisplayMode,
} from '../../types/index.ts';
import { exportTextFile } from '../../utils/fileExport.ts';
import {
    computeTocChapterMetrics,
    formatTocMetaLabel,
    type TocChapterMetric,
} from '../../utils/tocMetrics.ts';
import { Drawer } from '../ui/Drawer.tsx';
import { Button } from '../ui/Button.tsx';
import {
    IconBookmark,
    IconHighlighter,
    IconList,
    IconSearch,
    IconTrash,
} from '../ui/Icons.tsx';

function filterTocTree(
    items: TocItem[],
    query: string,
    formatTitle: (title: string) => string,
): TocItem[] {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const out: TocItem[] = [];
    for (const item of items) {
        const filteredChildren = item.children?.length
            ? filterTocTree(item.children, q, formatTitle)
            : [];
        const matched = formatTitle(item.title).toLowerCase().includes(q);
        if (matched || filteredChildren.length > 0) {
            out.push({
                ...item,
                children: filteredChildren.length > 0 ? filteredChildren : undefined,
            });
        }
    }
    return out;
}

function reverseTocTree(items: TocItem[]): TocItem[] {
    return [...items].reverse().map(item => ({
        ...item,
        children: item.children?.length ? reverseTocTree(item.children) : undefined,
    }));
}

function findTocByAnchor(items: TocItem[], anchor: string): string | null {
    for (const item of items) {
        if (item.anchor === anchor || item.id === anchor) return item.id;
        if (item.children?.length) {
            const child = findTocByAnchor(item.children, anchor);
            if (child) return child;
        }
    }
    return null;
}

function flattenTocItems(items: TocItem[]): TocItem[] {
    const out: TocItem[] = [];
    for (const item of items) {
        out.push(item);
        if (item.children?.length) {
            out.push(...flattenTocItems(item.children));
        }
    }
    return out;
}

function findActiveTocItemId(
    items: TocItem[],
    locator: TocItem['locator'] | null,
): string | null {
    if (!items.length || !locator) return null;

    // 1. Exact anchor / heading ID match (works for Markdown headings & EPUB sub-chapter anchors)
    const snippetAnchor = locator.snippet?.startsWith('#') ? locator.snippet.slice(1) : undefined;
    if (snippetAnchor) {
        const byAnchor = findTocByAnchor(items, snippetAnchor);
        if (byAnchor) return byAnchor;
    }

    // 2. Single-chapter TOC (Markdown): match by title, blockIndex, or reading percentage
    const flat = flattenTocItems(items);
    const isSingleChapterToc = flat.length > 1 && flat.every(it => it.locator.chapterIndex === 0);
    if (isSingleChapterToc) {
        if (locator.chapterTitle) {
            const byTitle = flat.find(it => it.title === locator.chapterTitle);
            if (byTitle) return byTitle.id;
        }
        let best = flat[0];
        for (const it of flat) {
            if (
                (locator.blockIndex > 0 && it.locator.blockIndex <= locator.blockIndex) ||
                it.locator.percentage <= locator.percentage + 0.005
            ) {
                best = it;
            }
        }
        return best.id;
    }

    // 3. Multi-chapter TOC (TXT / EPUB / PDF): match deepest child or exact chapterIndex,
    // falling back to the last entry at or before locator.chapterIndex (e.g. sliced TXT chapters or PDF pages between outline headings).
    const matchByChapter = (list: TocItem[]): string | null => {
        for (const item of list) {
            if (item.children?.length) {
                const childMatch = matchByChapter(item.children);
                if (childMatch) return childMatch;
            }
            if (item.locator.chapterIndex === locator.chapterIndex) {
                return item.id;
            }
        }
        return null;
    };
    const exactMatch = matchByChapter(items);
    if (exactMatch) return exactMatch;

    let floorMatch: TocItem | null = null;
    for (const it of flat) {
        if (it.locator.chapterIndex <= locator.chapterIndex) {
            floorMatch = it;
        } else {
            break;
        }
    }
    return floorMatch?.id ?? null;
}

function TocTreeList({
    items,
    activeTocId,
    onSelect,
    formatTitle,
    metrics,
    metaDisplay,
    locale,
    bookFormat,
    depth = 0,
}: {
    items: TocItem[];
    activeTocId: string | null;
    onSelect: (item: TocItem) => void;
    formatTitle: (title: string) => string;
    metrics: Map<string, TocChapterMetric>;
    metaDisplay: TocMetaDisplayMode;
    locale: Locale;
    bookFormat?: BookFormat;
    depth?: number;
}) {
    return (
        <ul className="flex flex-col gap-0.5 m-0 p-0 list-none">
            {items.map(item => {
                const isActive = activeTocId !== null && item.id === activeTocId;
                const metaLabel = formatTocMetaLabel(
                    metrics.get(item.id),
                    metaDisplay,
                    locale,
                    bookFormat,
                );
                return (
                    <li key={item.id}>
                        <button
                            type="button"
                            onClick={() => onSelect(item)}
                            data-testid={`toc-item-${item.id}`}
                            data-toc-active={isActive ? 'true' : undefined}
                            aria-current={isActive ? 'location' : undefined}
                            style={{ paddingLeft: `${Math.min(4, depth) * 14 + 10}px` }}
                            className={`w-full text-left py-2 pr-2.5 rounded-lg text-sm transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                                isActive
                                    ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-medium'
                                    : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                            }`}
                        >
                            <span className="truncate min-w-0 flex-1">
                                {formatTitle(item.title)}
                            </span>
                            {metaLabel ? (
                                <span
                                    data-testid="toc-item-meta"
                                    className="text-[11px] font-mono text-[var(--text-muted)] shrink-0 tabular-nums whitespace-nowrap"
                                >
                                    {metaLabel}
                                </span>
                            ) : null}
                        </button>
                        {item.children?.length ? (
                            <TocTreeList
                                items={item.children}
                                activeTocId={activeTocId}
                                onSelect={onSelect}
                                formatTitle={formatTitle}
                                metrics={metrics}
                                metaDisplay={metaDisplay}
                                locale={locale}
                                bookFormat={bookFormat}
                                depth={depth + 1}
                            />
                        ) : null}
                    </li>
                );
            })}
        </ul>
    );
}

export function ReaderDrawer({
    onEditAnnotation,
}: {
    onEditAnnotation: (annotation: AnnotationRecord) => void;
}) {
    const activeDrawerTab = useStore(readerStore, s => s.activeDrawerTab);
    const isOpen = activeDrawerTab !== null;
    const [mounted, setMounted] = useState(isOpen);

    if (isOpen && !mounted) {
        setMounted(true);
    }

    useEffect(() => {
        if (isOpen || !mounted) return;
        const timer = window.setTimeout(() => setMounted(false), 260);
        return () => window.clearTimeout(timer);
    }, [isOpen, mounted]);

    if (!mounted) return null;
    return <ReaderDrawerContent onEditAnnotation={onEditAnnotation} />;
}

function ReaderDrawerContent({
    onEditAnnotation,
}: {
    onEditAnnotation: (annotation: AnnotationRecord) => void;
}) {
    const { t, locale } = useI18n();
    const {
        activeBook,
        payload,
        currentLocator,
        activeBookAnnotations,
        pdfOutline,
        pdfNumPages,
        pdfPageTexts,
        preferences,
        activeDrawerTab,
        searchQuery,
        searchHits,
        isSearching,
    } = useStore(readerStore);

    const { convert: convertScript } = useChineseScriptConverter(
        payload?.format === 'pdf' ? 'original' : (preferences.textScript ?? 'zh-Hans'),
    );

    const [localQuery, setLocalQuery] = useState(searchQuery);
    const [tocFilter, setTocFilter] = useState('');
    const [tocReversed, setTocReversed] = useState(false);
    const [clickedTocState, setClickedTocState] = useState<{
        bookId: string;
        tocId: string;
        chapterIndex: number;
        anchor?: string;
    } | null>(null);
    const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const prevTabRef = useRef<ReaderDrawerTab>(null);
    const searchRef = useRef<HTMLInputElement>(null);

    useLayoutEffect(() => {
        if (activeDrawerTab === 'search') searchRef.current?.focus({ preventScroll: true });
    }, [activeDrawerTab]);

    useEffect(() => {
        setLocalQuery(searchQuery);
    }, [searchQuery]);

    // Reset clicked TOC highlight when drawer leaves TOC tab (e.g. Android Back button)
    // or when reading progresses away from the clicked chapter/anchor.
    useEffect(() => {
        if (!clickedTocState) return;
        if (activeDrawerTab !== 'toc') {
            setClickedTocState(null);
            return;
        }
        if (
            currentLocator &&
            (currentLocator.chapterIndex !== clickedTocState.chapterIndex ||
                (clickedTocState.anchor &&
                    currentLocator.snippet?.startsWith('#') &&
                    currentLocator.snippet.slice(1) !== clickedTocState.anchor))
        ) {
            setClickedTocState(null);
        }
    }, [activeDrawerTab, currentLocator, clickedTocState]);

    useEffect(() => {
        return () => {
            if (debounceRef.current) clearTimeout(debounceRef.current);
        };
    }, []);

    const tocItems = useMemo<TocItem[]>(() => {
        if (!payload) return [];
        if (payload.format === 'pdf') {
            if (pdfOutline.length > 0) return pdfOutline;
            const total = Math.max(1, pdfNumPages || activeBook?.pageCount || pdfPageTexts.length);
            return Array.from({ length: total }, (_, idx) => ({
                id: `pdf-page-${idx}`,
                title: `Page ${idx + 1}`,
                level: 0,
                locator: {
                    chapterIndex: idx,
                    blockIndex: 0,
                    charOffset: 0,
                    blockProgress: 0,
                    percentage: (idx + 1) / total,
                    chapterTitle: `Page ${idx + 1}`,
                },
            }));
        }
        return payload.toc;
    }, [payload, pdfOutline, pdfNumPages, activeBook?.pageCount, pdfPageTexts.length]);

    const [lastOpenTab, setLastOpenTab] = useState<Exclude<ReaderDrawerTab, null>>('toc');
    if (activeDrawerTab && activeDrawerTab !== lastOpenTab) {
        setLastOpenTab(activeDrawerTab);
    }
    const displayTab: Exclude<ReaderDrawerTab, null> = activeDrawerTab ?? lastOpenTab;

    const tocMetrics = useMemo(
        () => computeTocChapterMetrics(payload, tocItems, pdfPageTexts),
        [payload, tocItems, pdfPageTexts],
    );

    const totalTocCount = useMemo(() => flattenTocItems(tocItems).length, [tocItems]);

    const derivedActiveTocId = useMemo(
        () => findActiveTocItemId(tocItems, currentLocator),
        [tocItems, currentLocator],
    );
    const activeTocId =
        clickedTocState && clickedTocState.bookId === (activeBook?.id ?? '')
            ? clickedTocState.tocId
            : derivedActiveTocId;

    const visibleTocItems = useMemo(() => {
        const filtered = filterTocTree(tocItems, tocFilter, convertScript);
        return tocReversed ? reverseTocTree(filtered) : filtered;
    }, [tocItems, tocFilter, tocReversed, convertScript]);

    // Auto-scroll active TOC chapter into view ONLY when initially opening/switching to TOC,
    // never yanking the list while the user taps chapters to preview them.
    useEffect(() => {
        const prev = prevTabRef.current;
        prevTabRef.current = activeDrawerTab;
        if (activeDrawerTab !== 'toc' || prev === 'toc' || !activeTocId) return;
        const raf = requestAnimationFrame(() => {
            const activeEl = document.querySelector(
                '[data-testid="reader-drawer"] [data-toc-active="true"]',
            );
            activeEl?.scrollIntoView({ block: 'center', behavior: 'auto' });
        });
        return () => cancelAnimationFrame(raf);
    }, [activeDrawerTab, activeTocId]);

    const bookmarks = useMemo(
        () =>
            activeBookAnnotations.filter(
                a => a.kind === 'bookmark' && a.deletedAt === null,
            ),
        [activeBookAnnotations],
    );

    const highlights = useMemo(
        () =>
            activeBookAnnotations.filter(
                a => a.kind === 'highlight' && a.deletedAt === null,
            ),
        [activeBookAnnotations],
    );

    const handleSearchInput = (val: string) => {
        setLocalQuery(val);
        if (debounceRef.current) clearTimeout(debounceRef.current);
        debounceRef.current = setTimeout(() => {
            void runReaderSearch(val);
        }, 180);
    };

    const handleSearchSubmit = (e: FormEvent) => {
        e.preventDefault();
        if (debounceRef.current) clearTimeout(debounceRef.current);
        void runReaderSearch(localQuery);
    };

    const handleExportBookNotes = async (format: 'md' | 'json') => {
        if (!activeBook) return;
        const map = new Map([[activeBook.id, { title: activeBook.title, author: activeBook.author }]]);
        const safeBase = activeBook.title.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 48) || 'notes';
        try {
            const outcome =
                format === 'md'
                    ? await exportTextFile(
                          `${safeBase}-notes.md`,
                          formatNotesAsMarkdown(activeBookAnnotations, map),
                          'text/markdown;charset=utf-8',
                      )
                    : await exportTextFile(
                          `${safeBase}-notes.json`,
                          formatNotesAsJson(activeBookAnnotations, map),
                          'application/json;charset=utf-8',
                      );
            if (outcome === 'copied') {
                pushToast(t('common.copied'), 'success');
            } else if (outcome === 'saved') {
                pushToast(t('common.exported'), 'success');
            } else if (outcome === 'shared') {
                pushToast(t('common.shared'), 'success');
            }
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Export failed', 'error');
        }
    };

    const handleClose = () => {
        setClickedTocState(null);
        setReaderDrawerTab(null);
    };

    // Bookmarks, Highlights & Search keep the drawer open for rapid previewing.
    const jumpKeepOpen = (
        annOrTocLocator: TocItem['locator'],
        anchor?: string,
        selectedTocId?: string,
    ) => {
        const effectiveAnchor =
            anchor || (selectedTocId?.startsWith('md-toc-') ? selectedTocId : undefined);
        const nextLocator =
            effectiveAnchor && !annOrTocLocator.snippet?.startsWith('#')
                ? { ...annOrTocLocator, snippet: `#${effectiveAnchor}` }
                : annOrTocLocator;
        if (selectedTocId && activeBook?.id) {
            setClickedTocState({
                bookId: activeBook.id,
                tocId: selectedTocId,
                chapterIndex: annOrTocLocator.chapterIndex,
                anchor: effectiveAnchor,
            });
        }
        navigateReaderTo(nextLocator, {
            recordHistory: true,
            immediate: true,
            explicitBlock: !selectedTocId,
        });
    };

    // TOC chapter selection auto-closes by default (configurable in Reading Settings).
    const handleSelectTocItem = (item: TocItem) => {
        jumpKeepOpen(item.locator, item.anchor, item.id);
        if (preferences.tocAutoClose !== false) {
            handleClose();
        }
    };

    const tabs: Array<{ id: Exclude<ReaderDrawerTab, null>; label: string; icon: typeof IconList }> = [
        { id: 'toc', label: t('reader.toc'), icon: IconList },
        { id: 'bookmarks', label: t('reader.bookmarks'), icon: IconBookmark },
        { id: 'highlights', label: t('reader.highlights'), icon: IconHighlighter },
        { id: 'search', label: t('reader.search'), icon: IconSearch },
    ];

    const currentProgressPct = Math.round(
        Math.max(0, Math.min(1, currentLocator?.percentage ?? activeBook?.progressPercentage ?? 0)) *
            100,
    );
    const drawerTitle = activeBook?.title
        ? convertScript(activeBook.title)
        : (tabs.find(tab => tab.id === displayTab)?.label ?? t('reader.toc'));
    const headerSubtitle = activeBook
        ? locale === 'en'
            ? `${currentProgressPct}% read${totalTocCount > 0 ? ` · ${totalTocCount} entries` : ''}`
            : `已读 ${currentProgressPct}%${totalTocCount > 0 ? ` · 共 ${totalTocCount} 章` : ''}`
        : undefined;
    const tocMetaDisplay = preferences.tocMetaDisplay ?? 'wordCount';

    const pinnedTopContent = (
        <>
            {/* Fixed 4-tab bar */}
            <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                {tabs.map(tab => {
                    const Icon = tab.icon;
                    const active = displayTab === tab.id;
                    return (
                        <button
                            key={tab.id}
                            type="button"
                            data-testid={`reader-drawer-tab-${tab.id}`}
                            onClick={() => setReaderDrawerTab(tab.id)}
                            className={`flex flex-col sm:flex-row items-center justify-center gap-1 py-1.5 px-1 sm:px-2 min-w-0 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                                active
                                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                        >
                            <Icon size={13} className="shrink-0" />
                            <span className="truncate max-w-full">{tab.label}</span>
                        </button>
                    );
                })}
            </div>

            {displayTab === 'toc' && tocItems.length > 0 ? (
                <div className="flex items-center gap-1.5">
                    <Input
                        type="search"
                        nativeAppearance
                        value={tocFilter}
                        onChange={e => setTocFilter(e.target.value)}
                        placeholder={t('reader.tocFilterPlaceholder')}
                        data-testid="toc-filter-input"
                        className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)]"
                    />
                    <Button
                        variant="plain"
                        onClick={() => setTocReversed(v => !v)}
                        data-testid="toc-sort-toggle"
                        className="h-8 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent)] cursor-pointer shrink-0 whitespace-nowrap"
                    >
                        {tocReversed ? t('reader.tocOrderDesc') : t('reader.tocOrderAsc')}
                    </Button>
                </div>
            ) : null}

            {displayTab === 'search' ? (
                <Form onSubmit={handleSearchSubmit} className="flex flex-row items-center gap-2">
                    <Input
                        type="search"
                        nativeAppearance
                        value={localQuery}
                        onChange={e => handleSearchInput(e.target.value)}
                        placeholder={t('reader.searchPlaceholder')}
                        data-testid="reader-search-input"
                        ref={searchRef}
                        className="flex-1 min-w-0 h-9 px-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)]"
                    />
                </Form>
            ) : null}
        </>
    );

    return (
        <Drawer
            open={activeDrawerTab !== null}
            onClose={handleClose}
            title={drawerTitle}
            headerSubtitle={headerSubtitle}
            pinnedTop={pinnedTopContent}
            side="left"
            variant="docked"
            widthClass="w-[78vw] max-w-[380px] sm:w-[390px]"
            swipeToDismiss
            testId="reader-drawer"
        >
            {displayTab === 'toc' ? (
                tocItems.length ? (
                    visibleTocItems.length ? (
                        <TocTreeList
                            items={visibleTocItems}
                            activeTocId={activeTocId}
                            onSelect={handleSelectTocItem}
                            formatTitle={convertScript}
                            metrics={tocMetrics}
                            metaDisplay={tocMetaDisplay}
                            locale={locale}
                            bookFormat={payload?.format}
                        />
                    ) : (
                        <p className="text-sm text-[var(--text-muted)] py-6 text-center">
                            {t('common.none')}
                        </p>
                    )
                ) : (
                    <p className="text-sm text-[var(--text-muted)] py-6 text-center">
                        {t('common.none')}
                    </p>
                )
            ) : null}

            {displayTab === 'bookmarks' ? (
                bookmarks.length ? (
                    <div className="flex flex-col gap-2.5">
                        {bookmarks.map(bm => (
                            <div
                                key={bm.id}
                                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 flex items-start justify-between gap-2"
                            >
                                <button
                                    type="button"
                                    onClick={() => jumpKeepOpen(bm.locator)}
                                    className="flex-1 text-left cursor-pointer min-w-0"
                                >
                                    <div className="text-xs font-medium text-[var(--accent)] mb-1 truncate">
                                        {Math.round(bm.locator.percentage * 100)}%
                                        {bm.locator.chapterTitle ? ` · ${bm.locator.chapterTitle}` : ''}
                                    </div>
                                    <p className="text-sm text-[var(--text-primary)] line-clamp-2 m-0">
                                        {bm.note || bm.quote || bm.locator.snippet || t('reader.bookmarks')}
                                    </p>
                                </button>
                                <div className="flex items-center gap-1 shrink-0">
                                    <Button
                                        variant="plain"
                                        onClick={() => onEditAnnotation(bm)}
                                        className="px-2 py-1 rounded-md text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                                    >
                                        {t('common.edit')}
                                    </Button>
                                    <IconButton
                                        iconOnly
                                        icon={<IconTrash size={14} />}
                                        aria-label={t('common.delete')}
                                        onClick={async () => {
                                            const deleted = await removeAnnotationEntry(bm.id);
                                            if (!deleted) return;
                                            pushToast(t('reader.bookmarkRemoved'), 'info', 5200, {
                                                label: t('common.undo'),
                                                onClick: () => restoreAnnotationEntry(deleted),
                                            });
                                        }}
                                        className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                                    />
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    <p className="text-sm text-[var(--text-muted)] py-6 text-center">
                        {t('common.none')}
                    </p>
                )
            ) : null}

            {displayTab === 'highlights' ? (
                <div className="flex flex-col gap-3">
                    {highlights.length ? (
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => handleExportBookNotes('md')}
                            >
                                {t('notes.exportMd')}
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => handleExportBookNotes('json')}
                            >
                                {t('notes.exportJson')}
                            </Button>
                        </div>
                    ) : null}

                    {highlights.length ? (
                        highlights.map(hl => (
                            <div
                                key={hl.id}
                                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 flex flex-col gap-2"
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <span
                                            className="w-2.5 h-2.5 rounded-full shrink-0"
                                            style={{
                                                backgroundColor: `var(--hl-${hl.color ?? 'amber'}-solid)`,
                                            }}
                                        />
                                        <span className="text-xs text-[var(--text-muted)] truncate">
                                            {Math.round(hl.locator.percentage * 100)}%
                                            {hl.locator.chapterTitle
                                                ? ` · ${hl.locator.chapterTitle}`
                                                : ''}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-1 shrink-0">
                                        <Button
                                            variant="plain"
                                            onClick={() => onEditAnnotation(hl)}
                                            className="px-2 py-0.5 rounded-md text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                                        >
                                            {t('common.edit')}
                                        </Button>
                                        <IconButton
                                            iconOnly
                                            icon={<IconTrash size={13} />}
                                            aria-label={t('common.delete')}
                                            onClick={async () => {
                                                const deleted = await removeAnnotationEntry(hl.id);
                                                if (!deleted) return;
                                                pushToast(t('reader.highlightDeleted'), 'info', 5200, {
                                                    label: t('common.undo'),
                                                    onClick: () => restoreAnnotationEntry(deleted),
                                                });
                                            }}
                                            className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                                        />
                                    </div>
                                </div>

                                <button
                                    type="button"
                                    onClick={() => jumpKeepOpen(hl.locator)}
                                    className="text-left cursor-pointer"
                                >
                                    <blockquote
                                        className="pl-2.5 border-l-2 text-sm text-[var(--text-primary)] m-0 leading-relaxed"
                                        style={{
                                            borderColor: `var(--hl-${hl.color ?? 'amber'}-solid)`,
                                            fontFamily: 'var(--font-serif)',
                                        }}
                                    >
                                        {hl.quote}
                                    </blockquote>
                                    {hl.note ? (
                                        <p className="mt-1.5 mb-0 text-xs text-[var(--text-secondary)]">
                                            {hl.note}
                                        </p>
                                    ) : null}
                                </button>
                            </div>
                        ))
                    ) : (
                        <p className="text-sm text-[var(--text-muted)] py-6 text-center">
                            {t('notes.empty')}
                        </p>
                    )}
                </div>
            ) : null}

            {displayTab === 'search' ? (
                <div className="flex flex-col gap-3">
                    {isSearching ? (
                        <p className="text-xs text-[var(--text-muted)]">{t('common.loading')}</p>
                    ) : null}

                    {!isSearching && localQuery.trim() && searchHits.length === 0 ? (
                        <p className="text-sm text-[var(--text-muted)] py-6 text-center">
                            {t('reader.searchEmpty')}
                        </p>
                    ) : null}

                    <div className="flex flex-col gap-2">
                        {searchHits.map(hit => {
                            const before = hit.excerpt.slice(0, hit.matchStart);
                            const match = hit.excerpt.slice(
                                hit.matchStart,
                                hit.matchStart + hit.matchLength,
                            );
                            const after = hit.excerpt.slice(hit.matchStart + hit.matchLength);
                            return (
                                <button
                                    key={hit.id}
                                    type="button"
                                    data-testid="reader-search-hit"
                                    onClick={() => jumpKeepOpen(hit.locator)}
                                    className="text-left rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 hover:border-[var(--accent)] cursor-pointer transition-colors"
                                >
                                    <div className="text-xs font-medium text-[var(--accent)] mb-1 truncate">
                                        {hit.chapterTitle}
                                    </div>
                                    <p className="text-xs text-[var(--text-secondary)] leading-relaxed m-0">
                                        {before}
                                        <mark className="bg-[var(--hl-amber)] text-[var(--text-primary)] px-0.5 rounded-xs">
                                            {match}
                                        </mark>
                                        {after}
                                    </p>
                                </button>
                            );
                        })}
                    </div>
                </div>
            ) : null}
        </Drawer>
    );
}
