import { useEffect, useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n/index.ts';
import {
    formatClockTime,
    readDeviceBattery,
    type DeviceBatteryInfo,
} from '../../services/deviceStatus.ts';
import type { ReaderInfoBarConfig, StatusBarSlotKind } from '../../types/index.ts';
import type { ReaderPageMetrics } from './TxtRenderer.tsx';

function BatteryIcon({ level, charging }: DeviceBatteryInfo) {
    const fillWidth = Math.max(1, Math.round((Math.min(100, Math.max(0, level)) / 100) * 12));
    const low = level <= 15 && !charging;
    return (
        <svg
            width={15}
            height={10}
            viewBox="0 0 20 12"
            fill="none"
            aria-hidden="true"
            className={low ? 'text-[var(--danger)]' : 'text-current'}
        >
            <rect
                x="1"
                y="1.5"
                width="15"
                height="9"
                rx="2"
                stroke="currentColor"
                strokeWidth="1.3"
            />
            <rect x="17.2" y="4" width="1.8" height="4" rx="0.8" fill="currentColor" />
            <rect
                x="2.6"
                y="3.1"
                width={fillWidth}
                height="5.8"
                rx="1"
                fill="currentColor"
                opacity={charging ? 0.85 : 0.78}
            />
            {charging ? (
                <path
                    d="M9.6 2.3 7.2 6.3h2.1l-.5 3.4 2.8-4.2H9.4l.2-3.2Z"
                    fill="var(--bg-canvas)"
                />
            ) : null}
        </svg>
    );
}

function usesClock(cfg: ReaderInfoBarConfig): boolean {
    return (
        cfg.left === 'clock' ||
        cfg.center === 'clock' ||
        cfg.right === 'clock' ||
        cfg.left === 'clockBattery' ||
        cfg.center === 'clockBattery' ||
        cfg.right === 'clockBattery'
    );
}

function usesBattery(cfg: ReaderInfoBarConfig): boolean {
    return (
        cfg.left === 'battery' ||
        cfg.center === 'battery' ||
        cfg.right === 'battery' ||
        cfg.left === 'clockBattery' ||
        cfg.center === 'clockBattery' ||
        cfg.right === 'clockBattery'
    );
}

export function ReaderStatusBar({
    placement,
    config,
    chapterTitle,
    bookTitle,
    bookPercentage,
    pageMetrics,
    immersive,
    transparentBg = true,
    textColor,
    bgColor,
}: {
    placement: 'top' | 'bottom';
    config: ReaderInfoBarConfig;
    chapterTitle: string;
    bookTitle: string;
    bookPercentage: number;
    pageMetrics: ReaderPageMetrics | null;
    immersive: boolean;
    transparentBg?: boolean;
    textColor?: string;
    bgColor?: string;
}) {
    const { t } = useI18n();
    const needsClock = config.enabled && usesClock(config);
    const needsBattery = config.enabled && usesBattery(config);
    const [clockText, setClockText] = useState(() => formatClockTime());
    const [battery, setBattery] = useState<DeviceBatteryInfo | null>(null);

    useEffect(() => {
        if (!needsClock) return;
        const tick = () => setClockText(formatClockTime());
        tick();
        const timer = setInterval(tick, 15_000);
        return () => clearInterval(timer);
    }, [needsClock]);

    useEffect(() => {
        if (!needsBattery) return;
        let cancelled = false;
        const refresh = async () => {
            const info = await readDeviceBattery();
            if (!cancelled) setBattery(info);
        };
        void refresh();
        const timer = setInterval(() => void refresh(), 60_000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [needsBattery]);

    if (!config.enabled) return null;
    if (config.left === 'none' && config.center === 'none' && config.right === 'none') {
        return null;
    }

    const pctBook = Math.min(100, Math.max(0, Math.round(bookPercentage * 100)));
    const bookProgressText = `${pctBook}%`;

    let chapterProgressText = '';
    if (pageMetrics) {
        if (pageMetrics.isPaginated && pageMetrics.totalPages > 0) {
            chapterProgressText = `${pageMetrics.page + 1}/${pageMetrics.totalPages}`;
        } else {
            const chPct = Math.min(100, Math.max(0, Math.round(pageMetrics.chapterProgress * 100)));
            chapterProgressText = t('reader.chapterPct', { pct: chPct });
        }
    }

    const renderSlot = (kind: StatusBarSlotKind): ReactNode => {
        switch (kind) {
            case 'none':
                return null;
            case 'bookTitle':
                return (
                    <span data-testid="reader-status-book" className="truncate">
                        {bookTitle}
                    </span>
                );
            case 'chapterTitle':
                return (
                    <span data-testid="reader-status-chapter" className="truncate">
                        {chapterTitle || bookTitle}
                    </span>
                );
            case 'bookProgress':
                return (
                    <span data-testid="reader-status-book-progress" className="tabular-nums shrink-0">
                        {bookProgressText}
                    </span>
                );
            case 'chapterProgress':
                return (
                    <span
                        data-testid="reader-status-chapter-progress"
                        className="tabular-nums shrink-0"
                    >
                        {chapterProgressText || bookProgressText}
                    </span>
                );
            case 'clock':
                return (
                    <span data-testid="reader-status-clock" className="tabular-nums shrink-0">
                        {clockText}
                    </span>
                );
            case 'battery':
                return battery ? (
                    <span
                        data-testid="reader-status-battery"
                        className="inline-flex items-center gap-1 tabular-nums shrink-0"
                        title={`${battery.level}%`}
                    >
                        <BatteryIcon level={battery.level} charging={battery.charging} />
                        <span>{battery.level}%</span>
                    </span>
                ) : null;
            case 'clockBattery':
                return (
                    <span className="inline-flex items-center gap-2 tabular-nums shrink-0">
                        <span data-testid="reader-status-clock">{clockText}</span>
                        {battery ? (
                            <span
                                data-testid="reader-status-battery"
                                className="inline-flex items-center gap-1"
                                title={`${battery.level}%`}
                            >
                                <BatteryIcon level={battery.level} charging={battery.charging} />
                                <span>{battery.level}%</span>
                            </span>
                        ) : null}
                    </span>
                );
        }
    };

    const hasCenter = config.center !== 'none';

    return (
        <div
            data-testid={
                placement === 'top' ? 'reader-top-info-bar' : 'reader-bottom-info-bar'
            }
            data-position={placement}
            data-immersive={immersive ? 'true' : 'false'}
            style={{
                backgroundColor: transparentBg ? 'transparent' : bgColor,
                color: textColor,
            }}
            className={`min-h-6 px-3.5 sm:px-5 text-[11px] leading-tight text-[var(--text-muted)] select-none shrink-0 ${
                placement === 'top' ? 'pt-1 pb-0.5' : 'pt-0.5 pb-1'
            } ${
                hasCenter
                    ? 'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2'
                    : 'flex items-center justify-between gap-6'
            }`}
        >
            <div className="min-w-0 flex items-center justify-start overflow-hidden">
                {renderSlot(config.left)}
            </div>

            {hasCenter ? (
                <div className="min-w-0 max-w-[44vw] flex items-center justify-center overflow-hidden px-1">
                    {renderSlot(config.center)}
                </div>
            ) : null}

            <div className="min-w-0 flex items-center justify-end overflow-hidden text-right">
                {renderSlot(config.right)}
            </div>
        </div>
    );
}
