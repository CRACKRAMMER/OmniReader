import { bookStateForWire, bookStateTime, type StoredBookState } from '../storage/bookState.ts';
import { reqToPromise, runTx, STORES } from '../storage/db.ts';
import { mergeReaderPreferences } from '../storage/repositories.ts';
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

            return {
                schema_version: LOCAL_BACKUP_SCHEMA_VERSION,
                app: 'OmniReader',
                exported_at: Date.now(),
                preferences: mergeReaderPreferences(prefRow?.value),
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
                    color: a.color,
                    quote: a.quote,
                    note: a.note,
                    locator: a.locator,
                    createdAt: a.createdAt,
                    updatedAt: a.updatedAt,
                    deletedAt: a.deletedAt,
                })),
                reading_sessions: sessions.map(rs => ({
                    id: rs.id,
                    bookId: rs.bookId,
                    dateKey: rs.dateKey,
                    durationSec: rs.durationSec,
                    startedAt: rs.startedAt,
                    endedAt: rs.endedAt,
                    deviceId: rs.deviceId,
                })),
            };
        },
    );
}

function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validate and non-destructively merge an exported OmniReader JSON backup into IndexedDB.
 * Newer `updatedAt` wins for progress/annotations/collections/states/preferences;
 * reading sessions merge idempotently via `max(durationSec)`.
 */
export async function importLocalBackupSnapshot(raw: unknown): Promise<LocalBackupImportStats> {
    if (!isObject(raw)) {
        throw new Error('Invalid backup file: expected a JSON object');
    }
    if (raw.schema_version !== LOCAL_BACKUP_SCHEMA_VERSION) {
        throw new Error(
            `Unsupported backup schema version: ${String(raw.schema_version ?? 'unknown')}`,
        );
    }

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
        ],
        'readwrite',
        async s => {
            for (const item of cols) {
                if (!isObject(item) || typeof item.id !== 'string' || typeof item.name !== 'string') {
                    continue;
                }
                const updatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : Date.now();
                const cur = (await reqToPromise(
                    s[STORES.COLLECTIONS].get(item.id),
                )) as CollectionRecord | undefined;
                if (!cur || updatedAt > cur.updatedAt) {
                    await reqToPromise(
                        s[STORES.COLLECTIONS].put({
                            id: item.id,
                            name: item.name,
                            description: typeof item.description === 'string' ? item.description : '',
                            sortOrder: typeof item.sortOrder === 'number' ? item.sortOrder : 0,
                            updatedAt,
                            deletedAt: typeof item.deletedAt === 'number' ? item.deletedAt : null,
                            dirty: true,
                        } satisfies CollectionRecord),
                    );
                    stats.collectionsMerged++;
                }
            }

            if (bookStates.length > 0) {
                const syncedRow = (await reqToPromise(
                    s[STORES.KV_SETTINGS].get(SYNCED_BOOK_STATES_KV),
                )) as KvEntry<Record<BookId, StoredBookState>> | undefined;
                const syncedMap: Record<BookId, StoredBookState> = { ...(syncedRow?.value ?? {}) };

                for (const item of bookStates) {
                    if (
                        !isObject(item) ||
                        typeof item.book_key !== 'string' ||
                        typeof item.reading_status !== 'string'
                    ) {
                        continue;
                    }
                    const updatedAt = typeof item.updated_at === 'number' ? item.updated_at : Date.now();
                    const collectionIds = Array.isArray(item.collection_ids)
                        ? item.collection_ids.filter((x): x is string => typeof x === 'string')
                        : [];
                    const validStatus =
                        item.reading_status === 'reading' || item.reading_status === 'finished'
                            ? item.reading_status
                            : 'unread';

                    const prevSynced = syncedMap[item.book_key];
                    const meta = (await reqToPromise(
                        s[STORES.BOOK_META].get(item.book_key),
                    )) as BookMeta | undefined;
                    if (prevSynced && updatedAt <= prevSynced.updated_at) continue;
                    if (meta && updatedAt <= bookStateTime(meta)) continue;
                    syncedMap[item.book_key] = {
                        book_key: item.book_key,
                        reading_status: validStatus,
                        collection_ids: collectionIds,
                        updated_at: updatedAt,
                        ...(!meta ? { pendingRestore: true } : {}),
                    };
                    stats.bookStatesMerged++;
                    if (meta) {
                        await reqToPromise(
                            s[STORES.BOOK_META].put({
                                ...meta,
                                readingStatus: validStatus,
                                collectionIds,
                                updatedAt: Math.max(meta.updatedAt, updatedAt),
                                stateUpdatedAt: updatedAt,
                                stateDirty: true,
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

            for (const item of progressList) {
                if (!isObject(item) || typeof item.bookId !== 'string' || !isObject(item.locator)) {
                    continue;
                }
                const updatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : Date.now();
                const cur = (await reqToPromise(
                    s[STORES.READING_PROGRESS].get(item.bookId),
                )) as ReadingProgressRecord | undefined;
                if (!cur || updatedAt > cur.updatedAt) {
                    await reqToPromise(
                        s[STORES.READING_PROGRESS].put({
                            bookId: item.bookId,
                            locator: item.locator as unknown as ReadingProgressRecord['locator'],
                            deviceId: typeof item.deviceId === 'string' ? item.deviceId : 'backup',
                            deviceName:
                                typeof item.deviceName === 'string' ? item.deviceName : 'Backup',
                            updatedAt,
                            dirty: true,
                        } satisfies ReadingProgressRecord),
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
                const updatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : Date.now();
                const cur = (await reqToPromise(
                    s[STORES.ANNOTATIONS].get(item.id),
                )) as AnnotationRecord | undefined;
                if (!cur || updatedAt > cur.updatedAt) {
                    const kind = item.kind === 'bookmark' ? 'bookmark' : 'highlight';
                    const color =
                        item.color === 'amber' ||
                        item.color === 'sage' ||
                        item.color === 'rose' ||
                        item.color === 'sky'
                            ? item.color
                            : null;
                    await reqToPromise(
                        s[STORES.ANNOTATIONS].put({
                            id: item.id,
                            bookId: item.bookId,
                            kind,
                            color,
                            quote: typeof item.quote === 'string' ? item.quote : '',
                            note: typeof item.note === 'string' ? item.note : '',
                            locator: item.locator as unknown as AnnotationRecord['locator'],
                            createdAt:
                                typeof item.createdAt === 'number' ? item.createdAt : updatedAt,
                            updatedAt,
                            deletedAt: typeof item.deletedAt === 'number' ? item.deletedAt : null,
                            dirty: true,
                        } satisfies AnnotationRecord),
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
                    typeof item.durationSec === 'number' && item.durationSec > 0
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
                        s[STORES.READING_SESSIONS].put({
                            id: item.id,
                            bookId: item.bookId,
                            dateKey: item.dateKey,
                            durationSec,
                            startedAt,
                            endedAt,
                            deviceId: typeof item.deviceId === 'string' ? item.deviceId : 'backup',
                            synced: false,
                        } satisfies ReadingSessionRecord),
                    );
                    stats.sessionsMerged++;
                } else if (durationSec > cur.durationSec || endedAt > cur.endedAt) {
                    await reqToPromise(
                        s[STORES.READING_SESSIONS].put({
                            ...cur,
                            durationSec: Math.max(cur.durationSec, durationSec),
                            startedAt: Math.min(cur.startedAt, startedAt),
                            endedAt: Math.max(cur.endedAt, endedAt),
                            synced: false,
                        }),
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
                    typeof incomingPrefs.updatedAt === 'number'
                        ? incomingPrefs.updatedAt
                        : Date.now();
                if (incomingUpdatedAt > localUpdatedAt) {
                    const localBg = prefRow?.value?.backgroundImage;
                    const incomingBg = incomingPrefs.backgroundImage;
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
                                ...incomingPrefs,
                                ...(preservedBg ? { backgroundImage: preservedBg } : {}),
                                updatedAt: incomingUpdatedAt,
                            }),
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
