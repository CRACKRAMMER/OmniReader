import type { ReadingLocator, SyncResponse } from '../types/index.ts';

function isObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isKey(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 &&
        !['__proto__', 'constructor', 'prototype'].includes(value);
}

const index = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const fraction = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 1;

export function validReadingLocator(value: unknown): value is ReadingLocator {
    return isObject(value) && index(value.chapterIndex) && index(value.blockIndex) &&
        index(value.charOffset) && (value.charLength === undefined || index(value.charLength)) &&
        fraction(value.percentage) && fraction(value.blockProgress) &&
        (value.blockOffsetRatio === undefined || fraction(value.blockOffsetRatio)) &&
        (value.chapterTitle === undefined || typeof value.chapterTitle === 'string') &&
        (value.snippet === undefined || typeof value.snippet === 'string') &&
        (value.pdfRects === undefined || (Array.isArray(value.pdfRects) && value.pdfRects.every(rect =>
            isObject(rect) && [rect.x, rect.y, rect.w, rect.h].every(Number.isFinite))));
}

// A successful page also acknowledges outbound edits. Check the complete response
// before allowing the storage transaction to mark anything as synchronized.
export function validSyncPage(page: SyncResponse, cursor: number): boolean {
    if (!page || !index(page.head_seq) || page.head_seq < cursor ||
        typeof page.has_more !== 'boolean' || !index(page.server_time) ||
        (page.catalog_version !== undefined && typeof page.catalog_version !== 'string') ||
        (page.public_catalog_seq !== undefined && !index(page.public_catalog_seq)) ||
        (page.user_catalog_seq !== undefined && !index(page.user_catalog_seq)) ||
        !isObject(page.deltas)) return false;
    const { collections, book_states, reading_progress, annotations, reading_sessions, preferences } = page.deltas;
    return (collections === undefined || (Array.isArray(collections) && collections.every(c =>
        c && isKey(c.id) && typeof c.name === 'string' && typeof c.description === 'string' &&
        Number.isFinite(c.sort_order) && index(c.updated_at) && (c.deleted_at === null || index(c.deleted_at))))) &&
        (book_states === undefined || (Array.isArray(book_states) && book_states.every(b =>
            b && isKey(b.book_key) && ['unread', 'reading', 'finished'].includes(b.reading_status) &&
            Array.isArray(b.collection_ids) && b.collection_ids.every(isKey) && index(b.updated_at)))) &&
        (reading_progress === undefined || (Array.isArray(reading_progress) && reading_progress.every(p =>
            p && isKey(p.book_key) && validReadingLocator(p.locator) && index(p.updated_at) &&
            typeof p.device_id === 'string' && typeof p.device_name === 'string'))) &&
        (annotations === undefined || (Array.isArray(annotations) && annotations.every(a =>
            a && isKey(a.id) && isKey(a.book_key) && validReadingLocator(a.locator) &&
            ['bookmark', 'highlight'].includes(a.kind) &&
            (a.color == null || ['amber', 'sage', 'rose', 'sky'].includes(a.color)) &&
            typeof a.note === 'string' && typeof a.quote === 'string' &&
            index(a.created_at) && index(a.updated_at) && (a.deleted_at === null || index(a.deleted_at))))) &&
        (reading_sessions === undefined || (Array.isArray(reading_sessions) && reading_sessions.every(s =>
            s && isKey(s.id) && isKey(s.book_key) && isKey(s.date_key) && index(s.duration_sec) && s.duration_sec > 0 && s.duration_sec <= 86400 &&
            index(s.started_at) && index(s.ended_at) && typeof s.device_id === 'string'))) &&
        (preferences == null || (index(preferences.updated_at) && isObject(preferences.preferences)));
}
