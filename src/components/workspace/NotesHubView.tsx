import { Button as IconButton, Card, Input, Segmented, Textarea } from '@crackrammer/prism-design-react';
import { lazy, Suspense, useMemo, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useStore } from '../../stores/createStore.ts';
import { computeUnifiedBooks, libraryStore } from '../../stores/libraryStore.ts';
import {
    formatNotesAsJson,
    formatNotesAsMarkdown,
    navigateReaderTo,
    openBookInReader,
    readerStore,
    removeAnnotationEntry,
    updateAnnotationEntry,
} from '../../stores/readerStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type { AnnotationRecord, HighlightColor } from '../../types/index.ts';
import { exportTextFile } from '../../utils/fileExport.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { IconBookmark, IconDownload, IconSearch, IconTrash } from '../ui/Icons.tsx';
import { Modal } from '../ui/Modal.tsx';
import { Select } from '../ui/Select.tsx';

const NotesPreview = lazy(() => import('./NotesPreview.tsx'));

const COLORS: Array<{ key: HighlightColor; css: string }> = [
    { key: 'amber', css: 'var(--hl-amber-solid)' },
    { key: 'sage', css: 'var(--hl-sage-solid)' },
    { key: 'rose', css: 'var(--hl-rose-solid)' },
    { key: 'sky', css: 'var(--hl-sky-solid)' },
];

export function NotesHubView() {
    const { t } = useI18n();
    const { allAnnotations } = useStore(readerStore);
    const lib = useStore(libraryStore);

    const [preview, setPreview] = useState<string | null>(null);
    const [query, setQuery] = useState('');
    const [bookFilter, setBookFilter] = useState<string>('all');
    const [kindFilter, setKindFilter] = useState<'all' | 'bookmark' | 'highlight'>('all');
    const [colorFilter, setColorFilter] = useState<HighlightColor | 'all'>('all');
    const [editingId, setEditingId] = useState<string | null>(null);
    const [draftNote, setDraftNote] = useState('');
    const [deleteTarget, setDeleteTarget] = useState<AnnotationRecord | null>(null);

    const unifiedBooks = useMemo(() => computeUnifiedBooks(lib), [lib]);
    const booksById = useMemo(
        () => new Map(unifiedBooks.map(b => [b.id, b])),
        [unifiedBooks],
    );

    const annotatedBookIds = useMemo(() => {
        const set = new Set<string>();
        for (const a of allAnnotations) set.add(a.bookId);
        return Array.from(set);
    }, [allAnnotations]);

    const counts = useMemo(() => {
        let bookmark = 0;
        let highlight = 0;
        for (const ann of allAnnotations) {
            if (bookFilter !== 'all' && ann.bookId !== bookFilter) continue;
            if (ann.kind === 'bookmark') bookmark++;
            else highlight++;
        }
        return { all: bookmark + highlight, bookmark, highlight };
    }, [allAnnotations, bookFilter]);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        return allAnnotations.filter(ann => {
            if (bookFilter !== 'all' && ann.bookId !== bookFilter) return false;
            if (kindFilter !== 'all' && ann.kind !== kindFilter) return false;
            if (kindFilter !== 'bookmark' && colorFilter !== 'all' && ann.color !== colorFilter) {
                return false;
            }
            if (q) {
                const bookTitle = booksById.get(ann.bookId)?.title ?? '';
                const chapterTitle = ann.locator.chapterTitle ?? '';
                const hay = `${ann.quote} ${ann.note} ${bookTitle} ${chapterTitle}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });
    }, [allAnnotations, bookFilter, kindFilter, colorFilter, query, booksById]);

    const startEditing = (ann: AnnotationRecord) => {
        setEditingId(ann.id);
        setDraftNote(ann.note);
    };

    const saveNote = async (ann: AnnotationRecord) => {
        await updateAnnotationEntry(ann.id, { note: draftNote });
        setEditingId(null);
    };

    const handleJump = async (ann: AnnotationRecord) => {
        const opened = await openBookInReader(ann.bookId);
        if (opened) {
            navigateReaderTo(ann.locator, { recordHistory: false, immediate: true });
        }
    };

    const handleExportNotes = async (filename: string, content: string, mime: string) => {
        try {
            const outcome = await exportTextFile(filename, content, mime);
            if (outcome === 'copied') {
                pushToast(t('common.copied'), 'success');
            }
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Export failed', 'error');
        }
    };

    return (
        <div className="flex flex-col gap-5" data-testid="notes-hub-view">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <h1
                    className="text-2xl font-bold tracking-tight text-[var(--text-primary)] m-0"
                    style={{ fontFamily: 'var(--font-serif)' }}
                >
                    {t('notes.title')}
                </h1>

                <div className="flex flex-wrap items-center gap-2">
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={filtered.length === 0}
                        onClick={() => setPreview(formatNotesAsMarkdown(filtered, booksById))}
                        aria-label={t('notes.previewMd')}
                        data-testid="notes-preview-md"
                    >
                        <span className="sm:hidden">{t('notes.preview')}</span>
                        <span className="hidden sm:inline">{t('notes.previewMd')}</span>
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={filtered.length === 0}
                        onClick={() =>
                            void handleExportNotes(
                                'omnireader-notes.md',
                                formatNotesAsMarkdown(filtered, booksById),
                                'text/markdown;charset=utf-8',
                            )
                        }
                        aria-label={t('notes.exportMd')}
                        data-testid="notes-export-md"
                    >
                        <IconDownload size={14} />
                        <span className="sm:hidden">Markdown</span>
                        <span className="hidden sm:inline">{t('notes.exportMd')}</span>
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={filtered.length === 0}
                        onClick={() =>
                            void handleExportNotes(
                                'omnireader-notes.json',
                                formatNotesAsJson(filtered, booksById),
                                'application/json;charset=utf-8',
                            )
                        }
                        aria-label={t('notes.exportJson')}
                        data-testid="notes-export-json"
                    >
                        <IconDownload size={14} />
                        <span className="sm:hidden">JSON</span>
                        <span className="hidden sm:inline">{t('notes.exportJson')}</span>
                    </Button>
                </div>
            </div>

            {/* Unified Kind Tabs: All / Bookmarks / Highlights */}
            <div data-testid="notes-kind-tabs">
                <Segmented<'all' | 'bookmark' | 'highlight'>
                    aria-label={t('notes.title')}
                    value={kindFilter}
                    onChange={next => {
                        setKindFilter(next);
                        if (next === 'bookmark') setColorFilter('all');
                    }}
                    className="w-full sm:w-auto"
                    options={[
                        { value: 'all', label: `${t('notes.kindAll')} (${counts.all})` },
                        {
                            value: 'bookmark',
                            label: `${t('notes.kindBookmark')} (${counts.bookmark})`,
                        },
                        {
                            value: 'highlight',
                            label: `${t('notes.kindHighlight')} (${counts.highlight})`,
                        },
                    ]}
                />
            </div>

            <Card className="flex flex-wrap items-center gap-2.5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3.5 shadow-[var(--shadow-card)]">
                <div className="relative flex-1 min-w-[180px]">
                    <IconSearch
                        size={15}
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                    />
                    <Input
                        type="search"
                        nativeAppearance
                        value={query}
                        onChange={e => setQuery(e.target.value)}
                        placeholder={t('notes.searchPlaceholder')}
                        data-testid="notes-search-input"
                        className="w-full h-9 pl-9 pr-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                </div>

                <Select
                    value={bookFilter}
                    onChange={val => setBookFilter(val)}
                    ariaLabel="Filter by book"
                    testId="notes-book-filter"
                    size="sm"
                    className="min-w-[120px] max-w-full"
                    options={[
                        { value: 'all', label: t('common.all') },
                        ...annotatedBookIds.map(bid => ({
                            value: bid,
                            label: booksById.get(bid)?.title ?? bid,
                        })),
                    ]}
                />

                {kindFilter !== 'bookmark' ? (
                    <div className="flex flex-wrap items-center gap-1.5 pl-1">
                        <button
                            type="button"
                            onClick={() => setColorFilter('all')}
                            className={`px-2 py-1 rounded-md text-xs cursor-pointer ${
                                colorFilter === 'all'
                                    ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-medium'
                                    : 'text-[var(--text-muted)]'
                            }`}
                        >
                            {t('notes.colorAll')}
                        </button>
                        {COLORS.map(c => (
                            <button
                                key={c.key}
                                type="button"
                                onClick={() =>
                                    setColorFilter(prev => (prev === c.key ? 'all' : c.key))
                                }
                                aria-label={c.key}
                                className={`w-5 h-5 rounded-full cursor-pointer transition-transform ${
                                    colorFilter === c.key
                                        ? 'ring-2 ring-[var(--text-primary)] scale-110'
                                        : ''
                                }`}
                                style={{ backgroundColor: c.css }}
                            />
                        ))}
                    </div>
                ) : null}
            </Card>

            {filtered.length === 0 ? (
                <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)]">
                    {t('notes.empty')}
                </div>
            ) : (
                <div className="grid grid-cols-1 gap-3.5">
                    {filtered.map(ann => {
                        const book = booksById.get(ann.bookId);
                        const stripeColor =
                            COLORS.find(c => c.key === ann.color)?.css ?? 'var(--accent)';
                        const isEditing = editingId === ann.id;
                        const isBookmark = ann.kind === 'bookmark';

                        return (
                            <article
                                key={ann.id}
                                data-testid={`note-card-${ann.id}`}
                                data-annotation-kind={ann.kind}
                                className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 shadow-[var(--shadow-card)] flex flex-col gap-2.5 relative overflow-hidden"
                            >
                                <div
                                    className="absolute inset-y-0 left-0 w-1.5"
                                    style={{ backgroundColor: stripeColor }}
                                />

                                <div className="pl-2 flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1">
                                        {isBookmark ? (
                                            <IconBookmark
                                                size={14}
                                                filled
                                                className="text-[var(--accent)] shrink-0"
                                            />
                                        ) : null}
                                        <span className="text-xs font-semibold text-[var(--text-primary)] truncate max-w-full">
                                            {book?.title ?? ann.bookId}
                                        </span>
                                        {isBookmark ? (
                                            <Badge tone="accent">{t('notes.bookmarkLabel')}</Badge>
                                        ) : null}
                                        {ann.locator.chapterTitle ? (
                                            <span className="text-xs text-[var(--text-muted)] truncate max-w-full">
                                                · {ann.locator.chapterTitle}
                                            </span>
                                        ) : null}
                                        <Badge>{Math.round(ann.locator.percentage * 100)}%</Badge>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-1.5 max-w-full min-w-0">
                                        {ann.kind === 'highlight' ? (
                                            <div className="flex items-center gap-1 mr-1">
                                                {COLORS.map(c => (
                                                    <button
                                                        key={c.key}
                                                        type="button"
                                                        aria-label={`Color ${c.key}`}
                                                        onClick={() =>
                                                            void updateAnnotationEntry(ann.id, {
                                                                color: c.key,
                                                            })
                                                        }
                                                        className={`w-3.5 h-3.5 rounded-full cursor-pointer ${
                                                            ann.color === c.key
                                                                ? 'ring-2 ring-offset-1 ring-[var(--text-primary)]'
                                                                : 'opacity-55 hover:opacity-100'
                                                        }`}
                                                        style={{ backgroundColor: c.css }}
                                                    />
                                                ))}
                                            </div>
                                        ) : null}

                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            onClick={() => void handleJump(ann)}
                                            data-testid={`note-jump-${ann.id}`}
                                        >
                                            {t('notes.jumpToBook')}
                                        </Button>
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            onClick={() => startEditing(ann)}
                                            data-testid={`note-edit-${ann.id}`}
                                        >
                                            {t('common.edit')}
                                        </Button>
                                        <IconButton
                                            iconOnly
                                            icon={<IconTrash size={14} />}
                                            onClick={() => setDeleteTarget(ann)}
                                            aria-label={t('common.delete')}
                                            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                                        />
                                    </div>
                                </div>

                                {ann.quote ? (
                                    <blockquote
                                        className="pl-3 ml-2 border-l-2 text-sm text-[var(--text-primary)] leading-relaxed m-0"
                                        style={{
                                            borderColor: stripeColor,
                                            fontFamily: 'var(--font-serif)',
                                        }}
                                    >
                                        {ann.quote}
                                    </blockquote>
                                ) : null}

                                {isEditing ? (
                                    <div className="pl-2 flex flex-col gap-2">
                                        <Textarea
                                            rows={3}
                                            value={draftNote}
                                            onChange={e => setDraftNote(e.target.value)}
                                            placeholder={
                                                isBookmark
                                                    ? t('notes.bookmarkNotePlaceholder')
                                                    : t('notes.addOrEditNote')
                                            }
                                            data-testid={`note-editor-${ann.id}`}
                                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                        />
                                        <div className="flex flex-wrap items-center gap-2 justify-end">
                                            <Button
                                                size="sm"
                                                variant="secondary"
                                                onClick={() => setEditingId(null)}
                                            >
                                                {t('common.cancel')}
                                            </Button>
                                            <Button
                                                size="sm"
                                                variant="primary"
                                                onClick={() => void saveNote(ann)}
                                                data-testid={`note-save-${ann.id}`}
                                            >
                                                {t('common.save')}
                                            </Button>
                                        </div>
                                    </div>
                                ) : ann.note ? (
                                    <p className="pl-2 text-xs text-[var(--text-secondary)] bg-[var(--bg-elevated)]/70 rounded-lg px-3 py-2 m-0 leading-relaxed">
                                        {ann.note}
                                    </p>
                                ) : null}
                            </article>
                        );
                    })}
                </div>
            )}

            <Modal
                open={preview !== null}
                onClose={() => setPreview(null)}
                title={t('notes.previewMd')}
                maxWidthClass="max-w-3xl"
                testId="notes-preview-dialog"
            >
                {preview !== null && (
                    <>
                        <div className="flex justify-end mb-3">
                            <Button
                                size="sm"
                                data-testid="notes-preview-export"
                                onClick={() => void handleExportNotes(
                                    'omnireader-notes.md', preview, 'text/markdown;charset=utf-8',
                                )}
                            >
                                <IconDownload size={14} />
                                {t('notes.exportMd')}
                            </Button>
                        </div>
                        <Suspense fallback={<p role="status">{t('common.loading')}</p>}>
                            <NotesPreview text={preview} />
                        </Suspense>
                    </>
                )}
            </Modal>

            <ConfirmDialog
                open={Boolean(deleteTarget)}
                title={t('common.delete')}
                message={t('notes.deleteConfirm')}
                onCancel={() => setDeleteTarget(null)}
                onConfirm={async () => {
                    if (deleteTarget) {
                        await removeAnnotationEntry(deleteTarget.id);
                        setDeleteTarget(null);
                    }
                }}
            />
        </div>
    );
}
