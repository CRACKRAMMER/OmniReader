export { isNearbyBookmark } from '../utils/bookmarks.ts';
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
    loadReaderBootstrapSnapshot,
    editAnnotation,
    putAnnotation,
    restoreDeletedAnnotation,
    toggleStoredBookmark,
    patchExistingBook,
    putReadingProgress,
    saveImportedFonts,
    savePreferences,
    softDeleteAnnotation,
    updateLocalBookState,
} from '../storage/repositories.ts';
import { buildSearchableChapters } from '../services/bookImporter.ts';
import { ensureScriptConverter, hasCjkCharacters } from '../services/chineseScript.ts';
import { searchBookChapters, type SearchableChapter } from '../utils/search.ts';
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
    explicitBlock?: boolean;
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
let activeSearchCancel: (() => void) | null = null;
let progressFlushTimer: ReturnType<typeof setTimeout> | null = null;
let lastLibraryProgressPushMs = 0;
let pendingProgressRecord: ReadingProgressRecord | null = null;
let prefPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPrefsToPersist: ReaderPreferences | null = null;
let preferencesWrite: Promise<void> | null = null;
let progressWrite: Promise<void> | null = null;
let previewBookId: BookId | null = null;
let readingLifecycleStarted = false;
let trackerPaused = false;
let trackerSliceStartMs = 0;
let trackerLastActivityMs = 0;
let trackerInterval: ReturnType<typeof setInterval> | null = null;
// Coalesce contiguous active reading flushes (every 30s) into a single session row per
// (bookId, dateKey) while keeping distinct rows across pauses, hides, idle caps, and book switches.
let activeCoalescedSession: {
    id: string;
    bookId: BookId;
    dateKey: string;
    startedAt: number;
    durationSec: number;
} | null = null;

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
    if (!pendingPrefsToPersist) return preferencesWrite ?? undefined;
    const prefs = pendingPrefsToPersist;
    pendingPrefsToPersist = null;
    const write = (preferencesWrite ?? Promise.resolve()).catch(() => {}).then(() => savePreferences(prefs, true));
    preferencesWrite = write;
    try {
        await write;
    } catch (err) {
        if (preferencesWrite === write) pendingPrefsToPersist ??= prefs;
        throw err;
    } finally {
        if (preferencesWrite === write) preferencesWrite = null;
    }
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
            activeCoalescedSession = null;
        }
        return;
    }

    const endedAt = Math.min(nowMs, idleDeadline);
    trackerSliceStartMs = endSlice ? 0 : nowMs;
    const deviceId = cachedDeviceId || (await ensureIdentity()).deviceId;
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
            const dateKey = toLocalDateKey(start);
            if (
                activeCoalescedSession &&
                activeCoalescedSession.bookId === bookId &&
                activeCoalescedSession.dateKey === dateKey
            ) {
                activeCoalescedSession = {
                    ...activeCoalescedSession,
                    durationSec: activeCoalescedSession.durationSec + seconds,
                };
                sessions.push({
                    id: activeCoalescedSession.id,
                    bookId,
                    dateKey,
                    durationSec: activeCoalescedSession.durationSec,
                    startedAt: activeCoalescedSession.startedAt,
                    endedAt: end,
                    deviceId,
                    synced: false,
                });
            } else {
                const newId = `rs_${end}_${Math.random().toString(36).slice(2, 8)}`;
                activeCoalescedSession = {
                    id: newId,
                    bookId,
                    dateKey,
                    startedAt: start,
                    durationSec: seconds,
                };
                sessions.push({
                    id: newId,
                    bookId,
                    dateKey,
                    durationSec: seconds,
                    startedAt: start,
                    endedAt: end,
                    deviceId,
                    synced: false,
                });
            }
        }
        start = end;
    }
    if (endSlice) {
        activeCoalescedSession = null;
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
    if (!pendingProgressRecord) return progressWrite ?? undefined;
    const record = pendingProgressRecord;
    pendingProgressRecord = null;
    libraryStore.setState(prev => ({
        progressMap: { ...prev.progressMap, [record.bookId]: record },
    }));
    const write = (progressWrite ?? Promise.resolve()).catch(() => {}).then(() => putReadingProgress(record));
    progressWrite = write;
    try {
        await write;
    } finally {
        if (progressWrite === write) progressWrite = null;
    }
    notifyPendingChanged();
    notifySyncNeeded();
}

export async function hydrateReaderStore(): Promise<void> {
    const snap = await loadReaderBootstrapSnapshot();
    if (snap.deviceId) {
        cachedDeviceId = snap.deviceId;
    }
    if (snap.deviceName) {
        cachedDeviceName = snap.deviceName;
        deviceNameLoaded = true;
    }
    await ensureIdentity();
    const activeBookId = readerStore.getState().activeBookId;
    readerStore.setState({
        preferences: snap.preferences,
        importedFonts: snap.importedFonts,
        allAnnotations: snap.allAnnotations,
        activeBookAnnotations: activeBookId
            ? snap.allAnnotations.filter(a => a.bookId === activeBookId)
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
        preferences: pendingPrefsToPersist || preferencesWrite ? prev.preferences : preferences,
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

let openBookNonce = 0;

export async function openBookInReader(bookId: BookId): Promise<boolean> {
    const myOpenNonce = ++openBookNonce;
    const previous = readerStore.getState().activeBookId;
    const flush = Promise.all([
        flushPendingProgress(),
        previous ? flushReadingSession(Date.now(), 1) : undefined,
    ]);
    stopTracker();
    activeCoalescedSession = null;
    previewBookId = null;
    ++searchNonce;
    activeSearchCancel?.();
    activeSearchCancel = null;
    const unified = computeUnifiedBooks(libraryStore.getState()).find(b => b.id === bookId) ?? null;
    readerStore.setState({
        activeBookId: bookId,
        activeBook: unified,
        activeBookAnnotations: [],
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
        await flush;
        if (myOpenNonce !== openBookNonce) return false;
        // Fast path for locally cached books: fetch payload + progress + meta + this book's annotations in parallel
        const [initialPayload, savedProgress, initialMeta, bookAnnotations] = await Promise.all([
            getBookPayload(bookId),
            getReadingProgress(bookId),
            getBookMeta(bookId),
            listBookAnnotations(bookId),
        ]);

        if (myOpenNonce !== openBookNonce) return false;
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

        // Guard against user closing/switching/re-opening while awaiting download
        if (myOpenNonce !== openBookNonce || readerStore.getState().activeBookId !== bookId) {
            return false;
        }

        // Promote unread -> reading and update in-memory shelf order synchronously (0ms),
        // then persist to IndexedDB in the background without blocking reader render!
        if (meta) {
            const now = Date.now();
            const promotedFromUnread = meta.readingStatus === 'unread';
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
            void patchExistingBook(bookId, markOpened)
                .then(updated => {
                    if (promotedFromUnread || updated?.stateDirty) {
                        notifyPendingChanged();
                        notifySyncNeeded();
                    }
                })
                .catch(() => {});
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
        if (myOpenNonce !== openBookNonce || readerStore.getState().activeBookId !== bookId) {
            return false;
        }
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
    const closing = ++openBookNonce;
    // Capture the old book synchronously. Late I/O must never close its successor.
    const flush = Promise.all([flushPendingPreferences(), flushPendingProgress(), flushReadingSession(Date.now(), 1)]);
    previewBookId = null;
    stopTracker();
    activeCoalescedSession = null;
    ++searchNonce;
    activeSearchCancel?.();
    activeSearchCancel = null;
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
    await flush;
    if (closing === openBookNonce) await refreshProgressMapFromStorage();
    notifySyncNeeded();
}

export function resumeReaderProgress(): void {
    previewBookId = null;
}

export function navigateReaderTo(
    locator: ReadingLocator,
    options: {
        recordHistory?: boolean;
        immediate?: boolean;
        explicitBlock?: boolean;
        preserveProgress?: boolean;
    } = {},
): void {
    const state = readerStore.getState();
    if (!state.activeBookId || !state.payload || state.loadError) return;

    previewBookId = options.preserveProgress ? state.activeBookId : null;
    let nextHistory = state.locationHistory;
    if (options.recordHistory !== false && state.currentLocator) {
        const chapterChanged = state.currentLocator.chapterIndex !== locator.chapterIndex;
        const pctChanged = Math.abs(state.currentLocator.percentage - locator.percentage) >= 0.008;
        const blockChanged =
            state.currentLocator.chapterIndex === locator.chapterIndex &&
            Math.abs(state.currentLocator.blockIndex - locator.blockIndex) >= 2;
        if (chapterChanged || pctChanged || blockChanged) {
            nextHistory = [...state.locationHistory.slice(-19), state.currentLocator];
        }
    }

    const explicitBlock =
        options.explicitBlock ??
        ((locator.charLength !== undefined && locator.charLength > 0) ||
            locator.charOffset > 0);

    readerStore.setState({
        locationHistory: nextHistory,
        ...(options.preserveProgress ? { currentLocator: locator } : {}),
        navigationCommand: { nonce: ++navNonce, locator, explicitBlock },
    });

    if (!options.preserveProgress) {
        void updateReaderProgress(locator, options.immediate ?? true);
    }
}

export function jumpBackInReader(): boolean {
    const state = readerStore.getState();
    if (state.locationHistory.length === 0) return false;
    const prev = state.locationHistory[state.locationHistory.length - 1];
    resumeReaderProgress();
    readerStore.setState({
        locationHistory: state.locationHistory.slice(0, -1),
        navigationCommand: {
            nonce: ++navNonce,
            locator: prev,
            explicitBlock: prev.blockOffsetRatio !== undefined || prev.charLength ? true : undefined,
        },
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
    if (previewBookId === bookId) {
        // Renderer layout and programmatic scroll events are not reading activity.
        readerStore.setState({ currentLocator: locator });
        return;
    }

    markReadingActivity();
    const currentOpen = openBookNonce;
    const { deviceId, deviceName } =
        cachedDeviceId && deviceNameLoaded
            ? { deviceId: cachedDeviceId, deviceName: cachedDeviceName }
            : await ensureIdentity();
    if (currentOpen !== openBookNonce || previewBookId === bookId) return;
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

async function refreshAnnotations(changed = true): Promise<void> {
    const allAnnotations = await listAllAnnotations();
    readerStore.setState(({ activeBookId }) => ({
        allAnnotations,
        activeBookAnnotations: allAnnotations.filter(a => a.bookId === activeBookId),
    }));
    if (changed) {
        notifyPendingChanged();
        notifySyncNeeded();
    }
}

function bookmarkAtCurrent(note = ''): AnnotationRecord | null {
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
    return record;
}

export async function addBookmarkAtCurrent(note = ''): Promise<AnnotationRecord | null> {
    const record = bookmarkAtCurrent(note);
    if (!record) return null;
    await putAnnotation(record);
    await refreshAnnotations();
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
    await refreshAnnotations();
    return record;
}

export async function updateAnnotationEntry(
    id: string,
    patch: { color?: HighlightColor | null; note?: string },
): Promise<void> {
    const updated = await editAnnotation(id, patch);
    await refreshAnnotations(Boolean(updated));
}

export async function toggleBookmarkAtCurrent(): Promise<{
    action: 'added' | 'removed';
    annotation: AnnotationRecord;
} | null> {
    const record = bookmarkAtCurrent();
    if (!record) return null;
    const annotation = await toggleStoredBookmark(record);
    await refreshAnnotations();
    return { action: annotation.deletedAt === null ? 'added' : 'removed', annotation };
}

export async function restoreAnnotationEntry(record: AnnotationRecord): Promise<void> {
    const restored = await restoreDeletedAnnotation(record);
    await refreshAnnotations(Boolean(restored));
}

export async function resetReaderPreferencesToDefaults(): Promise<void> {
    const cur = readerStore.getState().preferences;
    await updateReaderPreferences({
        ...DEFAULT_READER_PREFERENCES,
        locale: cur.locale,
        shelfColumns: cur.shelfColumns,
        toolbarConfig: cur.toolbarConfig,
        backgroundImage: {
            ...DEFAULT_READER_PREFERENCES.backgroundImage,
            enabled: false,
            dataUrl: '',
            assetId: undefined,
        },
    });
}

export async function removeAnnotationEntry(id: string): Promise<AnnotationRecord | undefined> {
    const deleted = await softDeleteAnnotation(id);
    await refreshAnnotations(Boolean(deleted));
    return deleted;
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
        backgroundImage: (() => {
            if (!patch.backgroundImage) return current.backgroundImage;
            const mergedBg = { ...current.backgroundImage, ...patch.backgroundImage };
            if (patch.backgroundImage.dataUrl === '' && !patch.backgroundImage.assetId) {
                delete mergedBg.assetId;
            }
            return mergedBg;
        })(),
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

    pendingPrefsToPersist = next;
    await flushPendingPreferences();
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
    // Cancel any superseded in-flight worker listener immediately so promises and closures never leak.
    activeSearchCancel?.();
    activeSearchCancel = null;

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

    const needsCrossScript = state.payload.format !== 'pdf' && hasCjkCharacters(query);
    const textScript = state.preferences.textScript ?? 'zh-Hans';

    const runMainThreadSearch = async (prebuilt?: SearchableChapter[]): Promise<SearchHit[]> => {
        const fallbackChapters = prebuilt ?? buildSearchableChapters(state.payload!, state.pdfPageTexts);
        if (needsCrossScript) {
            const [toHans, displayConv] = await Promise.all([
                ensureScriptConverter('zh-Hans').catch(() => undefined),
                ensureScriptConverter(textScript).catch(() => undefined),
            ]);
            return searchBookChapters(fallbackChapters, query, 400, {
                normalize: toHans,
                formatDisplay: displayConv,
            });
        }
        return searchBookChapters(fallbackChapters, query);
    };

    let hits: SearchHit[] = [];
    try {
        if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
            if (!searchWorker) {
                try {
                    searchWorker = new Worker(new URL('../workers/search.worker.ts', import.meta.url), {
                        type: 'module',
                    });
                    indexedWorkerSignature = '';
                } catch {
                    searchWorker = null;
                }
            }
            if (searchWorker) {
                const workerRef = searchWorker;
                const needIndex = indexedWorkerSignature !== signature;
                const chapters = needIndex
                    ? buildSearchableChapters(state.payload, state.pdfPageTexts)
                    : undefined;
                hits = await new Promise<SearchHit[]>(resolve => {
                    let settled = false;
                    const cleanup = () => {
                        workerRef.removeEventListener('message', onMsg);
                        workerRef.removeEventListener('error', onErr);
                        workerRef.removeEventListener('messageerror', onErr);
                        if (activeSearchCancel === cancel) {
                            activeSearchCancel = null;
                        }
                    };
                    const cancel = () => {
                        if (settled) return;
                        settled = true;
                        cleanup();
                        resolve([]);
                    };
                    const onMsg = (
                        ev: MessageEvent<{ id?: number; hits?: SearchHit[]; cancelled?: boolean; failed?: boolean } | SearchHit[]>,
                    ) => {
                        if (settled) return;
                        const payload = ev.data;
                        if (Array.isArray(payload)) {
                            settled = true;
                            cleanup();
                            resolve(payload);
                            return;
                        }
                        if (payload?.id !== nonce) return;
                        if (payload.failed) {
                            void onErr();
                            return;
                        }
                        settled = true;
                        cleanup();
                        resolve(payload.hits ?? []);
                    };
                    const onErr = async () => {
                        if (settled) return;
                        settled = true;
                        cleanup();
                        if (searchWorker === workerRef) {
                            searchWorker.terminate();
                            searchWorker = null;
                            indexedWorkerSignature = '';
                        }
                        try {
                            resolve(await runMainThreadSearch(chapters));
                        } catch {
                            resolve([]);
                        }
                    };
                    activeSearchCancel = cancel;
                    workerRef.addEventListener('message', onMsg);
                    workerRef.addEventListener('error', onErr);
                    workerRef.addEventListener('messageerror', onErr);
                    try {
                        if (chapters) {
                            workerRef.postMessage({ type: 'index', bookKey, chapters });
                            indexedWorkerSignature = signature;
                        }
                        workerRef.postMessage({ type: 'search', id: nonce, bookKey, query, crossScript: needsCrossScript });
                    } catch {
                        void onErr();
                    }
                });
                if (
                    needsCrossScript &&
                    hits.length > 0 &&
                    textScript !== 'original' &&
                    nonce === searchNonce
                ) {
                    const displayConv = await ensureScriptConverter(textScript).catch(() => (text: string) => text);
                    hits = hits.map(h => {
                        const excerpt = displayConv(h.excerpt);
                        return {
                            ...h,
                            chapterTitle: displayConv(h.chapterTitle),
                            excerpt,
                            locator: {
                                ...h.locator,
                                snippet: excerpt.slice(0, 180),
                            },
                        };
                    });
                }
            } else {
                hits = await runMainThreadSearch();
            }
        } else {
            hits = await runMainThreadSearch();
        }
    } catch {
        hits = [];
    } finally {
        if (state.payload.format === 'pdf') {
            const pages = Math.max(state.pdfNumPages, state.pdfPageTexts.length, 1);
            for (const hit of hits) hit.locator.percentage = (hit.locator.chapterIndex + 1) / pages;
        }
        if (nonce === searchNonce && readerStore.getState().activeBookId === bookKey) {
            readerStore.setState({ searchHits: hits, isSearching: false });
        }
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
