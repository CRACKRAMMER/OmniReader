import { useMemo, useState, type DragEvent } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useStore } from '../../stores/createStore.ts';
import {
    computeShelfBooks,
    computeUnifiedBooks,
    importWebFiles,
    libraryStore,
} from '../../stores/libraryStore.ts';
import {
    navigateReaderTo,
    openBookInReader,
    readerStore,
    updateReaderPreferences,
} from '../../stores/readerStore.ts';
import { formatDurationCompact, statsStore } from '../../stores/statsStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type {
    AnnotationRecord,
    ShelfColumns,
    UnifiedBookItem,
    WorkspaceTab,
} from '../../types/index.ts';
import { getShelfGridClass } from '../../utils/format.ts';
import { Badge } from '../ui/Badge.tsx';
import { BookCover } from '../ui/BookCover.tsx';
import { Button } from '../ui/Button.tsx';
import { IconBookOpen, IconPlus, IconSettings } from '../ui/Icons.tsx';
import { BookContextMenu } from './BookContextMenu.tsx';
import { useBookContextTrigger, type BookContextTarget } from './useBookContextTrigger.ts';

export function DeskView({
    onOpenBook,
    onOpenDetail,
    onOpenImport,
    onOpenSettings,
    onSwitchTab,
}: {
    onOpenBook: (bookId: string) => void;
    onOpenDetail: (book: UnifiedBookItem) => void;
    onOpenImport: () => void;
    onOpenSettings: () => void;
    onSwitchTab: (tab: WorkspaceTab) => void;
}) {
    const { t } = useI18n();
    const lib = useStore(libraryStore);
    const { allAnnotations, preferences } = useStore(readerStore);
    const stats = useStore(statsStore);
    const [dragging, setDragging] = useState(false);
    const [contextTarget, setContextTarget] = useState<BookContextTarget | null>(null);
    const { getTriggerProps } = useBookContextTrigger(setContextTarget);
    const shelfColumns: ShelfColumns = preferences.shelfColumns ?? 3;

    const unified = useMemo(() => computeUnifiedBooks(lib), [lib]);
    const shelfBooks = useMemo(() => computeShelfBooks(lib), [lib]);
    const sortedRecent = useMemo(() => {
        const pool = shelfBooks.length > 0 ? shelfBooks : unified;
        return [...pool].sort((a, b) => {
            const ar = a.lastOpenedAt || a.updatedAt || a.addedAt;
            const br = b.lastOpenedAt || b.updatedAt || b.addedAt;
            return br - ar;
        });
    }, [shelfBooks, unified]);

    const heroBook = useMemo(() => {
        return (
            sortedRecent.find(b => b.readingStatus === 'reading') ??
            sortedRecent[0] ??
            null
        );
    }, [sortedRecent]);

    const booksById = useMemo(
        () => new Map(unified.map(b => [b.id, b])),
        [unified],
    );

    const recentNotes = useMemo(() => allAnnotations.slice(0, 5), [allAnnotations]);

    const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
        e.preventDefault();
        setDragging(false);
        const files = Array.from(e.dataTransfer.files).filter(f =>
            /\.(txt|md|markdown|epub|pdf)$/i.test(f.name),
        );
        if (!files.length) return;
        try {
            const imported = await importWebFiles(files);
            pushToast(t('import.done', { count: imported.length }), 'success');
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Import failed', 'error');
        }
    };

    const handleJumpToAnnotation = async (ann: AnnotationRecord) => {
        const opened = await openBookInReader(ann.bookId);
        if (opened) {
            navigateReaderTo(ann.locator, { recordHistory: false, immediate: true });
        }
    };

    return (
        <div
            className="flex flex-col gap-6 relative"
            data-testid="desk-view"
            onDragOver={e => {
                e.preventDefault();
                setDragging(true);
            }}
            onDragLeave={e => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                    setDragging(false);
                }
            }}
            onDrop={e => void handleDrop(e)}
        >
            {dragging ? (
                <div className="fixed inset-0 z-40 flex items-center justify-center bg-[var(--bg-overlay)] backdrop-blur-xs pointer-events-none">
                    <div className="rounded-2xl bg-[var(--bg-surface)] border-2 border-dashed border-[var(--accent)] px-8 py-6 text-base font-medium text-[var(--text-primary)] shadow-[var(--shadow-float)]">
                        {t('desk.dropHint')}
                    </div>
                </div>
            ) : null}

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                <section
                    className="lg:col-span-2 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 sm:p-5 shadow-[var(--shadow-card)] flex flex-col justify-between"
                    {...(heroBook ? getTriggerProps(heroBook) : {})}
                >
                    {heroBook ? (
                        <div className="flex flex-row gap-3.5 sm:gap-5 items-center">
                            <div
                                className="w-20 sm:w-28 shrink-0 cursor-pointer transition-transform hover:-translate-y-0.5"
                                onClick={() => onOpenBook(heroBook.id)}
                            >
                                <BookCover
                                    id={heroBook.id}
                                    remoteRef={heroBook.primaryRemoteRef}
                                    title={heroBook.title}
                                    author={heroBook.author}
                                    format={heroBook.format}
                                    localCoverBlob={heroBook.localCoverBlob}
                                    hasRemoteCover={heroBook.hasRemoteCover}
                                    updatedAt={heroBook.updatedAt}
                                    compact
                                />
                            </div>

                            <div className="flex-1 min-w-0 flex flex-col gap-1.5 sm:gap-2">
                                <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge tone="accent">{t('desk.heroLabel')}</Badge>
                                    <Badge>{heroBook.format.toUpperCase()}</Badge>
                                    {heroBook.hasRemoteCopy ? (
                                        <Badge tone="success">{t('shelf.badgeCloud')}</Badge>
                                    ) : null}
                                </div>

                                <h1
                                    className="text-base sm:text-xl font-bold text-[var(--text-primary)] leading-snug m-0 line-clamp-2"
                                    style={{ fontFamily: 'var(--font-serif)' }}
                                >
                                    {heroBook.title}
                                </h1>

                                {heroBook.author ? (
                                    <p className="text-xs sm:text-sm text-[var(--text-secondary)] m-0 truncate">
                                        {heroBook.author}
                                    </p>
                                ) : null}

                                <div className="flex items-center gap-2.5 mt-0.5">
                                    <div className="flex-1 h-1.5 rounded-full bg-[var(--bg-elevated)] overflow-hidden max-w-xs">
                                        <div
                                            className="h-full rounded-full bg-[var(--accent)] transition-all"
                                            style={{
                                                width: `${Math.min(
                                                    100,
                                                    Math.round(heroBook.progressPercentage * 100),
                                                )}%`,
                                            }}
                                        />
                                    </div>
                                    <span className="text-[11px] font-medium text-[var(--text-secondary)] tabular-nums shrink-0">
                                        {t('desk.completedPct', {
                                            pct: Math.round(heroBook.progressPercentage * 100),
                                        })}
                                    </span>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 mt-1">
                                    <Button
                                        size="sm"
                                        variant="primary"
                                        onClick={() => onOpenBook(heroBook.id)}
                                        data-testid="desk-resume-btn"
                                    >
                                        <IconBookOpen size={15} />
                                        {t('desk.continue')}
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => onOpenDetail(heroBook)}
                                    >
                                        {t('common.edit')}
                                    </Button>
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div className="flex flex-col items-start justify-center py-4 gap-3">
                            <Badge tone="accent">{t('app.subtitle')}</Badge>
                            <h1
                                className="text-2xl font-bold text-[var(--text-primary)] m-0"
                                style={{ fontFamily: 'var(--font-serif)' }}
                            >
                                {t('desk.emptyHeroTitle')}
                            </h1>
                            <p className="text-sm text-[var(--text-secondary)] max-w-xl leading-relaxed m-0">
                                {t('desk.emptyHeroDesc')}
                            </p>
                            <div className="flex flex-wrap gap-2.5 mt-2">
                                <Button variant="primary" onClick={onOpenImport}>
                                    <IconPlus size={16} />
                                    {t('nav.import')}
                                </Button>
                                <Button variant="secondary" onClick={onOpenSettings}>
                                    <IconSettings size={16} />
                                    {t('nav.settings')}
                                </Button>
                            </div>
                        </div>
                    )}
                </section>

                <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-5 shadow-[var(--shadow-card)] flex flex-col justify-between gap-4">
                    <div>
                        <div className="text-xs font-medium text-[var(--text-muted)]">
                            {t('desk.todayReading')}
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-baseline gap-2">
                            <span
                                className="text-3xl font-bold text-[var(--text-primary)] tabular-nums"
                                style={{ fontFamily: 'var(--font-serif)' }}
                            >
                                {formatDurationCompact(stats.todaySec)}
                            </span>
                            <Badge tone="accent">
                                {t('desk.streak', { days: stats.streakDays })}
                            </Badge>
                        </div>
                    </div>

                    <div className="grid grid-cols-3 gap-2 pt-3 border-t border-[var(--border-subtle)] text-center">
                        <div>
                            <div className="text-base font-bold text-[var(--text-primary)] tabular-nums">
                                {stats.statusCounts.totalBooks}
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)]">
                                {t('nav.shelf')}
                            </div>
                        </div>
                        <div>
                            <div className="text-base font-bold text-[var(--text-primary)] tabular-nums">
                                {allAnnotations.length}
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)]">
                                {t('nav.notes')}
                            </div>
                        </div>
                        <div>
                            <div className="text-base font-bold text-[var(--text-primary)] tabular-nums">
                                {stats.statusCounts.finished}
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)]">
                                {t('status.finished')}
                            </div>
                        </div>
                    </div>

                    <Button variant="ghost" size="sm" onClick={() => onSwitchTab('stats')}>
                        {t('nav.stats')} →
                    </Button>
                </section>
            </div>

            {sortedRecent.length > 0 ? (
                <section className="flex flex-col gap-3">
                    <div className="flex items-center justify-between gap-2">
                        <h2
                            className="text-lg font-bold text-[var(--text-primary)] m-0 truncate"
                            style={{ fontFamily: 'var(--font-serif)' }}
                        >
                            {t('desk.recentBooks')}
                        </h2>
                        <div className="flex items-center gap-2 shrink-0">
                            <div
                                data-testid="desk-columns-switcher"
                                className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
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
                                            data-testid={`desk-cols-${cols}`}
                                            onClick={() =>
                                                void updateReaderPreferences({
                                                    shelfColumns: cols,
                                                })
                                            }
                                            className={`px-1.5 py-0.5 rounded-md text-[11px] font-mono tabular-nums cursor-pointer transition-colors ${
                                                active
                                                    ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                                                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                            }`}
                                        >
                                            {cols}
                                        </button>
                                    );
                                })}
                            </div>
                            <Button variant="ghost" size="sm" onClick={() => onSwitchTab('shelf')}>
                                {t('nav.shelf')} →
                            </Button>
                        </div>
                    </div>

                    <div
                        data-testid="desk-book-grid"
                        data-shelf-columns={shelfColumns}
                        className={getShelfGridClass(shelfColumns)}
                    >
                        {sortedRecent.slice(0, shelfColumns * 2).map(book => {
                            const dlPct = lib.downloadingIds[book.id];
                            const compact = shelfColumns >= 3;
                            return (
                                <div
                                    key={book.id}
                                    data-testid={`desk-book-${book.id}`}
                                    {...getTriggerProps(book)}
                                    className={`group flex flex-col ${compact ? 'gap-1.5' : 'gap-2'}`}
                                >
                                    <div className="relative">
                                        <button
                                            type="button"
                                            onClick={() => onOpenBook(book.id)}
                                            className="w-full text-left cursor-pointer transition-transform group-hover:-translate-y-0.5 block"
                                        >
                                            <BookCover
                                                id={book.id}
                                                remoteRef={book.primaryRemoteRef}
                                                title={book.title}
                                                author={book.author}
                                                format={book.format}
                                                localCoverBlob={book.localCoverBlob}
                                                hasRemoteCover={book.hasRemoteCover}
                                                updatedAt={book.updatedAt}
                                                compact={compact}
                                            />
                                        </button>
                                        {dlPct !== undefined ? (
                                            <div className="absolute inset-0 rounded-lg bg-black/55 flex items-center justify-center text-xs font-semibold text-white">
                                                {dlPct}%
                                            </div>
                                        ) : null}
                                    </div>

                                    <div className="flex items-start justify-between gap-0.5 px-0.5">
                                        <div className="min-w-0">
                                            <div
                                                className={`${
                                                    shelfColumns === 4 ? 'text-[11px]' : 'text-xs'
                                                } font-semibold text-[var(--text-primary)] truncate`}
                                            >
                                                {book.title}
                                            </div>
                                            <div className="text-[10px] text-[var(--text-muted)] truncate tabular-nums">
                                                {Math.round(book.progressPercentage * 100)}%
                                            </div>
                                        </div>
                                        <Button
                                            variant="plain"
                                            onClick={() => onOpenDetail(book)}
                                            aria-label={t('detail.title')}
                                            className="px-1 py-0.5 rounded text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                                        >
                                            ···
                                        </Button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </section>
            ) : null}

            <section className="flex flex-col gap-3">
                <div className="flex items-center justify-between">
                    <h2
                        className="text-lg font-bold text-[var(--text-primary)] m-0"
                        style={{ fontFamily: 'var(--font-serif)' }}
                    >
                        {t('desk.recentNotes')}
                    </h2>
                    <Button variant="ghost" size="sm" onClick={() => onSwitchTab('notes')}>
                        {t('nav.notes')} →
                    </Button>
                </div>

                {recentNotes.length === 0 ? (
                    <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-5 text-sm text-[var(--text-secondary)]">
                        {t('desk.noNotes')}
                    </div>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        {recentNotes.map(ann => {
                            const book = booksById.get(ann.bookId);
                            const colorVar = ann.color
                                ? `var(--hl-${ann.color}-solid)`
                                : 'var(--accent)';
                            return (
                                <button
                                    key={ann.id}
                                    type="button"
                                    onClick={() => void handleJumpToAnnotation(ann)}
                                    className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 text-left shadow-[var(--shadow-card)] hover:border-[var(--accent)] transition-colors cursor-pointer flex flex-col gap-2"
                                >
                                    <div className="flex items-center justify-between gap-2 w-full">
                                        <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                                            {book?.title ?? ann.bookId}
                                        </span>
                                        <Badge>{Math.round(ann.locator.percentage * 100)}%</Badge>
                                    </div>
                                    <div
                                        className="pl-2.5 border-l-2 text-xs text-[var(--text-secondary)] line-clamp-2 leading-relaxed"
                                        style={{ borderColor: colorVar }}
                                    >
                                        {ann.quote || ann.note || 'Bookmark'}
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                )}
            </section>

            <BookContextMenu
                target={contextTarget}
                onClose={() => setContextTarget(null)}
                onOpenBook={onOpenBook}
                onOpenDetail={onOpenDetail}
            />
        </div>
    );
}
