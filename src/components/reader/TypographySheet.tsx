import { Button as IconButton, Checkbox, Segmented, Slider, Switch, Textarea } from '@crackrammer/prism-design-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n, type I18nKey } from '../../i18n/index.ts';
import { isAndroidRuntime } from '../../providers/runtime.ts';
import { useStore } from '../../stores/createStore.ts';
import {
    importCustomFontFile,
    readerStore,
    removeCustomFont,
    resetReaderPreferencesToDefaults,
    setReaderSettingsTab,
    setTypographySheetOpen,
    updateReaderPreferences,
    type ReaderSettingsTab,
} from '../../stores/readerStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type {
    PageTurnAnimation,
    ReaderThemePreset,
    TextScriptMode,
    WritingDirection,
} from '../../types/index.ts';
import {
    computeContrastRatio,
    READER_THEME_ORDER,
    READER_THEME_PRESETS,
} from '../../utils/readerThemes.ts';
import { Button } from '../ui/Button.tsx';
import { Drawer } from '../ui/Drawer.tsx';
import { IconChevronDown, IconImage, IconTrash } from '../ui/Icons.tsx';
import { RgbColorWheel } from '../ui/RgbColorWheel.tsx';
import { Select } from '../ui/Select.tsx';
import { ReaderDisplaySettingsPanel } from './ReaderDisplaySettingsPanel.tsx';
import { ReaderToolbarCustomizer } from './ToolbarCustomizerModal.tsx';

const BUILTIN_FONTS: Array<{ label: string; value: string }> = [
    {
        label: 'Serif · 衬线阅读体',
        value: "Georgia, 'Noto Serif SC', 'Source Han Serif SC', 'Noto Serif TC', 'Source Han Serif TC', serif",
    },
    {
        label: '明體 · 竖排衬线体',
        value: "'Noto Serif TC', 'Source Han Serif TC', 'Songti TC', 'PMingLiU', 'Noto Serif SC', Georgia, serif",
    },
    {
        label: 'Sans · 无衬线现代体',
        value: "'Inter', 'PingFang SC', 'PingFang TC', 'Noto Sans SC', 'Noto Sans TC', system-ui, sans-serif",
    },
    {
        label: 'Newsreader / 宋体',
        value: "'Newsreader', 'Songti SC', 'SimSun', Georgia, serif",
    },
    {
        label: 'Monospace · 等宽字体',
        value: "'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
    },
];

const THEME_LABEL_KEYS: Record<ReaderThemePreset, I18nKey> = {
    paper: 'readerTheme.paper',
    sepia: 'readerTheme.sepia',
    sage: 'readerTheme.sage',
    mist: 'readerTheme.mist',
    forest: 'readerTheme.forest',
    oled: 'readerTheme.oled',
};

const LINE_HEIGHT_PRESETS = [
    { id: 'compact', value: 1.5 },
    { id: 'standard', value: 1.85 },
    { id: 'relaxed', value: 2.2 },
] as const;

const PARAGRAPH_SPACING_PRESETS = [
    { id: 'compact', value: 6 },
    { id: 'standard', value: 16 },
    { id: 'relaxed', value: 28 },
] as const;

const MARGIN_PRESETS = [
    { id: 'narrow', value: 16 },
    { id: 'standard', value: 36 },
    { id: 'wide', value: 56 },
] as const;

const ALLOWED_WALLPAPER_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/gif',
    'image/webp',
    'image/avif',
]);

async function compressWallpaperFile(file: File): Promise<string> {
    const mime = file.type.split(';')[0].trim().toLowerCase();
    if (!ALLOWED_WALLPAPER_MIMES.has(mime)) {
        throw new Error('Background image must be a raster image (PNG, JPEG, WebP, GIF, or AVIF)');
    }
    if (file.size > 20 * 1024 * 1024) {
        throw new Error('Background image must be under 20 MiB');
    }
    const rawDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Failed to read image'));
        reader.readAsDataURL(file);
    });
    if (typeof Image === 'undefined' || typeof document === 'undefined') {
        return rawDataUrl;
    }
    return new Promise<string>(resolve => {
        const img = new Image();
        img.onload = () => {
            const maxDim = 1440;
            const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
            const w = Math.max(1, Math.round(img.width * scale));
            const h = Math.max(1, Math.round(img.height * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                resolve(rawDataUrl);
                return;
            }
            ctx.drawImage(img, 0, 0, w, h);
            try {
                resolve(canvas.toDataURL('image/jpeg', 0.82));
            } catch {
                resolve(rawDataUrl);
            }
        };
        img.onerror = () => resolve(rawDataUrl);
        img.src = rawDataUrl;
    });
}

export function TypographySheet() {
    const typographyOpen = useStore(readerStore, s => s.typographyOpen);
    const [mounted, setMounted] = useState(typographyOpen);

    if (typographyOpen && !mounted) {
        setMounted(true);
    }

    useEffect(() => {
        if (typographyOpen || !mounted) return;
        const timer = window.setTimeout(() => setMounted(false), 260);
        return () => window.clearTimeout(timer);
    }, [typographyOpen, mounted]);

    if (!mounted) return null;
    return <TypographySheetContent />;
}

function TypographySheetContent() {
    const { t } = useI18n();
    const { typographyOpen, settingsTab, preferences, importedFonts, payload } =
        useStore(readerStore);
    const fontInputRef = useRef<HTMLInputElement | null>(null);
    const bgInputRef = useRef<HTMLInputElement | null>(null);
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [customColorTarget, setCustomColorTarget] = useState<'bg' | 'text'>('bg');
    const [uploadingFont, setUploadingFont] = useState(false);
    const [uploadingBg, setUploadingBg] = useState(false);
    const [lockHorizontalMargins, setLockHorizontalMargins] = useState(
        () => preferences.marginLeft === preferences.marginRight,
    );
    const lastPaginatedModeRef = useRef<'paginated-single' | 'paginated-double'>(
        preferences.paginationMode === 'paginated-double'
            ? 'paginated-double'
            : 'paginated-single',
    );
    useEffect(() => {
        if (
            preferences.paginationMode === 'paginated-single' ||
            preferences.paginationMode === 'paginated-double'
        ) {
            lastPaginatedModeRef.current = preferences.paginationMode;
        }
    }, [preferences.paginationMode]);

    const handleFontUpload = async (file: File | undefined) => {
        if (!file) return;
        setUploadingFont(true);
        try {
            const added = await importCustomFontFile(file);
            pushToast(added.name, 'success');
        } catch (err) {
            pushToast(err instanceof Error ? err.message : String(err), 'error');
        } finally {
            setUploadingFont(false);
        }
    };

    const handleBackgroundUpload = async (file: File | undefined) => {
        if (!file) return;
        setUploadingBg(true);
        try {
            const dataUrl = await compressWallpaperFile(file);
            await updateReaderPreferences({
                backgroundImage: {
                    ...preferences.backgroundImage,
                    enabled: true,
                    dataUrl,
                },
            });
            pushToast(t('typo.bgImageTitle'), 'success');
        } catch (err) {
            pushToast(err instanceof Error ? err.message : String(err), 'error');
        } finally {
            setUploadingBg(false);
        }
    };

    const animOptions: Array<{ value: PageTurnAnimation; label: string }> = [
        { value: 'slide', label: t('typo.animSlide') },
        { value: 'cover', label: t('typo.animCover') },
        { value: 'simulation', label: t('typo.animSimulation') },
        { value: 'none', label: t('typo.animNone') },
    ];

    const directionOptions: Array<{ value: WritingDirection; label: string }> = [
        { value: 'horizontal', label: t('typo.dirHorizontal') },
        { value: 'vertical-rl', label: t('typo.dirVertical') },
    ];

    const scriptOptions: Array<{ value: TextScriptMode; label: string }> = [
        { value: 'zh-Hans', label: t('typo.scriptHans') },
        { value: 'zh-Hant', label: t('typo.scriptHant') },
        { value: 'original', label: t('typo.scriptOriginal') },
    ];

    const isPdf = payload?.format === 'pdf';
    const isPaginated = preferences.paginationMode !== 'scroll';
    const activePreset = READER_THEME_PRESETS[preferences.readerTheme] ?? READER_THEME_PRESETS.paper;

    const currentLineHeightPreset =
        LINE_HEIGHT_PRESETS.find(p => Math.abs(p.value - preferences.lineHeight) < 0.03)?.id ?? '';
    const currentParagraphPreset =
        PARAGRAPH_SPACING_PRESETS.find(
            p => Math.abs(p.value - preferences.paragraphSpacing) <= 1,
        )?.id ?? '';
    const effMarginL = preferences.marginLeft ?? preferences.marginHorizontal;
    const effMarginR = preferences.marginRight ?? preferences.marginHorizontal;
    const currentMarginPreset =
        effMarginL === effMarginR
            ? (MARGIN_PRESETS.find(p => Math.abs(p.value - effMarginL) <= 2)?.id ?? '')
            : '';

    return (
        <Drawer
            open={typographyOpen}
            onClose={() => setTypographySheetOpen(false)}
            title={t('reader.settingsTitle')}
            side="right"
            testId="typography-sheet"
        >
            <div className="flex flex-col gap-4">
                {/* 4-Tab Section Switcher */}
                <Segmented<ReaderSettingsTab>
                    aria-label={t('reader.settingsTitle')}
                    value={settingsTab}
                    onChange={setReaderSettingsTab}
                    className="w-full"
                    options={[
                        { value: 'layout', label: t('typo.tabLayout') },
                        { value: 'theme', label: t('typo.tabTheme') },
                        { value: 'screen', label: t('typo.tabScreen') },
                        { value: 'toolbar', label: t('typo.tabToolbar') },
                    ]}
                />

                {settingsTab === 'layout' ? (
                    <div className="flex flex-col gap-4">
                        {/* Simplified 2-Mode Reading Switcher */}
                        <section className="flex flex-col gap-2">
                            <span className="text-xs font-medium text-[var(--text-secondary)]">
                                {t('typo.mode')}
                            </span>
                            <Segmented<'paginated' | 'scroll'>
                                options={[
                                    { value: 'paginated', label: t('typo.modePaginated') },
                                    { value: 'scroll', label: t('typo.modeScroll') },
                                ]}
                                value={isPaginated ? 'paginated' : 'scroll'}
                                onChange={mode =>
                                    void updateReaderPreferences({
                                        paginationMode:
                                            mode === 'scroll'
                                                ? 'scroll'
                                                : lastPaginatedModeRef.current,
                                    })
                                }
                                aria-label={t('typo.mode')}
                                className="w-full"
                            />

                            {isPaginated ? (
                                <label className="flex items-start justify-between gap-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3 cursor-pointer">
                                    <div className="min-w-0 flex-1">
                                        <div className="text-xs font-medium text-[var(--text-primary)]">
                                            {t('typo.wideDoubleCol')}
                                        </div>
                                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                                            {t('typo.wideDoubleColHint')}
                                        </div>
                                    </div>
                                    <Switch
                                        wrapLabel={false}
                                        checked={preferences.paginationMode === 'paginated-double'}
                                        data-testid="toggle-wide-double-column"
                                        onChange={e =>
                                            void updateReaderPreferences({
                                                paginationMode: e.target.checked
                                                    ? 'paginated-double'
                                                    : 'paginated-single',
                                            })
                                        }
                                        className="mt-0.5 shrink-0"
                                    />
                                </label>
                            ) : (
                                <label className="flex items-start justify-between gap-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3 cursor-pointer">
                                    <div className="min-w-0 flex-1">
                                        <div className="text-xs font-medium text-[var(--text-primary)]">
                                            {t('reader.infiniteScroll')}
                                        </div>
                                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                                            {t('reader.infiniteScrollHint')}
                                        </div>
                                    </div>
                                    <Switch
                                        wrapLabel={false}
                                        checked={preferences.infiniteScroll ?? true}
                                        data-testid="toggle-infinite-scroll"
                                        onChange={e =>
                                            void updateReaderPreferences({
                                                infiniteScroll: e.target.checked,
                                            })
                                        }
                                        className="mt-0.5 shrink-0"
                                    />
                                </label>
                            )}
                        </section>

                        {/* Page Turn Animation (Paginated) */}
                        {isPaginated ? (
                            <section
                                className="flex flex-col gap-1.5"
                                data-testid="typo-animation-section"
                            >
                                <span className="text-xs font-medium text-[var(--text-secondary)]">
                                    {t('typo.animation')}
                                </span>
                                <Segmented<PageTurnAnimation>
                                    options={animOptions}
                                    value={preferences.pageTurnAnimation ?? 'slide'}
                                    onChange={pageTurnAnimation =>
                                        void updateReaderPreferences({ pageTurnAnimation })
                                    }
                                    aria-label={t('typo.animation')}
                                    className="w-full"
                                />
                            </section>
                        ) : null}

                        {/* Writing Direction */}
                        <section
                            className="flex flex-col gap-1.5"
                            data-testid="typo-direction-section"
                        >
                            <span className="text-xs font-medium text-[var(--text-secondary)]">
                                {t('typo.direction')}
                            </span>
                            <Segmented<WritingDirection>
                                options={directionOptions}
                                value={preferences.writingDirection ?? 'horizontal'}
                                onChange={writingDirection =>
                                    void updateReaderPreferences({ writingDirection })
                                }
                                aria-label={t('typo.direction')}
                                className="w-full"
                            />
                        </section>

                        {/* Simplified / Traditional / Original Chinese Script */}
                        <section
                            className="flex flex-col gap-1.5"
                            data-testid="typo-script-section"
                        >
                            <span className="text-xs font-medium text-[var(--text-secondary)]">
                                {t('typo.script')}
                            </span>
                            <Segmented<TextScriptMode>
                                options={scriptOptions}
                                value={preferences.textScript ?? 'zh-Hans'}
                                onChange={textScript =>
                                    void updateReaderPreferences({ textScript })
                                }
                                aria-label={t('typo.script')}
                                className="w-full"
                            />
                        </section>

                        {isPdf ? (
                            <div className="rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] px-3 py-2 text-[11px] text-[var(--text-muted)] leading-relaxed">
                                {t('typo.pdfLayoutNote')}
                            </div>
                        ) : null}

                        {/* Font Family & Font Size */}
                        <section className="flex flex-col gap-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5">
                            <div className="flex flex-col gap-1.5">
                                <span className="text-xs font-medium text-[var(--text-secondary)]">
                                    {t('typo.fontFamily')}
                                </span>
                                <Select
                                    ariaLabel={t('typo.fontFamily')}
                                    testId="typo-font-select"
                                    value={preferences.fontFamily}
                                    onChange={fontFamily =>
                                        void updateReaderPreferences({ fontFamily })
                                    }
                                    className="w-full"
                                    options={[
                                        ...BUILTIN_FONTS.map(f => ({
                                            value: f.value,
                                            label: f.label,
                                        })),
                                        ...importedFonts.map(f => ({
                                            value: `"${f.name}", Georgia, serif`,
                                            label: f.name,
                                        })),
                                    ]}
                                />
                            </div>

                            <div className="flex flex-col gap-1.5 text-xs">
                                <div className="flex items-center justify-between text-[var(--text-secondary)]">
                                    <span>{t('typo.fontSize')}</span>
                                    <div className="flex items-center gap-1.5">
                                        <Button
                                            variant="plain"
                                            aria-label="Decrease font size"
                                            onClick={() =>
                                                void updateReaderPreferences({
                                                    fontSize: Math.max(
                                                        12,
                                                        preferences.fontSize - 1,
                                                    ),
                                                })
                                            }
                                            className="px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--border-strong)] cursor-pointer font-medium"
                                        >
                                            A-
                                        </Button>
                                        <span className="font-mono w-10 text-center tabular-nums">
                                            {preferences.fontSize}px
                                        </span>
                                        <Button
                                            variant="plain"
                                            aria-label="Increase font size"
                                            onClick={() =>
                                                void updateReaderPreferences({
                                                    fontSize: Math.min(
                                                        36,
                                                        preferences.fontSize + 1,
                                                    ),
                                                })
                                            }
                                            className="px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--border-strong)] cursor-pointer font-medium"
                                        >
                                            A+
                                        </Button>
                                    </div>
                                </div>
                                <Slider
                                    nativeAppearance
                                    min={12}
                                    max={36}
                                    step={1}
                                    value={preferences.fontSize}
                                    onChange={e =>
                                        void updateReaderPreferences(
                                            { fontSize: Number(e.target.value) },
                                            { deferPersist: true },
                                        )
                                    }
                                    className="accent-[var(--accent)]"
                                />
                            </div>
                        </section>

                        {/* 3-Tier Quick Spacing Presets */}
                        <section
                            data-testid="typo-presets-card"
                            className="flex flex-col gap-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5"
                        >
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                                {t('typo.presetsTitle')}
                            </span>

                            {/* Line Height Preset */}
                            <div
                                className="flex flex-col gap-1.5"
                                data-testid="preset-line-height"
                            >
                                <div className="flex justify-between text-xs text-[var(--text-secondary)]">
                                    <span>{t('typo.lineHeight')}</span>
                                    <span className="font-mono tabular-nums">
                                        {preferences.lineHeight.toFixed(2)}
                                    </span>
                                </div>
                                <Segmented<string>
                                    aria-label={t('typo.lineHeight')}
                                    value={currentLineHeightPreset}
                                    onChange={id => {
                                        const hit = LINE_HEIGHT_PRESETS.find(p => p.id === id);
                                        if (hit) {
                                            void updateReaderPreferences({
                                                lineHeight: hit.value,
                                            });
                                        }
                                    }}
                                    className="w-full"
                                    options={[
                                        { value: 'compact', label: t('typo.presetCompact') },
                                        { value: 'standard', label: t('typo.presetStandard') },
                                        { value: 'relaxed', label: t('typo.presetRelaxed') },
                                    ]}
                                />
                            </div>

                            {/* Paragraph Spacing Preset */}
                            <div
                                className="flex flex-col gap-1.5"
                                data-testid="preset-paragraph-spacing"
                            >
                                <div className="flex justify-between text-xs text-[var(--text-secondary)]">
                                    <span>{t('typo.paragraphSpacing')}</span>
                                    <span className="font-mono tabular-nums">
                                        {preferences.paragraphSpacing}px
                                    </span>
                                </div>
                                <Segmented<string>
                                    aria-label={t('typo.paragraphSpacing')}
                                    value={currentParagraphPreset}
                                    onChange={id => {
                                        const hit = PARAGRAPH_SPACING_PRESETS.find(
                                            p => p.id === id,
                                        );
                                        if (hit) {
                                            void updateReaderPreferences({
                                                paragraphSpacing: hit.value,
                                            });
                                        }
                                    }}
                                    className="w-full"
                                    options={[
                                        { value: 'compact', label: t('typo.presetCompact') },
                                        { value: 'standard', label: t('typo.presetStandard') },
                                        { value: 'relaxed', label: t('typo.presetRelaxed') },
                                    ]}
                                />
                            </div>

                            {/* Page Margins Preset */}
                            <div className="flex flex-col gap-1.5" data-testid="preset-margins">
                                <div className="flex justify-between text-xs text-[var(--text-secondary)]">
                                    <span>{t('typo.margin')}</span>
                                    <span className="font-mono tabular-nums">
                                        {effMarginL === effMarginR
                                            ? `${effMarginL}px`
                                            : `${effMarginL} / ${effMarginR}px`}
                                    </span>
                                </div>
                                <Segmented<string>
                                    aria-label={t('typo.margin')}
                                    value={currentMarginPreset}
                                    onChange={id => {
                                        const hit = MARGIN_PRESETS.find(p => p.id === id);
                                        if (hit) {
                                            void updateReaderPreferences({
                                                marginHorizontal: hit.value,
                                                marginLeft: hit.value,
                                                marginRight: hit.value,
                                            });
                                        }
                                    }}
                                    className="w-full"
                                    options={[
                                        { value: 'narrow', label: t('typo.presetNarrow') },
                                        { value: 'standard', label: t('typo.presetStandard') },
                                        { value: 'wide', label: t('typo.presetWide') },
                                    ]}
                                />
                            </div>
                        </section>

                        {/* Collapsible Advanced Typography Fine-Tuning Drawer */}
                        <section className="flex flex-col rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] overflow-hidden">
                            <Button
                                variant="plain"
                                aria-expanded={advancedOpen}
                                data-testid="typo-advanced-toggle"
                                onClick={() => setAdvancedOpen(v => !v)}
                                className="flex items-center justify-between gap-2 px-3.5 py-3 text-left cursor-pointer hover:bg-[var(--bg-elevated)]/60 transition-colors"
                            >
                                <div className="min-w-0 flex-1">
                                    <div className="text-xs font-semibold text-[var(--text-primary)]">
                                        {t('typo.advancedToggle')}
                                    </div>
                                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                                        {t('typo.advancedHint')}
                                    </div>
                                </div>
                                <IconChevronDown
                                    size={16}
                                    className={`shrink-0 text-[var(--text-secondary)] transition-transform duration-200 ${
                                        advancedOpen ? 'rotate-180' : ''
                                    }`}
                                />
                            </Button>

                            {advancedOpen ? (
                                <div
                                    data-testid="typo-advanced-panel"
                                    className="flex flex-col gap-3.5 px-3.5 pb-3.5 pt-2 border-t border-[var(--border-subtle)]"
                                >
                                    <label className="flex flex-col gap-1 text-xs">
                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                            <span>{t('typo.lineHeight')}</span>
                                            <span className="font-mono tabular-nums">
                                                {preferences.lineHeight.toFixed(2)}
                                            </span>
                                        </div>
                                        <Slider
                                            nativeAppearance
                                            min={1.2}
                                            max={2.6}
                                            step={0.05}
                                            value={preferences.lineHeight}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    { lineHeight: Number(e.target.value) },
                                                    { deferPersist: true },
                                                )
                                            }
                                            className="accent-[var(--accent)]"
                                        />
                                    </label>

                                    <label className="flex flex-col gap-1 text-xs">
                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                            <span>{t('typo.paragraphSpacing')}</span>
                                            <span className="font-mono tabular-nums">
                                                {preferences.paragraphSpacing}px
                                            </span>
                                        </div>
                                        <Slider
                                            nativeAppearance
                                            min={0}
                                            max={48}
                                            step={2}
                                            value={preferences.paragraphSpacing}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    { paragraphSpacing: Number(e.target.value) },
                                                    { deferPersist: true },
                                                )
                                            }
                                            className="accent-[var(--accent)]"
                                        />
                                    </label>

                                    <label className="flex flex-col gap-1 text-xs">
                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                            <span>{t('typo.fontWeight')}</span>
                                            <span className="font-mono tabular-nums">
                                                {preferences.fontWeight ?? 400}
                                            </span>
                                        </div>
                                        <Slider
                                            nativeAppearance
                                            min={300}
                                            max={700}
                                            step={100}
                                            value={preferences.fontWeight ?? 400}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    { fontWeight: Number(e.target.value) },
                                                    { deferPersist: true },
                                                )
                                            }
                                            className="accent-[var(--accent)]"
                                        />
                                    </label>

                                    <label className="flex flex-col gap-1 text-xs">
                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                            <span>{t('typo.fontScaleX')}</span>
                                            <span className="font-mono tabular-nums">
                                                {Math.round((preferences.fontScaleX ?? 1) * 100)}%
                                            </span>
                                        </div>
                                        <Slider
                                            nativeAppearance
                                            min={0.85}
                                            max={1.2}
                                            step={0.05}
                                            value={preferences.fontScaleX ?? 1}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    { fontScaleX: Number(e.target.value) },
                                                    { deferPersist: true },
                                                )
                                            }
                                            className="accent-[var(--accent)]"
                                        />
                                    </label>

                                    <label className="flex flex-col gap-1 text-xs">
                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                            <span>{t('typo.letterSpacing')}</span>
                                            <span className="font-mono tabular-nums">
                                                {(preferences.letterSpacing ?? 0).toFixed(2)}em
                                            </span>
                                        </div>
                                        <Slider
                                            nativeAppearance
                                            min={-0.05}
                                            max={0.3}
                                            step={0.01}
                                            value={preferences.letterSpacing ?? 0}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    { letterSpacing: Number(e.target.value) },
                                                    { deferPersist: true },
                                                )
                                            }
                                            className="accent-[var(--accent)]"
                                        />
                                    </label>

                                    <label className="flex flex-col gap-1 text-xs">
                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                            <span>{t('typo.indent')}</span>
                                            <span className="font-mono tabular-nums">
                                                {preferences.textIndent}em
                                            </span>
                                        </div>
                                        <Slider
                                            nativeAppearance
                                            min={0}
                                            max={4}
                                            step={0.5}
                                            value={preferences.textIndent}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    { textIndent: Number(e.target.value) },
                                                    { deferPersist: true },
                                                )
                                            }
                                            className="accent-[var(--accent)]"
                                        />
                                    </label>

                                    {/* 4-Way Page Margins */}
                                    <div className="flex flex-col gap-2.5 pt-2 border-t border-[var(--border-subtle)]/70">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                                                {t('typo.marginsTitle')}
                                            </span>
                                            <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] cursor-pointer">
                                                <Checkbox
                                                    nativeAppearance
                                                    wrapLabel={false}
                                                    checked={lockHorizontalMargins}
                                                    onChange={e =>
                                                        setLockHorizontalMargins(e.target.checked)
                                                    }
                                                    className="accent-[var(--accent)] cursor-pointer"
                                                />
                                                <span>{t('typo.marginLock')}</span>
                                            </label>
                                        </div>

                                        <div className="grid grid-cols-2 gap-3">
                                            <label className="flex flex-col gap-1 text-xs">
                                                <div className="flex justify-between text-[var(--text-secondary)]">
                                                    <span>{t('typo.marginTop')}</span>
                                                    <span className="font-mono tabular-nums">
                                                        {preferences.marginTop ?? 20}px
                                                    </span>
                                                </div>
                                                <Slider
                                                    nativeAppearance
                                                    min={4}
                                                    max={80}
                                                    step={4}
                                                    value={preferences.marginTop ?? 20}
                                                    onChange={e =>
                                                        void updateReaderPreferences(
                                                            { marginTop: Number(e.target.value) },
                                                            { deferPersist: true },
                                                        )
                                                    }
                                                    className="accent-[var(--accent)]"
                                                />
                                            </label>

                                            <label className="flex flex-col gap-1 text-xs">
                                                <div className="flex justify-between text-[var(--text-secondary)]">
                                                    <span>{t('typo.marginBottom')}</span>
                                                    <span className="font-mono tabular-nums">
                                                        {preferences.marginBottom ?? 24}px
                                                    </span>
                                                </div>
                                                <Slider
                                                    nativeAppearance
                                                    min={4}
                                                    max={80}
                                                    step={4}
                                                    value={preferences.marginBottom ?? 24}
                                                    onChange={e =>
                                                        void updateReaderPreferences(
                                                            {
                                                                marginBottom: Number(
                                                                    e.target.value,
                                                                ),
                                                            },
                                                            { deferPersist: true },
                                                        )
                                                    }
                                                    className="accent-[var(--accent)]"
                                                />
                                            </label>

                                            <label className="flex flex-col gap-1 text-xs">
                                                <div className="flex justify-between text-[var(--text-secondary)]">
                                                    <span>{t('typo.marginLeft')}</span>
                                                    <span className="font-mono tabular-nums">
                                                        {effMarginL}px
                                                    </span>
                                                </div>
                                                <Slider
                                                    nativeAppearance
                                                    min={8}
                                                    max={96}
                                                    step={4}
                                                    value={effMarginL}
                                                    onChange={e => {
                                                        const v = Number(e.target.value);
                                                        void updateReaderPreferences(
                                                            lockHorizontalMargins
                                                                ? {
                                                                      marginHorizontal: v,
                                                                      marginLeft: v,
                                                                      marginRight: v,
                                                                  }
                                                                : { marginLeft: v },
                                                            { deferPersist: true },
                                                        );
                                                    }}
                                                    className="accent-[var(--accent)]"
                                                />
                                            </label>

                                            <label className="flex flex-col gap-1 text-xs">
                                                <div className="flex justify-between text-[var(--text-secondary)]">
                                                    <span>{t('typo.marginRight')}</span>
                                                    <span className="font-mono tabular-nums">
                                                        {effMarginR}px
                                                    </span>
                                                </div>
                                                <Slider
                                                    nativeAppearance
                                                    min={8}
                                                    max={96}
                                                    step={4}
                                                    value={effMarginR}
                                                    onChange={e => {
                                                        const v = Number(e.target.value);
                                                        void updateReaderPreferences(
                                                            lockHorizontalMargins
                                                                ? {
                                                                      marginHorizontal: v,
                                                                      marginLeft: v,
                                                                      marginRight: v,
                                                                  }
                                                                : { marginRight: v },
                                                            { deferPersist: true },
                                                        );
                                                    }}
                                                    className="accent-[var(--accent)]"
                                                />
                                            </label>
                                        </div>
                                    </div>

                                    {/* Custom Font Import */}
                                    <div className="flex flex-col gap-2 pt-2 border-t border-[var(--border-subtle)]/70">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span className="text-xs font-medium text-[var(--text-secondary)]">
                                                {t('typo.uploadFont')}
                                            </span>
                                            <input
                                                ref={fontInputRef}
                                                type="file"
                                                accept={
                                                    isAndroidRuntime()
                                                        ? undefined
                                                        : '.ttf,.otf,.woff,.woff2'
                                                }
                                                className="hidden"
                                                onChange={e => {
                                                    const file = e.target.files?.[0];
                                                    e.target.value = '';
                                                    void handleFontUpload(file);
                                                }}
                                            />
                                            <Button
                                                size="sm"
                                                variant="secondary"
                                                disabled={uploadingFont}
                                                onClick={() => fontInputRef.current?.click()}
                                            >
                                                {t('common.open')}
                                            </Button>
                                        </div>
                                        {importedFonts.length ? (
                                            <div className="flex flex-col gap-1.5">
                                                {importedFonts.map(f => (
                                                    <div
                                                        key={f.id}
                                                        className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs"
                                                    >
                                                        <span className="truncate text-[var(--text-primary)]">
                                                            {f.name}
                                                        </span>
                                                        <IconButton
                                                            iconOnly
                                                            icon={<IconTrash size={13} />}
                                                            aria-label={t('common.delete')}
                                                            onClick={() =>
                                                                void removeCustomFont(f.id)
                                                            }
                                                            className="p-1 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                                                        />
                                                    </div>
                                                ))}
                                            </div>
                                        ) : null}
                                    </div>

                                    {/* Scoped Custom CSS */}
                                    <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--border-subtle)]/70">
                                        <span className="text-xs font-medium text-[var(--text-secondary)]">
                                            {t('typo.customCss')}
                                        </span>
                                        <Textarea
                                            rows={3}
                                            value={preferences.customCss}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    { customCss: e.target.value },
                                                    { deferPersist: true },
                                                )
                                            }
                                            placeholder="p { letter-spacing: 0.02em; }"
                                            className="w-full p-2.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)]"
                                        />
                                    </div>
                                </div>
                            ) : null}
                        </section>

                        <div className="flex justify-end">
                            <Button
                                size="sm"
                                variant="ghost"
                                data-testid="typo-reset-defaults-btn"
                                onClick={() =>
                                    void resetReaderPreferencesToDefaults().then(() =>
                                        pushToast(t('typo.resetDefaultsDone'), 'info'),
                                    )
                                }
                            >
                                {t('typo.resetDefaults')}
                            </Button>
                        </div>
                    </div>
                ) : null}

                {settingsTab === 'theme' ? (
                    <div className="flex flex-col gap-4" data-testid="typo-themes-panel">
                        {/* Strictly Mutually Exclusive Mode: Preset Themes vs Custom RGB Wheel */}
                        <section className="flex flex-col gap-3">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-medium text-[var(--text-secondary)]">
                                    {t('typo.theme')}
                                </span>
                            </div>
                            <div data-testid="color-mode-switcher">
                                <Segmented<'preset' | 'custom'>
                                    aria-label={t('typo.theme')}
                                    value={preferences.useCustomColors ? 'custom' : 'preset'}
                                    onChange={mode => {
                                        if (mode === 'preset') {
                                            void updateReaderPreferences({
                                                useCustomColors: false,
                                            });
                                        } else {
                                            void updateReaderPreferences({
                                                useCustomColors: true,
                                                customBgColor:
                                                    preferences.customBgColor || activePreset.bg,
                                                customTextColor:
                                                    preferences.customTextColor ||
                                                    activePreset.text,
                                            });
                                        }
                                    }}
                                    className="w-full"
                                    options={[
                                        { value: 'preset', label: t('typo.colorModePreset') },
                                        { value: 'custom', label: t('typo.colorModeCustom') },
                                    ]}
                                />
                            </div>

                            {!preferences.useCustomColors ? (
                                <div className="grid grid-cols-3 gap-2" data-testid="preset-themes-grid">
                                    {READER_THEME_ORDER.map(presetId => {
                                        const pal = READER_THEME_PRESETS[presetId];
                                        const active = preferences.readerTheme === presetId;
                                        return (
                                            <button
                                                key={presetId}
                                                type="button"
                                                data-testid={`reader-theme-${presetId}`}
                                                onClick={() =>
                                                    void updateReaderPreferences({
                                                        readerTheme: presetId,
                                                        useCustomColors: false,
                                                    })
                                                }
                                                style={{ backgroundColor: pal.bg, color: pal.text }}
                                                className={`py-2.5 px-2 rounded-xl border text-xs font-medium transition-all cursor-pointer ${
                                                    active
                                                        ? 'ring-2 ring-[var(--accent)] border-transparent'
                                                        : 'border-[var(--border-subtle)]'
                                                }`}
                                            >
                                                {t(THEME_LABEL_KEYS[presetId])}
                                            </button>
                                        );
                                    })}
                                </div>
                            ) : (
                                <div
                                    data-testid="custom-rgb-panel"
                                    className="flex flex-col gap-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5"
                                >
                                    {/* Live Reading Color Preview + Contrast Ratio */}
                                    {(() => {
                                        const bgHex =
                                            preferences.customBgColor || activePreset.bg;
                                        const txtHex =
                                            preferences.customTextColor || activePreset.text;
                                        const ratio = computeContrastRatio(bgHex, txtHex);
                                        return (
                                            <>
                                                <div
                                                    data-testid="custom-color-preview"
                                                    style={{
                                                        backgroundColor: bgHex,
                                                        color: txtHex,
                                                    }}
                                                    className="rounded-xl border border-[var(--border-subtle)] px-3.5 py-2.5 flex flex-col gap-1"
                                                >
                                                    <div className="flex items-center justify-between text-[11px] opacity-75">
                                                        <span>{t('typo.colorModeCustom')}</span>
                                                        <span className="font-mono tabular-nums">
                                                            {t('typo.colorContrast', { ratio })}
                                                        </span>
                                                    </div>
                                                    <p className="text-xs leading-relaxed m-0">
                                                        {t('typo.colorPreviewSample')}
                                                    </p>
                                                </div>

                                                <div data-testid="custom-color-target">
                                                    <Segmented<'bg' | 'text'>
                                                        aria-label={t('typo.customColors')}
                                                        value={customColorTarget}
                                                        onChange={setCustomColorTarget}
                                                        className="w-full"
                                                        options={[
                                                            {
                                                                value: 'bg',
                                                                label: `${t('typo.customBg')} ${bgHex.toUpperCase()}`,
                                                            },
                                                            {
                                                                value: 'text',
                                                                label: `${t('typo.customText')} ${txtHex.toUpperCase()}`,
                                                            },
                                                        ]}
                                                    />
                                                </div>

                                                <RgbColorWheel
                                                    value={
                                                        customColorTarget === 'bg' ? bgHex : txtHex
                                                    }
                                                    brightnessLabel={t(
                                                        'typo.colorWheelBrightness',
                                                    )}
                                                    testId="rgb-color-wheel"
                                                    onChange={hex =>
                                                        void updateReaderPreferences(
                                                            customColorTarget === 'bg'
                                                                ? {
                                                                      useCustomColors: true,
                                                                      customBgColor: hex,
                                                                  }
                                                                : {
                                                                      useCustomColors: true,
                                                                      customTextColor: hex,
                                                                  },
                                                            { deferPersist: true },
                                                        )
                                                    }
                                                />

                                                <div className="flex justify-end">
                                                    <Button
                                                        size="sm"
                                                        variant="ghost"
                                                        data-testid="typo-reset-colors-btn"
                                                        onClick={() =>
                                                            void updateReaderPreferences({
                                                                useCustomColors: false,
                                                                customBgColor: activePreset.bg,
                                                                customTextColor: activePreset.text,
                                                            })
                                                        }
                                                    >
                                                        {t('typo.resetColors')}
                                                    </Button>
                                                </div>
                                            </>
                                        );
                                    })()}
                                </div>
                            )}
                        </section>

                        {/* Eye-Care Warm Filter */}
                        <section className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5">
                            <label className="flex items-center justify-between gap-3 cursor-pointer">
                                <span className="text-xs font-semibold text-[var(--text-primary)]">
                                    {t('typo.eyeCareTitle')}
                                </span>
                                <Switch
                                    wrapLabel={false}
                                    checked={preferences.eyeCareEnabled}
                                    data-testid="toggle-eye-care"
                                    onChange={e =>
                                        void updateReaderPreferences({
                                            eyeCareEnabled: e.target.checked,
                                        })
                                    }
                                    className="shrink-0"
                                />
                            </label>
                            {preferences.eyeCareEnabled ? (
                                <label className="flex flex-col gap-1 text-xs">
                                    <div className="flex justify-between text-[var(--text-secondary)]">
                                        <span>{t('typo.eyeCareIntensity')}</span>
                                        <span className="font-mono tabular-nums">
                                            {Math.round(preferences.eyeCareIntensity * 100)}%
                                        </span>
                                    </div>
                                    <Slider
                                        nativeAppearance
                                        min={0.1}
                                        max={0.65}
                                        step={0.02}
                                        value={preferences.eyeCareIntensity}
                                        onChange={e =>
                                            void updateReaderPreferences(
                                                { eyeCareIntensity: Number(e.target.value) },
                                                { deferPersist: true },
                                            )
                                        }
                                        className="accent-[var(--accent)]"
                                    />
                                </label>
                            ) : null}
                        </section>

                        {/* Custom Background Image + Blur + Opacity */}
                        <section className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-xs font-semibold text-[var(--text-primary)]">
                                    {t('typo.bgImageTitle')}
                                </span>
                                <input
                                    ref={bgInputRef}
                                    type="file"
                                    accept="image/*"
                                    className="hidden"
                                    onChange={e => {
                                        const file = e.target.files?.[0];
                                        e.target.value = '';
                                        void handleBackgroundUpload(file);
                                    }}
                                />
                                <div className="flex flex-wrap items-center gap-1.5">
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        disabled={uploadingBg}
                                        onClick={() => bgInputRef.current?.click()}
                                    >
                                        <IconImage size={13} />
                                        {t('typo.bgImageUpload')}
                                    </Button>
                                    {preferences.backgroundImage.dataUrl ? (
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            onClick={() =>
                                                void updateReaderPreferences({
                                                    backgroundImage: {
                                                        ...preferences.backgroundImage,
                                                        enabled: false,
                                                        dataUrl: '',
                                                        assetId: undefined,
                                                    },
                                                })
                                            }
                                        >
                                            {t('typo.bgImageClear')}
                                        </Button>
                                    ) : null}
                                </div>
                            </div>

                            {preferences.backgroundImage.dataUrl ? (
                                <div className="flex flex-col gap-2.5 pt-1">
                                    <div className="relative h-20 rounded-lg overflow-hidden border border-[var(--border-subtle)]">
                                        <img
                                            src={preferences.backgroundImage.dataUrl}
                                            alt=""
                                            className="w-full h-full object-cover"
                                            style={{
                                                filter: `blur(${preferences.backgroundImage.blurPx}px)`,
                                                opacity: preferences.backgroundImage.opacity,
                                            }}
                                        />
                                    </div>
                                    <label className="flex flex-col gap-1 text-xs">
                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                            <span>{t('typo.bgBlur')}</span>
                                            <span className="font-mono">
                                                {preferences.backgroundImage.blurPx}px
                                            </span>
                                        </div>
                                        <Slider
                                            nativeAppearance
                                            min={0}
                                            max={24}
                                            step={1}
                                            value={preferences.backgroundImage.blurPx}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    {
                                                        backgroundImage: {
                                                            ...preferences.backgroundImage,
                                                            blurPx: Number(e.target.value),
                                                        },
                                                    },
                                                    { deferPersist: true },
                                                )
                                            }
                                            className="accent-[var(--accent)]"
                                        />
                                    </label>
                                    <label className="flex flex-col gap-1 text-xs">
                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                            <span>{t('typo.bgOpacity')}</span>
                                            <span className="font-mono">
                                                {Math.round(
                                                    preferences.backgroundImage.opacity * 100,
                                                )}
                                                %
                                            </span>
                                        </div>
                                        <Slider
                                            nativeAppearance
                                            min={0.08}
                                            max={1}
                                            step={0.02}
                                            value={preferences.backgroundImage.opacity}
                                            onChange={e =>
                                                void updateReaderPreferences(
                                                    {
                                                        backgroundImage: {
                                                            ...preferences.backgroundImage,
                                                            opacity: Number(e.target.value),
                                                        },
                                                    },
                                                    { deferPersist: true },
                                                )
                                            }
                                            className="accent-[var(--accent)]"
                                        />
                                    </label>
                                </div>
                            ) : null}
                        </section>

                        <div className="flex justify-end">
                            <Button
                                size="sm"
                                variant="ghost"
                                data-testid="typo-reset-defaults-btn"
                                onClick={() =>
                                    void resetReaderPreferencesToDefaults().then(() =>
                                        pushToast(t('typo.resetDefaultsDone'), 'info'),
                                    )
                                }
                            >
                                {t('typo.resetDefaults')}
                            </Button>
                        </div>
                    </div>
                ) : null}

                {settingsTab === 'screen' ? (
                    <div className="flex flex-col gap-4" data-testid="typo-status-bar-section">
                        {/* Brightness, System Status Bar & Volume Keys */}
                        <section className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5">
                            <label className="flex items-center justify-between gap-3 cursor-pointer">
                                <span className="text-xs font-semibold text-[var(--text-primary)]">
                                    {t('reader.followSystemBrightness')}
                                </span>
                                <Switch
                                    wrapLabel={false}
                                    checked={preferences.followSystemBrightness}
                                    data-testid="toggle-follow-brightness"
                                    onChange={e =>
                                        void updateReaderPreferences({
                                            followSystemBrightness: e.target.checked,
                                        })
                                    }
                                    className="shrink-0"
                                />
                            </label>
                            {!preferences.followSystemBrightness ? (
                                <label className="flex flex-col gap-1 text-xs">
                                    <div className="flex justify-between text-[var(--text-secondary)]">
                                        <span>{t('reader.brightness')}</span>
                                        <span className="font-mono">
                                            {Math.round(preferences.brightness * 100)}%
                                        </span>
                                    </div>
                                    <Slider
                                        nativeAppearance
                                        min={0.15}
                                        max={1}
                                        step={0.05}
                                        value={preferences.brightness}
                                        data-testid="reader-brightness-slider"
                                        onChange={e =>
                                            void updateReaderPreferences(
                                                { brightness: Number(e.target.value) },
                                                { deferPersist: true },
                                            )
                                        }
                                        className="accent-[var(--accent)]"
                                    />
                                </label>
                            ) : null}

                            <label className="flex items-start justify-between gap-3 pt-2 border-t border-[var(--border-subtle)]/70 cursor-pointer">
                                <div className="min-w-0 flex-1">
                                    <div className="text-xs font-medium text-[var(--text-primary)]">
                                        {t('reader.showSystemStatusBar')}
                                    </div>
                                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                                        {t('reader.showSystemStatusBarHint')}
                                    </div>
                                </div>
                                <Switch
                                    wrapLabel={false}
                                    checked={preferences.showSystemStatusBar}
                                    data-testid="toggle-system-status-bar"
                                    onChange={e =>
                                        void updateReaderPreferences({
                                            showSystemStatusBar: e.target.checked,
                                        })
                                    }
                                    className="mt-0.5 shrink-0"
                                />
                            </label>

                            <label className="flex items-start justify-between gap-3 pt-2 border-t border-[var(--border-subtle)]/70 cursor-pointer">
                                <div className="min-w-0 flex-1">
                                    <div className="text-xs font-medium text-[var(--text-primary)]">
                                        {t('reader.volumeKeyPaging')}
                                    </div>
                                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                                        {t('reader.volumeKeyHint')}
                                    </div>
                                </div>
                                <Switch
                                    wrapLabel={false}
                                    checked={preferences.volumeKeyPaging}
                                    data-testid="toggle-volume-key-paging"
                                    onChange={e =>
                                        void updateReaderPreferences({
                                            volumeKeyPaging: e.target.checked,
                                        })
                                    }
                                    className="mt-0.5 shrink-0"
                                />
                            </label>
                        </section>

                        {/* Status Bar & Touch Gestures */}
                        <section className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                                {t('reader.statusBarTitle')}
                            </span>
                            <ReaderDisplaySettingsPanel
                                preferences={preferences}
                                onUpdate={patch => void updateReaderPreferences(patch)}
                            />
                        </section>
                    </div>
                ) : null}

                {settingsTab === 'toolbar' ? (
                    <ReaderToolbarCustomizer
                        config={preferences.toolbarConfig}
                        onChange={toolbarConfig => void updateReaderPreferences({ toolbarConfig })}
                    />
                ) : null}
            </div>
        </Drawer>
    );
}
