// Document libraries load on demand from the application bundle.
import { createXmlCodec } from '../../core/documents/xml.js';
import type { DocumentKind } from '../../core/documents/document-kinds.js';
import type { JSZipLike, XmlCodec } from '../../core/documents/ooxml-package.js';
import type { PdfLibLike } from '../../core/documents/pdf-annotations.js';
import type { SheetJSLib } from '../../core/documents/xls-model.js';

const pdfEntry = './assets/pdfjs-dist/pdf.min.mjs';
const pdfWorker = './assets/pdfjs-dist/pdf.worker.min.mjs';

export type OoxmlLibraries = { JSZip: JSZipLike, xml: XmlCodec };
export type XlsLibraries = { XLSX: SheetJSLib };
export type PdfJs = Pick<typeof import('pdfjs-dist'), 'getDocument'|'GlobalWorkerOptions'|'Util'>;
export type PdfLibraries = { pdfjs: PdfJs, PDFLib: PdfLibLike };
export type DocumentLibraries = OoxmlLibraries | XlsLibraries | PdfLibraries | null;

let xmlCodec: XmlCodec|undefined;
let sheetJsPromise: Promise<SheetJSLib>|undefined;
let pdfJsPromise: Promise<PdfJs>|undefined;

/** Browser XML codec (DOMParser/XMLSerializer). */
export function getXml() {
  xmlCodec ??= createXmlCodec({
    DOMParser: class {
      parseFromString(text: string) {
        return new globalThis.DOMParser().parseFromString(text, 'application/xml');
      }
    },
    XMLSerializer: globalThis.XMLSerializer,
  });
  return xmlCodec;
}

export const loadJSZip = () => import('jszip').then(module => module.default);
export const loadPdfLib = () => import('pdf-lib');

/** SheetJS (vendored, see src/vendor/sheetjs/README.md). */
export function loadSheetJS() {
  sheetJsPromise ??= import('../../vendor/sheetjs/xlsx.mjs').catch(error => {
    sheetJsPromise = undefined;
    throw error;
  });
  return sheetJsPromise;
}

/**
 * Keep the worker module on the main thread for compatibility with the artifact frame.
 * Eval-based font compilation stays disabled by the editor.
 */
export function loadPdfJs() {
  if (!pdfJsPromise) {
    const entry = new URL(pdfEntry, document.baseURI).href;
    const workerEntry = new URL(pdfWorker, document.baseURI).href;
    pdfJsPromise = Promise.all([import(entry), import(workerEntry)]).then(([lib, worker]: [unknown, unknown]) => {
      if (!lib || typeof lib !== 'object'
        || !('getDocument' in lib) || typeof lib.getDocument !== 'function'
        || !('GlobalWorkerOptions' in lib) || typeof lib.GlobalWorkerOptions !== 'function'
        || !('Util' in lib) || typeof lib.Util !== 'function'
        || !('transform' in lib.Util) || typeof lib.Util.transform !== 'function') {
        throw new Error('Modul PDF tidak valid.');
      }
      const pdfjs = lib as PdfJs;
      Object.assign(globalThis, { pdfjsWorker: worker });
      pdfjs.GlobalWorkerOptions.workerSrc = workerEntry;
      return pdfjs;
    }).catch(error => {
      pdfJsPromise = undefined;
      throw new Error(`Pembaca PDF gagal dimuat: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return pdfJsPromise;
}

/** Libraries needed by each document kind. */
export async function libsFor(kind: DocumentKind): Promise<DocumentLibraries> {
  if (kind === 'xlsx' || kind === 'docx' || kind === 'pptx') {
    // OOXML only writes with DEFLATE, which JSZip supports.
    return { JSZip: await loadJSZip() as JSZipLike, xml: getXml() };
  }
  if (kind === 'xls') return { XLSX: await loadSheetJS() };
  if (kind === 'pdf') {
    const [pdfjs, PDFLib] = await Promise.all([loadPdfJs(), loadPdfLib()]);
    // The core adapter describes PDF objects as opaque and supplies pdf-lib's own objects.
    return { pdfjs, PDFLib: PDFLib as unknown as PdfLibLike };
  }
  return null;
}
