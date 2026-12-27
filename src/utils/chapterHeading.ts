/**
 * Checks whether a TXT chapter's first paragraph duplicates its chapter heading
 * (ignoring whitespace differences) so renderers and TTS never output the title twice.
 */
export function isDuplicateChapterHeading(
    chapterTitle: string,
    firstParagraph: string | undefined,
): boolean {
    if (!firstParagraph) return false;
    const normTitle = chapterTitle.replace(/[\s\u3000]+/g, '').trim();
    const normFirst = firstParagraph.replace(/[\s\u3000]+/g, '').trim();
    if (!normTitle || !normFirst) return false;
    return normTitle === normFirst;
}
