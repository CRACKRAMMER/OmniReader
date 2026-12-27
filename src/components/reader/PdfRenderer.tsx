import {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState,
} from 'react';
import {
    openPdfDocument,
    TextLayer,
    type PDFDocumentProxy,
} from '../../services/pdfRuntime.ts';
import { getKv, setKv } from '../../storage/repositories.ts';
import { useI18n } from '../../i18n/index.ts';
import type {
    AnnotationRecord,
    PdfNormRect,
    ReaderPreferences,
    ReadingLocator,
    TocItem,
} from '../../types/index.ts';
import type { SelectionResolution } from '../../utils/domHighlights.ts';
import { resolveHorizontalSwipe, resolveTapAction } from '../../utils/readerGestures.ts';
import {
    resolvePdfPageThemeStyle,
    resolveReaderPalette,
    type PdfPageThemeStyle,
} from '../../utils/readerThemes.ts';
import { IconChevronLeft, IconChevronRight, IconSunMoon } from '../ui/Icons.tsx';
import { Select } from '../ui/Select.tsx';
import type { ReaderPageMetrics, RendererHandle } from './TxtRenderer.tsx';

type ZoomMode = 'fit-width' | 'fit-height' | 0.75 | 1 | 1.25 | 1.5 | 2;

function isValidZoomMode(val: unknown): val is ZoomMode {
    return (
        val === 'fit-width' ||
        val === 'fit-height' ||
        val === 0.75 ||
        val === 1 ||
        val === 1.25 ||
        val === 1.5 ||
        val === 2
    );
}

interface RawOutlineNode {
    title: string;
    dest: string | unknown[] | null;
    items?: RawOutlineNode[];
}

async function resolveOutlineDestPage(
    pdf: PDFDocumentProxy,
    dest: string | unknown[] | null,
): Promise<number | null> {
    if (!dest) return null;
    try {
        const resolved = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
        if (!Array.isArray(resolved) || resolved.length === 0) return null;
        const ref = resolved[0];
        if (typeof ref === 'number') {
            return Math.min(Math.max(0, ref), pdf.numPages - 1);
        }
        if (ref && typeof ref === 'object') {
            const idx = await pdf.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
            return Math.min(Math.max(0, idx), pdf.numPages - 1);
        }
        return null;
    } catch {
        return null;
    }
}

async function buildPdfToc(
    pdf: PDFDocumentProxy,
    nodes: RawOutlineNode[] | null,
    level = 0,
    counter = { idx: 0 },
): Promise<TocItem[]> {
    if (!nodes || nodes.length === 0) return [];
    const items: TocItem[] = [];
    for (const node of nodes) {
        const pageIdx = (await resolveOutlineDestPage(pdf, node.dest)) ?? 0;
        const id = `pdf-toc-${counter.idx++}`;
        const children = node.items?.length
            ? await buildPdfToc(pdf, node.items, level + 1, counter)
            : undefined;
        items.push({
            id,
            title: node.title?.trim() || `Page ${pageIdx + 1}`,
            level,
            locator: {
                chapterIndex: pageIdx,
                blockIndex: 0,
                charOffset: 0,
                blockProgress: 0,
                percentage: (pageIdx + 1) / Math.max(1, pdf.numPages),
                chapterTitle: node.title?.trim() || `Page ${pageIdx + 1}`,
            },
            children,
        });
    }
    return items;
}

function PdfPageCanvas({
    pdf,
    pageIndex,
    numPages,
    scale,
    widthPx,
    heightPx,
    annotations,
    pageThemeStyle,
    onPageMetrics,
    onTextSelection,
    onClickAnnotation,
}: {
    pdf: PDFDocumentProxy;
    pageIndex: number;
    numPages: number;
    scale: number;
    widthPx: number;
    heightPx: number;
    annotations: AnnotationRecord[];
    pageThemeStyle: PdfPageThemeStyle;
    onPageMetrics: (pageIndex: number, baseWidth: number, baseHeight: number) => void;
    onTextSelection: (selection: SelectionResolution) => void;
    onClickAnnotation: (annotationId: string) => void;
}) {
    const pageWrapRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const textLayerRef = useRef<HTMLDivElement | null>(null);
    const activeRenderPromiseRef = useRef<Promise<void>>(Promise.resolve());
    const [actualSize, setActualSize] = useState<{ width: number; height: number } | null>(null);
    const onPageMetricsRef = useRef(onPageMetrics);
    useEffect(() => {
        onPageMetricsRef.current = onPageMetrics;
    }, [onPageMetrics]);

    useEffect(() => {
        let cancelled = false;
        let loadedPage: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null;
        let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;
        let textLayer: TextLayer | null = null;

        const run = async () => {
            try {
                // Ensure any previous cancelled render on the same canvas has fully settled
                await activeRenderPromiseRef.current.catch(() => {});
                if (cancelled) return;

                const page = await pdf.getPage(pageIndex + 1);
                loadedPage = page;
                if (cancelled) {
                    try {
                        page.cleanup();
                    } catch {
                        // ignore cleanup race
                    }
                    return;
                }
                const baseVp = page.getViewport({ scale: 1 });
                onPageMetricsRef.current(pageIndex, baseVp.width || 595, baseVp.height || 842);

                const viewport = page.getViewport({ scale });
                setActualSize({
                    width: Math.floor(viewport.width),
                    height: Math.floor(viewport.height),
                });

                const canvas = canvasRef.current;
                const textLayerEl = textLayerRef.current;
                if (!canvas || !textLayerEl) return;

                // Clear stale previous page's text layer immediately before starting the new render
                textLayerEl.replaceChildren();

                const isMobileViewport =
                    typeof window !== 'undefined' && window.innerWidth < 768;
                const MAX_PDF_CANVAS_PIXELS = isMobileViewport ? 4_000_000 : 10_000_000;
                const rawDpr = Math.min(3, window.devicePixelRatio || 1);
                const areaAtRawDpr = viewport.width * viewport.height * rawDpr * rawDpr;
                const dpr =
                    areaAtRawDpr > MAX_PDF_CANVAS_PIXELS
                        ? Math.max(
                              1,
                              Math.sqrt(
                                  MAX_PDF_CANVAS_PIXELS /
                                      Math.max(1, viewport.width * viewport.height),
                              ),
                          )
                        : rawDpr;
                canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
                canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
                canvas.style.width = `${Math.floor(viewport.width)}px`;
                canvas.style.height = `${Math.floor(viewport.height)}px`;

                renderTask = page.render({
                    canvas,
                    viewport,
                    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
                });
                activeRenderPromiseRef.current = renderTask.promise.catch(() => {});
                await renderTask.promise;
                if (cancelled) return;

                textLayerEl.replaceChildren();
                textLayerEl.style.setProperty('--total-scale-factor', String(viewport.scale));
                textLayerEl.style.width = `${Math.floor(viewport.width)}px`;
                textLayerEl.style.height = `${Math.floor(viewport.height)}px`;

                const textContentSource = await page.getTextContent();
                if (cancelled) return;

                textLayer = new TextLayer({
                    textContentSource,
                    container: textLayerEl,
                    viewport,
                });
                await textLayer.render();
            } catch (err) {
                if (
                    cancelled ||
                    (err instanceof Error && err.name === 'RenderingCancelledException')
                ) {
                    return;
                }
            }
        };

        const canvasAtMount = canvasRef.current;
        void run();

        return () => {
            cancelled = true;
            try {
                renderTask?.cancel();
            } catch {
                // ignore cancellation race
            }
            try {
                textLayer?.cancel();
            } catch {
                // ignore cancellation race
            }
            if (canvasAtMount) {
                canvasAtMount.width = 0;
                canvasAtMount.height = 0;
            }
            if (loadedPage) {
                try {
                    loadedPage.cleanup();
                } catch {
                    // ignore cleanup race
                }
                loadedPage = null;
            }
        };
    }, [pdf, pageIndex, scale]);

    const handleSelectionCheck = useCallback(() => {
        const pageEl = pageWrapRef.current;
        if (!pageEl) return;
        const selection = window.getSelection();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;

        const range = selection.getRangeAt(0);
        if (!pageEl.contains(range.startContainer) && !pageEl.contains(range.endContainer)) {
            return;
        }
        const quote = selection.toString().trim();
        if (!quote) return;

        const pageRect = pageEl.getBoundingClientRect();
        if (pageRect.width <= 0 || pageRect.height <= 0) return;

        const rawRects = Array.from(range.getClientRects()).filter(
            r => r.width >= 2 && r.height >= 2,
        );
        const pdfRects: PdfNormRect[] = [];
        for (const r of rawRects) {
            const left = Math.max(pageRect.left, r.left);
            const right = Math.min(pageRect.right, r.right);
            const top = Math.max(pageRect.top, r.top);
            const bottom = Math.min(pageRect.bottom, r.bottom);
            if (right <= left || bottom <= top) continue;
            pdfRects.push({
                x: Math.max(0, Math.min(1, (left - pageRect.left) / pageRect.width)),
                y: Math.max(0, Math.min(1, (top - pageRect.top) / pageRect.height)),
                w: Math.max(0.004, Math.min(1, (right - left) / pageRect.width)),
                h: Math.max(0.008, Math.min(1, (bottom - top) / pageRect.height)),
            });
        }

        const anchor = range.getBoundingClientRect();
        if (pdfRects.length === 0 && anchor.width > 0 && anchor.height > 0) {
            pdfRects.push({
                x: Math.max(0, Math.min(1, (anchor.left - pageRect.left) / pageRect.width)),
                y: Math.max(0, Math.min(1, (anchor.top - pageRect.top) / pageRect.height)),
                w: Math.max(0.01, Math.min(1, anchor.width / pageRect.width)),
                h: Math.max(0.01, Math.min(1, anchor.height / pageRect.height)),
            });
        }

        onTextSelection({
            quote: quote.slice(0, 1200),
            rect: {
                left: anchor.left,
                top: anchor.top,
                right: anchor.right,
                bottom: anchor.bottom,
                width: anchor.width,
                height: anchor.height,
            },
            locator: {
                chapterIndex: pageIndex,
                blockIndex: 0,
                charOffset: 0,
                charLength: quote.length,
                blockProgress: 0,
                percentage: (pageIndex + 1) / Math.max(1, numPages),
                chapterTitle: `Page ${pageIndex + 1}`,
                snippet: quote.slice(0, 180),
                pdfRects,
            },
        });
    }, [numPages, onTextSelection, pageIndex]);

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const onSelectionChange = () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => handleSelectionCheck(), 100);
        };
        document.addEventListener('selectionchange', onSelectionChange);
        return () => {
            document.removeEventListener('selectionchange', onSelectionChange);
            if (timer) clearTimeout(timer);
        };
    }, [handleSelectionCheck]);

    const boxWidth = actualSize?.width ?? Math.floor(widthPx);
    const boxHeight = actualSize?.height ?? Math.floor(heightPx);

    return (
        <div
            ref={pageWrapRef}
            data-pdf-page-index={pageIndex}
            data-testid={`pdf-page-${pageIndex}`}
            onMouseUp={handleSelectionCheck}
            onTouchEnd={() => setTimeout(handleSelectionCheck, 45)}
            style={{
                width: `${boxWidth}px`,
                height: `${boxHeight}px`,
                backgroundColor: pageThemeStyle.containerBg,
            }}
            className="relative shadow-[var(--shadow-card)] rounded-sm select-text overflow-hidden shrink-0"
        >
            <canvas
                ref={canvasRef}
                className="block"
                style={{
                    filter: pageThemeStyle.canvasFilter,
                    mixBlendMode: pageThemeStyle.canvasBlendMode,
                }}
            />
            <div ref={textLayerRef} className="textLayer z-20" />
            <div className="pointer-events-none absolute inset-0 z-30">
                {annotations.flatMap(ann =>
                    (ann.locator.pdfRects ?? []).map((r, rIdx) => (
                        <button
                            key={`${ann.id}-${rIdx}`}
                            type="button"
                            data-annotation-id={ann.id}
                            data-hl-color={ann.color ?? 'amber'}
                            data-testid={`pdf-hl-${ann.id}`}
                            aria-label={ann.quote || 'Highlight'}
                            onClick={e => {
                                e.stopPropagation();
                                onClickAnnotation(ann.id);
                            }}
                            style={{
                                left: `${r.x * 100}%`,
                                top: `${r.y * 100}%`,
                                width: `${r.w * 100}%`,
                                height: `${r.h * 100}%`,
                                backgroundColor: `var(--hl-${ann.color ?? 'amber'})`,
                                mixBlendMode: pageThemeStyle.highlightBlendMode,
                            }}
                            className="pointer-events-auto absolute rounded-[2px] border-b border-black/20 cursor-pointer hover:brightness-95"
                        />
                    )),
                )}
            </div>
        </div>
    );
}

export const PdfRenderer = forwardRef<
    RendererHandle,
    {
        bookId: string;
        pdfBytes: Uint8Array;
        currentLocator: ReadingLocator | null;
        navigationCommand: { nonce: number; locator: ReadingLocator } | null;
        annotations: AnnotationRecord[];
        preferences: ReaderPreferences;
        chromeVisible?: boolean;
        hasRemoteOffer?: boolean;
        extractTextRequested?: boolean;
        onOutlineLoaded: (toc: TocItem[]) => void;
        onPageTextsLoaded: (texts: string[]) => void;
        onNumPages?: (numPages: number) => void;
        onProgressChange: (locator: ReadingLocator) => void;
        onPageMetricsChange?: (metrics: ReaderPageMetrics | null) => void;
        onTextSelection: (selection: SelectionResolution | null) => void;
        onClickAnnotation: (annotationId: string) => void;
        onCenterTap?: () => void;
    }
>(function PdfRenderer(
    {
        bookId,
        pdfBytes,
        currentLocator,
        navigationCommand,
        annotations,
        preferences,
        chromeVisible = true,
        hasRemoteOffer = false,
        extractTextRequested = false,
        onOutlineLoaded,
        onPageTextsLoaded,
        onNumPages,
        onProgressChange,
        onPageMetricsChange,
        onTextSelection,
        onClickAnnotation,
        onCenterTap,
    },
    ref,
) {
    const { t } = useI18n();
    const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
    const [numPages, setNumPages] = useState(0);
    const [basePageSize, setBasePageSize] = useState({ width: 595, height: 842 });
    const [pageSizes, setPageSizes] = useState<Record<number, { width: number; height: number }>>({});
    const [loadError, setLoadError] = useState<string | null>(null);
    const [zoomMode, setZoomMode] = useState<ZoomMode>('fit-width');
    const [followTheme, setFollowTheme] = useState(true);
    const [containerWidth, setContainerWidth] = useState(860);
    const [containerHeight, setContainerHeight] = useState(720);
    const [editingPageJump, setEditingPageJump] = useState(false);
    const [pageJumpDraft, setPageJumpDraft] = useState('');
    const [currentPage, setCurrentPage] = useState(Math.max(0, currentLocator?.chapterIndex ?? 0));
    const textExtractedDocRef = useRef<PDFDocumentProxy | null>(null);

    const palette = useMemo(() => resolveReaderPalette(preferences), [preferences]);
    const pageThemeStyle = useMemo(
        () => resolvePdfPageThemeStyle(palette, followTheme),
        [palette, followTheme],
    );

    const stageRef = useRef<HTMLDivElement | null>(null);
    const scrollSlotRefs = useRef<Array<HTMLDivElement | null>>([]);
    const lastNavNonce = useRef(-1);
    const programmaticScrollUntilRef = useRef(0);
    const currentPageRef = useRef(currentPage);
    const touchStartRef = useRef<{ x: number; y: number } | null>(null);
    const lastSwipeAtRef = useRef(0);

    useEffect(() => {
        currentPageRef.current = currentPage;
    }, [currentPage]);

    // Restore per-book zoom & theme-match preferences
    useEffect(() => {
        let cancelled = false;
        void Promise.all([
            getKv<ZoomMode>(`pdf_zoom:${bookId}`),
            getKv<boolean>(`pdf_follow_theme:${bookId}`),
        ])
            .then(([savedZoom, savedFollowTheme]) => {
                if (cancelled) return;
                if (isValidZoomMode(savedZoom)) {
                    setZoomMode(savedZoom);
                } else {
                    setZoomMode('fit-width');
                }
                if (typeof savedFollowTheme === 'boolean') {
                    setFollowTheme(savedFollowTheme);
                } else {
                    setFollowTheme(true);
                }
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [bookId]);

    const handleZoomChange = (next: ZoomMode) => {
        setZoomMode(next);
        void setKv(`pdf_zoom:${bookId}`, next).catch(() => {});
    };

    const handleToggleFollowTheme = () => {
        setFollowTheme(prev => {
            const next = !prev;
            void setKv(`pdf_follow_theme:${bookId}`, next).catch(() => {});
            return next;
        });
    };

    const handlePageMetrics = useCallback((pageIndex: number, width: number, height: number) => {
        setPageSizes(prev => {
            const cur = prev[pageIndex];
            if (cur && Math.abs(cur.width - width) < 0.5 && Math.abs(cur.height - height) < 0.5) {
                return prev;
            }
            return { ...prev, [pageIndex]: { width, height } };
        });
    }, []);

    const callbacksRef = useRef({
        onOutlineLoaded,
        onPageTextsLoaded,
        onNumPages,
        onProgressChange,
    });
    useEffect(() => {
        callbacksRef.current = {
            onOutlineLoaded,
            onPageTextsLoaded,
            onNumPages,
            onProgressChange,
        };
    }, [onOutlineLoaded, onPageTextsLoaded, onNumPages, onProgressChange]);

    // Load PDF document + native outline + memory-safe incremental background text extraction
    useEffect(() => {
        let cancelled = false;

        const loadingTask = openPdfDocument(pdfBytes);

        void loadingTask.promise
            .then(async pdf => {
                if (cancelled) {
                    await loadingTask.destroy().catch(() => {});
                    return;
                }
                const firstPage = await pdf.getPage(1);
                if (cancelled) return;
                const vp = firstPage.getViewport({ scale: 1 });
                const firstSize = { width: vp.width || 595, height: vp.height || 842 };

                setBasePageSize(firstSize);
                setPageSizes({ 0: firstSize });
                setNumPages(pdf.numPages);
                callbacksRef.current.onNumPages?.(pdf.numPages);
                setPdfDoc(pdf);
                setLoadError(null);
                setCurrentPage(prev => Math.min(Math.max(0, prev), Math.max(0, pdf.numPages - 1)));

                // Extract native PDF outline (lightweight; full-book text extraction is deferred until Search opens!)
                try {
                    const rawOutline = (await pdf.getOutline()) as RawOutlineNode[] | null;
                    if (!cancelled) {
                        const toc = await buildPdfToc(pdf, rawOutline);
                        if (!cancelled) callbacksRef.current.onOutlineLoaded(toc);
                    }
                } catch {
                    if (!cancelled) callbacksRef.current.onOutlineLoaded([]);
                }
            })
            .catch(err => {
                if (!cancelled) {
                    setLoadError(err instanceof Error ? err.message : String(err));
                }
            });

        return () => {
            cancelled = true;
            void loadingTask.destroy().catch(() => {});
        };
    }, [pdfBytes]);

    // Lazy full-text extraction: only runs when user actually opens the Search drawer
    useEffect(() => {
        if (!extractTextRequested || !pdfDoc || textExtractedDocRef.current === pdfDoc) return;
        let cancelled = false;

        void (async () => {
            const pageTexts: string[] = new Array(pdfDoc.numPages).fill('');
            let lastFlushAt = performance.now();
            for (let p = 1; p <= pdfDoc.numPages; p++) {
                if (cancelled) return;
                try {
                    const page = await pdfDoc.getPage(p);
                    const tc = await page.getTextContent();
                    pageTexts[p - 1] = tc.items
                        .map(item => ('str' in item ? item.str : ''))
                        .join(' ');
                    if (Math.abs(p - 1 - currentPageRef.current) > 2) {
                        page.cleanup();
                    }
                } catch {
                    pageTexts[p - 1] = '';
                }
                const now = performance.now();
                if (p % 15 === 0 || now - lastFlushAt >= 800) {
                    lastFlushAt = now;
                    if (!cancelled) {
                        callbacksRef.current.onPageTextsLoaded([...pageTexts]);
                    }
                    await new Promise<void>(resolve => setTimeout(resolve, 0));
                }
            }
            if (!cancelled) {
                textExtractedDocRef.current = pdfDoc;
                callbacksRef.current.onPageTextsLoaded(pageTexts);
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [extractTextRequested, pdfDoc]);

    // Observe container dimensions for responsive fit-width / fit-height / dual spread once stage mounts
    useEffect(() => {
        const el = stageRef.current;
        if (!el) return;
        const update = () => {
            setContainerWidth(Math.max(280, el.clientWidth));
            setContainerHeight(Math.max(280, el.clientHeight));
        };
        update();
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => ro.disconnect();
    }, [pdfDoc]);

    const isScroll = preferences.paginationMode === 'scroll';
    const isDouble = preferences.paginationMode === 'paginated-double' && containerWidth >= 900;
    const tapZonesEnabled = preferences.tapZonesEnabled ?? true;

    useEffect(() => {
        if (numPages <= 0) return;
        onPageMetricsChange?.({
            page: currentPage,
            totalPages: numPages,
            chapterIndex: currentPage,
            totalChapters: numPages,
            chapterProgress: numPages <= 1 ? 1 : currentPage / Math.max(1, numPages - 1),
            isPaginated: true,
        });
    }, [currentPage, numPages, onPageMetricsChange]);

    const scaleForPage = useCallback(
        (pageIdx: number): number => {
            if (zoomMode === 'fit-height') {
                const dims = pageSizes[pageIdx] ?? basePageSize;
                const availableHeight = Math.max(220, containerHeight - 36);
                return Math.min(2.2, Math.max(0.4, availableHeight / Math.max(1, dims.height)));
            }
            if (zoomMode !== 'fit-width') return zoomMode;
            const dims = pageSizes[pageIdx] ?? basePageSize;
            const horizPad = isDouble ? 72 : 48;
            const availableWidth = isDouble
                ? Math.max(200, (containerWidth - horizPad) / 2)
                : Math.max(240, containerWidth - horizPad);
            return Math.min(2.2, Math.max(0.45, availableWidth / Math.max(1, dims.width)));
        },
        [zoomMode, pageSizes, basePageSize, isDouble, containerWidth, containerHeight],
    );

    const dimensionsForPage = useCallback(
        (pageIdx: number) => {
            const dims = pageSizes[pageIdx] ?? basePageSize;
            const scale = scaleForPage(pageIdx);
            return {
                scale,
                width: dims.width * scale,
                height: dims.height * scale,
            };
        },
        [pageSizes, basePageSize, scaleForPage],
    );

    const emitPageProgress = useCallback(
        (pageIdx: number) => {
            const total = Math.max(1, numPages);
            const clamped = Math.min(Math.max(0, pageIdx), total - 1);
            callbacksRef.current.onProgressChange({
                chapterIndex: clamped,
                blockIndex: 0,
                charOffset: 0,
                blockProgress: 0,
                percentage: (clamped + 1) / total,
                chapterTitle: `Page ${clamped + 1}`,
            });
        },
        [numPages],
    );

    const goToPage = useCallback(
        (targetPage: number, emit = true) => {
            const total = Math.max(1, numPages);
            const clamped = Math.min(Math.max(0, targetPage), total - 1);
            currentPageRef.current = clamped;
            setCurrentPage(clamped);
            if (isScroll) {
                programmaticScrollUntilRef.current = Date.now() + 260;
                const slot = scrollSlotRefs.current[clamped];
                slot?.scrollIntoView({ block: 'start', behavior: 'auto' });
            }
            if (emit) emitPageProgress(clamped);
        },
        [numPages, isScroll, emitPageProgress],
    );

    // Respond to explicit navigationCommand once numPages is known (prevents initial restore reset to 0)
    useEffect(() => {
        if (!navigationCommand || numPages === 0 || navigationCommand.nonce === lastNavNonce.current) {
            return;
        }
        lastNavNonce.current = navigationCommand.nonce;
        const target = Math.min(
            Math.max(0, navigationCommand.locator.chapterIndex),
            Math.max(0, numPages - 1),
        );
        queueMicrotask(() => {
            goToPage(target, false);
        });
    }, [navigationCommand, numPages, goToPage]);

    // Restore current page whenever entering scroll mode (initial open OR switching paginated -> scroll!)
    useEffect(() => {
        if (!pdfDoc || !isScroll) return;
        const targetPage = currentPageRef.current;
        programmaticScrollUntilRef.current = Date.now() + 360;
        const raf = requestAnimationFrame(() => {
            scrollSlotRefs.current[targetPage]?.scrollIntoView({
                block: 'start',
                behavior: 'auto',
            });
        });
        return () => cancelAnimationFrame(raf);
    }, [pdfDoc, isScroll]);

    const stepPage = useCallback(
        (delta: -1 | 1) => {
            const stepSize = isDouble ? 2 : 1;
            if (isDouble) {
                const spreadStart = currentPageRef.current - (currentPageRef.current % 2);
                goToPage(spreadStart + delta * stepSize, true);
            } else {
                goToPage(currentPageRef.current + delta, true);
            }
        },
        [isDouble, goToPage],
    );

    useImperativeHandle(
        ref,
        () => ({
            prev: () => stepPage(-1),
            next: () => stepPage(1),
        }),
        [stepPage],
    );

    // Track current visible page during continuous scroll without recreating observer on every flip
    useEffect(() => {
        if (!isScroll || !pdfDoc || numPages === 0) return;
        const rootEl = stageRef.current;
        if (!rootEl) return;

        const observer = new IntersectionObserver(
            entries => {
                if (Date.now() < programmaticScrollUntilRef.current) return;
                let bestIdx = -1;
                let bestRatio = 0;
                for (const entry of entries) {
                    if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
                        const raw = entry.target.getAttribute('data-pdf-slot');
                        if (raw !== null) {
                            bestRatio = entry.intersectionRatio;
                            bestIdx = Number(raw);
                        }
                    }
                }
                if (bestIdx >= 0 && bestIdx !== currentPageRef.current) {
                    currentPageRef.current = bestIdx;
                    setCurrentPage(bestIdx);
                    emitPageProgress(bestIdx);
                }
            },
            { root: rootEl, threshold: [0.01, 0.1, 0.25, 0.5, 0.75] },
        );

        for (let i = 0; i < numPages; i++) {
            const el = scrollSlotRefs.current[i];
            if (el) observer.observe(el);
        }
        return () => observer.disconnect();
    }, [isScroll, pdfDoc, numPages, emitPageProgress]);

    const annotationsByPage = useMemo(() => {
        const map = new Map<number, AnnotationRecord[]>();
        for (const ann of annotations) {
            if (ann.kind !== 'highlight' || !ann.locator.pdfRects?.length) continue;
            const list = map.get(ann.locator.chapterIndex) ?? [];
            list.push(ann);
            map.set(ann.locator.chapterIndex, list);
        }
        return map;
    }, [annotations]);

    const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
        if (Date.now() - lastSwipeAtRef.current < 350) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        if ((e.target as HTMLElement)?.closest('button, select, input, a')) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
        const action = resolveTapAction(relX, {
            isVerticalRtl: false,
            tapZonesEnabled,
            leftRatio: preferences.tapZoneLeftRatio,
            rightRatio: preferences.tapZoneRightRatio,
        });
        if (action === 'prev') {
            stepPage(-1);
        } else if (action === 'next') {
            stepPage(1);
        } else {
            onCenterTap?.();
        }
    };

    if (loadError) {
        return (
            <div className="flex-1 flex items-center justify-center p-8 text-sm text-[var(--danger)]">
                {loadError}
            </div>
        );
    }

    if (!pdfDoc) {
        return (
            <div className="flex-1 flex items-center justify-center p-8 text-sm text-[var(--text-muted)]">
                {t('common.loading')}
            </div>
        );
    }

    const spreadLeft = isDouble ? currentPage - (currentPage % 2) : currentPage;
    const spreadRight = isDouble && spreadLeft + 1 < numPages ? spreadLeft + 1 : null;
    const leftDims = dimensionsForPage(spreadLeft);
    const rightDims = spreadRight !== null ? dimensionsForPage(spreadRight) : null;

    return (
        <div className="relative flex-1 min-h-0 flex flex-col" data-testid="pdf-reader-root">
            {/* Floating PDF zoom & page pill (auto-hides in Zen immersive mode with zero reflow!) */}
            <div
                aria-hidden={!chromeVisible}
                inert={!chromeVisible || undefined}
                data-testid="pdf-zoom-bar"
                className={`absolute ${
                    hasRemoteOffer
                        ? 'top-[calc(6.2rem+var(--reader-header-safe-top,0px))]'
                        : 'top-[calc(3.4rem+var(--reader-header-safe-top,0px))]'
                } right-3 sm:right-5 z-20 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/92 backdrop-blur-md shadow-[var(--shadow-card)] px-3 py-1.5 flex items-center gap-2.5 text-xs transition-all duration-200 ease-out ${
                    chromeVisible
                        ? 'opacity-100 translate-y-0 pointer-events-auto'
                        : 'opacity-0 -translate-y-2 pointer-events-none'
                }`}
            >
                {editingPageJump ? (
                    <form
                        onSubmit={e => {
                            e.preventDefault();
                            const trimmed = pageJumpDraft.trim();
                            if (trimmed !== '') {
                                const target = Math.floor(Number(trimmed)) - 1;
                                if (Number.isFinite(target) && numPages > 0) {
                                    const clamped = Math.min(Math.max(0, target), numPages - 1);
                                    setCurrentPage(clamped);
                                    emitPageProgress(clamped);
                                    if (isScroll) {
                                        scrollSlotRefs.current[clamped]?.scrollIntoView({
                                            behavior: 'auto',
                                            block: 'start',
                                        });
                                    }
                                }
                            }
                            setEditingPageJump(false);
                        }}
                        className="inline-flex items-center gap-1"
                    >
                        <input
                            type="number"
                            min={1}
                            max={Math.max(1, numPages)}
                            autoFocus
                            value={pageJumpDraft}
                            aria-label={t('reader.pdfJumpPage')}
                            data-testid="pdf-page-jump-input"
                            onChange={e => setPageJumpDraft(e.target.value)}
                            onBlur={() => setEditingPageJump(false)}
                            onKeyDown={e => {
                                if (e.key === 'Escape') {
                                    e.stopPropagation();
                                    setEditingPageJump(false);
                                }
                            }}
                            className="w-14 h-6 px-1.5 rounded-md border border-[var(--accent)] bg-[var(--bg-canvas)] text-xs font-mono tabular-nums text-[var(--text-primary)]"
                        />
                        <span className="text-[var(--text-muted)] font-mono tabular-nums">
                            / {numPages}
                        </span>
                    </form>
                ) : (
                    <button
                        type="button"
                        onClick={e => {
                            e.stopPropagation();
                            setPageJumpDraft(String(currentPage + 1));
                            setEditingPageJump(true);
                        }}
                        title={t('reader.pdfJumpPage')}
                        data-testid="pdf-page-jump-btn"
                        className="px-1.5 py-0.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] font-mono tabular-nums cursor-pointer transition-colors"
                    >
                        {t('reader.pdfPage', {
                            page: currentPage + 1,
                            total: numPages,
                        })}
                    </button>
                )}
                <div className="flex items-center gap-1.5">
                    <button
                        type="button"
                        onClick={e => {
                            e.stopPropagation();
                            handleToggleFollowTheme();
                        }}
                        data-testid="pdf-theme-toggle"
                        data-follow-theme={followTheme ? 'true' : 'false'}
                        aria-pressed={followTheme}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors whitespace-nowrap ${
                            followTheme
                                ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent)]'
                                : 'bg-[var(--bg-elevated)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                    >
                        <IconSunMoon size={13} />
                        <span>
                            {followTheme ? t('reader.pdfFollowTheme') : t('reader.pdfOriginalColor')}
                        </span>
                    </button>
                    <span className="text-[var(--text-muted)] hidden sm:inline">
                        {t('reader.pdfZoom')}
                    </span>
                    <Select
                        ariaLabel={t('reader.pdfZoom')}
                        testId="pdf-zoom-select"
                        size="sm"
                        value={String(zoomMode)}
                        onChange={val => {
                            handleZoomChange(
                                val === 'fit-width' || val === 'fit-height'
                                    ? val
                                    : (Number(val) as ZoomMode),
                            );
                        }}
                        options={[
                            { value: 'fit-width', label: t('reader.pdfFitWidth') },
                            { value: 'fit-height', label: t('reader.pdfFitHeight') },
                            { value: '0.75', label: '75%' },
                            { value: '1', label: '100%' },
                            { value: '1.25', label: '125%' },
                            { value: '1.5', label: '150%' },
                            { value: '2', label: '200%' },
                        ]}
                        className="w-28 bg-[var(--bg-elevated)]"
                    />
                </div>
            </div>

            {/* Reader viewport (inherits seamless reader background / wallpaper) */}
            <div
                ref={stageRef}
                onClick={handleStageClick}
                onTouchStart={e => {
                    if (e.touches.length === 1) {
                        touchStartRef.current = {
                            x: e.touches[0].clientX,
                            y: e.touches[0].clientY,
                        };
                    }
                }}
                onTouchEnd={e => {
                    const start = touchStartRef.current;
                    touchStartRef.current = null;
                    if (!start || e.changedTouches.length === 0) return;
                    const sel = window.getSelection();
                    if (sel && !sel.isCollapsed) return;
                    const stageEl = stageRef.current;
                    if (stageEl && stageEl.scrollWidth > stageEl.clientWidth + 4) return;
                    const dx = e.changedTouches[0].clientX - start.x;
                    const dy = e.changedTouches[0].clientY - start.y;
                    const swipe = resolveHorizontalSwipe(dx, dy, { isVerticalRtl: false });
                    if (swipe === 'next') {
                        lastSwipeAtRef.current = Date.now();
                        stepPage(1);
                    } else if (swipe === 'prev') {
                        lastSwipeAtRef.current = Date.now();
                        stepPage(-1);
                    }
                }}
                className="relative flex-1 min-h-0 overflow-auto py-4 px-3 sm:px-4"
            >
                {isScroll ? (
                    <div className="flex flex-col items-center gap-5">
                        {Array.from({ length: numPages }, (_, idx) => {
                            const inWindow = Math.abs(idx - currentPage) <= 2;
                            const dims = dimensionsForPage(idx);
                            return (
                                <div
                                    key={idx}
                                    ref={el => {
                                        scrollSlotRefs.current[idx] = el;
                                    }}
                                    data-pdf-slot={idx}
                                    style={{
                                        width: `${Math.floor(dims.width)}px`,
                                        height: `${Math.floor(dims.height)}px`,
                                    }}
                                    className="flex items-center justify-center shrink-0"
                                >
                                    {inWindow ? (
                                        <PdfPageCanvas
                                            pdf={pdfDoc}
                                            pageIndex={idx}
                                            numPages={numPages}
                                            scale={dims.scale}
                                            widthPx={dims.width}
                                            heightPx={dims.height}
                                            annotations={annotationsByPage.get(idx) ?? []}
                                            pageThemeStyle={pageThemeStyle}
                                            onPageMetrics={handlePageMetrics}
                                            onTextSelection={onTextSelection}
                                            onClickAnnotation={onClickAnnotation}
                                        />
                                    ) : (
                                        <div
                                            style={{ backgroundColor: pageThemeStyle.placeholderBg }}
                                            className="w-full h-full rounded-sm shadow-[var(--shadow-card)] flex items-center justify-center text-xs text-[var(--text-muted)]"
                                        >
                                            {idx + 1} / {numPages}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="min-h-full flex items-center justify-center gap-6">
                        <PdfPageCanvas
                            key={`left:${spreadLeft}`}
                            pdf={pdfDoc}
                            pageIndex={spreadLeft}
                            numPages={numPages}
                            scale={leftDims.scale}
                            widthPx={leftDims.width}
                            heightPx={leftDims.height}
                            annotations={annotationsByPage.get(spreadLeft) ?? []}
                            pageThemeStyle={pageThemeStyle}
                            onPageMetrics={handlePageMetrics}
                            onTextSelection={onTextSelection}
                            onClickAnnotation={onClickAnnotation}
                        />
                        {spreadRight !== null && rightDims ? (
                            <PdfPageCanvas
                                key={`right:${spreadRight}`}
                                pdf={pdfDoc}
                                pageIndex={spreadRight}
                                numPages={numPages}
                                scale={rightDims.scale}
                                widthPx={rightDims.width}
                                heightPx={rightDims.height}
                                annotations={annotationsByPage.get(spreadRight) ?? []}
                                pageThemeStyle={pageThemeStyle}
                                onPageMetrics={handlePageMetrics}
                                onTextSelection={onTextSelection}
                                onClickAnnotation={onClickAnnotation}
                            />
                        ) : null}

                        {chromeVisible ? (
                            <>
                                <button
                                    type="button"
                                    disabled={spreadLeft <= 0}
                                    onClick={e => {
                                        e.stopPropagation();
                                        stepPage(-1);
                                    }}
                                    aria-label={t('reader.prevPage')}
                                    className="hidden sm:flex fixed left-3 top-1/2 -translate-y-1/2 w-10 h-14 rounded-xl bg-[var(--bg-surface)]/85 border border-[var(--border-subtle)] shadow-[var(--shadow-card)] items-center justify-center text-[var(--text-primary)] disabled:opacity-25 hover:bg-[var(--bg-surface)] cursor-pointer z-30"
                                >
                                    <IconChevronLeft size={18} />
                                </button>
                                <button
                                    type="button"
                                    disabled={(spreadRight ?? spreadLeft) >= numPages - 1}
                                    onClick={e => {
                                        e.stopPropagation();
                                        stepPage(1);
                                    }}
                                    aria-label={t('reader.nextPage')}
                                    className="hidden sm:flex fixed right-3 top-1/2 -translate-y-1/2 w-10 h-14 rounded-xl bg-[var(--bg-surface)]/85 border border-[var(--border-subtle)] shadow-[var(--shadow-card)] items-center justify-center text-[var(--text-primary)] disabled:opacity-25 hover:bg-[var(--bg-surface)] cursor-pointer z-30"
                                >
                                    <IconChevronRight size={18} />
                                </button>
                            </>
                        ) : null}
                    </div>
                )}
            </div>
        </div>
    );
});
