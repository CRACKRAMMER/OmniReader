import type { BookPayload, TextScriptMode } from '../types/index.ts';
import { isDuplicateChapterHeading } from '../utils/chapterHeading.ts';

const MAX_UTTERANCE_CHARS = 240;

export function isTtsSupported(): boolean {
    return (
        typeof window !== 'undefined' &&
        typeof window.speechSynthesis !== 'undefined' &&
        typeof window.SpeechSynthesisUtterance !== 'undefined'
    );
}

function splitLongParagraph(text: string): string[] {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    if (clean.length <= MAX_UTTERANCE_CHARS) return [clean];

    const pieces: string[] = [];
    const sentences = clean.split(/(?<=[。！？；.!?;])/);
    let buffer = '';
    for (const part of sentences) {
        const chunk = part.trim();
        if (!chunk) continue;
        if (!buffer) {
            buffer = chunk;
        } else if (buffer.length + chunk.length <= MAX_UTTERANCE_CHARS) {
            buffer += chunk;
        } else {
            pieces.push(buffer);
            buffer = chunk;
        }
        while (buffer.length > MAX_UTTERANCE_CHARS) {
            pieces.push(buffer.slice(0, MAX_UTTERANCE_CHARS));
            buffer = buffer.slice(MAX_UTTERANCE_CHARS);
        }
    }
    if (buffer) pieces.push(buffer);
    return pieces;
}

function stripMarkdownForSpeech(markdown: string): string[] {
    const withoutCodeBlocks = markdown.replace(/```[\s\S]*?```/g, '\n');
    const lines = withoutCodeBlocks.split(/\r?\n/);
    const out: string[] = [];
    for (const raw of lines) {
        const cleaned = raw
            .replace(/^#{1,6}\s+/, '')
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
            .replace(/[`*_~>#|]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (cleaned) {
            out.push(...splitLongParagraph(cleaned));
        }
    }
    return out;
}

export function extractTtsSegments(
    payload: BookPayload | null,
    chapterIndex: number,
    convertScript: (text: string) => string = s => s,
): string[] {
    if (!payload || payload.format === 'pdf') return [];

    if (payload.format === 'txt') {
        const ch = payload.txtChapters[Math.max(0, Math.min(chapterIndex, payload.txtChapters.length - 1))];
        if (!ch) return [];
        const dupFirst = isDuplicateChapterHeading(ch.title, ch.paragraphs[0]);
        const rawList = dupFirst ? ch.paragraphs : [ch.title, ...ch.paragraphs];
        return rawList.flatMap(p => splitLongParagraph(convertScript(p)));
    }

    if (payload.format === 'epub') {
        const ch = payload.epubChapters[Math.max(0, Math.min(chapterIndex, payload.epubChapters.length - 1))];
        if (!ch) return [];
        const lines = ch.text.split(/\n+/);
        return lines.flatMap(line => splitLongParagraph(convertScript(line)));
    }

    return stripMarkdownForSpeech(payload.markdown).map(convertScript);
}

export function pickPreferredTtsVoice(
    voices: SpeechSynthesisVoice[],
    textScript: TextScriptMode,
    sampleText = '',
): SpeechSynthesisVoice | null {
    if (!voices.length) return null;
    const isCjk = /[\u3400-\u9FFF]/.test(sampleText);
    if (isCjk) {
        const preferredLangs =
            textScript === 'zh-Hant'
                ? ['zh-TW', 'zh-HK', 'zh-CN', 'zh']
                : ['zh-CN', 'zh-SG', 'zh-TW', 'zh'];
        for (const lang of preferredLangs) {
            const match = voices.find(v =>
                v.lang.toLowerCase().startsWith(lang.toLowerCase()),
            );
            if (match) return match;
        }
    }
    return voices.find(v => v.default) ?? voices[0] ?? null;
}
