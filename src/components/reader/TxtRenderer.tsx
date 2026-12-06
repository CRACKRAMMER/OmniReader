import {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { useChineseScriptConverter } from '../../services/chineseScript.ts';
import { isDuplicateChapterHeading } from '../../services/textReader.ts';
import type {
    AnnotationRecord,
    ReaderPreferences,
    ReadingLocator,
    TxtChapter,
} from '../../types/index.ts';
import {
    applyHighlightsInContainer,
    clearHighlightsInContainer,
    findSelectedBlockElement,
    resolveBlockSelection,
    resolveDomSelection,
    type SelectionResolution,
} from '../../utils/domHighlights.ts';
import { sanitizeFontFamily, scopeReaderCss } from '../../utils/readerCss.ts';
import {
    resolveBoundaryOverscroll,
    resolveHorizontalSwipe,
    resolveTapAction,
} from '../../utils/readerGestures.ts';
import { PaginatedViewport, type PaginatedViewportHandle } from './PaginatedViewport.tsx';

export interface RendererHandle {
    prev: () => void;
    next: () => void;
    expandSelectionToParagraph?: () => SelectionResolution | null;
}

export interface ReaderPageMetrics {
    page: number;
    totalPages: number;
    chapterIndex: number;
    totalChapters: number;
    chapterProgress: number;
    isPaginated: boolean;
}

const MAX_INFINITE_WINDOW = 5;

export const TxtRenderer = forwardRef<
    RendererHandle,
    {
        chapters: TxtChapter[];
        currentLocator: ReadingLocator | null;
        navigationCommand: { nonce: number; locator: ReadingLocator } | null;
        annotations: AnnotationRecord[];
        preferences: ReaderPreferences;
        onProgressChange: (locator: ReadingLocator) => void;
        onPageMetricsChange?: (metrics: ReaderPageMetrics | null) => void;
        onTextSelection: (selection: SelectionResolution | null) => void;
        onClickAnnotation: (annotationId: string) => void;
        onCenterTap?: () => void;
    }
>(function TxtRenderer(
    {
        chapters,
        currentLocator,
        navigationCommand,
        annotations,
        preferences,
        onProgressChange,
        onPageMetricsChange,
        onTextSelection,
        onClickAnnotation,
        onCenterTap,
    },
    ref,
) {
    const initialIdx = Math.min(
        Math.max(0, currentLocator?.chapterIndex ?? 0),
        Math.max(0, chapters.length - 1),
    );
    const [chapterIndex, setChapterIndex] = useState(initialIdx);
    const [infiniteRange, setInfiniteRange] = useState(() => ({
        start: initialIdx,
        end: Math.min(Math.max(0, chapters.length - 1), initialIdx + 1),
    }));
    const [seekState, setSeekState] = useState<{
        nonce: number;
        fraction?: number;
        blockIndex?: number;
        targetChapter?: number;
    }>({
        nonce: navigationCommand?.nonce ?? 0,
        blockIndex: currentLocator?.blockIndex,
        fraction: currentLocator?.blockProgress,
        targetChapter: initialIdx,
    });

    const scrollRef = useRef<HTMLDivElement | null>(null);
    const proseRef = useRef<HTMLDivElement | null>(null);
    const paginatedRef = useRef<PaginatedViewportHandle | null>(null);
    const topSentinelRef = useRef<HTMLDivElement | null>(null);
    const bottomSentinelRef = useRef<HTMLDivElement | null>(null);
    const chapterRefs = useRef<Map<number, HTMLElement>>(new Map());
    const lastNavNonce = useRef<number>(-1);
    const localSeekNonceRef = useRef<number>(1000);
    const lastAppliedScrollSeekKeyRef = useRef<string>('');
    const latestCallbacksRef = useRef({ onProgressChange, onPageMetricsChange });
    useEffect(() => {
        latestCallbacksRef.current = { onProgressChange, onPageMetricsChange };
    }, [onProgressChange, onPageMetricsChange]);
    const scrollRafRef = useRef<number | null>(null);
    const selectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
    const lastLongPressAtRef = useRef<number>(0);
    const boundaryCooldownRef = useRef<number>(0);
    const pendingScrollAnchorRef = useRef<{
        mode: 'prepend' | 'trimTop';
        prevScrollHeight: number;
        removedHeight?: number;
    } | null>(null);
    const wheelOverscrollRef = useRef<{ dir: -1 | 1 | 0; accum: number; at: number }>({
        dir: 0,
        accum: 0,
        at: 0,
    });
    const scrollTouchRef = useRef<{
        x: number;
        y: number;
        atTop: boolean;
        atBottom: boolean;
    } | null>(null);
    const lastSwipeAtRef = useRef<number>(0);

    const safeIndex = Math.min(Math.max(0, chapterIndex), Math.max(0, chapters.length - 1));
    const chapter = chapters[safeIndex];
    const totalChapters = Math.max(1, chapters.length);
    const isPaginated = preferences.paginationMode !== 'scroll';
    const writingDirection = preferences.writingDirection ?? 'horizontal';
    const isVerticalRtl = writingDirection === 'vertical-rl';
    const useInfiniteStream =
        !isPaginated && !isVerticalRtl && (preferences.infiniteScroll ?? true) && chapters.length > 1;
    const textScript = preferences.textScript ?? 'zh-Hans';
    const tapZonesEnabled = preferences.tapZonesEnabled ?? true;

    const { convert: convertScript, revision: scriptRevision } =
        useChineseScriptConverter(textScript);
    const scopedCss = useMemo(() => scopeReaderCss(preferences.customCss), [preferences.customCss]);
    const safeFontFamily = useMemo(
        () => sanitizeFontFamily(preferences.fontFamily),
        [preferences.fontFamily],
    );

    const marginTop = preferences.marginTop ?? 20;
    const marginBottom = preferences.marginBottom ?? 24;
    const marginLeft = preferences.marginLeft ?? preferences.marginHorizontal;
    const marginRight = preferences.marginRight ?? preferences.marginHorizontal;
    const letterSpacing = preferences.letterSpacing ?? 0;
    const fontWeight = preferences.fontWeight ?? 400;
    const fontScaleX = preferences.fontScaleX ?? 1;

    const prevChapterTitle = useMemo(
        () => (safeIndex > 0 ? convertScript(chapters[safeIndex - 1]?.title ?? '') : ''),
        [chapters, safeIndex, convertScript],
    );
    const nextChapterTitle = useMemo(
        () =>
            safeIndex < chapters.length - 1
                ? convertScript(chapters[safeIndex + 1]?.title ?? '')
                : '',
        [chapters, safeIndex, convertScript],
    );

    // Respond to explicit navigation commands (TOC, search hit, jump-back, restore, scrubber)
    useEffect(() => {
        if (!navigationCommand || navigationCommand.nonce === lastNavNonce.current) return;
        lastNavNonce.current = navigationCommand.nonce;
        const targetCh = Math.min(
            Math.max(0, navigationCommand.locator.chapterIndex),
            Math.max(0, chapters.length - 1),
        );
        const nonce = navigationCommand.nonce;
        const blockIdx = navigationCommand.locator.blockIndex;
        const blockProg = navigationCommand.locator.blockProgress;

        queueMicrotask(() => {
            setChapterIndex(targetCh);
            setInfiniteRange({
                start: targetCh,
                end: Math.min(Math.max(0, chapters.length - 1), targetCh + 1),
            });
            setSeekState({ nonce, blockIndex: blockIdx, fraction: blockProg, targetChapter: targetCh });
        });
    }, [navigationCommand, chapters.length]);

    // Preserve exact viewport scroll position after prepending or pruning chapters in infinite stream
    useLayoutEffect(() => {
        const pending = pendingScrollAnchorRef.current;
        const container = scrollRef.current;
        if (!pending || !container) return;
        pendingScrollAnchorRef.current = null;
        if (pending.mode === 'prepend') {
            const delta = container.scrollHeight - pending.prevScrollHeight;
            if (delta > 0) container.scrollTop += delta;
        } else if (pending.mode === 'trimTop' && pending.removedHeight) {
            container.scrollTop = Math.max(0, container.scrollTop - pending.removedHeight);
        }
    }, [infiniteRange]);

    // Infinite scroll IntersectionObservers for seamless upward/downward chapter streaming
    useEffect(() => {
        if (!useInfiniteStream) return;
        const container = scrollRef.current;
        const topEl = topSentinelRef.current;
        const bottomEl = bottomSentinelRef.current;
        if (!container || !topEl || !bottomEl) return;

        const observer = new IntersectionObserver(
            entries => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue;
                    if (entry.target === bottomEl) {
                        setInfiniteRange(prev => {
                            if (prev.end >= chapters.length - 1) return prev;
                            const nextEnd = prev.end + 1;
                            if (nextEnd - prev.start >= MAX_INFINITE_WINDOW) {
                                const firstSec = chapterRefs.current.get(prev.start);
                                if (firstSec) {
                                    pendingScrollAnchorRef.current = {
                                        mode: 'trimTop',
                                        prevScrollHeight: container.scrollHeight,
                                        removedHeight: firstSec.offsetHeight,
                                    };
                                    return { start: prev.start + 1, end: nextEnd };
                                }
                            }
                            return { start: prev.start, end: nextEnd };
                        });
                    } else if (entry.target === topEl) {
                        setInfiniteRange(prev => {
                            if (prev.start <= 0) return prev;
                            pendingScrollAnchorRef.current = {
                                mode: 'prepend',
                                prevScrollHeight: container.scrollHeight,
                            };
                            const nextStart = prev.start - 1;
                            const nextEnd =
                                prev.end - nextStart >= MAX_INFINITE_WINDOW
                                    ? prev.end - 1
                                    : prev.end;
                            return { start: nextStart, end: nextEnd };
                        });
                    }
                }
            },
            { root: container, rootMargin: '360px 0px 460px 0px', threshold: 0.01 },
        );
        observer.observe(topEl);
        observer.observe(bottomEl);
        return () => observer.disconnect();
    }, [useInfiniteStream, chapters.length]);

    const goToChapter = useCallback(
        (targetIdx: number, edgeFraction = 0) => {
            const clamped = Math.min(Math.max(0, targetIdx), Math.max(0, chapters.length - 1));
            if (clamped === safeIndex && edgeFraction === 0) return;
            boundaryCooldownRef.current = Date.now() + 550;
            const nextChapter = chapters[clamped];
            setChapterIndex(clamped);
            setInfiniteRange({
                start: clamped,
                end: Math.min(Math.max(0, chapters.length - 1), clamped + 1),
            });
            const nextNonce = ++localSeekNonceRef.current;
            setSeekState({
                nonce: nextNonce,
                fraction: edgeFraction,
                blockIndex: undefined,
                targetChapter: clamped,
            });
            latestCallbacksRef.current.onProgressChange({
                chapterIndex: clamped,
                blockIndex: 0,
                charOffset: 0,
                blockProgress: edgeFraction,
                percentage: (clamped + edgeFraction) / totalChapters,
                chapterTitle: nextChapter?.title,
            });
        },
        [chapters, safeIndex, totalChapters],
    );

    // Mouse wheel handling: RTL remap + non-infinite scroll boundary switching
    useEffect(() => {
        if (isPaginated || useInfiniteStream) return;
        const container = scrollRef.current;
        if (!container) return;
        const onWheel = (e: WheelEvent) => {
            if (isVerticalRtl && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                e.preventDefault();
                const atStart = Math.abs(container.scrollLeft) <= 4;
                const atEnd =
                    Math.abs(container.scrollLeft) + container.clientWidth >=
                    container.scrollWidth - 4;
                if (Date.now() >= boundaryCooldownRef.current) {
                    if (e.deltaY > 0 && atEnd && safeIndex < chapters.length - 1) {
                        const now = Date.now();
                        const prev = wheelOverscrollRef.current;
                        const accum =
                            prev.dir === 1 && now - prev.at < 450 ? prev.accum + e.deltaY : e.deltaY;
                        wheelOverscrollRef.current = { dir: 1, accum, at: now };
                        if (accum >= 180) {
                            wheelOverscrollRef.current = { dir: 0, accum: 0, at: 0 };
                            goToChapter(safeIndex + 1, 0);
                            return;
                        }
                    } else if (e.deltaY < 0 && atStart && safeIndex > 0) {
                        const now = Date.now();
                        const prev = wheelOverscrollRef.current;
                        const accum =
                            prev.dir === -1 && now - prev.at < 450
                                ? prev.accum + Math.abs(e.deltaY)
                                : Math.abs(e.deltaY);
                        wheelOverscrollRef.current = { dir: -1, accum, at: now };
                        if (accum >= 180) {
                            wheelOverscrollRef.current = { dir: 0, accum: 0, at: 0 };
                            goToChapter(safeIndex - 1, 0.99);
                            return;
                        }
                    }
                }
                container.scrollLeft -= e.deltaY;
                return;
            }

            if (!isVerticalRtl && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                if (Date.now() < boundaryCooldownRef.current) return;
                const atTop = container.scrollTop <= 2;
                const atBottom =
                    container.scrollTop + container.clientHeight >= container.scrollHeight - 4;
                const now = Date.now();
                const prev = wheelOverscrollRef.current;
                if (e.deltaY > 0 && atBottom && safeIndex < chapters.length - 1) {
                    const accum =
                        prev.dir === 1 && now - prev.at < 450 ? prev.accum + e.deltaY : e.deltaY;
                    wheelOverscrollRef.current = { dir: 1, accum, at: now };
                    if (accum >= 180) {
                        wheelOverscrollRef.current = { dir: 0, accum: 0, at: 0 };
                        goToChapter(safeIndex + 1, 0);
                    }
                } else if (e.deltaY < 0 && atTop && safeIndex > 0) {
                    const accum =
                        prev.dir === -1 && now - prev.at < 450
                            ? prev.accum + Math.abs(e.deltaY)
                            : Math.abs(e.deltaY);
                    wheelOverscrollRef.current = { dir: -1, accum, at: now };
                    if (accum >= 180) {
                        wheelOverscrollRef.current = { dir: 0, accum: 0, at: 0 };
                        goToChapter(safeIndex - 1, 0.99);
                    }
                } else {
                    wheelOverscrollRef.current = { dir: 0, accum: 0, at: 0 };
                }
            }
        };
        container.addEventListener('wheel', onWheel, { passive: false });
        return () => container.removeEventListener('wheel', onWheel);
    }, [isPaginated, useInfiniteStream, isVerticalRtl, safeIndex, chapters.length, goToChapter]);

    // Scroll mode seeking ONLY on explicit seekState/mode changes (NEVER when passive scroll updates safeIndex!)
    useEffect(() => {
        if (isPaginated) return;
        const container = scrollRef.current;
        if (!container) return;

        const scrollSeekKey = `${seekState.nonce}:${seekState.targetChapter ?? 0}:${isPaginated}:${useInfiniteStream}:${isVerticalRtl}`;
        if (lastAppliedScrollSeekKeyRef.current === scrollSeekKey) return;
        lastAppliedScrollSeekKeyRef.current = scrollSeekKey;

        const raf = requestAnimationFrame(() => {
            const targetCh = seekState.targetChapter ?? 0;
            const targetRoot = useInfiniteStream
                ? chapterRefs.current.get(targetCh) ?? proseRef.current
                : proseRef.current;
            if (!targetRoot) return;

            if (seekState.blockIndex !== undefined && seekState.blockIndex > 0) {
                const el = targetRoot.querySelector<HTMLElement>(
                    `[data-block-index="${seekState.blockIndex}"]`,
                );
                if (el) {
                    el.scrollIntoView({
                        block: 'start',
                        inline: isVerticalRtl ? 'start' : 'nearest',
                        behavior: 'auto',
                    });
                    return;
                }
            }
            const frac =
                seekState.fraction !== undefined && seekState.fraction > 0 ? seekState.fraction : 0;
            if (isVerticalRtl) {
                const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
                container.scrollLeft = -Math.round(frac * maxScroll);
            } else if (useInfiniteStream) {
                const sec = chapterRefs.current.get(targetCh);
                if (sec) {
                    container.scrollTop = Math.max(
                        0,
                        sec.offsetTop + frac * Math.max(0, sec.offsetHeight - container.clientHeight),
                    );
                } else {
                    container.scrollTop = 0;
                }
            } else if (frac > 0) {
                const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
                container.scrollTop = frac * maxScroll;
            } else {
                container.scrollTop = 0;
            }
            latestCallbacksRef.current.onPageMetricsChange?.({
                page: 0,
                totalPages: 1,
                chapterIndex: targetCh,
                totalChapters,
                chapterProgress: frac,
                isPaginated: false,
            });
        });
        return () => cancelAnimationFrame(raf);
    }, [isPaginated, useInfiniteStream, isVerticalRtl, totalChapters, seekState]);

    // Apply 4-color highlights cleanly per chapter section
    useEffect(() => {
        if (useInfiniteStream) {
            const sections = Array.from(chapterRefs.current.entries());
            for (const [chIdx, secEl] of sections) {
                applyHighlightsInContainer(secEl, chIdx, annotations);
            }
            return () => {
                for (const [, secEl] of sections) {
                    clearHighlightsInContainer(secEl);
                }
            };
        }
        const root = proseRef.current;
        if (!root) return;
        applyHighlightsInContainer(root, safeIndex, annotations);
        return () => {
            clearHighlightsInContainer(root);
        };
    }, [useInfiniteStream, infiniteRange, safeIndex, annotations, chapter, textScript, scriptRevision]);

    // Real-time debounced selectionchange listener (crucial for Android/iOS selection handles!)
    const emitCurrentSelection = useCallback(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;

        if (useInfiniteStream) {
            const range = sel.getRangeAt(0);
            for (const [chIdx, secEl] of chapterRefs.current.entries()) {
                if (secEl.contains(range.startContainer)) {
                    const ch = chapters[chIdx];
                    const resolved = resolveDomSelection(
                        secEl,
                        sel,
                        chIdx,
                        totalChapters,
                        ch?.title,
                    );
                    if (resolved) onTextSelection(resolved);
                    return;
                }
            }
            return;
        }

        const root = proseRef.current;
        if (!root || !chapter) return;
        const resolved = resolveDomSelection(root, sel, safeIndex, totalChapters, chapter.title);
        if (resolved) {
            onTextSelection(resolved);
        }
    }, [useInfiniteStream, chapters, chapter, safeIndex, totalChapters, onTextSelection]);

    useEffect(() => {
        const onSelectionChange = () => {
            if (selectionTimerRef.current) clearTimeout(selectionTimerRef.current);
            selectionTimerRef.current = setTimeout(() => {
                emitCurrentSelection();
            }, 95);
        };
        document.addEventListener('selectionchange', onSelectionChange);
        return () => {
            document.removeEventListener('selectionchange', onSelectionChange);
            if (selectionTimerRef.current) clearTimeout(selectionTimerRef.current);
        };
    }, [emitCurrentSelection]);

    useEffect(() => {
        return () => {
            if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
            if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
        };
    }, []);

    const handleScroll = useCallback(() => {
        if (isPaginated || scrollRafRef.current !== null) return;
        scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = null;
            const container = scrollRef.current;
            if (!container) return;

            if (useInfiniteStream) {
                const containerRect = container.getBoundingClientRect();
                const readLine = containerRect.top + 36;
                let activeChIdx = safeIndex;
                let activeSec: HTMLElement | null = null;
                for (let idx = infiniteRange.start; idx <= infiniteRange.end; idx++) {
                    const sec = chapterRefs.current.get(idx);
                    if (!sec) continue;
                    const r = sec.getBoundingClientRect();
                    if (r.bottom >= readLine) {
                        activeChIdx = idx;
                        activeSec = sec;
                        break;
                    }
                    activeChIdx = idx;
                    activeSec = sec;
                }
                if (!activeSec) return;
                const activeCh = chapters[activeChIdx];
                if (!activeCh) return;
                if (activeChIdx !== safeIndex) {
                    setChapterIndex(activeChIdx);
                }
                const secRect = activeSec.getBoundingClientRect();
                const scrolledInside = Math.max(0, containerRect.top - secRect.top);
                const maxInside = Math.max(1, activeSec.offsetHeight - container.clientHeight);
                const chapterFrac = Math.min(1, Math.max(0, scrolledInside / maxInside));
                let topBlock = 0;
                const blocks = activeSec.querySelectorAll<HTMLElement>('[data-block-index]');
                for (const el of blocks) {
                    if (el.getBoundingClientRect().bottom >= containerRect.top + 12) {
                        topBlock = Number(el.getAttribute('data-block-index') ?? '0');
                        break;
                    }
                }
                onPageMetricsChange?.({
                    page: 0,
                    totalPages: 1,
                    chapterIndex: activeChIdx,
                    totalChapters,
                    chapterProgress: chapterFrac,
                    isPaginated: false,
                });
                onProgressChange({
                    chapterIndex: activeChIdx,
                    blockIndex: topBlock,
                    charOffset: 0,
                    blockProgress: chapterFrac,
                    percentage: (activeChIdx + chapterFrac) / totalChapters,
                    chapterTitle: activeCh.title,
                });
                return;
            }

            const prose = proseRef.current;
            if (!prose || !chapter) return;

            let chapterFrac = 0;
            let topBlock = 0;
            const blocks = prose.querySelectorAll<HTMLElement>('[data-block-index]');

            if (isVerticalRtl) {
                const maxScroll = Math.max(1, container.scrollWidth - container.clientWidth);
                chapterFrac = Math.min(1, Math.max(0, Math.abs(container.scrollLeft) / maxScroll));
                const containerRight = container.getBoundingClientRect().right;
                for (const el of blocks) {
                    if (el.getBoundingClientRect().left <= containerRight - 12) {
                        topBlock = Number(el.getAttribute('data-block-index') ?? '0');
                        break;
                    }
                }
            } else {
                const maxScroll = Math.max(1, container.scrollHeight - container.clientHeight);
                chapterFrac = Math.min(1, Math.max(0, container.scrollTop / maxScroll));
                const containerTop = container.getBoundingClientRect().top;
                for (const el of blocks) {
                    if (el.getBoundingClientRect().bottom >= containerTop + 12) {
                        topBlock = Number(el.getAttribute('data-block-index') ?? '0');
                        break;
                    }
                }
            }

            onPageMetricsChange?.({
                page: 0,
                totalPages: 1,
                chapterIndex: safeIndex,
                totalChapters,
                chapterProgress: chapterFrac,
                isPaginated: false,
            });
            onProgressChange({
                chapterIndex: safeIndex,
                blockIndex: topBlock,
                charOffset: 0,
                blockProgress: chapterFrac,
                percentage: (safeIndex + chapterFrac) / totalChapters,
                chapterTitle: chapter.title,
            });
        });
    }, [
        isPaginated,
        useInfiniteStream,
        infiniteRange,
        isVerticalRtl,
        chapters,
        chapter,
        safeIndex,
        totalChapters,
        onPageMetricsChange,
        onProgressChange,
    ]);

    const handlePageInfoChange = useCallback(
        (info: { page: number; totalPages: number; fraction: number }) => {
            latestCallbacksRef.current.onPageMetricsChange?.({
                page: info.page,
                totalPages: info.totalPages,
                chapterIndex: safeIndex,
                totalChapters,
                chapterProgress: info.fraction,
                isPaginated: true,
            });
            if (!chapter) return;
            latestCallbacksRef.current.onProgressChange({
                chapterIndex: safeIndex,
                blockIndex: 0,
                charOffset: 0,
                blockProgress: info.fraction,
                percentage: (safeIndex + info.fraction) / totalChapters,
                chapterTitle: chapter.title,
            });
        },
        [chapter, safeIndex, totalChapters],
    );

    const stepPrev = useCallback(() => {
        if (isPaginated) {
            paginatedRef.current?.prevPage();
            return;
        }
        const el = scrollRef.current;
        if (!el) return;
        if (isVerticalRtl) {
            if (Math.abs(el.scrollLeft) > 40) {
                el.scrollBy({ left: el.clientWidth * 0.85, behavior: 'smooth' });
            } else if (safeIndex > 0) {
                goToChapter(safeIndex - 1, 0.99);
            }
        } else if (el.scrollTop > 40) {
            el.scrollBy({ top: -el.clientHeight * 0.85, behavior: 'smooth' });
        } else if (safeIndex > 0) {
            goToChapter(safeIndex - 1, 0.99);
        }
    }, [isPaginated, isVerticalRtl, safeIndex, goToChapter]);

    const stepNext = useCallback(() => {
        if (isPaginated) {
            paginatedRef.current?.nextPage();
            return;
        }
        const el = scrollRef.current;
        if (!el) return;
        if (isVerticalRtl) {
            if (Math.abs(el.scrollLeft) + el.clientWidth < el.scrollWidth - 40) {
                el.scrollBy({ left: -el.clientWidth * 0.85, behavior: 'smooth' });
            } else if (safeIndex < chapters.length - 1) {
                goToChapter(safeIndex + 1, 0);
            }
        } else if (el.scrollTop + el.clientHeight < el.scrollHeight - 40) {
            el.scrollBy({ top: el.clientHeight * 0.85, behavior: 'smooth' });
        } else if (safeIndex < chapters.length - 1) {
            goToChapter(safeIndex + 1, 0);
        }
    }, [isPaginated, isVerticalRtl, safeIndex, chapters.length, goToChapter]);

    const expandSelectionToParagraph = useCallback((): SelectionResolution | null => {
        const sel = window.getSelection();
        if (useInfiniteStream) {
            for (const [chIdx, secEl] of chapterRefs.current.entries()) {
                const block = findSelectedBlockElement(secEl, sel);
                if (block) {
                    return resolveBlockSelection(
                        secEl,
                        block,
                        chIdx,
                        totalChapters,
                        chapters[chIdx]?.title,
                        true,
                    );
                }
            }
            return null;
        }
        const root = proseRef.current;
        if (!root || !chapter) return null;
        const block = findSelectedBlockElement(root, sel);
        if (!block) return null;
        return resolveBlockSelection(root, block, safeIndex, totalChapters, chapter.title, true);
    }, [useInfiniteStream, chapters, chapter, safeIndex, totalChapters]);

    useImperativeHandle(
        ref,
        () => ({
            prev: stepPrev,
            next: stepNext,
            expandSelectionToParagraph,
        }),
        [stepPrev, stepNext, expandSelectionToParagraph],
    );

    const handleParagraphTouchStart = (e: React.TouchEvent<HTMLElement>, chIdx: number) => {
        if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
        if (e.touches.length !== 1) return;
        const targetEl = (e.target as HTMLElement)?.closest<HTMLElement>('[data-block-index]');
        if (!targetEl || !(targetEl.textContent ?? '').trim()) return;
        const touch = e.touches[0];
        longPressStartRef.current = { x: touch.clientX, y: touch.clientY };
        longPressTimerRef.current = setTimeout(() => {
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed) return; // Native handle selection already active
            const root = useInfiniteStream
                ? chapterRefs.current.get(chIdx) ?? proseRef.current
                : proseRef.current;
            if (!root) return;
            const resolved = resolveBlockSelection(
                root,
                targetEl,
                chIdx,
                totalChapters,
                chapters[chIdx]?.title,
                true,
            );
            if (resolved) {
                lastLongPressAtRef.current = Date.now();
                onTextSelection(resolved);
            }
        }, 520);
    };

    const handleParagraphTouchMove = (e: React.TouchEvent<HTMLElement>) => {
        const start = longPressStartRef.current;
        if (!start || e.touches.length !== 1) return;
        const dx = Math.abs(e.touches[0].clientX - start.x);
        const dy = Math.abs(e.touches[0].clientY - start.y);
        if (dx > 12 || dy > 12) {
            if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
            longPressStartRef.current = null;
        }
    };

    const cancelParagraphLongPress = () => {
        if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
        longPressStartRef.current = null;
    };

    const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
        if (Date.now() - lastLongPressAtRef.current < 450) return;
        const mark = (e.target as HTMLElement)?.closest<HTMLElement>(
            'mark.or-hl[data-annotation-id]',
        );
        if (mark) {
            const annId = mark.getAttribute('data-annotation-id');
            if (annId) {
                e.stopPropagation();
                onClickAnnotation(annId);
            }
            return;
        }
        if (!isPaginated) {
            if (Date.now() - lastSwipeAtRef.current < 350) return;
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed) return;
            if ((e.target as HTMLElement)?.closest('a, button, input, select, textarea')) return;
            const host = scrollRef.current ?? e.currentTarget;
            const rect = host.getBoundingClientRect();
            const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
            const action = resolveTapAction(relX, {
                isVerticalRtl,
                tapZonesEnabled,
                leftRatio: preferences.tapZoneLeftRatio,
                rightRatio: preferences.tapZoneRightRatio,
            });
            if (action === 'prev') {
                stepPrev();
            } else if (action === 'next') {
                stepNext();
            } else {
                onCenterTap?.();
            }
        }
    };

    if (!chapter) return null;

    const proseStyle: React.CSSProperties = {
        fontFamily: safeFontFamily,
        fontSize: `${preferences.fontSize}px`,
        fontWeight,
        letterSpacing: letterSpacing ? `${letterSpacing}em` : undefined,
        lineHeight: preferences.lineHeight,
        writingMode: isVerticalRtl ? 'vertical-rl' : 'horizontal-tb',
        textOrientation: isVerticalRtl ? 'mixed' : undefined,
        lineBreak: 'strict',
        textAlign: 'start',
        textWrap: 'pretty',
        paddingTop: isVerticalRtl ? `${marginTop}px` : `${marginTop}px`,
        paddingBottom: isVerticalRtl ? `${marginBottom}px` : `${marginBottom}px`,
        paddingLeft: `${marginLeft}px`,
        paddingRight: `${marginRight}px`,
        transform:
            !isVerticalRtl && Math.abs(fontScaleX - 1) > 0.005
                ? `scaleX(${fontScaleX})`
                : undefined,
        transformOrigin: 'top center',
    };

    const renderChapterBlocks = (ch: TxtChapter) => {
        const title = convertScript(ch.title);
        const dupFirst = isDuplicateChapterHeading(ch.title, ch.paragraphs[0]);
        const bodyParagraphs = dupFirst ? ch.paragraphs.slice(1) : ch.paragraphs;
        const startIdx = dupFirst ? 1 : 0;

        return (
            <>
                <h2
                    data-block-index={dupFirst ? 0 : undefined}
                    data-testid="txt-chapter-heading"
                    className="text-xl font-bold opacity-85"
                    style={{
                        marginBlockStart: 0,
                        marginBlockEnd: '1.5rem',
                        textWrap: 'balance',
                    }}
                >
                    {dupFirst ? convertScript(ch.paragraphs[0].trim()) : title}
                </h2>
                {bodyParagraphs.map((paragraph, offset) => {
                    const idx = startIdx + offset;
                    const converted = convertScript(paragraph);
                    return (
                        <p
                            key={idx}
                            data-block-index={idx}
                            style={{
                                marginBlockStart: 0,
                                marginBlockEnd: `${preferences.paragraphSpacing}px`,
                                textIndent: converted.trim() ? `${preferences.textIndent}em` : '0',
                                minBlockSize: converted.trim() ? undefined : '0.75em',
                            }}
                        >
                            {converted}
                        </p>
                    );
                })}
            </>
        );
    };

    const singleChapterProseNode = (
        <div
            ref={proseRef}
            onMouseUp={emitCurrentSelection}
            onTouchStart={e => handleParagraphTouchStart(e, safeIndex)}
            onTouchMove={handleParagraphTouchMove}
            onTouchEnd={() => {
                cancelParagraphLongPress();
                setTimeout(emitCurrentSelection, 50);
            }}
            onTouchCancel={cancelParagraphLongPress}
            onClick={handleContainerClick}
            data-testid="txt-reader-content"
            data-writing-direction={writingDirection}
            data-text-script={textScript}
            className={isVerticalRtl ? 'or-reader-scope h-full' : 'or-reader-scope mx-auto max-w-4xl'}
            style={proseStyle}
        >
            {renderChapterBlocks(chapter)}

            {!isPaginated ? (
                <div
                    className="flex flex-wrap items-center justify-between gap-3"
                    style={
                        isVerticalRtl
                            ? {
                                  marginBlockStart: '2rem',
                                  paddingBlockStart: '1.25rem',
                                  borderBlockStart: '1px solid var(--border-subtle)',
                                  writingMode: 'horizontal-tb',
                              }
                            : {
                                  marginTop: '2.5rem',
                                  paddingTop: '1.25rem',
                                  borderTop: '1px solid var(--border-subtle)',
                              }
                    }
                >
                    <button
                        type="button"
                        disabled={safeIndex === 0}
                        onClick={() => goToChapter(safeIndex - 1, 0)}
                        className="px-3.5 py-2 rounded-lg border border-[var(--border-subtle)] text-xs sm:text-sm disabled:opacity-35 cursor-pointer hover:bg-[var(--bg-elevated)] max-w-full truncate"
                    >
                        ← {prevChapterTitle}
                    </button>
                    <button
                        type="button"
                        disabled={safeIndex >= chapters.length - 1}
                        onClick={() => goToChapter(safeIndex + 1, 0)}
                        className="px-3.5 py-2 rounded-lg border border-[var(--border-subtle)] text-xs sm:text-sm disabled:opacity-35 cursor-pointer hover:bg-[var(--bg-elevated)] max-w-full truncate"
                    >
                        {nextChapterTitle} →
                    </button>
                </div>
            ) : null}
        </div>
    );

    const visibleInfiniteIndices: number[] = [];
    if (useInfiniteStream) {
        const s = Math.max(0, Math.min(infiniteRange.start, chapters.length - 1));
        const e = Math.max(s, Math.min(infiniteRange.end, chapters.length - 1));
        for (let i = s; i <= e; i++) visibleInfiniteIndices.push(i);
    }

    return (
        <div className="relative flex-1 min-h-0 flex flex-col">
            {scopedCss ? <style>{scopedCss}</style> : null}

            {isPaginated ? (
                <div className="flex-1 min-h-0 px-2 sm:px-6 pt-2 pb-1 flex flex-col">
                    <div className="flex-1 min-h-0">
                        <PaginatedViewport
                            ref={paginatedRef}
                            mode={
                                preferences.paginationMode === 'paginated-double'
                                    ? 'paginated-double'
                                    : 'paginated-single'
                            }
                            writingDirection={writingDirection}
                            animation={preferences.pageTurnAnimation ?? 'slide'}
                            tapZonesEnabled={tapZonesEnabled}
                            tapZoneLeftRatio={preferences.tapZoneLeftRatio}
                            tapZoneRightRatio={preferences.tapZoneRightRatio}
                            canGoPrev={safeIndex > 0}
                            canGoNext={safeIndex < chapters.length - 1}
                            contentKey={`${chapter.index}:${writingDirection}:${textScript}:${scriptRevision}:${preferences.fontSize}:${fontWeight}:${fontScaleX}:${letterSpacing}:${preferences.lineHeight}:${marginTop}:${marginBottom}:${marginLeft}:${marginRight}:${preferences.paragraphSpacing}`}
                            seekFraction={seekState.fraction}
                            seekBlockIndex={seekState.blockIndex}
                            seekNonce={seekState.nonce}
                            onPageInfoChange={handlePageInfoChange}
                            onBoundaryPrev={() => {
                                if (safeIndex > 0) goToChapter(safeIndex - 1, 1);
                            }}
                            onBoundaryNext={() => {
                                if (safeIndex < chapters.length - 1) goToChapter(safeIndex + 1, 0);
                            }}
                            onCenterTap={onCenterTap}
                        >
                            {singleChapterProseNode}
                        </PaginatedViewport>
                    </div>
                </div>
            ) : useInfiniteStream ? (
                <div
                    ref={scrollRef}
                    onScroll={handleScroll}
                    onClick={handleContainerClick}
                    data-testid="txt-scroll-container"
                    data-infinite-stream="true"
                    data-writing-direction={writingDirection}
                    className="flex-1 min-h-0 overflow-y-auto"
                >
                    <div ref={topSentinelRef} className="h-1 w-full" aria-hidden="true" />
                    <div
                        ref={proseRef}
                        data-testid="txt-reader-content"
                        data-writing-direction={writingDirection}
                        data-text-script={textScript}
                        className="or-reader-scope mx-auto max-w-4xl"
                        style={proseStyle}
                    >
                        {visibleInfiniteIndices.map((chIdx, pos) => {
                            const ch = chapters[chIdx];
                            if (!ch) return null;
                            return (
                                <section
                                    key={ch.index}
                                    data-chapter-index={chIdx}
                                    ref={el => {
                                        if (el) chapterRefs.current.set(chIdx, el);
                                        else chapterRefs.current.delete(chIdx);
                                    }}
                                    onMouseUp={emitCurrentSelection}
                                    onTouchStart={e => handleParagraphTouchStart(e, chIdx)}
                                    onTouchMove={handleParagraphTouchMove}
                                    onTouchEnd={() => {
                                        cancelParagraphLongPress();
                                        setTimeout(emitCurrentSelection, 50);
                                    }}
                                    onTouchCancel={cancelParagraphLongPress}
                                    className={
                                        pos > 0
                                            ? 'pt-10 mt-10 border-t border-[var(--border-subtle)]/70'
                                            : ''
                                    }
                                >
                                    {renderChapterBlocks(ch)}
                                </section>
                            );
                        })}
                    </div>
                    <div ref={bottomSentinelRef} className="h-4 w-full" aria-hidden="true" />
                </div>
            ) : (
                <div
                    ref={scrollRef}
                    onScroll={handleScroll}
                    onTouchStart={e => {
                        const container = scrollRef.current;
                        if (!container || e.touches.length !== 1) {
                            scrollTouchRef.current = null;
                            return;
                        }
                        scrollTouchRef.current = {
                            x: e.touches[0].clientX,
                            y: e.touches[0].clientY,
                            atTop: container.scrollTop <= 6,
                            atBottom:
                                container.scrollTop + container.clientHeight >=
                                container.scrollHeight - 6,
                        };
                    }}
                    onTouchEnd={e => {
                        const start = scrollTouchRef.current;
                        scrollTouchRef.current = null;
                        if (!start || e.changedTouches.length === 0) return;
                        if (Date.now() < boundaryCooldownRef.current) return;
                        const dx = e.changedTouches[0].clientX - start.x;
                        const dy = e.changedTouches[0].clientY - start.y;

                        if (!isVerticalRtl) {
                            const hSwipe = resolveHorizontalSwipe(dx, dy, { isVerticalRtl: false });
                            if (hSwipe === 'next' && safeIndex < chapters.length - 1) {
                                lastSwipeAtRef.current = Date.now();
                                goToChapter(safeIndex + 1, 0);
                                return;
                            }
                            if (hSwipe === 'prev' && safeIndex > 0) {
                                lastSwipeAtRef.current = Date.now();
                                goToChapter(safeIndex - 1, 0.99);
                                return;
                            }
                            const overscroll = resolveBoundaryOverscroll(dy, dx, {
                                atTop: start.atTop,
                                atBottom: start.atBottom,
                            });
                            if (overscroll === 'next' && safeIndex < chapters.length - 1) {
                                lastSwipeAtRef.current = Date.now();
                                goToChapter(safeIndex + 1, 0);
                            } else if (overscroll === 'prev' && safeIndex > 0) {
                                lastSwipeAtRef.current = Date.now();
                                goToChapter(safeIndex - 1, 0.99);
                            }
                        }
                    }}
                    data-testid="txt-scroll-container"
                    data-infinite-stream="false"
                    data-writing-direction={writingDirection}
                    className={
                        isVerticalRtl
                            ? 'flex-1 min-h-0 overflow-x-auto overflow-y-hidden'
                            : 'flex-1 min-h-0 overflow-y-auto'
                    }
                    style={
                        isVerticalRtl
                            ? { writingMode: 'vertical-rl', textOrientation: 'mixed' }
                            : undefined
                    }
                >
                    {singleChapterProseNode}
                </div>
            )}
        </div>
    );
});
