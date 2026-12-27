import {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import type {
    PageTurnAnimation,
    PaginationMode,
    WritingDirection,
} from '../../types/index.ts';
import {
    applyEdgeRubberBand,
    resolveFlickSwipe,
    resolveTapAction,
} from '../../utils/readerGestures.ts';
import {
    capturePaginatedAnchorAtWindow,
    findVerticalPageIndex,
    measureVerticalRtlPageStops,
    resolvePaginatedElementDistance,
    type VerticalPageStop,
} from '../../utils/readingAnchor.ts';

export interface PaginatedViewportHandle {
    prevPage: () => void;
    nextPage: () => void;
    goToSpread: (pageIndex: number) => void;
}

export interface PaginatedPageInfo {
    page: number;
    totalPages: number;
    fraction: number;
    blockIndex: number;
    blockOffsetRatio: number;
}

interface TouchSample {
    x: number;
    t: number;
}

export const PaginatedViewport = forwardRef<
    PaginatedViewportHandle,
    {
        mode: Extract<PaginationMode, 'paginated-single' | 'paginated-double'>;
        writingDirection?: WritingDirection;
        animation?: PageTurnAnimation;
        tapZonesEnabled?: boolean;
        tapZoneLeftRatio?: number;
        tapZoneRightRatio?: number;
        canGoPrev?: boolean;
        canGoNext?: boolean;
        /** Identifies the chapter/document content; changing it resets/seeks to the new chapter. */
        contentKey: string;
        /** Identifies layout/typography settings (fontSize, margins, script, etc.) that reflow without resetting to page 1. */
        layoutKey?: string;
        seekFraction?: number;
        seekBlockIndex?: number;
        seekBlockOffsetRatio?: number;
        seekExplicitBlock?: boolean;
        seekAnchor?: string;
        seekNonce?: number;
        onPageInfoChange?: (info: PaginatedPageInfo) => void;
        onBoundaryPrev?: () => void;
        onBoundaryNext?: () => void;
        onCenterTap?: () => void;
        children: ReactNode;
    }
>(function PaginatedViewport(
    {
        mode,
        writingDirection = 'horizontal',
        animation = 'slide',
        tapZonesEnabled = true,
        tapZoneLeftRatio,
        tapZoneRightRatio,
        canGoPrev = false,
        canGoNext = false,
        contentKey,
        layoutKey = '',
        seekFraction,
        seekBlockIndex,
        seekBlockOffsetRatio,
        seekExplicitBlock,
        seekAnchor,
        seekNonce,
        onPageInfoChange,
        onBoundaryPrev,
        onBoundaryNext,
        onCenterTap,
        children,
    },
    ref,
) {
    const isVerticalRtl = writingDirection === 'vertical-rl';
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const clipStageRef = useRef<HTMLDivElement | null>(null);
    const columnsRef = useRef<HTMLDivElement | null>(null);
    const dragOverlayRef = useRef<HTMLDivElement | null>(null);
    const dragFoldRef = useRef<HTMLDivElement | null>(null);
    const dragDimRef = useRef<HTMLDivElement | null>(null);

    const callbacksRef = useRef({
        onPageInfoChange,
        onBoundaryPrev,
        onBoundaryNext,
        onCenterTap,
    });
    useEffect(() => {
        callbacksRef.current = {
            onPageInfoChange,
            onBoundaryPrev,
            onBoundaryNext,
            onCenterTap,
        };
    }, [onPageInfoChange, onBoundaryPrev, onBoundaryNext, onCenterTap]);

    const boundaryCapabilityRef = useRef({ canGoPrev, canGoNext });
    useEffect(() => {
        boundaryCapabilityRef.current = { canGoPrev, canGoNext };
    }, [canGoPrev, canGoNext]);

    const touchGestureRef = useRef<{
        startX: number;
        startY: number;
        axis: 'h' | 'v' | null;
        samples: TouchSample[];
        lastDragDx: number;
    } | null>(null);
    const lastSwipeAtRef = useRef(0);
    const lastAppliedStateRef = useRef<{
        contentKey: string;
        layoutSignature: string;
        seekNonce: number;
    } | null>(null);
    const lastSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
    const currentPageRef = useRef(0);
    const totalPagesRef = useRef(1);
    const selectedAnchorRef = useRef(seekAnchor);
    const strideRef = useRef(832);
    const widthRef = useRef(800);
    const verticalStopsRef = useRef<VerticalPageStop[]>([{ start: 0, width: 800 }]);
    const lastVisibleAnchorRef = useRef<{
        blockIndex: number;
        blockOffsetRatio: number;
        fraction: number;
    }>({
        blockIndex: seekBlockIndex ?? 0,
        blockOffsetRatio: seekBlockOffsetRatio ?? 0,
        fraction: seekFraction ?? 0,
    });

    const [turnPulse, setTurnPulse] = useState<{ dir: -1 | 1; id: number } | null>(null);
    const [metrics, setMetrics] = useState({
        width: 800,
        height: 600,
        columns: 1,
        gap: 32,
        page: 0,
        totalPages: 1,
        translateX: 0,
        clipLeftPx: 0,
    });

    const getTransitionRule = useCallback((anim: PageTurnAnimation): string => {
        if (anim === 'none') return 'none';
        if (anim === 'cover') return 'transform 260ms cubic-bezier(0.16, 1, 0.3, 1)';
        if (anim === 'simulation') return 'transform 300ms cubic-bezier(0.22, 1, 0.36, 1)';
        return 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)';
    }, []);

    const getPageWindow = useCallback(
        (page: number): { start: number; width: number; translateX: number; clipLeftPx: number } => {
            if (isVerticalRtl) {
                const stops = verticalStopsRef.current;
                const stop = stops[Math.min(Math.max(0, page), stops.length - 1)] ?? {
                    start: page * widthRef.current,
                    width: widthRef.current,
                };
                const clipLeftPx = Math.max(0, widthRef.current - stop.width);
                return {
                    start: stop.start,
                    width: stop.width,
                    translateX: stop.start,
                    clipLeftPx,
                };
            }
            const stride = strideRef.current;
            const start = page * stride;
            return {
                start,
                width: widthRef.current,
                translateX: -start,
                clipLeftPx: 0,
            };
        },
        [isVerticalRtl],
    );

    const applyTransformDirect = useCallback(
        (page: number, dragDx = 0, animate = true) => {
            const colEl = columnsRef.current;
            if (!colEl) return;
            const win = getPageWindow(page);
            const effectiveDrag = animation === 'none' ? 0 : dragDx;
            const tilt =
                animation === 'simulation' && effectiveDrag !== 0
                    ? Math.max(
                          -8,
                          Math.min(8, (effectiveDrag / Math.max(200, widthRef.current)) * 14),
                      )
                    : 0;
            colEl.style.transition =
                animate && effectiveDrag === 0 ? getTransitionRule(animation) : 'none';
            colEl.style.transform = `translate3d(${win.translateX + effectiveDrag}px, 0, 0)${
                tilt ? ` rotateY(${tilt}deg)` : ''
            }`;

            if (clipStageRef.current) {
                if (isVerticalRtl && effectiveDrag === 0 && win.clipLeftPx > 0) {
                    clipStageRef.current.style.clipPath = `inset(0 0 0 ${win.clipLeftPx}px)`;
                } else {
                    clipStageRef.current.style.clipPath = '';
                }
            }
        },
        [animation, getPageWindow, getTransitionRule, isVerticalRtl],
    );

    const emitCurrentPageInfo = useCallback(
        (page: number, totalPages: number) => {
            const fraction = totalPages <= 1 ? 0 : page / (totalPages - 1);
            const colEl = columnsRef.current;
            let blockIndex = lastVisibleAnchorRef.current.blockIndex;
            let blockOffsetRatio = lastVisibleAnchorRef.current.blockOffsetRatio;
            if (colEl) {
                const win = getPageWindow(page);
                const captured = capturePaginatedAnchorAtWindow(
                    colEl,
                    win.start,
                    win.width,
                    0,
                    isVerticalRtl,
                    fraction,
                );
                blockIndex = captured.blockIndex;
                blockOffsetRatio = captured.blockOffsetRatio;
                // An explicit heading can share a page with earlier headings. Preserve it
                // across initial lazy mounting and reflow, but only on its actual spread.
                const anchor = selectedAnchorRef.current;
                if (anchor) {
                    const heading = colEl.querySelector<HTMLElement>(
                        `[data-md-toc-id="${CSS.escape(anchor)}"][data-block-index]`,
                    );
                    const start = heading && resolvePaginatedElementDistance(colEl, heading, isVerticalRtl);
                    if (heading && start !== null && start >= win.start - 2 && start < win.start + win.width) {
                        blockIndex = Number(heading.dataset.blockIndex);
                        blockOffsetRatio = 0;
                    } else {
                        selectedAnchorRef.current = undefined;
                    }
                }
            }
            lastVisibleAnchorRef.current = { blockIndex, blockOffsetRatio, fraction };
            callbacksRef.current.onPageInfoChange?.({
                page,
                totalPages,
                fraction,
                blockIndex,
                blockOffsetRatio,
            });
        },
        [getPageWindow, isVerticalRtl],
    );

    const updateDragVisualDirect = useCallback(
        (dx: number) => {
            const overlay = dragOverlayRef.current;
            const fold = dragFoldRef.current;
            const dim = dragDimRef.current;
            if (!overlay) return;

            if (dx === 0 || (animation !== 'cover' && animation !== 'simulation')) {
                overlay.style.opacity = '0';
                return;
            }

            const w = Math.max(200, widthRef.current);
            const ratio = Math.min(1, Math.abs(dx) / Math.max(160, w * 0.65));
            overlay.style.opacity = '1';

            if (dim) {
                dim.style.opacity = String((0.18 * (1 - ratio * 0.55)).toFixed(3));
            }
            if (fold) {
                const foldW = animation === 'simulation' ? 76 : 40;
                const edgeX = dx < 0 ? w + dx : dx;
                const leftPx = Math.max(-foldW, Math.min(w, edgeX - foldW * 0.45));
                fold.style.width = `${foldW}px`;
                fold.style.transform = `translate3d(${leftPx}px, 0, 0)`;
                fold.style.opacity = String(Math.max(0.28, Math.min(0.95, ratio * 1.15)));
                fold.style.background =
                    animation === 'simulation'
                        ? 'linear-gradient(90deg, rgba(0,0,0,0.24) 0%, rgba(255,255,255,0.58) 32%, rgba(215,205,185,0.44) 56%, rgba(0,0,0,0.26) 78%, transparent 100%)'
                        : dx < 0
                          ? 'linear-gradient(90deg, rgba(0,0,0,0.3), rgba(0,0,0,0.08) 55%, transparent)'
                          : 'linear-gradient(270deg, rgba(0,0,0,0.3), rgba(0,0,0,0.08) 55%, transparent)';
            }
        },
        [animation],
    );

    const triggerTurnPulse = useCallback(
        (dir: -1 | 1) => {
            if (animation === 'cover' || animation === 'simulation') {
                setTurnPulse({ dir, id: Date.now() + Math.random() });
            }
        },
        [animation],
    );

    const measureAndSync = useCallback(
        (
            targetFraction?: number,
            targetBlock?: number,
            options: {
                instant?: boolean;
                resetToStart?: boolean;
                targetAnchor?: string;
                targetBlockOffsetRatio?: number;
                explicitBlock?: boolean;
            } = {},
        ) => {
            const vp = viewportRef.current;
            const colEl = columnsRef.current;
            if (!vp || !colEl) return;

            const findTargetEl = (): HTMLElement | null => {
                const rawAnchor = options.targetAnchor?.trim();
                if (rawAnchor) {
                    const safe = rawAnchor.replace(/["\\]/g, '');
                    const byToc = colEl.querySelector<HTMLElement>(
                        `[data-md-toc-id="${safe}"], [id="${safe}"]`,
                    );
                    if (byToc) return byToc;
                }
                const hasBlockTarget =
                    targetBlock !== undefined &&
                    (targetBlock > 0 ||
                        Boolean(options.explicitBlock) ||
                        (options.targetBlockOffsetRatio ?? 0) > 0);
                if (hasBlockTarget) {
                    return colEl.querySelector<HTMLElement>(`[data-block-index="${targetBlock}"]`);
                }
                return null;
            };

            const width = Math.max(240, vp.clientWidth);
            const height = Math.max(240, vp.clientHeight);
            lastSizeRef.current = { w: width, h: height };
            widthRef.current = width;
            const columns = mode === 'paginated-double' && width >= 900 ? 2 : 1;

            let stride: number;
            let gap: number;
            let totalPages: number;
            let nextPage: number;

            if (isVerticalRtl) {
                colEl.style.width = 'max-content';
                colEl.style.minWidth = `${width}px`;
                colEl.style.height = `${height}px`;
                colEl.style.columnWidth = '';
                colEl.style.columnGap = '';
                colEl.style.columnFill = '';

                gap = 0;
                stride = width;
                const stops = measureVerticalRtlPageStops(colEl, width);
                verticalStopsRef.current = stops;
                totalPages = stops.length;
                nextPage = options.resetToStart
                    ? 0
                    : Math.min(currentPageRef.current, totalPages - 1);

                const targetEl = findTargetEl();
                if (targetEl) {
                    const distFromRight = resolvePaginatedElementDistance(
                        colEl,
                        targetEl,
                        true,
                        options.targetBlockOffsetRatio ?? 0,
                    );
                    nextPage = findVerticalPageIndex(stops, distFromRight);
                } else if (targetFraction !== undefined) {
                    const clamped = Math.max(0, Math.min(1, targetFraction));
                    nextPage =
                        totalPages <= 1
                            ? 0
                            : Math.min(totalPages - 1, Math.round(clamped * (totalPages - 1)));
                }
            } else {
                gap = columns === 2 ? 48 : 32;
                const colWidth =
                    columns === 2 ? Math.max(120, Math.floor((width - gap) / 2)) : width;

                colEl.style.width = `${width}px`;
                colEl.style.minWidth = '';
                colEl.style.height = `${height}px`;
                colEl.style.columnWidth = `${colWidth}px`;
                colEl.style.columnGap = `${gap}px`;
                colEl.style.columnFill = 'auto';

                stride = width + gap;
                const rawScrollWidth = Math.max(width, colEl.scrollWidth);
                const totalColumns = Math.max(
                    columns,
                    Math.round((rawScrollWidth + gap) / (colWidth + gap)),
                );
                totalPages = Math.max(1, Math.ceil(totalColumns / columns));
                nextPage = options.resetToStart
                    ? 0
                    : Math.min(currentPageRef.current, totalPages - 1);

                const targetEl = findTargetEl();
                if (targetEl) {
                    const relativeX = resolvePaginatedElementDistance(
                        colEl,
                        targetEl,
                        false,
                        options.targetBlockOffsetRatio ?? 0,
                    );
                    nextPage = Math.max(
                        0,
                        Math.min(totalPages - 1, Math.floor(Math.max(0, relativeX + 2) / stride)),
                    );
                } else if (targetFraction !== undefined) {
                    const clamped = Math.max(0, Math.min(1, targetFraction));
                    nextPage =
                        totalPages <= 1
                            ? 0
                            : Math.min(totalPages - 1, Math.round(clamped * (totalPages - 1)));
                }
            }

            strideRef.current = stride;
            currentPageRef.current = nextPage;
            totalPagesRef.current = totalPages;

            applyTransformDirect(nextPage, 0, !options.instant);
            const win = getPageWindow(nextPage);

            setMetrics({
                width,
                height,
                columns,
                gap,
                page: nextPage,
                totalPages,
                translateX: win.translateX,
                clipLeftPx: win.clipLeftPx,
            });

            emitCurrentPageInfo(nextPage, totalPages);
        },
        [mode, isVerticalRtl, applyTransformDirect, getPageWindow, emitCurrentPageInfo],
    );

    // Deterministic layout + seek pass:
    // - Chapter change / explicit seekNonce -> seek to requested target
    // - Typography / layout / mode / direction reflow within SAME chapter -> preserve live visible paragraph!
    useLayoutEffect(() => {
        const nextNonce = seekNonce ?? 0;
        const layoutSignature = `${mode}::${writingDirection}::${layoutKey}`;
        const prev = lastAppliedStateRef.current;

        if (
            prev &&
            prev.contentKey === contentKey &&
            prev.layoutSignature === layoutSignature &&
            prev.seekNonce === nextNonce
        ) {
            return;
        }

        const isInitialMount = prev === null;
        const chapterChanged = !isInitialMount && prev.contentKey !== contentKey;
        const explicitSeekChanged = !isInitialMount && prev.seekNonce !== nextNonce;
        const layoutOnlyChanged =
            !isInitialMount && !chapterChanged && !explicitSeekChanged && prev.layoutSignature !== layoutSignature;

        const preserved = layoutOnlyChanged ? { ...lastVisibleAnchorRef.current } : null;

        const raf = requestAnimationFrame(() => {
            lastAppliedStateRef.current = {
                contentKey,
                layoutSignature,
                seekNonce: nextNonce,
            };

            if (layoutOnlyChanged && preserved) {
                measureAndSync(preserved.fraction, preserved.blockIndex, {
                    instant: true,
                    resetToStart: false,
                    targetBlockOffsetRatio: preserved.blockOffsetRatio,
                });
                return;
            }

            selectedAnchorRef.current = seekAnchor;
            measureAndSync(
                seekFraction !== undefined ? seekFraction : chapterChanged ? 0 : undefined,
                seekBlockIndex,
                {
                    instant: isInitialMount || chapterChanged || explicitSeekChanged,
                    resetToStart: chapterChanged,
                    targetAnchor: seekAnchor,
                    targetBlockOffsetRatio: seekBlockOffsetRatio,
                    explicitBlock: seekExplicitBlock,
                },
            );
        });
        return () => cancelAnimationFrame(raf);
    }, [
        contentKey,
        layoutKey,
        mode,
        writingDirection,
        seekNonce,
        seekFraction,
        seekBlockIndex,
        seekBlockOffsetRatio,
        seekExplicitBlock,
        seekAnchor,
        measureAndSync,
    ]);

    // ResizeObserver re-measures when viewport dimensions genuinely change (>= 2px), preserving live paragraph
    useEffect(() => {
        const vp = viewportRef.current;
        if (!vp) return;
        const ro = new ResizeObserver(() => {
            const nextW = Math.max(240, vp.clientWidth);
            const nextH = Math.max(240, vp.clientHeight);
            if (
                Math.abs(nextW - lastSizeRef.current.w) < 2 &&
                Math.abs(nextH - lastSizeRef.current.h) < 2
            ) {
                return;
            }
            const preserved = { ...lastVisibleAnchorRef.current };
            measureAndSync(preserved.fraction, preserved.blockIndex, {
                instant: true,
                targetBlockOffsetRatio: preserved.blockOffsetRatio,
            });
        });
        ro.observe(vp);
        return () => ro.disconnect();
    }, [measureAndSync]);

    const emitInfoRafRef = useRef<number | null>(null);

    useEffect(() => {
        return () => {
            if (emitInfoRafRef.current !== null) {
                cancelAnimationFrame(emitInfoRafRef.current);
                emitInfoRafRef.current = null;
            }
        };
    }, []);

    const scheduleEmitCurrentPageInfo = useCallback(
        (page: number, totalPages: number) => {
            if (emitInfoRafRef.current !== null) {
                cancelAnimationFrame(emitInfoRafRef.current);
            }
            emitInfoRafRef.current = requestAnimationFrame(() => {
                emitInfoRafRef.current = null;
                emitCurrentPageInfo(page, totalPages);
            });
        },
        [emitCurrentPageInfo],
    );

    const goToSpread = useCallback(
        (target: number, animate = true) => {
            const clamped = Math.max(0, Math.min(totalPagesRef.current - 1, target));
            currentPageRef.current = clamped;
            applyTransformDirect(clamped, 0, animate);
            const win = getPageWindow(clamped);
            setMetrics(prev => ({
                ...prev,
                page: clamped,
                translateX: win.translateX,
                clipLeftPx: win.clipLeftPx,
            }));
            // Defer anchor layout scan to the next animation frame so `applyTransformDirect`
            // is never immediately followed by a synchronous forced reflow in the same frame.
            scheduleEmitCurrentPageInfo(clamped, totalPagesRef.current);
        },
        [applyTransformDirect, getPageWindow, scheduleEmitCurrentPageInfo],
    );

    const prevPage = useCallback(
        (fromDrag = false) => {
            if (!fromDrag) triggerTurnPulse(-1);
            if (currentPageRef.current > 0) {
                goToSpread(currentPageRef.current - 1, true);
            } else {
                applyTransformDirect(0, 0, true);
                callbacksRef.current.onBoundaryPrev?.();
            }
        },
        [goToSpread, triggerTurnPulse, applyTransformDirect],
    );

    const nextPage = useCallback(
        (fromDrag = false) => {
            if (!fromDrag) triggerTurnPulse(1);
            if (currentPageRef.current < totalPagesRef.current - 1) {
                goToSpread(currentPageRef.current + 1, true);
            } else {
                applyTransformDirect(currentPageRef.current, 0, true);
                callbacksRef.current.onBoundaryNext?.();
            }
        },
        [goToSpread, triggerTurnPulse, applyTransformDirect],
    );

    useImperativeHandle(
        ref,
        () => ({
            prevPage: () => prevPage(false),
            nextPage: () => nextPage(false),
            goToSpread: (p: number) => goToSpread(p, true),
        }),
        [prevPage, nextPage, goToSpread],
    );

    const handleEdgeClick = (e: React.MouseEvent<HTMLDivElement>) => {
        if (Date.now() - lastSwipeAtRef.current < 350) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        if (
            (e.target as HTMLElement)?.closest(
                'mark.or-hl, a, button, input, select, textarea, img',
            )
        ) {
            return;
        }
        const rect = e.currentTarget.getBoundingClientRect();
        const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
        const action = resolveTapAction(relX, {
            isVerticalRtl,
            tapZonesEnabled,
            leftRatio: tapZoneLeftRatio,
            rightRatio: tapZoneRightRatio,
        });
        if (action === 'prev') {
            prevPage(false);
        } else if (action === 'next') {
            nextPage(false);
        } else {
            callbacksRef.current.onCenterTap?.();
        }
    };

    // In vertical-rl, turning forward moves pages left-to-right (opposite of horizontal-tb).
    const pulseVisualDir = turnPulse ? (isVerticalRtl ? -turnPulse.dir : turnPulse.dir) : 0;

    return (
        <div
            ref={viewportRef}
            data-testid="paginated-viewport"
            data-pagination-columns={metrics.columns}
            data-writing-direction={writingDirection}
            data-page-animation={animation}
            onClick={handleEdgeClick}
            onTouchStart={e => {
                if (e.touches.length !== 1) {
                    touchGestureRef.current = null;
                    updateDragVisualDirect(0);
                    return;
                }
                const x = e.touches[0].clientX;
                const y = e.touches[0].clientY;
                touchGestureRef.current = {
                    startX: x,
                    startY: y,
                    axis: null,
                    samples: [{ x, t: performance.now() }],
                    lastDragDx: 0,
                };
            }}
            onTouchMove={e => {
                const g = touchGestureRef.current;
                if (!g || e.touches.length !== 1) return;
                const sel = window.getSelection();
                if (sel && !sel.isCollapsed) {
                    touchGestureRef.current = null;
                    applyTransformDirect(currentPageRef.current, 0, true);
                    updateDragVisualDirect(0);
                    return;
                }
                const x = e.touches[0].clientX;
                const y = e.touches[0].clientY;
                const dx = x - g.startX;
                const dy = y - g.startY;
                const now = performance.now();
                g.samples.push({ x, t: now });
                while (g.samples.length > 2 && now - g.samples[0].t > 90) {
                    g.samples.shift();
                }

                if (g.axis === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
                    g.axis = Math.abs(dx) > Math.abs(dy) * 1.08 ? 'h' : 'v';
                }
                if (g.axis === 'h' && animation !== 'none') {
                    const wantsNext = isVerticalRtl ? dx > 0 : dx < 0;
                    const canTravel = wantsNext
                        ? currentPageRef.current < totalPagesRef.current - 1 ||
                          boundaryCapabilityRef.current.canGoNext
                        : currentPageRef.current > 0 || boundaryCapabilityRef.current.canGoPrev;
                    const clamped = applyEdgeRubberBand(dx, widthRef.current, canTravel);
                    g.lastDragDx = clamped;
                    applyTransformDirect(currentPageRef.current, clamped, false);
                    updateDragVisualDirect(clamped);
                }
            }}
            onTouchEnd={e => {
                const g = touchGestureRef.current;
                touchGestureRef.current = null;
                updateDragVisualDirect(0);
                if (!g || e.changedTouches.length === 0) {
                    applyTransformDirect(currentPageRef.current, 0, true);
                    return;
                }
                const endX = e.changedTouches[0].clientX;
                const endY = e.changedTouches[0].clientY;
                const dx = endX - g.startX;
                const dy = endY - g.startY;
                const now = performance.now();
                const refSample = g.samples[0] ?? { x: g.startX, t: now - 16 };
                const dt = Math.max(8, now - refSample.t);
                const velocityX = (endX - refSample.x) / dt;

                const swipe = resolveFlickSwipe(dx, dy, velocityX, widthRef.current, {
                    isVerticalRtl,
                });
                if (swipe === 'prev') {
                    lastSwipeAtRef.current = Date.now();
                    prevPage(true);
                } else if (swipe === 'next') {
                    lastSwipeAtRef.current = Date.now();
                    nextPage(true);
                } else {
                    if (g.axis === 'h' && Math.abs(dx) > 14) {
                        lastSwipeAtRef.current = Date.now();
                    }
                    applyTransformDirect(currentPageRef.current, 0, true);
                }
            }}
            onTouchCancel={() => {
                touchGestureRef.current = null;
                updateDragVisualDirect(0);
                applyTransformDirect(currentPageRef.current, 0, true);
            }}
            className="relative w-full h-full overflow-hidden select-text touch-pan-y"
            style={animation === 'simulation' ? { perspective: '1400px' } : undefined}
        >
            <div
                ref={clipStageRef}
                className="relative w-full h-full overflow-hidden"
                style={
                    isVerticalRtl && metrics.clipLeftPx > 0
                        ? { clipPath: `inset(0 0 0 ${metrics.clipLeftPx}px)` }
                        : undefined
                }
            >
                <div
                    ref={columnsRef}
                    style={
                        isVerticalRtl
                            ? {
                                  position: 'absolute',
                                  top: 0,
                                  right: 0,
                                  writingMode: 'vertical-rl',
                                  textOrientation: 'mixed',
                                  transform: `translate3d(${metrics.translateX}px, 0, 0)`,
                                  willChange: 'transform',
                                  boxSizing: 'border-box',
                              }
                            : {
                                  transform: `translate3d(${metrics.translateX}px, 0, 0)`,
                                  willChange: 'transform',
                                  boxSizing: 'border-box',
                              }
                    }
                >
                    {children}
                </div>
            </div>

            {/* Direct-DOM 60fps Drag Shadow / Curl Overlay (zero React re-renders during drag) */}
            <div
                ref={dragOverlayRef}
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-20"
                style={{ opacity: 0, transition: 'opacity 120ms ease-out' }}
            >
                <div
                    ref={dragDimRef}
                    className="absolute inset-0 bg-black"
                    style={{ opacity: 0 }}
                />
                <div
                    ref={dragFoldRef}
                    className="absolute inset-y-0 left-0"
                    style={{
                        width: '48px',
                        willChange: 'transform',
                        boxShadow: '0 0 28px rgba(0,0,0,0.22)',
                    }}
                />
            </div>

            {/* Tap-Turn Pulse Overlays (Cover / Simulation) */}
            {animation === 'cover' && turnPulse ? (
                <div
                    key={turnPulse.id}
                    aria-hidden="true"
                    onAnimationEnd={() => setTurnPulse(null)}
                    className="pointer-events-none absolute inset-0 z-20"
                    style={{
                        background:
                            pulseVisualDir > 0
                                ? 'linear-gradient(90deg, transparent 76%, rgba(0,0,0,0.26) 95%, rgba(0,0,0,0.38))'
                                : 'linear-gradient(270deg, transparent 76%, rgba(0,0,0,0.26) 95%, rgba(0,0,0,0.38))',
                        animation:
                            pulseVisualDir > 0
                                ? 'or-cover-turn-next 240ms cubic-bezier(0.16, 1, 0.3, 1) forwards'
                                : 'or-cover-turn-prev 240ms cubic-bezier(0.16, 1, 0.3, 1) forwards',
                    }}
                />
            ) : null}

            {animation === 'simulation' && turnPulse ? (
                <div
                    key={turnPulse.id}
                    aria-hidden="true"
                    onAnimationEnd={() => setTurnPulse(null)}
                    className="pointer-events-none absolute inset-y-0 left-0 w-24 z-20"
                    style={{
                        background:
                            'linear-gradient(90deg, rgba(0,0,0,0.2) 0%, rgba(255,255,255,0.58) 34%, rgba(210,198,176,0.4) 58%, rgba(0,0,0,0.24) 80%, transparent 100%)',
                        animation:
                            pulseVisualDir > 0
                                ? 'or-sim-curl-next 280ms cubic-bezier(0.22, 1, 0.36, 1) forwards'
                                : 'or-sim-curl-prev 280ms cubic-bezier(0.22, 1, 0.36, 1) forwards',
                    }}
                />
            ) : null}

            {/* Subtle Desktop Edge Click Hints */}
            <button
                type="button"
                onClick={e => {
                    e.stopPropagation();
                    if (isVerticalRtl) nextPage(false);
                    else prevPage(false);
                }}
                aria-label={isVerticalRtl ? 'Next page' : 'Previous page'}
                data-testid="paginated-edge-prev"
                className="hidden sm:block absolute left-0 inset-y-0 w-10 z-10 cursor-pointer opacity-0 hover:opacity-100 bg-gradient-to-r from-[var(--bg-overlay)]/10 to-transparent"
            />
            <button
                type="button"
                onClick={e => {
                    e.stopPropagation();
                    if (isVerticalRtl) prevPage(false);
                    else nextPage(false);
                }}
                aria-label={isVerticalRtl ? 'Previous page' : 'Next page'}
                data-testid="paginated-edge-next"
                className="hidden sm:block absolute right-0 inset-y-0 w-10 z-10 cursor-pointer opacity-0 hover:opacity-100 bg-gradient-to-l from-[var(--bg-overlay)]/10 to-transparent"
            />
        </div>
    );
});
