import { validReadingLocator } from '../utils/syncValidation.ts';
import { bookStateForWire, bookStateTime, type StoredBookState } from '../storage/bookState.ts';
import { reqToPromise, runTx, STORES } from '../storage/db.ts';
import {
    blobToDataUrl,
    dataUrlToBlob,
    mergeReaderPreferences,
    validPreferenceSnapshot,
    hasPreferenceValues,
    withDirtyFlag,
    withStateDirtyFlag,
    withUnsyncedFlag,
    type BinaryAssetRecord,
} from '../storage/repositories.ts';
import type {
    AnnotationRecord,
    BookId,
    BookMeta,
    CollectionRecord,
    ReaderPreferences,
    ReadingProgressRecord,
    ReadingSessionRecord,
    WireBookState,
} from '../types/index.ts';

const SYNCED_BOOK_STATES_KV = 'synced_book_states_v1';

export const LOCAL_BACKUP_SCHEMA_VERSION = 1;

export interface LocalBackupSnapshot {
    schema_version: 1;
    app: 'OmniReader';
    exported_at: number;
    preferences: ReaderPreferences;
    collections: Array<Omit<CollectionRecord, 'dirty'>>;
    book_states: WireBookState[];
    reading_progress: Array<Omit<ReadingProgressRecord, 'dirty'>>;
    annotations: Array<Omit<AnnotationRecord, 'dirty'>>;
    reading_sessions: Array<Omit<ReadingSessionRecord, 'synced'>>;
}

export interface LocalBackupImportStats {
    collectionsMerged: number;
    bookStatesMerged: number;
    progressMerged: number;
    annotationsMerged: number;
    sessionsMerged: number;
    preferencesRestored: boolean;
}

interface KvEntry<T = unknown> {
    key: string;
    value: T;
}

export async function exportLocalBackupSnapshot(): Promise<LocalBackupSnapshot> {
    const { snapshot, wallpaperAsset } = await runTx(
        [
            STORES.COLLECTIONS,
            STORES.BOOK_META,
            STORES.READING_PROGRESS,
            STORES.ANNOTATIONS,
            STORES.READING_SESSIONS,
            STORES.KV_SETTINGS,
            STORES.ASSETS,
        ],
        'readonly',
        async s => {
            const cols = (await reqToPromise(s[STORES.COLLECTIONS].getAll())) as CollectionRecord[];
            const metas = (await reqToPromise(s[STORES.BOOK_META].getAll())) as BookMeta[];
            const progress = (await reqToPromise(
                s[STORES.READING_PROGRESS].getAll(),
            )) as ReadingProgressRecord[];
            const annotations = (await reqToPromise(
                s[STORES.ANNOTATIONS].getAll(),
            )) as AnnotationRecord[];
            const sessions = (await reqToPromise(
                s[STORES.READING_SESSIONS].getAll(),
            )) as ReadingSessionRecord[];
            const prefRow = (await reqToPromise(
                s[STORES.KV_SETTINGS].get('reader_preferences'),
            )) as KvEntry<Partial<ReaderPreferences>> | undefined;
            const syncedStatesRow = (await reqToPromise(
                s[STORES.KV_SETTINGS].get(SYNCED_BOOK_STATES_KV),
            )) as KvEntry<Record<BookId, StoredBookState>> | undefined;
            const wpRow = (await reqToPromise(
                s[STORES.ASSETS].get('wallpaper:current'),
            )) as BinaryAssetRecord | undefined;

            const stateMap = new Map<BookId, WireBookState>();
            for (const [bookKey, st] of Object.entries(syncedStatesRow?.value ?? {})) {
                stateMap.set(bookKey, {
                    book_key: bookKey,
                    reading_status: st.reading_status,
                    collection_ids: st.collection_ids,
                    updated_at: st.updated_at,
                });
            }
            for (const meta of metas) {
                const existing = stateMap.get(meta.id);
                if (!existing || bookStateTime(meta) >= existing.updated_at) {
                    stateMap.set(meta.id, bookStateForWire(meta));
                }
            }

            const exportedPrefs = mergeReaderPreferences(prefRow?.value);
            if (exportedPrefs.backgroundImage?.assetId) {
                delete exportedPrefs.backgroundImage.assetId;
            }

            const snapshot: LocalBackupSnapshot = {
                schema_version: LOCAL_BACKUP_SCHEMA_VERSION,
                app: 'OmniReader',
                exported_at: Date.now(),
                preferences: exportedPrefs,
                collections: cols.map(c => ({
                    id: c.id,
                    name: c.name,
                    description: c.description,
                    sortOrder: c.sortOrder,
                    updatedAt: c.updatedAt,
                    deletedAt: c.deletedAt,
                })),
                book_states: Array.from(stateMap.values()),
                reading_progress: progress.map(p => ({
                    bookId: p.bookId,
                    locator: p.locator,
                    deviceId: p.deviceId,
                    deviceName: p.deviceName,
                    updatedAt: p.updatedAt,
                })),
                annotations: annotations.map(a => ({
                    id: a.id,
                    bookId: a.bookId,
                    kind: a.kind,
                    color: a.color ?? null,
                    quote: a.quote,
                    note: a.note,
                    locator: a.locator,
                    createdAt: a.createdAt,
                    updatedAt: a.updatedAt,
                    deletedAt: a.deletedAt,
                })),
                reading_sessions: sessions.filter(rs => rs.durationSec > 0).map(rs => ({
                    id: rs.id,
                    bookId: rs.bookId,
                    dateKey: rs.dateKey,
                    durationSec: rs.durationSec,
                    startedAt: rs.startedAt,
                    endedAt: rs.endedAt,
                    deviceId: rs.deviceId,
                })),
            };
            return {
                wallpaperAsset: wpRow,
                snapshot,
            };
        },
    );

    // Hydrate offloaded wallpaper outside the readonly IDB transaction so local JSON backups
    // retain custom wallpapers (cloud sync still strips dataUrl via sanitizeSnapshotForCloud).
    if (!snapshot.preferences.backgroundImage.dataUrl && wallpaperAsset?.blob) {
        snapshot.preferences.backgroundImage.dataUrl = await blobToDataUrl(
            wallpaperAsset.blob,
            wallpaperAsset.mime,
        );
    }
    return snapshot;
}

function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isDangerousObjectKey(key: string): boolean {
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function sanitizeLocator(raw: Record<string, unknown>): ReadingProgressRecord['locator'] {
    const chapterIndex =
        typeof raw.chapterIndex === 'number' && Number.isFinite(raw.chapterIndex)
            ? Math.max(0, Math.floor(raw.chapterIndex))
            : 0;
    const blockIndex =
        typeof raw.blockIndex === 'number' && Number.isFinite(raw.blockIndex)
            ? Math.max(0, Math.floor(raw.blockIndex))
            : 0;
    const charOffset =
        typeof raw.charOffset === 'number' && Number.isFinite(raw.charOffset)
            ? Math.max(0, Math.floor(raw.charOffset))
            : 0;
    const blockProgress =
        typeof raw.blockProgress === 'number' && Number.isFinite(raw.blockProgress)
            ? Math.max(0, Math.min(1, raw.blockProgress))
            : 0;
    const rawPct =
        typeof raw.percentage === 'number' && Number.isFinite(raw.percentage) ? raw.percentage : 0;
    const percentage = Math.max(0, Math.min(1, rawPct));
    const sanitized: ReadingProgressRecord['locator'] = {
        chapterIndex,
        blockIndex,
        charOffset,
        blockProgress,
        percentage,
    };
    if (typeof raw.blockOffsetRatio === 'number' && Number.isFinite(raw.blockOffsetRatio)) {
        sanitized.blockOffsetRatio = Math.max(0, Math.min(1, raw.blockOffsetRatio));
    }
    if (typeof raw.schema_version === 'number' && Number.isFinite(raw.schema_version)) {
        sanitized.schema_version = Math.max(1, Math.floor(raw.schema_version));
    }
    if (typeof raw.charLength === 'number' && Number.isFinite(raw.charLength)) {
        sanitized.charLength = Math.max(0, Math.floor(raw.charLength));
    }
    if (typeof raw.chapterTitle === 'string') {
        sanitized.chapterTitle = raw.chapterTitle.slice(0, 500);
    }
    if (typeof raw.snippet === 'string') {
        sanitized.snippet = raw.snippet.slice(0, 1000);
    }
    if (typeof raw.cfi === 'string') {
        sanitized.cfi = raw.cfi.slice(0, 500);
    }
    if (Array.isArray(raw.pdfRects)) {
        const rects = raw.pdfRects
            .filter(isObject)
            .slice(0, 200)
            .map(r => ({
                x: typeof r.x === 'number' && Number.isFinite(r.x) ? Math.max(0, Math.min(1, r.x)) : 0,
                y: typeof r.y === 'number' && Number.isFinite(r.y) ? Math.max(0, Math.min(1, r.y)) : 0,
                w: typeof r.w === 'number' && Number.isFinite(r.w) ? Math.max(0, Math.min(1, r.w)) : 0,
                h: typeof r.h === 'number' && Number.isFinite(r.h) ? Math.max(0, Math.min(1, r.h)) : 0,
            }));
        if (rects.length > 0) sanitized.pdfRects = rects;
    }
    return sanitized;
}

export interface LocalBackupImportOptions {
    /** When true, overwrite existing local records even if the backup has older timestamps. */
    forceRestore?: boolean;
    /** Cloud state will be written back after the merge, so never silently drop damaged rows. */
    source?: 'local' | 'cloud';
}

function validateCloudSnapshot(raw: Record<string, unknown>): void {
    const validKey = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !isDangerousObjectKey(v);
    const validTime = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    const deletion = (v: unknown) => v === null || validTime(v);
    // A two-way sync writes the merged result back. Never substitute the current time
    // or blank text for absent fields, since this can erase newer records on both sides.
    if (raw.app !== 'OmniReader' || !validTime(raw.exported_at) ||
        !hasPreferenceValues(raw.preferences) || !validTime(raw.preferences.updatedAt)) {
        throw new Error('Invalid cloud snapshot: incomplete metadata or preferences');
    }
    const validators: Record<string, (item: Record<string, unknown>) => boolean> = {
        collections: item => validKey(item.id) && typeof item.name === 'string' &&
            typeof item.description === 'string' && Number.isFinite(item.sortOrder) &&
            validTime(item.updatedAt) && deletion(item.deletedAt),
        book_states: item => validKey(item.book_key) &&
            typeof item.reading_status === 'string' && ['unread', 'reading', 'finished'].includes(item.reading_status) &&
            Array.isArray(item.collection_ids) && item.collection_ids.every(validKey) && validTime(item.updated_at),
        reading_progress: item => validKey(item.bookId) && validReadingLocator(item.locator) &&
            typeof item.deviceId === 'string' && typeof item.deviceName === 'string' && validTime(item.updatedAt),
        annotations: item => validKey(item.id) && validKey(item.bookId) && validReadingLocator(item.locator) &&
            (item.kind === 'bookmark' || item.kind === 'highlight') &&
            ((item.kind === 'bookmark' && item.color === undefined) || item.color === null || (typeof item.color === 'string' && ['amber', 'sage', 'rose', 'sky'].includes(item.color))) &&
            typeof item.note === 'string' && typeof item.quote === 'string' &&
            validTime(item.createdAt) && validTime(item.updatedAt) && deletion(item.deletedAt),
        reading_sessions: item => validKey(item.id) && validKey(item.bookId) && validKey(item.dateKey) &&
            typeof item.durationSec === 'number' && Number.isSafeInteger(item.durationSec) && item.durationSec > 0 && item.durationSec <= 86400 &&
            validTime(item.startedAt) && validTime(item.endedAt) && typeof item.deviceId === 'string',
    };
    for (const [key, validate] of Object.entries(validators)) {
        const rows = raw[key];
        if (!Array.isArray(rows)) throw new Error(`Invalid cloud snapshot: damaged ${key}`);
        const seen = new Set<string>();
        for (const row of rows) {
            if (!isObject(row) || !validate(row)) {
                throw new Error(`Invalid cloud snapshot: damaged ${key}`);
            }
            const id = String(key === 'book_states' ? row.book_key : key === 'reading_progress' ? row.bookId : row.id);
            if (seen.has(id)) throw new Error(`Invalid cloud snapshot: duplicate entry in ${key}`);
            seen.add(id);
        }
    }
}

/**
 * Validate and merge (or force-restore) an exported OmniReader JSON backup into IndexedDB.
 * Newer `updatedAt` wins by default; reading sessions merge idempotently via `max(durationSec)`.
 */
export async function importLocalBackupSnapshot(
    raw: unknown,
    options: LocalBackupImportOptions = {},
): Promise<LocalBackupImportStats> {
    const forceRestore = Boolean(options.forceRestore);
    if (!isObject(raw)) {
        throw new Error('Invalid backup file: expected a JSON object');
    }
    if (raw.schema_version !== LOCAL_BACKUP_SCHEMA_VERSION) {
        throw new Error(
            `Unsupported backup schema version: ${String(raw.schema_version ?? 'unknown')}`,
        );
    }

    if (raw.preferences != null && !validPreferenceSnapshot(raw.preferences)) {
        throw new Error('Invalid backup file: damaged preferences');
    }
    if (options.source === 'cloud') validateCloudSnapshot(raw);
    const cols = Array.isArray(raw.collections) ? raw.collections : [];
    const bookStates = Array.isArray(raw.book_states) ? raw.book_states : [];
    const progressList = Array.isArray(raw.reading_progress) ? raw.reading_progress : [];
    const annotations = Array.isArray(raw.annotations) ? raw.annotations : [];
    const sessions = Array.isArray(raw.reading_sessions) ? raw.reading_sessions : [];
    const incomingPrefs = isObject(raw.preferences)
        ? (raw.preferences as Partial<ReaderPreferences>)
        : null;

    const stats: LocalBackupImportStats = {
        collectionsMerged: 0,
        bookStatesMerged: 0,
        progressMerged: 0,
        annotationsMerged: 0,
        sessionsMerged: 0,
        preferencesRestored: false,
    };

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
            for (const item of cols) {
                if (!isObject(item) || typeof item.id !== 'string' || typeof item.name !== 'string') {
                    continue;
                }
                const updatedAt =
                    typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
                        ? item.updatedAt
                        : Date.now();
                const cur = (await reqToPromise(
                    s[STORES.COLLECTIONS].get(item.id),
                )) as CollectionRecord | undefined;
                if (!cur || forceRestore || updatedAt > cur.updatedAt) {
                    await reqToPromise(
                        s[STORES.COLLECTIONS].put(
                            withDirtyFlag({
                                id: item.id,
                                name: item.name,
                                description: typeof item.description === 'string' ? item.description : '',
                                sortOrder: typeof item.sortOrder === 'number' ? item.sortOrder : 0,
                                updatedAt: forceRestore
                                    ? Math.max(Date.now(), updatedAt, (cur?.updatedAt ?? 0) + 1)
                                    : updatedAt,
                                deletedAt: typeof item.deletedAt === 'number' ? item.deletedAt : null,
                                dirty: true,
                            } satisfies CollectionRecord),
                        ),
                    );
                    stats.collectionsMerged++;
                }
            }

            if (bookStates.length > 0) {
                const syncedRow = (await reqToPromise(
                    s[STORES.KV_SETTINGS].get(SYNCED_BOOK_STATES_KV),
                )) as KvEntry<Record<BookId, StoredBookState>> | undefined;
                const syncedMap = Object.create(null) as Record<BookId, StoredBookState>;
                if (syncedRow?.value && isObject(syncedRow.value)) {
                    for (const [k, v] of Object.entries(syncedRow.value)) {
                        if (!isDangerousObjectKey(k)) {
                            syncedMap[k] = v;
                        }
                    }
                }

                for (const item of bookStates) {
                    if (
                        !isObject(item) ||
                        typeof item.book_key !== 'string' ||
                        !item.book_key ||
                        isDangerousObjectKey(item.book_key) ||
                        typeof item.reading_status !== 'string'
                    ) {
                        continue;
                    }
                    const updatedAt =
                        typeof item.updated_at === 'number' && Number.isFinite(item.updated_at)
                            ? item.updated_at
                            : Date.now();
                    const collectionIds = Array.isArray(item.collection_ids)
                        ? item.collection_ids.filter((x): x is string => typeof x === 'string')
                        : [];
                    const validStatus =
                        item.reading_status === 'reading' || item.reading_status === 'finished'
                            ? item.reading_status
                            : 'unread';

                    const prevSynced = Object.hasOwn(syncedMap, item.book_key)
                        ? syncedMap[item.book_key]
                        : undefined;
                    const meta = (await reqToPromise(
                        s[STORES.BOOK_META].get(item.book_key),
                    )) as BookMeta | undefined;
                    if (!forceRestore && prevSynced && updatedAt <= prevSynced.updated_at) continue;
                    if (!forceRestore && meta && updatedAt <= bookStateTime(meta)) continue;
                    const nextUpdatedAt = forceRestore
                        ? Math.max(Date.now(), updatedAt, (prevSynced?.updated_at ?? 0) + 1, meta ? bookStateTime(meta) + 1 : 0)
                        : updatedAt;
                    syncedMap[item.book_key] = {
                        book_key: item.book_key,
                        reading_status: validStatus,
                        collection_ids: collectionIds,
                        updated_at: nextUpdatedAt,
                        ...(!meta ? { pendingRestore: true } : {}),
                    };
                    stats.bookStatesMerged++;
                    if (meta) {
                        await reqToPromise(
                            s[STORES.BOOK_META].put(
                                withStateDirtyFlag({
                                    ...meta,
                                    readingStatus: validStatus,
                                    collectionIds,
                                    updatedAt: Math.max(meta.updatedAt, nextUpdatedAt),
                                    stateUpdatedAt: nextUpdatedAt,
                                    stateDirty: true,
                                }),
                            ),
                        );
                    }
                }

                const plainSyncedMap: Record<BookId, StoredBookState> = {};
                for (const key of Object.keys(syncedMap)) {
                    plainSyncedMap[key] = syncedMap[key];
                }
                await reqToPromise(
                    s[STORES.KV_SETTINGS].put({
                        key: SYNCED_BOOK_STATES_KV,
                        value: plainSyncedMap,
                    }),
                );
            }

            for (const item of progressList) {
                if (!isObject(item) || typeof item.bookId !== 'string' || !isObject(item.locator)) {
                    continue;
                }
                const updatedAt =
                    typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
                        ? item.updatedAt
                        : Date.now();
                const cur = (await reqToPromise(
                    s[STORES.READING_PROGRESS].get(item.bookId),
                )) as ReadingProgressRecord | undefined;
                if (!cur || forceRestore || updatedAt > cur.updatedAt) {
                    const nextUpdatedAt = forceRestore
                        ? Math.max(Date.now(), updatedAt, (cur?.updatedAt ?? 0) + 1)
                        : updatedAt;
                    await reqToPromise(
                        s[STORES.READING_PROGRESS].put(
                            withDirtyFlag({
                                bookId: item.bookId,
                                locator: sanitizeLocator(item.locator),
                                deviceId: typeof item.deviceId === 'string' ? item.deviceId : 'backup',
                                deviceName:
                                    typeof item.deviceName === 'string' ? item.deviceName : 'Backup',
                                updatedAt: nextUpdatedAt,
                                dirty: true,
                            } satisfies ReadingProgressRecord),
                        ),
                    );
                    stats.progressMerged++;
                }
            }

            for (const item of annotations) {
                if (
                    !isObject(item) ||
                    typeof item.id !== 'string' ||
                    typeof item.bookId !== 'string' ||
                    !isObject(item.locator)
                ) {
                    continue;
                }
                const updatedAt =
                    typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
                        ? item.updatedAt
                        : Date.now();
                const cur = (await reqToPromise(
                    s[STORES.ANNOTATIONS].get(item.id),
                )) as AnnotationRecord | undefined;
                if (!cur || forceRestore || updatedAt > cur.updatedAt) {
                    const kind = item.kind === 'bookmark' ? 'bookmark' : 'highlight';
                    const color =
                        item.color === 'amber' ||
                        item.color === 'sage' ||
                        item.color === 'rose' ||
                        item.color === 'sky'
                            ? item.color
                            : null;
                    const nextUpdatedAt = forceRestore
                        ? Math.max(Date.now(), updatedAt, (cur?.updatedAt ?? 0) + 1)
                        : updatedAt;
                    await reqToPromise(
                        s[STORES.ANNOTATIONS].put(
                            withDirtyFlag({
                                id: item.id,
                                bookId: item.bookId,
                                kind,
                                color,
                                quote: typeof item.quote === 'string' ? item.quote : '',
                                note: typeof item.note === 'string' ? item.note : '',
                                locator: sanitizeLocator(item.locator),
                                createdAt:
                                    typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
                                        ? item.createdAt
                                        : nextUpdatedAt,
                                updatedAt: nextUpdatedAt,
                                deletedAt:
                                    typeof item.deletedAt === 'number' && Number.isFinite(item.deletedAt)
                                        ? item.deletedAt
                                        : null,
                                dirty: true,
                            } satisfies AnnotationRecord),
                        ),
                    );
                    stats.annotationsMerged++;
                }
            }

            for (const item of sessions) {
                if (
                    !isObject(item) ||
                    typeof item.id !== 'string' ||
                    typeof item.bookId !== 'string' ||
                    typeof item.dateKey !== 'string'
                ) {
                    continue;
                }
                const durationSec =
                    typeof item.durationSec === 'number' && Number.isSafeInteger(item.durationSec) && item.durationSec > 0 && item.durationSec <= 86400
                        ? item.durationSec
                        : 0;
                if (durationSec <= 0) continue;
                const startedAt = typeof item.startedAt === 'number' ? item.startedAt : Date.now();
                const endedAt = typeof item.endedAt === 'number' ? item.endedAt : startedAt;
                const cur = (await reqToPromise(
                    s[STORES.READING_SESSIONS].get(item.id),
                )) as ReadingSessionRecord | undefined;
                if (!cur) {
                    await reqToPromise(
                        s[STORES.READING_SESSIONS].put(
                            withUnsyncedFlag({
                                id: item.id,
                                bookId: item.bookId,
                                dateKey: item.dateKey,
                                durationSec,
                                startedAt,
                                endedAt,
                                deviceId: typeof item.deviceId === 'string' ? item.deviceId : 'backup',
                                synced: false,
                            } satisfies ReadingSessionRecord),
                        ),
                    );
                    stats.sessionsMerged++;
                } else if (durationSec > cur.durationSec || endedAt > cur.endedAt) {
                    await reqToPromise(
                        s[STORES.READING_SESSIONS].put(
                            withUnsyncedFlag({
                                ...cur,
                                durationSec: Math.max(cur.durationSec, durationSec),
                                startedAt: Math.min(cur.startedAt, startedAt),
                                endedAt: Math.max(cur.endedAt, endedAt),
                                synced: false,
                            }),
                        ),
                    );
                    stats.sessionsMerged++;
                }
            }

            if (incomingPrefs) {
                const prefRow = (await reqToPromise(
                    s[STORES.KV_SETTINGS].get('reader_preferences'),
                )) as KvEntry<ReaderPreferences> | undefined;
                const localUpdatedAt = prefRow?.value?.updatedAt ?? 0;
                const incomingUpdatedAt =
                    typeof incomingPrefs.updatedAt === 'number' && Number.isFinite(incomingPrefs.updatedAt)
                        ? incomingPrefs.updatedAt
                        : Date.now();
                if (forceRestore || incomingUpdatedAt > localUpdatedAt) {
                    const localBg = prefRow?.value?.backgroundImage;
                    // Only a manual backup may carry wallpaper bytes. Validate them before
                    // moving them into the binary store, and never import a foreign asset ID.
                    const incomingBg = options.source === 'cloud' ? undefined : incomingPrefs.backgroundImage;
                    const safeBg = mergeReaderPreferences({ backgroundImage: incomingBg }).backgroundImage;
                    const offloadedBg = safeBg.dataUrl ? dataUrlToBlob(safeBg.dataUrl) : null;
                    const storedBg = offloadedBg
                        ? { ...safeBg, dataUrl: '', assetId: 'wallpaper:current' }
                        : localBg ?? (options.source === 'cloud' ? undefined : { ...safeBg, enabled: false, dataUrl: '', assetId: undefined });
                    const nextUpdatedAt = forceRestore
                        ? Math.max(Date.now(), incomingUpdatedAt, localUpdatedAt + 1)
                        : incomingUpdatedAt;
                    const mergedNextPrefs = mergeReaderPreferences({
                        ...prefRow?.value,
                        ...incomingPrefs,
                        backgroundImage: storedBg,
                        updatedAt: nextUpdatedAt,
                    });
                    if (
                        !offloadedBg &&
                        !mergedNextPrefs.backgroundImage.dataUrl &&
                        !mergedNextPrefs.backgroundImage.assetId
                    ) {
                        delete mergedNextPrefs.backgroundImage.assetId;
                        await reqToPromise(s[STORES.ASSETS].delete('wallpaper:current'));
                    } else if (offloadedBg) {
                        await reqToPromise(
                            s[STORES.ASSETS].put({
                                id: 'wallpaper:current',
                                mime: offloadedBg.mime,
                                blob: offloadedBg.blob,
                                updatedAt: Date.now(),
                            } satisfies BinaryAssetRecord),
                        );
                    }
                    await reqToPromise(
                        s[STORES.KV_SETTINGS].put({
                            key: 'reader_preferences',
                            value: mergedNextPrefs,
                        }),
                    );
                    await reqToPromise(
                        s[STORES.KV_SETTINGS].put({ key: 'preferences_dirty', value: true }),
                    );
                    stats.preferencesRestored = true;
                }
            }
        },
    );

    return stats;
}
