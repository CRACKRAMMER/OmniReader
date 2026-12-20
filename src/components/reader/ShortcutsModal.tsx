import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useEffect, useId, useRef } from 'react';
import { useI18n } from '../../i18n/index.ts';
import type { WritingDirection } from '../../types/index.ts';
import { IconClose } from '../ui/Icons.tsx';

export function ShortcutsModal({
    open,
    writingDirection,
    onClose,
}: {
    open: boolean;
    writingDirection: WritingDirection;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const dialogRef = useRef<HTMLDialogElement | null>(null);
    const titleId = useId();
    const isVerticalRtl = writingDirection === 'vertical-rl';

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        if (open) {
            if (!dialog.open) {
                dialog.showModal();
            }
        } else if (dialog.open) {
            dialog.close();
        }
    }, [open]);

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const onDialogClose = () => {
            if (dialog.open) return;
            dialog.returnValue = '';
            onClose();
        };
        dialog.addEventListener('close', onDialogClose);

        // Fallback light-dismiss for browsers without <dialog closedby="any">
        let pressedOutside = false;
        const isOutside = (e: PointerEvent) => {
            const rect = dialog.getBoundingClientRect();
            return (
                e.clientX < rect.left ||
                e.clientX > rect.right ||
                e.clientY < rect.top ||
                e.clientY > rect.bottom
            );
        };
        const onPointerDown = (e: PointerEvent) => {
            pressedOutside = isOutside(e);
        };
        const onPointerUp = (e: PointerEvent) => {
            if (pressedOutside && isOutside(e) && dialog.open) {
                dialog.close();
            }
            pressedOutside = false;
        };

        const hasClosedBy = 'closedBy' in HTMLDialogElement.prototype;
        if (!hasClosedBy) {
            dialog.addEventListener('pointerdown', onPointerDown);
            dialog.addEventListener('pointerup', onPointerUp);
        }

        return () => {
            dialog.removeEventListener('close', onDialogClose);
            if (!hasClosedBy) {
                dialog.removeEventListener('pointerdown', onPointerDown);
                dialog.removeEventListener('pointerup', onPointerUp);
            }
        };
    }, [onClose]);

    const items: Array<{ keys: string[]; label: string }> = [
        {
            keys: isVerticalRtl ? ['→', 'PageUp'] : ['←', 'PageUp'],
            label: t('reader.shortcutPrevPage'),
        },
        {
            keys: isVerticalRtl ? ['←', 'PageDown', 'Space'] : ['→', 'PageDown', 'Space'],
            label: t('reader.shortcutNextPage'),
        },
        { keys: ['T'], label: t('reader.shortcutToc') },
        { keys: ['/'], label: t('reader.shortcutSearch') },
        { keys: ['A'], label: t('reader.shortcutTypo') },
        { keys: ['R'], label: t('reader.shortcutTts') },
        { keys: ['F'], label: t('reader.shortcutImmersive') },
        { keys: ['?'], label: t('reader.shortcutHelp') },
        { keys: ['Esc'], label: t('reader.shortcutExit') },
    ];

    return (
        <dialog
            ref={dialogRef}
            onCancel={onClose}
            aria-labelledby={titleId}
            data-testid="shortcuts-modal"
            {...({ closedby: 'any' } as Record<string, string>)}
            className="m-auto w-[min(92vw,28rem)] rounded-2xl bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-subtle)] shadow-[var(--shadow-float)] p-0 overflow-hidden backdrop:bg-[var(--bg-overlay)] backdrop:backdrop-blur-[2px]"
        >
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-subtle)]">
                <h1 id={titleId} className="text-base font-semibold m-0">
                    {t('reader.shortcutsTitle')}
                </h1>
                <IconButton
                    iconOnly
                    icon={<IconClose size={17} />}
                    onClick={onClose}
                    aria-label={t('common.close')}
                    className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer"
                />
            </div>

            <div className="px-5 py-4 flex flex-col gap-2.5 max-h-[70vh] overflow-y-auto">
                <div className="rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)] leading-relaxed">
                    {t('reader.shortcutCenterTapHint')}
                </div>

                {isVerticalRtl ? (
                    <div className="rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-xs text-[var(--accent)]">
                        {t('reader.shortcutVerticalHint')}
                    </div>
                ) : null}

                {items.map(item => (
                    <div
                        key={item.label}
                        className="flex items-center justify-between gap-3 py-1.5 border-b border-[var(--border-subtle)]/60 last:border-b-0 text-xs"
                    >
                        <span className="text-[var(--text-secondary)]">{item.label}</span>
                        <div className="flex items-center gap-1 shrink-0">
                            {item.keys.map(k => (
                                <kbd
                                    key={k}
                                    className="px-2 py-0.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-strong)] font-mono text-[11px] text-[var(--text-primary)]"
                                >
                                    {k}
                                </kbd>
                            ))}
                        </div>
                    </div>
                ))}
            </div>
        </dialog>
    );
}
