import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useChineseScriptConverter } from '../../services/chineseScript.ts';
import {
    hasAndroidNativeBridge,
    setNativeReaderActive,
    setNativeScreenBrightness,
    setNativeSuppressSelectionMenu,
    setNativeSystemStatusBarVisible,
    setNativeVolumeKeyPaging,
    syncAndroidSystemBars,
} from '../../services/deviceStatus.ts';
import { useStore } from '../../stores/createStore.ts';
import {
    addBookmarkAtCurrent,
    applyRemoteProgressOffer,
    closeReader,
    createHighlightAnnotation,
    dismissRemoteProgressOffer,
    flushPendingPreferences,
    flushPendingProgress,
    flushReadingSession,
    navigateReaderTo,
    openReaderSettings,
    readerStore,
    removeAnnotationEntry,
    runReaderSearch,
    setPdfOutline,
    setPdfPageTexts,
    setReaderDrawerTab,
    setTypographySheetOpen,
    updateAnnotationEntry,
    updateReaderPreferences,
    updateReaderProgress,
} from '../../stores/readerStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type {
    AnnotationRecord,
    HighlightColor,
    ReaderToolActionId,
    ReadingLocator,
} from '../../types/index.ts';
import type { SelectionResolution } from '../../utils/domHighlights.ts';
import {
    normalizeToolbarConfig,
    resolveReaderPalette,
} from '../../utils/readerThemes.ts';
import { Button } from '../ui/Button.tsx';
import {
    IconBookmark,
    IconChevronLeft,
    IconChevronRight,
    IconEye,
    IconGrid,
    IconHighlighter,
    IconKeyboard,
    IconLayers,
    IconList,
    IconSearch,
    IconSettings,
    IconSliders,
    IconSunMoon,
    IconType,
    IconVolume,
} from '../ui/Icons.tsx';
import { AnnotationModal } from './AnnotationModal.tsx';
import { ImageLightbox, type LightboxImage } from './ImageLightbox.tsx';
import { ReaderDrawer } from './ReaderDrawer.tsx';
import { ReaderStatusBar } from './ReaderStatusBar.tsx';
import { SelectionPopover } from './SelectionPopover.tsx';
import { ShortcutsModal } from './ShortcutsModal.tsx';
import { TtsControlBar } from './TtsControlBar.tsx';
import type { ReaderPageMetrics, RendererHandle } from './TxtRenderer.tsx';
import { TypographySheet } from './TypographySheet.tsx';

const TxtRenderer = lazy(() =>
    import('./TxtRenderer.tsx').then(m => ({ default: m.TxtRenderer })),
);
const MdRenderer = lazy(() =>
    import('./MdRenderer.tsx').then(m => ({ default: m.MdRenderer })),
);
const EpubRenderer = lazy(() =>
    import('./EpubRenderer.tsx').then(m => ({ default: m.EpubRenderer })),
);
const PdfRenderer = lazy(() =>
    import('./PdfRenderer.tsx').then(m => ({ default: m.PdfRenderer })),
);

type AnnotationDialogState =
    | { mode: 'create'; selection: SelectionResolution }
    | { mode: 'edit'; annotation: AnnotationRecord }
    | null;

export function ReaderWorkspace() {
    const { t } = useI18n();
    const {
        activeBookId,
        activeBook,
        payload,
        loadingBook,
        loadError,
        currentLocator,
        navigationCommand,
        remoteProgressOffer,
        activeBookAnnotations,
        preferences,
        importedFonts,
        activeDrawerTab,
        typographyOpen,
        settingsTab,
        pdfPageTexts,
    } = useStore(readerStore);

    const rendererRef = useRef<RendererHandle | null>(null);
    const [pendingSelection, setPendingSelection] = useState<SelectionResolution | null>(null);
    const [annotationDialog, setAnnotationDialog] = useState<AnnotationDialogState>(null);
    const [pdfNumPages, setPdfNumPages] = useState(0);
    const [pageMetrics, setPageMetrics] = useState<ReaderPageMetrics | null>(null);
    const [chromeVisible, setChromeVisible] = useState(true);
    const [ttsOpen, setTtsOpen] = useState(false);
    const [ttsPlaying, setTtsPlaying] = useState(false);
    const [ttsAutoPlayNext, setTtsAutoPlayNext] = useState(false);
    const [brightnessOpen, setBrightnessOpen] = useState(false);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);

    const writingDirection =
        payload?.format === 'pdf' ? 'horizontal' : (preferences.writingDirection ?? 'horizontal');
    const isVerticalRtl = writingDirection === 'vertical-rl';
    const textScript =
        payload?.format === 'pdf' ? 'original' : (preferences.textScript ?? 'zh-Hans');
    const { convert: convertScript } = useChineseScriptConverter(textScript);
    const palette = useMemo(() => resolveReaderPalette(preferences), [preferences]);
    const hasCustomWallpaper = Boolean(
        preferences.backgroundImage?.enabled && preferences.backgroundImage?.dataUrl,
    );

    // Clear transient UI when active book changes
    useEffect(() => {
        queueMicrotask(() => {
            setPendingSelection(null);
            setAnnotationDialog(null);
            setPdfNumPages(0);
            setPageMetrics(null);
            setChromeVisible(true);
            setTtsOpen(false);
            setTtsPlaying(false);
            setTtsAutoPlayNext(false);
            setBrightnessOpen(false);
            setShortcutsOpen(false);
            setLightboxImage(null);
        });
    }, [activeBookId]);

    // Sync Android native reader lifecycle, brightness, status bar, system selection suppression, volume keys
    useEffect(() => {
        if (!activeBookId) return;
        setNativeReaderActive(true);
        setNativeSuppressSelectionMenu(true);
        return () => {
            setNativeVolumeKeyPaging(false);
            setNativeSuppressSelectionMenu(false);
            setNativeScreenBrightness(null);
            setNativeSystemStatusBarVisible(true);
            setNativeReaderActive(false);
            syncAndroidSystemBars(readerStore.getState().preferences.theme);
        };
    }, [activeBookId]);

    useEffect(() => {
        if (!activeBookId) return;
        setNativeVolumeKeyPaging(preferences.volumeKeyPaging && !ttsPlaying);
    }, [activeBookId, preferences.volumeKeyPaging, ttsPlaying]);

    useEffect(() => {
        if (!activeBookId) return;
        setNativeScreenBrightness(
            preferences.followSystemBrightness ? null : preferences.brightness,
        );
    }, [activeBookId, preferences.followSystemBrightness, preferences.brightness]);

    useEffect(() => {
        if (!activeBookId) return;
        syncAndroidSystemBars(palette.bg);
    }, [activeBookId, palette.bg]);

    // Android hardware volume keys -> prev / next page
    useEffect(() => {
        if (!activeBookId) return;
        const onVolumeKey = (e: Event) => {
            if (!preferences.volumeKeyPaging || ttsPlaying) return;
            const detail = (e as CustomEvent<'up' | 'down'>).detail;
            if (detail === 'up') {
                rendererRef.current?.prev();
            } else if (detail === 'down') {
                rendererRef.current?.next();
            }
        };
        window.addEventListener('omnireader-volume-key', onVolumeKey);
        return () => window.removeEventListener('omnireader-volume-key', onVolumeKey);
    }, [activeBookId, preferences.volumeKeyPaging, ttsPlaying]);

    const effectiveChromeVisible =
        chromeVisible ||
        activeDrawerTab !== null ||
        typographyOpen ||
        ttsOpen ||
        brightnessOpen ||
        shortcutsOpen ||
        pendingSelection !== null ||
        annotationDialog !== null ||
        loadingBook ||
        Boolean(loadError);

    // System notification status bar toggle only hides the status bar in Zen (immersive) reading mode;
    // whenever reader menus, settings, TOC, or dialogs are open, keep the system bar visible.
    useEffect(() => {
        if (!activeBookId) return;
        setNativeSystemStatusBarVisible(effectiveChromeVisible || preferences.showSystemStatusBar);
    }, [activeBookId, effectiveChromeVisible, preferences.showSystemStatusBar]);

    const clearNativeSelection = useCallback(() => {
        window.getSelection()?.removeAllRanges();
        const iframe = document.querySelector<HTMLIFrameElement>(
            '[data-testid="epub-reader-iframe"]',
        );
        try {
            iframe?.contentWindow?.getSelection()?.removeAllRanges();
        } catch {
            // ignore cross-context errors
        }
    }, []);

    const handleToggleImmersive = useCallback(() => {
        if (pendingSelection) {
            setPendingSelection(null);
            clearNativeSelection();
            return;
        }
        if (brightnessOpen) {
            setBrightnessOpen(false);
            return;
        }
        setChromeVisible(v => !v);
    }, [pendingSelection, brightnessOpen, clearNativeSelection]);

    // Flush progress & active reading slice on tab hide / close
    useEffect(() => {
        if (!activeBookId) return;
        const onVisibility = () => {
            if (document.visibilityState === 'hidden') {
                void flushPendingProgress();
                void flushPendingPreferences();
                void flushReadingSession(Date.now(), 1);
            }
        };
        const onBeforeUnload = () => {
            void flushPendingProgress();
            void flushPendingPreferences();
            void flushReadingSession(Date.now(), 1);
        };
        document.addEventListener('visibilitychange', onVisibility);
        window.addEventListener('beforeunload', onBeforeUnload);
        return () => {
            document.removeEventListener('visibilitychange', onVisibility);
            window.removeEventListener('beforeunload', onBeforeUnload);
        };
    }, [activeBookId]);

    // Android hardware Back interception within active reader
    useEffect(() => {
        if (!activeBookId) return;
        const onAndroidBack = (e: Event) => {
            if (e.defaultPrevented) return;
            if (lightboxImage) {
                setLightboxImage(null);
                e.preventDefault();
                return;
            }
            if (shortcutsOpen) {
                setShortcutsOpen(false);
                e.preventDefault();
                return;
            }
            if (annotationDialog) {
                setAnnotationDialog(null);
                e.preventDefault();
                return;
            }
            if (pendingSelection) {
                setPendingSelection(null);
                clearNativeSelection();
                e.preventDefault();
                return;
            }
            if (brightnessOpen) {
                setBrightnessOpen(false);
                e.preventDefault();
                return;
            }
            if (typographyOpen) {
                setTypographySheetOpen(false);
                e.preventDefault();
                return;
            }
            if (activeDrawerTab !== null) {
                setReaderDrawerTab(null);
                e.preventDefault();
                return;
            }
            if (ttsOpen) {
                setTtsOpen(false);
                e.preventDefault();
                return;
            }
            if (!chromeVisible) {
                setChromeVisible(true);
                e.preventDefault();
                return;
            }
            e.preventDefault();
            void closeReader();
        };
        window.addEventListener('omnireader-back', onAndroidBack);
        return () => window.removeEventListener('omnireader-back', onAndroidBack);
    }, [
        activeBookId,
        lightboxImage,
        shortcutsOpen,
        annotationDialog,
        pendingSelection,
        brightnessOpen,
        typographyOpen,
        activeDrawerTab,
        ttsOpen,
        chromeVisible,
        clearNativeSelection,
    ]);

    // Keyboard reading shortcuts
    useEffect(() => {
        if (!activeBookId) return;
        const onKeyDown = (e: KeyboardEvent) => {
            const target = e.target as HTMLElement | null;
            const tag = target?.tagName?.toLowerCase();
            if (
                tag === 'input' ||
                tag === 'textarea' ||
                tag === 'select' ||
                target?.isContentEditable
            ) {
                return;
            }
            if (e.key === '?' || (e.shiftKey && e.key === '/')) {
                if (!annotationDialog) {
                    e.preventDefault();
                    setShortcutsOpen(open => !open);
                }
                return;
            }
            if (lightboxImage) return;
            if (shortcutsOpen) return;
            if (annotationDialog || activeDrawerTab !== null || typographyOpen) return;
            if (e.key === 'Escape') {
                if (pendingSelection) {
                    setPendingSelection(null);
                    clearNativeSelection();
                } else if (brightnessOpen) {
                    setBrightnessOpen(false);
                } else if (ttsOpen) {
                    setTtsOpen(false);
                } else if (!chromeVisible) {
                    setChromeVisible(true);
                } else {
                    void closeReader();
                }
                return;
            }
            if (e.ctrlKey || e.metaKey || e.altKey) return;

            if (e.key === 'ArrowLeft') {
                e.preventDefault();
                if (isVerticalRtl) rendererRef.current?.next();
                else rendererRef.current?.prev();
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                if (isVerticalRtl) rendererRef.current?.prev();
                else rendererRef.current?.next();
            } else if (e.key === 'PageUp') {
                e.preventDefault();
                rendererRef.current?.prev();
            } else if (e.key === 'PageDown' || e.key === ' ') {
                e.preventDefault();
                rendererRef.current?.next();
            } else if (e.key === 't' || e.key === 'T') {
                e.preventDefault();
                setReaderDrawerTab('toc');
            } else if (e.key === '/') {
                e.preventDefault();
                setReaderDrawerTab('search');
            } else if (e.key === 'a' || e.key === 'A') {
                e.preventDefault();
                openReaderSettings();
            } else if (e.key === 'r' || e.key === 'R') {
                e.preventDefault();
                setTtsOpen(v => !v);
            } else if (e.key === 'f' || e.key === 'F') {
                e.preventDefault();
                setChromeVisible(v => !v);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [
        activeBookId,
        lightboxImage,
        shortcutsOpen,
        annotationDialog,
        activeDrawerTab,
        typographyOpen,
        pendingSelection,
        brightnessOpen,
        ttsOpen,
        chromeVisible,
        isVerticalRtl,
        clearNativeSelection,
    ]);

    const handleTextSelection = useCallback((selection: SelectionResolution | null) => {
        setPendingSelection(selection);
    }, []);

    const handlePickColor = async (color: HighlightColor) => {
        if (!pendingSelection) return;
        const sel = pendingSelection;
        setPendingSelection(null);
        clearNativeSelection();
        await createHighlightAnnotation({
            quote: sel.quote,
            color,
            locator: sel.locator,
        });
    };

    const handleOpenNoteDialog = () => {
        if (!pendingSelection) return;
        const sel = pendingSelection;
        setPendingSelection(null);
        clearNativeSelection();
        setAnnotationDialog({ mode: 'create', selection: sel });
    };

    const handleSearchSelectedQuote = () => {
        if (!pendingSelection) return;
        const q = pendingSelection.quote.trim().slice(0, 60);
        setPendingSelection(null);
        clearNativeSelection();
        if (!q) return;
        setReaderDrawerTab('search');
        void runReaderSearch(q);
    };

    const handleExpandSelectionToParagraph = () => {
        const expanded = rendererRef.current?.expandSelectionToParagraph?.();
        if (expanded) {
            setPendingSelection(expanded);
        }
    };

    const handleClickAnnotation = useCallback(
        (annotationId: string) => {
            const found = activeBookAnnotations.find(a => a.id === annotationId);
            if (!found) return;
            setPendingSelection(null);
            setAnnotationDialog({ mode: 'edit', annotation: found });
        },
        [activeBookAnnotations],
    );

    const handleAddBookmark = async () => {
        const bm = await addBookmarkAtCurrent();
        if (bm) {
            pushToast(t('reader.bookmarks'), 'success');
        }
    };

    const handleCyclePageMode = () => {
        const next = preferences.paginationMode === 'scroll' ? 'paginated-single' : 'scroll';
        void updateReaderPreferences({ paginationMode: next });
    };

    const handleScrub = (fraction: number) => {
        if (!payload) return;
        const clamped = Math.min(1, Math.max(0, fraction));
        let locator: ReadingLocator;
        if (payload.format === 'txt') {
            const total = Math.max(1, payload.txtChapters.length);
            const raw = clamped * total;
            const chIdx = clamped >= 1 ? total - 1 : Math.min(total - 1, Math.floor(raw));
            const fracInCh = clamped >= 1 ? 1 : raw - chIdx;
            locator = {
                chapterIndex: chIdx,
                blockIndex: 0,
                charOffset: 0,
                blockProgress: fracInCh,
                percentage: clamped,
                chapterTitle: payload.txtChapters[chIdx]?.title,
            };
        } else if (payload.format === 'epub') {
            const total = Math.max(1, payload.epubChapters.length);
            const raw = clamped * total;
            const chIdx = clamped >= 1 ? total - 1 : Math.min(total - 1, Math.floor(raw));
            const fracInCh = clamped >= 1 ? 1 : raw - chIdx;
            locator = {
                chapterIndex: chIdx,
                blockIndex: 0,
                charOffset: 0,
                blockProgress: fracInCh,
                percentage: clamped,
                chapterTitle: payload.epubChapters[chIdx]?.title,
            };
        } else if (payload.format === 'pdf') {
            const total = Math.max(1, pdfNumPages || pdfPageTexts.length || 1);
            const pageIdx = Math.min(total - 1, Math.max(0, Math.round(clamped * (total - 1))));
            locator = {
                chapterIndex: pageIdx,
                blockIndex: 0,
                charOffset: 0,
                blockProgress: 0,
                percentage: (pageIdx + 1) / total,
                chapterTitle: `Page ${pageIdx + 1}`,
            };
        } else {
            locator = {
                chapterIndex: 0,
                blockIndex: 0,
                charOffset: 0,
                blockProgress: clamped,
                percentage: clamped,
                chapterTitle: activeBook?.title,
            };
        }
        navigateReaderTo(locator, { recordHistory: true, immediate: true });
    };

    const hasNearbyBookmark = useMemo(() => {
        const curPct = currentLocator?.percentage ?? 0;
        return activeBookAnnotations.some(
            a =>
                a.kind === 'bookmark' &&
                a.deletedAt === null &&
                Math.abs(a.locator.percentage - curPct) < 0.015,
        );
    }, [activeBookAnnotations, currentLocator?.percentage]);

    const handleTtsChapterFinished = useCallback((): boolean => {
        if (!payload) return false;
        const curCh = currentLocator?.chapterIndex ?? 0;
        if (payload.format === 'txt' && curCh < payload.txtChapters.length - 1) {
            const nextIdx = curCh + 1;
            const total = Math.max(1, payload.txtChapters.length);
            setTtsAutoPlayNext(true);
            navigateReaderTo(
                {
                    chapterIndex: nextIdx,
                    blockIndex: 0,
                    charOffset: 0,
                    blockProgress: 0,
                    percentage: nextIdx / total,
                    chapterTitle: payload.txtChapters[nextIdx]?.title,
                },
                { recordHistory: false, immediate: true },
            );
            return true;
        }
        if (payload.format === 'epub' && curCh < payload.epubChapters.length - 1) {
            const nextIdx = curCh + 1;
            const total = Math.max(1, payload.epubChapters.length);
            setTtsAutoPlayNext(true);
            navigateReaderTo(
                {
                    chapterIndex: nextIdx,
                    blockIndex: 0,
                    charOffset: 0,
                    blockProgress: 0,
                    percentage: nextIdx / total,
                    chapterTitle: payload.epubChapters[nextIdx]?.title,
                },
                { recordHistory: false, immediate: true },
            );
            return true;
        }
        setTtsAutoPlayNext(false);
        return false;
    }, [payload, currentLocator?.chapterIndex]);

    const handleProgressCallback = useCallback((loc: ReadingLocator) => {
        void updateReaderProgress(loc, false);
    }, []);

    const handleEpubLinkNav = useCallback((loc: ReadingLocator) => {
        navigateReaderTo(loc, { recordHistory: true, immediate: true });
    }, []);

    const handleImageClick = useCallback((src: string, alt?: string) => {
        setLightboxImage({ src, alt });
    }, []);

    const pctDisplay = Math.round((currentLocator?.percentage ?? 0) * 100);
    const displayBookTitle = activeBook?.title ? convertScript(activeBook.title) : '';
    const displayChapterTitle = currentLocator?.chapterTitle
        ? convertScript(currentLocator.chapterTitle)
        : '';
    const popoverPosition = pendingSelection
        ? {
              x: (pendingSelection.rect.left + pendingSelection.rect.right) / 2,
              y: pendingSelection.rect.top,
          }
        : null;

    const getToolMeta = (
        action: ReaderToolActionId,
    ): {
        label: string;
        shortLabel: string;
        testId: string;
        icon: ReactNode;
        active?: boolean;
        desktopOnly?: boolean;
        onClick: () => void;
    } => {
        switch (action) {
            case 'bookmark':
                return {
                    label: t('reader.addBookmark'),
                    shortLabel: t('reader.bookmarks'),
                    testId: 'reader-add-bookmark-btn',
                    icon: <IconBookmark size={17} filled={hasNearbyBookmark} className="shrink-0" />,
                    active: hasNearbyBookmark,
                    onClick: () => void handleAddBookmark(),
                };
            case 'search':
                return {
                    label: t('reader.search'),
                    shortLabel: t('common.search'),
                    testId: 'reader-btn-search',
                    icon: <IconSearch size={17} className="shrink-0" />,
                    active: activeDrawerTab === 'search',
                    onClick: () => setReaderDrawerTab('search'),
                };
            case 'toc':
                return {
                    label: t('reader.toc'),
                    shortLabel: t('reader.toc'),
                    testId: 'reader-btn-toc',
                    icon: <IconList size={17} className="shrink-0" />,
                    active: activeDrawerTab === 'toc',
                    onClick: () => setReaderDrawerTab('toc'),
                };
            case 'notes':
                return {
                    label: t('reader.highlights'),
                    shortLabel: t('reader.notesShort'),
                    testId: 'reader-btn-highlights',
                    icon: <IconHighlighter size={17} className="shrink-0" />,
                    active: activeDrawerTab === 'highlights' || activeDrawerTab === 'bookmarks',
                    onClick: () => setReaderDrawerTab('highlights'),
                };
            case 'tts':
                return {
                    label: t('reader.tts'),
                    shortLabel: t('reader.ttsShort'),
                    testId: 'reader-btn-tts',
                    icon: <IconVolume size={17} className="shrink-0" />,
                    active: ttsOpen,
                    onClick: () => setTtsOpen(v => !v),
                };
            case 'settings':
                return {
                    label: t('reader.settingsTitle'),
                    shortLabel: t('reader.settingsShort'),
                    testId: 'reader-btn-settings',
                    icon: <IconSettings size={17} className="shrink-0" />,
                    active: typographyOpen,
                    onClick: () => openReaderSettings(),
                };
            case 'layout':
                return {
                    label: t('typo.tabLayout'),
                    shortLabel: t('reader.layoutShort'),
                    testId: 'reader-btn-layout',
                    icon: <IconType size={17} className="shrink-0" />,
                    active: typographyOpen && settingsTab === 'layout',
                    onClick: () => openReaderSettings('layout'),
                };
            case 'theme':
                return {
                    label: t('typo.tabTheme'),
                    shortLabel: t('reader.themeShort'),
                    testId: 'reader-btn-theme',
                    icon: <IconSunMoon size={17} className="shrink-0" />,
                    active: typographyOpen && settingsTab === 'theme',
                    onClick: () => openReaderSettings('theme'),
                };
            case 'toolbar':
                return {
                    label: t('typo.tabToolbar'),
                    shortLabel: t('reader.toolbarShort'),
                    testId: 'reader-btn-toolbar',
                    icon: <IconGrid size={17} className="shrink-0" />,
                    active: typographyOpen && settingsTab === 'toolbar',
                    onClick: () => openReaderSettings('toolbar'),
                };
            case 'brightness':
                return {
                    label: t('reader.brightness'),
                    shortLabel: t('reader.brightness'),
                    testId: 'reader-btn-brightness',
                    icon: <IconSliders size={17} className="shrink-0" />,
                    active: brightnessOpen,
                    onClick: () => setBrightnessOpen(v => !v),
                };
            case 'eyeCare':
                return {
                    label: t('typo.eyeCareTitle'),
                    shortLabel: t('reader.eyeCare'),
                    testId: 'reader-btn-eyecare',
                    icon: <IconEye size={17} className="shrink-0" />,
                    active: preferences.eyeCareEnabled,
                    onClick: () =>
                        void updateReaderPreferences({
                            eyeCareEnabled: !preferences.eyeCareEnabled,
                        }),
                };
            case 'pageMode':
                return {
                    label: t('typo.mode'),
                    shortLabel: t('reader.pageMode'),
                    testId: 'reader-btn-pagemode',
                    icon: <IconLayers size={17} className="shrink-0" />,
                    onClick: handleCyclePageMode,
                };
            case 'shortcuts':
                return {
                    label: t('reader.shortcuts'),
                    shortLabel: t('reader.shortcuts'),
                    testId: 'reader-btn-shortcuts',
                    icon: <IconKeyboard size={17} className="shrink-0" />,
                    desktopOnly: true,
                    onClick: () => setShortcutsOpen(true),
                };
        }
    };

    const normalizedToolbar = useMemo(
        () => normalizeToolbarConfig(preferences.toolbarConfig),
        [preferences.toolbarConfig],
    );
    const topTools = normalizedToolbar.top;
    const bottomTools = normalizedToolbar.bottom;
    const showBottomProgressBar = normalizedToolbar.showProgressBar !== false;

    const webDimOpacity =
        !preferences.followSystemBrightness &&
        !hasAndroidNativeBridge() &&
        preferences.brightness < 0.99
            ? Math.min(0.68, Math.max(0, (1 - preferences.brightness) * 0.72))
            : 0;

    const showTopInfoBar =
        !loadingBook && !loadError && Boolean(preferences.statusBar.topBar?.enabled);
    const showBottomInfoBar =
        !loadingBook && !loadError && Boolean(preferences.statusBar.bottomBar?.enabled);

    return (
        <div
            data-testid="reader-workspace"
            data-immersive={effectiveChromeVisible ? 'false' : 'true'}
            data-writing-direction={writingDirection}
            data-text-script={textScript}
            data-reader-theme={preferences.readerTheme}
            style={{ backgroundColor: palette.bg, color: palette.text }}
            className="h-full flex flex-col overflow-hidden relative"
        >
            {/* Custom Reading Wallpaper Layer (with Blur & Opacity) */}
            {hasCustomWallpaper ? (
                <div
                    aria-hidden="true"
                    data-testid="reader-wallpaper-layer"
                    className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
                >
                    <img
                        src={preferences.backgroundImage.dataUrl}
                        alt=""
                        className="w-full h-full object-cover scale-105"
                        style={{
                            filter:
                                preferences.backgroundImage.blurPx > 0
                                    ? `blur(${preferences.backgroundImage.blurPx}px)`
                                    : undefined,
                            opacity: preferences.backgroundImage.opacity,
                        }}
                    />
                </div>
            ) : null}

            {/* Floating Reader Top Bar Overlay (zero reflow on toggle!) */}
            <header
                aria-hidden={!effectiveChromeVisible}
                data-testid="reader-top-bar"
                className={`absolute inset-x-0 top-0 z-30 bg-[var(--bg-surface)]/95 backdrop-blur-md border-b border-[var(--border-subtle)] shadow-[var(--shadow-card)] pt-[var(--reader-header-safe-top,var(--safe-top))] transition-all duration-200 ease-out ${
                    effectiveChromeVisible
                        ? 'translate-y-0 opacity-100'
                        : '-translate-y-full opacity-0 pointer-events-none'
                }`}
            >
                <div className="h-12 sm:h-13 px-2.5 sm:px-5 flex items-center justify-between gap-2">
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void closeReader()}
                        data-testid="reader-exit-btn"
                        className="shrink-0 px-2 sm:px-3"
                    >
                        <IconChevronLeft size={17} />
                        <span className="hidden sm:inline">{t('reader.exit')}</span>
                    </Button>

                    <div className="min-w-0 flex-1 text-center px-1.5">
                        <div className="text-sm font-semibold truncate text-[var(--text-primary)]">
                            {displayBookTitle}
                        </div>
                        {displayChapterTitle ? (
                            <div className="text-[11px] text-[var(--text-muted)] truncate">
                                {displayChapterTitle}
                            </div>
                        ) : null}
                    </div>

                    <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
                        {topTools.map(actionId => {
                            const meta = getToolMeta(actionId);
                            return (
                                <button
                                    key={actionId}
                                    type="button"
                                    onClick={meta.onClick}
                                    aria-label={meta.label}
                                    title={meta.label}
                                    data-testid={meta.testId}
                                    className={`${
                                        meta.desktopOnly ? 'hidden sm:inline-flex' : 'inline-flex'
                                    } items-center justify-center p-2 rounded-lg cursor-pointer transition-colors ${
                                        meta.active
                                            ? 'text-[var(--accent)] bg-[var(--accent-soft)]'
                                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
                                    }`}
                                >
                                    {meta.icon}
                                </button>
                            );
                        })}
                    </div>
                </div>

                {/* Non-intrusive remote reading progress offer */}
                {remoteProgressOffer ? (
                    <div
                        data-testid="remote-progress-banner"
                        className="px-4 py-2 bg-[var(--accent-soft)] border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2.5 text-xs"
                    >
                        <span className="text-[var(--text-primary)] font-medium min-w-0 truncate flex-1">
                            {t('reader.remoteOffer', {
                                device: remoteProgressOffer.deviceName || 'Remote',
                                pct: Math.round(remoteProgressOffer.locator.percentage * 100),
                            })}
                        </span>
                        <div className="flex items-center gap-2 shrink-0">
                            <Button
                                size="sm"
                                variant="primary"
                                onClick={applyRemoteProgressOffer}
                                data-testid="remote-progress-jump"
                            >
                                {t('reader.remoteJump')}
                            </Button>
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={dismissRemoteProgressOffer}
                                data-testid="remote-progress-dismiss"
                            >
                                {t('reader.remoteDismiss')}
                            </Button>
                        </div>
                    </div>
                ) : null}
            </header>

            {/* Reader Content Area (Utilizes top cutout & bottom navigation area; drawers/menus clear safe insets separately) */}
            <main
                className="relative flex-1 min-h-0 flex flex-col z-10"
                style={{
                    paddingTop: showTopInfoBar ? undefined : '4px',
                    paddingBottom: showBottomInfoBar ? undefined : '4px',
                    paddingLeft: 'var(--reader-safe-left)',
                    paddingRight: 'var(--reader-safe-right)',
                }}
            >
                {showTopInfoBar ? (
                    <ReaderStatusBar
                        placement="top"
                        config={preferences.statusBar.topBar}
                        chapterTitle={displayChapterTitle}
                        bookTitle={displayBookTitle}
                        bookPercentage={currentLocator?.percentage ?? 0}
                        pageMetrics={pageMetrics}
                        immersive={!effectiveChromeVisible}
                        transparentBg
                        textColor={palette.secondary}
                        bgColor={palette.bg}
                    />
                ) : null}

                {loadingBook ? (
                    <div className="flex-1 flex items-center justify-center text-sm text-[var(--text-muted)]">
                        {t('common.loading')}
                    </div>
                ) : loadError ? (
                    <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8 text-center">
                        <p className="text-sm text-[var(--danger)] m-0 max-w-md">{loadError}</p>
                        <Button variant="secondary" onClick={() => void closeReader()}>
                            {t('reader.exit')}
                        </Button>
                    </div>
                ) : (
                    <Suspense
                        fallback={
                            <div className="flex-1 flex items-center justify-center text-sm text-[var(--text-muted)]">
                                {t('common.loading')}
                            </div>
                        }
                    >
                        {payload?.format === 'txt' ? (
                            <TxtRenderer
                                key={payload.id}
                                ref={rendererRef}
                                chapters={payload.txtChapters}
                                currentLocator={currentLocator}
                                navigationCommand={navigationCommand}
                                annotations={activeBookAnnotations}
                                preferences={preferences}
                                onProgressChange={handleProgressCallback}
                                onPageMetricsChange={setPageMetrics}
                                onTextSelection={handleTextSelection}
                                onClickAnnotation={handleClickAnnotation}
                                onCenterTap={handleToggleImmersive}
                            />
                        ) : payload?.format === 'md' ? (
                            <MdRenderer
                                key={payload.id}
                                ref={rendererRef}
                                markdown={payload.markdown}
                                currentLocator={currentLocator}
                                navigationCommand={navigationCommand}
                                annotations={activeBookAnnotations}
                                preferences={preferences}
                                onProgressChange={handleProgressCallback}
                                onPageMetricsChange={setPageMetrics}
                                onTextSelection={handleTextSelection}
                                onClickAnnotation={handleClickAnnotation}
                                onCenterTap={handleToggleImmersive}
                                onImageClick={handleImageClick}
                            />
                        ) : payload?.format === 'epub' ? (
                            <EpubRenderer
                                key={payload.id}
                                ref={rendererRef}
                                bookId={payload.id}
                                chapters={payload.epubChapters}
                                currentLocator={currentLocator}
                                navigationCommand={navigationCommand}
                                annotations={activeBookAnnotations}
                                preferences={preferences}
                                importedFonts={importedFonts}
                                onProgressChange={handleProgressCallback}
                                onPageMetricsChange={setPageMetrics}
                                onNavigateTo={handleEpubLinkNav}
                                onTextSelection={handleTextSelection}
                                onClickAnnotation={handleClickAnnotation}
                                onCenterTap={handleToggleImmersive}
                                onImageClick={handleImageClick}
                            />
                        ) : payload?.format === 'pdf' ? (
                            <PdfRenderer
                                key={payload.id}
                                ref={rendererRef}
                                bookId={payload.id}
                                pdfBytes={payload.pdfBytes}
                                currentLocator={currentLocator}
                                navigationCommand={navigationCommand}
                                annotations={activeBookAnnotations}
                                preferences={preferences}
                                chromeVisible={effectiveChromeVisible}
                                extractTextRequested={activeDrawerTab === 'search'}
                                onOutlineLoaded={setPdfOutline}
                                onPageTextsLoaded={texts => {
                                    setPdfNumPages(texts.length);
                                    setPdfPageTexts(texts);
                                }}
                                onNumPages={setPdfNumPages}
                                onProgressChange={handleProgressCallback}
                                onPageMetricsChange={setPageMetrics}
                                onTextSelection={handleTextSelection}
                                onClickAnnotation={handleClickAnnotation}
                                onCenterTap={handleToggleImmersive}
                            />
                        ) : null}
                    </Suspense>
                )}

                {showBottomInfoBar ? (
                    <ReaderStatusBar
                        placement="bottom"
                        config={preferences.statusBar.bottomBar}
                        chapterTitle={displayChapterTitle}
                        bookTitle={displayBookTitle}
                        bookPercentage={currentLocator?.percentage ?? 0}
                        pageMetrics={pageMetrics}
                        immersive={!effectiveChromeVisible}
                        transparentBg
                        textColor={palette.secondary}
                        bgColor={palette.bg}
                    />
                ) : null}
            </main>

            {/* Floating Bottom Stack: Quick Brightness Bar + TTS Bar + Customizable Bottom Control Panel (zero reflow!) */}
            <div className="absolute inset-x-0 bottom-0 z-30 flex flex-col pointer-events-none">
                {/* Quick Brightness Bar (when triggered from toolbar) */}
                {brightnessOpen ? (
                    <div
                        data-testid="reader-brightness-bar"
                        className="pointer-events-auto mx-3 sm:mx-5 mb-2 rounded-2xl bg-[var(--bg-surface)]/98 backdrop-blur-md border border-[var(--border-strong)] px-4 py-2.5 shadow-[var(--shadow-float)] flex flex-wrap items-center gap-3 text-xs"
                    >
                        <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] cursor-pointer shrink-0">
                            <input
                                type="checkbox"
                                checked={preferences.followSystemBrightness}
                                onChange={e =>
                                    void updateReaderPreferences({
                                        followSystemBrightness: e.target.checked,
                                    })
                                }
                                className="accent-[var(--accent)] cursor-pointer"
                            />
                            <span>{t('reader.followSystemBrightness')}</span>
                        </label>
                        <input
                            type="range"
                            min={0.15}
                            max={1}
                            step={0.05}
                            disabled={preferences.followSystemBrightness}
                            value={preferences.brightness}
                            onChange={e =>
                                void updateReaderPreferences(
                                    { brightness: Number(e.target.value) },
                                    { deferPersist: true },
                                )
                            }
                            className="flex-1 min-w-[120px] accent-[var(--accent)] disabled:opacity-40"
                        />
                        <span className="font-mono text-[var(--text-muted)] w-10 text-right tabular-nums">
                            {Math.round(preferences.brightness * 100)}%
                        </span>
                    </div>
                ) : null}

                {/* TTS Read-Aloud Bar */}
                {ttsOpen ? (
                    <div className="pointer-events-auto">
                        <TtsControlBar
                            key={`${payload?.id ?? 'none'}:${currentLocator?.chapterIndex ?? 0}`}
                            open
                            payload={payload}
                            chapterIndex={currentLocator?.chapterIndex ?? 0}
                            textScript={textScript}
                            convertScript={convertScript}
                            autoPlay={ttsAutoPlayNext}
                            onChapterFinished={handleTtsChapterFinished}
                            onPlayingChange={setTtsPlaying}
                            onClose={() => {
                                setTtsAutoPlayNext(false);
                                setTtsPlaying(false);
                                setTtsOpen(false);
                            }}
                        />
                    </div>
                ) : null}

                {/* Customizable Bottom Control Panel */}
                {showBottomProgressBar || bottomTools.length > 0 ? (
                    <footer
                        aria-hidden={!effectiveChromeVisible}
                        data-testid="reader-bottom-bar"
                        className={`bg-[var(--bg-surface)]/95 backdrop-blur-md border-t border-[var(--border-subtle)] shadow-[var(--shadow-float)] pb-[var(--reader-footer-safe-bottom)] transition-all duration-200 ease-out ${
                            effectiveChromeVisible
                                ? 'translate-y-0 opacity-100 pointer-events-auto'
                                : 'translate-y-full opacity-0 pointer-events-none'
                        }`}
                    >
                        {showBottomProgressBar ? (
                            <div
                                data-testid="reader-progress-bar-row"
                                className="px-3 sm:px-5 pt-2 pb-1.5 flex items-center gap-2.5"
                            >
                                <button
                                    type="button"
                                    onClick={() =>
                                        isVerticalRtl
                                            ? rendererRef.current?.next()
                                            : rendererRef.current?.prev()
                                    }
                                    aria-label={
                                        isVerticalRtl ? t('reader.nextPage') : t('reader.prevPage')
                                    }
                                    data-testid="reader-footer-prev"
                                    className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer shrink-0"
                                >
                                    <IconChevronLeft size={17} />
                                </button>

                                <input
                                    type="range"
                                    min={0}
                                    max={1000}
                                    step={1}
                                    aria-label="Reading progress"
                                    data-testid="reader-progress-scrubber"
                                    value={Math.round((currentLocator?.percentage ?? 0) * 1000)}
                                    onChange={e => handleScrub(Number(e.target.value) / 1000)}
                                    className="flex-1 min-w-0 accent-[var(--accent)] cursor-pointer"
                                />

                                <span
                                    data-testid="reader-progress-pct"
                                    className="w-10 text-right text-xs font-mono text-[var(--text-muted)] shrink-0 tabular-nums"
                                >
                                    {pctDisplay}%
                                </span>

                                <button
                                    type="button"
                                    onClick={() =>
                                        isVerticalRtl
                                            ? rendererRef.current?.prev()
                                            : rendererRef.current?.next()
                                    }
                                    aria-label={
                                        isVerticalRtl ? t('reader.prevPage') : t('reader.nextPage')
                                    }
                                    data-testid="reader-footer-next"
                                    className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer shrink-0"
                                >
                                    <IconChevronRight size={17} />
                                </button>
                            </div>
                        ) : null}

                        {bottomTools.length > 0 ? (
                            <div
                                className={`grid gap-1 px-2 sm:px-5 pb-2 ${
                                    showBottomProgressBar
                                        ? 'pt-1 border-t border-[var(--border-subtle)]/70'
                                        : 'pt-2'
                                }`}
                                style={{
                                    gridTemplateColumns: `repeat(${Math.min(6, Math.max(1, bottomTools.length))}, minmax(0, 1fr))`,
                                }}
                            >
                                {bottomTools.map(actionId => {
                                    const meta = getToolMeta(actionId);
                                    return (
                                        <button
                                            key={actionId}
                                            type="button"
                                            onClick={meta.onClick}
                                            aria-label={meta.label}
                                            title={meta.label}
                                            data-testid={meta.testId}
                                            className={`flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 min-w-0 rounded-lg text-[11px] leading-tight font-medium cursor-pointer transition-colors ${
                                                meta.active
                                                    ? 'text-[var(--accent)] bg-[var(--accent-soft)]'
                                                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                                            }`}
                                        >
                                            {meta.icon}
                                            <span className="truncate max-w-full">
                                                {meta.shortLabel}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        ) : null}
                    </footer>
                ) : null}
            </div>

            {/* Eye-Care Warm Blue-Light Filter Overlay (standard alpha + sepia backdrop works on light, dark, OLED & EPUB iframes) */}
            {preferences.eyeCareEnabled ? (
                <div
                    aria-hidden="true"
                    data-testid="reader-eyecare-overlay"
                    className="pointer-events-none fixed inset-0 z-40 transition-colors duration-200"
                    style={{
                        backgroundColor: `rgba(255, 142, 24, ${Math.min(0.45, Math.max(0.06, preferences.eyeCareIntensity * 0.56)).toFixed(3)})`,
                        backdropFilter: `sepia(${Math.min(0.55, Math.max(0.1, preferences.eyeCareIntensity * 0.65)).toFixed(2)})`,
                        WebkitBackdropFilter: `sepia(${Math.min(0.55, Math.max(0.1, preferences.eyeCareIntensity * 0.65)).toFixed(2)})`,
                    }}
                />
            ) : null}

            {/* Non-Android Web/Desktop Brightness Dim Overlay */}
            {webDimOpacity > 0 ? (
                <div
                    aria-hidden="true"
                    data-testid="reader-brightness-overlay"
                    className="pointer-events-none fixed inset-0 z-40"
                    style={{ backgroundColor: `rgba(0, 0, 0, ${webDimOpacity})` }}
                />
            ) : null}

            {/* Selection Highlight Popover */}
            <SelectionPopover
                position={popoverPosition}
                quote={pendingSelection?.quote ?? ''}
                onPickColor={color => void handlePickColor(color)}
                onAddNote={handleOpenNoteDialog}
                onExpandParagraph={
                    payload?.format !== 'pdf' ? handleExpandSelectionToParagraph : undefined
                }
                onSearchQuote={handleSearchSelectedQuote}
                onDismiss={() => {
                    setPendingSelection(null);
                    clearNativeSelection();
                }}
            />

            {/* Annotation Create/Edit Modal */}
            <AnnotationModal
                open={annotationDialog !== null}
                quote={
                    annotationDialog?.mode === 'create'
                        ? annotationDialog.selection.quote
                        : annotationDialog?.annotation.quote ?? ''
                }
                initialColor={
                    annotationDialog?.mode === 'edit'
                        ? annotationDialog.annotation.color
                        : 'amber'
                }
                initialNote={
                    annotationDialog?.mode === 'edit' ? annotationDialog.annotation.note : ''
                }
                existing={
                    annotationDialog?.mode === 'edit' ? annotationDialog.annotation : null
                }
                onSave={async (color, note) => {
                    if (annotationDialog?.mode === 'create') {
                        await createHighlightAnnotation({
                            quote: annotationDialog.selection.quote,
                            color: color ?? 'amber',
                            note,
                            locator: annotationDialog.selection.locator,
                        });
                    } else if (annotationDialog?.mode === 'edit') {
                        await updateAnnotationEntry(annotationDialog.annotation.id, {
                            color,
                            note,
                        });
                    }
                }}
                onDelete={
                    annotationDialog?.mode === 'edit'
                        ? async () => {
                              await removeAnnotationEntry(annotationDialog.annotation.id);
                          }
                        : undefined
                }
                onClose={() => setAnnotationDialog(null)}
            />

            {/* Keyboard Shortcuts Cheat-Sheet Modal */}
            <ShortcutsModal
                open={shortcutsOpen}
                writingDirection={writingDirection}
                onClose={() => setShortcutsOpen(false)}
            />

            {/* Right Navigation / Search / Annotations Drawer */}
            <ReaderDrawer
                onEditAnnotation={ann => setAnnotationDialog({ mode: 'edit', annotation: ann })}
            />

            {/* Full-Screen Zoomable Image Lightbox (EPUB & Markdown) */}
            <ImageLightbox
                key={lightboxImage?.src ?? 'none'}
                image={lightboxImage}
                onClose={() => setLightboxImage(null)}
            />

            {/* Typography & View Sheet */}
            <TypographySheet />
        </div>
    );
}
