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
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { isTauriRuntime } from '../../providers/runtime.ts';
import {
    createRehypeChineseScriptPlugin,
    useChineseScriptConverter,
} from '../../services/chineseScript.ts';
import type { AnnotationRecord, ReaderPreferences, ReadingLocator } from '../../types/index.ts';
import {
    applyHighlightsInContainer,
    clearHighlightsInContainer,
    findSelectedBlockElement,
    resolveBlockSelection,
    resolveDomSelection,
    type SelectionResolution,
} from '../../utils/domHighlights.ts';
import { MD_SANITIZE_SCHEMA } from '../../utils/markdownSanitize.ts';
import { sanitizeFontFamily, scopeReaderCss } from '../../utils/readerCss.ts';
import { resolveHorizontalSwipe, resolveTapAction } from '../../utils/readerGestures.ts';
import {
    captureScrollBlockAnchor,
    scrollElementToBlock,
    type ReadingAnchor,
    locatorBlockIndex,
    locatorBlockOffset,
} from '../../utils/readingAnchor.ts';
import { markdownBody } from '../../utils/markdownBlocks.ts';
import { parseHttpUrl } from '../../utils/urlSafety.ts';
import { createRehypeVerticalNumbersPlugin } from '../../utils/verticalTypography.ts';
import {
    PaginatedViewport,
    type PaginatedPageInfo,
    type PaginatedViewportHandle,
} from './PaginatedViewport.tsx';
import type { ReaderPageMetrics, RendererHandle } from './TxtRenderer.tsx';

import type { Components } from 'react-markdown';
import type { PluggableList } from 'unified';

const REMARK_PLUGINS: PluggableList = [remarkGfm];

const MD_COMPONENTS: Components = {
    a: ({ href, children, ...props }) => {
        if (typeof href === 'string' && href.startsWith('#')) {
            return (
                <a href={href} {...props}>
                    {children}
                </a>
            );
        }
        const safe = parseHttpUrl(href);
        if (!safe) {
            return <span>{children}</span>;
        }
        const safeHref = safe.toString();
        return (
            <a
                {...props}
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                onClick={e => {
                    e.stopPropagation();
                    if (isTauriRuntime()) {
                        e.preventDefault();
                        void import('@tauri-apps/api/core')
                            .then(({ invoke }) => invoke('open_external_url', { url: safeHref }))
                            .catch(() => {});
                    }
                }}
            >
                {children}
            </a>
        );
    },
};

export const MdRenderer = forwardRef<
    RendererHandle,
    {
        markdown: string;
        currentLocator: ReadingLocator | null;
        navigationCommand: { nonce: number; locator: ReadingLocator; explicitBlock?: boolean } | null;
        annotations: AnnotationRecord[];
        preferences: ReaderPreferences;
        onProgressChange: (locator: ReadingLocator) => void;
        onLinkNav: (locator: ReadingLocator) => void;
        onPageMetricsChange?: (metrics: ReaderPageMetrics | null) => void;
        onTextSelection: (selection: SelectionResolution | null) => void;
        onClickAnnotation: (annotationId: string) => void;
        onCenterTap?: () => void;
        onImageClick?: (src: string, alt?: string) => void;
    }
>(function MdRenderer(
    {
        markdown,
        currentLocator,
        navigationCommand,
        annotations,
        preferences,
        onProgressChange,
        onLinkNav,
        onPageMetricsChange,
        onTextSelection,
        onClickAnnotation,
        onCenterTap,
        onImageClick,
    },
    ref,
) {
    // Progress snippets identify the nearest heading for the TOC. Only an
    // explicit navigation request should seek to that heading on mount.
    const initialAnchor = navigationCommand?.explicitBlock === false &&
        currentLocator?.snippet?.startsWith('#md-toc-') ? currentLocator.snippet.slice(1) : undefined;
    const [seekState, setSeekState] = useState<{
        nonce: number;
        fraction?: number;
        blockIndex?: number;
        blockOffsetRatio?: number;
        explicitBlock?: boolean;
        anchor?: string;
    }>({
        nonce: navigationCommand?.nonce ?? 0,
        blockIndex: locatorBlockIndex(currentLocator, navigationCommand?.explicitBlock),
        blockOffsetRatio: locatorBlockOffset(currentLocator),
        explicitBlock: navigationCommand?.explicitBlock,
        fraction: currentLocator?.percentage,
        anchor: initialAnchor,
    });

    const scrollRef = useRef<HTMLDivElement | null>(null);
    const proseRef = useRef<HTMLDivElement | null>(null);
    const paginatedRef = useRef<PaginatedViewportHandle | null>(null);
    const lastNavNonce = useRef(navigationCommand?.nonce ?? -1);
    const localSeekNonceRef = useRef(1000);
    const lastAppliedScrollSeekKeyRef = useRef('');
    const liveAnchorRef = useRef<ReadingAnchor>({
        chapterIndex: 0,
        blockIndex: currentLocator?.blockIndex ?? 0,
        blockOffsetRatio: locatorBlockOffset(currentLocator),
        chapterFraction: currentLocator?.blockProgress ?? currentLocator?.percentage ?? 0,
        anchor: initialAnchor,
    });
    const latestCallbacksRef = useRef({ onProgressChange, onPageMetricsChange });
    useEffect(() => {
        latestCallbacksRef.current = { onProgressChange, onPageMetricsChange };
    }, [onProgressChange, onPageMetricsChange]);

    const recentHeadingJumpRef = useRef<{
        anchor?: string;
        title?: string;
        blockIndex?: number;
        at: number;
    } | null>(null);
    const scrollRafRef = useRef<number | null>(null);
    const selectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
    const lastLongPressAtRef = useRef<number>(0);
    const scrollTouchRef = useRef<{ x: number; y: number } | null>(null);
    const lastSwipeAtRef = useRef<number>(0);

    const isPaginated = preferences.paginationMode !== 'scroll';
    const writingDirection = preferences.writingDirection ?? 'horizontal';
    const isVerticalRtl = writingDirection === 'vertical-rl';
    const textScript = preferences.textScript ?? 'zh-Hans';
    const tapZonesEnabled = preferences.tapZonesEnabled ?? true;

    const marginTop = preferences.marginTop ?? 20;
    const marginBottom = preferences.marginBottom ?? 24;
    const marginLeft = preferences.marginLeft ?? preferences.marginHorizontal;
    const marginRight = preferences.marginRight ?? preferences.marginHorizontal;
    const letterSpacing = preferences.letterSpacing ?? 0;
    const fontWeight = preferences.fontWeight ?? 400;
    const fontScaleX = preferences.fontScaleX ?? 1;

    const { convert: convertScript, revision: scriptRevision } =
        useChineseScriptConverter(textScript);
    const rehypeScriptPlugin = useMemo(
        () => createRehypeChineseScriptPlugin(convertScript),
        [convertScript],
    );
    const rehypeVerticalNumbersPlugin = useMemo(
        () => createRehypeVerticalNumbersPlugin(isVerticalRtl),
        [isVerticalRtl],
    );
    const rehypePlugins = useMemo<PluggableList>(
        () => [
            rehypeRaw,
            [rehypeSanitize, MD_SANITIZE_SCHEMA],
            rehypeScriptPlugin,
            rehypeHighlight,
            rehypeVerticalNumbersPlugin,
        ],
        [rehypeScriptPlugin, rehypeVerticalNumbersPlugin],
    );
    const { body, firstBlock } = useMemo(() => markdownBody(markdown), [markdown]);
    const renderedMarkdown = useMemo(
        () => (
            <ReactMarkdown
                remarkPlugins={REMARK_PLUGINS}
                rehypePlugins={rehypePlugins}
                components={MD_COMPONENTS}
            >
                {body}
            </ReactMarkdown>
        ),
        [body, rehypePlugins],
    );
    const scopedCss = useMemo(() => scopeReaderCss(preferences.customCss), [preferences.customCss]);
    const safeFontFamily = useMemo(
        () => sanitizeFontFamily(preferences.fontFamily),
        [preferences.fontFamily],
    );

    const tagBlockStructure = useCallback(() => {
        const root = proseRef.current;
        if (!root) return;
        let blockIdx = firstBlock;
        let headingIdx = 0;
        for (const child of Array.from(root.children)) {
            if (child instanceof HTMLElement) {
                child.setAttribute('data-block-index', String(blockIdx++));
                if (/^H[1-3]$/.test(child.tagName)) {
                    child.setAttribute('data-md-toc-id', `md-toc-${headingIdx++}`);
                } else {
                    child.removeAttribute('data-md-toc-id');
                }
            }
        }
    }, [firstBlock]);

    // Tag block indices + apply highlights independently from scroll seeking
    // (creating/editing highlights in scroll mode must NEVER reset scroll position!)
    useLayoutEffect(() => {
        const root = proseRef.current;
        if (!root) return;
        tagBlockStructure();
        applyHighlightsInContainer(root, 0, annotations);
        return () => {
            clearHighlightsInContainer(root);
        };
    }, [tagBlockStructure, annotations, markdown, textScript, scriptRevision, isVerticalRtl, isPaginated]);

    // Preserve exact reading spot whenever switching scroll <-> paginated or horizontal <-> vertical-rl
    const prevModeSigRef = useRef(`${isPaginated}:${isVerticalRtl}`);
    useLayoutEffect(() => {
        const nextSig = `${isPaginated}:${isVerticalRtl}`;
        if (prevModeSigRef.current === nextSig) return;
        prevModeSigRef.current = nextSig;

        const anchor = liveAnchorRef.current;
        const nextNonce = ++localSeekNonceRef.current;
        setSeekState({
            nonce: nextNonce,
            blockIndex: anchor.blockIndex,
            blockOffsetRatio: anchor.blockOffsetRatio,
            fraction: anchor.chapterFraction,
            anchor: undefined,
        });
    }, [isPaginated, isVerticalRtl]);

    const emitCurrentSelection = useCallback(() => {
        const root = proseRef.current;
        if (!root) return;
        const resolved = resolveDomSelection(root, window.getSelection(), 0, 1, 'Markdown');
        if (resolved) onTextSelection(resolved);
    }, [onTextSelection]);

    useEffect(() => {
        const onSelectionChange = () => {
            if (selectionTimerRef.current) clearTimeout(selectionTimerRef.current);
            selectionTimerRef.current = setTimeout(() => emitCurrentSelection(), 95);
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

    useEffect(() => {
        if (!navigationCommand || navigationCommand.nonce === lastNavNonce.current) return;
        lastNavNonce.current = navigationCommand.nonce;
        const nonce = navigationCommand.nonce;
        const blockIdx = locatorBlockIndex(navigationCommand.locator, navigationCommand.explicitBlock);
        const pct = navigationCommand.locator.percentage;
        const rawSnippet = navigationCommand.locator.snippet;
        const anchor = navigationCommand.explicitBlock === false && rawSnippet?.startsWith('#md-toc-')
            ? rawSnippet.slice(1) : undefined;
        recentHeadingJumpRef.current = anchor ? {
            anchor,
            title: navigationCommand.locator.chapterTitle,
            blockIndex: blockIdx,
            at: Date.now(),
        } : null;
        liveAnchorRef.current = {
            chapterIndex: 0,
            blockIndex: blockIdx ?? 0,
            blockOffsetRatio: locatorBlockOffset(navigationCommand.locator),
            chapterFraction: pct ?? 0,
            anchor,
        };

        queueMicrotask(() => {
            setSeekState({
                nonce,
                blockIndex: blockIdx,
                blockOffsetRatio: locatorBlockOffset(navigationCommand.locator),
                explicitBlock: navigationCommand.explicitBlock,
                fraction: pct,
                anchor,
            });
        });
    }, [navigationCommand]);

    useEffect(() => {
        if (isPaginated || !isVerticalRtl) return;
        const container = scrollRef.current;
        if (!container) return;
        const onWheel = (e: WheelEvent) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                e.preventDefault();
                container.scrollLeft -= e.deltaY;
            }
        };
        container.addEventListener('wheel', onWheel, { passive: false });
        return () => container.removeEventListener('wheel', onWheel);
    }, [isPaginated, isVerticalRtl]);

    // Scroll seek ONLY when seekState or scroll/direction mode genuinely changes (NEVER on annotation edits!)
    useEffect(() => {
        if (isPaginated) return;
        const container = scrollRef.current;
        const prose = proseRef.current;
        if (!container || !prose) return;

        const seekKey = `${seekState.nonce}:${isPaginated}:${isVerticalRtl}`;
        if (lastAppliedScrollSeekKeyRef.current === seekKey) return;

        const raf = requestAnimationFrame(() => {
            lastAppliedScrollSeekKeyRef.current = seekKey;
            tagBlockStructure();
            const frac =
                seekState.fraction !== undefined && seekState.fraction > 0 ? seekState.fraction : 0;

            if (seekState.anchor) {
                const safeAnchor = seekState.anchor.replace(/["\\]/g, '');
                const headingTarget = prose.querySelector<HTMLElement>(
                    `[data-md-toc-id="${safeAnchor}"], [id="${safeAnchor}"]`,
                );
                if (headingTarget) {
                    scrollElementToBlock(container, headingTarget, isVerticalRtl, 0);
                    latestCallbacksRef.current.onPageMetricsChange?.({
                        page: 0,
                        totalPages: 1,
                        chapterIndex: 0,
                        totalChapters: 1,
                        chapterProgress: frac,
                        isPaginated: false,
                    });
                    return;
                }
            }
            const hasBlockTarget =
                seekState.blockIndex !== undefined &&
                (seekState.blockIndex > 0 ||
                    Boolean(seekState.explicitBlock) ||
                    (seekState.blockOffsetRatio ?? 0) > 0);
            if (hasBlockTarget) {
                const target = prose.querySelector<HTMLElement>(
                    `[data-block-index="${seekState.blockIndex}"]`,
                );
                if (target) {
                    scrollElementToBlock(
                        container,
                        target,
                        isVerticalRtl,
                        seekState.blockOffsetRatio ?? 0,
                    );
                    latestCallbacksRef.current.onPageMetricsChange?.({
                        page: 0,
                        totalPages: 1,
                        chapterIndex: 0,
                        totalChapters: 1,
                        chapterProgress: frac,
                        isPaginated: false,
                    });
                    return;
                }
            }
            if (isVerticalRtl) {
                const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
                container.scrollLeft = -Math.round(frac * maxScroll);
            } else if (frac > 0) {
                const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
                container.scrollTop = frac * maxScroll;
            } else {
                container.scrollTop = 0;
            }
            latestCallbacksRef.current.onPageMetricsChange?.({
                page: 0,
                totalPages: 1,
                chapterIndex: 0,
                totalChapters: 1,
                chapterProgress: frac,
                isPaginated: false,
            });
        });
        return () => cancelAnimationFrame(raf);
    }, [isPaginated, isVerticalRtl, seekState, tagBlockStructure]);

    const resolveVisibleHeading = useCallback(
        (containerEl: HTMLElement | null): {
            title?: string;
            snippet?: string;
            blockIndex?: number;
        } => {
            const root = proseRef.current;
            if (!root) return {};
            const headings = Array.from(root.querySelectorAll<HTMLElement>('[data-md-toc-id]'));
            if (headings.length === 0) return {};
            const hostRect = containerEl?.getBoundingClientRect();
            let chosen: HTMLElement | null = null;
            for (const h of headings) {
                const r = h.getBoundingClientRect();
                if (!hostRect) {
                    chosen = h;
                    break;
                }
                if (isPaginated) {
                    if (isVerticalRtl) {
                        if (r.right >= hostRect.left - 8) chosen = h;
                    } else if (r.left <= hostRect.right - 8) {
                        chosen = h;
                    }
                } else if (isVerticalRtl) {
                    if (r.right >= hostRect.left) chosen = h;
                } else if (r.top <= hostRect.top + 48) {
                    chosen = h;
                }
            }
            const pick = chosen ?? headings[0];
            const tocId = pick.getAttribute('data-md-toc-id') ?? undefined;
            const bIdxAttr = pick
                .closest<HTMLElement>('[data-block-index]')
                ?.getAttribute('data-block-index');
            return {
                title: pick.textContent?.trim() || undefined,
                snippet: tocId ? `#${tocId}` : undefined,
                blockIndex: bIdxAttr ? Number(bIdxAttr) : undefined,
            };
        },
        [isPaginated, isVerticalRtl],
    );

    const handleScroll = useCallback(() => {
        if (isPaginated || scrollRafRef.current !== null) return;
        scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = null;
            const container = scrollRef.current;
            const prose = proseRef.current;
            if (!container || !prose) return;

            const containerRect = container.getBoundingClientRect();
            const pct = isVerticalRtl
                ? Math.min(
                      1,
                      Math.max(
                          0,
                          Math.abs(container.scrollLeft) /
                              Math.max(1, container.scrollWidth - container.clientWidth),
                      ),
                  )
                : Math.min(
                      1,
                      Math.max(
                          0,
                          container.scrollTop /
                              Math.max(1, container.scrollHeight - container.clientHeight),
                      ),
                  );

            const anchor = captureScrollBlockAnchor(containerRect, prose, 0, isVerticalRtl, pct);
            liveAnchorRef.current = anchor;

            onPageMetricsChange?.({
                page: 0,
                totalPages: 1,
                chapterIndex: 0,
                totalChapters: 1,
                chapterProgress: pct,
                isPaginated: false,
            });
            const recent = recentHeadingJumpRef.current;
            if (recent && Date.now() - recent.at < 450) {
                onProgressChange({
                    chapterIndex: 0,
                    blockIndex: anchor.blockIndex,
                    blockOffsetRatio: anchor.blockOffsetRatio,
                    charOffset: 0,
                    blockProgress: pct,
                    percentage: pct,
                    chapterTitle: recent.title || 'Markdown',
                    snippet: recent.anchor ? `#${recent.anchor}` : undefined,
                });
                return;
            }
            const visible = resolveVisibleHeading(container);
            onProgressChange({
                chapterIndex: 0,
                blockIndex: anchor.blockIndex,
                blockOffsetRatio: anchor.blockOffsetRatio,
                charOffset: 0,
                blockProgress: pct,
                percentage: pct,
                chapterTitle: visible.title || 'Markdown',
                snippet: visible.snippet,
            });
        });
    }, [isPaginated, isVerticalRtl, onPageMetricsChange, onProgressChange, resolveVisibleHeading]);

    const handlePageInfoChange = useCallback(
        (info: PaginatedPageInfo) => {
            liveAnchorRef.current = {
                chapterIndex: 0,
                blockIndex: info.blockIndex,
                blockOffsetRatio: info.blockOffsetRatio,
                chapterFraction: info.fraction,
            };
            onPageMetricsChange?.({
                page: info.page,
                totalPages: info.totalPages,
                chapterIndex: 0,
                totalChapters: 1,
                chapterProgress: info.fraction,
                isPaginated: true,
            });
            // Transform-invariant heading lookup using info.blockIndex (immune to 260ms turn transition)
            let visible: { title?: string; snippet?: string; blockIndex?: number } = {};
            const root = proseRef.current;
            if (root) {
                const headings = Array.from(root.querySelectorAll<HTMLElement>('[data-md-toc-id]'));
                let chosen: HTMLElement | null = null;
                for (const h of headings) {
                    const bIdxAttr = h.getAttribute('data-block-index');
                    const bIdx = bIdxAttr !== null ? Number(bIdxAttr) : -1;
                    if (bIdx >= 0 && bIdx <= info.blockIndex) {
                        chosen = h;
                    } else if (bIdx > info.blockIndex) {
                        break;
                    }
                }
                const pick = chosen ?? headings[0] ?? null;
                if (pick) {
                    const tocId = pick.getAttribute('data-md-toc-id') ?? undefined;
                    const bIdxAttr = pick.getAttribute('data-block-index');
                    visible = {
                        title: pick.textContent?.trim() || undefined,
                        snippet: tocId ? `#${tocId}` : undefined,
                        blockIndex: bIdxAttr !== null ? Number(bIdxAttr) : undefined,
                    };
                }
            }
            onProgressChange({
                chapterIndex: 0,
                blockIndex: info.blockIndex,
                blockOffsetRatio: info.blockOffsetRatio,
                charOffset: 0,
                blockProgress: info.fraction,
                percentage: info.fraction,
                chapterTitle: visible.title || 'Markdown',
                snippet: visible.snippet,
            });
        },
        [onPageMetricsChange, onProgressChange],
    );

    const stepPrev = useCallback(() => {
        if (isPaginated) {
            paginatedRef.current?.prevPage();
        } else if (isVerticalRtl) {
            scrollRef.current?.scrollBy({
                left: scrollRef.current.clientWidth * 0.85,
                behavior: 'smooth',
            });
        } else {
            scrollRef.current?.scrollBy({
                top: -(scrollRef.current.clientHeight * 0.85),
                behavior: 'smooth',
            });
        }
    }, [isPaginated, isVerticalRtl]);

    const stepNext = useCallback(() => {
        if (isPaginated) {
            paginatedRef.current?.nextPage();
        } else if (isVerticalRtl) {
            scrollRef.current?.scrollBy({
                left: -(scrollRef.current.clientWidth * 0.85),
                behavior: 'smooth',
            });
        } else {
            scrollRef.current?.scrollBy({
                top: scrollRef.current.clientHeight * 0.85,
                behavior: 'smooth',
            });
        }
    }, [isPaginated, isVerticalRtl]);

    const expandSelectionToParagraph = useCallback((): SelectionResolution | null => {
        const root = proseRef.current;
        if (!root) return null;
        const block = findSelectedBlockElement(root, window.getSelection());
        if (!block) return null;
        return resolveBlockSelection(root, block, 0, 1, 'Markdown', true);
    }, []);

    useImperativeHandle(
        ref,
        () => ({
            prev: stepPrev,
            next: stepNext,
            expandSelectionToParagraph,
        }),
        [stepPrev, stepNext, expandSelectionToParagraph],
    );

    const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
        const link = (e.target as HTMLElement)?.closest<HTMLAnchorElement>('a[href^="#"]');
        if (link) {
            e.preventDefault();
            e.stopPropagation();
            const root = proseRef.current;
            if (!root) return;
            let fragment: string;
            try {
                fragment = decodeURIComponent((link.getAttribute('href') ?? '').slice(1));
            } catch {
                return;
            }
            const safe = CSS.escape(fragment);
            const target = fragment
                ? root.querySelector<HTMLElement>(`[id="${safe}"], [id="user-content-${safe}"], [data-md-toc-id="${safe}"]`) ??
                    Array.from(root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')).find(heading =>
                        heading.textContent?.trim().toLowerCase().replace(/\s+/g, '-') === fragment.toLowerCase())
                : root.firstElementChild;
            const block = target?.closest<HTMLElement>('[data-block-index]');
            if (!block) return;
            const blockIndex = Number(block.dataset.blockIndex);
            const fraction = blockIndex / Math.max(1, root.children.length);
            onLinkNav({
                chapterIndex: 0, blockIndex, charOffset: 0, blockProgress: fraction,
                percentage: fraction, chapterTitle: block.textContent?.slice(0, 120),
                snippet: block.dataset.mdTocId ? `#${block.dataset.mdTocId}` : undefined,
            });
            return;
        }
        if (Date.now() - lastLongPressAtRef.current < 450) return;
        const img = (e.target as HTMLElement)?.closest<HTMLImageElement>('img');
        if (img && img.src && onImageClick) {
            e.stopPropagation();
            onImageClick(img.src, img.alt || undefined);
            return;
        }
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
            if ((e.target as HTMLElement)?.closest('a, button, input, select, textarea, summary')) {
                return;
            }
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

    const contentEl = (
        <div
            key={`${markdown.length}:${textScript}:${scriptRevision}:${isVerticalRtl}`}
            ref={proseRef}
            onMouseUp={emitCurrentSelection}
            onTouchStart={e => {
                if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
                if (e.touches.length !== 1) return;
                const block = (e.target as HTMLElement)?.closest<HTMLElement>('[data-block-index]');
                if (!block || !(block.textContent ?? '').trim()) return;
                longPressStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
                longPressTimerRef.current = setTimeout(() => {
                    const sel = window.getSelection();
                    if (sel && !sel.isCollapsed) return;
                    const root = proseRef.current;
                    if (!root) return;
                    const resolved = resolveBlockSelection(root, block, 0, 1, 'Markdown', true);
                    if (resolved) {
                        lastLongPressAtRef.current = Date.now();
                        onTextSelection(resolved);
                    }
                }, 520);
            }}
            onTouchMove={e => {
                const start = longPressStartRef.current;
                if (!start || e.touches.length !== 1) return;
                if (
                    Math.abs(e.touches[0].clientX - start.x) > 12 ||
                    Math.abs(e.touches[0].clientY - start.y) > 12
                ) {
                    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
                    longPressStartRef.current = null;
                }
            }}
            onTouchEnd={() => {
                if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
                longPressStartRef.current = null;
                setTimeout(emitCurrentSelection, 50);
            }}
            onTouchCancel={() => {
                if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
                longPressStartRef.current = null;
            }}
            onClick={isPaginated ? handleContainerClick : undefined}
            data-testid="md-reader-content"
            data-writing-direction={writingDirection}
            data-text-script={textScript}
            className={isVerticalRtl ? 'or-reader-scope h-full' : 'or-reader-scope mx-auto max-w-4xl'}
            style={{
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
                paddingTop: `${marginTop}px`,
                paddingBottom: `${marginBottom}px`,
                paddingLeft: `${marginLeft}px`,
                paddingRight: `${marginRight}px`,
                transform:
                    !isPaginated && !isVerticalRtl && Math.abs(fontScaleX - 1) > 0.005
                        ? `scaleX(${fontScaleX})`
                        : undefined,
                transformOrigin: 'top center',
            }}
        >
            {renderedMarkdown}
        </div>
    );

    const layoutKey = `${textScript}:${scriptRevision}:${safeFontFamily}:${preferences.fontSize}:${fontWeight}:${fontScaleX}:${letterSpacing}:${preferences.lineHeight}:${marginTop}:${marginBottom}:${marginLeft}:${marginRight}:${scopedCss}`;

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
                            contentKey={`md:${markdown.length}`}
                            layoutKey={layoutKey}
                            seekFraction={seekState.fraction}
                            seekBlockIndex={seekState.blockIndex}
                            seekBlockOffsetRatio={seekState.blockOffsetRatio}
                            seekExplicitBlock={seekState.explicitBlock}
                            seekAnchor={seekState.anchor}
                            seekNonce={seekState.nonce}
                            onPageInfoChange={handlePageInfoChange}
                            onCenterTap={onCenterTap}
                        >
                            {contentEl}
                        </PaginatedViewport>
                    </div>
                </div>
            ) : (
                <div
                    ref={scrollRef}
                    onScroll={handleScroll}
                    onClick={handleContainerClick}
                    onTouchStart={e => {
                        if (e.touches.length === 1) {
                            scrollTouchRef.current = {
                                x: e.touches[0].clientX,
                                y: e.touches[0].clientY,
                            };
                        }
                    }}
                    onTouchEnd={e => {
                        const start = scrollTouchRef.current;
                        scrollTouchRef.current = null;
                        if (!start || e.changedTouches.length === 0 || isVerticalRtl) return;
                        const dx = e.changedTouches[0].clientX - start.x;
                        const dy = e.changedTouches[0].clientY - start.y;
                        const swipe = resolveHorizontalSwipe(dx, dy, { isVerticalRtl: false });
                        if (swipe === 'next') {
                            lastSwipeAtRef.current = Date.now();
                            stepNext();
                        } else if (swipe === 'prev') {
                            lastSwipeAtRef.current = Date.now();
                            stepPrev();
                        }
                    }}
                    data-testid="md-scroll-container"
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
                    {contentEl}
                </div>
            )}
        </div>
    );
});
