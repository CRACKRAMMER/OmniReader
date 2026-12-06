export const WEB_BOOK_FILE_ACCEPT =
    '.txt,.md,.markdown,.epub,.pdf,application/epub+zip,application/pdf,text/plain,text/markdown';

/**
 * Android WebView (`RustWebChromeClient`) maps dot-extensions via `MimeTypeMap`, which lacks
 * `.md`/`.markdown` and often `.epub` on OEM ROMs, greying out valid e-books or throwing on empty
 * MIME lists. Leaving `accept` unset on Android opens the system picker with wildcard MIME so every e-book
 * file is selectable, and the importer validates the extension cleanly afterward.
 */
export function getBookFileAccept(isAndroid: boolean): string {
    return isAndroid ? '' : WEB_BOOK_FILE_ACCEPT;
}

// Older Android WebViews do not emit the file input's cancel event. Their
// Activity becomes visible again before a selected file's change event can arrive.
export function chooseFiles(
    accept: string,
    multiple = true,
    target: Window = window,
    doc: Document = document,
    options: { cancelGraceMs?: number } = {},
): Promise<File[]> {
    const cancelGraceMs = options.cancelGraceMs ?? 900;
    return new Promise((resolve, reject) => {
        const input = doc.createElement('input');
        input.type = 'file';
        if (accept) {
            input.accept = accept;
        }
        input.multiple = multiple;
        // Visually hidden offscreen rather than `display: none` so mobile WebViews reliably open the chooser.
        input.style.position = 'fixed';
        input.style.top = '-9999px';
        input.style.left = '-9999px';
        input.style.width = '1px';
        input.style.height = '1px';
        input.style.opacity = '0.01';
        input.style.pointerEvents = 'none';
        input.tabIndex = -1;
        doc.body.append(input);

        let finished = false;
        let leftDocument = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
            clearTimeout(timer);
            target.removeEventListener('blur', left);
            target.removeEventListener('focus', returned);
            doc.removeEventListener('visibilitychange', visibility);
            input.remove();
        };
        const finish = (files: File[]) => {
            if (finished) return;
            finished = true;
            cleanup();
            resolve(files);
        };
        const left = () => {
            leftDocument = true;
        };
        const returned = () => {
            if (!leftDocument || finished) return;
            clearTimeout(timer);
            // Allow Android SAF / cloud storage URIs enough time to dispatch `change` after Activity resume.
            timer = setTimeout(() => finish(Array.from(input.files || [])), cancelGraceMs);
        };
        const visibility = () => {
            if (doc.visibilityState === 'hidden') left();
            else if (doc.visibilityState === 'visible') returned();
        };
        input.addEventListener('cancel', () => finish([]), { once: true });
        input.onchange = () => finish(Array.from(input.files || []));
        target.addEventListener('blur', left);
        target.addEventListener('focus', returned);
        doc.addEventListener('visibilitychange', visibility);
        try {
            input.click();
        } catch (error) {
            finished = true;
            cleanup();
            reject(error);
        }
    });
}
