import type * as PdfJs from 'pdfjs-dist';

export type PdfDocument = PdfJs.PDFDocumentProxy;
export type PdfPage = PdfJs.PDFPageProxy;
export type PdfLoadingTask = PdfJs.PDFDocumentLoadingTask;

let loading: Promise<typeof PdfJs> | undefined;

/** Loads pdf.js once and points it at the bundled worker; every PDF surface in the app goes through here. */
export function loadPdfJs(): Promise<typeof PdfJs> {
  loading ??= (async () => {
    const worker = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    const pdfjs = await import('pdfjs-dist');
    pdfjs.GlobalWorkerOptions.workerSrc = worker;
    return pdfjs;
  })().catch(error => { loading = undefined; throw error; });
  return loading;
}
