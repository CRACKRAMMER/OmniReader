import type { AnnotationRecord, ReadingLocator } from '../types/index.ts';

export function isNearbyBookmark(
    annotation: AnnotationRecord,
    locator: ReadingLocator | null | undefined,
): boolean {
    if (!locator || annotation.kind !== 'bookmark' || annotation.deletedAt !== null) {
        return false;
    }
    if (annotation.locator.chapterIndex !== locator.chapterIndex) {
        return false;
    }
    if (
        typeof annotation.locator.blockIndex === 'number' &&
        typeof locator.blockIndex === 'number' &&
        Math.abs(annotation.locator.blockIndex - locator.blockIndex) > 1
    ) {
        return false;
    }
    return Math.abs(annotation.locator.percentage - locator.percentage) < 0.015;
}
