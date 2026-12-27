import { isNearbyBookmark } from '../utils/bookmarks.ts';
import { bookStateForWire, bookStateTime, type StoredBookState } from './bookState.ts';
import { onDbReset, reqToPromise, runTx, STORES } from './db.ts';
import {
    DEFAULT_TAP_ZONE_LEFT_RATIO,
    DEFAULT_TAP_ZONE_RIGHT_RATIO,
    normalizeTapZoneRatios,
} from '../utils/readerGestures.ts';
import {
    DEFAULT_READER_TOOLBAR_CONFIG,
    READER_THEME_ORDER,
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

const WALLPAPER_ASSET_ID = 'wallpaper:current';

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

function validPreferenceField([name, value]: [string, unknown]): boolean {
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') return false;
    if (!Object.hasOwn(DEFAULT_READER_PREFERENCES, name)) return true;
    const expected = DEFAULT_READER_PREFERENCES[name as keyof ReaderPreferences];
    if (typeof value !== typeof expected || value === null || Array.isArray(value)) return false;
    if (typeof value === 'number' && !Number.isFinite(value)) return false;
    return true;
}

export function validPreferenceSnapshot(value: unknown): value is Partial<ReaderPreferences> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        Object.entries(value).every(validPreferenceField);
}

export function hasPreferenceValues(value: unknown): value is Partial<ReaderPreferences> {
    return validPreferenceSnapshot(value) && Object.keys(value).some(name =>
        name !== 'updatedAt' && Object.hasOwn(DEFAULT_READER_PREFERENCES, name),
    );
}

export function mergeReaderPreferences(
    saved?: Partial<ReaderPreferences> | null,
): ReaderPreferences {
    // Older clients may already have persisted malformed values. Retain each usable setting.
    if (saved && !validPreferenceSnapshot(saved)) {
        saved = Object.fromEntries(Object.entries(saved).filter(validPreferenceField));
    }
    const legacyMarginH = clampFiniteNumber(
        saved?.marginHorizontal,
        0,
        240,
        DEFAULT_READER_PREFERENCES.marginHorizontal,
    );
    const workspaceTheme = saved?.theme && ['light', 'dark', 'sepia'].includes(saved.theme)
        ? saved.theme : undefined;
    const readerTheme = saved?.readerTheme && READER_THEME_ORDER.includes(saved.readerTheme)
        ? saved.readerTheme
        : mapWorkspaceThemeToDefaultPreset(workspaceTheme ?? DEFAULT_READER_PREFERENCES.theme);
    const theme = workspaceTheme ?? mapPresetToWorkspaceTheme(readerTheme);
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
    const safeWallpaperAssetId =
        saved?.backgroundImage?.assetId === WALLPAPER_ASSET_ID ? WALLPAPER_ASSET_ID : undefined;
    return {
        ...DEFAULT_READER_PREFERENCES,
        ...(saved ?? {}),
        theme,
        readerTheme,
        locale: saved?.locale === 'en' ? 'en' : DEFAULT_READER_PREFERENCES.locale,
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
            enabled: Boolean(
                saved?.backgroundImage?.enabled && (safeWallpaperUrl || safeWallpaperAssetId),
            ),
            dataUrl: safeWallpaperUrl,
            ...(safeWallpaperAssetId ? { assetId: safeWallpaperAssetId } : {}),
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

export interface BookCoverRecord {
    bookId: BookId;
    blob: Blob;
    updatedAt: number;
}

export interface BinaryAssetRecord {
    id: string;
    mime: string;
    blob: Blob;
    updatedAt: number;
}

const fontBlobUrlCache = new Map<string, string>();

onDbReset(() => {
    for (const url of fontBlobUrlCache.values()) {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(url);
        }
    }
    fontBlobUrlCache.clear();
});

export function withDirtyFlag<T extends { dirty: boolean }>(record: T): T & { dirtyFlag?: 1 } {
    const out = { ...record } as T & { dirtyFlag?: 1 };
    if (record.dirty) {
        out.dirtyFlag = 1;
    } else {
        delete out.dirtyFlag;
    }
    return out;
}

export function withStateDirtyFlag<T extends { stateDirty: boolean }>(
    record: T,
): T & { stateDirtyFlag?: 1 } {
    const out = { ...record } as T & { stateDirtyFlag?: 1 };
    if (record.stateDirty) {
        out.stateDirtyFlag = 1;
    } else {
        delete out.stateDirtyFlag;
    }
    return out;
}

export function withUnsyncedFlag<T extends { synced: boolean }>(
    record: T,
): T & { unsyncedFlag?: 1 } {
    const out = { ...record } as T & { unsyncedFlag?: 1 };
    if (!record.synced) {
        out.unsyncedFlag = 1;
    } else {
        delete out.unsyncedFlag;
    }
    return out;
}

function stripCoverForMetaStore(meta: BookMeta): {
    lightMeta: BookMeta & { stateDirtyFlag?: 1 };
    coverBlob: Blob | undefined;
    explicitClearCover: boolean;
} {
    const explicitClearCover =
        Object.prototype.hasOwnProperty.call(meta, 'coverBlob') && meta.coverBlob === undefined;
    const coverBlob = meta.coverBlob instanceof Blob ? meta.coverBlob : undefined;
    const rest = { ...meta };
    delete rest.coverBlob;
    if (coverBlob) {
        rest.hasLocalCover = true;
    } else if (explicitClearCover) {
        rest.hasLocalCover = false;
    }
    return {
        lightMeta: withStateDirtyFlag(rest),
        coverBlob,
        explicitClearCover,
    };
}

export function dataUrlToBlob(dataUrl: string): { blob: Blob; mime: string } | null {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
    const match = dataUrl.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
    if (!match) return null;
    const mime = match[1].trim().toLowerCase();
    const b64 = match[2].replace(/\s+/g, '');
    try {
        let bytes: Uint8Array;
        if (typeof Buffer !== 'undefined') {
            const buf = Buffer.from(b64, 'base64');
            bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        } else {
            const binary = atob(b64);
            bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }
        }
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return { blob: new Blob([copy], { type: mime }), mime };
    } catch {
        return null;
    }
}

export async function blobToDataUrl(blob: Blob, fallbackMime = 'application/octet-stream'): Promise<string> {
    const mime = blob.type || fallbackMime;
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (typeof Buffer !== 'undefined') {
        const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
        return `data:${mime};base64,${b64}`;
    }
    const chunk = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.byteLength, i + chunk)));
    }
    return `data:${mime};base64,${btoa(binary)}`;
}

function getOrCreateFontBlobUrl(assetId: string, blob: Blob): string | undefined {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return undefined;
    }
    const existing = fontBlobUrlCache.get(assetId);
    if (existing) return existing;
    const url = URL.createObjectURL(blob);
    fontBlobUrlCache.set(assetId, url);
    return url;
}

export async function getBookCoverBlob(bookId: BookId): Promise<Blob | undefined> {
    return runTx(STORES.BOOK_COVERS, 'readonly', async s => {
        const row = (await reqToPromise(s[STORES.BOOK_COVERS].get(bookId))) as
            | BookCoverRecord
            | undefined;
        return row?.blob;
    });
}

export async function putBookCoverBlob(bookId: BookId, blob: Blob): Promise<void> {
    await runTx(STORES.BOOK_COVERS, 'readwrite', async s => {
        await reqToPromise(
            s[STORES.BOOK_COVERS].put({
                bookId,
                blob,
                updatedAt: Date.now(),
            } satisfies BookCoverRecord),
        );
    });
}

export async function deleteBookCoverBlob(bookId: BookId): Promise<void> {
    await runTx(STORES.BOOK_COVERS, 'readwrite', async s => {
        await reqToPromise(s[STORES.BOOK_COVERS].delete(bookId));
    });
}

export async function listBookMetas(): Promise<BookMeta[]> {
    return runTx(STORES.BOOK_META, 'readonly', async s => {
        const list = (await reqToPromise(s[STORES.BOOK_META].getAll())) as BookMeta[];
        return list.sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt));
    });
}

export async function loadLocalLibrarySnapshot(): Promise<{
    localMetas: BookMeta[];
    progressList: ReadingProgressRecord[];
    collections: CollectionRecord[];
    syncedBookStates: Record<BookId, StoredBookState>;
}> {
    return runTx(
        [STORES.BOOK_META, STORES.READING_PROGRESS, STORES.COLLECTIONS, STORES.KV_SETTINGS],
        'readonly',
        async s => {
            const [metasRaw, progressList, collectionsRaw, syncedRow] = await Promise.all([
                reqToPromise<BookMeta[]>(s[STORES.BOOK_META].getAll()),
                reqToPromise<ReadingProgressRecord[]>(s[STORES.READING_PROGRESS].getAll()),
                reqToPromise<CollectionRecord[]>(s[STORES.COLLECTIONS].getAll()),
                reqToPromise<KvEntry<Record<BookId, StoredBookState>> | undefined>(
                    s[STORES.KV_SETTINGS].get(SYNCED_BOOK_STATES_KV),
                ),
            ]);
            const localMetas = metasRaw.sort(
                (a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt),
            );
            const collections = collectionsRaw
                .filter(c => c.deletedAt === null)
                .sort((a, b) => a.sortOrder - b.sortOrder || b.updatedAt - a.updatedAt);
            return {
                localMetas,
                progressList,
                collections,
                syncedBookStates: syncedRow?.value ?? {},
            };
        },
    );
}

export async function getBookMeta(id: BookId): Promise<BookMeta | undefined> {
    return runTx(STORES.BOOK_META, 'readonly', s =>
        reqToPromise<BookMeta | undefined>(s[STORES.BOOK_META].get(id)),
    );
}

export async function putBookMeta(meta: BookMeta): Promise<void> {
    const { lightMeta, coverBlob, explicitClearCover } = stripCoverForMetaStore(meta);
    await runTx([STORES.BOOK_META, STORES.BOOK_COVERS], 'readwrite', async s => {
        const ops: Array<Promise<unknown>> = [reqToPromise(s[STORES.BOOK_META].put(lightMeta))];
        if (coverBlob) {
            ops.push(
                reqToPromise(
                    s[STORES.BOOK_COVERS].put({
                        bookId: meta.id,
                        blob: coverBlob,
                        updatedAt: Date.now(),
                    } satisfies BookCoverRecord),
                ),
            );
        } else if (explicitClearCover) {
            ops.push(reqToPromise(s[STORES.BOOK_COVERS].delete(meta.id)));
        }
        await Promise.all(ops);
    });
}

export async function patchExistingBook(
    id: BookId,
    change: (current: BookMeta) => BookMeta,
): Promise<BookMeta | undefined> {
    return runTx([STORES.BOOK_META, STORES.BOOK_COVERS], 'readwrite', async s => {
        const store = s[STORES.BOOK_META];
        const meta = await reqToPromise<BookMeta | undefined>(store.get(id));
        if (!meta) return undefined;
        const nextRaw = change(meta);
        const { lightMeta, coverBlob, explicitClearCover } = stripCoverForMetaStore(nextRaw);
        const ops: Array<Promise<unknown>> = [reqToPromise(store.put(lightMeta))];
        if (coverBlob) {
            ops.push(
                reqToPromise(
                    s[STORES.BOOK_COVERS].put({
                        bookId: id,
                        blob: coverBlob,
                        updatedAt: Date.now(),
                    } satisfies BookCoverRecord),
                ),
            );
        } else if (explicitClearCover) {
            ops.push(reqToPromise(s[STORES.BOOK_COVERS].delete(id)));
        }
        await Promise.all(ops);
        return lightMeta;
    });
}

export async function saveBookBundle(
    meta: BookMeta,
    payload: BookPayload,
    resources?: Map<string, { mime: string; blob: Blob }>,
    sourceRevision?: string | null,
): Promise<void> {
    const names = [
        STORES.BOOK_META,
        STORES.BOOK_COVERS,
        STORES.BOOK_PAYLOADS,
        STORES.BOOK_RESOURCES,
        STORES.KV_SETTINGS,
    ];
    await runTx(names, 'readwrite', async s => {
        if (sourceRevision !== undefined) await assertSourceRevision(sourceRevision, s[STORES.KV_SETTINGS]);
        // Parsing and downloading can outlive a concurrent shelf edit or restore.
        const current = await reqToPromise<BookMeta | undefined>(s[STORES.BOOK_META].get(meta.id));
        const row = await reqToPromise<KvEntry<Record<BookId, StoredBookState>> | undefined>(
            s[STORES.KV_SETTINGS].get(SYNCED_BOOK_STATES_KV),
        );
        const saved = row?.value[meta.id];
        if (current && bookStateTime(current) >= bookStateTime(meta)) {
            meta = {
                ...meta,
                hasLocalCover: meta.hasLocalCover ?? current.hasLocalCover,
                readingStatus: current.readingStatus ?? saved?.reading_status ?? 'unread',
                collectionIds: current.collectionIds ?? saved?.collection_ids ?? [],
                stateUpdatedAt: bookStateTime(current),
                stateDirty: current.stateDirty,
            };
        } else if (current?.hasLocalCover && meta.hasLocalCover === undefined && !(meta.coverBlob instanceof Blob)) {
            meta = {
                ...meta,
                hasLocalCover: true,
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
        const { lightMeta, coverBlob } = stripCoverForMetaStore(meta);
        const ops: Array<Promise<unknown>> = [
            reqToPromise(s[STORES.BOOK_META].put(lightMeta)),
            reqToPromise(s[STORES.BOOK_PAYLOADS].put(payload)),
        ];
        if (coverBlob) {
            ops.push(
                reqToPromise(
                    s[STORES.BOOK_COVERS].put({
                        bookId: meta.id,
                        blob: coverBlob,
                        updatedAt: Date.now(),
                    } satisfies BookCoverRecord),
                ),
            );
        }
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
                        s[STORES.BOOK_META].put(
                            withStateDirtyFlag({
                                ...existing,
                                hasLocalPayload: false,
                            }),
                        ),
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
        [STORES.BOOK_META, STORES.BOOK_COVERS, STORES.BOOK_PAYLOADS, STORES.BOOK_RESOURCES],
        'readwrite',
        async s => {
            const resStore = s[STORES.BOOK_RESOURCES];
            const keys = (await reqToPromise(resStore.index('by_book').getAllKeys(bookId))) as IDBValidKey[];
            await Promise.all([
                reqToPromise(s[STORES.BOOK_META].delete(bookId)),
                reqToPromise(s[STORES.BOOK_COVERS].delete(bookId)),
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
    return runTx([STORES.BOOK_META, STORES.BOOK_COVERS], 'readwrite', async s => {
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
        const nextRaw: BookMeta = {
            ...base,
            ...patch,
            readingStatus: patch.readingStatus ?? base.readingStatus ?? 'unread',
            collectionIds: patch.collectionIds ?? base.collectionIds ?? [],
            updatedAt: now,
            stateUpdatedAt: stateChanged ? Math.max(now, bookStateTime(base) + 1) : bookStateTime(base),
            stateDirty: base.stateDirty || stateChanged,
        };
        const { lightMeta, coverBlob, explicitClearCover } = stripCoverForMetaStore(nextRaw);
        const ops: Array<Promise<unknown>> = [reqToPromise(s[STORES.BOOK_META].put(lightMeta))];
        if (coverBlob) {
            ops.push(
                reqToPromise(
                    s[STORES.BOOK_COVERS].put({
                        bookId,
                        blob: coverBlob,
                        updatedAt: now,
                    } satisfies BookCoverRecord),
                ),
            );
        } else if (explicitClearCover) {
            ops.push(reqToPromise(s[STORES.BOOK_COVERS].delete(bookId)));
        }
        await Promise.all(ops);
        return lightMeta;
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
        const store = s[STORES.READING_PROGRESS];
        const current = record.dirty
            ? await reqToPromise<ReadingProgressRecord | undefined>(store.get(record.bookId)) : undefined;
        const updatedAt = current ? Math.max(record.updatedAt, current.updatedAt + 1) : record.updatedAt;
        await reqToPromise(store.put(withDirtyFlag({ ...record, updatedAt })));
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
        await reqToPromise(s[STORES.ANNOTATIONS].put(withDirtyFlag(record)));
    });
}

function changedAnnotation(record: AnnotationRecord, deleted: boolean): AnnotationRecord {
    const now = Math.max(Date.now(), record.updatedAt + 1);
    return { ...record, updatedAt: now, deletedAt: deleted ? now : null, dirty: true };
}

export async function editAnnotation(
    id: string,
    patch: Partial<Pick<AnnotationRecord, 'color' | 'note'>>,
): Promise<AnnotationRecord | undefined> {
    return runTx(STORES.ANNOTATIONS, 'readwrite', async s => {
        const store = s[STORES.ANNOTATIONS];
        const current = await reqToPromise<AnnotationRecord | undefined>(store.get(id));
        if (!current || current.deletedAt !== null) return;
        const updated = changedAnnotation(current, false);
        if (patch.color !== undefined) updated.color = patch.color;
        if (patch.note !== undefined) updated.note = patch.note.trim();
        await reqToPromise(store.put(withDirtyFlag(updated)));
        return updated;
    });
}

export async function softDeleteAnnotation(id: string): Promise<AnnotationRecord | undefined> {
    return runTx(STORES.ANNOTATIONS, 'readwrite', async s => {
        const store = s[STORES.ANNOTATIONS];
        const current = await reqToPromise<AnnotationRecord | undefined>(store.get(id));
        if (!current || current.deletedAt !== null) return;
        const deleted = changedAnnotation(current, true);
        await reqToPromise(store.put(withDirtyFlag(deleted)));
        return deleted;
    });
}

async function findBookmark(store: IDBObjectStore, target: AnnotationRecord) {
    const rows = await reqToPromise<AnnotationRecord[]>(store.index('by_book').getAll(target.bookId));
    return rows.find(row => isNearbyBookmark(row, target.locator));
}

export async function toggleStoredBookmark(bookmark: AnnotationRecord): Promise<AnnotationRecord> {
    // Resolve the target in the same transaction as the change, including across tabs.
    return runTx(STORES.ANNOTATIONS, 'readwrite', async s => {
        const store = s[STORES.ANNOTATIONS];
        const current = await findBookmark(store, bookmark);
        const next = current ? changedAnnotation(current, true) : bookmark;
        await reqToPromise(store.put(withDirtyFlag(next)));
        return next;
    });
}

export async function restoreDeletedAnnotation(deleted: AnnotationRecord): Promise<AnnotationRecord | undefined> {
    return runTx(STORES.ANNOTATIONS, 'readwrite', async s => {
        const store = s[STORES.ANNOTATIONS];
        const current = await reqToPromise<AnnotationRecord | undefined>(store.get(deleted.id));
        if (
            !current || current.bookId !== deleted.bookId || current.deletedAt === null ||
            current.deletedAt !== deleted.deletedAt || current.updatedAt !== deleted.updatedAt
        ) return;
        if (current.kind === 'bookmark' && await findBookmark(store, current)) return;
        const restored = changedAnnotation(current, false);
        await reqToPromise(store.put(withDirtyFlag(restored)));
        return restored;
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
        const store = s[STORES.COLLECTIONS];
        const current = record.dirty
            ? await reqToPromise<CollectionRecord | undefined>(store.get(record.id)) : undefined;
        const updatedAt = current ? Math.max(record.updatedAt, current.updatedAt + 1) : record.updatedAt;
        await reqToPromise(store.put(withDirtyFlag({ ...record, updatedAt })));
    });
}

export async function softDeleteCollection(id: string): Promise<void> {
    const now = Date.now();
    await runTx([STORES.COLLECTIONS, STORES.BOOK_META, STORES.KV_SETTINGS], 'readwrite', async s => {
        const existing = (await reqToPromise(s[STORES.COLLECTIONS].get(id))) as CollectionRecord | undefined;
        if (existing && existing.deletedAt === null) {
            const timestamp = Math.max(now, existing.updatedAt + 1);
            await reqToPromise(
                s[STORES.COLLECTIONS].put(
                    withDirtyFlag({
                        ...existing,
                        deletedAt: timestamp,
                        updatedAt: timestamp,
                        dirty: true,
                    }),
                ),
            );
        }
        const metas = (await reqToPromise(s[STORES.BOOK_META].getAll())) as BookMeta[];
        for (const meta of metas) {
            if (meta.collectionIds.includes(id)) {
                await reqToPromise(
                    s[STORES.BOOK_META].put(
                        withStateDirtyFlag({
                            ...meta,
                            collectionIds: meta.collectionIds.filter(cid => cid !== id),
                            stateUpdatedAt: Math.max(now, bookStateTime(meta) + 1),
                            updatedAt: now,
                            stateDirty: true,
                        }),
                    ),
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
                        updated_at: Math.max(now, st.updated_at + 1),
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
        await Promise.all(
            sessions.map(session => reqToPromise(s[STORES.READING_SESSIONS].put(withUnsyncedFlag(session)))),
        );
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

async function hydratePrefsWithWallpaperAsset(
    saved: Partial<ReaderPreferences> | undefined,
    wallpaperAsset: BinaryAssetRecord | undefined,
): Promise<ReaderPreferences> {
    const merged = mergeReaderPreferences(saved);
    if (!merged.backgroundImage.dataUrl && merged.backgroundImage.assetId && wallpaperAsset?.blob) {
        const dataUrl = await blobToDataUrl(wallpaperAsset.blob, wallpaperAsset.mime);
        return {
            ...merged,
            backgroundImage: {
                ...merged.backgroundImage,
                dataUrl,
                assetId: WALLPAPER_ASSET_ID,
            },
        };
    }
    if (!merged.backgroundImage.dataUrl && merged.backgroundImage.assetId && !wallpaperAsset?.blob) {
        const bgRest = { ...merged.backgroundImage };
        delete bgRest.assetId;
        return {
            ...merged,
            backgroundImage: {
                ...bgRest,
                enabled: false,
            },
        };
    }
    return merged;
}

async function hydrateFontsWithAssets(
    rawFonts: ImportedFont[],
    assetsById: Map<string, BinaryAssetRecord>,
): Promise<ImportedFont[]> {
    const out: ImportedFont[] = [];
    for (const font of rawFonts) {
        const assetKey = font.assetId ?? `font:${font.id}`;
        const asset = assetsById.get(assetKey);
        if (asset?.blob) {
            const blobUrl = getOrCreateFontBlobUrl(assetKey, asset.blob);
            const dataUrl =
                font.dataUrl || (blobUrl ? '' : await blobToDataUrl(asset.blob, font.mime));
            out.push({ ...font, assetId: assetKey, blobUrl, dataUrl });
        } else {
            out.push(font);
        }
    }
    return out;
}

export async function getPreferences(): Promise<ReaderPreferences> {
    const { saved, wallpaper } = await runTx(
        [STORES.KV_SETTINGS, STORES.ASSETS],
        'readonly',
        async s => {
            const [prefRow, wpRow] = await Promise.all([
                reqToPromise<KvEntry<Partial<ReaderPreferences>> | undefined>(
                    s[STORES.KV_SETTINGS].get('reader_preferences'),
                ),
                reqToPromise<BinaryAssetRecord | undefined>(s[STORES.ASSETS].get(WALLPAPER_ASSET_ID)),
            ]);
            return { saved: prefRow?.value, wallpaper: wpRow };
        },
    );
    return hydratePrefsWithWallpaperAsset(saved, wallpaper);
}

export async function savePreferences(prefs: ReaderPreferences, dirty = true): Promise<void> {
    const bgDataUrl = sanitizeWallpaperDataUrl(prefs.backgroundImage?.dataUrl);
    const shouldOffload = bgDataUrl.startsWith('data:image/');
    const converted = shouldOffload ? dataUrlToBlob(bgDataUrl) : null;
    const clearWallpaper = !converted && !bgDataUrl && !prefs.backgroundImage?.assetId;
    const storedPrefs: ReaderPreferences = converted
        ? {
              ...prefs,
              backgroundImage: {
                  ...prefs.backgroundImage,
                  dataUrl: '',
                  assetId: WALLPAPER_ASSET_ID,
              },
          }
        : clearWallpaper
          ? {
                ...prefs,
                backgroundImage: {
                    ...prefs.backgroundImage,
                    enabled: false,
                    dataUrl: '',
                    assetId: undefined,
                },
            }
          : prefs;
    if (clearWallpaper && storedPrefs.backgroundImage) {
        delete storedPrefs.backgroundImage.assetId;
    }

    await runTx([STORES.KV_SETTINGS, STORES.ASSETS], 'readwrite', async s => {
        const store = s[STORES.KV_SETTINGS];
        const previous = dirty
            ? await reqToPromise<KvEntry<ReaderPreferences> | undefined>(store.get('reader_preferences')) : undefined;
        const updatedAt = previous
            ? Math.max(storedPrefs.updatedAt, (previous.value.updatedAt ?? 0) + 1)
            : storedPrefs.updatedAt;
        const ops: Array<Promise<unknown>> = [
            reqToPromise(store.put({ key: 'reader_preferences', value: { ...storedPrefs, updatedAt } })),
        ];
        if (dirty) {
            ops.push(reqToPromise(s[STORES.KV_SETTINGS].put({ key: 'preferences_dirty', value: true })));
        }
        if (converted) {
            ops.push(
                reqToPromise(
                    s[STORES.ASSETS].put({
                        id: WALLPAPER_ASSET_ID,
                        mime: converted.mime,
                        blob: converted.blob,
                        updatedAt: Date.now(),
                    } satisfies BinaryAssetRecord),
                ),
            );
        } else if (clearWallpaper) {
            ops.push(reqToPromise(s[STORES.ASSETS].delete(WALLPAPER_ASSET_ID)));
        }
        await Promise.all(ops);
    });
}

export async function listImportedFonts(): Promise<ImportedFont[]> {
    const { rawFonts, assets } = await runTx(
        [STORES.KV_SETTINGS, STORES.ASSETS],
        'readonly',
        async s => {
            const [row, allAssets] = await Promise.all([
                reqToPromise<KvEntry<ImportedFont[]> | undefined>(
                    s[STORES.KV_SETTINGS].get('imported_fonts'),
                ),
                reqToPromise<BinaryAssetRecord[]>(s[STORES.ASSETS].getAll()),
            ]);
            return { rawFonts: row?.value ?? [], assets: allAssets };
        },
    );
    const byId = new Map(assets.map(a => [a.id, a]));
    return hydrateFontsWithAssets(rawFonts, byId);
}

export async function saveImportedFonts(fonts: ImportedFont[]): Promise<void> {
    const now = Date.now();
    const keepAssetIds = new Set<string>();
    const toStoreAssets: BinaryAssetRecord[] = [];
    const lightFonts: ImportedFont[] = [];

    for (const f of fonts) {
        const assetKey = f.assetId ?? `font:${f.id}`;
        const parsed = f.dataUrl ? dataUrlToBlob(f.dataUrl) : null;
        if (parsed) {
            keepAssetIds.add(assetKey);
            toStoreAssets.push({
                id: assetKey,
                mime: f.mime || parsed.mime,
                blob: parsed.blob,
                updatedAt: now,
            });
            getOrCreateFontBlobUrl(assetKey, parsed.blob);
            lightFonts.push({
                id: f.id,
                name: f.name,
                mime: f.mime || parsed.mime,
                assetId: assetKey,
                dataUrl: '',
            });
        } else if (f.assetId) {
            keepAssetIds.add(assetKey);
            lightFonts.push({
                id: f.id,
                name: f.name,
                mime: f.mime,
                assetId: assetKey,
                dataUrl: '',
            });
        } else {
            lightFonts.push(f);
        }
    }

    await runTx([STORES.KV_SETTINGS, STORES.ASSETS], 'readwrite', async s => {
        const allKeys = (await reqToPromise(s[STORES.ASSETS].getAllKeys())) as string[];
        const ops: Array<Promise<unknown>> = [
            reqToPromise(s[STORES.KV_SETTINGS].put({ key: 'imported_fonts', value: lightFonts })),
            ...toStoreAssets.map(rec => reqToPromise(s[STORES.ASSETS].put(rec))),
        ];
        for (const key of allKeys) {
            if (typeof key === 'string' && key.startsWith('font:') && !keepAssetIds.has(key)) {
                ops.push(reqToPromise(s[STORES.ASSETS].delete(key)));
                const oldUrl = fontBlobUrlCache.get(key);
                if (oldUrl) {
                    fontBlobUrlCache.delete(key);
                    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
                        URL.revokeObjectURL(oldUrl);
                    }
                }
            }
        }
        await Promise.all(ops);
    });
}

export async function loadReaderBootstrapSnapshot(): Promise<{
    preferences: ReaderPreferences;
    importedFonts: ImportedFont[];
    allAnnotations: AnnotationRecord[];
    deviceId: string | undefined;
    deviceName: string | undefined;
}> {
    const raw = await runTx(
        [STORES.KV_SETTINGS, STORES.ANNOTATIONS, STORES.ASSETS],
        'readonly',
        async s => {
            const [prefRow, fontsRow, devIdRow, devNameRow, annsRaw, assets] = await Promise.all([
                reqToPromise<KvEntry<Partial<ReaderPreferences>> | undefined>(
                    s[STORES.KV_SETTINGS].get('reader_preferences'),
                ),
                reqToPromise<KvEntry<ImportedFont[]> | undefined>(
                    s[STORES.KV_SETTINGS].get('imported_fonts'),
                ),
                reqToPromise<KvEntry<string> | undefined>(s[STORES.KV_SETTINGS].get('device_id')),
                reqToPromise<KvEntry<string> | undefined>(s[STORES.KV_SETTINGS].get('device_name')),
                reqToPromise<AnnotationRecord[]>(s[STORES.ANNOTATIONS].getAll()),
                reqToPromise<BinaryAssetRecord[]>(s[STORES.ASSETS].getAll()),
            ]);
            return {
                savedPrefs: prefRow?.value,
                rawFonts: fontsRow?.value ?? [],
                deviceId: devIdRow?.value,
                deviceName: devNameRow?.value,
                annsRaw,
                assets,
            };
        },
    );
    const byId = new Map(raw.assets.map(a => [a.id, a]));
    const [preferences, importedFonts] = await Promise.all([
        hydratePrefsWithWallpaperAsset(raw.savedPrefs, byId.get(WALLPAPER_ASSET_ID)),
        hydrateFontsWithAssets(raw.rawFonts, byId),
    ]);
    const allAnnotations = raw.annsRaw
        .filter(a => a.deletedAt === null)
        .sort((a, b) => b.createdAt - a.createdAt);
    return {
        preferences,
        importedFonts,
        allAnnotations,
        deviceId: raw.deviceId,
        deviceName: raw.deviceName,
    };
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

export const SOURCE_REVISION_KEY = 'source_revision_v1';

export async function loadSourceRevision(): Promise<string | null> {
    return (await getKv<string>(SOURCE_REVISION_KEY)) ?? null;
}

export async function assertSourceRevision(expected: string | null, store?: IDBObjectStore): Promise<void> {
    const current = store
        ? (await reqToPromise<KvEntry<string> | undefined>(store.get(SOURCE_REVISION_KEY)))?.value ?? null
        : await loadSourceRevision();
    if (current !== expected) {
        throw new Error('Book sources changed in another tab. Reload the app before continuing.');
    }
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

export async function setCatalogVersion(
    sourceId: string,
    version: string,
    expectedRevision?: string | null,
): Promise<void> {
    await runTx(STORES.KV_SETTINGS, 'readwrite', async stores => {
        const store = stores[STORES.KV_SETTINGS];
        if (expectedRevision !== undefined) await assertSourceRevision(expectedRevision, store);
        await reqToPromise(store.put({ key: `catalog_version:${sourceId}`, value: version }));
    });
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

export function syncKeysForPayload(payload: SyncChangesPayload): DirtySyncKeys {
    return {
        collectionIds: payload.collections?.map(c => c.id) ?? [],
        bookStateIds: payload.book_states?.map(b => b.book_key) ?? [],
        progressIds: payload.reading_progress?.map(p => p.book_key) ?? [],
        annotationIds: payload.annotations?.map(a => a.id) ?? [],
        sessionIds: payload.reading_sessions?.map(s => s.id) ?? [],
        preferencesDirty: Boolean(payload.preferences),
    };
}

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
            const [cols, metas, prog, anns, sess, prefDirtyRow, prefRow] = await Promise.all([
                reqToPromise<CollectionRecord[]>(s[STORES.COLLECTIONS].index('by_dirtyFlag').getAll(1)),
                reqToPromise<BookMeta[]>(s[STORES.BOOK_META].index('by_stateDirtyFlag').getAll(1)),
                reqToPromise<ReadingProgressRecord[]>(
                    s[STORES.READING_PROGRESS].index('by_dirtyFlag').getAll(1),
                ),
                reqToPromise<AnnotationRecord[]>(s[STORES.ANNOTATIONS].index('by_dirtyFlag').getAll(1)),
                reqToPromise<ReadingSessionRecord[]>(
                    s[STORES.READING_SESSIONS].index('by_unsyncedFlag').getAll(1),
                ),
                reqToPromise<KvEntry<boolean> | undefined>(
                    s[STORES.KV_SETTINGS].get('preferences_dirty'),
                ),
                reqToPromise<KvEntry<ReaderPreferences> | undefined>(
                    s[STORES.KV_SETTINGS].get('reader_preferences'),
                ),
            ]);
            const prefDirty = Boolean(prefDirtyRow?.value);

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
                                      backgroundImage: {
                                          enabled: false,
                                          blurPx: merged.backgroundImage.blurPx,
                                          opacity: merged.backgroundImage.opacity,
                                          dataUrl: '',
                                      },
                                  };
                              })(),
                              updated_at: prefRow.value.updatedAt || Date.now(),
                          }
                        : undefined,
            };

            const dirtyKeys = syncKeysForPayload(payload);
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
    expectedCursor?: number,
    expectedRevision?: string | null,
): Promise<{ remoteProgressOffer?: ReadingProgressRecord }> {
    if (response.deltas.preferences && !hasPreferenceValues(response.deltas.preferences.preferences)) {
        throw new Error('Invalid reader preferences in sync response');
    }
    let remoteProgressOffer: ReadingProgressRecord | undefined;

    await runTx(
        [
            STORES.COLLECTIONS,
            STORES.BOOK_META,
            STORES.READING_PROGRESS,
            STORES.ANNOTATIONS,
            STORES.READING_SESSIONS,
            STORES.KV_SETTINGS,
            STORES.ASSETS,
        ],
        'readwrite',
        async s => {
            if (expectedRevision !== undefined) {
                await assertSourceRevision(expectedRevision, s[STORES.KV_SETTINGS]);
            }
            if (expectedCursor !== undefined) {
                const row = await reqToPromise<KvEntry<number> | undefined>(
                    s[STORES.KV_SETTINGS].get(`sync_cursor:${syncKey}`),
                );
                if ((row?.value ?? 0) !== expectedCursor) {
                    throw new Error('The sync cursor changed in another tab. Please sync again.');
                }
            }
            // Clear dirty flags only if local entity was not modified again while sync was in-flight
            for (const cid of sentDirtyKeys.collectionIds) {
                const cur = (await reqToPromise(s[STORES.COLLECTIONS].get(cid))) as CollectionRecord | undefined;
                if (cur && cur.updatedAt === sentSnapshotTimestamps.collections[cid]) {
                    await reqToPromise(s[STORES.COLLECTIONS].put(withDirtyFlag({ ...cur, dirty: false })));
                }
            }
            for (const bid of sentDirtyKeys.progressIds) {
                const cur = (await reqToPromise(s[STORES.READING_PROGRESS].get(bid))) as ReadingProgressRecord | undefined;
                if (cur && cur.updatedAt === sentSnapshotTimestamps.progress[bid]) {
                    await reqToPromise(s[STORES.READING_PROGRESS].put(withDirtyFlag({ ...cur, dirty: false })));
                }
            }
            for (const aid of sentDirtyKeys.annotationIds) {
                const cur = (await reqToPromise(s[STORES.ANNOTATIONS].get(aid))) as AnnotationRecord | undefined;
                if (cur && cur.updatedAt === sentSnapshotTimestamps.annotations[aid]) {
                    await reqToPromise(s[STORES.ANNOTATIONS].put(withDirtyFlag({ ...cur, dirty: false })));
                }
            }
            for (const sid of sentDirtyKeys.sessionIds) {
                const cur = (await reqToPromise(s[STORES.READING_SESSIONS].get(sid))) as ReadingSessionRecord | undefined;
                const sentDuration = sentSnapshotTimestamps.sessions[sid];
                if (cur && !cur.synced && cur.durationSec === sentDuration) {
                    await reqToPromise(s[STORES.READING_SESSIONS].put(withUnsyncedFlag({ ...cur, synced: true })));
                }
            }
            if (sentDirtyKeys.preferencesDirty) {
                const prefRow = (await reqToPromise(
                    s[STORES.KV_SETTINGS].get('reader_preferences'),
                )) as KvEntry<ReaderPreferences> | undefined;
                if (!prefRow || (prefRow.value.updatedAt || 0) === sentSnapshotTimestamps.preferencesUpdatedAt) {
                    await reqToPromise(s[STORES.KV_SETTINGS].put({ key: 'preferences_dirty', value: false }));
                }
            }

            const deltas = response.deltas;

            // Apply remote delta changes
            for (const remoteCol of deltas.collections ?? []) {
                const cur = (await reqToPromise(s[STORES.COLLECTIONS].get(remoteCol.id))) as CollectionRecord | undefined;
                // An echoed deletion may contain placeholders for over-limit text.
                // The acknowledgement above already cleared the matching dirty flag.
                if (cur && cur.deletedAt !== null && cur.deletedAt === remoteCol.deleted_at &&
                    cur.updatedAt === remoteCol.updated_at) continue;
                if (!cur || remoteCol.updated_at >= cur.updatedAt) {
                    await reqToPromise(
                        s[STORES.COLLECTIONS].put(
                            withDirtyFlag({
                                id: remoteCol.id,
                                name: remoteCol.name,
                                description: remoteCol.description,
                                sortOrder: remoteCol.sort_order,
                                updatedAt: remoteCol.updated_at,
                                deletedAt: remoteCol.deleted_at,
                                dirty: false,
                            }),
                        ),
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
                    await reqToPromise(
                        s[STORES.BOOK_META].put(
                            withStateDirtyFlag({
                                ...cur,
                                stateDirty: false,
                                stateUpdatedAt: accepted.updated_at,
                            }),
                        ),
                    );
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
                            s[STORES.BOOK_META].put(
                                withStateDirtyFlag({
                                    ...cur,
                                    readingStatus: remoteState.reading_status,
                                    collectionIds: remoteState.collection_ids,
                                    updatedAt: Math.max(cur.updatedAt, remoteState.updated_at),
                                    stateUpdatedAt: remoteState.updated_at,
                                    stateDirty: false,
                                }),
                            ),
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
                    await reqToPromise(s[STORES.READING_PROGRESS].put(withDirtyFlag(nextRecord)));
                }
            }

            for (const remoteAnn of deltas.annotations ?? []) {
                const cur = (await reqToPromise(s[STORES.ANNOTATIONS].get(remoteAnn.id))) as AnnotationRecord | undefined;
                // Keep the original local selection available for Undo after a deletion echo.
                if (cur && cur.bookId === remoteAnn.book_key && cur.deletedAt !== null &&
                    cur.deletedAt === remoteAnn.deleted_at && cur.updatedAt === remoteAnn.updated_at) continue;
                if (!cur || remoteAnn.updated_at >= cur.updatedAt) {
                    await reqToPromise(
                        s[STORES.ANNOTATIONS].put(
                            withDirtyFlag({
                                id: remoteAnn.id,
                                bookId: remoteAnn.book_key,
                                kind: remoteAnn.kind,
                                color: remoteAnn.color ?? null,
                                quote: remoteAnn.quote,
                                note: remoteAnn.note,
                                locator: remoteAnn.locator,
                                createdAt: remoteAnn.created_at,
                                updatedAt: remoteAnn.updated_at,
                                deletedAt: remoteAnn.deleted_at,
                                dirty: false,
                            }),
                        ),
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
                        s[STORES.READING_SESSIONS].put(
                            withUnsyncedFlag({
                                id: remoteSess.id,
                                bookId: remoteSess.book_key,
                                dateKey: remoteSess.date_key,
                                durationSec: remoteSess.duration_sec,
                                startedAt: remoteSess.started_at,
                                endedAt: remoteSess.ended_at,
                                deviceId: remoteSess.device_id,
                                synced: true,
                            }),
                        ),
                    );
                } else {
                    const mergedDuration = Math.max(cur.durationSec, remoteSess.duration_sec);
                    const mergedEndedAt = Math.max(cur.endedAt, remoteSess.ended_at);
                    const mergedStartedAt = Math.min(cur.startedAt, remoteSess.started_at);
                    const stillNeedsUpload = cur.durationSec > remoteSess.duration_sec;
                    await reqToPromise(
                        s[STORES.READING_SESSIONS].put(
                            withUnsyncedFlag({
                                ...cur,
                                durationSec: mergedDuration,
                                startedAt: mergedStartedAt,
                                endedAt: mergedEndedAt,
                                synced: cur.synced && !stillNeedsUpload ? true : !stillNeedsUpload,
                            }),
                        ),
                    );
                }
            }

            if (deltas.preferences) {
                const prefRow = await reqToPromise<KvEntry<ReaderPreferences> | undefined>(
                    s[STORES.KV_SETTINGS].get('reader_preferences'),
                );
                const localUpdatedAt = prefRow?.value?.updatedAt ?? 0;
                if (deltas.preferences.updated_at > localUpdatedAt) {
                    // Wallpaper, including its local asset reference, belongs to this device.
                    await reqToPromise(
                        s[STORES.KV_SETTINGS].put({
                            key: 'reader_preferences',
                            value: mergeReaderPreferences({
                                ...prefRow?.value,
                                ...deltas.preferences.preferences,
                                backgroundImage: prefRow?.value?.backgroundImage,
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
            const [cols, metas, prog, anns, sess, prefDirtyRow] = await Promise.all([
                reqToPromise<number>(s[STORES.COLLECTIONS].index('by_dirtyFlag').count(1)),
                reqToPromise<number>(s[STORES.BOOK_META].index('by_stateDirtyFlag').count(1)),
                reqToPromise<number>(s[STORES.READING_PROGRESS].index('by_dirtyFlag').count(1)),
                reqToPromise<number>(s[STORES.ANNOTATIONS].index('by_dirtyFlag').count(1)),
                reqToPromise<number>(s[STORES.READING_SESSIONS].index('by_unsyncedFlag').count(1)),
                reqToPromise<KvEntry<boolean> | undefined>(
                    s[STORES.KV_SETTINGS].get('preferences_dirty'),
                ),
            ]);
            return cols + metas + prog + anns + sess + (prefDirtyRow?.value ? 1 : 0);
        },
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
