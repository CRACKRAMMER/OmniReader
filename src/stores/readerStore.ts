import { bookStateTime } from '../storage/bookState.ts';
import type {
    AnnotationRecord,
    BookId,
    BookMeta,
    BookPayload,
    HighlightColor,
    ImportedFont,
    ReaderPreferences,
    ReadingLocator,
    ReadingProgressRecord,
    ReadingSessionRecord,
    SearchHit,
    TocItem,
    UnifiedBookItem,
} from '../types/index.ts';
import {
    addReadingSessions,
    DEFAULT_READER_PREFERENCES,
    getBookMeta,
    getBookPayload,
    getKv,
    getOrCreateDeviceId,
    getPreferences,
    getReadingProgress,
    listAllAnnotations,
    listBookAnnotations,
    listImportedFonts,
    putAnnotation,
    patchExistingBook,
    putReadingProgress,
    saveImportedFonts,
    savePreferences,
    softDeleteAnnotation,
    updateLocalBookState,
} from '../storage/repositories.ts';
import { buildSearchableChapters } from '../services/bookImporter.ts';
import { ensureScriptConverter, hasCjkCharacters } from '../services/chineseScript.ts';
import { searchBookChapters } from '../utils/search.ts';
import {
    mapPresetToWorkspaceTheme,
    mapWorkspaceThemeToDefaultPreset,
    normalizeToolbarConfig,
} from '../utils/readerThemes.ts';
import { createStore } from './createStore.ts';
import {
    computeUnifiedBooks,
    ensureBookCachedLocally,
    hydrateLocalLibrary,
    libraryStore,
    refreshProgressMapFromStorage,
} from './libraryStore.ts';
import { hydrateReadingStats, toLocalDateKey } from './statsStore.ts';
import { notifyPendingChanged, notifySyncNeeded } from './storeBridge.ts';
import { pushToast } from './toastStore.ts';

export const IDLE_READING_CAP_MS = 120_000;

export type ReaderDrawerTab = 'toc' | 'bookmarks' | 'highlights' | 'search' | null;
export type ReaderSettingsTab = 'layout' | 'theme' | 'screen' | 'toolbar';

export interface ReaderNavigationCommand {
    nonce: number;
    locator: ReadingLocator;
}

export interface ReaderState {
    activeBookId: BookId | null;
    activeBook: UnifiedBookItem | null;
    payload: BookPayload | null;
    loadingBook: boolean;
    loadError: string | null;
    currentLocator: ReadingLocator | null;
    navigationCommand: ReaderNavigationCommand | null;
    locationHistory: ReadingLocator[];
    remoteProgressOffer: ReadingProgressRecord | null;
    allAnnotations: AnnotationRecord[];
    activeBookAnnotations: AnnotationRecord[];
    preferences: ReaderPreferences;
    importedFonts: ImportedFont[];
    pdfOutline: TocItem[];
    pdfNumPages: number;
    pdfPageTexts: string[];
    activeDrawerTab: ReaderDrawerTab;
    typographyOpen: boolean;
    settingsTab: ReaderSettingsTab;
    searchQuery: string;
    searchHits: SearchHit[];
    isSearching: boolean;
}

export const readerStore = createStore<ReaderState>({
    activeBookId: null,
    activeBook: null,
    payload: null,
    loadingBook: false,
    loadError: null,
    currentLocator: null,
    navigationCommand: null,
    locationHistory: [],
    remoteProgressOffer: null,
    allAnnotations: [],
    activeBookAnnotations: [],
    preferences: DEFAULT_READER_PREFERENCES,
    importedFonts: [],
    pdfOutline: [],
    pdfNumPages: 0,
    pdfPageTexts: [],
    activeDrawerTab: null,
    typographyOpen: false,
    settingsTab: 'layout',
    searchQuery: '',
    searchHits: [],
    isSearching: false,
});

let cachedDeviceId = '';
let cachedDeviceName = 'This Device';
let deviceNameLoaded = false;
let navNonce = 0;
let searchNonce = 0;
let searchWorker: Worker | null = null;
let indexedWorkerSignature = '';
let progressFlushTimer: ReturnType<typeof setTimeout> | null = null;
let lastLibraryProgressPushMs = 0;
let pendingProgressRecord: ReadingProgressRecord | null = null;
let prefPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPrefsToPersist: ReaderPreferences | null = null;
let readingLifecycleStarted = false;
let trackerPaused = false;
let trackerSliceStartMs = 0;
let trackerLastActivityMs = 0;
let trackerInterval: ReturnType<typeof setInterval> | null = null;

async function ensureIdentity(): Promise<{ deviceId: string; deviceName: string }> {
    if (!cachedDeviceId) {
        cachedDeviceId = await getOrCreateDeviceId();
    }
    if (!deviceNameLoaded) {
        const storedName = await getKv<string>('device_name');
        if (storedName) cachedDeviceName = storedName;
        deviceNameLoaded = true;
    }
    return { deviceId: cachedDeviceId, deviceName: cachedDeviceName };
}

export function setReaderDeviceNameCache(name: string): void {
    if (name.trim()) {
        cachedDeviceName = name.trim();
        deviceNameLoaded = true;
    }
}

export async function flushPendingPreferences(): Promise<void> {
    if (prefPersistTimer) {
        clearTimeout(prefPersistTimer);
        prefPersistTimer = null;
    }
    if (!pendingPrefsToPersist) return;
    const prefs = pendingPrefsToPersist;
    pendingPrefsToPersist = null;
    await savePreferences(prefs, true);
    notifyPendingChanged();
    notifySyncNeeded();
}

export function computeActiveReadingSeconds(
    sliceStartMs: number,
    lastActivityMs: number,
    nowMs: number,
    idleCapMs = IDLE_READING_CAP_MS,
): number {
    if (!sliceStartMs || nowMs <= sliceStartMs) return 0;
    const activityAnchor = lastActivityMs || sliceStartMs;
    const effectiveEnd = Math.min(nowMs, activityAnchor + idleCapMs);
    if (effectiveEnd <= sliceStartMs) return 0;
    return Math.floor((effectiveEnd - sliceStartMs) / 1000);
}

export function markReadingActivity(nowMs = Date.now()): void {
    if (trackerPaused || !readerStore.getState().activeBookId) return;
    const prevAnchor = trackerLastActivityMs || trackerSliceStartMs;
    if (trackerSliceStartMs && prevAnchor && nowMs > prevAnchor + IDLE_READING_CAP_MS) {
        // Settle the capped slice before replacing its start on delayed wake-up.
        void flushReadingSession(nowMs, 1).catch(() => {});
        trackerSliceStartMs = nowMs;
    } else if (!trackerSliceStartMs) {
        trackerSliceStartMs = nowMs;
    }
    trackerLastActivityMs = nowMs;
}

export async function flushReadingSession(nowMs = Date.now(), minSeconds = 5): Promise<void> {
    const bookId = readerStore.getState().activeBookId;
    if (!bookId || !trackerSliceStartMs) return;

    const activityAnchor = trackerLastActivityMs || trackerSliceStartMs;
    const idleDeadline = activityAnchor + IDLE_READING_CAP_MS;
    const endSlice = trackerPaused || nowMs >= idleDeadline;
    const durationSec = computeActiveReadingSeconds(trackerSliceStartMs, activityAnchor, nowMs);

    if (durationSec < minSeconds) {
        if (endSlice) {
            trackerSliceStartMs = 0;
        }
        return;
    }

    const endedAt = Math.min(nowMs, idleDeadline);
    trackerSliceStartMs = endSlice ? 0 : nowMs;
    const { deviceId } = await ensureIdentity();
    const startedAt = Math.max(0, endedAt - durationSec * 1000);
    const sessions: ReadingSessionRecord[] = [];
    let start = startedAt;
    while (start < endedAt) {
        const midnight = new Date(start);
        midnight.setHours(24, 0, 0, 0);
        const end = Math.min(endedAt, midnight.getTime());
        // Round only at day boundaries, keeping the total number of whole seconds.
        const seconds = Math.round((end - startedAt) / 1000) - Math.round((start - startedAt) / 1000);
        if (seconds > 0) {
            sessions.push({
                id: `rs_${end}_${Math.random().toString(36).slice(2, 8)}`,
                bookId,
                dateKey: toLocalDateKey(start),
                durationSec: seconds,
                startedAt: start,
                endedAt: end,
                deviceId,
                synced: false,
            });
        }
        start = end;
    }
    await addReadingSessions(sessions);
    await hydrateReadingStats();
    notifyPendingChanged();
}

export function startReadingLifecycle(): void {
    if (readingLifecycleStarted || typeof window === 'undefined' || typeof document === 'undefined') return;
    readingLifecycleStarted = true;

    // WebView visibility and Activity callbacks can arrive in either order.
    let androidPaused = false;
    const update = () => {
        const paused = androidPaused || document.visibilityState === 'hidden';
        if (paused === trackerPaused) return;
        trackerPaused = paused;
        if (paused) {
            // End the slice synchronously, even when it is too short to persist.
            void flushReadingSession(Date.now(), 1);
            void flushPendingProgress();
            void flushPendingPreferences();
        } else if (trackerLastActivityMs) {
            markReadingActivity();
        }
    };

    document.addEventListener('visibilitychange', update);
    window.addEventListener('omnireader-pause', () => {
        androidPaused = true;
        update();
    });
    window.addEventListener('omnireader-resume', () => {
        androidPaused = false;
        update();
    });
    update();
}

function startTracker(nowMs = Date.now()): void {
    trackerSliceStartMs = trackerPaused ? 0 : nowMs;
    trackerLastActivityMs = nowMs;
    if (!trackerInterval && typeof setInterval !== 'undefined') {
        trackerInterval = setInterval(() => {
            if (trackerPaused) return;
            void flushReadingSession(Date.now(), 5);
        }, 30_000);
        const maybeTimer = trackerInterval as unknown as { unref?: () => void };
        maybeTimer.unref?.();
    }
}

function stopTracker(): void {
    if (trackerInterval) {
        clearInterval(trackerInterval);
        trackerInterval = null;
    }
    trackerSliceStartMs = 0;
    trackerLastActivityMs = 0;
}

export async function flushPendingProgress(): Promise<void> {
    if (progressFlushTimer) {
        clearTimeout(progressFlushTimer);
        progressFlushTimer = null;
    }
    if (!pendingProgressRecord) return;
    const record = pendingProgressRecord;
    pendingProgressRecord = null;
    libraryStore.setState(prev => ({
        progressMap: { ...prev.progressMap, [record.bookId]: record },
    }));
    await putReadingProgress(record);
    notifyPendingChanged();
    notifySyncNeeded();
}

export async function hydrateReaderStore(): Promise<void> {
    const [preferences, importedFonts, allAnnotations] = await Promise.all([
        getPreferences(),
        listImportedFonts(),
        listAllAnnotations(),
    ]);
    await ensureIdentity();
    const activeBookId = readerStore.getState().activeBookId;
    readerStore.setState({
        preferences,
        importedFonts,
        allAnnotations,
        activeBookAnnotations: activeBookId
            ? allAnnotations.filter(a => a.bookId === activeBookId)
            : [],
    });
}

export async function refreshReaderAnnotationsAndPrefs(): Promise<void> {
    const [preferences, allAnnotations] = await Promise.all([
        getPreferences(),
        listAllAnnotations(),
    ]);
    const activeBookId = readerStore.getState().activeBookId;
    readerStore.setState(prev => ({
        preferences: pendingPrefsToPersist ? prev.preferences : preferences,
        allAnnotations,
        activeBookAnnotations: activeBookId
            ? allAnnotations.filter(a => a.bookId === activeBookId)
            : [],
    }));
}

export function findFirstReadableChapterIndex(payload: BookPayload): number {
    if (payload.format === 'txt') {
        const idx = payload.txtChapters.findIndex(ch =>
            ch.paragraphs.some(p => p.trim().length > 0),
        );
        return idx >= 0 ? idx : 0;
    }
    if (payload.format === 'epub') {
        const isReadable = (ch: (typeof payload.epubChapters)[number]) =>
            ch.text.trim().length > 0 ||
            ch.assetPaths.length > 0 ||
            /<(img|svg|canvas|table|video|audio)/i.test(ch.html);
        const linearIdx = payload.epubChapters.findIndex(
            ch => ch.linear !== false && isReadable(ch),
        );
        if (linearIdx >= 0) return linearIdx;
        const anyIdx = payload.epubChapters.findIndex(isReadable);
        return anyIdx >= 0 ? anyIdx : 0;
    }
    return 0;
}

export function buildInitialLocatorForPayload(payload: BookPayload): ReadingLocator {
    const chapterIndex = findFirstReadableChapterIndex(payload);
    if (payload.format === 'txt') {
        const total = Math.max(1, payload.txtChapters.length);
        const ch = payload.txtChapters[chapterIndex];
        return {
            chapterIndex,
            blockIndex: 0,
            charOffset: 0,
            blockProgress: 0,
            percentage: total > 1 ? chapterIndex / total : 0,
            chapterTitle: ch?.title,
        };
    }
    if (payload.format === 'epub') {
        const total = Math.max(1, payload.epubChapters.length);
        const ch = payload.epubChapters[chapterIndex];
        return {
            chapterIndex,
            blockIndex: 0,
            charOffset: 0,
            blockProgress: 0,
            percentage: total > 1 ? chapterIndex / total : 0,
            chapterTitle: ch?.title,
        };
    }
    return {
        chapterIndex: 0,
        blockIndex: 0,
        charOffset: 0,
        blockProgress: 0,
        percentage: 0,
        chapterTitle: payload.format === 'pdf' ? 'Page 1' : payload.toc[0]?.title,
    };
}

export async function openBookInReader(bookId: BookId): Promise<boolean> {
    const prevId = readerStore.getState().activeBookId;
    if (prevId && prevId !== bookId) {
        await flushPendingProgress();
        await flushReadingSession(Date.now(), 1);
        stopTracker();
    }

    ++searchNonce;
    const unified = computeUnifiedBooks(libraryStore.getState()).find(b => b.id === bookId) ?? null;
    readerStore.setState({
        activeBookId: bookId,
        activeBook: unified,
        payload: null,
        loadingBook: true,
        loadError: null,
        currentLocator: null,
        navigationCommand: null,
        locationHistory: [],
        remoteProgressOffer: null,
        pdfOutline: [],
        pdfNumPages: 0,
        pdfPageTexts: [],
        activeDrawerTab: null,
        typographyOpen: false,
        searchQuery: '',
        searchHits: [],
        isSearching: false,
    });

    try {
        // Fast path for locally cached books: fetch payload + progress + meta + this book's annotations in parallel
        const [initialPayload, savedProgress, initialMeta, bookAnnotations] = await Promise.all([
            getBookPayload(bookId),
            getReadingProgress(bookId),
            getBookMeta(bookId),
            listBookAnnotations(bookId),
        ]);

        let payload = initialPayload;
        let meta = initialMeta;
        if (!payload) {
            await ensureBookCachedLocally(bookId, { forceRedownload: true });
            [payload, meta] = await Promise.all([getBookPayload(bookId), getBookMeta(bookId)]);
        }

        if (!payload) {
            throw new Error('Book payload missing after cache preparation');
        }

        const computedInitial = buildInitialLocatorForPayload(payload);
        const savedLoc = savedProgress?.locator;
        const savedAtBlankOrigin =
            savedLoc &&
            savedLoc.chapterIndex === 0 &&
            savedLoc.blockIndex === 0 &&
            savedLoc.charOffset === 0 &&
            savedLoc.percentage === 0 &&
            computedInitial.chapterIndex > 0;
        const initialLocator: ReadingLocator =
            savedLoc && !savedAtBlankOrigin ? savedLoc : computedInitial;

        // Guard against user closing/switching while awaiting download
        if (readerStore.getState().activeBookId !== bookId) return false;

        // Promote unread -> reading and update in-memory shelf order synchronously (0ms),
        // then persist to IndexedDB in the background without blocking reader render!
        if (meta) {
            const now = Date.now();
            const markOpened = (current: BookMeta): BookMeta => {
                const promote = current.readingStatus === 'unread';
                return {
                    ...current,
                    lastOpenedAt: now,
                    readingStatus: promote ? 'reading' : current.readingStatus,
                    updatedAt: promote ? now : current.updatedAt,
                    stateUpdatedAt: promote ? Math.max(now, bookStateTime(current) + 1) : bookStateTime(current),
                    stateDirty: current.stateDirty || promote,
                };
            };
            const nextMeta = markOpened(meta);
            libraryStore.setState(prev => {
                const exists = prev.localMetas.some(m => m.id === nextMeta.id);
                const updatedMetas = exists
                    ? prev.localMetas.map(m => (m.id === nextMeta.id ? nextMeta : m))
                    : [nextMeta, ...prev.localMetas];
                updatedMetas.sort(
                    (a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt),
                );
                return { localMetas: updatedMetas };
            });
            void patchExistingBook(bookId, markOpened).catch(() => {});
        }

        readerStore.setState({
            activeBook:
                computeUnifiedBooks(libraryStore.getState()).find(b => b.id === bookId) ?? unified,
            payload,
            loadingBook: false,
            currentLocator: initialLocator,
            navigationCommand: { nonce: ++navNonce, locator: initialLocator },
            activeBookAnnotations: bookAnnotations,
        });

        startTracker();
        return true;
    } catch (err) {
        if (readerStore.getState().activeBookId !== bookId) return false;
        const message = err instanceof Error ? err.message : 'Failed to open book';
        readerStore.setState({
            loadingBook: false,
            loadError: message,
        });
        pushToast(message, 'error');
        return false;
    }
}

export async function closeReader(): Promise<void> {
    await flushPendingPreferences();
    await flushPendingProgress();
    await flushReadingSession(Date.now(), 1);
    stopTracker();
    ++searchNonce;
    if (searchWorker) {
        searchWorker.terminate();
        searchWorker = null;
    }
    indexedWorkerSignature = '';
    readerStore.setState({
        activeBookId: null,
        activeBook: null,
        payload: null,
        loadingBook: false,
        loadError: null,
        currentLocator: null,
        navigationCommand: null,
        locationHistory: [],
        remoteProgressOffer: null,
        activeBookAnnotations: [],
        pdfOutline: [],
        pdfNumPages: 0,
        pdfPageTexts: [],
        activeDrawerTab: null,
        typographyOpen: false,
        searchQuery: '',
        searchHits: [],
        isSearching: false,
    });
    await refreshProgressMapFromStorage();
    notifySyncNeeded();
}

export function navigateReaderTo(
    locator: ReadingLocator,
    options: { recordHistory?: boolean; immediate?: boolean } = {},
): void {
    const state = readerStore.getState();
    if (!state.activeBookId || !state.payload || state.loadError) return;

    let nextHistory = state.locationHistory;
    if (options.recordHistory !== false && state.currentLocator) {
        const chapterChanged = state.currentLocator.chapterIndex !== locator.chapterIndex;
        const pctChanged = Math.abs(state.currentLocator.percentage - locator.percentage) >= 0.008;
        if (chapterChanged || pctChanged) {
            nextHistory = [...state.locationHistory.slice(-19), state.currentLocator];
        }
    }

    readerStore.setState({
        locationHistory: nextHistory,
        navigationCommand: { nonce: ++navNonce, locator },
    });

    void updateReaderProgress(locator, options.immediate ?? true);
}

export function jumpBackInReader(): boolean {
    const state = readerStore.getState();
    if (state.locationHistory.length === 0) return false;
    const prev = state.locationHistory[state.locationHistory.length - 1];
    readerStore.setState({
        locationHistory: state.locationHistory.slice(0, -1),
        navigationCommand: { nonce: ++navNonce, locator: prev },
    });
    void updateReaderProgress(prev, true);
    return true;
}

export async function updateReaderProgress(
    locator: ReadingLocator,
    immediate = false,
): Promise<void> {
    const state = readerStore.getState();
    const bookId = state.activeBookId;
    if (!bookId) return;

    markReadingActivity();
    const { deviceId, deviceName } =
        cachedDeviceId && deviceNameLoaded
            ? { deviceId: cachedDeviceId, deviceName: cachedDeviceName }
            : await ensureIdentity();
    const now = Date.now();
    const record: ReadingProgressRecord = {
        bookId,
        locator,
        deviceId,
        deviceName,
        updatedAt: now,
        dirty: true,
    };

    const nextActiveStatus =
        state.activeBook?.readingStatus === 'unread' && locator.percentage > 0.01
            ? 'reading'
            : state.activeBook?.readingStatus === 'reading' && locator.percentage >= 0.995
              ? 'finished'
              : null;

    readerStore.setState(prev => ({
        currentLocator: locator,
        activeBook:
            nextActiveStatus && prev.activeBook
                ? { ...prev.activeBook, readingStatus: nextActiveStatus }
                : prev.activeBook,
    }));

    if (immediate || now - lastLibraryProgressPushMs >= 350) {
        lastLibraryProgressPushMs = now;
        libraryStore.setState(prev => ({
            progressMap: { ...prev.progressMap, [bookId]: record },
        }));
    }

    // Auto-update reading status once when transitioning unread -> reading or reading -> finished
    if (nextActiveStatus) {
        void updateLocalBookState(bookId, { readingStatus: nextActiveStatus }).then(() =>
            hydrateLocalLibrary(),
        );
    }

    pendingProgressRecord = record;
    if (immediate) {
        await flushPendingProgress();
        return;
    }

    if (progressFlushTimer) clearTimeout(progressFlushTimer);
    progressFlushTimer = setTimeout(() => {
        void flushPendingProgress();
    }, 700);
}

export function setRemoteProgressOffer(offer: ReadingProgressRecord | null): void {
    readerStore.setState({ remoteProgressOffer: offer });
}

export function applyRemoteProgressOffer(): void {
    const offer = readerStore.getState().remoteProgressOffer;
    if (!offer) return;
    readerStore.setState({ remoteProgressOffer: null });
    navigateReaderTo(offer.locator, { recordHistory: true, immediate: true });
}

export function dismissRemoteProgressOffer(): void {
    readerStore.setState({ remoteProgressOffer: null });
}

export async function addBookmarkAtCurrent(note = ''): Promise<AnnotationRecord | null> {
    const state = readerStore.getState();
    if (!state.activeBookId || !state.currentLocator) return null;
    markReadingActivity();
    const now = Date.now();
    const record: AnnotationRecord = {
        id: `ann_${now}_${Math.random().toString(36).slice(2, 8)}`,
        bookId: state.activeBookId,
        kind: 'bookmark',
        color: null,
        quote: state.currentLocator.snippet || state.currentLocator.chapterTitle || '',
        note: note.trim(),
        locator: state.currentLocator,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        dirty: true,
    };
    await putAnnotation(record);
    const allAnnotations = await listAllAnnotations();
    readerStore.setState({
        allAnnotations,
        activeBookAnnotations: allAnnotations.filter(a => a.bookId === state.activeBookId),
    });
    notifyPendingChanged();
    notifySyncNeeded();
    return record;
}

export async function createHighlightAnnotation(input: {
    quote: string;
    color: HighlightColor;
    note?: string;
    locator: ReadingLocator;
}): Promise<AnnotationRecord | null> {
    const state = readerStore.getState();
    const bookId = state.activeBookId;
    if (!bookId) return null;
    markReadingActivity();
    const now = Date.now();
    const record: AnnotationRecord = {
        id: `ann_${now}_${Math.random().toString(36).slice(2, 8)}`,
        bookId,
        kind: 'highlight',
        color: input.color,
        quote: input.quote.trim(),
        note: (input.note ?? '').trim(),
        locator: input.locator,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        dirty: true,
    };
    await putAnnotation(record);
    const allAnnotations = await listAllAnnotations();
    readerStore.setState({
        allAnnotations,
        activeBookAnnotations: allAnnotations.filter(a => a.bookId === bookId),
    });
    notifyPendingChanged();
    notifySyncNeeded();
    return record;
}

export async function updateAnnotationEntry(
    id: string,
    patch: { color?: HighlightColor | null; note?: string },
): Promise<void> {
    const state = readerStore.getState();
    const existing = state.allAnnotations.find(a => a.id === id);
    if (!existing) return;
    const now = Date.now();
    const updated: AnnotationRecord = {
        ...existing,
        color: patch.color !== undefined ? patch.color : existing.color,
        note: patch.note !== undefined ? patch.note.trim() : existing.note,
        updatedAt: now,
        dirty: true,
    };
    await putAnnotation(updated);
    const allAnnotations = await listAllAnnotations();
    readerStore.setState({
        allAnnotations,
        activeBookAnnotations: state.activeBookId
            ? allAnnotations.filter(a => a.bookId === state.activeBookId)
            : [],
    });
    notifyPendingChanged();
    notifySyncNeeded();
}

export async function removeAnnotationEntry(id: string): Promise<void> {
    await softDeleteAnnotation(id);
    const allAnnotations = await listAllAnnotations();
    const activeBookId = readerStore.getState().activeBookId;
    readerStore.setState({
        allAnnotations,
        activeBookAnnotations: activeBookId
            ? allAnnotations.filter(a => a.bookId === activeBookId)
            : [],
    });
    notifyPendingChanged();
    notifySyncNeeded();
}

export async function updateReaderPreferences(
    patch: Partial<ReaderPreferences>,
    options: { deferPersist?: boolean } = {},
): Promise<void> {
    const current = readerStore.getState().preferences;
    const derivedTheme =
        patch.readerTheme !== undefined && patch.theme === undefined
            ? mapPresetToWorkspaceTheme(patch.readerTheme)
            : patch.theme ?? current.theme;
    const derivedReaderTheme =
        patch.theme !== undefined && patch.readerTheme === undefined
            ? mapWorkspaceThemeToDefaultPreset(patch.theme)
            : patch.readerTheme ?? current.readerTheme;
    const nextMarginLeft =
        patch.marginLeft !== undefined
            ? patch.marginLeft
            : patch.marginHorizontal !== undefined
              ? patch.marginHorizontal
              : current.marginLeft;
    const nextMarginRight =
        patch.marginRight !== undefined
            ? patch.marginRight
            : patch.marginHorizontal !== undefined
              ? patch.marginHorizontal
              : current.marginRight;
    const next: ReaderPreferences = {
        ...current,
        ...patch,
        theme: derivedTheme,
        readerTheme: derivedReaderTheme,
        marginLeft: nextMarginLeft,
        marginRight: nextMarginRight,
        marginHorizontal: Math.round((nextMarginLeft + nextMarginRight) / 2),
        statusBar: patch.statusBar
            ? { ...current.statusBar, ...patch.statusBar }
            : current.statusBar,
        backgroundImage: patch.backgroundImage
            ? { ...current.backgroundImage, ...patch.backgroundImage }
            : current.backgroundImage,
        toolbarConfig: patch.toolbarConfig
            ? normalizeToolbarConfig(patch.toolbarConfig)
            : current.toolbarConfig,
        updatedAt: Date.now(),
    };
    readerStore.setState({ preferences: next });

    if (options.deferPersist) {
        pendingPrefsToPersist = next;
        if (prefPersistTimer) clearTimeout(prefPersistTimer);
        prefPersistTimer = setTimeout(() => {
            void flushPendingPreferences();
        }, 350);
        return;
    }

    if (prefPersistTimer) {
        clearTimeout(prefPersistTimer);
        prefPersistTimer = null;
    }
    pendingPrefsToPersist = null;
    await savePreferences(next, true);
    notifyPendingChanged();
    notifySyncNeeded();
}

export async function importCustomFontFile(file: File): Promise<ImportedFont> {
    if (file.size > 20 * 1024 * 1024) {
        throw new Error('Font file must be under 20 MiB');
    }
    const extMatch = file.name.match(/\.(ttf|otf|woff2?|ttc)$/i);
    const ext = extMatch?.[1]?.toLowerCase() ?? '';
    const canonicalMime =
        ext === 'ttf'
            ? 'font/ttf'
            : ext === 'otf'
              ? 'font/otf'
              : ext === 'woff'
                ? 'font/woff'
                : ext === 'woff2'
                  ? 'font/woff2'
                  : ext === 'ttc'
                    ? 'font/sfnt'
                    : file.type || 'font/woff2';
    const cleanName =
        file.name
            .replace(/\.(ttf|otf|woff2?|ttc)$/i, '')
            .replace(/[^a-zA-Z0-9\u00A0-\uFFFF _.-]/g, '')
            .trim() || 'Custom Font';
    const rawDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Failed to read font file'));
        reader.readAsDataURL(file);
    });
    const base64Idx = rawDataUrl.indexOf(';base64,');
    const dataUrl =
        base64Idx >= 0
            ? `data:${canonicalMime}${rawDataUrl.slice(base64Idx)}`
            : rawDataUrl;
    const font: ImportedFont = {
        id: `font_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: cleanName,
        mime: canonicalMime,
        dataUrl,
    };
    const nextList = [...readerStore.getState().importedFonts.filter(f => f.name !== cleanName), font];
    await saveImportedFonts(nextList);
    readerStore.setState({ importedFonts: nextList });
    await updateReaderPreferences({ fontFamily: `"${cleanName}", Georgia, serif` });
    return font;
}

export async function removeCustomFont(id: string): Promise<void> {
    const current = readerStore.getState().importedFonts;
    const removed = current.find(f => f.id === id);
    const nextList = current.filter(f => f.id !== id);
    await saveImportedFonts(nextList);
    readerStore.setState({ importedFonts: nextList });
    if (removed && readerStore.getState().preferences.fontFamily.includes(removed.name)) {
        await updateReaderPreferences({ fontFamily: DEFAULT_READER_PREFERENCES.fontFamily });
    }
}

export function setReaderDrawerTab(tab: ReaderDrawerTab): void {
    readerStore.setState({ activeDrawerTab: tab });
}

export function setTypographySheetOpen(open: boolean): void {
    readerStore.setState({ typographyOpen: open });
}

export function setReaderSettingsTab(tab: ReaderSettingsTab): void {
    readerStore.setState({ settingsTab: tab });
}

export function openReaderSettings(tab?: ReaderSettingsTab): void {
    readerStore.setState(prev => ({
        typographyOpen: true,
        settingsTab: tab ?? prev.settingsTab,
    }));
}

export function setPdfOutline(toc: TocItem[]): void {
    readerStore.setState({ pdfOutline: toc });
}

export function setPdfNumPages(numPages: number): void {
    readerStore.setState({ pdfNumPages: Math.max(0, numPages) });
}

export function setPdfPageTexts(texts: string[]): void {
    readerStore.setState({ pdfPageTexts: texts });
    const state = readerStore.getState();
    if (state.activeDrawerTab === 'search' && state.searchQuery.trim()) {
        void runReaderSearch(state.searchQuery);
    }
}

export async function runReaderSearch(query: string): Promise<SearchHit[]> {
    const nonce = ++searchNonce;
    const state = readerStore.getState();
    readerStore.setState({ searchQuery: query });
    if (!query.trim() || !state.payload) {
        readerStore.setState({ searchHits: [], isSearching: false });
        return [];
    }

    readerStore.setState({ isSearching: true });
    const bookKey = state.payload.id;
    const pdfExtractedCount =
        state.payload.format === 'pdf'
            ? state.pdfPageTexts.reduce((acc, s) => acc + (s ? 1 : 0), 0)
            : 0;
    const signature = `${bookKey}:${pdfExtractedCount}`;

    let hits: SearchHit[];
    const needsCrossScript =
        state.payload.format !== 'pdf' &&
        hasCjkCharacters(query);

    if (needsCrossScript) {
        const [toHans, displayConv] = await Promise.all([
            ensureScriptConverter('zh-Hans'),
            ensureScriptConverter(state.preferences.textScript ?? 'zh-Hans'),
        ]);
        const chapters = buildSearchableChapters(state.payload, state.pdfPageTexts);
        hits = searchBookChapters(chapters, query, 400, {
            normalize: toHans,
            formatDisplay: displayConv,
        });
    } else if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
        if (!searchWorker) {
            searchWorker = new Worker(new URL('../workers/search.worker.ts', import.meta.url), {
                type: 'module',
            });
            indexedWorkerSignature = '';
        }
        const needIndex = indexedWorkerSignature !== signature;
        const chapters = needIndex
            ? buildSearchableChapters(state.payload, state.pdfPageTexts)
            : undefined;
        if (needIndex && chapters) {
            searchWorker.postMessage({ type: 'index', bookKey, chapters });
            indexedWorkerSignature = signature;
        }
        hits = await new Promise<SearchHit[]>(resolve => {
            const onMsg = (ev: MessageEvent<{ id?: number; hits?: SearchHit[] } | SearchHit[]>) => {
                const payload = ev.data;
                if (Array.isArray(payload)) {
                    searchWorker?.removeEventListener('message', onMsg);
                    searchWorker?.removeEventListener('error', onErr);
                    resolve(payload);
                    return;
                }
                if (payload?.id !== nonce) return;
                searchWorker?.removeEventListener('message', onMsg);
                searchWorker?.removeEventListener('error', onErr);
                resolve(payload.hits ?? []);
            };
            const onErr = () => {
                searchWorker?.removeEventListener('message', onMsg);
                searchWorker?.removeEventListener('error', onErr);
                searchWorker?.terminate();
                searchWorker = null;
                indexedWorkerSignature = '';
                const fallbackChapters =
                    chapters ?? buildSearchableChapters(state.payload!, state.pdfPageTexts);
                resolve(searchBookChapters(fallbackChapters, query));
            };
            searchWorker!.addEventListener('message', onMsg);
            searchWorker!.addEventListener('error', onErr);
            searchWorker!.postMessage({ type: 'search', id: nonce, bookKey, query });
        });
    } else {
        const chapters = buildSearchableChapters(state.payload, state.pdfPageTexts);
        hits = searchBookChapters(chapters, query);
    }

    if (nonce === searchNonce && readerStore.getState().activeBookId === bookKey) {
        readerStore.setState({ searchHits: hits, isSearching: false });
    }
    return hits;
}

export function formatNotesAsMarkdown(
    annotations: AnnotationRecord[],
    booksById: Map<BookId, Pick<UnifiedBookItem, 'title' | 'author'>>,
): string {
    const grouped = new Map<BookId, AnnotationRecord[]>();
    for (const ann of annotations) {
        if (ann.deletedAt !== null) continue;
        const arr = grouped.get(ann.bookId) ?? [];
        arr.push(ann);
        grouped.set(ann.bookId, arr);
    }

    const sections: string[] = [];
    for (const [bookId, items] of grouped.entries()) {
        const meta = booksById.get(bookId);
        const heading = meta?.title
            ? meta.author
                ? `# ${meta.title} — ${meta.author}`
                : `# ${meta.title}`
            : `# ${bookId}`;
        const lines: string[] = [heading, ''];
        for (const item of items) {
            const pct = `${Math.round(item.locator.percentage * 100)}%`;
            const chapter = item.locator.chapterTitle ? ` · ${item.locator.chapterTitle}` : '';
            const badge =
                item.kind === 'bookmark'
                    ? 'Bookmark'
                    : `Highlight (${item.color ?? 'amber'})`;
            lines.push(`## ${badge} · ${pct}${chapter}`);
            if (item.quote) {
                lines.push(`> ${item.quote.replace(/\n+/g, '\n> ')}`);
            }
            if (item.note) {
                lines.push('');
                lines.push(item.note);
            }
            lines.push('');
        }
        sections.push(lines.join('\n').trim());
    }

    return sections.join('\n\n---\n\n');
}

export function formatNotesAsJson(
    annotations: AnnotationRecord[],
    booksById: Map<BookId, Pick<UnifiedBookItem, 'title' | 'author'>>,
): string {
    const active = annotations
        .filter(a => a.deletedAt === null)
        .map(a => ({
            id: a.id,
            bookId: a.bookId,
            bookTitle: booksById.get(a.bookId)?.title ?? a.bookId,
            kind: a.kind,
            color: a.color,
            quote: a.quote,
            note: a.note,
            percentage: a.locator.percentage,
            chapterTitle: a.locator.chapterTitle ?? '',
            locator: a.locator,
            createdAt: a.createdAt,
            updatedAt: a.updatedAt,
        }));
    return JSON.stringify({ version: 2, exportedAt: Date.now(), annotations: active }, null, 2);
}
