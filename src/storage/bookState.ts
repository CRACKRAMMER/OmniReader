import type { BookMeta, WireBookState } from '../types/index.ts';

// Local-only marker for a restored state whose file has not been imported yet.
export type StoredBookState = WireBookState & { pendingRestore?: boolean };

export function bookStateTime(meta: BookMeta): number {
    if (meta.stateUpdatedAt !== undefined) return meta.stateUpdatedAt;
    // Older imports stamped the default state with the time the file was cached.
    const untouched = meta.addedAt !== undefined && meta.addedAt === meta.updatedAt &&
        !meta.stateDirty && (meta.readingStatus ?? 'unread') === 'unread' && !meta.collectionIds?.length;
    return untouched ? 0 : meta.updatedAt ?? 0;
}

export function bookStateForWire(meta: BookMeta): WireBookState {
    return {
        book_key: meta.id,
        reading_status: meta.readingStatus ?? 'unread',
        collection_ids: meta.collectionIds ?? [],
        updated_at: bookStateTime(meta),
    };
}
