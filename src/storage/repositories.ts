import { bookStateForWire, bookStateTime, type StoredBookState } from './bookState.ts';
import { onDbReset, reqToPromise, runTx, STORES } from './db.ts';
import {
    DEFAULT_TAP_ZONE_LEFT_RATIO,
    DEFAULT_TAP_ZONE_RIGHT_RATIO,
    normalizeTapZoneRatios,
} from '../utils/readerGestures.ts';
import {
    DEFAULT_READER_TOOLBAR_CONFIG,
    isValidHexColor,
    mapPresetToWorkspaceTheme,
    mapWorkspaceThemeToDefaultPreset,
    normalizeToolbarConfig,
} from '../utils/readerThemes.ts';
import type {
    AnnotationRecord,
    BookId,
    BookMeta,
    BookPayload,
    BookResourceRecord,
    CollectionRecord,
    ImportedFont,
    ReaderInfoBarConfig,
    ReaderPreferences,
    ReadingProgressRecord,
    ReadingSessionRecord,
    ReadingStatus,
    ShelfColumns,
    StatusBarSlotKind,
    SyncChangesPayload,
    SyncResponse,
    WireBookState,
} from '../types/index.ts';

const VALID_STATUS_SLOTS = new Set<StatusBarSlotKind>([
    'none',
    'bookTitle',
    'chapterTitle',
    'bookProgress',
    'chapterProgress',
    'clock',
    'battery',
    'clockBattery',
]);

const VALID_TOC_META_MODES = new Set<ReaderPreferences['tocMetaDisplay']>([
    'wordCount',
    'percentage',
    'wordCountAndPct',
    'readingTime',
    'none',
]);

function normalizeStatusSlot(
    value: unknown,
    fallback: StatusBarSlotKind,
): StatusBarSlotKind {
    return typeof value === 'string' && VALID_STATUS_SLOTS.has(value as StatusBarSlotKind)
        ? (value as StatusBarSlotKind)
        : fallback;
}

function normalizeInfoBar(
    input: Partial<ReaderInfoBarConfig> | undefined,
    fallback: ReaderInfoBarConfig,
): ReaderInfoBarConfig {
    if (!input) return { ...fallback };
    return {
        enabled: typeof input.enabled === 'boolean' ? input.enabled : fallback.enabled,
        left: normalizeStatusSlot(input.left, fallback.left),
        center: normalizeStatusSlot(input.center, fallback.center),
        right: normalizeStatusSlot(input.right, fallback.right),
    };
}

export const DEFAULT_TOP_INFO_BAR: ReaderInfoBarConfig = {
    enabled: true,
    left: 'bookTitle',
    center: 'none',
    right: 'chapterTitle',
};

export const DEFAULT_BOTTOM_INFO_BAR: ReaderInfoBarConfig = {
    enabled: true,
    left: 'chapterProgress',
    center: 'bookProgress',
    right: 'clockBattery',
};

export const DEFAULT_READER_PREFERENCES: ReaderPreferences = {
    theme: 'light',
    readerTheme: 'paper',
    useCustomColors: false,
    customBgColor: '',
    customTextColor: '',
    backgroundImage: {
        enabled: false,
        dataUrl: '',
        blurPx: 6,
        opacity: 0.35,
    },
    eyeCareEnabled: false,
    eyeCareIntensity: 0.32,
    brightness: 1,
    followSystemBrightness: true,
    showSystemStatusBar: false,
    volumeKeyPaging: true,
    infiniteScroll: true,
    pageTurnAnimation: 'slide',
    locale: 'zh-CN',
    shelfColumns: 3,
    paginationMode: 'paginated-single',
    textScript: 'zh-Hans',
    writingDirection: 'horizontal',
    tapZonesEnabled: true,
    tapZoneLeftRatio: DEFAULT_TAP_ZONE_LEFT_RATIO,
    tapZoneRightRatio: DEFAULT_TAP_ZONE_RIGHT_RATIO,
    statusBar: {
        enabled: true,
        position: 'bottom',
        showChapter: true,
        progressMode: 'both',
        showClock: true,
        showBattery: true,
        topBar: { ...DEFAULT_TOP_INFO_BAR },
        bottomBar: { ...DEFAULT_BOTTOM_INFO_BAR },
    },
    toolbarConfig: {
        top: [...DEFAULT_READER_TOOLBAR_CONFIG.top],
        bottom: [...DEFAULT_READER_TOOLBAR_CONFIG.bottom],
    },
    tocAutoClose: true,
    tocMetaDisplay: 'wordCount',
    fontSize: 18,
    fontWeight: 400,
    fontScaleX: 1,
    letterSpacing: 0,
    lineHeight: 1.85,
    paragraphSpacing: 16,
    marginHorizontal: 40,
    marginTop: 20,
    marginBottom: 24,
    marginLeft: 40,
    marginRight: 40,
    textIndent: 2,
    fontFamily: "Georgia, 'Noto Serif SC', 'Source Han Serif SC', 'Noto Serif TC', 'Source Han Serif TC', serif",
    customCss: '',
    updatedAt: 0,
};

const SAFE_WALLPAPER_DATA_URL_RE =
    /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

function clampFiniteNumber(
    value: unknown,
    min: number,
    max: number,
    fallback: number,
): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
}

function sanitizeWallpaperDataUrl(value: unknown): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 8 * 1024 * 1024) return '';
    return SAFE_WALLPAPER_DATA_URL_RE.test(trimmed) ? trimmed : '';
}

export function mergeReaderPreferences(
    saved?: Partial<ReaderPreferences> | null,
): ReaderPreferences {
    const legacyMarginH = clampFiniteNumber(
        saved?.marginHorizontal,
        0,
        240,
        DEFAULT_READER_PREFERENCES.marginHorizontal,
    );
    const readerTheme =
        saved?.readerTheme ??
        (saved?.theme ? mapWorkspaceThemeToDefaultPreset(saved.theme) : DEFAULT_READER_PREFERENCES.readerTheme);
    const theme = saved?.theme ?? mapPresetToWorkspaceTheme(readerTheme);
    const customBgColor = isValidHexColor(saved?.customBgColor) ? saved!.customBgColor! : '';
    const customTextColor = isValidHexColor(saved?.customTextColor) ? saved!.customTextColor! : '';
    const inferredCustom =
        typeof saved?.useCustomColors === 'boolean'
            ? saved.useCustomColors
            : Boolean(customBgColor || customTextColor);
    const tapRatios = normalizeTapZoneRatios(saved?.tapZoneLeftRatio, saved?.tapZoneRightRatio);
    const rawSb = saved?.statusBar;
    const statusPos = rawSb?.position === 'top' ? 'top' : 'bottom';
    const hasExplicitDualBars = Boolean(rawSb?.topBar || rawSb?.bottomBar);
    let topBar: ReaderInfoBarConfig;
    let bottomBar: ReaderInfoBarConfig;
    if (hasExplicitDualBars) {
        topBar = normalizeInfoBar(rawSb?.topBar, DEFAULT_TOP_INFO_BAR);
        bottomBar = normalizeInfoBar(rawSb?.bottomBar, DEFAULT_BOTTOM_INFO_BAR);
    } else if (rawSb && rawSb.enabled === false) {
        topBar = { ...DEFAULT_TOP_INFO_BAR, enabled: false };
        bottomBar = { ...DEFAULT_BOTTOM_INFO_BAR, enabled: false };
    } else if (rawSb) {
        // Migrate legacy single-bar preferences faithfully
        const rightSlot: StatusBarSlotKind =
            rawSb.showClock !== false && rawSb.showBattery !== false
                ? 'clockBattery'
                : rawSb.showClock !== false
                  ? 'clock'
                  : rawSb.showBattery !== false
                    ? 'battery'
                    : 'none';
        const centerSlot: StatusBarSlotKind =
            rawSb.progressMode === 'chapter'
                ? 'chapterProgress'
                : rawSb.progressMode === 'book'
                  ? 'bookProgress'
                  : 'bookProgress';
        const leftSlot: StatusBarSlotKind =
            rawSb.showChapter !== false
                ? 'chapterTitle'
                : rawSb.progressMode === 'both'
                  ? 'chapterProgress'
                  : 'none';
        if (statusPos === 'top') {
            topBar = { enabled: true, left: leftSlot, center: centerSlot, right: rightSlot };
            bottomBar = { ...DEFAULT_BOTTOM_INFO_BAR, enabled: false };
        } else {
            topBar = { ...DEFAULT_TOP_INFO_BAR };
            bottomBar = { enabled: true, left: leftSlot, center: centerSlot, right: rightSlot };
        }
    } else {
        topBar = { ...DEFAULT_TOP_INFO_BAR };
        bottomBar = { ...DEFAULT_BOTTOM_INFO_BAR };
    }
    const rawCols = saved?.shelfColumns;
    const shelfColumns: ShelfColumns =
        rawCols === 2 || rawCols === 3 || rawCols === 4
            ? rawCols
            : DEFAULT_READER_PREFERENCES.shelfColumns;
    const safeWallpaperUrl = sanitizeWallpaperDataUrl(saved?.backgroundImage?.dataUrl);
    return {
        ...DEFAULT_READER_PREFERENCES,
        ...(saved ?? {}),
        theme,
        readerTheme,
        useCustomColors: inferredCustom,
        customBgColor,
        customTextColor,
        shelfColumns,
        fontSize: clampFiniteNumber(saved?.fontSize, 10, 48, DEFAULT_READER_PREFERENCES.fontSize),
        fontWeight: clampFiniteNumber(
            saved?.fontWeight,
            100,
            900,
            DEFAULT_READER_PREFERENCES.fontWeight ?? 400,
        ),
        fontScaleX: clampFiniteNumber(
            saved?.fontScaleX,
            0.5,
            2.0,
            DEFAULT_READER_PREFERENCES.fontScaleX ?? 1,
        ),
        letterSpacing: clampFiniteNumber(
            saved?.letterSpacing,
            -0.2,
            0.8,
            DEFAULT_READER_PREFERENCES.letterSpacing ?? 0,
        ),
        lineHeight: clampFiniteNumber(
            saved?.lineHeight,
            1.0,
            3.5,
            DEFAULT_READER_PREFERENCES.lineHeight,
        ),
        paragraphSpacing: clampFiniteNumber(
            saved?.paragraphSpacing,
            0,
            80,
            DEFAULT_READER_PREFERENCES.paragraphSpacing,
        ),
        textIndent: clampFiniteNumber(
            saved?.textIndent,
            0,
            8,
            DEFAULT_READER_PREFERENCES.textIndent,
        ),
        eyeCareIntensity: clampFiniteNumber(
            saved?.eyeCareIntensity,
            0,
            1,
            DEFAULT_READER_PREFERENCES.eyeCareIntensity ?? 0.32,
        ),
        brightness: clampFiniteNumber(
            saved?.brightness,
            0.05,
            1,
            DEFAULT_READER_PREFERENCES.brightness ?? 1,
        ),
        marginHorizontal: legacyMarginH,
        marginLeft: clampFiniteNumber(saved?.marginLeft, 0, 240, legacyMarginH),
        marginRight: clampFiniteNumber(saved?.marginRight, 0, 240, legacyMarginH),
        marginTop: clampFiniteNumber(
            saved?.marginTop,
            0,
            240,
            DEFAULT_READER_PREFERENCES.marginTop ?? 20,
        ),
        marginBottom: clampFiniteNumber(
            saved?.marginBottom,
            0,
            240,
            DEFAULT_READER_PREFERENCES.marginBottom ?? 24,
        ),
        tapZonesEnabled:
            saved?.tapZonesEnabled ?? DEFAULT_READER_PREFERENCES.tapZonesEnabled,
        tapZoneLeftRatio: tapRatios.left,
        tapZoneRightRatio: tapRatios.right,
        tocAutoClose:
            typeof saved?.tocAutoClose === 'boolean'
                ? saved.tocAutoClose
                : DEFAULT_READER_PREFERENCES.tocAutoClose,
        tocMetaDisplay:
            saved?.tocMetaDisplay && VALID_TOC_META_MODES.has(saved.tocMetaDisplay)
                ? saved.tocMetaDisplay
                : DEFAULT_READER_PREFERENCES.tocMetaDisplay,
        statusBar: {
            ...DEFAULT_READER_PREFERENCES.statusBar,
            ...(rawSb ?? {}),
            enabled: topBar.enabled || bottomBar.enabled,
            position: statusPos,
            topBar,
            bottomBar,
        },
        backgroundImage: {
            enabled: Boolean(saved?.backgroundImage?.enabled && safeWallpaperUrl),
            dataUrl: safeWallpaperUrl,
            blurPx: clampFiniteNumber(
                saved?.backgroundImage?.blurPx,
                0,
                40,
                DEFAULT_READER_PREFERENCES.backgroundImage?.blurPx ?? 6,
            ),
            opacity: clampFiniteNumber(
                saved?.backgroundImage?.opacity,
                0,
                1,
                DEFAULT_READER_PREFERENCES.backgroundImage?.opacity ?? 0.35,
            ),
        },
        toolbarConfig: normalizeToolbarConfig(saved?.toolbarConfig),
    };
}

interface KvEntry<T = unknown> {
    key: string;
    value: T;
}

const SYNCED_BOOK_STATES_KV = 'synced_book_states_v1';

// ── Books & Resources ───────────────────────────────────────────────────────

const MAX_HOT_PAYLOAD_CACHE = 2;
const MAX_HOT_PAYLOAD_ENTRY_BYTES = 16 * 1024 * 1024; // 16 MiB per entry
const MAX_HOT_PAYLOAD_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MiB total budget
const hotPayloadCache = new Map<BookId, { payload: BookPayload; bytes: number }>();
let hotPayloadCacheTotalBytes = 0;
onDbReset(() => {
    hotPayloadCache.clear();
    hotPayloadCacheTotalBytes = 0;
});

function estimatePayloadBytes(payload: BookPayload): number {
    if (payload.format === 'pdf') {
        return payload.pdfBytes?.byteLength ?? 0;
    }
    if (payload.format === 'md') {
        return (payload.markdown?.length ?? 0) * 2;
    }
    if (payload.format === 'txt') {
        let chars = 0;
        for (const ch of payload.txtChapters) {
            chars += ch.title.length;
            for (const p of ch.paragraphs) chars += p.length;
        }
        return chars * 2;
    }
    if (payload.format === 'epub') {
        let chars = 0;
        for (const ch of payload.epubChapters) {
            chars += ch.title.length + ch.html.length;
        }
        return chars * 2;
    }
    return 0;
}

function touchHotPayloadCache(id: BookId, payload: BookPayload): void {
    const existing = hotPayloadCache.get(id);
    if (existing) {
        hotPayloadCacheTotalBytes = Math.max(0, hotPayloadCacheTotalBytes - existing.bytes);
        hotPayloadCache.delete(id);
    }
    const bytes = estimatePayloadBytes(payload);
    // Skip pinning oversized payloads (e.g. >16 MiB PDFs) in JS heap to prevent mobile OOM.
    if (bytes > MAX_HOT_PAYLOAD_ENTRY_BYTES) {
        return;
    }
    hotPayloadCache.set(id, { payload, bytes });
    hotPayloadCacheTotalBytes += bytes;
    while (
        hotPayloadCache.size > MAX_HOT_PAYLOAD_CACHE ||
        hotPayloadCacheTotalBytes > MAX_HOT_PAYLOAD_TOTAL_BYTES
    ) {
        const oldestKey = hotPayloadCache.keys().next().value;
        if (!oldestKey) break;
        const removed = hotPayloadCache.get(oldestKey);
        hotPayloadCache.delete(oldestKey);
        if (removed) {
            hotPayloadCacheTotalBytes = Math.max(0, hotPayloadCacheTotalBytes - removed.bytes);
        }
    }
}

export function evictHotPayloadCache(id: BookId): void {
    const removed = hotPayloadCache.get(id);
    if (removed) {
        hotPayloadCacheTotalBytes = Math.max(0, hotPayloadCacheTotalBytes - removed.bytes);
        hotPayloadCache.delete(id);
    }
}

export function clearHotPayloadCache(): void {
    hotPayloadCache.clear();
    hotPayloadCacheTotalBytes = 0;
}

export async function listBookMetas(): Promise<BookMeta[]> {
    return runTx(STORES.BOOK_META, 'readonly', async s => {
        const list = (await reqToPromise(s[STORES.BOOK_META].getAll())) as BookMeta[];
        return list.sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt));
    });
}

export async function getBookMeta(id: BookId): Promise<BookMeta | undefined> {
    return runTx(STORES.BOOK_META, 'readonly', s =>
        reqToPromise<BookMeta | undefined>(s[STORES.BOOK_META].get(id)),
    );
}

export async function putBookMeta(meta: BookMeta): Promise<void> {
    await runTx(STORES.BOOK_META, 'readwrite', async s => {
        await reqToPromise(s[STORES.BOOK_META].put(meta));
    });
}

export async function patchExistingBook(
    id: BookId,
    change: (current: BookMeta) => BookMeta,
): Promise<BookMeta | undefined> {
    return runTx(STORES.BOOK_META, 'readwrite', async s => {
        const store = s[STORES.BOOK_META];
        const meta = await reqToPromise<BookMeta | undefined>(store.get(id));
        if (!meta) return undefined;
        const next = change(meta);
        await reqToPromise(store.put(next));
        return next;
    });
}

export async function saveBookBundle(
    meta: BookMeta,
    payload: BookPayload,
    resources?: Map<string, { mime: string; blob: Blob }>,
): Promise<void> {
    const names = [STORES.BOOK_META, STORES.BOOK_PAYLOADS, STORES.BOOK_RESOURCES, STORES.KV_SETTINGS];
    await runTx(names, 'readwrite', async s => {
        // Parsing and downloading can outlive a concurrent shelf edit or restore.
        const current = await reqToPromise<BookMeta | undefined>(s[STORES.BOOK_META].get(meta.id));
        const row = await reqToPromise<KvEntry<Record<BookId, StoredBookState>> | undefined>(
            s[STORES.KV_SETTINGS].get(SYNCED_BOOK_STATES_KV),
        );
        const saved = row?.value[meta.id];
        if (current && bookStateTime(current) >= bookStateTime(meta)) {
            meta = {
                ...meta,
                readingStatus: current.readingStatus ?? saved?.reading_status ?? 'unread',
                collectionIds: current.collectionIds ?? saved?.collection_ids ?? [],
                stateUpdatedAt: bookStateTime(current),
                stateDirty: current.stateDirty,
            };
        }
        if (saved && saved.updated_at > bookStateTime(meta)) {
            meta = {
                ...meta,
                readingStatus: saved.reading_status,
                collectionIds: saved.collection_ids,
                stateUpdatedAt: saved.updated_at,
                stateDirty: Boolean(saved.pendingRestore),
            };
        }
        const ops: Array<Promise<unknown>> = [
            reqToPromise(s[STORES.BOOK_META].put(meta)),
            reqToPromise(s[STORES.BOOK_PAYLOADS].put(payload)),
        ];
        if (resources) {
            const resStore = s[STORES.BOOK_RESOURCES];
            const existingKeys = (await reqToPromise(
                resStore.index('by_book').getAllKeys(meta.id),
            )) as IDBValidKey[];
            for (const key of existingKeys) {
                ops.push(reqToPromise(resStore.delete(key)));
            }
            for (const [path, { mime, blob }] of resources.entries()) {
                const record: BookResourceRecord = { bookId: meta.id, path, mime, blob };
                ops.push(reqToPromise(resStore.put(record)));
            }
        }
        await Promise.all(ops);
    });
    touchHotPayloadCache(meta.id, payload);
}

export async function getBookPayload(
    id: BookId,
    options?: { skipCache?: boolean },
): Promise<BookPayload | undefined> {
    const cached = hotPayloadCache.get(id);
    if (cached) {
        if (!options?.skipCache) {
            touchHotPayloadCache(id, cached.payload);
        }
        return cached.payload;
    }
    const payload = await runTx(STORES.BOOK_PAYLOADS, 'readonly', s =>
        reqToPromise<BookPayload | undefined>(s[STORES.BOOK_PAYLOADS].get(id)),
    );
    if (payload && !options?.skipCache) {
        touchHotPayloadCache(id, payload);
    }
    return payload;
}

export async function getBookResourcesForPaths(
    bookId: BookId,
    paths: string[],
): Promise<BookResourceRecord[]> {
    if (!paths.length) return [];
    return runTx(STORES.BOOK_RESOURCES, 'readonly', async s => {
        const resStore = s[STORES.BOOK_RESOURCES];
        const records = await Promise.all(
            paths.map(path => reqToPromise<BookResourceRecord | undefined>(resStore.get([bookId, path]))),
        );
        return records.filter((r): r is BookResourceRecord => Boolean(r));
    });
}

export async function evictLocalBookContent(bookId: BookId): Promise<void> {
    evictHotPayloadCache(bookId);
    await runTx(
        [STORES.BOOK_META, STORES.BOOK_PAYLOADS, STORES.BOOK_RESOURCES],
        'readwrite',
        async s => {
            const resStore = s[STORES.BOOK_RESOURCES];
            const [keys, existing] = await Promise.all([
                reqToPromise(resStore.index('by_book').getAllKeys(bookId)) as Promise<IDBValidKey[]>,
                reqToPromise(s[STORES.BOOK_META].get(bookId)) as Promise<BookMeta | undefined>,
            ]);
            const ops: Array<Promise<unknown>> = [
                reqToPromise(s[STORES.BOOK_PAYLOADS].delete(bookId)),
                ...keys.map(key => reqToPromise(resStore.delete(key))),
            ];
            if (existing) {
                ops.push(
                    reqToPromise(
                        s[STORES.BOOK_META].put({
                            ...existing,
                            hasLocalPayload: false,
                        }),
                    ),
                );
            }
            await Promise.all(ops);
        },
    );
}

export async function deleteLocalBookRecord(bookId: BookId): Promise<void> {
    evictHotPayloadCache(bookId);
    await runTx(
        [STORES.BOOK_META, STORES.BOOK_PAYLOADS, STORES.BOOK_RESOURCES],
        'readwrite',
        async s => {
            const resStore = s[STORES.BOOK_RESOURCES];
            const keys = (await reqToPromise(resStore.index('by_book').getAllKeys(bookId))) as IDBValidKey[];
            await Promise.all([
                reqToPromise(s[STORES.BOOK_META].delete(bookId)),
                reqToPromise(s[STORES.BOOK_PAYLOADS].delete(bookId)),
                ...keys.map(key => reqToPromise(resStore.delete(key))),
            ]);
        },
    );
}

export const ORIGINAL_BOOK_RESOURCE_PATH = '__omnireader_original__';

export async function getOriginalBookBytes(
    bookId: BookId,
): Promise<{ bytes: Uint8Array; filename: string; mime: string } | null> {
    const meta = await getBookMeta(bookId);
    if (!meta || !meta.hasLocalPayload) return null;

    const mimeMap: Record<BookMeta['format'], string> = {
        txt: 'text/plain; charset=utf-8',
        md: 'text/markdown; charset=utf-8',
        epub: 'application/epub+zip',
        pdf: 'application/pdf',
    };

    const rawRecords = await getBookResourcesForPaths(bookId, [ORIGINAL_BOOK_RESOURCE_PATH]);
    if (rawRecords[0]) {
        const buf = await rawRecords[0].blob.arrayBuffer();
        return {
            bytes: new Uint8Array(buf),
            filename: meta.filename,
            mime: rawRecords[0].mime || mimeMap[meta.format],
        };
    }

    const payload = await getBookPayload(bookId, { skipCache: true });
    if (!payload) return null;
    if (payload.format === 'pdf') {
        return {
            bytes: payload.pdfBytes,
            filename: meta.filename,
            mime: mimeMap.pdf,
        };
    }
    if (payload.format === 'md') {
        return {
            bytes: new TextEncoder().encode(payload.markdown),
            filename: meta.filename,
            mime: mimeMap.md,
        };
    }
    if (payload.format === 'txt') {
        const text = payload.txtChapters
            .map(ch =>
                ch.title && payload.txtChapters.length > 1
                    ? `${ch.title}\n\n${ch.paragraphs.join('\n\n')}`
                    : ch.paragraphs.join('\n\n'),
            )
            .join('\n\n');
        return {
            bytes: new TextEncoder().encode(text),
            filename: meta.filename,
            mime: mimeMap.txt,
        };
    }
    return null;
}

export async function updateLocalBookState(
    bookId: BookId,
    patch: {
        readingStatus?: ReadingStatus;
        collectionIds?: string[];
        tags?: string[];
        title?: string;
        author?: string;
        description?: string;
        coverBlob?: Blob;
        onShelf?: boolean;
    },
    fallbackSeed?: Partial<BookMeta> & {
        filename: string;
        contentHash: string;
        format: BookMeta['format'];
        size: number;
    },
): Promise<BookMeta | undefined> {
    return runTx(STORES.BOOK_META, 'readwrite', async s => {
        const existing = (await reqToPromise(s[STORES.BOOK_META].get(bookId))) as BookMeta | undefined;
        const now = Date.now();
        if (!existing && !fallbackSeed) return undefined;
        const base: BookMeta = existing ?? {
            id: bookId,
            contentHash: fallbackSeed!.contentHash,
            filename: fallbackSeed!.filename,
            title: fallbackSeed!.title ?? fallbackSeed!.filename,
            author: fallbackSeed!.author ?? '',
            description: fallbackSeed!.description ?? '',
            format: fallbackSeed!.format,
            size: fallbackSeed!.size,
            pageCount: fallbackSeed!.pageCount,
            hasLocalPayload: false,
            readingStatus: fallbackSeed!.readingStatus ?? 'unread',
            collectionIds: fallbackSeed!.collectionIds ?? [],
            tags: fallbackSeed!.tags ?? [],
            addedAt: fallbackSeed!.addedAt ?? now,
            lastOpenedAt: fallbackSeed!.lastOpenedAt ?? 0,
            updatedAt: now,
            stateDirty: fallbackSeed?.stateDirty ?? false,
            stateUpdatedAt: fallbackSeed?.stateUpdatedAt ?? 0,
        };
        const stateChanged =
            patch.readingStatus !== undefined || patch.collectionIds !== undefined;
        const next: BookMeta = {
            ...base,
            ...patch,
            readingStatus: patch.readingStatus ?? base.readingStatus ?? 'unread',
            collectionIds: patch.collectionIds ?? base.collectionIds ?? [],
            updatedAt: now,
            stateUpdatedAt: stateChanged ? Math.max(now, bookStateTime(base) + 1) : bookStateTime(base),
            stateDirty: base.stateDirty || stateChanged,
        };
        await reqToPromise(s[STORES.BOOK_META].put(next));
        return next;
    });
}

// ── Reading Progress ────────────────────────────────────────────────────────

export async function listReadingProgress(): Promise<ReadingProgressRecord[]> {
    return runTx(STORES.READING_PROGRESS, 'readonly', s =>
        reqToPromise<ReadingProgressRecord[]>(s[STORES.READING_PROGRESS].getAll()),
    );
}

export async function getReadingProgress(bookId: BookId): Promise<ReadingProgressRecord | undefined> {
    return runTx(STORES.READING_PROGRESS, 'readonly', s =>
        reqToPromise<ReadingProgressRecord | undefined>(s[STORES.READING_PROGRESS].get(bookId)),
    );
}

export async function putReadingProgress(record: ReadingProgressRecord): Promise<void> {
    await runTx(STORES.READING_PROGRESS, 'readwrite', async s => {
        await reqToPromise(s[STORES.READING_PROGRESS].put(record));
    });
}

// ── Annotations (Bookmarks + 4-Color Highlights & Notes) ────────────────────

export async function listAllAnnotations(includeDeleted = false): Promise<AnnotationRecord[]> {
    return runTx(STORES.ANNOTATIONS, 'readonly', async s => {
        const rows = (await reqToPromise(s[STORES.ANNOTATIONS].getAll())) as AnnotationRecord[];
        const filtered = includeDeleted ? rows : rows.filter(a => a.deletedAt === null);
        return filtered.sort((a, b) => b.createdAt - a.createdAt);
    });
}

export async function listBookAnnotations(bookId: BookId): Promise<AnnotationRecord[]> {
    return runTx(STORES.ANNOTATIONS, 'readonly', async s => {
        const rows = (await reqToPromise(
            s[STORES.ANNOTATIONS].index('by_book').getAll(bookId),
        )) as AnnotationRecord[];
        return rows.filter(a => a.deletedAt === null).sort((a, b) => b.createdAt - a.createdAt);
    });
}

export async function putAnnotation(record: AnnotationRecord): Promise<void> {
    await runTx(STORES.ANNOTATIONS, 'readwrite', async s => {
        await reqToPromise(s[STORES.ANNOTATIONS].put(record));
    });
}

export async function softDeleteAnnotation(id: string): Promise<AnnotationRecord | undefined> {
    return runTx(STORES.ANNOTATIONS, 'readwrite', async s => {
        const existing = (await reqToPromise(s[STORES.ANNOTATIONS].get(id))) as AnnotationRecord | undefined;
        if (!existing || existing.deletedAt !== null) return existing;
        const now = Date.now();
        const updated: AnnotationRecord = {
            ...existing,
            deletedAt: now,
            updatedAt: now,
            dirty: true,
        };
        await reqToPromise(s[STORES.ANNOTATIONS].put(updated));
        return updated;
    });
}

// ── Collections ─────────────────────────────────────────────────────────────

export async function listCollections(includeDeleted = false): Promise<CollectionRecord[]> {
    return runTx(STORES.COLLECTIONS, 'readonly', async s => {
        const rows = (await reqToPromise(s[STORES.COLLECTIONS].getAll())) as CollectionRecord[];
        const filtered = includeDeleted ? rows : rows.filter(c => c.deletedAt === null);
        return filtered.sort((a, b) => a.sortOrder - b.sortOrder || b.updatedAt - a.updatedAt);
    });
}

export async function putCollection(record: CollectionRecord): Promise<void> {
    await runTx(STORES.COLLECTIONS, 'readwrite', async s => {
        await reqToPromise(s[STORES.COLLECTIONS].put(record));
    });
}

export async function softDeleteCollection(id: string): Promise<void> {
    const now = Date.now();
    await runTx([STORES.COLLECTIONS, STORES.BOOK_META, STORES.KV_SETTINGS], 'readwrite', async s => {
        const existing = (await reqToPromise(s[STORES.COLLECTIONS].get(id))) as CollectionRecord | undefined;
        if (existing && existing.deletedAt === null) {
            await reqToPromise(
                s[STORES.COLLECTIONS].put({
                    ...existing,
                    deletedAt: now,
                    updatedAt: now,
                    dirty: true,
                }),
            );
        }
        const metas = (await reqToPromise(s[STORES.BOOK_META].getAll())) as BookMeta[];
        for (const meta of metas) {
            if (meta.collectionIds.includes(id)) {
                await reqToPromise(
                    s[STORES.BOOK_META].put({
                        ...meta,
                        collectionIds: meta.collectionIds.filter(cid => cid !== id),
                        stateUpdatedAt: Math.max(now, bookStateTime(meta) + 1),
                        updatedAt: now,
                        stateDirty: true,
                    }),
                );
            }
        }
        const syncedRow = (await reqToPromise(
            s[STORES.KV_SETTINGS].get(SYNCED_BOOK_STATES_KV),
        )) as KvEntry<Record<BookId, WireBookState>> | undefined;
        if (syncedRow?.value) {
            const nextMap: Record<BookId, WireBookState> = { ...syncedRow.value };
            let touched = false;
            for (const [bookKey, st] of Object.entries(nextMap)) {
                if (st.collection_ids.includes(id)) {
                    nextMap[bookKey] = {
                        ...st,
                        collection_ids: st.collection_ids.filter(cid => cid !== id),
                        updated_at: now,
                    };
                    touched = true;
                }
            }
            if (touched) {
                await reqToPromise(
                    s[STORES.KV_SETTINGS].put({ key: SYNCED_BOOK_STATES_KV, value: nextMap }),
                );
            }
        }
    });
}

// ── Reading Sessions (Statistics) ───────────────────────────────────────────

export async function listReadingSessions(): Promise<ReadingSessionRecord[]> {
    return runTx(STORES.READING_SESSIONS, 'readonly', async s => {
        const rows = (await reqToPromise(s[STORES.READING_SESSIONS].getAll())) as ReadingSessionRecord[];
        return rows.sort((a, b) => b.endedAt - a.endedAt);
    });
}

export async function addReadingSession(session: ReadingSessionRecord): Promise<void> {
    await addReadingSessions([session]);
}

export async function addReadingSessions(sessions: ReadingSessionRecord[]): Promise<void> {
    await runTx(STORES.READING_SESSIONS, 'readwrite', async s => {
        await Promise.all(sessions.map(session => reqToPromise(s[STORES.READING_SESSIONS].put(session))));
    });
}

// ── Settings KV ─────────────────────────────────────────────────────────────

export async function getKv<T>(key: string): Promise<T | undefined> {
    return runTx(STORES.KV_SETTINGS, 'readonly', async s => {
        const row = (await reqToPromise(s[STORES.KV_SETTINGS].get(key))) as KvEntry<T> | undefined;
        return row?.value;
    });
}

export async function setKv<T>(key: string, value: T): Promise<void> {
    await runTx(STORES.KV_SETTINGS, 'readwrite', async s => {
        await reqToPromise(s[STORES.KV_SETTINGS].put({ key, value }));
    });
}

// A completed request must not recreate a deleted setting or overwrite a newer one.
export async function updateKvIfUnchanged<T extends object>(key: string, expected: T, value: T): Promise<void> {
    await runTx(STORES.KV_SETTINGS, 'readwrite', async s => {
        const store = s[STORES.KV_SETTINGS];
        const row = (await reqToPromise(store.get(key))) as KvEntry<T> | undefined;
        if (!row || JSON.stringify(row.value) !== JSON.stringify(expected)) return;
        await reqToPromise(store.put({ key, value }));
    });
}

export async function deleteKv(key: string): Promise<void> {
    await runTx(STORES.KV_SETTINGS, 'readwrite', async s => {
        await reqToPromise(s[STORES.KV_SETTINGS].delete(key));
    });
}

export async function getPreferences(): Promise<ReaderPreferences> {
    const saved = await getKv<Partial<ReaderPreferences>>('reader_preferences');
    return mergeReaderPreferences(saved);
}

export async function savePreferences(prefs: ReaderPreferences, dirty = true): Promise<void> {
    await setKv('reader_preferences', prefs);
    if (dirty) {
        await setKv('preferences_dirty', true);
    }
}

export async function listImportedFonts(): Promise<ImportedFont[]> {
    return (await getKv<ImportedFont[]>('imported_fonts')) ?? [];
}

export async function saveImportedFonts(fonts: ImportedFont[]): Promise<void> {
    await setKv('imported_fonts', fonts);
}

export async function getSyncedBookStates(): Promise<Record<BookId, StoredBookState>> {
    return (await getKv<Record<BookId, StoredBookState>>(SYNCED_BOOK_STATES_KV)) ?? {};
}

export async function getOrCreateDeviceId(): Promise<string> {
    const existing = await getKv<string>('device_id');
    if (existing) return existing;
    const generated =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? `dev_${crypto.randomUUID()}`
            : `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    await setKv('device_id', generated);
    return generated;
}

export async function getSyncCursor(syncKey: string): Promise<number> {
    return (await getKv<number>(`sync_cursor:${syncKey}`)) ?? 0;
}

export async function setSyncCursor(syncKey: string, seq: number): Promise<void> {
    await setKv(`sync_cursor:${syncKey}`, seq);
}

export async function getCatalogVersion(sourceId: string): Promise<string> {
    return (await getKv<string>(`catalog_version:${sourceId}`)) ?? '';
}

export async function setCatalogVersion(sourceId: string, version: string): Promise<void> {
    await setKv(`catalog_version:${sourceId}`, version);
}

// ── Delta Sync Serialization & Merge (OBLP v1) ──────────────────────────────

export interface DirtySyncKeys {
    collectionIds: string[];
    bookStateIds: string[];
    progressIds: string[];
    annotationIds: string[];
    sessionIds: string[];
    preferencesDirty: boolean;
}

export interface SentSyncTimestamps {
    collections: Record<string, number>;
    bookStates: Record<string, number>;
    progress: Record<string, number>;
    annotations: Record<string, number>;
    sessions: Record<string, number>;
    preferencesUpdatedAt: number;
}

export const EMPTY_DIRTY_KEYS: DirtySyncKeys = {
    collectionIds: [],
    bookStateIds: [],
    progressIds: [],
    annotationIds: [],
    sessionIds: [],
    preferencesDirty: false,
};

export const EMPTY_SENT_TIMESTAMPS: SentSyncTimestamps = {
    collections: {},
    bookStates: {},
    progress: {},
    annotations: {},
    sessions: {},
    preferencesUpdatedAt: 0,
};

export async function collectDirtySyncBatch(): Promise<{
    payload: SyncChangesPayload;
    dirtyKeys: DirtySyncKeys;
    sentSnapshotTimestamps: SentSyncTimestamps;
}> {
    return runTx(
        [
            STORES.COLLECTIONS,
            STORES.BOOK_META,
            STORES.READING_PROGRESS,
            STORES.ANNOTATIONS,
            STORES.READING_SESSIONS,
            STORES.KV_SETTINGS,
        ],
        'readonly',
        async s => {
            const cols = ((await reqToPromise(s[STORES.COLLECTIONS].getAll())) as CollectionRecord[]).filter(
                c => c.dirty,
            );
            const metas = ((await reqToPromise(s[STORES.BOOK_META].getAll())) as BookMeta[]).filter(
                m => m.stateDirty,
            );
            const prog = ((await reqToPromise(
                s[STORES.READING_PROGRESS].getAll(),
            )) as ReadingProgressRecord[]).filter(p => p.dirty);
            const anns = ((await reqToPromise(s[STORES.ANNOTATIONS].getAll())) as AnnotationRecord[]).filter(
                a => a.dirty,
            );
            const sess = ((await reqToPromise(
                s[STORES.READING_SESSIONS].getAll(),
            )) as ReadingSessionRecord[]).filter(r => !r.synced);
            const prefDirtyRow = (await reqToPromise(
                s[STORES.KV_SETTINGS].get('preferences_dirty'),
            )) as KvEntry<boolean> | undefined;
            const prefDirty = Boolean(prefDirtyRow?.value);
            const prefRow = (await reqToPromise(
                s[STORES.KV_SETTINGS].get('reader_preferences'),
            )) as KvEntry<ReaderPreferences> | undefined;

            const payload: SyncChangesPayload = {
                collections: cols.map(c => ({
                    id: c.id,
                    name: c.name,
                    description: c.description,
                    sort_order: c.sortOrder,
                    updated_at: c.updatedAt,
                    deleted_at: c.deletedAt,
                })),
                book_states: metas.map(bookStateForWire),
                reading_progress: prog.map(p => ({
                    book_key: p.bookId,
                    locator: p.locator,
                    percentage: p.locator.percentage,
                    device_id: p.deviceId,
                    device_name: p.deviceName,
                    updated_at: p.updatedAt,
                })),
                annotations: anns.map(a => ({
                    id: a.id,
                    book_key: a.bookId,
                    kind: a.kind,
                    color: a.color,
                    quote: a.quote,
                    note: a.note,
                    locator: a.locator,
                    created_at: a.createdAt,
                    updated_at: a.updatedAt,
                    deleted_at: a.deletedAt,
                })),
                reading_sessions: sess.map(r => ({
                    id: r.id,
                    book_key: r.bookId,
                    date_key: r.dateKey,
                    duration_sec: r.durationSec,
                    started_at: r.startedAt,
                    ended_at: r.endedAt,
                    device_id: r.deviceId,
                })),
                preferences:
                    prefDirty && prefRow?.value
                        ? {
                              preferences: (() => {
                                  const merged = mergeReaderPreferences(prefRow.value);
                                  const { updatedAt: _omitUpdated, ...rest } = merged;
                                  void _omitUpdated;
                                  return {
                                      ...rest,
                                      // Avoid bloating remote JSON sync with multi-hundred-KB inline wallpaper data URLs
                                      backgroundImage: {
                                          ...merged.backgroundImage,
                                          dataUrl:
                                              merged.backgroundImage.dataUrl.length <= 4096
                                                  ? merged.backgroundImage.dataUrl
                                                  : '',
                                      },
                                  };
                              })(),
                              updated_at: prefRow.value.updatedAt || Date.now(),
                          }
                        : undefined,
            };

            const dirtyKeys: DirtySyncKeys = {
                collectionIds: cols.map(c => c.id),
                bookStateIds: metas.map(m => m.id),
                progressIds: prog.map(p => p.bookId),
                annotationIds: anns.map(a => a.id),
                sessionIds: sess.map(r => r.id),
                preferencesDirty: prefDirty,
            };

            const sentSnapshotTimestamps: SentSyncTimestamps = {
                collections: Object.fromEntries(cols.map(c => [c.id, c.updatedAt])),
                bookStates: Object.fromEntries(metas.map(m => [m.id, bookStateTime(m)])),
                progress: Object.fromEntries(prog.map(p => [p.bookId, p.updatedAt])),
                annotations: Object.fromEntries(anns.map(a => [a.id, a.updatedAt])),
                sessions: Object.fromEntries(sess.map(r => [r.id, r.durationSec])),
                preferencesUpdatedAt: payload.preferences?.updated_at ?? 0,
            };

            return { payload, dirtyKeys, sentSnapshotTimestamps };
        },
    );
}

export async function applySyncDelta(
    syncKey: string,
    localDeviceId: string,
    activeBookId: BookId | null,
    response: SyncResponse,
    sentDirtyKeys: DirtySyncKeys = EMPTY_DIRTY_KEYS,
    sentSnapshotTimestamps: SentSyncTimestamps = EMPTY_SENT_TIMESTAMPS,
): Promise<{ remoteProgressOffer?: ReadingProgressRecord }> {
    let remoteProgressOffer: ReadingProgressRecord | undefined;

    await runTx(
        [
            STORES.COLLECTIONS,
            STORES.BOOK_META,
            STORES.READING_PROGRESS,
            STORES.ANNOTATIONS,
            STORES.READING_SESSIONS,
            STORES.KV_SETTINGS,
        ],
        'readwrite',
        async s => {
            // Clear dirty flags only if local entity was not modified again while sync was in-flight
            for (const cid of sentDirtyKeys.collectionIds) {
                const cur = (await reqToPromise(s[STORES.COLLECTIONS].get(cid))) as CollectionRecord | undefined;
                if (cur && cur.updatedAt <= (sentSnapshotTimestamps.collections[cid] ?? Infinity)) {
                    await reqToPromise(s[STORES.COLLECTIONS].put({ ...cur, dirty: false }));
                }
            }
            for (const bid of sentDirtyKeys.progressIds) {
                const cur = (await reqToPromise(s[STORES.READING_PROGRESS].get(bid))) as ReadingProgressRecord | undefined;
                if (cur && cur.updatedAt <= (sentSnapshotTimestamps.progress[bid] ?? Infinity)) {
                    await reqToPromise(s[STORES.READING_PROGRESS].put({ ...cur, dirty: false }));
                }
            }
            for (const aid of sentDirtyKeys.annotationIds) {
                const cur = (await reqToPromise(s[STORES.ANNOTATIONS].get(aid))) as AnnotationRecord | undefined;
                if (cur && cur.updatedAt <= (sentSnapshotTimestamps.annotations[aid] ?? Infinity)) {
                    await reqToPromise(s[STORES.ANNOTATIONS].put({ ...cur, dirty: false }));
                }
            }
            for (const sid of sentDirtyKeys.sessionIds) {
                const cur = (await reqToPromise(s[STORES.READING_SESSIONS].get(sid))) as ReadingSessionRecord | undefined;
                const sentDuration = sentSnapshotTimestamps.sessions[sid] ?? Infinity;
                if (cur && !cur.synced && cur.durationSec <= sentDuration) {
                    await reqToPromise(s[STORES.READING_SESSIONS].put({ ...cur, synced: true }));
                }
            }
            if (sentDirtyKeys.preferencesDirty) {
                const prefRow = (await reqToPromise(
                    s[STORES.KV_SETTINGS].get('reader_preferences'),
                )) as KvEntry<ReaderPreferences> | undefined;
                if (!prefRow || (prefRow.value.updatedAt || 0) <= sentSnapshotTimestamps.preferencesUpdatedAt) {
                    await reqToPromise(s[STORES.KV_SETTINGS].put({ key: 'preferences_dirty', value: false }));
                }
            }

            const deltas = response.deltas;

            // Apply remote delta changes
            for (const remoteCol of deltas.collections ?? []) {
                const cur = (await reqToPromise(s[STORES.COLLECTIONS].get(remoteCol.id))) as CollectionRecord | undefined;
                if (!cur || remoteCol.updated_at >= cur.updatedAt) {
                    await reqToPromise(
                        s[STORES.COLLECTIONS].put({
                            id: remoteCol.id,
                            name: remoteCol.name,
                            description: remoteCol.description,
                            sortOrder: remoteCol.sort_order,
                            updatedAt: remoteCol.updated_at,
                            deletedAt: remoteCol.deleted_at,
                            dirty: false,
                        }),
                    );
                }
            }

            if (sentDirtyKeys.bookStateIds.length || deltas.book_states?.length) {
                const syncedRow = (await reqToPromise(
                    s[STORES.KV_SETTINGS].get(SYNCED_BOOK_STATES_KV),
                )) as KvEntry<Record<BookId, WireBookState>> | undefined;
                const syncedMap: Record<BookId, StoredBookState> = { ...(syncedRow?.value ?? {}) };

                // Successful writes may have no delta echo. Remember the accepted state
                // for re-imports, without clearing a newer edit made during the request.
                for (const bid of sentDirtyKeys.bookStateIds) {
                    const cur = await reqToPromise<BookMeta | undefined>(s[STORES.BOOK_META].get(bid));
                    if (!cur || bookStateTime(cur) !== sentSnapshotTimestamps.bookStates[bid]) continue;
                    const accepted = bookStateForWire(cur);
                    if (!syncedMap[bid] || accepted.updated_at >= syncedMap[bid].updated_at) {
                        syncedMap[bid] = accepted;
                    }
                    await reqToPromise(s[STORES.BOOK_META].put({
                        ...cur, stateDirty: false, stateUpdatedAt: accepted.updated_at,
                    }));
                }

                for (const remoteState of deltas.book_states ?? []) {
                    const prevSynced = syncedMap[remoteState.book_key];
                    if (prevSynced && remoteState.updated_at < prevSynced.updated_at) continue;
                    syncedMap[remoteState.book_key] = remoteState;
                    const cur = (await reqToPromise(
                        s[STORES.BOOK_META].get(remoteState.book_key),
                    )) as BookMeta | undefined;
                    if (cur && remoteState.updated_at >= bookStateTime(cur)) {
                        await reqToPromise(
                            s[STORES.BOOK_META].put({
                                ...cur,
                                readingStatus: remoteState.reading_status,
                                collectionIds: remoteState.collection_ids,
                                updatedAt: Math.max(cur.updatedAt, remoteState.updated_at),
                                stateUpdatedAt: remoteState.updated_at,
                                stateDirty: false,
                            }),
                        );
                    }
                }

                await reqToPromise(
                    s[STORES.KV_SETTINGS].put({
                        key: SYNCED_BOOK_STATES_KV,
                        value: syncedMap,
                    }),
                );
            }

            for (const remoteProg of deltas.reading_progress ?? []) {
                const cur = (await reqToPromise(
                    s[STORES.READING_PROGRESS].get(remoteProg.book_key),
                )) as ReadingProgressRecord | undefined;
                const nextRecord: ReadingProgressRecord = {
                    bookId: remoteProg.book_key,
                    locator: remoteProg.locator,
                    deviceId: remoteProg.device_id,
                    deviceName: remoteProg.device_name,
                    updatedAt: remoteProg.updated_at,
                    dirty: false,
                };
                if (
                    activeBookId === remoteProg.book_key &&
                    remoteProg.device_id !== localDeviceId &&
                    (!cur || remoteProg.updated_at > cur.updatedAt)
                ) {
                    remoteProgressOffer = nextRecord;
                }
                if (!cur || remoteProg.updated_at >= cur.updatedAt) {
                    await reqToPromise(s[STORES.READING_PROGRESS].put(nextRecord));
                }
            }

            for (const remoteAnn of deltas.annotations ?? []) {
                const cur = (await reqToPromise(s[STORES.ANNOTATIONS].get(remoteAnn.id))) as AnnotationRecord | undefined;
                if (!cur || remoteAnn.updated_at >= cur.updatedAt) {
                    await reqToPromise(
                        s[STORES.ANNOTATIONS].put({
                            id: remoteAnn.id,
                            bookId: remoteAnn.book_key,
                            kind: remoteAnn.kind,
                            color: remoteAnn.color,
                            quote: remoteAnn.quote,
                            note: remoteAnn.note,
                            locator: remoteAnn.locator,
                            createdAt: remoteAnn.created_at,
                            updatedAt: remoteAnn.updated_at,
                            deletedAt: remoteAnn.deleted_at,
                            dirty: false,
                        }),
                    );
                }
            }

            // Reading sessions merge idempotently by id using max(duration_sec) and max(ended_at)
            for (const remoteSess of deltas.reading_sessions ?? []) {
                const cur = (await reqToPromise(
                    s[STORES.READING_SESSIONS].get(remoteSess.id),
                )) as ReadingSessionRecord | undefined;
                if (!cur) {
                    await reqToPromise(
                        s[STORES.READING_SESSIONS].put({
                            id: remoteSess.id,
                            bookId: remoteSess.book_key,
                            dateKey: remoteSess.date_key,
                            durationSec: remoteSess.duration_sec,
                            startedAt: remoteSess.started_at,
                            endedAt: remoteSess.ended_at,
                            deviceId: remoteSess.device_id,
                            synced: true,
                        }),
                    );
                } else {
                    const mergedDuration = Math.max(cur.durationSec, remoteSess.duration_sec);
                    const mergedEndedAt = Math.max(cur.endedAt, remoteSess.ended_at);
                    const mergedStartedAt = Math.min(cur.startedAt, remoteSess.started_at);
                    const stillNeedsUpload = cur.durationSec > remoteSess.duration_sec;
                    await reqToPromise(
                        s[STORES.READING_SESSIONS].put({
                            ...cur,
                            durationSec: mergedDuration,
                            startedAt: mergedStartedAt,
                            endedAt: mergedEndedAt,
                            synced: cur.synced && !stillNeedsUpload ? true : !stillNeedsUpload,
                        }),
                    );
                }
            }

            if (deltas.preferences) {
                const prefRow = (await reqToPromise(
                    s[STORES.KV_SETTINGS].get('reader_preferences'),
                )) as KvEntry<ReaderPreferences> | undefined;
                const localUpdatedAt = prefRow?.value?.updatedAt ?? 0;
                if (deltas.preferences.updated_at > localUpdatedAt) {
                    const incoming = deltas.preferences.preferences;
                    const localBg = prefRow?.value?.backgroundImage;
                    const incomingBg = incoming?.backgroundImage;
                    const preservedBg =
                        incomingBg &&
                        !incomingBg.dataUrl &&
                        incomingBg.enabled !== false &&
                        localBg?.dataUrl
                            ? { ...incomingBg, dataUrl: localBg.dataUrl }
                            : incomingBg;
                    await reqToPromise(
                        s[STORES.KV_SETTINGS].put({
                            key: 'reader_preferences',
                            value: mergeReaderPreferences({
                                ...incoming,
                                ...(preservedBg ? { backgroundImage: preservedBg } : {}),
                                updatedAt: deltas.preferences.updated_at,
                            }),
                        }),
                    );
                    await reqToPromise(
                        s[STORES.KV_SETTINGS].put({ key: 'preferences_dirty', value: false }),
                    );
                }
            }

            await reqToPromise(
                s[STORES.KV_SETTINGS].put({
                    key: `sync_cursor:${syncKey}`,
                    value: response.head_seq,
                }),
            );
        },
    );

    return { remoteProgressOffer };
}

export async function countPendingSyncItems(): Promise<number> {
    const batch = await collectDirtySyncBatch();
    return (
        batch.dirtyKeys.collectionIds.length +
        batch.dirtyKeys.bookStateIds.length +
        batch.dirtyKeys.progressIds.length +
        batch.dirtyKeys.annotationIds.length +
        batch.dirtyKeys.sessionIds.length +
        (batch.dirtyKeys.preferencesDirty ? 1 : 0)
    );
}

// ── Storage Cache Inspection & Eviction ─────────────────────────────────────

export interface LocalStorageSummary {
    totalLocalBooks: number;
    cachedPayloadBooks: number;
    cachedBytes: number;
    evictableCloudBooks: number;
    evictableCloudBytes: number;
    quotaUsageBytes: number | null;
    quotaLimitBytes: number | null;
}

export async function getLocalStorageSummary(
    remoteBookIds: Set<string>,
): Promise<LocalStorageSummary> {
    const metas = await listBookMetas();
    let cachedPayloadBooks = 0;
    let cachedBytes = 0;
    let evictableCloudBooks = 0;
    let evictableCloudBytes = 0;

    for (const meta of metas) {
        if (!meta.hasLocalPayload) continue;
        const size = Number.isFinite(meta.size) && meta.size > 0 ? meta.size : 0;
        cachedPayloadBooks++;
        cachedBytes += size;
        if (remoteBookIds.has(meta.id)) {
            evictableCloudBooks++;
            evictableCloudBytes += size;
        }
    }

    let quotaUsageBytes: number | null = null;
    let quotaLimitBytes: number | null = null;
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
        try {
            const est = await navigator.storage.estimate();
            quotaUsageBytes = typeof est.usage === 'number' ? est.usage : null;
            quotaLimitBytes = typeof est.quota === 'number' ? est.quota : null;
        } catch {
            // Ignore unsupported storage estimate API
        }
    }

    return {
        totalLocalBooks: metas.length,
        cachedPayloadBooks,
        cachedBytes,
        evictableCloudBooks,
        evictableCloudBytes,
        quotaUsageBytes,
        quotaLimitBytes,
    };
}

export async function evictSyncedCloudCaches(
    remoteBookIds: Set<string>,
): Promise<{ evictedCount: number; freedBytes: number }> {
    const metas = await listBookMetas();
    let evictedCount = 0;
    let freedBytes = 0;

    for (const meta of metas) {
        if (!meta.hasLocalPayload || !remoteBookIds.has(meta.id)) continue;
        await evictLocalBookContent(meta.id);
        evictedCount++;
        freedBytes += Number.isFinite(meta.size) && meta.size > 0 ? meta.size : 0;
    }

    return { evictedCount, freedBytes };
}
