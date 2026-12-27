import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n, type I18nKey } from '../../i18n/index.ts';
import type { HighlightColor } from '../../types/index.ts';
import { IconClose } from '../ui/Icons.tsx';

const SWATCHES: Array<{ color: HighlightColor; bg: string; labelKey: I18nKey }> = [
    { color: 'amber', bg: 'var(--hl-amber-solid)', labelKey: 'reader.colorAmber' },
    { color: 'sage', bg: 'var(--hl-sage-solid)', labelKey: 'reader.colorSage' },
    { color: 'rose', bg: 'var(--hl-rose-solid)', labelKey: 'reader.colorRose' },
    { color: 'sky', bg: 'var(--hl-sky-solid)', labelKey: 'reader.colorSky' },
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
    position: { x: number; top: number; bottom: number } | null;
    quote: string;
    onPickColor: (color: HighlightColor) => void;
    onAddNote: () => void;
    onExpandParagraph?: () => void;
    onSearchQuote?: () => void;
    onDismiss: () => void;
}) {
    const { t } = useI18n();
    const [copied, setCopied] = useState(false);
    const [measuredSize, setMeasuredSize] = useState<{ w: number; h: number }>({ w: 320, h: 46 });
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (copyTimerRef.current) {
                clearTimeout(copyTimerRef.current);
                copyTimerRef.current = null;
            }
        };
    }, [quote, position?.x, position?.top, position?.bottom]);

    useLayoutEffect(() => {
        const el = popoverRef.current;
        if (!el || !position || !quote) return;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            setMeasuredSize(prev =>
                Math.abs(prev.w - rect.width) > 2 || Math.abs(prev.h - rect.height) > 2
                    ? { w: Math.ceil(rect.width), h: Math.ceil(rect.height) }
                    : prev,
            );
        }
    }, [position, quote, copied, onExpandParagraph, onSearchQuote]);

    if (!position || !quote) return null;

    const isNarrowOrTouch =
        typeof window !== 'undefined' &&
        (window.innerWidth < 640 ||
            (typeof window.matchMedia === 'function' &&
                window.matchMedia('(pointer: coarse)').matches));

    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const pad = 12;
    const gap = 10;
    const popW = Math.min(vw - pad * 2, measuredSize.w);
    const popH = measuredSize.h;
    const left = Math.max(pad, Math.min(vw - popW - pad, position.x - popW / 2));
    const fitsAbove = position.top - popH - gap >= pad;
    const fitsBelow = position.bottom + popH + gap <= vh - pad;
    const rawTop = fitsAbove
        ? position.top - popH - gap
        : fitsBelow
          ? position.bottom + gap
          : Math.max(pad, vh - popH - pad);
    const top = Math.max(pad, Math.min(vh - popH - pad, rawTop));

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
                        aria-label={t(swatch.labelKey)}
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
                aria-label={t('reader.selectionActions')}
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
                        className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] cursor-pointer shrink-0"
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
            ref={popoverRef}
            role="toolbar"
            aria-label={t('reader.selectionActions')}
            data-testid="selection-popover"
            style={{ left, top }}
            onMouseDown={e => e.preventDefault()}
            className="fixed z-50 flex flex-wrap items-center gap-1 rounded-full bg-[var(--bg-surface)] border border-[var(--border-strong)] px-2.5 py-1.5 shadow-[var(--shadow-float)] max-w-[calc(100vw-24px)]"
        >
            {actionButtons}
        </div>
    );
}
