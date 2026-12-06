import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n/index.ts';
import {
    addRemoteBookToShelf,
    batchUpdateLibraryBooks,
    deleteBookEverywhere,
    deleteBookFromRemote,
    ensureBookCachedLocally,
    evictLocalCacheForBook,
    removeBookLocalRecord,
    removeRemoteBookFromShelf,
} from '../../stores/libraryStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type { ReadingStatus, UnifiedBookItem } from '../../types/index.ts';
import { BookCover } from '../ui/BookCover.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import {
    IconBookOpen,
    IconCheck,
    IconClose,
    IconDownload,
    IconLayers,
    IconPlus,
    IconSliders,
    IconTrash,
} from '../ui/Icons.tsx';
import type { BookContextTarget } from './useBookContextTrigger.ts';

interface MenuActionItem {
    key: string;
    testId: string;
    label: string;
    icon: ReactNode;
    danger?: boolean;
    separatorBefore?: boolean;
    onSelect: () => void | Promise<void>;
}

type DeleteMode = 'local-only' | 'remote-only' | 'everywhere';

export function BookContextMenu({
    target,
    onClose,
    onOpenBook,
    onOpenDetail,
    onEnterSelectMode,
}: {
    target: BookContextTarget | null;
    onClose: () => void;
    onOpenBook: (bookId: string) => void;
    onOpenDetail: (book: UnifiedBookItem) => void;
    onEnterSelectMode?: (bookId: string) => void;
}) {
    const { t } = useI18n();
    const menuRef = useRef<HTMLDivElement | null>(null);
    const [pendingDelete, setPendingDelete] = useState<{
        book: UnifiedBookItem;
        mode: DeleteMode;
    } | null>(null);
    const [deleteBusy, setDeleteBusy] = useState(false);

    useLayoutEffect(() => {
        if (!target || target.mode !== 'cursor') return;
        const el = menuRef.current;
        if (!el) return;
        const margin = 12;
        const width = el.offsetWidth || 224;
        const height = el.offsetHeight || 320;
        const maxLeft = Math.max(margin, window.innerWidth - width - margin);
        const maxTop = Math.max(margin, window.innerHeight - height - margin);
        el.style.left = `${Math.min(Math.max(margin, target.x), maxLeft)}px`;
        el.style.top = `${Math.min(Math.max(margin, target.y), maxTop)}px`;
    }, [target]);

    const onCloseRef = useRef(onClose);
    const openedAtRef = useRef(0);
    useEffect(() => {
        onCloseRef.current = onClose;
    }, [onClose]);

    useEffect(() => {
        if (!target) return;
        openedAtRef.current = Date.now();
        const el = menuRef.current;
        const focusFirst = requestAnimationFrame(() => {
            el?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
        });
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                onCloseRef.current();
                return;
            }
            if (!el) return;
            const items = Array.from(
                el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
            );
            if (!items.length) return;
            const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                items[(currentIdx + 1) % items.length]?.focus();
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                items[(currentIdx - 1 + items.length) % items.length]?.focus();
            } else if (e.key === 'Home') {
                e.preventDefault();
                items[0]?.focus();
            } else if (e.key === 'End') {
                e.preventDefault();
                items[items.length - 1]?.focus();
            }
        };
        const onResize = () => {
            if (target.mode === 'cursor') {
                onCloseRef.current();
            }
        };
        const onNativeBack = (e: Event) => {
            e.preventDefault();
            onCloseRef.current();
        };
        window.addEventListener('keydown', onKeyDown);
        if (target.mode === 'cursor') {
            window.addEventListener('resize', onResize);
        }
        window.addEventListener('omnireader-back', onNativeBack);
        return () => {
            cancelAnimationFrame(focusFirst);
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('resize', onResize);
            window.removeEventListener('omnireader-back', onNativeBack);
        };
    }, [target]);

    const handleDeleteConfirm = async () => {
        if (!pendingDelete) return;
        setDeleteBusy(true);
        try {
            if (pendingDelete.mode === 'everywhere') {
                await deleteBookEverywhere(pendingDelete.book.id);
            } else if (pendingDelete.mode === 'remote-only') {
                await deleteBookFromRemote(pendingDelete.book.id);
            } else {
                await removeBookLocalRecord(pendingDelete.book.id);
            }
            setPendingDelete(null);
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Delete failed', 'error');
        } finally {
            setDeleteBusy(false);
        }
    };

    const buildActions = (book: UnifiedBookItem): MenuActionItem[] => {
        const items: MenuActionItem[] = [];
        const canDeleteRemote = book.remoteRefs.some(r => r.canDelete);
        const canDeleteLocalOnly = !book.hasRemoteCopy;

        items.push({
            key: 'read',
            testId: 'ctx-action-read',
            label: book.progressPercentage > 0 ? t('context.continueRead') : t('context.read'),
            icon: <IconBookOpen size={15} />,
            onSelect: () => {
                onClose();
                onOpenBook(book.id);
            },
        });

        items.push({
            key: 'details',
            testId: 'ctx-action-details',
            label: t('context.details'),
            icon: <IconSliders size={15} />,
            onSelect: () => {
                onClose();
                onOpenDetail(book);
            },
        });

        const allStatusOptions: Array<{ status: ReadingStatus; label: string }> = [
            { status: 'reading', label: t('context.markReading') },
            { status: 'finished', label: t('context.markFinished') },
            { status: 'unread', label: t('context.markUnread') },
        ];
        const statusOptions = allStatusOptions.filter(opt => opt.status !== book.readingStatus);

        statusOptions.forEach((opt, idx) => {
            items.push({
                key: `status-${opt.status}`,
                testId: `ctx-action-status-${opt.status}`,
                label: opt.label,
                icon: <IconCheck size={15} />,
                separatorBefore: idx === 0,
                onSelect: async () => {
                    onClose();
                    try {
                        await batchUpdateLibraryBooks([book.id], { readingStatus: opt.status });
                        pushToast(t('common.save'), 'success');
                    } catch (err) {
                        pushToast(err instanceof Error ? err.message : 'Update failed', 'error');
                    }
                },
            });
        });

        if (book.hasRemoteCopy) {
            items.push({
                key: 'toggle-shelf',
                testId: 'ctx-action-toggle-shelf',
                label: book.onShelf ? t('shelf.removeFromShelf') : t('library.addToShelf'),
                icon: book.onShelf ? <IconClose size={15} /> : <IconPlus size={15} />,
                separatorBefore: true,
                onSelect: async () => {
                    onClose();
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
                },
            });

            if (book.hasLocalPayload) {
                items.push({
                    key: 'evict',
                    testId: 'ctx-action-evict',
                    label: t('context.evictCache'),
                    icon: <IconTrash size={15} />,
                    onSelect: async () => {
                        onClose();
                        try {
                            await evictLocalCacheForBook(book.id);
                            pushToast(t('shelf.batchEvict'), 'info');
                        } catch (err) {
                            pushToast(err instanceof Error ? err.message : 'Evict failed', 'error');
                        }
                    },
                });
            } else {
                items.push({
                    key: 'cache',
                    testId: 'ctx-action-cache',
                    label: t('library.downloadCache'),
                    icon: <IconDownload size={15} />,
                    onSelect: async () => {
                        onClose();
                        try {
                            await ensureBookCachedLocally(book.id);
                            pushToast(t('library.cached'), 'success');
                        } catch (err) {
                            pushToast(
                                err instanceof Error ? err.message : 'Download failed',
                                'error',
                            );
                        }
                    },
                });
            }
        }

        if (onEnterSelectMode) {
            items.push({
                key: 'multiselect',
                testId: 'ctx-action-multiselect',
                label: t('context.multiSelect'),
                icon: <IconLayers size={15} />,
                separatorBefore: !book.hasRemoteCopy,
                onSelect: () => {
                    onClose();
                    onEnterSelectMode(book.id);
                },
            });
        }

        if (canDeleteLocalOnly || canDeleteRemote) {
            const deleteMode: DeleteMode = canDeleteRemote
                ? book.hasLocalPayload
                    ? 'everywhere'
                    : 'remote-only'
                : 'local-only';
            items.push({
                key: 'delete',
                testId: 'ctx-action-delete',
                label: t('context.deleteBook'),
                icon: <IconTrash size={15} />,
                danger: true,
                separatorBefore: true,
                onSelect: () => {
                    onClose();
                    setPendingDelete({ book, mode: deleteMode });
                },
            });
        }

        return items;
    };

    const overlay =
        target && typeof document !== 'undefined'
            ? createPortal(
                  target.mode === 'cursor' ? (
                      <div
                          className="fixed inset-0 z-[70]"
                          onClick={onClose}
                          onContextMenu={e => {
                              e.preventDefault();
                              onClose();
                          }}
                      >
                          <div
                              ref={menuRef}
                              role="menu"
                              aria-label={target.book.title}
                              data-testid="book-context-menu"
                              onClick={e => e.stopPropagation()}
                              style={{
                                  left: `${Math.max(12, target.x)}px`,
                                  top: `${Math.max(12, target.y)}px`,
                              }}
                              className="fixed w-56 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-[var(--shadow-float)] py-1.5 text-sm text-[var(--text-primary)] overflow-hidden"
                          >
                              <div className="px-3 py-1.5 border-b border-[var(--border-subtle)] mb-1">
                                  <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
                                      {target.book.title}
                                  </div>
                                  <div className="text-[11px] text-[var(--text-muted)] truncate">
                                      {target.book.author || target.book.format.toUpperCase()}
                                  </div>
                              </div>
                              {buildActions(target.book).map(item => (
                                  <div key={item.key}>
                                      {item.separatorBefore ? (
                                          <div
                                              role="separator"
                                              className="my-1 border-t border-[var(--border-subtle)]"
                                          />
                                      ) : null}
                                      <button
                                          type="button"
                                          role="menuitem"
                                          data-testid={item.testId}
                                          onClick={() => void item.onSelect()}
                                          className={`w-full flex items-center gap-2.5 px-3 py-2 text-left text-xs font-medium cursor-pointer transition-colors outline-none focus-visible:bg-[var(--bg-elevated)] ${
                                              item.danger
                                                  ? 'text-[var(--danger)] hover:bg-[var(--danger-soft)]'
                                                  : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                                          }`}
                                      >
                                          <span className="shrink-0 opacity-85">{item.icon}</span>
                                          <span className="truncate">{item.label}</span>
                                      </button>
                                  </div>
                              ))}
                          </div>
                      </div>
                  ) : (
                      <div
                          className="fixed inset-0 z-[70] flex items-end justify-center bg-black/45 backdrop-blur-[2px]"
                          onClick={() => {
                              if (Date.now() - openedAtRef.current < 300) return;
                              onCloseRef.current();
                          }}
                      >
                          <div
                              ref={menuRef}
                              role="dialog"
                              aria-modal="true"
                              aria-label={target.book.title}
                              data-testid="book-action-sheet"
                              onClick={e => e.stopPropagation()}
                              className="w-full max-w-lg rounded-t-2xl bg-[var(--bg-surface)] border-t border-[var(--border-subtle)] shadow-[var(--shadow-float)] px-4 pt-2.5 pb-[max(1rem,env(safe-area-inset-bottom))] max-h-[82vh] overflow-y-auto"
                          >
                              <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-[var(--border-strong)]" />
                              <div className="flex items-center gap-3 pb-3 mb-2 border-b border-[var(--border-subtle)]">
                                  <div className="w-11 shrink-0">
                                      <BookCover
                                          id={target.book.id}
                                          remoteRef={target.book.primaryRemoteRef}
                                          title={target.book.title}
                                          author={target.book.author}
                                          format={target.book.format}
                                          localCoverBlob={target.book.localCoverBlob}
                                          hasRemoteCover={target.book.hasRemoteCover}
                                          updatedAt={target.book.updatedAt}
                                          compact
                                      />
                                  </div>
                                  <div className="min-w-0 flex-1">
                                      <div className="text-sm font-semibold text-[var(--text-primary)] line-clamp-2">
                                          {target.book.title}
                                      </div>
                                      <div className="text-xs text-[var(--text-muted)] truncate mt-0.5">
                                          {target.book.author || target.book.format.toUpperCase()} ·{' '}
                                          {Math.round(target.book.progressPercentage * 100)}%
                                      </div>
                                  </div>
                              </div>

                              <div role="menu" className="flex flex-col gap-0.5">
                                  {buildActions(target.book).map(item => (
                                      <div key={item.key}>
                                          {item.separatorBefore ? (
                                              <div
                                                  role="separator"
                                                  className="my-1.5 border-t border-[var(--border-subtle)]"
                                              />
                                          ) : null}
                                          <button
                                              type="button"
                                              role="menuitem"
                                              data-testid={item.testId}
                                              onClick={() => void item.onSelect()}
                                              className={`w-full flex items-center gap-3 px-3 py-3 rounded-xl text-left text-sm font-medium cursor-pointer transition-colors ${
                                                  item.danger
                                                      ? 'text-[var(--danger)] active:bg-[var(--danger-soft)] hover:bg-[var(--danger-soft)]'
                                                      : 'text-[var(--text-primary)] active:bg-[var(--bg-elevated)] hover:bg-[var(--bg-elevated)]'
                                              }`}
                                          >
                                              <span className="shrink-0 opacity-85">
                                                  {item.icon}
                                              </span>
                                              <span className="truncate">{item.label}</span>
                                          </button>
                                      </div>
                                  ))}
                              </div>

                              <button
                                  type="button"
                                  onClick={onClose}
                                  data-testid="book-action-sheet-cancel"
                                  className="mt-3 w-full py-2.5 rounded-xl bg-[var(--bg-elevated)] text-sm font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                  {t('common.cancel')}
                              </button>
                          </div>
                      </div>
                  ),
                  document.body,
              )
            : null;

    return (
        <>
            {overlay}
            <ConfirmDialog
                open={pendingDelete !== null}
                title={
                    pendingDelete?.mode === 'remote-only'
                        ? t('detail.trashCloudOnly')
                        : pendingDelete?.mode === 'everywhere'
                          ? t('detail.deleteEverywhere')
                          : t('context.deleteBook')
                }
                message={
                    pendingDelete?.mode === 'remote-only'
                        ? t('detail.trashCloudOnlyConfirm', {
                              title: pendingDelete.book.title,
                          })
                        : pendingDelete?.mode === 'everywhere'
                          ? t('detail.deleteConfirm', { title: pendingDelete.book.title })
                          : t('context.deleteConfirm', {
                                title: pendingDelete?.book.title ?? '',
                            })
                }
                busy={deleteBusy}
                onCancel={() => setPendingDelete(null)}
                onConfirm={handleDeleteConfirm}
            />
        </>
    );
}
