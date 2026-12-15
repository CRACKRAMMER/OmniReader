import { isAndroidRuntime, isTauriRuntime } from '../providers/runtime.ts';

export type ExportFileOutcome = 'saved' | 'shared' | 'copied' | 'cancelled';

function inferDialogFilters(filename: string): Array<{ name: string; extensions: string[] }> {
    const ext = filename.split('.').pop()?.toLowerCase();
    if (ext === 'json') return [{ name: 'JSON', extensions: ['json'] }];
    if (ext === 'md') return [{ name: 'Markdown', extensions: ['md'] }];
    return [{ name: 'Text', extensions: ['txt'] }];
}

/**
 * Export UTF-8 text/JSON/Markdown across Web, Tauri Desktop (native Save dialog + scoped IPC),
 * and Android WebView (Web Share API with clipboard fallback).
 */
export async function exportTextFile(
    filename: string,
    content: string,
    mime: string,
): Promise<ExportFileOutcome> {
    if (isTauriRuntime() && !isAndroidRuntime()) {
        const [{ save }, { invoke }] = await Promise.all([
            import('@tauri-apps/plugin-dialog'),
            import('@tauri-apps/api/core'),
        ]);
        const chosenPath = await save({
            defaultPath: filename,
            filters: inferDialogFilters(filename),
        });
        if (!chosenPath) {
            return 'cancelled';
        }
        await invoke<void>('save_export_file', {
            path: chosenPath,
            content,
        });
        return 'saved';
    }

    if (isTauriRuntime() && isAndroidRuntime()) {
        const file = new File([content], filename, { type: mime });
        if (
            typeof navigator !== 'undefined' &&
            typeof navigator.share === 'function' &&
            typeof navigator.canShare === 'function' &&
            navigator.canShare({ files: [file] })
        ) {
            try {
                await navigator.share({ files: [file], title: filename });
                return 'shared';
            } catch (err) {
                if (err instanceof Error && err.name === 'AbortError') {
                    return 'cancelled';
                }
            }
        }
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(content);
            return 'copied';
        }
        throw new Error('File export is not supported in this WebView');
    }

    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return 'saved';
}
