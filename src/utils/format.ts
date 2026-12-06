import type { RemoteLibraryInfo, ShelfColumns } from '../types/index.ts';

export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatLibraryQuotaParts(
    lib: Pick<RemoteLibraryInfo, 'book_count' | 'max_books' | 'used_bytes' | 'max_bytes'>,
    unlimitedLabel: string,
): { books: string; bytes: string } {
    const books =
        lib.max_books && lib.max_books > 0
            ? `${lib.book_count}/${lib.max_books}`
            : `${lib.book_count}/${unlimitedLabel}`;
    const used = formatBytes(lib.used_bytes ?? 0);
    const bytes =
        lib.max_bytes && lib.max_bytes > 0
            ? `${used}/${formatBytes(lib.max_bytes)}`
            : `${used}/${unlimitedLabel}`;
    return { books, bytes };
}

export function getShelfGridClass(columns: ShelfColumns): string {
    if (columns === 2) {
        return 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-4 gap-3.5 sm:gap-4';
    }
    if (columns === 4) {
        return 'grid grid-cols-4 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-7 xl:grid-cols-8 gap-2 sm:gap-3';
    }
    return 'grid grid-cols-3 sm:grid-cols-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2.5 sm:gap-3.5';
}
