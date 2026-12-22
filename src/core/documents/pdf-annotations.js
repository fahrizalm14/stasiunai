// PDF annotation editing: an undoable list of simple annotations (box, highlight, note)
// written as real PDF annotation objects with appearance streams via pdf-lib.

import { createHistory } from './history.js';

/**
 * @typedef {{ id: string, page: number, type: 'box'|'highlight'|'note', rect: { x: number, y: number, w: number, h: number }, color: [number, number, number], text: string }} PdfAnnotation
 */

const AUTHOR = 'StasiunAI';

function includesAscii(bytes, needle) {
  const n = needle.length;
  outer: for (let i = 0; i + n <= bytes.length; i += 1) {
    for (let j = 0; j < n; j += 1) if (bytes[i + j] !== needle.charCodeAt(j)) continue outer;
    return true;
  }
  return false;
}

/**
 * Quick structural checks before editing. Encrypted files cannot be rewritten without the
 * key; rewriting a signed file would invalidate its signatures.
 * @param {Uint8Array} bytes
 * @returns {{ encrypted: boolean, signed: boolean, saveBlocked: string|null }}
 */
export function inspectPdf(bytes) {
  const encrypted = includesAscii(bytes, '/Encrypt');
  const signed = includesAscii(bytes, '/ByteRange') && includesAscii(bytes, '/Sig');
  let saveBlocked = null;
  if (encrypted) saveBlocked = 'PDF ini terenkripsi. Anotasi tidak dapat disimpan tanpa merusak enkripsinya.';
  else if (signed) saveBlocked = 'PDF ini memiliki tanda tangan digital. Menyimpan anotasi akan membatalkan tanda tangan, jadi Simpan diblokir.';
  return { encrypted, signed, saveBlocked };
}

/**
 * Undoable annotation list (one per editor).
 * @param {{ onChange?: () => void }} [opts]
 */
export function createAnnotationModel({ onChange } = {}) {
  /** @type {PdfAnnotation[]} */
  let items = [];
  let seq = 0;
  const history = createHistory({ onChange });
  return {
    history,
    list: () => items.slice(),
    forPage: page => items.filter(item => item.page === page),
    /** @param {Omit<PdfAnnotation, 'id'>} input */
    add(input) {
      const item = { ...input, id: `a${++seq}`, rect: { ...input.rect }, text: String(input.text ?? '') };
      items = [...items, item];
      history.push({ label: 'add', undo: () => { items = items.filter(a => a.id !== item.id); }, redo: () => { items = [...items, item]; } });
      return item.id;
    },
    remove(id) {
      const index = items.findIndex(a => a.id === id);
      if (index === -1) return false;
      const item = items[index];
      items = items.filter(a => a.id !== id);
      history.push({ label: 'remove', undo: () => { items = [...items.slice(0, index), item, ...items.slice(index)]; }, redo: () => { items = items.filter(a => a.id !== id); } });
      return true;
    },
    /** After a successful save the annotations live in the file itself. */
    clearAfterSave() {
      items = [];
      history.reset();
    },
    isDirty: () => history.isDirty() && items.length > 0,
  };
}

function safeWinAnsi(font, text) {
  // Standard fonts only encode WinAnsi; replace anything else for the appearance stream.
  let out = '';
  for (const ch of text) {
    try { font.encodeText(ch); out += ch; } catch { out += '?'; }
  }
  return out;
}

function wrapLines(font, text, size, width) {
  const lines = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      const next = line + word;
      if (line && font.widthOfTextAtSize(next, size) > width) { lines.push(line.trimEnd()); line = word.trimStart(); }
      else line = next;
    }
    lines.push(line);
  }
  return lines;
}

/**
 * Write annotations into the PDF and return new bytes.
 * @param {Uint8Array} bytes
 * @param {PdfAnnotation[]} annotations
 * @param {{ PDFLib: any }} libs
 * @returns {Promise<Uint8Array>}
 */
export async function writeAnnotations(bytes, annotations, { PDFLib }) {
  const blocked = inspectPdf(bytes).saveBlocked;
  if (blocked) throw new Error(blocked);
  const {
    PDFDocument, PDFHexString, PDFString, StandardFonts,
    pushGraphicsState, popGraphicsState, setStrokingRgbColor, setFillingRgbColor, setLineWidth,
    rectangle, stroke, fill, beginText, endText, setFontAndSize, moveText, showText, setGraphicsState,
  } = PDFLib;
  let pdf;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (error) {
    if (/encrypt/i.test(String(error?.message))) throw new Error('PDF ini terenkripsi dan tidak dapat disunting.');
    throw new Error('PDF rusak atau tidak dapat dibaca untuk disimpan.');
  }
  const ctx = pdf.context;
  const pages = pdf.getPages();
  const needsFont = annotations.some(a => a.type === 'note');
  const font = needsFont ? await pdf.embedFont(StandardFonts.Helvetica) : null;

  for (const a of annotations) {
    const page = pages[a.page];
    if (!page) continue;
    const { x, y, w, h } = a.rect;
    const [r, g, b] = a.color;
    const bbox = [0, 0, w, h];
    const ops = [pushGraphicsState()];
    const resources = {};
    if (a.type === 'box') {
      ops.push(setStrokingRgbColor(r, g, b), setLineWidth(1.5), rectangle(0.75, 0.75, w - 1.5, h - 1.5), stroke());
    } else if (a.type === 'highlight') {
      resources.ExtGState = { GS0: { Type: 'ExtGState', ca: 0.35, CA: 0.35, BM: 'Multiply' } };
      ops.push(setGraphicsState('GS0'), setFillingRgbColor(r, g, b), rectangle(0, 0, w, h), fill());
    } else {
      resources.Font = { Helv: font.ref };
      ops.push(setFillingRgbColor(1, 0.98, 0.8), rectangle(0, 0, w, h), fill());
      ops.push(setStrokingRgbColor(r, g, b), setLineWidth(1), rectangle(0.5, 0.5, w - 1, h - 1), stroke());
      const size = 10;
      const lines = wrapLines(font, safeWinAnsi(font, a.text), size, Math.max(10, w - 8));
      ops.push(setFillingRgbColor(0.1, 0.1, 0.1), beginText(), setFontAndSize('Helv', size), moveText(4, h - 4 - size));
      lines.forEach((line, i) => {
        if (i) ops.push(moveText(0, -(size + 2)));
        ops.push(showText(font.encodeText(line)));
      });
      ops.push(endText());
    }
    ops.push(popGraphicsState());
    const ap = ctx.register(ctx.formXObject(ops, { BBox: bbox, Resources: resources }));
    const dict = {
      Type: 'Annot',
      Rect: [x, y, x + w, y + h],
      C: [r, g, b],
      F: 4,
      T: PDFHexString.fromText(AUTHOR),
      NM: PDFString.of(`stasiunai-${a.id}-${Date.now()}`),
      Contents: PDFHexString.fromText(a.text || ''),
      AP: { N: ap },
    };
    if (a.type === 'box') Object.assign(dict, { Subtype: 'Square', Border: [0, 0, 1.5] });
    else if (a.type === 'highlight') Object.assign(dict, { Subtype: 'Highlight', QuadPoints: [x, y + h, x + w, y + h, x, y, x + w, y] });
    else Object.assign(dict, { Subtype: 'FreeText', DA: PDFString.of(`/Helv 10 Tf ${r} ${g} ${b} rg`) });
    const ref = ctx.register(ctx.obj(dict));
    page.node.addAnnot(ref);
  }
  return pdf.save({ useObjectStreams: false });
}

/**
 * Count annotations per page whose author is StasiunAI (used by tests and the UI status).
 * @param {Uint8Array} bytes
 * @param {{ PDFLib: any }} libs
 */
export async function countAnnotations(bytes, { PDFLib }) {
  const pdf = await PDFLib.PDFDocument.load(bytes, { updateMetadata: false });
  return pdf.getPages().map(page => {
    const annots = page.node.Annots();
    if (!annots) return 0;
    let n = 0;
    for (let i = 0; i < annots.size(); i += 1) {
      const dict = annots.lookup(i, PDFLib.PDFDict);
      const author = dict?.lookup(PDFLib.PDFName.of('T'));
      if (author && author.decodeText?.() === AUTHOR) n += 1;
    }
    return n;
  });
}
