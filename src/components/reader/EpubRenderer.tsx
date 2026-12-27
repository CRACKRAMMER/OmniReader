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
import {
    hasCjkCharacters,
    useChineseScriptConverter,
} from '../../services/chineseScript.ts';
import { isTauriRuntime } from '../../providers/runtime.ts';
import { getBookResourcesForPaths } from '../../storage/repositories.ts';
import { parseHttpUrl } from '../../utils/urlSafety.ts';
import type {
    AnnotationRecord,
    EpubChapterPayload,
    ImportedFont,
    ReaderPreferences,
    ReadingLocator,
} from '../../types/index.ts';
import {
    applyHighlightsInContainer,
    clearHighlightsInContainer,
    findSelectedBlockElement,
    resolveBlockSelection,
    resolveDomSelection,
    type SelectionResolution,
} from '../../utils/domHighlights.ts';
import {
    buildImportedFontFaceCss,
    sanitizeFontFamily,
    scopeReaderCss,
} from '../../utils/readerCss.ts';
import {
    applyEdgeRubberBand,
    resolveBoundaryOverscroll,
    resolveFlickSwipe,
    resolveHorizontalSwipe,
    resolveTapAction,
    resolveVerticalBoundaryOverscroll,
} from '../../utils/readerGestures.ts';
import {
    capturePaginatedAnchorAtWindow,
    captureScrollBlockAnchor,
    findVerticalPageIndex,
    measureVerticalRtlPageStops,
    resolvePaginatedElementDistance,
    scrollWindowToBlock,
    type ReadingAnchor,
    type VerticalPageStop,
    locatorBlockIndex,
    locatorBlockOffset,
} from '../../utils/readingAnchor.ts';
import { resolveReaderPalette } from '../../utils/readerThemes.ts';
import {
    classNameForVerticalNumberKind,
    segmentVerticalNumbers,
} from '../../utils/verticalTypography.ts';
import type { ReaderPageMetrics, RendererHandle } from './TxtRenderer.tsx';

const EPUB_SKIP_TEXT_TAGS = new Set([
    'CODE',
    'PRE',
    'SCRIPT',
    'STYLE',
    'TEXTAREA',
    'KBD',
    'SAMP',
]);
const EPUB_SKIP_VERTICAL_TAGS = new Set([...EPUB_SKIP_TEXT_TAGS, 'SVG', 'MATH']);

/**
 * Single-pass DOM transformation combining CJK script conversion and vertical-rl
 * number decoration so EPUB chapters are parsed and serialized at most once.
 */
function transformEpubHtml(
    html: string,
    convert: (input: string) => string,
    decorateVertical: boolean,
): string {
    if (!html) return html;
    const needsCjk = hasCjkCharacters(html);
    const needsDigits = decorateVertical && /[0-9]/.test(html);
    if (!needsCjk && !needsDigits) return html;
    if (typeof DOMParser === 'undefined') return html;

    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const nodes: Array<{ node: Text; skipScript: boolean; skipVertical: boolean }> = [];
    let current = walker.nextNode();
    while (current) {
        if (current.nodeType === Node.TEXT_NODE && current.nodeValue) {
            let parent: HTMLElement | null = current.parentElement;
            let skipScript = false;
            let skipVertical = !decorateVertical;
            while (parent && parent !== doc.body) {
                const tag = parent.tagName.toUpperCase();
                if (EPUB_SKIP_TEXT_TAGS.has(tag)) {
                    skipScript = true;
                    skipVertical = true;
                    break;
                }
                if (
                    !skipVertical &&
                    (EPUB_SKIP_VERTICAL_TAGS.has(tag) ||
                        parent.classList.contains('or-v-tcy') ||
                        parent.classList.contains('or-v-upright'))
                ) {
                    skipVertical = true;
                }
                parent = parent.parentElement;
            }
            if (!skipScript || !skipVertical) {
                nodes.push({ node: current as Text, skipScript, skipVertical });
            }
        }
        current = walker.nextNode();
    }

    for (const { node, skipScript, skipVertical } of nodes) {
        let val = node.nodeValue ?? '';
        if (!val) continue;
        if (!skipScript && needsCjk && hasCjkCharacters(val)) {
            val = convert(val);
            node.nodeValue = val;
        }
        if (!skipVertical && /[0-9]/.test(val)) {
            const segments = segmentVerticalNumbers(val);
            if (segments.length <= 1 && segments[0]?.kind === 'plain') continue;
            const frag = doc.createDocumentFragment();
            for (const seg of segments) {
                if (seg.kind === 'plain') {
                    frag.appendChild(doc.createTextNode(seg.text));
                } else {
                    const span = doc.createElement('span');
                    span.className = classNameForVerticalNumberKind(seg.kind);
                    span.textContent = seg.text;
                    frag.appendChild(span);
                }
            }
            node.parentNode?.replaceChild(frag, node);
        }
    }

    return doc.body.innerHTML;
}

function escapeHtmlText(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function replaceAssetTokens(source: string, urlMap: Record<string, string>): string {
    if (!source) return source;
    let out = source;
    for (const [assetPath, blobUrl] of Object.entries(urlMap)) {
        const encoded = `epub-asset://${encodeURIComponent(assetPath)}`;
        if (out.includes(encoded)) {
            out = out.split(encoded).join(blobUrl);
        }
        const raw = `epub-asset://${assetPath}`;
        if (out.includes(raw)) {
            out = out.split(raw).join(blobUrl);
        }
    }
    return out;
}

function buildIframeThemeCss(preferences: ReaderPreferences): string {
    const pal = resolveReaderPalette(preferences);
    const hasWallpaper = Boolean(
        preferences.backgroundImage?.enabled && preferences.backgroundImage?.dataUrl,
    );
    const isPaginated = preferences.paginationMode !== 'scroll';
    const isVerticalRtl = (preferences.writingDirection ?? 'horizontal') === 'vertical-rl';
    const anim = preferences.pageTurnAnimation ?? 'slide';
    const safeFontFamily = sanitizeFontFamily(preferences.fontFamily);
    const customScoped = scopeReaderCss(preferences.customCss, '.or-epub-body');

    const marginTop = preferences.marginTop ?? 20;
    const marginBottom = preferences.marginBottom ?? 24;
    const marginLeft = preferences.marginLeft ?? preferences.marginHorizontal;
    const marginRight = preferences.marginRight ?? preferences.marginHorizontal;
    const letterSpacing = preferences.letterSpacing ?? 0;
    const fontWeight = preferences.fontWeight ?? 400;
    const fontScaleX = preferences.fontScaleX ?? 1;

    const htmlScrollRule = isPaginated
        ? 'height: 100%; width: 100%; overflow: hidden;'
        : isVerticalRtl
          ? 'height: 100vh; width: 100%; overflow-x: auto; overflow-y: hidden;'
          : 'min-height: 100%;';

    const bodyScrollRule = isPaginated
        ? 'height: 100%; width: 100%; overflow: hidden;'
        : isVerticalRtl
          ? 'height: 100%; width: max-content; min-width: 100%; overflow: visible;'
          : 'min-height: 100%;';

    const stageRule = isPaginated
        ? `height: 100vh; width: 100vw; overflow: hidden; position: relative;${
              anim === 'simulation' ? ' perspective: 1400px;' : ''
          }`
        : isVerticalRtl
          ? 'height: 100%; width: max-content; min-width: 100%;'
          : 'width: 100%;';

    const colTransition =
        anim === 'none'
            ? 'none'
            : anim === 'cover'
              ? 'transform 220ms cubic-bezier(0.16, 1, 0.3, 1)'
              : anim === 'simulation'
                ? 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)'
                : 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)';

    const columnsRule = isPaginated
        ? isVerticalRtl
            ? `position: absolute; top: 0; right: 0; height: 100%; width: max-content; min-width: 100%; box-sizing: border-box; transition: ${colTransition}; will-change: transform;`
            : `box-sizing: border-box; transition: ${colTransition}; will-change: transform;`
        : isVerticalRtl
          ? `height: 100%; padding: ${marginTop}px ${marginRight}px ${marginBottom}px ${marginLeft}px;`
          : `max-width: 820px; margin: 0 auto; padding: ${marginTop}px ${marginRight}px ${Math.max(48, marginBottom)}px ${marginLeft}px;`;

    return `
:root {
  color-scheme: ${pal.isDark ? 'dark' : 'light'};
  --or-bg: ${hasWallpaper ? 'transparent' : pal.bg};
  --or-text: ${pal.text};
  --or-secondary: ${pal.secondary};
  --or-elevated: ${pal.elevated};
  --or-accent: ${pal.accent};
  --or-accent-soft: ${pal.accentSoft};
  --or-border: ${pal.border};
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  color-scheme: ${pal.isDark ? 'dark' : 'light'};
  background-color: var(--or-bg) !important;
  background-image: none !important;
  color: var(--or-text) !important;
  -webkit-font-smoothing: antialiased;
  -webkit-touch-callout: none;
  overflow-anchor: none;
  writing-mode: ${isVerticalRtl ? 'vertical-rl' : 'horizontal-tb'};
  ${isVerticalRtl ? 'text-orientation: mixed;' : ''}
}
html {
  ${htmlScrollRule}
}
body {
  ${bodyScrollRule}
}
.or-v-tcy {
  -webkit-text-combine: horizontal;
  text-combine-upright: all;
  font-variant-numeric: lining-nums tabular-nums;
}
.or-v-upright {
  text-orientation: upright;
  font-variant-numeric: lining-nums tabular-nums;
}
#or-epub-stage {
  background-color: transparent !important;
  ${stageRule}
}
#or-epub-columns {
  background-color: transparent !important;
  ${columnsRule}
}
.or-epub-chapter-divider {
  margin: 2.5rem 0 2rem;
  padding-top: 1.5rem;
  border-top: 1px solid var(--or-border);
  text-align: center;
  font-size: 0.78em;
  color: var(--or-secondary) !important;
  background-color: transparent !important;
  letter-spacing: 0.08em;
}
.or-epub-body {
  font-family: ${safeFontFamily};
  font-size: ${preferences.fontSize}px;
  font-weight: ${fontWeight};
  ${letterSpacing ? `letter-spacing: ${letterSpacing}em;` : ''}
  line-height: ${preferences.lineHeight};
  background-color: transparent !important;
  color: var(--or-text) !important;
  overflow-wrap: anywhere;
  word-break: normal;
  line-break: strict;
  text-align: start;
  text-wrap: pretty;
  -webkit-touch-callout: none;
  ${!isPaginated && !isVerticalRtl && Math.abs(fontScaleX - 1) > 0.005 ? `transform: scaleX(${fontScaleX}); transform-origin: top center;` : ''}
  ${
      isPaginated
          ? isVerticalRtl
              ? `height: 100%; padding: ${marginTop}px ${marginRight}px ${marginBottom}px ${marginLeft}px;`
              : `padding: ${marginTop}px ${marginRight}px ${marginBottom}px ${marginLeft}px;`
          : isVerticalRtl
            ? 'height: 100%;'
            : ''
  }
}
/* Override hardcoded white backgrounds / black text embedded in publisher EPUB stylesheets */
.or-epub-body :is(div, section, main, article, header, footer, aside, p, span, li, ul, ol, dl, dt, dd, h1, h2, h3, h4, h5, h6, table, thead, tbody, tfoot, tr, td, th, figure, figcaption, em, strong, i, b, u, s, small, sub, sup, cite, q, address, ruby, rt, rp) {
  background-color: transparent !important;
  color: var(--or-text) !important;
}
.or-epub-body p {
  margin-block-start: 0;
  margin-block-end: ${preferences.paragraphSpacing}px;
  text-indent: ${preferences.textIndent}em;
}
.or-epub-body h1, .or-epub-body h2, .or-epub-body h3, .or-epub-body h4 {
  color: var(--or-text) !important;
  line-height: 1.35;
  margin-block-start: 1.25em;
  margin-block-end: 0.55em;
  text-indent: 0;
  text-wrap: balance;
  break-after: avoid;
}
.or-epub-body a, .or-epub-body a * {
  color: var(--or-accent) !important;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.or-epub-body blockquote, .or-epub-body blockquote * {
  color: var(--or-secondary) !important;
}
.or-epub-body img, .or-epub-body svg {
  max-width: ${isVerticalRtl ? '84vw' : '100%'};
  height: auto;
  max-height: ${isPaginated || isVerticalRtl ? '78vh' : 'none'};
  border-radius: 6px;
  ${pal.isDark ? 'filter: brightness(0.92);' : ''}
}
.or-epub-body figure.or-epub-cover {
  margin: 0 auto;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: ${isPaginated ? '72vh' : '64vh'};
  width: 100%;
}
.or-epub-body figure.or-epub-cover img {
  max-width: 100%;
  max-height: 82vh;
  width: auto;
  height: auto;
  object-fit: contain;
}
.or-epub-body blockquote {
  border-inline-start: 3px solid var(--or-accent);
  background: var(--or-accent-soft) !important;
  margin-block: 1em;
  margin-inline: 0;
  padding: 0.65em 1em;
  border-radius: 6px;
  color: var(--or-secondary) !important;
}
.or-epub-body pre, .or-epub-body code {
  background: var(--or-elevated) !important;
  color: var(--or-text) !important;
}
.or-epub-body pre {
  border: 1px solid var(--or-border);
  border-radius: 8px;
  padding: 0.85em 1em;
  overflow: auto;
  font-size: 0.88em;
  margin-block: 1em;
  margin-inline: 0;
  ${isVerticalRtl ? 'writing-mode: horizontal-tb; text-orientation: initial; max-width: 82vw; max-height: 75vh;' : ''}
}
.or-epub-body table {
  border-collapse: collapse;
  margin-block: 1em;
  margin-inline: 0;
}
.or-epub-body th, .or-epub-body td {
  text-align: start;
}
mark.or-hl {
  color: inherit !important;
  border-radius: 3px;
  padding: 1px 0;
  cursor: pointer;
}
mark.or-hl[data-hl-color="amber"] {
  background-color: ${pal.hlAmber} !important;
  border-block-end: 1.5px solid ${pal.hlAmberSolid};
}
mark.or-hl[data-hl-color="sage"] {
  background-color: ${pal.hlSage} !important;
  border-block-end: 1.5px solid ${pal.hlSageSolid};
}
mark.or-hl[data-hl-color="rose"] {
  background-color: ${pal.hlRose} !important;
  border-block-end: 1.5px solid ${pal.hlRoseSolid};
}
mark.or-hl[data-hl-color="sky"] {
  background-color: ${pal.hlSky} !important;
  border-block-end: 1.5px solid ${pal.hlSkySolid};
}
${customScoped}
`.trim();
}

const MAX_INFINITE_EPUB_WINDOW = 4;

function normalizeHeadingCompare(s: string): string {
    return s.replace(/[\s\u3000]+/g, '').toLowerCase();
}

function htmlStartsWithTitle(html: string, title: string): boolean {
    const cleanTitle = normalizeHeadingCompare(title);
    if (!cleanTitle) return false;
    const headMatch = html.match(/^\s*(?:<[^>]+>\s*)*<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/i);
    if (!headMatch) return false;
    const headingText = headMatch[1].replace(/<[^>]+>/g, '');
    return normalizeHeadingCompare(headingText) === cleanTitle;
}

export const EpubRenderer = forwardRef<
    RendererHandle,
    {
        bookId: string;
        chapters: EpubChapterPayload[];
        currentLocator: ReadingLocator | null;
        navigationCommand: { nonce: number; locator: ReadingLocator; explicitBlock?: boolean } | null;
        annotations: AnnotationRecord[];
        preferences: ReaderPreferences;
        importedFonts: ImportedFont[];
        onReadingInput: () => void;
        onProgressChange: (locator: ReadingLocator) => void;
        onPageMetricsChange?: (metrics: ReaderPageMetrics | null) => void;
        onNavigateTo: (locator: ReadingLocator) => void;
        onTextSelection: (selection: SelectionResolution | null) => void;
        onClickAnnotation: (annotationId: string) => void;
        onCenterTap?: () => void;
        onImageClick?: (src: string, alt?: string) => void;
    }
>(function EpubRenderer(
    {
        bookId,
        chapters,
        currentLocator,
        navigationCommand,
        annotations,
        preferences,
        importedFonts,
        onReadingInput,
        onProgressChange,
        onPageMetricsChange,
        onNavigateTo,
        onTextSelection,
        onClickAnnotation,
        onCenterTap,
        onImageClick,
    },
    ref,
) {
    const initCh = Math.min(
        Math.max(0, currentLocator?.chapterIndex ?? 0),
        Math.max(0, chapters.length - 1),
    );
    const [chapterIndex, setChapterIndex] = useState(initCh);
    // streamSeed ONLY updates on explicit chapter navigation (never on passive scroll append!)
    // so the iframe never reloads or flashes white during infinite cross-chapter scrolling.
    const [streamSeed, setStreamSeed] = useState(() => ({
        anchor: initCh,
        nonce: navigationCommand?.nonce ?? 0,
    }));
    const [seekState, setSeekState] = useState<{
        nonce: number;
        fraction?: number;
        blockIndex?: number;
        blockOffsetRatio?: number;
        explicitBlock?: boolean;
        anchor?: string;
        targetChapter?: number;
    }>({
        nonce: navigationCommand?.nonce ?? 0,
        fraction: currentLocator?.blockProgress,
        blockIndex: locatorBlockIndex(currentLocator, navigationCommand?.explicitBlock),
        blockOffsetRatio: locatorBlockOffset(currentLocator),
        explicitBlock: navigationCommand?.explicitBlock,
        targetChapter: initCh,
    });
    const [assetBundle, setAssetBundle] = useState<{
        key: string;
        urls: Record<string, string>;
    }>({
        key: '',
        urls: {},
    });
    const [iframeReadyNonce, setIframeReadyNonce] = useState(0);
    const [turnPulse, setTurnPulse] = useState<{ dir: -1 | 1; id: number } | null>(null);

    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const dragOverlayRef = useRef<HTMLDivElement | null>(null);
    const dragDimRef = useRef<HTMLDivElement | null>(null);
    const dragFoldRef = useRef<HTMLDivElement | null>(null);
    const lastNavNonce = useRef<number>(navigationCommand?.nonce ?? -1);
    const localSeekNonceRef = useRef<number>(1000);
    const lastAppliedSeekKeyRef = useRef<string>('');
    const programmaticSeekUntilRef = useRef<number>(0);
    const liveAnchorRef = useRef<ReadingAnchor>({
        chapterIndex: initCh,
        blockIndex: currentLocator?.blockIndex ?? 0,
        blockOffsetRatio: locatorBlockOffset(currentLocator),
        chapterFraction: currentLocator?.blockProgress ?? 0,
    });
    const verticalStopsRef = useRef<VerticalPageStop[]>([{ start: 0, width: 800 }]);
    const lastIframeSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
    const loadedWindowRef = useRef<{ start: number; end: number }>({
        start: initCh,
        end: Math.min(Math.max(0, chapters.length - 1), initCh + 1),
    });
    const dynamicBlobUrlsRef = useRef<Map<number, string[]>>(new Map());
    const expandingStreamRef = useRef(false);
    const pageRef = useRef(0);
    const totalPagesRef = useRef(1);
    const strideRef = useRef(800);
    const boundaryCooldownRef = useRef(0);
    const lastSwipeAtRef = useRef(0);
    const lastLongPressAtRef = useRef(0);
    const latestCallbacksRef = useRef({
        onReadingInput,
        onProgressChange,
        onPageMetricsChange,
        onNavigateTo,
        onTextSelection,
        onClickAnnotation,
        onCenterTap,
        onImageClick,
    });
    const latestAnnotationsRef = useRef(annotations);
    useEffect(() => {
        latestAnnotationsRef.current = annotations;
    }, [annotations]);

    const isPaginated = preferences.paginationMode !== 'scroll';
    const writingDirection = preferences.writingDirection ?? 'horizontal';
    const isVerticalRtl = writingDirection === 'vertical-rl';
    const useInfiniteStream =
        !isPaginated &&
        !isVerticalRtl &&
        (preferences.infiniteScroll ?? true) &&
        chapters.length > 1;
    const textScript = preferences.textScript ?? 'zh-Hans';
    const tapZonesEnabled = preferences.tapZonesEnabled ?? true;
    const tapZoneLeftRatio = preferences.tapZoneLeftRatio;
    const tapZoneRightRatio = preferences.tapZoneRightRatio;
    const pageAnimation = preferences.pageTurnAnimation ?? 'slide';
    const palette = useMemo(() => resolveReaderPalette(preferences), [preferences]);
    const hasWallpaper = Boolean(
        preferences.backgroundImage?.enabled && preferences.backgroundImage?.dataUrl,
    );

    const { convert: convertScript, revision: scriptRevision } =
        useChineseScriptConverter(textScript);
    const convertScriptRef = useRef(convertScript);
    useEffect(() => {
        convertScriptRef.current = convertScript;
    }, [convertScript]);

    const isPaginatedRef = useRef(isPaginated);
    const isVerticalRtlRef = useRef(isVerticalRtl);
    const useInfiniteStreamRef = useRef(useInfiniteStream);
    const tapZonesEnabledRef = useRef(tapZonesEnabled);
    const tapZoneLeftRatioRef = useRef(tapZoneLeftRatio);
    const tapZoneRightRatioRef = useRef(tapZoneRightRatio);
    const pageAnimationRef = useRef(pageAnimation);
    const safeIndexRef = useRef(initCh);
    const stepPageRef = useRef<(delta: -1 | 1, fromDrag?: boolean) => void>(() => {});
    const goToChapterRef = useRef<(targetIdx: number, edgeFraction?: number) => void>(() => {});
    const measureRef = useRef<() => void>(() => {});

    useEffect(() => {
        latestCallbacksRef.current = {
            onReadingInput,
            onProgressChange,
            onPageMetricsChange,
            onNavigateTo,
            onTextSelection,
            onClickAnnotation,
            onCenterTap,
            onImageClick,
        };
    }, [
        onReadingInput,
        onProgressChange,
        onPageMetricsChange,
        onNavigateTo,
        onTextSelection,
        onClickAnnotation,
        onCenterTap,
        onImageClick,
    ]);

    const safeIndex = Math.min(Math.max(0, chapterIndex), Math.max(0, chapters.length - 1));
    const chapter = chapters[safeIndex];
    const totalChapters = Math.max(1, chapters.length);

    useEffect(() => {
        isPaginatedRef.current = isPaginated;
        isVerticalRtlRef.current = isVerticalRtl;
        useInfiniteStreamRef.current = useInfiniteStream;
        tapZonesEnabledRef.current = tapZonesEnabled;
        tapZoneLeftRatioRef.current = tapZoneLeftRatio;
        tapZoneRightRatioRef.current = tapZoneRightRatio;
        pageAnimationRef.current = pageAnimation;
        safeIndexRef.current = safeIndex;
    }, [
        isPaginated,
        isVerticalRtl,
        useInfiniteStream,
        tapZonesEnabled,
        tapZoneLeftRatio,
        tapZoneRightRatio,
        pageAnimation,
        safeIndex,
    ]);

    // Indices rendered into the initial srcDoc:
    // - Paginated / non-infinite: ONLY the active chapter (safeIndex)
    // - Infinite scroll: streamSeed.anchor (+ next chapter if available); NEVER depend on safeIndex so passive scroll never reloads iframe!
    const streamAnchor = useInfiniteStream ? streamSeed.anchor : safeIndex;
    const seedIndices = useMemo(() => {
        if (!useInfiniteStream) return [streamAnchor];
        const s = Math.max(0, Math.min(streamAnchor, chapters.length - 1));
        const e = Math.min(Math.max(0, chapters.length - 1), s + 1);
        return s === e ? [s] : [s, e];
    }, [useInfiniteStream, streamAnchor, chapters.length]);

    const expectedAssetKey = `${bookId}:${useInfiniteStream ? `inf:${streamSeed.anchor}:${streamSeed.nonce}` : `ch:${safeIndex}`}`;

    // Preserve exact reading position whenever switching scroll <-> paginated <-> infinite <-> vertical-rl <-> script
    const prevModeSigRef = useRef(
        `${isPaginated}:${useInfiniteStream}:${isVerticalRtl}:${textScript}:${scriptRevision}`,
    );
    useLayoutEffect(() => {
        const nextSig = `${isPaginated}:${useInfiniteStream}:${isVerticalRtl}:${textScript}:${scriptRevision}`;
        if (prevModeSigRef.current === nextSig) return;
        prevModeSigRef.current = nextSig;

        const anchor = liveAnchorRef.current;
        const targetCh = Math.min(Math.max(0, anchor.chapterIndex), Math.max(0, chapters.length - 1));
        const nextNonce = ++localSeekNonceRef.current;
        programmaticSeekUntilRef.current = Date.now() + 320;
        pageRef.current = 0;

        if (targetCh !== safeIndexRef.current) {
            safeIndexRef.current = targetCh;
            setChapterIndex(targetCh);
        }
        if (useInfiniteStream) {
            setStreamSeed({ anchor: targetCh, nonce: nextNonce });
        }
        setSeekState({
            nonce: nextNonce,
            targetChapter: targetCh,
            blockIndex: anchor.blockIndex,
            blockOffsetRatio: anchor.blockOffsetRatio,
            fraction: anchor.chapterFraction,
        });
    }, [isPaginated, useInfiniteStream, isVerticalRtl, textScript, scriptRevision, chapters.length]);

    // Revoke dynamically created infinite-scroll blob URLs whenever srcDoc reloads or unmounts
    useEffect(() => {
        const urlMap = dynamicBlobUrlsRef.current;
        return () => {
            for (const urls of urlMap.values()) {
                for (const u of urls) {
                    URL.revokeObjectURL(u);
                }
            }
            urlMap.clear();
            expandingStreamRef.current = false;
        };
    }, [expectedAssetKey]);

    // Handle external explicit navigation commands
    useEffect(() => {
        if (!navigationCommand || navigationCommand.nonce === lastNavNonce.current) return;
        lastNavNonce.current = navigationCommand.nonce;
        const targetCh = Math.min(
            Math.max(0, navigationCommand.locator.chapterIndex),
            Math.max(0, chapters.length - 1),
        );
        const nonce = navigationCommand.nonce;
        const blockIndex = locatorBlockIndex(navigationCommand.locator, navigationCommand.explicitBlock);
        const fraction = navigationCommand.locator.blockProgress;
        const rawSnippet = navigationCommand.locator.snippet;
        const anchor = !navigationCommand.explicitBlock && rawSnippet?.startsWith('#') ? rawSnippet.slice(1) : undefined;
        programmaticSeekUntilRef.current = Date.now() + 320;
        liveAnchorRef.current = {
            chapterIndex: targetCh,
            blockIndex: blockIndex ?? 0,
            blockOffsetRatio: locatorBlockOffset(navigationCommand.locator),
            chapterFraction: fraction ?? 0,
            anchor,
        };
        queueMicrotask(() => {
            pageRef.current = 0;
            setChapterIndex(targetCh);
            setStreamSeed({ anchor: targetCh, nonce });
            setSeekState({
                nonce,
                blockIndex,
                blockOffsetRatio: locatorBlockOffset(navigationCommand.locator),
                explicitBlock: navigationCommand.explicitBlock,
                fraction,
                anchor,
                targetChapter: targetCh,
            });
        });
    }, [navigationCommand, chapters.length]);

    // Load binary resources for the initial srcDoc chapters
    useEffect(() => {
        const assetPathSet = new Set<string>();
        for (const idx of seedIndices) {
            const ch = chapters[idx];
            if (!ch) continue;
            for (const p of ch.assetPaths) assetPathSet.add(p);
        }
        const allPaths = Array.from(assetPathSet);
        if (allPaths.length === 0) {
            queueMicrotask(() => setAssetBundle({ key: expectedAssetKey, urls: {} }));
            return;
        }
        let cancelled = false;
        const created: string[] = [];
        void getBookResourcesForPaths(bookId, allPaths).then(records => {
            if (cancelled) return;
            const urls: Record<string, string> = {};
            for (const rec of records) {
                const url = URL.createObjectURL(rec.blob);
                created.push(url);
                urls[rec.path] = url;
            }
            setAssetBundle({ key: expectedAssetKey, urls });
        });
        return () => {
            cancelled = true;
            for (const url of created) {
                URL.revokeObjectURL(url);
            }
        };
    }, [bookId, expectedAssetKey, seedIndices, chapters]);

    const activeUrls = useMemo(
        () => (assetBundle.key === expectedAssetKey ? assetBundle.urls : null),
        [assetBundle, expectedAssetKey],
    );

    const srcDoc = useMemo(() => {
        if (seedIndices.length === 0 || activeUrls === null) return '';
        const cssChunks: string[] = [];
        const articleChunks: string[] = [];
        for (let pos = 0; pos < seedIndices.length; pos++) {
            const idx = seedIndices[pos];
            const ch = chapters[idx];
            if (!ch) continue;
            if (ch.css) {
                cssChunks.push(
                    `<style data-epub-chapter-css="${idx}">${scopeReaderCss(
                        replaceAssetTokens(ch.css, activeUrls),
                        `[data-epub-chapter="${idx}"]`,
                    )}</style>`,
                );
            }
            const resolvedHtml = transformEpubHtml(
                replaceAssetTokens(ch.html, activeUrls),
                convertScript,
                isVerticalRtl,
            );
            const showDividerTitle = pos > 0 && !htmlStartsWithTitle(resolvedHtml, convertScript(ch.title));
            const divider =
                pos > 0
                    ? `<div class="or-epub-chapter-divider" data-epub-divider="${idx}">${showDividerTitle ? escapeHtmlText(convertScript(ch.title)) : '· · ·'}</div>`
                    : '';
            articleChunks.push(
                `${divider}<article ${pos === 0 ? 'id="or-epub-body"' : ''} class="or-reader-scope or-epub-body" data-epub-chapter="${idx}">${resolvedHtml}</article>`,
            );
        }

        const initPal = resolveReaderPalette(preferences);
        return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta name="color-scheme" content="${initPal.isDark ? 'dark' : 'light'}" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob: data:; media-src blob: data:; font-src blob: data: 'self'; style-src 'unsafe-inline';" />
${cssChunks.join('\n')}
<style id="or-epub-fonts">${buildImportedFontFaceCss(importedFonts)}</style>
<style id="or-epub-theme-css">${buildIframeThemeCss(preferences)}</style>
</head>
<body>
  <div id="or-epub-stage">
    <div id="or-epub-columns">
      ${articleChunks.join('\n')}
    </div>
  </div>
</body>
</html>`;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [expectedAssetKey, activeUrls, seedIndices, chapters, textScript, scriptRevision, isVerticalRtl]);

    const goToChapter = useCallback(
        (targetIdx: number, edgeFraction = 0) => {
            const clamped = Math.min(Math.max(0, targetIdx), Math.max(0, chapters.length - 1));
            boundaryCooldownRef.current = Date.now() + 550;
            programmaticSeekUntilRef.current = Date.now() + 320;
            pageRef.current = 0;
            const nextChapter = chapters[clamped];
            liveAnchorRef.current = {
                chapterIndex: clamped,
                blockIndex: 0,
                blockOffsetRatio: 0,
                chapterFraction: edgeFraction,
            };
            const nextNonce = ++localSeekNonceRef.current;
            setChapterIndex(clamped);
            setStreamSeed({ anchor: clamped, nonce: nextNonce });
            setSeekState({
                nonce: nextNonce,
                fraction: edgeFraction,
                blockOffsetRatio: 0,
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
        [chapters, totalChapters],
    );

    const measureAndApplyPagination = useCallback(
        (target?: {
            page?: number;
            fraction?: number;
            blockIndex?: number;
            blockOffsetRatio?: number;
            explicitBlock?: boolean;
            anchor?: string;
            preserveLiveAnchor?: boolean;
        }) => {
            const iframe = iframeRef.current;
            const doc = iframe?.contentDocument;
            if (!iframe || !doc) return;
            const stageEl = doc.getElementById('or-epub-stage');
            const colsEl = doc.getElementById('or-epub-columns');
            const bodyEl = doc.querySelector<HTMLElement>('[data-epub-chapter]');
            if (!colsEl || !bodyEl) return;

            if (!isPaginated) {
                if (stageEl) stageEl.style.clipPath = '';
                colsEl.style.width = '';
                colsEl.style.minWidth = '';
                colsEl.style.height = '';
                colsEl.style.columnWidth = '';
                colsEl.style.columnGap = '';
                colsEl.style.columnFill = '';
                colsEl.style.padding = '';
                colsEl.style.transition = '';
                colsEl.style.transform = '';
                return;
            }

            colsEl.style.transition = '';

            const effectiveTarget =
                target?.preserveLiveAnchor || target === undefined
                    ? {
                          blockIndex: liveAnchorRef.current.blockIndex,
                          blockOffsetRatio: liveAnchorRef.current.blockOffsetRatio,
                          fraction: liveAnchorRef.current.chapterFraction,
                      }
                    : target;

            const width = Math.max(240, iframe.clientWidth);
            const height = Math.max(240, iframe.clientHeight);
            const hasBlockTarget =
                effectiveTarget.blockIndex !== undefined &&
                (effectiveTarget.blockIndex > 0 ||
                    Boolean(effectiveTarget.explicitBlock) ||
                    (effectiveTarget.blockOffsetRatio ?? 0) > 0);

            if (isVerticalRtl) {
                colsEl.style.width = 'max-content';
                colsEl.style.minWidth = `${width}px`;
                colsEl.style.height = `${height}px`;
                colsEl.style.columnWidth = '';
                colsEl.style.columnGap = '';
                colsEl.style.columnFill = '';
                colsEl.style.padding = '';

                const stops = measureVerticalRtlPageStops(colsEl, width);
                verticalStopsRef.current = stops;
                const totalPages = stops.length;

                let nextPage = Math.min(pageRef.current, totalPages - 1);
                if (effectiveTarget.page !== undefined) {
                    nextPage = Math.min(Math.max(0, effectiveTarget.page), totalPages - 1);
                } else if (effectiveTarget.anchor) {
                    const anchorEl = doc.getElementById(effectiveTarget.anchor);
                    if (anchorEl) {
                        const distFromRight = resolvePaginatedElementDistance(
                            colsEl,
                            anchorEl,
                            true,
                            0,
                        );
                        nextPage = findVerticalPageIndex(stops, distFromRight);
                    }
                } else if (hasBlockTarget) {
                    const blockEl = bodyEl.querySelector<HTMLElement>(
                        `[data-block-index="${effectiveTarget.blockIndex}"]`,
                    );
                    if (blockEl) {
                        const distFromRight = resolvePaginatedElementDistance(
                            colsEl,
                            blockEl,
                            true,
                            effectiveTarget.blockOffsetRatio ?? 0,
                        );
                        nextPage = findVerticalPageIndex(stops, distFromRight);
                    }
                } else if (effectiveTarget.fraction !== undefined) {
                    nextPage = Math.min(
                        totalPages - 1,
                        Math.max(
                            0,
                            Math.round(effectiveTarget.fraction * Math.max(0, totalPages - 1)),
                        ),
                    );
                }

                const activeStop = stops[nextPage] ?? { start: nextPage * width, width };
                const clipLeftPx = Math.max(0, width - activeStop.width);
                colsEl.style.transform = `translate3d(${activeStop.start}px, 0, 0)`;
                if (stageEl) {
                    stageEl.style.clipPath = clipLeftPx > 0 ? `inset(0 0 0 ${clipLeftPx}px)` : '';
                }
                strideRef.current = width;
                pageRef.current = nextPage;
                totalPagesRef.current = totalPages;
                const frac = totalPages <= 1 ? 0 : nextPage / Math.max(1, totalPages - 1);
                liveAnchorRef.current = capturePaginatedAnchorAtWindow(
                    colsEl,
                    activeStop.start,
                    activeStop.width,
                    safeIndexRef.current,
                    true,
                    frac,
                );
                latestCallbacksRef.current.onPageMetricsChange?.({
                    page: nextPage,
                    totalPages,
                    chapterIndex: safeIndexRef.current,
                    totalChapters,
                    chapterProgress: frac,
                    isPaginated: true,
                });
                return;
            }

            if (stageEl) stageEl.style.clipPath = '';
            const columns = preferences.paginationMode === 'paginated-double' && width >= 900 ? 2 : 1;
            const gap = columns === 2 ? 48 : 32;
            const colWidth = columns === 2 ? Math.max(120, Math.floor((width - gap) / 2)) : width;

            colsEl.style.width = `${width}px`;
            colsEl.style.minWidth = '';
            colsEl.style.height = `${height}px`;
            colsEl.style.columnWidth = `${colWidth}px`;
            colsEl.style.columnGap = `${gap}px`;
            colsEl.style.columnFill = 'auto';
            colsEl.style.padding = '12px 0';

            const stride = width + gap;
            const rawScrollWidth = Math.max(width, colsEl.scrollWidth);
            const totalColumns = Math.max(
                columns,
                Math.round((rawScrollWidth + gap) / (colWidth + gap)),
            );
            const totalPages = Math.max(1, Math.ceil(totalColumns / columns));

            let nextPage = Math.min(pageRef.current, totalPages - 1);
            if (effectiveTarget.page !== undefined) {
                nextPage = Math.min(Math.max(0, effectiveTarget.page), totalPages - 1);
            } else if (effectiveTarget.anchor) {
                const anchorEl = doc.getElementById(effectiveTarget.anchor);
                if (anchorEl) {
                    const relX = resolvePaginatedElementDistance(colsEl, anchorEl, false, 0);
                    nextPage = Math.min(totalPages - 1, Math.max(0, Math.floor((relX + 2) / stride)));
                }
            } else if (hasBlockTarget) {
                const blockEl = bodyEl.querySelector<HTMLElement>(
                    `[data-block-index="${effectiveTarget.blockIndex}"]`,
                );
                if (blockEl) {
                    const relX = resolvePaginatedElementDistance(
                        colsEl,
                        blockEl,
                        false,
                        effectiveTarget.blockOffsetRatio ?? 0,
                    );
                    nextPage = Math.min(totalPages - 1, Math.max(0, Math.floor((relX + 2) / stride)));
                }
            } else if (effectiveTarget.fraction !== undefined) {
                nextPage = Math.min(
                    totalPages - 1,
                    Math.max(0, Math.round(effectiveTarget.fraction * Math.max(0, totalPages - 1))),
                );
            }

            colsEl.style.transform = `translate3d(-${nextPage * stride}px, 0, 0)`;
            strideRef.current = stride;
            pageRef.current = nextPage;
            totalPagesRef.current = totalPages;
            const frac = totalPages <= 1 ? 0 : nextPage / Math.max(1, totalPages - 1);
            liveAnchorRef.current = capturePaginatedAnchorAtWindow(
                colsEl,
                nextPage * stride,
                width,
                safeIndexRef.current,
                false,
                frac,
            );
            latestCallbacksRef.current.onPageMetricsChange?.({
                page: nextPage,
                totalPages,
                chapterIndex: safeIndexRef.current,
                totalChapters,
                chapterProgress: frac,
                isPaginated: true,
            });
        },
        [isPaginated, isVerticalRtl, preferences.paginationMode, totalChapters],
    );

    const updateDragVisualDirect = useCallback((dx: number, width: number) => {
        const overlay = dragOverlayRef.current;
        const fold = dragFoldRef.current;
        const dim = dragDimRef.current;
        if (!overlay) return;
        const anim = pageAnimationRef.current;
        if (dx === 0 || (anim !== 'cover' && anim !== 'simulation')) {
            overlay.style.opacity = '0';
            return;
        }
        const w = Math.max(200, width);
        const ratio = Math.min(1, Math.abs(dx) / Math.max(160, w * 0.65));
        overlay.style.opacity = '1';
        if (dim) {
            dim.style.opacity = String((0.18 * (1 - ratio * 0.55)).toFixed(3));
        }
        if (fold) {
            const foldW = anim === 'simulation' ? 76 : 40;
            const edgeX = dx < 0 ? w + dx : dx;
            const leftPx = Math.max(-foldW, Math.min(w, edgeX - foldW * 0.45));
            fold.style.width = `${foldW}px`;
            fold.style.transform = `translate3d(${leftPx}px, 0, 0)`;
            fold.style.opacity = String(Math.max(0.28, Math.min(0.95, ratio * 1.15)));
            fold.style.background =
                anim === 'simulation'
                    ? 'linear-gradient(90deg, rgba(0,0,0,0.24) 0%, rgba(255,255,255,0.58) 32%, rgba(215,205,185,0.44) 56%, rgba(0,0,0,0.26) 78%, transparent 100%)'
                    : dx < 0
                      ? 'linear-gradient(90deg, rgba(0,0,0,0.3), rgba(0,0,0,0.08) 55%, transparent)'
                      : 'linear-gradient(270deg, rgba(0,0,0,0.3), rgba(0,0,0,0.08) 55%, transparent)';
        }
    }, []);

    const stepPage = useCallback(
        (delta: -1 | 1, fromDrag = false) => {
            if (!chapter) return;
            const iframe = iframeRef.current;
            const doc = iframe?.contentDocument;
            const win = iframe?.contentWindow;

            if (!isPaginated && doc && win) {
                if (isVerticalRtl) {
                    const stepPx = Math.max(240, iframe.clientWidth - 72);
                    const maxScroll = Math.max(0, doc.documentElement.scrollWidth - win.innerWidth);
                    const curOffset = Math.abs(win.scrollX);
                    if (delta > 0) {
                        if (curOffset + 8 < maxScroll) {
                            win.scrollBy({ left: -stepPx, behavior: 'smooth' });
                        } else if (safeIndex < chapters.length - 1) {
                            goToChapter(safeIndex + 1, 0);
                        }
                    } else {
                        if (curOffset > 8) {
                            win.scrollBy({ left: stepPx, behavior: 'smooth' });
                        } else if (safeIndex > 0) {
                            goToChapter(safeIndex - 1, 0.99);
                        }
                    }
                    return;
                }

                const stepPx = Math.max(240, iframe.clientHeight - 72);
                const maxScroll = Math.max(0, doc.documentElement.scrollHeight - win.innerHeight);
                if (delta > 0) {
                    if (win.scrollY + 8 < maxScroll) {
                        win.scrollBy({ top: stepPx, behavior: 'smooth' });
                    } else if (safeIndex < chapters.length - 1) {
                        goToChapter(safeIndex + 1, 0);
                    }
                } else {
                    if (win.scrollY > 8) {
                        win.scrollBy({ top: -stepPx, behavior: 'smooth' });
                    } else if (safeIndex > 0) {
                        goToChapter(safeIndex - 1, 0.99);
                    }
                }
                return;
            }

            if (
                !fromDrag &&
                (pageAnimationRef.current === 'cover' || pageAnimationRef.current === 'simulation')
            ) {
                setTurnPulse({ dir: delta, id: Date.now() + Math.random() });
            }

            const snapCurrentPageBack = () => {
                const colsEl = doc?.getElementById('or-epub-columns');
                const stageEl = doc?.getElementById('or-epub-stage');
                if (!colsEl) return;
                colsEl.style.transition = '';
                if (isVerticalRtl) {
                    const stops = verticalStopsRef.current;
                    const activeStop =
                        stops[Math.min(Math.max(0, pageRef.current), stops.length - 1)];
                    const start = activeStop ? activeStop.start : pageRef.current * strideRef.current;
                    colsEl.style.transform = `translate3d(${start}px, 0, 0)`;
                    if (stageEl && iframe) {
                        const clipLeft = activeStop
                            ? Math.max(0, iframe.clientWidth - activeStop.width)
                            : 0;
                        stageEl.style.clipPath = clipLeft > 0 ? `inset(0 0 0 ${clipLeft}px)` : '';
                    }
                } else {
                    colsEl.style.transform = `translate3d(-${pageRef.current * strideRef.current}px, 0, 0)`;
                    if (stageEl) stageEl.style.clipPath = '';
                }
            };

            const targetPage = pageRef.current + delta;
            if (targetPage < 0) {
                if (safeIndex > 0) goToChapter(safeIndex - 1, 0.99);
                else snapCurrentPageBack();
                return;
            }
            if (targetPage >= totalPagesRef.current) {
                if (safeIndex < chapters.length - 1) goToChapter(safeIndex + 1, 0);
                else snapCurrentPageBack();
                return;
            }

            measureAndApplyPagination({ page: targetPage });
            const frac =
                totalPagesRef.current <= 1 ? 0 : targetPage / Math.max(1, totalPagesRef.current - 1);
            latestCallbacksRef.current.onProgressChange({
                chapterIndex: safeIndex,
                blockIndex: liveAnchorRef.current.blockIndex,
                blockOffsetRatio: liveAnchorRef.current.blockOffsetRatio,
                charOffset: 0,
                blockProgress: frac,
                percentage: (safeIndex + frac) / totalChapters,
                chapterTitle: chapter.title,
            });
        },
        [
            chapter,
            isPaginated,
            isVerticalRtl,
            safeIndex,
            chapters.length,
            totalChapters,
            goToChapter,
            measureAndApplyPagination,
        ],
    );

    const expandSelectionToParagraph = useCallback((): SelectionResolution | null => {
        const iframe = iframeRef.current;
        const doc = iframe?.contentDocument;
        const win = iframe?.contentWindow;
        if (!iframe || !doc || !win) return null;
        const sel = win.getSelection();
        const articles = Array.from(doc.querySelectorAll<HTMLElement>('[data-epub-chapter]'));
        for (const art of articles) {
            const block = findSelectedBlockElement(art, sel);
            if (!block) continue;
            const chIdx = Number(art.getAttribute('data-epub-chapter') ?? safeIndex);
            const resolved = resolveBlockSelection(
                art,
                block,
                chIdx,
                totalChapters,
                chapters[chIdx]?.title,
                true,
            );
            if (!resolved) return null;
            const box = iframe.getBoundingClientRect();
            return {
                ...resolved,
                rect: {
                    ...resolved.rect,
                    left: box.left + resolved.rect.left,
                    right: box.left + resolved.rect.right,
                    top: box.top + resolved.rect.top,
                    bottom: box.top + resolved.rect.bottom,
                },
            };
        }
        return null;
    }, [chapters, safeIndex, totalChapters]);

    useEffect(() => {
        stepPageRef.current = stepPage;
        goToChapterRef.current = goToChapter;
        measureRef.current = () => measureAndApplyPagination();
    }, [stepPage, goToChapter, measureAndApplyPagination]);

    useImperativeHandle(
        ref,
        () => ({
            prev: () => stepPage(-1),
            next: () => stepPage(1),
            expandSelectionToParagraph,
        }),
        [stepPage, expandSelectionToParagraph],
    );

    // Update iframe imported fonts separately so typography slider drags never re-parse @font-face rules
    useEffect(() => {
        const doc = iframeRef.current?.contentDocument;
        const fontStyleEl = doc?.getElementById('or-epub-fonts');
        if (fontStyleEl) {
            fontStyleEl.textContent = buildImportedFontFaceCss(importedFonts);
        }
    }, [iframeReadyNonce, importedFonts]);

    // Update iframe theme & typography stylesheet reactively when preferences change
    useEffect(() => {
        const doc = iframeRef.current?.contentDocument;
        const styleEl = doc?.getElementById('or-epub-theme-css');
        if (doc && styleEl) {
            const scheme = palette.isDark ? 'dark' : 'light';
            doc.documentElement.style.colorScheme = scheme;
            const metaScheme = doc.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
            if (metaScheme) metaScheme.content = scheme;
            styleEl.textContent = buildIframeThemeCss(preferences);
            const raf = requestAnimationFrame(() => measureAndApplyPagination());
            return () => cancelAnimationFrame(raf);
        }
    }, [iframeReadyNonce, preferences, palette.isDark, measureAndApplyPagination]);

    // Apply highlights into iframe DOM across all mounted chapter articles
    useEffect(() => {
        const doc = iframeRef.current?.contentDocument;
        if (!doc) return;
        const articles = Array.from(doc.querySelectorAll<HTMLElement>('[data-epub-chapter]'));
        for (const art of articles) {
            const chIdx = Number(art.getAttribute('data-epub-chapter') ?? safeIndex);
            clearHighlightsInContainer(art);
            applyHighlightsInContainer(art, chIdx, annotations);
        }
    }, [iframeReadyNonce, safeIndex, annotations]);

    // Scroll/page seek ONLY on explicit seekState/iframe reload/layout change (NEVER when passive scroll updates safeIndex!)
    useEffect(() => {
        const iframe = iframeRef.current;
        const doc = iframe?.contentDocument;
        const win = iframe?.contentWindow;
        if (!iframe || !doc || !win || iframeReadyNonce === 0) return;

        const seekKey = `${iframeReadyNonce}:${seekState.nonce}:${seekState.targetChapter ?? 0}:${isPaginated}:${useInfiniteStream}:${isVerticalRtl}`;
        if (lastAppliedSeekKeyRef.current === seekKey) return;
        programmaticSeekUntilRef.current = Date.now() + 300;

        const raf = requestAnimationFrame(() => {
            if (iframeRef.current?.contentDocument !== doc) return;
            lastAppliedSeekKeyRef.current = seekKey;
            if (isPaginated) {
                measureAndApplyPagination({
                    blockIndex: seekState.blockIndex,
                    blockOffsetRatio: seekState.blockOffsetRatio,
                    explicitBlock: seekState.explicitBlock,
                    fraction: seekState.fraction ?? 0,
                    anchor: seekState.anchor,
                });
                return;
            }

            measureAndApplyPagination();

            const targetCh = seekState.targetChapter ?? 0;
            const bodyEl =
                doc.querySelector<HTMLElement>(`[data-epub-chapter="${targetCh}"]`) ??
                doc.querySelector<HTMLElement>('[data-epub-chapter]');
            if (!bodyEl) return;

            const frac =
                seekState.fraction !== undefined && seekState.fraction > 0 ? seekState.fraction : 0;

            if (seekState.anchor) {
                const escapedAnchor =
                    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                        ? CSS.escape(seekState.anchor)
                        : seekState.anchor.replace(/["\\]/g, '\\$&');
                const target =
                    bodyEl.querySelector<HTMLElement>(`[id="${escapedAnchor}"]`) ??
                    doc.getElementById(seekState.anchor);
                if (target) {
                    scrollWindowToBlock(win, doc, target, isVerticalRtl, 0);
                    latestCallbacksRef.current.onPageMetricsChange?.({
                        page: 0,
                        totalPages: 1,
                        chapterIndex: targetCh,
                        totalChapters,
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
                const block = bodyEl.querySelector<HTMLElement>(
                    `[data-block-index="${seekState.blockIndex}"]`,
                );
                if (block) {
                    scrollWindowToBlock(
                        win,
                        doc,
                        block,
                        isVerticalRtl,
                        seekState.blockOffsetRatio ?? 0,
                    );
                    latestCallbacksRef.current.onPageMetricsChange?.({
                        page: 0,
                        totalPages: 1,
                        chapterIndex: targetCh,
                        totalChapters,
                        chapterProgress: frac,
                        isPaginated: false,
                    });
                    return;
                }
            }
            if (isVerticalRtl) {
                const maxScroll = Math.max(0, doc.documentElement.scrollWidth - win.innerWidth);
                win.scrollTo(-Math.round(frac * maxScroll), 0);
            } else if (useInfiniteStream) {
                win.scrollTo(
                    0,
                    Math.max(
                        0,
                        bodyEl.offsetTop +
                            frac * Math.max(0, bodyEl.offsetHeight - win.innerHeight),
                    ),
                );
            } else if (frac > 0) {
                const maxScroll = Math.max(0, doc.documentElement.scrollHeight - win.innerHeight);
                win.scrollTo(0, frac * maxScroll);
            } else {
                win.scrollTo(0, 0);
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
    }, [
        iframeReadyNonce,
        isPaginated,
        useInfiniteStream,
        isVerticalRtl,
        seekState,
        totalChapters,
        measureAndApplyPagination,
    ]);

    // Bind ResizeObserver on iframe when paginated (ignore sub-2px no-op resizes)
    useEffect(() => {
        const iframe = iframeRef.current;
        if (!iframe || !isPaginated) return;
        const ro = new ResizeObserver(() => {
            const w = Math.max(240, iframe.clientWidth);
            const h = Math.max(240, iframe.clientHeight);
            if (
                Math.abs(w - lastIframeSizeRef.current.w) < 2 &&
                Math.abs(h - lastIframeSizeRef.current.h) < 2
            ) {
                return;
            }
            lastIframeSizeRef.current = { w, h };
            measureAndApplyPagination();
        });
        ro.observe(iframe);
        return () => ro.disconnect();
    }, [isPaginated, iframeReadyNonce, measureAndApplyPagination]);

    // Zero-flicker DOM append/prepend for EPUB infinite scroll (never reloads iframe!)
    const extendInfiniteStreamInPlace = useCallback(
        async (direction: 'next' | 'prev') => {
            if (expandingStreamRef.current || !useInfiniteStreamRef.current) return;
            const iframe = iframeRef.current;
            const doc = iframe?.contentDocument;
            const win = iframe?.contentWindow;
            const colsEl = doc?.getElementById('or-epub-columns');
            if (!iframe || !doc || !win || !colsEl) return;

            const currentWin = loadedWindowRef.current;
            const nextIdx = direction === 'next' ? currentWin.end + 1 : currentWin.start - 1;
            if (nextIdx < 0 || nextIdx >= chapters.length) return;
            if (doc.querySelector(`[data-epub-chapter="${nextIdx}"]`)) return;

            const ch = chapters[nextIdx];
            if (!ch) return;

            expandingStreamRef.current = true;
            try {
                const urlMap: Record<string, string> = {};
                const chapterBlobUrls: string[] = [];
                if (ch.assetPaths.length > 0) {
                    const records = await getBookResourcesForPaths(bookId, ch.assetPaths);
                    // Abort BEFORE creating object URLs if iframe reloaded/unmounted while awaiting IDB
                    if (iframeRef.current?.contentDocument !== doc) return;
                    for (const rec of records) {
                        const blobUrl = URL.createObjectURL(rec.blob);
                        chapterBlobUrls.push(blobUrl);
                        urlMap[rec.path] = blobUrl;
                    }
                }

                // Abort if iframe reloaded before DOM mutation
                if (iframeRef.current?.contentDocument !== doc) {
                    for (const u of chapterBlobUrls) URL.revokeObjectURL(u);
                    return;
                }
                if (chapterBlobUrls.length > 0) {
                    const prev = dynamicBlobUrlsRef.current.get(nextIdx);
                    if (prev) {
                        for (const u of prev) URL.revokeObjectURL(u);
                    }
                    dynamicBlobUrlsRef.current.set(nextIdx, chapterBlobUrls);
                }

                if (ch.css) {
                    const styleEl = doc.createElement('style');
                    styleEl.setAttribute('data-epub-chapter-css', String(nextIdx));
                    styleEl.textContent = scopeReaderCss(
                        replaceAssetTokens(ch.css, urlMap),
                        `[data-epub-chapter="${nextIdx}"]`,
                    );
                    const themeStyle = doc.getElementById('or-epub-theme-css');
                    doc.head.insertBefore(styleEl, themeStyle);
                }

                const convert = convertScriptRef.current;
                const resolvedHtml = transformEpubHtml(
                    replaceAssetTokens(ch.html, urlMap),
                    convert,
                    isVerticalRtlRef.current,
                );
                const art = doc.createElement('article');
                art.className = 'or-reader-scope or-epub-body';
                art.setAttribute('data-epub-chapter', String(nextIdx));
                art.innerHTML = resolvedHtml;

                // Resolve asset elements inside the newly mounted article
                for (const el of Array.from(art.querySelectorAll<Element>('[data-epub-asset]'))) {
                    const assetPath = el.getAttribute('data-epub-asset') ?? '';
                    const blobUrl = urlMap[assetPath];
                    if (!blobUrl) continue;
                    if (el.tagName.toLowerCase() === 'image') {
                        el.setAttribute('href', blobUrl);
                        el.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', blobUrl);
                    } else {
                        el.setAttribute('src', blobUrl);
                    }
                }

                const showTitle = !htmlStartsWithTitle(resolvedHtml, convert(ch.title));
                const divider = doc.createElement('div');
                divider.className = 'or-epub-chapter-divider';
                divider.setAttribute('data-epub-divider', String(nextIdx));
                divider.textContent = showTitle ? convert(ch.title) : '· · ·';

                if (direction === 'next') {
                    colsEl.appendChild(divider);
                    colsEl.appendChild(art);
                    applyHighlightsInContainer(art, nextIdx, latestAnnotationsRef.current);

                    const updatedEnd = nextIdx;
                    let updatedStart = currentWin.start;
                    if (
                        updatedEnd - updatedStart >= MAX_INFINITE_EPUB_WINDOW &&
                        updatedStart < safeIndexRef.current
                    ) {
                        const oldIdx = updatedStart;
                        const anchorIdx = Math.max(oldIdx + 1, safeIndexRef.current);
                        const anchorArt = doc.querySelector<HTMLElement>(
                            `[data-epub-chapter="${anchorIdx}"]`,
                        );
                        const beforeTop = anchorArt?.getBoundingClientRect().top ?? null;

                        const oldArt = doc.querySelector<HTMLElement>(
                            `[data-epub-chapter="${oldIdx}"]`,
                        );
                        const nextDiv = doc.querySelector<HTMLElement>(
                            `[data-epub-divider="${oldIdx + 1}"]`,
                        );
                        oldArt?.remove();
                        nextDiv?.remove();
                        doc.querySelector(`style[data-epub-chapter-css="${oldIdx}"]`)?.remove();
                        const evictedUrls = dynamicBlobUrlsRef.current.get(oldIdx);
                        if (evictedUrls) {
                            for (const u of evictedUrls) URL.revokeObjectURL(u);
                            dynamicBlobUrlsRef.current.delete(oldIdx);
                        }
                        if (anchorArt && beforeTop !== null) {
                            const delta = anchorArt.getBoundingClientRect().top - beforeTop;
                            if (Math.abs(delta) > 0.5) {
                                win.scrollBy(0, delta);
                            }
                        }
                        updatedStart = oldIdx + 1;
                    }
                    loadedWindowRef.current = { start: updatedStart, end: updatedEnd };
                } else {
                    const firstExisting = colsEl.firstChild;
                    const existingFirstIdx = currentWin.start;
                    const anchorArt = doc.querySelector<HTMLElement>(
                        `[data-epub-chapter="${existingFirstIdx}"]`,
                    );
                    const beforeTop = anchorArt?.getBoundingClientRect().top ?? null;

                    const sepDiv = doc.createElement('div');
                    sepDiv.className = 'or-epub-chapter-divider';
                    sepDiv.setAttribute('data-epub-divider', String(existingFirstIdx));
                    const existingCh = chapters[existingFirstIdx];
                    const convertedExistingHtml = existingCh
                        ? transformEpubHtml(existingCh.html, convert, false)
                        : '';
                    sepDiv.textContent =
                        existingCh && !htmlStartsWithTitle(convertedExistingHtml, convert(existingCh.title))
                            ? convert(existingCh.title)
                            : '· · ·';
                    colsEl.insertBefore(sepDiv, firstExisting);
                    colsEl.insertBefore(art, sepDiv);
                    applyHighlightsInContainer(art, nextIdx, latestAnnotationsRef.current);

                    if (anchorArt && beforeTop !== null) {
                        const delta = anchorArt.getBoundingClientRect().top - beforeTop;
                        if (Math.abs(delta) > 0.5) {
                            win.scrollBy(0, delta);
                        }
                    }

                    const updatedStart = nextIdx;
                    let updatedEnd = currentWin.end;
                    if (
                        updatedEnd - updatedStart >= MAX_INFINITE_EPUB_WINDOW &&
                        updatedEnd > safeIndexRef.current
                    ) {
                        const oldIdx = updatedEnd;
                        doc.querySelector(`[data-epub-chapter="${oldIdx}"]`)?.remove();
                        doc.querySelector(`[data-epub-divider="${oldIdx}"]`)?.remove();
                        doc.querySelector(`style[data-epub-chapter-css="${oldIdx}"]`)?.remove();
                        const evictedUrls = dynamicBlobUrlsRef.current.get(oldIdx);
                        if (evictedUrls) {
                            for (const u of evictedUrls) URL.revokeObjectURL(u);
                            dynamicBlobUrlsRef.current.delete(oldIdx);
                        }
                        updatedEnd = oldIdx - 1;
                    }
                    loadedWindowRef.current = { start: updatedStart, end: updatedEnd };
                }
            } finally {
                expandingStreamRef.current = false;
            }
        },
        [bookId, chapters],
    );

    const handleIframeLoad = useCallback(() => {
        const iframe = iframeRef.current;
        const doc = iframe?.contentDocument;
        const win = iframe?.contentWindow;
        if (!iframe || !doc || !win || chapters.length === 0) return;

        // Wire lazy asset elements (<img>, <svg image>) to resolved Blob URLs
        const urlMap = activeUrls ?? {};
        for (const el of Array.from(doc.querySelectorAll<Element>('[data-epub-asset]'))) {
            const path = el.getAttribute('data-epub-asset') ?? '';
            const blobUrl = urlMap[path];
            if (!blobUrl) continue;
            if (el.tagName.toLowerCase() === 'image') {
                el.setAttribute('href', blobUrl);
                el.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', blobUrl);
            } else {
                el.setAttribute('src', blobUrl);
            }
            el.addEventListener(
                'load',
                () => {
                    if (isPaginatedRef.current) measureRef.current();
                },
                { once: true },
            );
        }

        const emitSelection = () => {
            if (iframeRef.current?.contentDocument !== doc) return;
            const sel = win.getSelection();
            if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
            const articles = Array.from(doc.querySelectorAll<HTMLElement>('[data-epub-chapter]'));
            for (const art of articles) {
                const chIdx = Number(art.getAttribute('data-epub-chapter') ?? safeIndexRef.current);
                const resolved = resolveDomSelection(
                    art,
                    sel,
                    chIdx,
                    totalChapters,
                    chapters[chIdx]?.title,
                );
                if (!resolved) continue;
                const box = iframe.getBoundingClientRect();
                latestCallbacksRef.current.onTextSelection({
                    ...resolved,
                    rect: {
                        ...resolved.rect,
                        left: box.left + resolved.rect.left,
                        right: box.left + resolved.rect.right,
                        top: box.top + resolved.rect.top,
                        bottom: box.top + resolved.rect.bottom,
                    },
                });
                return;
            }
        };

        let selTimer: ReturnType<typeof setTimeout> | null = null;
        let touchEndSelTimer: ReturnType<typeof setTimeout> | null = null;
        doc.addEventListener('selectionchange', () => {
            if (selTimer) clearTimeout(selTimer);
            selTimer = setTimeout(emitSelection, 95);
        });
        doc.addEventListener('mouseup', emitSelection);
        doc.addEventListener('touchend', () => {
            if (touchEndSelTimer) clearTimeout(touchEndSelTimer);
            touchEndSelTimer = setTimeout(emitSelection, 50);
        });

        // Input in a child document never reaches the parent reader's capture handlers.
        const resumeReading = () => latestCallbacksRef.current.onReadingInput();
        doc.addEventListener('pointerdown', resumeReading, { capture: true });
        doc.addEventListener('touchmove', resumeReading, { capture: true, passive: true });

        // Wheel: RTL remap + non-infinite scroll boundary chapter transitions
        let wheelOverscrollDir: -1 | 1 | 0 = 0;
        let wheelOverscrollAccum = 0;
        let wheelOverscrollAt = 0;
        win.addEventListener(
            'wheel',
            e => {
                resumeReading();
                if (isPaginatedRef.current || useInfiniteStreamRef.current) return;
                const curIdx = safeIndexRef.current;
                if (isVerticalRtlRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    e.preventDefault();
                    const maxScroll = Math.max(0, doc.documentElement.scrollWidth - win.innerWidth);
                    const cur = Math.abs(win.scrollX);
                    if (Date.now() >= boundaryCooldownRef.current) {
                        const now = Date.now();
                        if (e.deltaY > 0 && cur >= maxScroll - 4 && curIdx < chapters.length - 1) {
                            wheelOverscrollAccum =
                                wheelOverscrollDir === 1 && now - wheelOverscrollAt < 450
                                    ? wheelOverscrollAccum + e.deltaY
                                    : e.deltaY;
                            wheelOverscrollDir = 1;
                            wheelOverscrollAt = now;
                            if (wheelOverscrollAccum >= 180) {
                                wheelOverscrollAccum = 0;
                                goToChapterRef.current(curIdx + 1, 0);
                                return;
                            }
                        } else if (e.deltaY < 0 && cur <= 4 && curIdx > 0) {
                            wheelOverscrollAccum =
                                wheelOverscrollDir === -1 && now - wheelOverscrollAt < 450
                                    ? wheelOverscrollAccum + Math.abs(e.deltaY)
                                    : Math.abs(e.deltaY);
                            wheelOverscrollDir = -1;
                            wheelOverscrollAt = now;
                            if (wheelOverscrollAccum >= 180) {
                                wheelOverscrollAccum = 0;
                                goToChapterRef.current(curIdx - 1, 0.99);
                                return;
                            }
                        }
                    }
                    win.scrollBy(-e.deltaY, 0);
                    return;
                }
                if (!isVerticalRtlRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    if (Date.now() < boundaryCooldownRef.current) return;
                    const maxScroll = Math.max(
                        0,
                        doc.documentElement.scrollHeight - win.innerHeight,
                    );
                    const atTop = win.scrollY <= 2;
                    const atBottom = win.scrollY >= maxScroll - 4;
                    const now = Date.now();
                    if (e.deltaY > 0 && atBottom && curIdx < chapters.length - 1) {
                        wheelOverscrollAccum =
                            wheelOverscrollDir === 1 && now - wheelOverscrollAt < 450
                                ? wheelOverscrollAccum + e.deltaY
                                : e.deltaY;
                        wheelOverscrollDir = 1;
                        wheelOverscrollAt = now;
                        if (wheelOverscrollAccum >= 180) {
                            wheelOverscrollAccum = 0;
                            goToChapterRef.current(curIdx + 1, 0);
                        }
                    } else if (e.deltaY < 0 && atTop && curIdx > 0) {
                        wheelOverscrollAccum =
                            wheelOverscrollDir === -1 && now - wheelOverscrollAt < 450
                                ? wheelOverscrollAccum + Math.abs(e.deltaY)
                                : Math.abs(e.deltaY);
                        wheelOverscrollDir = -1;
                        wheelOverscrollAt = now;
                        if (wheelOverscrollAccum >= 180) {
                            wheelOverscrollAccum = 0;
                            goToChapterRef.current(curIdx - 1, 0.99);
                        }
                    } else {
                        wheelOverscrollDir = 0;
                        wheelOverscrollAccum = 0;
                    }
                }
            },
            { passive: false },
        );

        let touchGesture: {
            startX: number;
            startY: number;
            axis: 'h' | 'v' | null;
            atTop: boolean;
            atBottom: boolean;
            atStart: boolean;
            atEnd: boolean;
            samples: Array<{ x: number; t: number }>;
        } | null = null;
        let lpTimer: ReturnType<typeof setTimeout> | null = null;
        win.addEventListener('pagehide', () => {
            if (selTimer) clearTimeout(selTimer);
            if (touchEndSelTimer) clearTimeout(touchEndSelTimer);
            if (lpTimer) clearTimeout(lpTimer);
        });

        const getCurrentPageBase = () => {
            if (isVerticalRtlRef.current) {
                const stops = verticalStopsRef.current;
                const stop = stops[Math.min(Math.max(0, pageRef.current), stops.length - 1)];
                return stop ? stop.start : pageRef.current * strideRef.current;
            }
            return -(pageRef.current * strideRef.current);
        };

        const resetDragTransform = () => {
            updateDragVisualDirect(0, iframe.clientWidth);
            const colsEl = doc.getElementById('or-epub-columns');
            const stageEl = doc.getElementById('or-epub-stage');
            if (!colsEl || !isPaginatedRef.current) return;
            colsEl.style.transition = '';
            colsEl.style.transform = `translate3d(${getCurrentPageBase()}px, 0, 0)`;
            if (stageEl && isVerticalRtlRef.current) {
                const stops = verticalStopsRef.current;
                const stop = stops[Math.min(Math.max(0, pageRef.current), stops.length - 1)];
                const clipLeft = stop ? Math.max(0, iframe.clientWidth - stop.width) : 0;
                stageEl.style.clipPath = clipLeft > 0 ? `inset(0 0 0 ${clipLeft}px)` : '';
            }
        };

        doc.addEventListener('touchstart', e => {
            if (lpTimer) clearTimeout(lpTimer);
            if (e.touches.length !== 1) {
                touchGesture = null;
                return;
            }
            const maxScrollY = Math.max(0, doc.documentElement.scrollHeight - win.innerHeight);
            const maxScrollX = Math.max(0, doc.documentElement.scrollWidth - win.innerWidth);
            const curScrollX = Math.abs(win.scrollX);
            const x = e.touches[0].clientX;
            const y = e.touches[0].clientY;
            touchGesture = {
                startX: x,
                startY: y,
                axis: null,
                atTop: win.scrollY <= 6,
                atBottom: win.scrollY >= maxScrollY - 6,
                atStart: curScrollX <= 6,
                atEnd: curScrollX >= maxScrollX - 6,
                samples: [{ x, t: performance.now() }],
            };

            const blockEl = (e.target as Element | null)?.closest<HTMLElement>('[data-block-index]');
            const artEl = blockEl?.closest<HTMLElement>('[data-epub-chapter]');
            if (blockEl && artEl && (blockEl.textContent ?? '').trim()) {
                lpTimer = setTimeout(() => {
                    if (iframeRef.current?.contentDocument !== doc) return;
                    const sel = win.getSelection();
                    if (sel && !sel.isCollapsed) return;
                    const chIdx = Number(artEl.getAttribute('data-epub-chapter') ?? safeIndexRef.current);
                    const resolved = resolveBlockSelection(
                        artEl,
                        blockEl,
                        chIdx,
                        totalChapters,
                        chapters[chIdx]?.title,
                        true,
                    );
                    if (resolved) {
                        lastLongPressAtRef.current = Date.now();
                        const box = iframe.getBoundingClientRect();
                        latestCallbacksRef.current.onTextSelection({
                            ...resolved,
                            rect: {
                                ...resolved.rect,
                                left: box.left + resolved.rect.left,
                                right: box.left + resolved.rect.right,
                                top: box.top + resolved.rect.top,
                                bottom: box.top + resolved.rect.bottom,
                            },
                        });
                    }
                }, 520);
            }
        });

        doc.addEventListener('touchmove', e => {
            if (!touchGesture || e.touches.length !== 1) return;
            const x = e.touches[0].clientX;
            const y = e.touches[0].clientY;
            const dx = x - touchGesture.startX;
            const dy = y - touchGesture.startY;
            const now = performance.now();
            touchGesture.samples.push({ x, t: now });
            while (touchGesture.samples.length > 2 && now - touchGesture.samples[0].t > 90) {
                touchGesture.samples.shift();
            }
            if ((Math.abs(dx) > 12 || Math.abs(dy) > 12) && lpTimer) {
                clearTimeout(lpTimer);
                lpTimer = null;
            }
            if (!isPaginatedRef.current || pageAnimationRef.current === 'none') return;
            const sel = win.getSelection();
            if (sel && !sel.isCollapsed) {
                touchGesture = null;
                resetDragTransform();
                return;
            }
            if (touchGesture.axis === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
                touchGesture.axis = Math.abs(dx) > Math.abs(dy) * 1.08 ? 'h' : 'v';
            }
            if (touchGesture.axis === 'h') {
                const colsEl = doc.getElementById('or-epub-columns');
                const stageEl = doc.getElementById('or-epub-stage');
                if (colsEl) {
                    const wantsNext = isVerticalRtlRef.current ? dx > 0 : dx < 0;
                    const canTravel = wantsNext
                        ? pageRef.current < totalPagesRef.current - 1 ||
                          safeIndexRef.current < chapters.length - 1
                        : pageRef.current > 0 || safeIndexRef.current > 0;
                    const clamped = applyEdgeRubberBand(dx, iframe.clientWidth, canTravel);
                    const base = getCurrentPageBase();
                    const tilt =
                        pageAnimationRef.current === 'simulation'
                            ? Math.max(-8, Math.min(8, (clamped / Math.max(200, iframe.clientWidth)) * 14))
                            : 0;
                    if (stageEl && isVerticalRtlRef.current) stageEl.style.clipPath = '';
                    colsEl.style.transition = 'none';
                    colsEl.style.transform = `translate3d(${base + clamped}px, 0, 0)${
                        tilt ? ` rotateY(${tilt}deg)` : ''
                    }`;
                    updateDragVisualDirect(clamped, iframe.clientWidth);
                }
            }
        });

        doc.addEventListener('touchcancel', () => {
            if (lpTimer) clearTimeout(lpTimer);
            touchGesture = null;
            resetDragTransform();
        });

        doc.addEventListener('touchend', e => {
            if (lpTimer) clearTimeout(lpTimer);
            const g = touchGesture;
            touchGesture = null;
            updateDragVisualDirect(0, iframe.clientWidth);
            if (!g || e.changedTouches.length === 0) {
                resetDragTransform();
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

            if (isPaginatedRef.current) {
                const swipe = resolveFlickSwipe(dx, dy, velocityX, iframe.clientWidth, {
                    isVerticalRtl: isVerticalRtlRef.current,
                });
                const colsEl = doc.getElementById('or-epub-columns');
                if (colsEl) {
                    colsEl.style.transition = '';
                }
                if (swipe === 'next') {
                    lastSwipeAtRef.current = Date.now();
                    stepPageRef.current(1, true);
                } else if (swipe === 'prev') {
                    lastSwipeAtRef.current = Date.now();
                    stepPageRef.current(-1, true);
                } else {
                    if (g.axis === 'h' && Math.abs(dx) > 14) {
                        lastSwipeAtRef.current = Date.now();
                    }
                    resetDragTransform();
                }
                return;
            }

            if (useInfiniteStreamRef.current) return;
            if (Date.now() < boundaryCooldownRef.current) return;
            if (isVerticalRtlRef.current) {
                const overscroll = resolveVerticalBoundaryOverscroll(dx, dy, {
                    atStart: g.atStart,
                    atEnd: g.atEnd,
                });
                if (overscroll === 'next' && safeIndexRef.current < chapters.length - 1) {
                    lastSwipeAtRef.current = Date.now();
                    goToChapterRef.current(safeIndexRef.current + 1, 0);
                } else if (overscroll === 'prev' && safeIndexRef.current > 0) {
                    lastSwipeAtRef.current = Date.now();
                    goToChapterRef.current(safeIndexRef.current - 1, 0.99);
                }
                return;
            }
            const hSwipe = resolveHorizontalSwipe(dx, dy, { isVerticalRtl: false });
            if (hSwipe === 'next' && safeIndexRef.current < chapters.length - 1) {
                lastSwipeAtRef.current = Date.now();
                goToChapterRef.current(safeIndexRef.current + 1, 0);
                return;
            }
            if (hSwipe === 'prev' && safeIndexRef.current > 0) {
                lastSwipeAtRef.current = Date.now();
                goToChapterRef.current(safeIndexRef.current - 1, 0.99);
                return;
            }
            const overscroll = resolveBoundaryOverscroll(dy, dx, {
                atTop: g.atTop,
                atBottom: g.atBottom,
            });
            if (overscroll === 'next' && safeIndexRef.current < chapters.length - 1) {
                lastSwipeAtRef.current = Date.now();
                goToChapterRef.current(safeIndexRef.current + 1, 0);
            } else if (overscroll === 'prev' && safeIndexRef.current > 0) {
                lastSwipeAtRef.current = Date.now();
                goToChapterRef.current(safeIndexRef.current - 1, 0.99);
            }
        });

        doc.addEventListener('click', e => {
            if (
                Date.now() - lastSwipeAtRef.current < 350 ||
                Date.now() - lastLongPressAtRef.current < 450
            ) {
                return;
            }
            const target = e.target as Element | null;
            const mark = target?.closest<HTMLElement>('mark.or-hl[data-annotation-id]');
            if (mark) {
                const id = mark.getAttribute('data-annotation-id');
                if (id) {
                    e.stopPropagation();
                    latestCallbacksRef.current.onClickAnnotation(id);
                }
                return;
            }

            const clickedImg = target?.closest<HTMLImageElement>('img');
            if (clickedImg && clickedImg.src && latestCallbacksRef.current.onImageClick) {
                e.stopPropagation();
                latestCallbacksRef.current.onImageClick(clickedImg.src, clickedImg.alt || undefined);
                return;
            }

            const link = target?.closest<HTMLAnchorElement>('a[data-epub-href]');
            if (link) {
                e.preventDefault();
                const rawHref = link.getAttribute('data-epub-href') || '';
                const [pathPart, fragment = ''] = rawHref.split('#');
                const targetCh = chapters.findIndex(c => c.href === pathPart);
                if (targetCh >= 0) {
                    let targetBlock = 0;
                    if (targetCh === safeIndexRef.current && fragment) {
                        const targetEl = doc.getElementById(fragment);
                        const blockEl = targetEl?.closest<HTMLElement>('[data-block-index]');
                        if (blockEl) {
                            targetBlock = Number(blockEl.getAttribute('data-block-index') ?? '0');
                        }
                    }
                    latestCallbacksRef.current.onNavigateTo({
                        chapterIndex: targetCh,
                        blockIndex: targetBlock,
                        charOffset: 0,
                        blockProgress: 0,
                        percentage: targetCh / totalChapters,
                        chapterTitle: chapters[targetCh]?.title,
                        snippet: fragment ? `#${fragment}` : undefined,
                    });
                }
                return;
            }

            // Intercept external links so clicking them never navigates/hijacks the EPUB iframe.
            const externalLink = target?.closest<HTMLAnchorElement>('a[href]');
            if (externalLink) {
                e.preventDefault();
                e.stopPropagation();
                const rawHref = (externalLink.getAttribute('href') || '').trim();
                if (rawHref.startsWith('#')) {
                    const frag = rawHref.slice(1);
                    const anchorEl = frag ? doc.getElementById(frag) : null;
                    const blockEl = anchorEl?.closest<HTMLElement>('[data-block-index]');
                    if (blockEl) {
                        const targetBlock = Number(blockEl.getAttribute('data-block-index') ?? '0');
                        latestCallbacksRef.current.onNavigateTo({
                            chapterIndex: safeIndexRef.current,
                            blockIndex: Number.isFinite(targetBlock) ? targetBlock : 0,
                            charOffset: 0,
                            blockProgress: 0,
                            percentage: safeIndexRef.current / totalChapters,
                            chapterTitle: chapters[safeIndexRef.current]?.title,
                            snippet: rawHref,
                        });
                    }
                    return;
                }
                const safe = parseHttpUrl(rawHref);
                if (!safe) return;
                const safeHref = safe.toString();
                if (isTauriRuntime()) {
                    void import('@tauri-apps/api/core')
                        .then(({ invoke }) => invoke('open_external_url', { url: safeHref }))
                        .catch(() => {});
                } else {
                    window.open(safeHref, '_blank', 'noopener,noreferrer');
                }
                return;
            }

            const sel = win.getSelection();
            if (sel && !sel.isCollapsed) return;
            if (target?.closest('a, button, input, select, textarea')) return;
            const relX = e.clientX / Math.max(1, iframe.clientWidth);
            const action = resolveTapAction(relX, {
                isVerticalRtl: isVerticalRtlRef.current,
                tapZonesEnabled: tapZonesEnabledRef.current,
                leftRatio: tapZoneLeftRatioRef.current,
                rightRatio: tapZoneRightRatioRef.current,
            });
            if (action === 'prev') {
                stepPageRef.current(-1);
                return;
            }
            if (action === 'next') {
                stepPageRef.current(1);
                return;
            }
            latestCallbacksRef.current.onCenterTap?.();
        });

        // Initialize loaded window tracking from the articles currently in iframe DOM
        const initialArts = Array.from(doc.querySelectorAll<HTMLElement>('[data-epub-chapter]'));
        if (initialArts.length > 0) {
            const firstIdx = Number(initialArts[0].getAttribute('data-epub-chapter') ?? 0);
            const lastIdx = Number(
                initialArts[initialArts.length - 1].getAttribute('data-epub-chapter') ?? firstIdx,
            );
            loadedWindowRef.current = { start: firstIdx, end: lastIdx };
        }

        let scrollRaf = 0;
        win.addEventListener('scroll', () => {
            if (isPaginatedRef.current || scrollRaf) return;
            scrollRaf = win.requestAnimationFrame(() => {
                scrollRaf = 0;
                if (isPaginatedRef.current) return;

                if (useInfiniteStreamRef.current) {
                    const articles = Array.from(
                        doc.querySelectorAll<HTMLElement>('[data-epub-chapter]'),
                    );
                    if (articles.length === 0) return;
                    let activeArt = articles[0];
                    for (const art of articles) {
                        if (art.getBoundingClientRect().bottom >= 36) {
                            activeArt = art;
                            break;
                        }
                        activeArt = art;
                    }
                    const chIdx = Number(
                        activeArt.getAttribute('data-epub-chapter') ?? safeIndexRef.current,
                    );
                    const chObj = chapters[chIdx];
                    if (chIdx !== safeIndexRef.current) {
                        safeIndexRef.current = chIdx;
                        setChapterIndex(chIdx);
                    }
                    const scrolledInside = Math.max(0, -activeArt.getBoundingClientRect().top);
                    const maxInside = Math.max(1, activeArt.offsetHeight - win.innerHeight);
                    const frac = Math.min(1, Math.max(0, scrolledInside / maxInside));
                    const anchor = captureScrollBlockAnchor(
                        { top: 0, left: 0, right: win.innerWidth, bottom: win.innerHeight },
                        activeArt,
                        chIdx,
                        false,
                        frac,
                    );
                    liveAnchorRef.current = anchor;

                    latestCallbacksRef.current.onPageMetricsChange?.({
                        page: 0,
                        totalPages: 1,
                        chapterIndex: chIdx,
                        totalChapters,
                        chapterProgress: frac,
                        isPaginated: false,
                    });
                    latestCallbacksRef.current.onProgressChange({
                        chapterIndex: chIdx,
                        blockIndex: anchor.blockIndex,
                        blockOffsetRatio: anchor.blockOffsetRatio,
                        charOffset: 0,
                        blockProgress: frac,
                        percentage: (chIdx + frac) / totalChapters,
                        chapterTitle: chObj?.title,
                    });

                    // Near bottom/top of infinite window -> mount next/prev chapter DOM in-place (ZERO flicker!)
                    if (Date.now() >= programmaticSeekUntilRef.current) {
                        const maxScroll = Math.max(
                            0,
                            doc.documentElement.scrollHeight - win.innerHeight,
                        );
                        if (
                            win.scrollY >= maxScroll - 420 &&
                            loadedWindowRef.current.end < chapters.length - 1
                        ) {
                            void extendInfiniteStreamInPlace('next');
                        } else if (win.scrollY <= 240 && loadedWindowRef.current.start > 0) {
                            void extendInfiniteStreamInPlace('prev');
                        }
                    }
                    return;
                }

                const bodyEl = doc.querySelector<HTMLElement>('[data-epub-chapter]');
                if (!bodyEl) return;

                const curIdx = safeIndexRef.current;
                const curCh = chapters[curIdx];
                const frac = isVerticalRtlRef.current
                    ? Math.min(
                          1,
                          Math.max(
                              0,
                              Math.abs(win.scrollX) /
                                  Math.max(1, doc.documentElement.scrollWidth - win.innerWidth),
                          ),
                      )
                    : Math.min(
                          1,
                          Math.max(
                              0,
                              win.scrollY /
                                  Math.max(1, doc.documentElement.scrollHeight - win.innerHeight),
                          ),
                      );
                const anchor = captureScrollBlockAnchor(
                    { top: 0, left: 0, right: win.innerWidth, bottom: win.innerHeight },
                    bodyEl,
                    curIdx,
                    isVerticalRtlRef.current,
                    frac,
                );
                liveAnchorRef.current = anchor;

                latestCallbacksRef.current.onPageMetricsChange?.({
                    page: 0,
                    totalPages: 1,
                    chapterIndex: curIdx,
                    totalChapters,
                    chapterProgress: frac,
                    isPaginated: false,
                });
                latestCallbacksRef.current.onProgressChange({
                    chapterIndex: curIdx,
                    blockIndex: anchor.blockIndex,
                    blockOffsetRatio: anchor.blockOffsetRatio,
                    charOffset: 0,
                    blockProgress: frac,
                    percentage: (curIdx + frac) / totalChapters,
                    chapterTitle: curCh?.title,
                });
            });
        });

        // Forward reading keyboard shortcuts from inside the EPUB iframe to parent window
        doc.addEventListener('keydown', e => {
            const target = e.target as HTMLElement | null;
            const tag = target?.tagName?.toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
                return;
            }
            const k = e.key;
            if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(k)) {
                resumeReading();
                return;
            }
            const forwardable =
                k === 'ArrowLeft' ||
                k === 'ArrowRight' ||
                k === 'PageUp' ||
                k === 'PageDown' ||
                k === ' ' ||
                k === 'Escape' ||
                k === '/' ||
                k === '?' ||
                (!e.ctrlKey &&
                    !e.metaKey &&
                    !e.altKey &&
                    ['t', 'T', 'a', 'A', 'r', 'R', 'f', 'F'].includes(k));
            if (!forwardable) return;
            e.preventDefault();
            window.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: e.key,
                    code: e.code,
                    shiftKey: e.shiftKey,
                    ctrlKey: e.ctrlKey,
                    metaKey: e.metaKey,
                    altKey: e.altKey,
                    bubbles: true,
                    cancelable: true,
                }),
            );
        });

        setIframeReadyNonce(n => n + 1);
    }, [
        activeUrls,
        totalChapters,
        chapters,
        extendInfiniteStreamInPlace,
        updateDragVisualDirect,
    ]);

    if (!chapter) return null;

    const pulseVisualDir = turnPulse ? (isVerticalRtl ? -turnPulse.dir : turnPulse.dir) : 0;

    return (
        <div
            className="relative flex-1 min-h-0 flex flex-col"
            data-testid="epub-reader-root"
            data-writing-direction={writingDirection}
            data-text-script={textScript}
            data-page-animation={pageAnimation}
        >
            <div className="relative flex-1 min-h-0 flex flex-col">
                {srcDoc ? (
                    <iframe
                        ref={iframeRef}
                        title={convertScript(chapter.title)}
                        sandbox="allow-same-origin"
                        srcDoc={srcDoc}
                        onLoad={handleIframeLoad}
                        data-testid="epub-reader-iframe"
                        style={{
                            backgroundColor: hasWallpaper ? 'transparent' : palette.bg,
                            colorScheme: palette.isDark ? 'dark' : 'light',
                        }}
                        className="w-full h-full border-0 flex-1 min-h-0"
                    />
                ) : (
                    <div className="flex-1 flex items-center justify-center text-sm text-[var(--text-muted)]">
                        …
                    </div>
                )}

                {/* Direct-DOM 60fps Drag Shadow / Curl Overlay (zero React re-render per touch frame) */}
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

                {isPaginated && pageAnimation === 'cover' && turnPulse ? (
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

                {isPaginated && pageAnimation === 'simulation' && turnPulse ? (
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

                {isPaginated ? (
                    <>
                        <button
                            type="button"
                            onClick={() => stepPage(isVerticalRtl ? 1 : -1)}
                            aria-label={isVerticalRtl ? 'Next page' : 'Previous page'}
                            data-testid="epub-edge-prev"
                            className="hidden sm:block fixed left-0 top-14 bottom-12 w-12 z-10 cursor-pointer opacity-0 hover:opacity-100 bg-gradient-to-r from-[var(--bg-overlay)]/10 to-transparent"
                        />
                        <button
                            type="button"
                            onClick={() => stepPage(isVerticalRtl ? -1 : 1)}
                            aria-label={isVerticalRtl ? 'Previous page' : 'Next page'}
                            data-testid="epub-edge-next"
                            className="hidden sm:block fixed right-0 top-14 bottom-12 w-12 z-10 cursor-pointer opacity-0 hover:opacity-100 bg-gradient-to-l from-[var(--bg-overlay)]/10 to-transparent"
                        />
                    </>
                ) : null}
            </div>
        </div>
    );
});
