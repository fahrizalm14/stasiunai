// Lazy loaders for document libraries. Nothing loads at app startup; each library is
// fetched the first time a matching document opens. Versions are pinned (CSP allows
// cdn.jsdelivr.net/npm); classic scripts carry SRI hashes.

import { createXmlCodec } from '../../core/documents/xml.js';

export const LIB_URLS = {
  jszip: 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js',
  pdfLib: 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js',
  pdfjs: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs',
  pdfjsWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs',
};

const SRI = {
  jszip: 'sha384-+mbV2IY1Zk/X1p/nWllGySJSUN8uMs+gUAN10Or95UBH0fpj6GfKgPmgC5EXieXG',
  pdfLib: 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI',
};

const LOAD_TIMEOUT_MS = 20_000;

/** @type {Map<string, Promise<any>>} */
const pending = new Map();

function loadScript(key, globalName) {
  if (globalThis[globalName]) return Promise.resolve(globalThis[globalName]);
  if (pending.has(key)) return pending.get(key);
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        script.remove?.();
        reject(err);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => {
      finish(new Error('Waktu memuat pustaka dokumen habis. Periksa koneksi internet lalu coba lagi.'));
    }, LOAD_TIMEOUT_MS);
    script.src = LIB_URLS[key];
    script.integrity = SRI[key];
    script.crossOrigin = 'anonymous';
    script.async = true;
    script.onload = () => (globalThis[globalName]
      ? finish(null, globalThis[globalName])
      : finish(new Error('Pustaka dokumen gagal dimuat.')));
    script.onerror = () => finish(new Error('Pustaka dokumen gagal dimuat. Periksa koneksi internet lalu coba lagi.'));
    document.head.appendChild(script);
  });
  pending.set(key, promise.catch(error => { pending.delete(key); throw error; }));
  return pending.get(key);
}

let xmlCodec = null;
/** Browser XML codec (DOMParser/XMLSerializer). */
export function getXml() {
  xmlCodec ??= createXmlCodec({ DOMParser: globalThis.DOMParser, XMLSerializer: globalThis.XMLSerializer });
  return xmlCodec;
}

export const loadJSZip = () => loadScript('jszip', 'JSZip');
export const loadPdfLib = () => loadScript('pdfLib', 'PDFLib');

/** SheetJS (vendored, see src/vendor/sheetjs/README.md). */
export function loadSheetJS() {
  if (!pending.has('sheetjs')) {
    pending.set('sheetjs', import('../../vendor/sheetjs/xlsx.mjs').catch(error => { pending.delete('sheetjs'); throw error; }));
  }
  return pending.get('sheetjs');
}

/**
 * pdf.js runs its worker code on the main thread (a cross-origin module worker is not
 * allowed in the artifact frame). Eval-based font compilation stays disabled.
 */
export function loadPdfJs() {
  if (!pending.has('pdfjs')) {
    const promise = (async () => {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Waktu memuat pustaka dokumen habis. Periksa koneksi internet lalu coba lagi.'));
        }, LOAD_TIMEOUT_MS);
      });
      try {
        const [lib, worker] = await Promise.race([
          Promise.all([import(LIB_URLS.pdfjs), import(LIB_URLS.pdfjsWorker)]),
          timeout,
        ]);
        globalThis.pdfjsWorker = worker;
        lib.GlobalWorkerOptions.workerSrc = LIB_URLS.pdfjsWorker;
        return lib;
      } finally {
        clearTimeout(timer);
      }
    })();
    pending.set('pdfjs', promise.catch(error => { pending.delete('pdfjs'); throw new Error(`Pembaca PDF gagal dimuat: ${error.message}`); }));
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
