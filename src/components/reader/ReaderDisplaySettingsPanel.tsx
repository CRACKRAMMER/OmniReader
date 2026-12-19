import { Checkbox, Slider } from '@crackrammer/prism-design-react';
import { useRef } from 'react';
import { useI18n, type I18nKey } from '../../i18n/index.ts';
import type {
    ReaderInfoBarConfig,
    ReaderPreferences,
    StatusBarSlotKind,
    TocMetaDisplayMode,
} from '../../types/index.ts';
import {
    MIN_TAP_ZONE_CENTER_RATIO,
    normalizeTapZoneRatios,
} from '../../utils/readerGestures.ts';
import { Select } from '../ui/Select.tsx';

const TAP_ZONE_PRESETS = [
    { id: 'balanced', left: 0.3, right: 0.3, labelKey: 'reader.tapZonePresetBalanced' as const },
    { id: 'wide', left: 0.35, right: 0.35, labelKey: 'reader.tapZonePresetWide' as const },
    { id: 'lefthand', left: 0.5, right: 0.2, labelKey: 'reader.tapZonePresetLeftHand' as const },
    { id: 'righthand', left: 0.2, right: 0.5, labelKey: 'reader.tapZonePresetRightHand' as const },
] as const;

const SLOT_OPTIONS: Array<{ value: StatusBarSlotKind; labelKey: I18nKey }> = [
    { value: 'none', labelKey: 'reader.slotNone' },
    { value: 'bookTitle', labelKey: 'reader.slotBookTitle' },
    { value: 'chapterTitle', labelKey: 'reader.slotChapterTitle' },
    { value: 'bookProgress', labelKey: 'reader.slotBookProgress' },
    { value: 'chapterProgress', labelKey: 'reader.slotChapterProgress' },
    { value: 'clock', labelKey: 'reader.slotClock' },
    { value: 'battery', labelKey: 'reader.slotBattery' },
    { value: 'clockBattery', labelKey: 'reader.slotClockBattery' },
];

const TOC_META_OPTIONS: Array<{ value: TocMetaDisplayMode; labelKey: I18nKey }> = [
    { value: 'wordCount', labelKey: 'reader.tocMetaWordCount' },
    { value: 'percentage', labelKey: 'reader.tocMetaPercentage' },
    { value: 'wordCountAndPct', labelKey: 'reader.tocMetaWordCountAndPct' },
    { value: 'readingTime', labelKey: 'reader.tocMetaReadingTime' },
    { value: 'none', labelKey: 'reader.tocMetaNone' },
];

export function ReaderDisplaySettingsPanel({
    preferences,
    onUpdate,
}: {
    preferences: ReaderPreferences;
    onUpdate: (patch: Partial<ReaderPreferences>) => void;
}) {
    const { t } = useI18n();
    const statusBar = preferences.statusBar;
    const tapZonesEnabled = preferences.tapZonesEnabled ?? true;
    const ratios = normalizeTapZoneRatios(
        preferences.tapZoneLeftRatio,
        preferences.tapZoneRightRatio,
    );
    const leftPct = Math.round(ratios.left * 100);
    const rightPct = Math.round(ratios.right * 100);
    const centerPct = Math.max(10, 100 - leftPct - rightPct);

    const barRef = useRef<HTMLDivElement | null>(null);
    const draggingHandleRef = useRef<'left' | 'right' | null>(null);

    const patchBar = (which: 'topBar' | 'bottomBar', sub: Partial<ReaderInfoBarConfig>) => {
        const nextTop = which === 'topBar' ? { ...statusBar.topBar, ...sub } : statusBar.topBar;
        const nextBottom =
            which === 'bottomBar' ? { ...statusBar.bottomBar, ...sub } : statusBar.bottomBar;
        onUpdate({
            statusBar: {
                ...statusBar,
                enabled: nextTop.enabled || nextBottom.enabled,
                position: nextTop.enabled && !nextBottom.enabled ? 'top' : 'bottom',
                topBar: nextTop,
                bottomBar: nextBottom,
            },
        });
    };

    const commitRatios = (nextLeft: number, nextRight: number) => {
        const norm = normalizeTapZoneRatios(nextLeft, nextRight);
        onUpdate({
            tapZoneLeftRatio: norm.left,
            tapZoneRightRatio: norm.right,
        });
    };

    const handleSliderLeft = (pct: number) => {
        const nextL = Math.max(0, Math.min(85, pct)) / 100;
        const maxR = Math.max(0, 1 - MIN_TAP_ZONE_CENTER_RATIO - nextL);
        commitRatios(nextL, Math.min(ratios.right, maxR));
    };

    const handleSliderRight = (pct: number) => {
        const nextR = Math.max(0, Math.min(85, pct)) / 100;
        const maxL = Math.max(0, 1 - MIN_TAP_ZONE_CENTER_RATIO - nextR);
        commitRatios(Math.min(ratios.left, maxL), nextR);
    };

    const updateFromPointer = (clientX: number) => {
        const bar = barRef.current;
        const handle = draggingHandleRef.current;
        if (!bar || !handle) return;
        const rect = bar.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        if (handle === 'left') {
            const maxLeft = Math.max(0, 1 - ratios.right - MIN_TAP_ZONE_CENTER_RATIO);
            const nextLeft = Math.round(Math.max(0, Math.min(maxLeft, frac)) * 20) / 20;
            commitRatios(nextLeft, ratios.right);
        } else {
            const minRightBoundary = Math.min(1, ratios.left + MIN_TAP_ZONE_CENTER_RATIO);
            const boundary = Math.max(minRightBoundary, Math.min(1, frac));
            const nextRight = Math.round(Math.max(0, 1 - boundary) * 20) / 20;
            commitRatios(ratios.left, nextRight);
        }
    };

    const slotOptions = SLOT_OPTIONS.map(o => ({ value: o.value, label: t(o.labelKey) }));

    const renderInfoBarCard = (
        which: 'topBar' | 'bottomBar',
        title: string,
        cfg: ReaderInfoBarConfig,
    ) => {
        const prefix = which === 'topBar' ? 'top' : 'bottom';
        return (
            <div
                data-testid={`info-bar-config-${prefix}`}
                className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3"
            >
                <label className="flex items-center justify-between gap-3 cursor-pointer">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                        {title}
                    </span>
                    <Checkbox
                        nativeAppearance
                        wrapLabel={false}
                        checked={cfg.enabled}
                        data-testid={`toggle-${prefix}-info-bar`}
                        onChange={e => patchBar(which, { enabled: e.target.checked })}
                        className="accent-[var(--accent)] shrink-0 w-4 h-4 cursor-pointer"
                    />
                </label>

                {cfg.enabled ? (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 border-t border-[var(--border-subtle)]/60">
                        {(['left', 'center', 'right'] as const).map(align => {
                            const alignLabel =
                                align === 'left'
                                    ? t('reader.alignLeft')
                                    : align === 'center'
                                      ? t('reader.alignCenter')
                                      : t('reader.alignRight');
                            return (
                                <div key={align} className="flex flex-col gap-1 min-w-0">
                                    <span className="text-[11px] text-[var(--text-muted)]">
                                        {alignLabel}
                                    </span>
                                    <Select<StatusBarSlotKind>
                                        size="sm"
                                        ariaLabel={`${title} - ${alignLabel}`}
                                        testId={`slot-${prefix}-${align}`}
                                        value={cfg[align]}
                                        onChange={val => patchBar(which, { [align]: val })}
                                        options={slotOptions}
                                        className="w-full"
                                    />
                                </div>
                            );
                        })}
                    </div>
                ) : null}
            </div>
        );
    };

    return (
        <div className="flex flex-col gap-3.5">
            {/* 3-Zone Tap Toggle + Visual Ratio Editor */}
            <label className="flex items-start justify-between gap-3 cursor-pointer">
                <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-[var(--text-primary)]">
                        {t('reader.tapZonesLabel')}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] leading-snug mt-0.5 tabular-nums">
                        {t('reader.tapZonesDynamicHint', {
                            left: leftPct,
                            center: centerPct,
                            right: rightPct,
                        })}
                    </div>
                </div>
                <Checkbox
                    nativeAppearance
                    wrapLabel={false}
                    checked={tapZonesEnabled}
                    data-testid="toggle-tap-zones"
                    onChange={e => onUpdate({ tapZonesEnabled: e.target.checked })}
                    className="mt-0.5 accent-[var(--accent)] shrink-0 w-4 h-4 cursor-pointer"
                />
            </label>

            {tapZonesEnabled ? (
                <div
                    data-testid="tap-zone-editor"
                    className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2.5"
                >
                    {/* Interactive Draggable 3-Zone Preview Bar */}
                    <div
                        ref={barRef}
                        onPointerMove={e => {
                            if (draggingHandleRef.current) {
                                updateFromPointer(e.clientX);
                            }
                        }}
                        onPointerUp={() => {
                            draggingHandleRef.current = null;
                        }}
                        onPointerCancel={() => {
                            draggingHandleRef.current = null;
                        }}
                        className="relative h-11 w-full rounded-lg overflow-hidden border border-[var(--border-subtle)] flex select-none touch-none"
                    >
                        <div
                            style={{ width: `${leftPct}%` }}
                            className="h-full bg-[var(--accent-soft)] text-[var(--accent)] flex flex-col items-center justify-center text-[10px] font-medium leading-tight overflow-hidden px-0.5 transition-[width] duration-75"
                        >
                            {leftPct >= 14 ? (
                                <>
                                    <span className="truncate">{t('reader.tapZoneLeft')}</span>
                                    <span className="font-mono tabular-nums">{leftPct}%</span>
                                </>
                            ) : null}
                        </div>
                        <div
                            style={{ width: `${centerPct}%` }}
                            className="h-full bg-[var(--bg-elevated)] text-[var(--text-primary)] flex flex-col items-center justify-center text-[10px] font-medium leading-tight overflow-hidden px-0.5 border-x border-[var(--border-subtle)] transition-[width] duration-75"
                        >
                            <span className="truncate">{t('reader.tapZoneCenter')}</span>
                            <span className="font-mono tabular-nums">{centerPct}%</span>
                        </div>
                        <div
                            style={{ width: `${rightPct}%` }}
                            className="h-full bg-[var(--accent-soft)] text-[var(--accent)] flex flex-col items-center justify-center text-[10px] font-medium leading-tight overflow-hidden px-0.5 transition-[width] duration-75"
                        >
                            {rightPct >= 14 ? (
                                <>
                                    <span className="truncate">{t('reader.tapZoneRight')}</span>
                                    <span className="font-mono tabular-nums">{rightPct}%</span>
                                </>
                            ) : null}
                        </div>

                        {/* Draggable Left Divider Handle */}
                        <div
                            role="slider"
                            tabIndex={0}
                            aria-label={t('reader.tapZoneLeft')}
                            aria-valuemin={0}
                            aria-valuemax={85}
                            aria-valuenow={leftPct}
                            data-testid="tap-zone-handle-left"
                            style={{ left: `${leftPct}%` }}
                            onPointerDown={e => {
                                e.stopPropagation();
                                draggingHandleRef.current = 'left';
                                barRef.current?.setPointerCapture(e.pointerId);
                            }}
                            onKeyDown={e => {
                                if (e.key === 'ArrowLeft') handleSliderLeft(leftPct - 5);
                                else if (e.key === 'ArrowRight') handleSliderLeft(leftPct + 5);
                            }}
                            className="absolute inset-y-0 -translate-x-1/2 w-5 flex items-center justify-center cursor-ew-resize z-10"
                        >
                            <span className="w-1.5 h-6 rounded-full bg-[var(--accent)] shadow-xs" />
                        </div>

                        {/* Draggable Right Divider Handle */}
                        <div
                            role="slider"
                            tabIndex={0}
                            aria-label={t('reader.tapZoneRight')}
                            aria-valuemin={0}
                            aria-valuemax={85}
                            aria-valuenow={rightPct}
                            data-testid="tap-zone-handle-right"
                            style={{ left: `${100 - rightPct}%` }}
                            onPointerDown={e => {
                                e.stopPropagation();
                                draggingHandleRef.current = 'right';
                                barRef.current?.setPointerCapture(e.pointerId);
                            }}
                            onKeyDown={e => {
                                if (e.key === 'ArrowLeft') handleSliderRight(rightPct + 5);
                                else if (e.key === 'ArrowRight') handleSliderRight(rightPct - 5);
                            }}
                            className="absolute inset-y-0 -translate-x-1/2 w-5 flex items-center justify-center cursor-ew-resize z-10"
                        >
                            <span className="w-1.5 h-6 rounded-full bg-[var(--accent)] shadow-xs" />
                        </div>
                    </div>

                    {/* 4 Quick Ratio Presets (2x2 Grid: Balanced, Wide, Left-Hand, Right-Hand) */}
                    <div
                        data-testid="tap-zone-presets"
                        className="grid grid-cols-2 gap-1.5"
                    >
                        {TAP_ZONE_PRESETS.map(preset => {
                            const active =
                                Math.abs(ratios.left - preset.left) < 0.015 &&
                                Math.abs(ratios.right - preset.right) < 0.015;
                            return (
                                <button
                                    key={preset.id}
                                    type="button"
                                    data-testid={`tap-zone-preset-${preset.id}`}
                                    onClick={() => commitRatios(preset.left, preset.right)}
                                    className={`px-2 py-1.5 rounded-lg text-[11px] font-medium border text-center transition-colors cursor-pointer truncate ${
                                        active
                                            ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent)]'
                                            : 'bg-[var(--bg-canvas)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                    }`}
                                >
                                    {t(preset.labelKey)}
                                </button>
                            );
                        })}
                    </div>

                    {/* Fine Left / Right Sliders */}
                    <div className="grid grid-cols-2 gap-3 pt-0.5">
                        <label className="flex flex-col gap-1 text-[11px]">
                            <div className="flex justify-between text-[var(--text-secondary)]">
                                <span>{t('reader.tapZoneLeft')}</span>
                                <span className="font-mono tabular-nums">{leftPct}%</span>
                            </div>
                            <Slider
                                nativeAppearance
                                min={0}
                                max={80}
                                step={5}
                                value={leftPct}
                                data-testid="tap-zone-left-slider"
                                onChange={e => handleSliderLeft(Number(e.target.value))}
                                className="accent-[var(--accent)]"
                            />
                        </label>
                        <label className="flex flex-col gap-1 text-[11px]">
                            <div className="flex justify-between text-[var(--text-secondary)]">
                                <span>{t('reader.tapZoneRight')}</span>
                                <span className="font-mono tabular-nums">{rightPct}%</span>
                            </div>
                            <Slider
                                nativeAppearance
                                min={0}
                                max={80}
                                step={5}
                                value={rightPct}
                                data-testid="tap-zone-right-slider"
                                onChange={e => handleSliderRight(Number(e.target.value))}
                                className="accent-[var(--accent)]"
                            />
                        </label>
                    </div>
                </div>
            ) : null}

            {/* Dual Independent Top & Bottom Reader Info Bars */}
            <div className="flex flex-col gap-2.5 pt-2 border-t border-[var(--border-subtle)]/70">
                <p className="text-[11px] text-[var(--text-muted)] m-0 leading-relaxed">
                    {t('reader.infoBarHint')}
                </p>
                {renderInfoBarCard('topBar', t('reader.topInfoBar'), statusBar.topBar)}
                {renderInfoBarCard('bottomBar', t('reader.bottomInfoBar'), statusBar.bottomBar)}
            </div>

            {/* Table of Contents Panel Behavior & Metadata */}
            <div
                data-testid="toc-panel-settings"
                className="flex flex-col gap-2.5 pt-2 border-t border-[var(--border-subtle)]/70"
            >
                <div className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 flex flex-col gap-3">
                    <div className="text-xs font-semibold text-[var(--text-primary)]">
                        {t('reader.tocPanelTitle')}
                    </div>
                    <label className="flex items-start justify-between gap-3 cursor-pointer">
                        <div className="min-w-0 flex-1">
                            <div className="text-xs font-medium text-[var(--text-primary)]">
                                {t('reader.tocAutoClose')}
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)] leading-snug mt-0.5">
                                {t('reader.tocAutoCloseHint')}
                            </div>
                        </div>
                        <Checkbox
                            nativeAppearance
                            wrapLabel={false}
                            checked={preferences.tocAutoClose !== false}
                            data-testid="toggle-toc-auto-close"
                            onChange={e => onUpdate({ tocAutoClose: e.target.checked })}
                            className="mt-0.5 accent-[var(--accent)] shrink-0 w-4 h-4 cursor-pointer"
                        />
                    </label>
                    <div className="flex flex-col gap-1 pt-1 border-t border-[var(--border-subtle)]/60">
                        <span className="text-[11px] text-[var(--text-muted)]">
                            {t('reader.tocMetaDisplay')}
                        </span>
                        <Select<TocMetaDisplayMode>
                            size="sm"
                            ariaLabel={t('reader.tocMetaDisplay')}
                            testId="select-toc-meta-display"
                            value={preferences.tocMetaDisplay ?? 'wordCount'}
                            onChange={val => onUpdate({ tocMetaDisplay: val })}
                            options={TOC_META_OPTIONS.map(o => ({
                                value: o.value,
                                label: t(o.labelKey),
                            }))}
                            className="w-full"
                        />
                    </div>
                </div>
            </div>
        </div>
    );
}
