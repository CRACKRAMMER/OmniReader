import type {
    BookFormat,
    BookId,
    ReadingSessionRecord,
    ReadingStatus,
    UnifiedBookItem,
} from '../types/index.ts';
import { listReadingSessions } from '../storage/repositories.ts';
import { createStore } from './createStore.ts';
import { computeUnifiedBooks, libraryStore } from './libraryStore.ts';

export interface DailyStatPoint {
    dateKey: string;
    label: string;
    durationSec: number;
}

export interface BookStatEntry {
    bookId: BookId;
    title: string;
    author: string;
    format: BookFormat;
    durationSec: number;
    percentage: number;
    readingStatus: ReadingStatus;
}

export interface StatsState {
    loading: boolean;
    sessions: ReadingSessionRecord[];
    todaySec: number;
    totalSec: number;
    streakDays: number;
    dailySeries: DailyStatPoint[];
    bookBreakdown: BookStatEntry[];
    statusCounts: {
        unread: number;
        reading: number;
        finished: number;
        totalBooks: number;
    };
}

export function formatDurationCompact(sec: number): string {
    if (sec < 60) return `${sec}s`;
    const mins = Math.round(sec / 60);
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function toLocalDateKey(ts: number): string {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

export function aggregateReadingStats(
    sessions: ReadingSessionRecord[],
    books: UnifiedBookItem[],
    now = Date.now(),
): Omit<StatsState, 'loading' | 'sessions'> {
    const todayKey = toLocalDateKey(now);
    const byDate = new Map<string, number>();
    const byBook = new Map<BookId, number>();

    let totalSec = 0;
    for (const s of sessions) {
        if (s.durationSec <= 0) continue;
        totalSec += s.durationSec;
        byDate.set(s.dateKey, (byDate.get(s.dateKey) ?? 0) + s.durationSec);
        byBook.set(s.bookId, (byBook.get(s.bookId) ?? 0) + s.durationSec);
    }

    const todaySec = byDate.get(todayKey) ?? 0;

    // 14-day trailing series ending today
    const dailySeries: DailyStatPoint[] = [];
    const baseDate = new Date(now);
    baseDate.setHours(12, 0, 0, 0);
    for (let offset = 13; offset >= 0; offset--) {
        const d = new Date(baseDate.getTime() - offset * 86_400_000);
        const dateKey = toLocalDateKey(d.getTime());
        dailySeries.push({
            dateKey,
            label: dateKey.slice(5).replace('-', '/'),
            durationSec: byDate.get(dateKey) ?? 0,
        });
    }

    // Current consecutive reading streak ending today or yesterday
    let streakDays = 0;
    const checkStartOffset = (byDate.get(todayKey) ?? 0) > 0 ? 0 : 1;
    for (let i = checkStartOffset; i < 3650; i++) {
        const d = new Date(baseDate.getTime() - i * 86_400_000);
        const key = toLocalDateKey(d.getTime());
        if ((byDate.get(key) ?? 0) > 0) {
            streakDays++;
        } else {
            break;
        }
    }

    const bookMap = new Map(books.map(b => [b.id, b]));
    const bookBreakdown: BookStatEntry[] = Array.from(byBook.entries())
        .map(([bookId, durationSec]) => {
            const book = bookMap.get(bookId);
            return {
                bookId,
                title: book?.title ?? bookId,
                author: book?.author ?? '',
                format: book?.format ?? 'txt',
                durationSec,
                percentage: book?.progressPercentage ?? 0,
                readingStatus: book?.readingStatus ?? 'reading',
            };
        })
        .sort((a, b) => b.durationSec - a.durationSec);

    let unread = 0;
    let reading = 0;
    let finished = 0;
    for (const book of books) {
        if (book.readingStatus === 'finished') finished++;
        else if (book.readingStatus === 'reading') reading++;
        else unread++;
    }

    return {
        todaySec,
        totalSec,
        streakDays,
        dailySeries,
        bookBreakdown,
        statusCounts: {
            unread,
            reading,
            finished,
            totalBooks: books.length,
        },
    };
}

export const statsStore = createStore<StatsState>({
    loading: false,
    sessions: [],
    todaySec: 0,
    totalSec: 0,
    streakDays: 0,
    dailySeries: [],
    bookBreakdown: [],
    statusCounts: { unread: 0, reading: 0, finished: 0, totalBooks: 0 },
});

let prevLibSnapshot = {
    localMetas: libraryStore.getState().localMetas,
    remoteCatalogs: libraryStore.getState().remoteCatalogs,
    progressMap: libraryStore.getState().progressMap,
    syncedBookStates: libraryStore.getState().syncedBookStates,
    activeTab: libraryStore.getState().activeTab,
};
let progressStale = false;

libraryStore.subscribe(() => {
    const lib = libraryStore.getState();
    const coreChanged =
        lib.localMetas !== prevLibSnapshot.localMetas ||
        lib.remoteCatalogs !== prevLibSnapshot.remoteCatalogs ||
        lib.syncedBookStates !== prevLibSnapshot.syncedBookStates;
    const progressChanged = lib.progressMap !== prevLibSnapshot.progressMap;
    const enteredStats = lib.activeTab === 'stats' && prevLibSnapshot.activeTab !== 'stats';

    if (!coreChanged && !progressChanged && !enteredStats) {
        return;
    }

    // Avoid O(books + sessions) stats re-aggregation on every 350ms reading progress tick
    // while the user is not viewing the Stats tab; flush immediately on tab switch or core change.
    if (!coreChanged && progressChanged && lib.activeTab !== 'stats') {
        progressStale = true;
        prevLibSnapshot = {
            ...prevLibSnapshot,
            progressMap: lib.progressMap,
            activeTab: lib.activeTab,
        };
        return;
    }

    if (enteredStats && !progressStale && !coreChanged && !progressChanged) {
        prevLibSnapshot = { ...prevLibSnapshot, activeTab: lib.activeTab };
        return;
    }

    progressStale = false;
    prevLibSnapshot = {
        localMetas: lib.localMetas,
        remoteCatalogs: lib.remoteCatalogs,
        progressMap: lib.progressMap,
        syncedBookStates: lib.syncedBookStates,
        activeTab: lib.activeTab,
    };
    const current = statsStore.getState();
    const unified = computeUnifiedBooks(lib);
    const computed = aggregateReadingStats(current.sessions, unified);
    statsStore.setState({ ...computed });
});

export async function hydrateReadingStats(): Promise<void> {
    statsStore.setState({ loading: true });
    try {
        const sessions = await listReadingSessions();
        const unified = computeUnifiedBooks(libraryStore.getState());
        const computed = aggregateReadingStats(sessions, unified);
        statsStore.setState({
            loading: false,
            sessions,
            ...computed,
        });
    } catch {
        statsStore.setState({ loading: false });
    }
}
