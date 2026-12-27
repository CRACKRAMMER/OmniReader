import { Form, Input, Segmented, Textarea } from '@crackrammer/prism-design-react';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useStore } from '../../stores/createStore.ts';
import {
    addRemoteBookToShelf,
    bookEditTarget,
    deleteBookEverywhere,
    deleteBookFromRemote,
    ensureBookCachedLocally,
    evictLocalCacheForBook,
    getWritableLibrariesForSource,
    isLibraryQuotaFull,
    isMultiLibrarySource,
    isSourceClientWritable,
    libraryStore,
    pushLocalBookToSource,
    removeBookLocalRecord,
    removeRemoteBookFromShelf,
    updateBookCustomCover,
    updateBookMetadataAndState,
} from '../../stores/libraryStore.ts';
import { syncStore } from '../../stores/syncStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type {
    BookSourceConfig,
    BookVisibility,
    CollectionRecord,
    ReadingStatus,
    RemoteLibraryInfo,
    UnifiedBookItem,
} from '../../types/index.ts';
import { formatBytes, formatLibraryQuotaParts } from '../../utils/format.ts';
import { Badge } from '../ui/Badge.tsx';
import { BookCover } from '../ui/BookCover.tsx';
import { Button } from '../ui/Button.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Drawer } from '../ui/Drawer.tsx';
import { IconImage, IconUpload } from '../ui/Icons.tsx';
import { Select } from '../ui/Select.tsx';

async function drawSourceToJpegBlob(
    source: CanvasImageSource,
    naturalWidth: number,
    naturalHeight: number,
    fallback: Blob,
): Promise<Blob> {
    if (naturalWidth <= 0 || naturalHeight <= 0) return fallback;
    const maxSide = 640;
    const scale = Math.min(1, maxSide / Math.max(naturalWidth, naturalHeight));
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return fallback;
    ctx.drawImage(source, 0, 0, width, height);
    const blob = await new Promise<Blob | null>(resolve =>
        canvas.toBlob(resolve, 'image/jpeg', 0.86),
    );
    return blob ?? fallback;
}

async function compressCoverViaImageElement(file: File): Promise<Blob> {
    const objectUrl = URL.createObjectURL(file);
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Image decode failed'));
            el.src = objectUrl;
        });
        return await drawSourceToJpegBlob(img, img.naturalWidth, img.naturalHeight, file);
    } catch {
        return file;
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}

const ALLOWED_COVER_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/gif',
    'image/webp',
    'image/avif',
]);

const ALLOWED_COVER_EXT_RE = /\.(png|jpe?g|gif|webp|avif)$/i;

async function compressCoverImage(file: File): Promise<Blob> {
    const mime = file.type.split(';')[0].trim().toLowerCase();
    const validByMime = ALLOWED_COVER_MIMES.has(mime);
    const validByExt =
        (!mime || mime === 'application/octet-stream') && ALLOWED_COVER_EXT_RE.test(file.name);
    if (!validByMime && !validByExt) {
        throw new Error('Please choose a valid raster image file (PNG, JPEG, WebP, GIF, or AVIF)');
    }
    if (file.size > 12 * 1024 * 1024) {
        throw new Error('Cover image must be under 12 MiB');
    }
    if (typeof document === 'undefined') {
        return file;
    }
    if (typeof createImageBitmap === 'function') {
        try {
            const bitmap = await createImageBitmap(file);
            try {
                return await drawSourceToJpegBlob(bitmap, bitmap.width, bitmap.height, file);
            } finally {
                bitmap.close();
            }
        } catch {
            // Fall through to <img> element decode on Android WebViews with unsupported bitmap formats
        }
    }
    return compressCoverViaImageElement(file);
}

export function BookDetailDrawer({
    open = true,
    book,
    collections,
    onClose,
    onOpenBook,
}: {
    open?: boolean;
    book: UnifiedBookItem | null;
    collections: CollectionRecord[];
    onClose: () => void;
    onOpenBook: (bookId: string) => void;
}) {
    if (!book) return null;
    return (
        <BookDetailInner
            key={book.id}
            open={open}
            book={book}
            collections={collections}
            onClose={onClose}
            onOpenBook={onOpenBook}
        />
    );
}

function BookDetailInner({
    open,
    book,
    collections,
    onClose,
    onOpenBook,
}: {
    open: boolean;
    book: UnifiedBookItem;
    collections: CollectionRecord[];
    onClose: () => void;
    onOpenBook: (bookId: string) => void;
}) {
    const { t } = useI18n();
    const lib = useStore(libraryStore);
    const sync = useStore(syncStore);
    const [editTarget] = useState(() => bookEditTarget(book.primaryRemoteRef));
    const sourceTags = editTarget
        ? lib.remoteCatalogs[editTarget.sourceId]?.books.find(b => b.id === editTarget.remoteId)?.tags ?? []
        : book.tags;
    const originalTags = sourceTags.join(', ');
    const [draft, setDraft] = useState<{
        title?: string;
        author?: string;
        description?: string;
        tagsInput?: string;
        readingStatus?: ReadingStatus;
        selectedCols?: string[];
    }>({});
    const [busy, setBusy] = useState(false);
    const [discardIntent, setDiscardIntent] = useState<'close' | 'open' | null>(null);
    const [deleteAction, setDeleteAction] = useState<
        'everywhere' | 'remote-only' | 'local-only' | null
    >(null);
    const coverInputRef = useRef<HTMLInputElement | null>(null);

    const title = draft.title ?? book.title;
    const author = draft.author ?? book.author;
    const description = draft.description ?? book.description;
    const tagsInput = draft.tagsInput ?? originalTags;
    const readingStatus = draft.readingStatus ?? book.readingStatus;
    const selectedCols = draft.selectedCols ?? book.collectionIds;

    const isDirty = useMemo(() => {
        if (draft.title !== undefined && draft.title !== book.title) return true;
        if (draft.author !== undefined && draft.author !== book.author) return true;
        if (draft.description !== undefined && draft.description !== book.description) return true;
        if (draft.tagsInput !== undefined && draft.tagsInput !== originalTags) return true;
        if (draft.readingStatus !== undefined && draft.readingStatus !== book.readingStatus) {
            return true;
        }
        if (draft.selectedCols !== undefined) {
            const origCols = [...book.collectionIds].sort().join(',');
            const curCols = [...draft.selectedCols].sort().join(',');
            if (curCols !== origCols) return true;
        }
        return false;
    }, [draft, book, originalTags]);

    const requestExit = (intent: 'close' | 'open') => {
        if (busy) return;
        if (isDirty) {
            setDiscardIntent(intent);
            return;
        }
        onClose();
        if (intent === 'open') onOpenBook(book.id);
    };

    const pushableEntries = useMemo(() => {
        const list: Array<{
            source: BookSourceConfig;
            isMultiLib: boolean;
            availableLibraries: RemoteLibraryInfo[];
        }> = [];
        for (const s of sync.sources) {
            if (!isSourceClientWritable(lib, s)) continue;
            if (isMultiLibrarySource(s)) {
                const existingRef = book.remoteRefs.find(r => r.sourceId === s.id);
                const existingLibIds = new Set(existingRef?.libraryIds ?? []);
                const availableLibraries = getWritableLibrariesForSource(lib, s.id).filter(
                    l => !existingLibIds.has(l.id),
                );
                if (availableLibraries.length > 0) {
                    list.push({ source: s, isMultiLib: true, availableLibraries });
                }
            } else if (!book.remoteRefs.some(r => r.sourceId === s.id)) {
                list.push({ source: s, isMultiLib: false, availableLibraries: [] });
            }
        }
        return list;
    }, [sync.sources, lib, book.remoteRefs]);

    const [pushTargetId, setPushTargetId] = useState('');
    const [pushLibraryId, setPushLibraryId] = useState('');
    const [pushVisibility, setPushVisibility] = useState<BookVisibility>('private');
    const effectivePushEntry =
        pushTargetId ? pushableEntries.find(e => e.source.id === pushTargetId) ?? null : pushableEntries[0] ?? null;
    const effectivePushSourceId = effectivePushEntry?.source.id ?? '';
    const effectivePushSource = effectivePushEntry?.source;
    const isPushMultiLib = Boolean(effectivePushEntry?.isMultiLib);
    const pushAvailableLibraries = effectivePushEntry?.availableLibraries ?? [];
    const effectivePushLibraryId = isPushMultiLib
        ? pushAvailableLibraries.some(l => l.id === pushLibraryId)
            ? pushLibraryId
            : pushLibraryId ? '' : (pushAvailableLibraries[0]?.id ?? '')
        : '';
    const selectedPushLibrary =
        pushAvailableLibraries.find(l => l.id === effectivePushLibraryId) ?? null;
    const canPushPublic = Boolean(
        !isPushMultiLib &&
            effectivePushSource?.grantedCapabilities.includes('catalog.write.public'),
    );

    const canEditRemote = Boolean(book.primaryRemoteRef?.canEdit);
    const canDeleteRemote = book.remoteRefs.some(r => r.canDelete);

    const handlePushToSource = async () => {
        if (!effectivePushSourceId) return;
        if (isPushMultiLib && !effectivePushLibraryId) return;
        setBusy(true);
        try {
            const res = await pushLocalBookToSource(
                book.id,
                effectivePushSourceId,
                isPushMultiLib
                    ? { libraryId: effectivePushLibraryId }
                    : { visibility: canPushPublic ? pushVisibility : 'private' },
            );
            pushToast(
                res.status === 'already_exists'
                    ? t('detail.pushAlreadyExists')
                    : t('detail.pushDone'),
                'success',
            );
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Push failed', 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleToggleShelf = async () => {
        setBusy(true);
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
        } finally {
            setBusy(false);
        }
    };

    const handleCoverFile = async (file: File | undefined) => {
        if (!file) return;
        setBusy(true);
        try {
            const compressed = await compressCoverImage(file);
            await updateBookCustomCover(book.id, compressed, editTarget);
            pushToast(t('detail.coverUpdated'), 'success');
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Cover update failed', 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleResetCover = async () => {
        setBusy(true);
        try {
            await updateBookCustomCover(book.id, undefined, editTarget);
            pushToast(t('detail.coverReset'), 'info');
        } finally {
            setBusy(false);
        }
    };

    const toggleCollection = (id: string) => {
        setDraft(prev => {
            const base = prev.selectedCols ?? book.collectionIds;
            return {
                ...prev,
                selectedCols: base.includes(id) ? base.filter(c => c !== id) : [...base, id],
            };
        });
    };

    const handleSave = async (e: FormEvent) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        try {
            const tags = tagsInput
                .split(',')
                .map(s => s.trim())
                .filter(Boolean);
            // The shelf merges metadata from several sources. Send only the user's edits.
            const patch = {
                ...(draft.title !== undefined && title.trim() && title.trim() !== book.title ? { title: title.trim() } : {}),
                ...(draft.author !== undefined && author.trim() !== book.author ? { author: author.trim() } : {}),
                ...(draft.description !== undefined && description.trim() !== book.description
                    ? { description: description.trim() } : {}),
                ...(draft.tagsInput !== undefined && tags.join(', ') !== originalTags ? { tags } : {}),
                ...(draft.readingStatus !== undefined && readingStatus !== book.readingStatus ? { readingStatus } : {}),
                ...(draft.selectedCols !== undefined ? { collectionIds: selectedCols } : {}),
            };
            if (Object.keys(patch).length) await updateBookMetadataAndState(book.id, patch, editTarget);
            setDraft({});
            pushToast(t('common.save'), 'success');
            onClose();
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Save failed', 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleCache = async () => {
        setBusy(true);
        try {
            await ensureBookCachedLocally(book.id);
            pushToast(t('shelf.badgeLocal'), 'success');
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Download failed', 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleEvict = async () => {
        setBusy(true);
        try {
            await evictLocalCacheForBook(book.id);
            pushToast(t('shelf.batchEvict'), 'info');
        } finally {
            setBusy(false);
        }
    };

    const handleDeleteConfirmed = async () => {
        if (!deleteAction) return;
        setBusy(true);
        try {
            if (deleteAction === 'everywhere') {
                await deleteBookEverywhere(book.id);
            } else if (deleteAction === 'remote-only') {
                await deleteBookFromRemote(book.id);
            } else {
                await removeBookLocalRecord(book.id);
            }
            setDeleteAction(null);
            onClose();
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Delete failed', 'error');
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <Drawer
                open={open}
                onClose={() => requestExit('close')}
                title={t('detail.title')}
                testId="book-detail-drawer"
            >
                <div className="flex flex-col sm:flex-row gap-4 mb-5">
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
                        className="w-24 sm:w-24 shrink-0"
                    />
                    <div className="min-w-0 flex-1 flex flex-col gap-1.5">
                        <h3 className="text-base font-semibold text-[var(--text-primary)] leading-snug line-clamp-2 m-0">
                            {book.title}
                        </h3>
                        <p className="text-xs text-[var(--text-secondary)] truncate m-0">
                            {book.filename}
                        </p>
                        <div className="flex flex-wrap gap-1.5 mt-1">
                            <Badge>{book.format.toUpperCase()}</Badge>
                            <Badge>{formatBytes(book.size)}</Badge>
                            {book.pageCount ? <Badge>{book.pageCount} p</Badge> : null}
                            {book.hasRemoteCopy && book.hasLocalPayload ? (
                                <Badge tone="success">{t('shelf.badgeBoth')}</Badge>
                            ) : book.hasLocalPayload ? (
                                <Badge tone="accent">{t('shelf.badgeLocal')}</Badge>
                            ) : (
                                <Badge>{t('shelf.badgeCloud')}</Badge>
                            )}
                            {book.remoteRefs.map(ref => (
                                <Badge key={`${ref.sourceId}:${ref.remoteId}`}>
                                    {ref.sourceName} ·{' '}
                                    {ref.visibility === 'public'
                                        ? t('shelf.badgePublic')
                                        : t('shelf.badgePrivate')}
                                </Badge>
                            ))}
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                            <Button
                                variant="primary"
                                size="sm"
                                disabled={busy}
                                onClick={() => requestExit('open')}
                                data-testid="detail-open-book"
                            >
                                {t('common.open')}
                            </Button>
                            <input
                                ref={coverInputRef}
                                type="file"
                                accept="image/png,image/jpeg,image/webp,image/avif,image/gif"
                                className="hidden"
                                onChange={e => {
                                    const file = e.target.files?.[0];
                                    e.target.value = '';
                                    void handleCoverFile(file);
                                }}
                            />
                            <Button
                                variant="secondary"
                                size="sm"
                                disabled={busy}
                                onClick={() => coverInputRef.current?.click()}
                                data-testid="detail-change-cover-btn"
                            >
                                <IconImage size={13} />
                                {t('detail.changeCover')}
                            </Button>
                            {book.hasLocalCover || book.localCoverBlob ? (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleResetCover()}
                                    data-testid="detail-reset-cover-btn"
                                >
                                    {t('detail.resetCover')}
                                </Button>
                            ) : null}
                        </div>
                    </div>
                </div>

                {book.metadataError ? (
                    <div className="mb-4 rounded-xl bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)]">
                        {t('detail.metadataWarning', { msg: book.metadataError })}
                    </div>
                ) : null}

                {book.hasRemoteCopy && !canEditRemote ? (
                    <div
                        data-testid="detail-readonly-notice"
                        className="mb-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)]"
                    >
                        {t('detail.readonlyRemote')}
                    </div>
                ) : null}

                <Form onSubmit={e => void handleSave(e)} className="flex flex-col gap-4">
                    <label className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-[var(--text-secondary)]">
                            {t('detail.bookTitle')}
                        </span>
                        <Input
                            type="text"
                            value={title}
                            disabled={busy}
                            onChange={e => setDraft(prev => ({ ...prev, title: e.target.value }))}
                            data-testid="detail-title-input"
                            className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                    </label>

                    <label className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-[var(--text-secondary)]">
                            {t('detail.author')}
                        </span>
                        <Input
                            type="text"
                            value={author}
                            disabled={busy}
                            onChange={e => setDraft(prev => ({ ...prev, author: e.target.value }))}
                            className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                    </label>

                    <label className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-[var(--text-secondary)]">
                            {t('detail.tags')}
                        </span>
                        <Input
                            type="text"
                            value={tagsInput}
                            disabled={busy}
                            onChange={e => setDraft(prev => ({ ...prev, tagsInput: e.target.value }))}
                            className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                    </label>

                    <fieldset disabled={busy} className="flex flex-col gap-1.5 text-xs">
                        <span className="font-medium text-[var(--text-secondary)]">
                            {t('detail.readingStatus')}
                        </span>
                        <Segmented<ReadingStatus>
                            aria-label={t('detail.readingStatus')}
                            value={readingStatus}
                            onChange={val => setDraft(prev => ({ ...prev, readingStatus: val }))}
                            options={[
                                { value: 'unread', label: t('status.unread') },
                                { value: 'reading', label: t('status.reading') },
                                { value: 'finished', label: t('status.finished') },
                            ]}
                        />
                    </fieldset>

                    {collections.length > 0 ? (
                        <div className="flex flex-col gap-1.5 text-xs">
                            <span className="font-medium text-[var(--text-secondary)]">
                                {t('detail.collections')}
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                                {collections.map(col => {
                                    const checked = selectedCols.includes(col.id);
                                    return (
                                        <button
                                            key={col.id}
                                            type="button"
                                            disabled={busy}
                                            onClick={() => toggleCollection(col.id)}
                                            data-testid={`detail-col-${col.id}`}
                                            className={`px-2.5 py-1 rounded-full text-xs border transition-colors cursor-pointer ${
                                                checked
                                                    ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-transparent'
                                                    : 'bg-[var(--bg-canvas)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:border-[var(--accent)]'
                                            }`}
                                        >
                                            {col.name}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    ) : null}

                    <label className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-[var(--text-secondary)]">
                            {t('detail.description')}
                        </span>
                        <Textarea
                            rows={3}
                            value={description}
                            disabled={busy}
                            onChange={e => setDraft(prev => ({ ...prev, description: e.target.value }))}
                            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)] resize-none"
                        />
                    </label>

                    <Button
                        type="submit"
                        variant="primary"
                        disabled={busy}
                        data-testid="detail-save-btn"
                    >
                        {t('common.save')}
                    </Button>
                </Form>

                <div className="mt-6 pt-5 border-t border-[var(--border-subtle)] flex flex-col gap-2.5">
                    {book.hasLocalPayload && pushableEntries.length > 0 ? (
                        <div
                            data-testid="detail-push-source-box"
                            className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2.5"
                        >
                            <div className="text-xs font-semibold text-[var(--text-primary)]">
                                {t('detail.pushToSource')}
                            </div>
                            <div className="flex flex-col gap-2">
                                <div className="flex flex-col gap-1 text-xs">
                                    <span className="font-medium text-[var(--text-secondary)]">
                                        {t('detail.pushTarget')}
                                    </span>
                                    <Select
                                        value={effectivePushSourceId}
                                        onChange={val => {
                                            setPushTargetId(val);
                                            setPushLibraryId('');
                                        }}
                                        ariaLabel={t('detail.pushTarget')}
                                        testId="detail-push-source-select"
                                        size="sm"
                                        className="w-full bg-[var(--bg-surface)]"
                                        options={pushableEntries.map(entry => ({
                                            value: entry.source.id,
                                            label: entry.source.name,
                                        }))}
                                    />
                                </div>

                                {isPushMultiLib && pushAvailableLibraries.length > 0 ? (
                                    <div className="flex flex-col gap-1 text-xs">
                                        <span className="font-medium text-[var(--text-secondary)]">
                                            {t('detail.pushTargetLibrary')}
                                        </span>
                                        <Select
                                            value={effectivePushLibraryId}
                                            onChange={setPushLibraryId}
                                            ariaLabel={t('detail.pushTargetLibrary')}
                                            testId="detail-push-library-select"
                                            size="sm"
                                            className="w-full bg-[var(--bg-surface)]"
                                            options={pushAvailableLibraries.map(l => {
                                                const visLabel =
                                                    l.visibility === 'public'
                                                        ? t('library.publicBadge')
                                                        : t('library.privateBadge');
                                                const quota = formatLibraryQuotaParts(
                                                    l,
                                                    t('import.quotaUnlimited'),
                                                );
                                                return {
                                                    value: l.id,
                                                    label: `${l.name} (${visLabel})`,
                                                    description: t('import.quotaUsage', quota),
                                                };
                                            })}
                                        />
                                        {selectedPushLibrary ? (
                                            <div
                                                data-testid="detail-push-quota"
                                                className="flex flex-col gap-0.5 text-[11px] text-[var(--text-muted)] px-0.5"
                                            >
                                                <span>
                                                    {t(
                                                        'import.quotaUsage',
                                                        formatLibraryQuotaParts(
                                                            selectedPushLibrary,
                                                            t('import.quotaUnlimited'),
                                                        ),
                                                    )}
                                                </span>
                                                {isLibraryQuotaFull(selectedPushLibrary) ? (
                                                    <span
                                                        role="status"
                                                        className="text-[var(--danger)] font-medium"
                                                    >
                                                        {t('import.quotaFullWarning')}
                                                    </span>
                                                ) : null}
                                            </div>
                                        ) : null}
                                    </div>
                                ) : canPushPublic ? (
                                    <div className="flex flex-col gap-1 text-xs">
                                        <span className="font-medium text-[var(--text-secondary)]">
                                            {t('import.visibility')}
                                        </span>
                                        <Select<BookVisibility>
                                            value={pushVisibility}
                                            onChange={setPushVisibility}
                                            ariaLabel={t('import.visibility')}
                                            testId="detail-push-visibility-select"
                                            size="sm"
                                            className="w-full bg-[var(--bg-surface)]"
                                            options={[
                                                { value: 'private', label: t('shelf.badgePrivate') },
                                                { value: 'public', label: t('shelf.badgePublic') },
                                            ]}
                                        />
                                    </div>
                                ) : null}

                                <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={busy}
                                    onClick={() => void handlePushToSource()}
                                    data-testid="detail-push-source-btn"
                                    className="w-full"
                                >
                                    <IconUpload size={13} />
                                    {t('detail.pushBtn')}
                                </Button>
                            </div>
                        </div>
                    ) : null}

                    {book.hasRemoteCopy ? (
                        <Button
                            variant="secondary"
                            onClick={() => void handleToggleShelf()}
                            disabled={busy}
                            data-testid="detail-toggle-shelf-btn"
                        >
                            {book.onShelf
                                ? t('detail.removeFromShelf')
                                : t('library.addToShelf')}
                        </Button>
                    ) : null}

                    {!book.hasLocalPayload && book.hasRemoteCopy ? (
                        <Button
                            variant="secondary"
                            onClick={() => void handleCache()}
                            disabled={busy}
                        >
                            {t('detail.cacheBook')}
                        </Button>
                    ) : null}

                    {book.hasLocalPayload && book.hasRemoteCopy ? (
                        <Button
                            variant="secondary"
                            onClick={() => void handleEvict()}
                            disabled={busy}
                        >
                            {t('detail.evictCache')}
                        </Button>
                    ) : null}

                    {canDeleteRemote || book.hasLocalPayload || !book.hasRemoteCopy ? (
                        <Button
                            variant="danger"
                            onClick={() =>
                                setDeleteAction(
                                    canDeleteRemote
                                        ? book.hasLocalPayload
                                            ? 'everywhere'
                                            : 'remote-only'
                                        : 'local-only',
                                )
                            }
                            disabled={busy}
                            data-testid="detail-delete-btn"
                        >
                            {canDeleteRemote
                                ? book.hasLocalPayload
                                    ? t('detail.deleteEverywhere')
                                    : t('detail.moveToTrash')
                                : t('detail.removeLocal')}
                        </Button>
                    ) : null}

                    {canDeleteRemote && book.hasLocalPayload ? (
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setDeleteAction('remote-only')}
                            disabled={busy}
                            data-testid="detail-trash-cloud-only-btn"
                        >
                            {t('detail.trashCloudOnly')}
                        </Button>
                    ) : null}
                </div>
            </Drawer>

            <ConfirmDialog
                open={deleteAction !== null}
                title={
                    deleteAction === 'remote-only'
                        ? t('detail.trashCloudOnly')
                        : deleteAction === 'everywhere'
                          ? t('detail.deleteEverywhere')
                          : t('detail.removeLocal')
                }
                message={
                    deleteAction === 'remote-only'
                        ? t('detail.trashCloudOnlyConfirm', { title: book.title })
                        : deleteAction === 'everywhere'
                          ? t('detail.deleteConfirm', { title: book.title })
                          : t('detail.removeLocalConfirm', { title: book.title })
                }
                busy={busy}
                onCancel={() => setDeleteAction(null)}
                onConfirm={handleDeleteConfirmed}
            />
            <ConfirmDialog
                open={discardIntent !== null}
                title={t('common.close')}
                message={t('detail.unsavedConfirm')}
                onCancel={() => setDiscardIntent(null)}
                onConfirm={() => {
                    setDiscardIntent(null);
                    setDraft({});
                    onClose();
                    if (discardIntent === 'open') onOpenBook(book.id);
                }}
            />
        </>
    );
}
