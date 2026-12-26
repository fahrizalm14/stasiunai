// Editable .pptx model: slide text paragraphs and pictures edited in slide XML parts.
// Layouts, masters, themes, notes, media, and untouched slides are preserved as-is.

import { openPackage, dataUrlFor, mediaMime, replaceMedia } from './ooxml-package.js';
import { NS, attr, detach, find, kid, kids, make, path } from './xml.js';
import { createHistory } from './history.js';
import type { JSZipLike, XmlCodec } from './ooxml-package.js';
import type { HistoryStack } from './history.js';

export interface SlideParagraph {
  id: string;
  text: string;
  sizePt: number;
  bold: boolean;
  italic: boolean;
  align: string;
  editable: boolean;
  lock: string;
}

export interface SlideShape {
  id: string;
  kind: 'text' | 'image' | 'other';
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  paragraphs: SlideParagraph[];
  src: string;
  label: string;
  placeholder: string;
}

export interface SlideSize {
  cx: number;
  cy: number;
}

export interface PptxDocumentModel {
  history: HistoryStack;
  size: SlideSize;
  slideCount: number;
  readonly lastChangedSlide: number;
  warnings: string[];
  slide: (index: number) => Promise<{ shapes: SlideShape[] }>;
  setParagraphText: (index: number, id: string, text: string) => boolean;
  replaceImage: (index: number, id: string, newBytes: Uint8Array) => Promise<boolean>;
  isDirty: () => boolean;
  markSaved: () => void;
  save: () => Promise<Uint8Array>;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PlaceholderInfo {
  type: string;
  idx: string | null;
}

const DEFAULT_SIZE: Record<string, number> = { title: 36, ctrTitle: 40, subTitle: 24 };

function xfrmOf(spPr: Element | null): Box | null {
  const xfrm = kid(spPr, NS.a, 'xfrm');
  const off = kid(xfrm, NS.a, 'off');
  const ext = kid(xfrm, NS.a, 'ext');
  if (!off || !ext) return null;
  return {
    x: Number(attr(off, 'x')) || 0,
    y: Number(attr(off, 'y')) || 0,
    w: Number(attr(ext, 'cx')) || 0,
    h: Number(attr(ext, 'cy')) || 0,
  };
}

function placeholderOf(sp: Element): PlaceholderInfo | null {
  const nv = kid(sp, NS.p, 'nvSpPr') || kid(sp, NS.p, 'nvPicPr') || kid(sp, NS.p, 'nvGraphicFramePr');
  const ph = path(nv, [NS.p, 'nvPr'], [NS.p, 'ph']);
  return ph ? { type: attr(ph, 'type') || 'body', idx: attr(ph, 'idx') } : null;
}

function nameOf(sp: Element): string {
  const nv = kids(sp, NS.p, '*').find(el => el.localName.startsWith('nv'));
  return attr(kid(nv, NS.p, 'cNvPr'), 'name') || '';
}

function paragraphText(p: Element): string {
  let out = '';
  for (const child of kids(p, NS.a, '*')) {
    if (child.localName === 'r' || child.localName === 'fld') out += kid(child, NS.a, 't')?.textContent ?? '';
    else if (child.localName === 'br') out += '\n';
  }
  return out;
}

export async function openPptx(
  bytes: Uint8Array,
  { JSZip, xml, onChange }: { JSZip: JSZipLike; xml: XmlCodec; onChange?: () => void },
): Promise<PptxDocumentModel> {
  const pkg = await openPackage(bytes, { JSZip, xml });
  const presRel = (await pkg.rels('')).find(rel => rel.type.endsWith('/officeDocument'));
  const presPart = presRel?.path || 'ppt/presentation.xml';
  const pres = await pkg.part(presPart);
  if (!pres) throw new Error('Isi presentasi tidak ditemukan.');
  const presRels = await pkg.rels(presPart);
  const slideParts = kids(kid(pres.documentElement, NS.p, 'sldIdLst'), NS.p, 'sldId')
    .map(el => presRels.find(rel => rel.id === attr(el, 'r:id'))?.path)
    .filter((p): p is string => Boolean(p));
  const sldSz = kid(pres.documentElement, NS.p, 'sldSz');
  const rawCx = Number(attr(sldSz, 'cx'));
  const rawCy = Number(attr(sldSz, 'cy'));
  const size: SlideSize = {
    cx: Number.isFinite(rawCx) && rawCx > 0 ? rawCx : 9144000,
    cy: Number.isFinite(rawCy) && rawCy > 0 ? rawCy : 6858000,
  };
  const history = createHistory({ onChange });
  const imageCache = new Map<string, string>();
  const idMaps = new Map<string, { ids: Map<Element, string>; byId: Map<string, Element> }>();
  /** Cached last serialized XML per slide part */
  const lastSlideXml = new Map<string, string>();
  let lastChangedSlide = -1;
  let seq = 0;

  function idOf(part: string, el: Element): string {
    let m = idMaps.get(part);
    if (!m) {
      m = { ids: new Map(), byId: new Map() };
      idMaps.set(part, m);
    }
    const existing = m.ids.get(el);
    if (existing !== undefined) return existing;
    const id = `s${++seq}`;
    m.ids.set(el, id);
    m.byId.set(id, el);
    return id;
  }

  function elOf(part: string, id: string): Element {
    const el = idMaps.get(part)?.byId.get(id);
    if (!el) throw new Error('Elemen slide tidak ditemukan. Muat ulang tampilan.');
    return el;
  }

  const slidePart = (index: number): string => {
    const part = slideParts[index];
    if (!part) throw new Error('Slide tidak ditemukan.');
    return part;
  };

  /** Inherit position from the layout, then the master, for placeholders without xfrm. */
  async function inheritedXfrm(part: string, ph: PlaceholderInfo): Promise<Box | null> {
    let owner = part;
    for (const type of ['slideLayout', 'slideMaster']) {
      const rel = (await pkg.relsOfType(owner, type))[0];
      if (!rel) return null;
      const doc = await pkg.part(rel.path);
      const shapes = kids(find(doc, NS.p, 'spTree'), NS.p, 'sp');
      const match = shapes.find(s => { const p = placeholderOf(s); return Boolean(p && ph.idx && p.idx === ph.idx); })
        || shapes.find(s => placeholderOf(s)?.type === ph.type);
      const xf = match ? xfrmOf(kid(match, NS.p, 'spPr')) : null;
      if (xf) return xf;
      owner = rel.path;
    }
    return null;
  }

  async function imageSrc(part: string, relId: string): Promise<string> {
    const rel = await pkg.relById(part, relId);
    if (!rel || rel.external) return '';
    if (!imageCache.has(rel.path)) {
      const data = await pkg.bytesOf(rel.path);
      const mime = mediaMime(rel.path);
      imageCache.set(rel.path, data && mime ? dataUrlFor(data, mime) : '');
    }
    return imageCache.get(rel.path) ?? '';
  }

  function paragraphView(part: string, p: Element, ph: PlaceholderInfo | null): SlideParagraph {
    const firstR = kid(p, NS.a, 'r');
    const rPr = kid(firstR, NS.a, 'rPr') || kid(p, NS.a, 'endParaRPr');
    const sz = Number(attr(rPr, 'sz') || 0);
    const hasField = Boolean(kid(p, NS.a, 'fld'));
    return {
      id: idOf(part, p),
      text: paragraphText(p),
      sizePt: sz ? sz / 100 : ((ph && DEFAULT_SIZE[ph.type]) ?? 20),
      bold: attr(rPr, 'b') === '1',
      italic: attr(rPr, 'i') === '1',
      align: attr(kid(p, NS.a, 'pPr'), 'algn') || '',
      editable: !hasField,
      lock: hasField ? 'Paragraf berisi field otomatis (mis. nomor slide). Sunting di PowerPoint.' : '',
    };
  }

  async function shapeView(part: string, el: Element): Promise<SlideShape | null> {
    const local = el.localName;
    const ph = placeholderOf(el);
    const spPr = kid(el, NS.p, 'spPr') || kid(el, NS.p, 'grpSpPr');
    let box = local === 'graphicFrame' ? null : xfrmOf(spPr);
    if (local === 'graphicFrame') {
      const xf = kid(el, NS.p, 'xfrm');
      const off = kid(xf, NS.a, 'off');
      const ext = kid(xf, NS.a, 'ext');
      if (off && ext) {
        box = {
          x: Number(attr(off, 'x')) || 0,
          y: Number(attr(off, 'y')) || 0,
          w: Number(attr(ext, 'cx')) || 0,
          h: Number(attr(ext, 'cy')) || 0,
        };
      }
    }
    if (!box && ph) box = await inheritedXfrm(part, ph);
    const base = {
      id: idOf(part, el),
      name: nameOf(el),
      placeholder: ph?.type || '',
      ...(box || { x: 0, y: 0, w: size.cx, h: 0 }),
      paragraphs: [] as SlideParagraph[],
      src: '',
      label: '',
    };
    if (local === 'sp') {
      const body = kid(el, NS.p, 'txBody');
      if (!body) return null;
      return { ...base, kind: 'text', paragraphs: kids(body, NS.a, 'p').map(p => paragraphView(part, p, ph)) };
    }
    if (local === 'pic') {
      const blip = find(el, NS.a, 'blip');
      return { ...base, kind: 'image', src: await imageSrc(part, attr(blip, 'r:embed') || '') };
    }
    const label = local === 'graphicFrame'
      ? 'Tabel atau grafik (dipertahankan, belum dapat disunting)'
      : 'Grup objek (dipertahankan, belum dapat disunting)';
    return { ...base, kind: 'other', label };
  }

  function mutate(part: string, index: number, label: string, fn: () => boolean): boolean {
    const before = lastSlideXml.get(part) ?? pkg.serializePart(part);
    if (fn() === false) return false;
    const after = pkg.serializePart(part);
    lastSlideXml.set(part, after);
    lastChangedSlide = index;
    pkg.touch(part);
    const restore = (text: string) => () => {
      pkg.setPartText(part, text);
      lastSlideXml.set(part, text);
      lastChangedSlide = index;
      idMaps.delete(part);
    };
    history.push({ label, undo: restore(before), redo: restore(after) });
    return true;
  }

  return {
    history,
    size,
    slideCount: slideParts.length,
    get lastChangedSlide() { return lastChangedSlide; },
    warnings: pkg.names().some(n => /vbaProject\.bin$/i.test(n)) ? ['Presentasi berisi macro. Macro tidak dijalankan dan tetap dipertahankan.'] : [],
    async slide(index: number): Promise<{ shapes: SlideShape[] }> {
      const part = slidePart(index);
      const doc = await pkg.part(part);
      const tree = find(doc, NS.p, 'spTree');
      const shapes: SlideShape[] = [];
      for (const el of kids(tree, NS.p, '*')) {
        if (!['sp', 'pic', 'graphicFrame', 'grpSp'].includes(el.localName)) continue;
        const view = await shapeView(part, el);
        if (view) shapes.push(view);
      }
      return { shapes };
    },
    setParagraphText(index: number, id: string, text: string): boolean {
      const part = slidePart(index);
      const p = elOf(part, id);
      const next = String(text ?? '').replace(/\r\n?/g, '\n');
      if (paragraphText(p) === next) return false;
      if (kid(p, NS.a, 'fld')) throw new Error('Paragraf berisi field otomatis dan tidak dapat disunting di sini.');
      return mutate(part, index, 'text', () => {
        const doc = p.ownerDocument;
        if (!doc) return false;
        const firstR = kid(p, NS.a, 'r');
        const rPr = kid(firstR, NS.a, 'rPr');
        for (const el of [...kids(p, NS.a, 'r'), ...kids(p, NS.a, 'br')]) detach(el);
        const end = kid(p, NS.a, 'endParaRPr');
        next.split('\n').forEach((line, i) => {
          if (i) {
            const br = make(doc, NS.a, 'br');
            if (rPr) br.appendChild(rPr.cloneNode(true));
            p.insertBefore(br, end);
          }
          if (!line) return;
          const r = make(doc, NS.a, 'r');
          if (rPr) r.appendChild(rPr.cloneNode(true));
          const t = make(doc, NS.a, 't');
          t.textContent = line;
          r.appendChild(t);
          p.insertBefore(r, end);
        });
        return true;
      });
    },
    async replaceImage(index: number, id: string, newBytes: Uint8Array): Promise<boolean> {
      const part = slidePart(index);
      const el = elOf(part, id);
      const rel = await pkg.relById(part, attr(find(el, NS.a, 'blip'), 'r:embed') || '');
      if (!rel || rel.external) throw new Error('Gambar ini tertaut ke sumber luar dan tidak dapat diganti.');
      const before = await replaceMedia(pkg, rel.path, newBytes);
      const mime = mediaMime(rel.path);
      const swap = (data: Uint8Array | null) => () => {
        if (!data) return;
        lastChangedSlide = index;
        pkg.setBytes(rel.path, data);
        imageCache.set(rel.path, dataUrlFor(data, mime));
      };
      swap(newBytes)();
      history.push({ label: 'image', undo: swap(before), redo: swap(newBytes) });
      return true;
    },
    isDirty: () => history.isDirty(),
    /** Call after the bytes from save() were written to disk successfully. */
    markSaved: () => history.markSaved(),
    async save(): Promise<Uint8Array> {
      return pkg.save();
    },
  };
}
