import './pdfCompatibility.ts';
import {
    getDocument,
    GlobalWorkerOptions,
    TextLayer,
    type PDFDocumentLoadingTask,
    type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from '../workers/pdf.worker.ts?worker&url';

GlobalWorkerOptions.workerSrc = workerUrl;

export { TextLayer, type PDFDocumentProxy };

/** Open a PDF using locally bundled offline CMaps, standard fonts, and WASM decoders. */
export function openPdfDocument(pdfBytes: Uint8Array): PDFDocumentLoadingTask {
    const copy = new Uint8Array(pdfBytes.byteLength);
    copy.set(pdfBytes);
    const baseUrl = import.meta.env.BASE_URL || '/';
    return getDocument({
        data: copy,
        cMapUrl: `${baseUrl}pdfjs/cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${baseUrl}pdfjs/standard_fonts/`,
        wasmUrl: `${baseUrl}pdfjs/wasm/`,
    });
}
