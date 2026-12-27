import type { SyncChangesPayload, WireAnnotation, WireCollection } from '../types/index.ts';
import { validReadingLocator } from './syncValidation.ts';

// OBLP v1 request limits are in UTF-8 bytes. Reserve enough space for the
// envelope, including two escaped device fields and a 16-digit cursor.
const MAX_CHANGES_BYTES = 4 * 1024 * 1024 - 4096;
const encoder = new TextEncoder();
export const utf8Length = (value: string): number => encoder.encode(value).byteLength;
const jsonBytes = (value: unknown) => utf8Length(JSON.stringify(value));
const fits = (value: string, max: number) => typeof value === 'string' && utf8Length(value) <= max;
const key = (value: string, max = 128) => fits(value, max) && value.trim().length > 0;
const time = (value: number) => Number.isSafeInteger(value) && value >= 0;
const deletion = (value: number | null) => value === null || time(value);
const locator = (value: unknown) => validReadingLocator(value) && jsonBytes(value) <= 8192;

export function collectionFitsSync(name: string, description: string) {
    return fits(name, 120) && fits(description, 1000);
}

export function validSyncDevice(id: string, name: string) {
    return key(id) && fits(name, 128);
}

// Deleted items can no longer be shortened in the UI. Keep the identity and
// clocks intact, replacing only fields that would prevent transmitting a deletion.
function collectionForUpload(c: WireCollection): WireCollection {
    if (c.deleted_at == null) return c;
    return {
        ...c,
        name: key(c.name, 120) ? c.name : '-',
        description: fits(c.description, 1000) ? c.description : '',
    };
}

function annotationForUpload(a: WireAnnotation): WireAnnotation {
    if (a.deleted_at == null) return a;
    return {
        ...a,
        quote: fits(a.quote, 4000) ? a.quote : '',
        note: fits(a.note, 10000) ? a.note : '',
        locator: locator(a.locator) ? a.locator : {
            chapterIndex: 0, blockIndex: 0, charOffset: 0, percentage: 0, blockProgress: 0,
        },
    };
}

function emptyChanges() {
    return {
        collections: [], book_states: [], reading_progress: [], annotations: [], reading_sessions: [],
    } as Required<Omit<SyncChangesPayload, 'preferences'>> & Pick<SyncChangesPayload, 'preferences'>;
}

/** Split one snapshot so an invalid item cannot prevent other changes from syncing. */
export function splitSyncChanges(payload: SyncChangesPayload) {
    const batches: SyncChangesPayload[] = [];
    let current = emptyChanges();
    const overhead = jsonBytes(current);
    let size = overhead;
    let skipped = 0;
    const next = () => {
        batches.push(current);
        current = emptyChanges();
        size = overhead;
    };

    type Field = Exclude<keyof SyncChangesPayload, 'preferences'>;
    type Row<K extends Field> = NonNullable<SyncChangesPayload[K]>[number];
    function add<K extends Field>(
        field: K, limit: number, valid: (item: Row<K>) => boolean,
        prepare?: (item: Row<K>) => Row<K>,
    ) {
        for (const value of payload[field] ?? []) {
            const row = prepare ? prepare(value) : value;
            if (!valid(row)) {
                skipped++;
                continue;
            }
            const bytes = jsonBytes(row) + 1;
            if (overhead + bytes > MAX_CHANGES_BYTES) {
                skipped++;
                continue;
            }
            if (current[field].length >= limit || size + bytes > MAX_CHANGES_BYTES) next();
            const rows: Row<K>[] = current[field];
            rows.push(row);
            size += bytes;
        }
    }

    add('collections', 500, c => key(c.id) && collectionFitsSync(c.name, c.description) && c.name.trim() !== '' &&
        Number.isSafeInteger(c.sort_order) && time(c.updated_at) && deletion(c.deleted_at), collectionForUpload);
    add('book_states', 2000, b => key(b.book_key, 160) && time(b.updated_at) &&
        ['unread', 'reading', 'finished'].includes(b.reading_status) && Array.isArray(b.collection_ids) &&
        b.collection_ids.length <= 50 && b.collection_ids.every(id => fits(id, 128)));
    add('reading_progress', 2000, p => key(p.book_key, 160) && time(p.updated_at) &&
        locator(p.locator) && fits(p.device_id, 128) && fits(p.device_name, 128));
    add('annotations', 5000, a => key(a.id) && key(a.book_key, 160) &&
        ['bookmark', 'highlight'].includes(a.kind) &&
        (a.color == null || ['amber', 'sage', 'rose', 'sky'].includes(a.color)) &&
        fits(a.quote, 4000) && fits(a.note, 10000) && locator(a.locator) &&
        time(a.created_at) && time(a.updated_at) && deletion(a.deleted_at), annotationForUpload);
    add('reading_sessions', 5000, s => key(s.id) && key(s.book_key, 160) &&
        typeof s.date_key === 'string' && utf8Length(s.date_key) === 10 && fits(s.device_id, 128) &&
        Number.isSafeInteger(s.duration_sec) && s.duration_sec > 0 && s.duration_sec <= 86400 &&
        time(s.started_at) && time(s.ended_at));
    if (payload.preferences) {
        if (!time(payload.preferences.updated_at) || jsonBytes(payload.preferences.preferences) > 64 * 1024) {
            skipped++;
        } else {
            if (size + jsonBytes({ preferences: payload.preferences }) > MAX_CHANGES_BYTES) next();
            current.preferences = payload.preferences;
        }
    }
    // A pull is still needed when there are no local changes to send.
    batches.push(current);
    return { batches, skipped };
}
