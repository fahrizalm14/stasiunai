// Document editor file classification: which extensions open a dedicated document editor.

/** @typedef {'csv'|'tsv'|'xlsx'|'xls'|'docx'|'pptx'|'pdf'} DocumentKind */

/** @type {Record<string, DocumentKind>} */
export const DOCUMENT_EXTENSIONS = {
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.xlsx': 'xlsx',
  '.xls': 'xls',
  '.docx': 'docx',
  '.pptx': 'pptx',
  '.pdf': 'pdf',
};

// Base64 output of the bounded reader passes through proc.run (16 MiB stdout cap),
// so binary files must stay below ~12 MiB after encoding overhead.
/** @type {Record<DocumentKind, number>} */
export const MAX_DOCUMENT_BYTES = {
  csv: 5 * 1024 * 1024,
  tsv: 5 * 1024 * 1024,
  xlsx: 10 * 1024 * 1024,
  xls: 10 * 1024 * 1024,
  docx: 10 * 1024 * 1024,
  pptx: 10 * 1024 * 1024,
  pdf: 10 * 1024 * 1024,
};

/**
 * Return the lowercase extension (with dot) of a path's basename.
 * @param {string} filePath
 * @returns {string}
 */
export function extensionOf(filePath) {
  const base = String(filePath ?? '').split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/**
 * Determine which document editor handles a path, or null for the text editor.
 * @param {string} filePath
 * @returns {DocumentKind | null}
 */
export function documentKindForPath(filePath) {
  return DOCUMENT_EXTENSIONS[extensionOf(filePath)] ?? null;
}

/**
 * Return true when the document kind is stored as binary (zip/OLE/PDF) rather than text.
 * @param {DocumentKind | null} kind
 * @returns {boolean}
 */
export function isBinaryDocumentKind(kind) {
  return kind === 'xlsx' || kind === 'xls' || kind === 'docx' || kind === 'pptx' || kind === 'pdf';
}

/**
 * Detect the real container format from leading bytes.
 * @param {Uint8Array} bytes
 * @returns {'zip'|'ole'|'pdf'|'unknown'}
 */
export function sniffContainer(bytes) {
  const b = bytes || new Uint8Array();
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'zip';
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return 'ole';
  // %PDF may be preceded by junk bytes; the spec allows it within the first 1024 bytes.
  const head = String.fromCharCode(...b.subarray(0, Math.min(b.length, 1024)));
  if (head.includes('%PDF-')) return 'pdf';
  return 'unknown';
}

/**
 * Explain why bytes cannot be opened as the expected kind, or return null when they look valid.
 * OOXML files that are OLE containers are password-protected (encrypted) packages.
 * @param {DocumentKind} kind
 * @param {Uint8Array} bytes
 * @returns {string | null}
 */
export function containerProblem(kind, bytes) {
  if (kind === 'csv' || kind === 'tsv') return null;
  if (!bytes?.length) return 'File kosong atau tidak dapat dibaca.';
  const container = sniffContainer(bytes);
  if (kind === 'xlsx' || kind === 'docx' || kind === 'pptx') {
    if (container === 'ole') return 'File ini terenkripsi atau dilindungi kata sandi, sehingga tidak dapat dibuka di editor.';
    if (container !== 'zip') return 'File rusak atau bukan dokumen Office yang valid.';
    return null;
  }
  if (kind === 'xls') {
    if (container === 'zip') return 'File berekstensi .xls ini sebenarnya berformat .xlsx. Ganti ekstensinya lalu buka lagi.';
    if (container !== 'ole') return 'File rusak atau bukan workbook Excel .xls yang valid.';
    return null;
  }
  if (kind === 'pdf' && container !== 'pdf') return 'File rusak atau bukan PDF yang valid.';
  return null;
}
