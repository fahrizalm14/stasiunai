// Editable .docx model: paragraphs, basic tables, and images edited directly in
// word/document.xml. Untouched paragraphs, headers, footers, styles, and other parts
// are preserved byte-for-byte. Undo/redo stores document.xml snapshots per step.

import { openPackage, dataUrlFor, mediaMime, replaceMedia } from './ooxml-package.js';
import { NS, all, attr, detach, find, kid, kids, make } from './xml.js';
import { createHistory } from './history.js';

const DOC_PART_FALLBACK = 'word/document.xml';
const TWIPS_PER_PX = 15;
const EMU_PER_PX = 9525;
const TEXT_CONTAINERS = new Set(['hyperlink', 'fldSimple', 'ins', 'del', 'moveTo', 'moveFrom', 'smartTag', 'sdt', 'customXml']);
const PLAIN_RUN_CHILDREN = new Set(['rPr', 't', 'tab', 'br', 'cr', 'noBreakHyphen', 'softHyphen', 'lastRenderedPageBreak']);
const IGNORABLE = new Set(['pPr', 'bookmarkStart', 'bookmarkEnd', 'proofErr', 'permStart', 'permEnd', 'commentRangeStart', 'commentRangeEnd']);

/**
 * @typedef {{ text: string, bold: boolean, italic: boolean, underline: boolean }} RunView
 * @typedef {{ id: string, src: string, widthPx: number, heightPx: number, external: boolean }} ImageView
 * @typedef {{ kind: 'p', id: string, text: string, style: string, align: string, list: boolean, runs: RunView[], images: ImageView[], editable: boolean, lock: string }} ParagraphView
 * @typedef {{ kind: 'table', id: string, rows: { cells: Block[][] }[] }} TableView
 * @typedef {ParagraphView | TableView | { kind: 'other', id: string, label: string }} Block
 */

function runText(run) {
  let out = '';
  for (const child of kids(run, NS.w, '*')) {
    const name = child.localName;
    if (name === 't') out += child.textContent;
    else if (name === 'tab') out += '\t';
    else if (name === 'br' || name === 'cr') out += '\n';
    else if (name === 'noBreakHyphen') out += '-';
  }
  return out;
}

const runFlag = (run, tag) => {
  const el = kid(kid(run, NS.w, 'rPr'), NS.w, tag);
  if (!el) return false;
  const val = attr(el, 'w:val');
  return val !== '0' && val !== 'false' && val !== 'none';
};

function headingStyle(p) {
  const val = attr(kid(kid(p, NS.w, 'pPr'), NS.w, 'pStyle'), 'w:val') || '';
  if (/^title$/i.test(val)) return 'title';
  const m = /^(?:heading|judul)\s*([1-6])$/i.exec(val);
  return m ? `h${Math.min(Number(m[1]), 3)}` : 'p';
}

/**
 * @param {Uint8Array} bytes
 * @param {{ JSZip: any, xml: import('./xml.js').XmlCodec, onChange?: () => void }} libs
 */
export async function openDocx(bytes, { JSZip, xml, onChange }) {
  const pkg = await openPackage(bytes, { JSZip, xml });
  const mainRel = (await pkg.rels('')).find(rel => rel.type.endsWith('/officeDocument'));
  const docPart = mainRel?.path || DOC_PART_FALLBACK;
  if (!(await pkg.part(docPart))) throw new Error('Isi dokumen Word tidak ditemukan.');
  const history = createHistory({ onChange });
  const rels = await pkg.rels(docPart);
  /** @type {Map<string, string>} media path → data URL */
  const imageCache = new Map();
  let ids = new Map();
  let byId = new Map();
  let seq = 0;

  const doc = () => pkg.partSync(docPart);
  const body = () => kid(doc().documentElement, NS.w, 'body');
  function idOf(el) {
    if (!ids.has(el)) { const id = `n${++seq}`; ids.set(el, id); byId.set(id, el); }
    return ids.get(el);
  }
  function elOf(id, local) {
    const el = byId.get(id);
    if (!el || (local && el.localName !== local)) throw new Error('Elemen dokumen tidak ditemukan. Muat ulang tampilan.');
    return el;
  }

  async function imageSrc(relId) {
    const rel = rels.find(r => r.id === relId);
    if (!rel || rel.external) return { src: '', external: Boolean(rel?.external), path: '' };
    if (!imageCache.has(rel.path)) {
      const data = await pkg.bytesOf(rel.path);
      const mime = mediaMime(rel.path);
      imageCache.set(rel.path, data && mime ? dataUrlFor(data, mime) : '');
    }
    return { src: imageCache.get(rel.path), external: false, path: rel.path };
  }

  async function paragraphView(p) {
    const runs = [];
    const images = [];
    let lock = '';
    for (const child of kids(p, '*', '*')) {
      const name = child.localName;
      if (child.namespaceURI === NS.w && IGNORABLE.has(name)) continue;
      if (child.namespaceURI === NS.w && name === 'r') {
        if (kid(child, NS.w, 'fldChar') || kid(child, NS.w, 'instrText')) lock ||= 'Paragraf berisi field (mis. nomor halaman).';
        for (const drawing of kids(child, NS.w, 'drawing')) {
          const blip = find(drawing, NS.a, 'blip');
          const extent = find(drawing, NS.wp, 'extent');
          const src = await imageSrc(attr(blip, 'r:embed') || attr(blip, 'r:link') || '');
          images.push({
            id: idOf(drawing), src: src.src, external: src.external || Boolean(attr(blip, 'r:link')),
            widthPx: Math.round(Number(attr(extent, 'cx') || 0) / EMU_PER_PX), heightPx: Math.round(Number(attr(extent, 'cy') || 0) / EMU_PER_PX),
          });
        }
        if (kids(child, '*', '*').some(el => !PLAIN_RUN_CHILDREN.has(el.localName) && el.localName !== 'drawing')) {
          lock ||= 'Paragraf berisi catatan kaki, komentar, atau objek tersemat.';
        }
        const text = runText(child);
        if (text) runs.push({ text, bold: runFlag(child, 'b'), italic: runFlag(child, 'i'), underline: runFlag(child, 'u') });
        continue;
      }
      if (TEXT_CONTAINERS.has(name)) {
        const text = all(child, NS.w, 't').map(t => t.textContent).join('');
        if (name !== 'del' && name !== 'moveFrom' && text) runs.push({ text, bold: false, italic: false, underline: name === 'hyperlink' });
        lock ||= name === 'hyperlink' ? 'Paragraf berisi tautan.' : 'Paragraf berisi revisi, field, atau kontrol konten.';
        continue;
      }
      lock ||= 'Paragraf berisi konten khusus.';
    }
    const text = runs.map(r => r.text).join('');
    if (images.length && text) lock ||= 'Paragraf berisi teks dan gambar sekaligus.';
    const pPr = kid(p, NS.w, 'pPr');
    return {
      kind: /** @type {'p'} */ ('p'), id: idOf(p), text, style: headingStyle(p),
      align: attr(kid(pPr, NS.w, 'jc'), 'w:val') || '', list: Boolean(kid(pPr, NS.w, 'numPr')),
      runs, images, editable: !lock && !(images.length && !text), lock: lock ? `${lock} Sunting bagian ini di Word.` : '',
    };
  }

  async function blocksOf(container) {
    const out = [];
    for (const el of kids(container, '*', '*')) {
      if (el.namespaceURI !== NS.w) continue;
      if (el.localName === 'p') out.push(await paragraphView(el));
      else if (el.localName === 'tbl') {
        const rows = [];
        for (const tr of kids(el, NS.w, 'tr')) {
          const cells = [];
          for (const tc of kids(tr, NS.w, 'tc')) cells.push(await blocksOf(tc));
          rows.push({ cells });
        }
        out.push({ kind: 'table', id: idOf(el), rows });
      } else if (!['sectPr', 'tcPr', 'bookmarkStart', 'bookmarkEnd', 'proofErr'].includes(el.localName)) {
        out.push({ kind: 'other', id: idOf(el), label: 'Konten khusus dipertahankan tetapi tidak ditampilkan.' });
      }
    }
    return out;
  }

  let lastXml = pkg.serializePart(docPart);
  /** Run a document.xml mutation as one undoable step (serializing once per edit). */
  function mutate(label, fn) {
    const before = lastXml;
    const result = fn();
    if (result === false) return false;
    const after = pkg.serializePart(docPart);
    lastXml = after;
    pkg.touch(docPart);
    const restore = text => () => {
      pkg.setPartText(docPart, text);
      lastXml = text;
      ids = new Map();
      byId = new Map();
    };
    history.push({ label, undo: restore(before), redo: restore(after) });
    return result ?? true;
  }

  function writeParagraphText(p, text) {
    const textRuns = kids(p, NS.w, 'r').filter(r => kids(r, '*', '*').every(el => PLAIN_RUN_CHILDREN.has(el.localName)));
    const templateRPr = kid(textRuns.find(r => runText(r)) || textRuns[0] || null, NS.w, 'rPr');
    const insertBefore = textRuns.length ? textRuns[0] : null;
    const run = make(doc(), NS.w, 'r');
    if (templateRPr) run.appendChild(templateRPr.cloneNode(true));
    text.split('\n').forEach((line, i) => {
      if (i) run.appendChild(make(doc(), NS.w, 'br'));
      line.split('\t').forEach((part, j) => {
        if (j) run.appendChild(make(doc(), NS.w, 'tab'));
        if (!part) return;
        const t = make(doc(), NS.w, 't');
        t.setAttribute('xml:space', 'preserve');
        t.textContent = part;
        run.appendChild(t);
      });
    });
    if (insertBefore) p.insertBefore(run, insertBefore);
    else p.appendChild(run);
    for (const r of textRuns) detach(r);
  }

  function emptyParagraphLike(p) {
    const np = make(doc(), NS.w, 'p');
    const pPr = kid(p, NS.w, 'pPr');
    if (pPr) {
      const clone = /** @type {Element} */ (pPr.cloneNode(true));
      for (const sect of kids(clone, NS.w, 'sectPr')) detach(sect);
      np.appendChild(clone);
    }
    return np;
  }

  const sect = kid(body(), NS.w, 'sectPr');
  const pgSz = kid(sect, NS.w, 'pgSz');
  const pgMar = kid(sect, NS.w, 'pgMar');
  const clamp = (val, min, max, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, Math.round(n / TWIPS_PER_PX))) : fallback;
  };
  const page = {
    widthPx: clamp(attr(pgSz, 'w:w'), 320, 1400, 794),
    marginLeftPx: clamp(attr(pgMar, 'w:left'), 16, 160, 96),
    marginRightPx: clamp(attr(pgMar, 'w:right'), 16, 160, 96),
    marginTopPx: clamp(attr(pgMar, 'w:top'), 16, 160, 96),
  };

  return {
    history,
    page,
    warnings: pkg.names().some(n => /vbaProject\.bin$/i.test(n)) ? ['Dokumen berisi macro. Macro tidak dijalankan dan tetap dipertahankan.'] : [],
    /** @returns {Promise<Block[]>} */
    blocks: () => blocksOf(body()),
    setParagraphText(id, text) {
      const p = elOf(id, 'p');
      return mutate('text', () => {
        const current = kids(p, NS.w, 'r').map(runText).join('');
        const next = String(text ?? '').replace(/\r\n?/g, '\n');
        if (current === next) return false;
        writeParagraphText(p, next);
        return true;
      });
    },
    insertParagraphAfter(id) {
      const p = elOf(id, 'p');
      return mutate('insert', () => {
        const np = emptyParagraphLike(p);
        p.parentNode.insertBefore(np, p.nextSibling);
        return idOf(np);
      });
    },
    deleteParagraph(id) {
      const p = elOf(id, 'p');
      if (kid(kid(p, NS.w, 'pPr'), NS.w, 'sectPr')) throw new Error('Paragraf ini menyimpan pemisah bagian dan tidak dapat dihapus.');
      if (kids(p.parentNode, NS.w, 'p').length + kids(p.parentNode, NS.w, 'tbl').length <= 1) throw new Error('Bagian ini harus memiliki minimal satu paragraf.');
      return mutate('delete', () => { detach(p); return true; });
    },
    addTableRow(id) {
      const tbl = elOf(id, 'tbl');
      const last = kids(tbl, NS.w, 'tr').at(-1);
      if (!last) return false;
      return mutate('add-row', () => {
        const row = /** @type {Element} */ (last.cloneNode(true));
        for (const tc of kids(row, NS.w, 'tc')) {
          const ps = kids(tc, NS.w, 'p');
          for (const extra of [...kids(tc, NS.w, 'tbl'), ...ps.slice(1)]) detach(extra);
          if (ps[0]) for (const child of kids(ps[0], '*', '*')) if (child.localName !== 'pPr') detach(child);
        }
        tbl.insertBefore(row, last.nextSibling);
        return true;
      });
    },
    deleteTableRow(id, rowIndex) {
      const tbl = elOf(id, 'tbl');
      const rows = kids(tbl, NS.w, 'tr');
      if (rows.length <= 1) throw new Error('Tabel harus memiliki minimal satu baris.');
      if (!rows[rowIndex]) return false;
      return mutate('delete-row', () => { detach(rows[rowIndex]); return true; });
    },
    /** Scale an image by a factor (e.g. 1.25 or 0.8). */
    resizeImage(id, factor) {
      const drawing = elOf(id, 'drawing');
      return mutate('resize', () => {
        for (const ext of [find(drawing, NS.wp, 'extent'), find(find(drawing, NS.pic, 'spPr'), NS.a, 'ext')]) {
          if (!ext) continue;
          for (const key of ['cx', 'cy']) {
            const cur = Number(attr(ext, key)) || EMU_PER_PX * 100;
            ext.setAttribute(key, String(Math.max(EMU_PER_PX * 8, Math.round(cur * factor))));
          }
        }
        return true;
      });
    },
    /** Replace an image's bytes (same format). Affects every place that shares the media file. */
    async replaceImage(id, newBytes) {
      const drawing = elOf(id, 'drawing');
      const relId = attr(find(drawing, NS.a, 'blip'), 'r:embed');
      const rel = rels.find(r => r.id === relId);
      if (!rel || rel.external) throw new Error('Gambar ini tertaut ke sumber luar dan tidak dapat diganti.');
      const before = await replaceMedia(pkg, rel.path, newBytes);
      const mime = mediaMime(rel.path);
      const swap = data => () => { pkg.setBytes(rel.path, data); imageCache.set(rel.path, dataUrlFor(data, mime)); };
      swap(newBytes)();
      history.push({ label: 'image', undo: swap(before), redo: swap(newBytes) });
      return true;
    },
    isDirty: () => history.isDirty(),
    /** Call after the bytes from save() were written to disk successfully. */
    markSaved: () => history.markSaved(),
    async save() {
      return pkg.save();
    },
  };
}
