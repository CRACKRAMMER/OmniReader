import { searchBookChapters, type SearchableChapter } from '../utils/search.ts';

type SearchWorkerRequest =
    | { type: 'index'; bookKey: string; chapters: SearchableChapter[] }
    | { type: 'search'; id: number; bookKey: string; query: string; chapters?: SearchableChapter[] }
    | { chapters: SearchableChapter[]; query: string; id?: number };

let cachedBookKey = '';
let cachedChapters: SearchableChapter[] = [];

self.onmessage = (event: MessageEvent<SearchWorkerRequest>) => {
    const data = event.data;
    if ('type' in data && data.type === 'index') {
        cachedBookKey = data.bookKey;
        cachedChapters = data.chapters;
        return;
    }
    if ('type' in data && data.type === 'search') {
        if (data.chapters) {
            cachedBookKey = data.bookKey;
            cachedChapters = data.chapters;
        }
        const chapters = data.bookKey === cachedBookKey ? cachedChapters : (data.chapters ?? []);
        const hits = searchBookChapters(chapters, data.query);
        self.postMessage({ id: data.id, hits });
        return;
    }
    const hits = searchBookChapters(data.chapters, data.query);
    self.postMessage({ id: data.id ?? 0, hits });
};
