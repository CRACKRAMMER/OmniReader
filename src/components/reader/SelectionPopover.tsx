import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import type { HighlightColor } from '../../types/index.ts';
import { IconClose } from '../ui/Icons.tsx';

const SWATCHES: Array<{ color: HighlightColor; bg: string; label: string }> = [
    { color: 'amber', bg: 'var(--hl-amber-solid)', label: 'Amber' },
    { color: 'sage', bg: 'var(--hl-sage-solid)', label: 'Sage' },
    { color: 'rose', bg: 'var(--hl-rose-solid)', label: 'Rose' },
    { color: 'sky', bg: 'var(--hl-sky-solid)', label: 'Sky' },
];

export function SelectionPopover({
    position,
    quote,
    onPickColor,
    onAddNote,
    onExpandParagraph,
    onSearchQuote,
    onDismiss,
}: {
    position: { x: number; y: number } | null;
    quote: string;
    onPickColor: (color: HighlightColor) => void;
    onAddNote: () => void;
    onExpandParagraph?: () => void;
    onSearchQuote?: () => void;
    onDismiss: () => void;
}) {
    const { t } = useI18n();
    const [copied, setCopied] = useState(false);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (copyTimerRef.current) {
                clearTimeout(copyTimerRef.current);
                copyTimerRef.current = null;
            }
        };
    }, [quote, position?.x, position?.y]);

    if (!position || !quote) return null;

    const isNarrowOrTouch =
        typeof window !== 'undefined' &&
        (window.innerWidth < 640 ||
            (typeof window.matchMedia === 'function' &&
                window.matchMedia('(pointer: coarse)').matches));

    const left =
        typeof window !== 'undefined'
            ? Math.max(12, Math.min(Math.max(12, window.innerWidth - 340), position.x - 160))
            : position.x;
    const rawTop = position.y > 76 ? position.y - 54 : position.y + 22;
    const top =
        typeof window !== 'undefined'
            ? Math.max(12, Math.min(Math.max(12, window.innerHeight - 68), rawTop))
            : rawTop;

    const handleCopy = async () => {
        if (copyTimerRef.current) {
            clearTimeout(copyTimerRef.current);
            copyTimerRef.current = null;
        }
        try {
            await navigator.clipboard.writeText(quote);
            setCopied(true);
            copyTimerRef.current = setTimeout(() => {
                copyTimerRef.current = null;
                setCopied(false);
                onDismiss();
            }, 550);
        } catch {
            onDismiss();
        }
    };

    const actionButtons = (
        <>
            <div className="flex items-center gap-1.5 shrink-0">
                {SWATCHES.map(swatch => (
                    <button
                        key={swatch.color}
                        type="button"
                        aria-label={swatch.label}
                        data-testid={`hl-swatch-${swatch.color}`}
                        onClick={() => onPickColor(swatch.color)}
                        className="w-6 h-6 sm:w-5 sm:h-5 rounded-full border border-black/15 hover:scale-110 transition-transform cursor-pointer shrink-0"
                        style={{ backgroundColor: swatch.bg }}
                    />
                ))}
            </div>

            <div className="w-px h-4 bg-[var(--border-subtle)] mx-0.5 shrink-0" />

            <button
                type="button"
                onClick={onAddNote}
                data-testid="popover-add-note-btn"
                className="px-2 py-1 rounded-full text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] cursor-pointer whitespace-nowrap"
            >
                {t('reader.addNote')}
            </button>

            {onExpandParagraph ? (
                <button
                    type="button"
                    onClick={onExpandParagraph}
                    data-testid="popover-expand-paragraph-btn"
                    className="px-2 py-1 rounded-full text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer whitespace-nowrap"
                >
                    {t('reader.expandParagraph')}
                </button>
            ) : null}

            {onSearchQuote ? (
                <button
                    type="button"
                    onClick={onSearchQuote}
                    data-testid="popover-search-quote-btn"
                    className="px-2 py-1 rounded-full text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer whitespace-nowrap"
                >
                    {t('reader.searchSelection')}
                </button>
            ) : null}

            <button
                type="button"
                onClick={() => void handleCopy()}
                className="px-2 py-1 rounded-full text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer whitespace-nowrap"
            >
                {copied ? t('common.copied') : t('common.copy')}
            </button>
        </>
    );

    if (isNarrowOrTouch) {
        return (
            <div
                role="toolbar"
                aria-label="Selection actions"
                data-testid="selection-popover"
                onMouseDown={e => e.preventDefault()}
                onTouchStart={e => e.stopPropagation()}
                className="fixed inset-x-3 bottom-[calc(0.75rem+var(--overlay-safe-bottom))] z-50 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] px-3 py-2.5 shadow-[var(--shadow-float)] flex flex-col gap-2"
            >
                <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                    <span className="truncate min-w-0 flex-1">“{quote.slice(0, 64)}”</span>
                    <button
                        type="button"
                        onClick={onDismiss}
                        aria-label={t('common.close')}
                        className="p-1 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] cursor-pointer shrink-0"
                    >
                        <IconClose size={13} />
                    </button>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                    {actionButtons}
                </div>
            </div>
        );
    }

    return (
        <div
            role="toolbar"
            aria-label="Selection actions"
            data-testid="selection-popover"
            style={{ left, top }}
            onMouseDown={e => e.preventDefault()}
            className="fixed z-50 flex flex-wrap items-center gap-1 rounded-full bg-[var(--bg-surface)] border border-[var(--border-strong)] px-2.5 py-1.5 shadow-[var(--shadow-float)] max-w-[calc(100vw-24px)]"
        >
            {actionButtons}
        </div>
    );
}
