import { openPdfDocument } from './pdfRuntime.ts';

export async function generatePdfCoverBlob(
    pdfBytes: Uint8Array,
): Promise<{ blob: Blob; pageCount: number } | null> {
    if (typeof document === 'undefined') return null;

    const task = openPdfDocument(pdfBytes);

    try {
        const pdf = await task.promise;
        const pageCount = pdf.numPages;
        const page = await pdf.getPage(1);
        const original = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: 280 / Math.max(1, original.width) });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvas, viewport }).promise;
        const blob = await new Promise<Blob | null>(resolve =>
            canvas.toBlob(b => resolve(b), 'image/jpeg', 0.84),
        );
        page.cleanup();
        if (!blob) return null;
        return { blob, pageCount };
    } catch {
        return null;
    } finally {
        await task.destroy();
    }
}
