// Document libraries load on demand from the application bundle.
import { createXmlCodec } from '../../core/documents/xml.js';

const pdfEntry = './assets/pdfjs-dist/pdf.min.mjs';
const pdfWorker = './assets/pdfjs-dist/pdf.worker.min.mjs';

/** @type {Map<string, Promise<any>>} */
const pending = new Map();

let xmlCodec = null;
/** Browser XML codec (DOMParser/XMLSerializer). */
export function getXml() {
  xmlCodec ??= createXmlCodec({ DOMParser: globalThis.DOMParser, XMLSerializer: globalThis.XMLSerializer });
  return xmlCodec;
}

export const loadJSZip = () => import('jszip').then(module => module.default);
export const loadPdfLib = () => import('pdf-lib');

/** SheetJS (vendored, see src/vendor/sheetjs/README.md). */
export function loadSheetJS() {
  if (!pending.has('sheetjs')) {
    pending.set('sheetjs', import('../../vendor/sheetjs/xlsx.mjs').catch(error => { pending.delete('sheetjs'); throw error; }));
  }
  return pending.get('sheetjs');
}

/**
 * Keep the worker module on the main thread for compatibility with the artifact frame.
 * Eval-based font compilation stays disabled by the editor.
 */
export function loadPdfJs() {
  if (!pending.has('pdfjs')) {
    const entry = new URL(pdfEntry, document.baseURI).href;
    const workerEntry = new URL(pdfWorker, document.baseURI).href;
    const promise = Promise.all([import(entry), import(workerEntry)]).then(([lib, worker]) => {
      globalThis.pdfjsWorker = worker;
      lib.GlobalWorkerOptions.workerSrc = workerEntry;
      return lib;
    });
    pending.set('pdfjs', promise.catch(error => {
      pending.delete('pdfjs');
      throw new Error(`Pembaca PDF gagal dimuat: ${error.message}`);
    }));
  }
  return pending.get('pdfjs');
}

/**
 * Libraries needed by each document kind.
 * @param {import('../../core/documents/document-kinds.js').DocumentKind} kind
 */
export async function libsFor(kind) {
  if (kind === 'xlsx' || kind === 'docx' || kind === 'pptx') return { JSZip: await loadJSZip(), xml: getXml() };
  if (kind === 'xls') return { XLSX: await loadSheetJS() };
  if (kind === 'pdf') {
    const [pdfjs, PDFLib] = await Promise.all([loadPdfJs(), loadPdfLib()]);
    return { pdfjs, PDFLib };
  }
  return {};
}
