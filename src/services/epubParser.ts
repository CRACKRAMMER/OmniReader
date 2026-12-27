import JSZip from 'jszip';
import DOMPurify from 'dompurify';
import type { EpubChapterPayload, TocItem } from '../types/index.ts';

export interface ParsedEpubV2 {
    chapters: EpubChapterPayload[];
    toc: TocItem[];
    title: string;
    author: string;
    description: string;
    coverBlob?: Blob;
    resources: Map<string, { mime: string; blob: Blob }>;
}

export interface EpubParseLimits {
    maxEntries?: number;
    maxEntryBytes?: number;
    maxTotalBytes?: number;
}

const DEFAULT_MAX_ZIP_ENTRIES = 5000;
const DEFAULT_MAX_ENTRY_BYTES = 25 * 1024 * 1024; // 25 MiB per zip entry
const DEFAULT_MAX_TOTAL_BYTES = 250 * 1024 * 1024; // 250 MiB total decompressed archive

const SAFE_INLINE_DATA_URI_RE =
    /^data:(?:image\/(?:png|jpeg|jpg|gif|webp|avif)|font\/(?:ttf|otf|woff|woff2)|application\/(?:font(?:-[a-z0-9]+)?|vnd\.ms-(?:fontobject|opentype)|x-font(?:-[a-z0-9]+)?));base64,[A-Za-z0-9+/=\s]+$/i;

const elements = (doc: Document | Element, tag: string) =>
    Array.from(doc.getElementsByTagNameNS('*', tag));

const parseXml = (text: string) => {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) {
        throw new Error('Invalid EPUB XML');
    }
    return doc;
};

const parseXmlOrHtml = (text: string): Document => {
    try {
        return parseXml(text);
    } catch {
        return new DOMParser().parseFromString(text, 'text/html');
    }
};

const parseXhtmlOrHtml = (text: string): Document => {
    try {
        const xhtml = new DOMParser().parseFromString(text, 'application/xhtml+xml');
        if (xhtml.getElementsByTagName('parsererror').length === 0 && xhtml.body) {
            return xhtml;
        }
    } catch {
        // Fall back to HTML5 parser below
    }
    return new DOMParser().parseFromString(text, 'text/html');
};

function resolvePath(href: string, base: string): { path: string; fragment: string } {
    const url = new URL(href, `https://epub.invalid/${base}`);
    if (url.origin !== 'https://epub.invalid') {
        throw new Error('External EPUB resource');
    }
    return {
        path: decodeURIComponent(url.pathname.slice(1)),
        fragment: decodeURIComponent(url.hash.slice(1)),
    };
}

const ALLOWED_EPUB_ASSET_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/gif',
    'image/webp',
    'image/avif',
    'font/ttf',
    'font/otf',
    'font/woff',
    'font/woff2',
    'font/sfnt',
    'application/font-woff',
    'application/font-woff2',
    'application/font-sfnt',
    'application/x-font-ttf',
    'application/x-font-otf',
    'application/x-font-woff',
    'application/x-font-woff2',
    'application/vnd.ms-fontobject',
    'application/vnd.ms-opentype',
]);

function isSupportedAssetMime(mime: string): boolean {
    const base = mime.split(';')[0].trim().toLowerCase();
    return ALLOWED_EPUB_ASSET_MIMES.has(base);
}

/**
 * Parse an EPUB archive while extracting binary images/fonts as standalone Blobs in `resources`
 * rather than Base64 data URIs embedded inside chapter HTML.
 */
export async function parseEpub(
    data: ArrayBuffer,
    limits: EpubParseLimits = {},
): Promise<ParsedEpubV2> {
    const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
    const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    const zip = await JSZip.loadAsync(data);
    const entryCount = Object.keys(zip.files).length;
    if (entryCount > maxEntries) {
        throw new Error(`EPUB archive exceeds entry limit (${entryCount} > ${maxEntries})`);
    }
    let totalExtractedBytes = 0;

    const assertZipBudget = (entryName: string, byteLength: number) => {
        if (byteLength > maxEntryBytes) {
            throw new Error(`EPUB entry exceeds size limit: ${entryName}`);
        }
        totalExtractedBytes += byteLength;
        if (totalExtractedBytes > maxTotalBytes) {
            throw new Error('EPUB archive exceeds total decompressed size limit');
        }
    };

    const readBytes = async (path: string): Promise<Uint8Array> => {
        const entry = zip.file(path);
        if (!entry) throw new Error(`Missing EPUB resource: ${path}`);
        const rawUncompressed = (entry as unknown as { _data?: { uncompressedSize?: number } })._data
            ?.uncompressedSize;
        if (typeof rawUncompressed === 'number' && rawUncompressed > maxEntryBytes) {
            throw new Error(`EPUB entry exceeds size limit: ${path}`);
        }
        const streamable = entry as unknown as {
            internalStream?: (type: 'uint8array') => {
                on(event: 'data', cb: (chunk: Uint8Array) => void): unknown;
                on(event: 'error', cb: (err: unknown) => void): unknown;
                on(event: 'end', cb: () => void): unknown;
                pause(): void;
                resume(): void;
            };
        };
        if (typeof streamable.internalStream === 'function') {
            return new Promise<Uint8Array>((resolve, reject) => {
                const chunks: Uint8Array[] = [];
                let entryBytes = 0;
                let failed = false;
                const stream = streamable.internalStream!('uint8array');
                stream.on('data', (chunk: Uint8Array) => {
                    if (failed) return;
                    entryBytes += chunk.byteLength;
                    if (entryBytes > maxEntryBytes) {
                        failed = true;
                        stream.pause();
                        reject(new Error(`EPUB entry exceeds size limit: ${path}`));
                        return;
                    }
                    if (totalExtractedBytes + entryBytes > maxTotalBytes) {
                        failed = true;
                        stream.pause();
                        reject(new Error('EPUB archive exceeds total decompressed size limit'));
                        return;
                    }
                    chunks.push(chunk);
                });
                stream.on('error', (err: unknown) => {
                    if (failed) return;
                    failed = true;
                    reject(err instanceof Error ? err : new Error(String(err)));
                });
                stream.on('end', () => {
                    if (failed) return;
                    totalExtractedBytes += entryBytes;
                    const merged = new Uint8Array(entryBytes);
                    let offset = 0;
                    for (const c of chunks) {
                        merged.set(c, offset);
                        offset += c.byteLength;
                    }
                    resolve(merged);
                });
                stream.resume();
            });
        }
        const uint8 = await entry.async('uint8array');
        assertZipBudget(path, uint8.byteLength);
        return uint8;
    };

    const textDecoder = new TextDecoder('utf-8');
    const readText = async (path: string) => textDecoder.decode(await readBytes(path));

    const container = parseXml(await readText('META-INF/container.xml'));
    const packagePath = elements(container, 'rootfile')[0]?.getAttribute('full-path');
    if (!packagePath) throw new Error('Missing EPUB package');

    const pkg = parseXml(await readText(packagePath));
    const manifest = new Map<string, { href: string; mime: string; properties: string }>();
    for (const item of elements(pkg, 'item')) {
        const id = item.getAttribute('id');
        const rawHref = item.getAttribute('href');
        if (!id || !rawHref) continue;
        try {
            manifest.set(id, {
                href: resolvePath(rawHref, packagePath).path,
                mime: item.getAttribute('media-type') || 'application/octet-stream',
                properties: item.getAttribute('properties') || '',
            });
        } catch {
            // Skip external or malformed manifest entries
        }
    }
    const byPath = new Map(Array.from(manifest.values()).map(item => [item.href, item]));
    const resources = new Map<string, { mime: string; blob: Blob }>();

    const registerAsset = async (
        href: string,
        base: string,
    ): Promise<{ kind: 'asset'; path: string } | { kind: 'data'; uri: string } | null> => {
        if (SAFE_INLINE_DATA_URI_RE.test(href.trim())) {
            return { kind: 'data', uri: href.trim() };
        }
        if (/^data:/i.test(href.trim())) {
            return null;
        }
        try {
            const { path } = resolvePath(href, base);
            if (resources.has(path)) {
                return { kind: 'asset', path };
            }
            if (!zip.file(path)) return null;
            const mime = byPath.get(path)?.mime || 'application/octet-stream';
            if (!isSupportedAssetMime(mime)) return null;
            const uint8 = await readBytes(path);
            const copy = new Uint8Array(uint8.byteLength);
            copy.set(uint8);
            resources.set(path, { mime, blob: new Blob([copy], { type: mime }) });
            return { kind: 'asset', path };
        } catch (err) {
            if (err instanceof Error && (err.message.includes('size limit') || err.message.includes('entry limit'))) {
                throw err;
            }
            return null;
        }
    };

    const MAX_CSS_IMPORT_DEPTH = 8;
    const MAX_CSS_IMPORTS_TOTAL = 32;

    const rewriteCss = async (
        css: string,
        base: string,
        chapterAssets: Set<string>,
        visited = new Set<string>(),
        depth = 0,
        importCounter = { count: 0 },
    ): Promise<string> => {
        visited.add(base);
        const imports = Array.from(
            css.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?\s*([^;]*);/gi),
        );
        for (const match of imports) {
            let imported = '';
            try {
                const path = resolvePath(match[1], base).path;
                if (
                    depth < MAX_CSS_IMPORT_DEPTH &&
                    importCounter.count < MAX_CSS_IMPORTS_TOTAL &&
                    !visited.has(path)
                ) {
                    importCounter.count++;
                    imported = await rewriteCss(
                        await readText(path),
                        path,
                        chapterAssets,
                        visited,
                        depth + 1,
                        importCounter,
                    );
                    if (match[2].trim()) imported = `@media ${match[2]}{${imported}}`;
                }
            } catch (err) {
                if (err instanceof Error && err.message.includes('size limit')) {
                    throw err;
                }
                // Ignore missing optional stylesheets.
            }
            css = css.replace(match[0], () => imported);
        }
        css = css.replace(/@import[^;]*;/gi, '');
        const urls = Array.from(
            css.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)/gi),
        );
        for (const match of urls) {
            const rawTarget = (match[1] ?? match[2] ?? match[3] ?? '').trim();
            const resolved = await registerAsset(rawTarget, base);
            if (resolved?.kind === 'asset') {
                chapterAssets.add(resolved.path);
                const replacement = `url("epub-asset://${encodeURIComponent(resolved.path)}")`;
                css = css.replace(match[0], () => replacement);
            } else if (resolved?.kind === 'data') {
                const replacement = `url("${resolved.uri}")`;
                css = css.replace(match[0], () => replacement);
            } else {
                css = css.replace(match[0], () => 'none');
            }
        }
        let cleaned = css;
        let prev = '';
        while (cleaned !== prev) {
            prev = cleaned;
            cleaned = cleaned.replace(/<\/\s*style/gi, '');
        }
        return cleaned;
    };

    const chapters: EpubChapterPayload[] = [];
    let fallbackEmptyChapter: EpubChapterPayload | null = null;
    for (const ref of elements(pkg, 'itemref')) {
        const idref = ref.getAttribute('idref');
        if (!idref) continue;
        const item = manifest.get(idref);
        if (!item) continue;
        const isLinear = (ref.getAttribute('linear') || '').toLowerCase() !== 'no';

        const doc = parseXhtmlOrHtml(await readText(item.href));
        const chapterAssets = new Set<string>();
        const cssParts: string[] = [];

        for (const link of Array.from(doc.querySelectorAll('link[rel="stylesheet"]'))) {
            const href = link.getAttribute('href');
            if (!href) continue;
            try {
                const path = resolvePath(href, item.href).path;
                cssParts.push(await rewriteCss(await readText(path), path, chapterAssets));
            } catch (err) {
                if (err instanceof Error && err.message.includes('size limit')) {
                    throw err;
                }
                // Optional stylesheet.
            }
        }
        for (const style of Array.from(doc.querySelectorAll('style'))) {
            cssParts.push(await rewriteCss(style.textContent || '', item.href, chapterAssets));
        }

        doc.querySelectorAll('style,link,script,base,meta').forEach(el => el.remove());

        for (const el of Array.from(doc.querySelectorAll('[src],image'))) {
            const isSvgImage = el.tagName.toLowerCase() === 'image';
            const attr = isSvgImage
                ? el.hasAttribute('href')
                    ? 'href'
                    : 'xlink:href'
                : 'src';
            const rawVal = el.getAttribute(attr) || '';
            const resolved = await registerAsset(rawVal, item.href);
            if (resolved?.kind === 'asset') {
                chapterAssets.add(resolved.path);
                el.setAttribute('data-epub-asset', resolved.path);
                el.removeAttribute(attr);
                if (isSvgImage) {
                    el.removeAttribute('xlink:href');
                    el.removeAttribute('href');
                }
            } else if (resolved?.kind === 'data') {
                el.setAttribute(attr, resolved.uri);
            } else {
                el.removeAttribute(attr);
                if (isSvgImage) {
                    el.removeAttribute('xlink:href');
                    el.removeAttribute('href');
                }
            }
            el.removeAttribute('srcset');
        }

        // Convert single-image SVG cover/illustration wrappers (common in Calibre/EPUB2/3 covers)
        // into standard responsive <figure><img /></figure> so height:100% SVGs never collapse to blank pages.
        for (const svg of Array.from(doc.querySelectorAll('svg'))) {
            const svgImages = Array.from(svg.querySelectorAll('image'));
            const hasVectorShapes = Boolean(
                svg.querySelector('path,rect,circle,ellipse,polygon,polyline,line,text'),
            );
            if (svgImages.length === 1 && !hasVectorShapes) {
                const svgImg = svgImages[0];
                const assetPath = svgImg.getAttribute('data-epub-asset');
                const inlineSrc = svgImg.getAttribute('href') || svgImg.getAttribute('xlink:href');
                if (assetPath || (inlineSrc && SAFE_INLINE_DATA_URI_RE.test(inlineSrc))) {
                    const figure = doc.createElement('figure');
                    figure.setAttribute('class', 'or-epub-cover');
                    const img = doc.createElement('img');
                    if (assetPath) {
                        img.setAttribute('data-epub-asset', assetPath);
                    } else if (inlineSrc) {
                        img.setAttribute('src', inlineSrc);
                    }
                    img.setAttribute('alt', svgImg.getAttribute('alt') || doc.title?.trim() || '');
                    figure.appendChild(img);
                    svg.replaceWith(figure);
                }
            }
        }

        for (const el of Array.from(doc.querySelectorAll('[style]'))) {
            el.setAttribute(
                'style',
                await rewriteCss(el.getAttribute('style')!, item.href, chapterAssets),
            );
        }

        for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
            const href = a.getAttribute('href')!;
            if (!/^[a-z]+:/i.test(href)) {
                try {
                    const target = resolvePath(href, item.href);
                    a.setAttribute('data-epub-href', `${target.path}#${target.fragment}`);
                    a.setAttribute('href', `#${target.fragment}`);
                } catch {
                    a.removeAttribute('href');
                }
            } else {
                a.setAttribute('target', '_blank');
                a.setAttribute('rel', 'noopener noreferrer');
            }
        }

        const blocks = Array.from(
            doc.body.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,figure'),
        ).filter(el => !el.querySelector('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,figure'));

        if (!blocks.length && doc.body.textContent?.trim()) {
            const wrapper = doc.createElement('div');
            wrapper.append(...Array.from(doc.body.childNodes));
            doc.body.append(wrapper);
            blocks.push(wrapper);
        }

        const textLines: string[] = [];
        const blockStarts: number[] = [];
        let textOffset = 0;
        for (const [index, block] of blocks.entries()) {
            block.setAttribute('data-block-index', String(index));
            const text = block.textContent || '';
            blockStarts.push(textOffset);
            textLines.push(text);
            textOffset += text.length + 1;
        }

        const purifier =
            typeof (DOMPurify as unknown as { sanitize?: unknown }).sanitize === 'function'
                ? DOMPurify
                : (DOMPurify as unknown as (win: unknown) => typeof DOMPurify)(globalThis.window);
        const cleanHtml = purifier.sanitize(doc.body.innerHTML, {
            ADD_ATTR: ['data-epub-href', 'data-epub-asset', 'data-block-index'],
            FORBID_TAGS: ['form', 'input', 'button', 'iframe', 'object', 'embed'],
        });

        const chapterText = textLines.join('\n') || doc.body.textContent || '';
        const hasVisibleContent =
            chapterText.trim().length > 0 ||
            chapterAssets.size > 0 ||
            /<(img|svg|canvas|table|hr|video|audio)/i.test(cleanHtml);

        const chapterRecord: EpubChapterPayload = {
            id: item.href,
            href: item.href,
            title:
                doc.title?.trim() ||
                doc.querySelector('h1,h2')?.textContent?.trim() ||
                `Chapter ${chapters.length + 1}`,
            css: cssParts.join('\n'),
            html: cleanHtml,
            text: chapterText,
            blockStarts,
            assetPaths: Array.from(chapterAssets),
            linear: isLinear,
        };

        if (!hasVisibleContent) {
            if (!fallbackEmptyChapter) {
                fallbackEmptyChapter = chapterRecord;
            }
            continue;
        }

        chapters.push(chapterRecord);
    }

    if (!chapters.length && fallbackEmptyChapter) {
        chapters.push(fallbackEmptyChapter);
    }
    if (!chapters.length) throw new Error('EPUB has no readable chapters');

    const flatToc: Array<{ id: string; title: string; level: number; chapterIndex: number; anchor?: string }> = [];
    const registerToc = (title: string, href: string, base: string, level: number) => {
        let target: ReturnType<typeof resolvePath>;
        try {
            target = resolvePath(href, base);
        } catch {
            return;
        }
        const chapterIndex = chapters.findIndex(ch => ch.href === target.path);
        if (chapterIndex < 0) return;
        const cleanTitle = title.trim() || chapters[chapterIndex].title;
        flatToc.push({
            id: `epub-toc-${flatToc.length}`,
            title: cleanTitle,
            level,
            chapterIndex,
            anchor: target.fragment || undefined,
        });
        if (!target.fragment) {
            chapters[chapterIndex].title = cleanTitle;
        }
    };

    try {
        const nav = Array.from(manifest.values()).find(item =>
            item.properties.split(/\s+/).includes('nav'),
        );
        if (nav) {
            // Fall back to HTML5 parser for real-world EPUB 3 Nav documents that are not strict XML.
            const doc = parseXmlOrHtml(await readText(nav.href));
            const navNodes = elements(doc, 'nav');
            const tocNav =
                navNodes.find(el =>
                    (el.getAttribute('epub:type') || el.getAttribute('type') || '')
                        .split(/\s+/)
                        .includes('toc'),
                ) || navNodes[0];
            if (tocNav) {
                for (const a of elements(tocNav, 'a')) {
                    let level = -1;
                    let parent = a.parentElement;
                    while (parent && parent !== tocNav) {
                        if (parent.localName.toLowerCase() === 'li') level++;
                        parent = parent.parentElement;
                    }
                    registerToc(
                        a.textContent || '',
                        a.getAttribute('href') || '',
                        nav.href,
                        Math.max(0, level),
                    );
                }
            }
        }
        if (!flatToc.length) {
            const ncx = Array.from(manifest.values()).find(
                item => item.mime === 'application/x-dtbncx+xml',
            );
            if (ncx) {
                const doc = parseXmlOrHtml(await readText(ncx.href));
                for (const point of elements(doc, 'navPoint')) {
                    let level = 0;
                    let parent = point.parentElement;
                    while (parent) {
                        if (parent.localName.toLowerCase() === 'navpoint') level++;
                        parent = parent.parentElement;
                    }
                    const content = elements(point, 'content')[0];
                    if (content) {
                        registerToc(
                            elements(point, 'text')[0]?.textContent || '',
                            content.getAttribute('src') || '',
                            ncx.href,
                            level,
                        );
                    }
                }
            }
        }
    } catch (err) {
        if (err instanceof Error && err.message.includes('size limit')) {
            throw err;
        }
        // Malformed Nav/NCX should never block importing an otherwise readable EPUB.
    }

    if (!flatToc.length) {
        chapters.forEach((ch, idx) => {
            flatToc.push({
                id: `epub-toc-${idx}`,
                title: ch.title,
                level: 0,
                chapterIndex: idx,
            });
        });
    }

    const totalChapters = Math.max(1, chapters.length);
    const toc: TocItem[] = flatToc.map(entry => ({
        id: entry.id,
        title: entry.title,
        level: entry.level,
        anchor: entry.anchor,
        locator: {
            chapterIndex: entry.chapterIndex,
            blockIndex: 0,
            charOffset: 0,
            blockProgress: 0,
            percentage: entry.chapterIndex / totalChapters,
            chapterTitle: entry.title,
        },
    }));

    const coverItem = Array.from(manifest.values()).find(item =>
        item.properties.split(/\s+/).includes('cover-image'),
    );
    const coverId = elements(pkg, 'meta')
        .find(el => el.getAttribute('name') === 'cover')
        ?.getAttribute('content');
    const coverEntry = coverItem || (coverId ? manifest.get(coverId) : undefined);

    let coverBlob: Blob | undefined;
    if (coverEntry) {
        const coverPath = coverEntry.href;
        if (resources.has(coverPath)) {
            coverBlob = resources.get(coverPath)?.blob;
        } else if (zip.file(coverPath) && isSupportedAssetMime(coverEntry.mime)) {
            try {
                const uint8 = await readBytes(coverPath);
                const copy = new Uint8Array(uint8.byteLength);
                copy.set(uint8);
                const blob = new Blob([copy], { type: coverEntry.mime });
                resources.set(coverPath, { mime: coverEntry.mime, blob });
                coverBlob = blob;
            } catch (err) {
                if (
                    err instanceof Error &&
                    (err.message.includes('size limit') || err.message.includes('entry limit'))
                ) {
                    throw err;
                }
            }
        }
    }

    return {
        chapters,
        toc,
        title: elements(pkg, 'title')[0]?.textContent?.trim() || '',
        author: elements(pkg, 'creator')[0]?.textContent?.trim() || '',
        description: elements(pkg, 'description')[0]?.textContent?.trim() || '',
        coverBlob,
        resources,
    };
}
