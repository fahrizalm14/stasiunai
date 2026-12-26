// PDF viewer/editor: serialized page rendering, zoom, non-blocking yielded text search,
// and undoable annotations (box, highlight, note) written via pdf-lib on save.

import type { PDFDocumentProxy, PageViewport, RenderTask } from 'pdfjs-dist';
import type { PdfAnnotationRect, PdfAnnotationType } from '../../core/documents/pdf-annotations.js';
import type { PdfLibraries } from './doc-libs.js';
import type { DocumentToast } from './doc-ui.js';

import { createAnnotationModel, inspectPdf, writeAnnotations } from '../../core/documents/pdf-annotations.js';
import { el, notice, separator, toolButton, toolbar } from './doc-ui.js';

type ScreenRect = { left: number, top: number, width: number, height: number };
type IndexedText = { str: string, transform: number[], width: number };

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const COLORS = { box: [0.86, 0.15, 0.15], highlight: [1, 0.85, 0], note: [0.9, 0.55, 0] };
const yieldFrame = () => new Promise(resolve => setTimeout(resolve, 0));

function hasErrorName(error: unknown, name: string) {
  return error !== null && typeof error === 'object' && 'name' in error && error.name === name;
}

export async function createPdfEditor({ bytes, libs, onChange, toast, promptText }: { bytes: Uint8Array, libs: PdfLibraries, onChange: () => void, toast?: DocumentToast, promptText?: (o: { title: string, label: string }) => Promise<string|null> }) {
  const { pdfjs, PDFLib } = libs;
  let current = bytes;
  let check = inspectPdf(current);
  const annots = createAnnotationModel({ onChange: () => { drawOverlay(); onChange(); } });
  let pdf: PDFDocumentProxy;
  let pageNum = 1;
  let zoomIndex = 2;
  let viewport: PageViewport|null = null;
  let mode: PdfAnnotationType|null = null;
  let selected = '';
  let destroyed = false;
  let sessionSeq = 0;
  let renderSeq = 0;
  let renderTask: RenderTask|null = null;

  const indexedPages: Map<number, IndexedText[]> = new Map();
  let hasAnyText = false;
  let indexComplete = false;
  let indexPromise: Promise<boolean> | null = null;
  let searchQuery = '';
  let matches: { page: number, item: IndexedText }[] = [];
  let matchAt = -1;

  async function load() {
    const task = pdfjs.getDocument({ data: current.slice(), isEvalSupported: false, disableAutoFetch: true, disableStream: true, enableXfa: false, stopAtErrors: false });
    task.onPassword = () => task.destroy();
    try {
      pdf = await task.promise;
    } catch (error) {
      if (hasErrorName(error, 'PasswordException') || check.encrypted) throw new Error('PDF ini dilindungi kata sandi dan tidak dapat dibuka di editor.');
      throw new Error('PDF rusak atau tidak dapat dibaca.');
    }
    resetSearchState();
  }

  function resetSearchState() {
    sessionSeq += 1;
    indexedPages.clear();
    hasAnyText = false;
    indexComplete = false;
    indexPromise = null;
    searchQuery = '';
    matches = [];
    matchAt = -1;
  }

  await load();

  const root = el('div', 'doc-editor doc-pdf-editor');
  const blockedNote = notice(check.saveBlocked || '', 'warning');
  blockedNote.hidden = !check.saveBlocked;
  root.appendChild(blockedNote);
  const prevBtn = toolButton({ label: 'Halaman sebelumnya', icon: 'chevron-left', onClick: () => go(pageNum - 1) });
  const pageInput = (el('input', 'doc-input doc-page-input') as HTMLInputElement);
  pageInput.type = 'number';
  pageInput.min = '1';
  pageInput.setAttribute('aria-label', 'Nomor halaman');
  pageInput.addEventListener('change', () => go(Number(pageInput.value) || 1));
  pageInput.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); go(Number(pageInput.value) || 1); } });
  const pageTotal = el('span', 'doc-counter');
  const nextBtn = toolButton({ label: 'Halaman berikutnya', icon: 'chevron-right', onClick: () => go(pageNum + 1) });
  const zoomOut = toolButton({ label: 'Perkecil', icon: 'zoom-out', onClick: () => setZoom(zoomIndex - 1) });
  const zoomLabel = el('span', 'doc-counter');
  const zoomIn = toolButton({ label: 'Perbesar', icon: 'zoom-in', onClick: () => setZoom(zoomIndex + 1) });
  const searchInput = (el('input', 'doc-input doc-pdf-search') as HTMLInputElement);
  searchInput.type = 'search';
  searchInput.placeholder = 'Cari teks…';
  searchInput.setAttribute('aria-label', 'Cari teks di PDF');
  searchInput.addEventListener('input', () => {
    if (!searchInput.value.trim()) {
      searchQuery = '';
      matches = [];
      matchAt = -1;
      searchInfo.textContent = '';
      drawOverlay();
    }
  });
  searchInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); void search(event.shiftKey ? -1 : 1); }
  });
  const searchInfo = el('span', 'doc-counter');
  searchInfo.setAttribute('aria-live', 'polite');
  const modeBtns = ({} as Record<string, HTMLButtonElement>);
  for (const [key, label] of [['box', 'Kotak'], ['highlight', 'Sorot'], ['note', 'Catatan']] as const) {
    modeBtns[key] = toolButton({ label: `Anotasi ${label}`, onClick: () => setMode(mode === key ? null : key), pressed: false });
    modeBtns[key].replaceChildren(el('span', 'doc-tool-label', label));
  }
  const deleteBtn = toolButton({ label: 'Hapus anotasi terpilih', icon: 'trash', onClick: () => { if (selected) { annots.remove(selected); selected = ''; } } });
  root.appendChild(toolbar('Alat PDF', prevBtn, pageInput, pageTotal, nextBtn, separator(), zoomOut, zoomLabel, zoomIn, separator(), searchInput, searchInfo, separator(), modeBtns.box, modeBtns.highlight, modeBtns.note, deleteBtn));
  const textNote = notice('PDF ini tidak memiliki lapisan teks, jadi pencarian teks tidak tersedia.', 'info');
  textNote.hidden = true;
  root.appendChild(textNote);

  const scroller = el('div', 'doc-page-scroll doc-pdf-scroll');
  const pageBox = el('div', 'doc-pdf-page');
  const canvas = (el('canvas', 'doc-pdf-canvas') as HTMLCanvasElement);
  const overlay = el('div', 'doc-pdf-overlay');
  overlay.tabIndex = 0;
  overlay.setAttribute('role', 'application');
  overlay.setAttribute('aria-label', 'Halaman PDF. Pilih alat anotasi lalu seret, atau tekan Enter untuk menambah anotasi di tengah halaman.');
  pageBox.append(canvas, overlay);
  scroller.appendChild(pageBox);
  root.appendChild(scroller);

  function sync() {
    pageInput.value = String(pageNum);
    pageInput.max = String(pdf.numPages);
    pageTotal.textContent = `/ ${pdf.numPages}`;
    prevBtn.disabled = pageNum <= 1;
    nextBtn.disabled = pageNum >= pdf.numPages;
    zoomLabel.textContent = `${Math.round(ZOOMS[zoomIndex] * 100)}%`;
    zoomOut.disabled = zoomIndex === 0;
    zoomIn.disabled = zoomIndex === ZOOMS.length - 1;
    for (const [key, btn] of Object.entries(modeBtns)) btn.setAttribute('aria-pressed', String(mode === key));
    deleteBtn.disabled = !selected;
    overlay.classList.toggle('is-drawing', Boolean(mode));
  }

  async function renderPage() {
    const seq = ++renderSeq;
    const prevTask = renderTask;
    renderTask = null;
    if (prevTask) {
      try { prevTask.cancel?.(); } catch { /* ignore */ }
      try { await prevTask.promise; } catch { /* cancelled */ }
    }
    if (destroyed || seq !== renderSeq) return;
    const page = await pdf.getPage(pageNum);
    if (destroyed || seq !== renderSeq) return;
    viewport = page.getViewport({ scale: ZOOMS[zoomIndex] * 1.333 });
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    pageBox.style.width = `${viewport.width}px`;
    pageBox.style.height = `${viewport.height}px`;
    const canvasContext = canvas.getContext('2d');
    if (!canvasContext) {
      toast?.('Halaman PDF gagal digambar.', { tone: 'error' });
      return;
    }
    const task = page.render({ canvasContext, viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined });
    renderTask = task;
    try {
      await task.promise;
    } catch (error) {
      if (!destroyed && seq === renderSeq && !hasErrorName(error, 'RenderingCancelledException')) {
        toast?.('Halaman PDF gagal digambar.', { tone: 'error' });
      }
      return;
    } finally {
      if (renderTask === task) renderTask = null;
    }
    if (destroyed || seq !== renderSeq) return;
    drawOverlay();
    sync();
  }

  function toScreenRect(viewport: PageViewport, r: PdfAnnotationRect) {
    const [x1, y1, x2, y2] = viewport.convertToViewportRectangle([r.x, r.y, r.x + r.w, r.y + r.h]);
    return { left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
  }
  function place(node: HTMLElement, rect: ScreenRect) {
    node.style.left = `${rect.left}px`; node.style.top = `${rect.top}px`;
    node.style.width = `${rect.width}px`; node.style.height = `${rect.height}px`;
  }

  function drawOverlay() {
    if (!viewport) return;
    const focusedInOverlay = typeof document !== 'undefined' && document.activeElement && overlay.contains(document.activeElement) && document.activeElement !== overlay;
    const nodes = [];
    let selectedBtn = null;
    const match = matches[matchAt];
    if (match && match.page === pageNum) {
      const tx = pdfjs.Util.transform(viewport.transform, match.item.transform);
      const h = Math.hypot(tx[2], tx[3]);
      const hl = el('div', 'doc-pdf-match');
      place(hl, { left: tx[4], top: tx[5] - h, width: match.item.width * viewport.scale, height: h });
      nodes.push(hl);
    }
    for (const a of annots.forPage(pageNum - 1)) {
      const btn = el('button', `doc-annot is-${a.type}${a.id === selected ? ' is-selected' : ''}`, a.type === 'note' ? a.text : '');
      (btn as HTMLButtonElement).type = 'button';
      btn.setAttribute('aria-label', `Anotasi ${a.type === 'box' ? 'kotak' : a.type === 'highlight' ? 'sorotan' : 'catatan'} belum disimpan${a.text ? `: ${a.text}` : ''}`);
      place(btn, toScreenRect(viewport, a.rect));
      btn.addEventListener('click', event => { event.stopPropagation(); selected = a.id; drawOverlay(); sync(); btn.focus(); });
      btn.addEventListener('keydown', event => { if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); annots.remove(a.id); selected = ''; overlay.focus(); } });
      if (a.id === selected) selectedBtn = btn;
      nodes.push(btn);
    }
    overlay.replaceChildren(...nodes);
    if (focusedInOverlay && selectedBtn) selectedBtn.focus();
    sync();
  }

  async function addAnnotation(screen: ScreenRect, targetPage = pageNum - 1, targetType: PdfAnnotationType|null = mode) {
    if (!targetType || !viewport) return;
    const [ax, ay] = viewport.convertToPdfPoint(screen.left, screen.top);
    const [bx, by] = viewport.convertToPdfPoint(screen.left + screen.width, screen.top + screen.height);
    const rect = { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
    if (rect.w < 4 || rect.h < 4) return;
    let text = '';
    if (targetType === 'note') {
      text = (await promptText?.({ title: 'Catatan PDF', label: 'Isi catatan' })) ?? '';
      if (destroyed || !text.trim()) return;
    }
    selected = annots.add({ page: targetPage, type: targetType, rect, color: (COLORS[targetType] as [number, number, number]), text });
  }

  let drag: { pointerId: number, x: number, y: number, page: number, type: PdfAnnotationType, ghost: HTMLElement }|null = null;
  function cancelDrag() {
    if (!drag) return;
    const activeDrag = drag;
    drag = null;
    activeDrag.ghost.remove();
    try { overlay.releasePointerCapture?.(activeDrag.pointerId); } catch { /* ignore */ }
  }

  overlay.addEventListener('pointerdown', event => {
    if (!mode || event.button !== 0 || event.target !== overlay) {
      if (event.target === overlay) { selected = ''; drawOverlay(); }
      return;
    }
    event.preventDefault();
    const box = overlay.getBoundingClientRect();
    drag = {
      pointerId: event.pointerId,
      x: event.clientX - box.left,
      y: event.clientY - box.top,
      page: pageNum - 1,
      type: mode,
      ghost: el('div', `doc-annot is-${mode} is-ghost`),
    };
    overlay.appendChild(drag.ghost);
    try { overlay.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
  });
  overlay.addEventListener('pointermove', event => {
    if (!drag) return;
    const box = overlay.getBoundingClientRect();
    const x = event.clientX - box.left; const y = event.clientY - box.top;
    place(drag.ghost, { left: Math.min(x, drag.x), top: Math.min(y, drag.y), width: Math.abs(x - drag.x), height: Math.abs(y - drag.y) });
  });
  overlay.addEventListener('pointerup', event => {
    if (!drag) return;
    const box = overlay.getBoundingClientRect();
    const x = event.clientX - box.left; const y = event.clientY - box.top;
    const start = drag;
    cancelDrag();
    void addAnnotation(
      { left: Math.min(x, start.x), top: Math.min(y, start.y), width: Math.abs(x - start.x), height: Math.abs(y - start.y) },
      start.page,
      start.type,
    );
  });
  overlay.addEventListener('pointercancel', cancelDrag);
  overlay.addEventListener('lostpointercapture', cancelDrag);
  overlay.addEventListener('keydown', event => {
    if (event.target !== overlay) return;
    if (event.key === 'Enter' && mode && viewport) {
      event.preventDefault();
      const w = Math.min(160, viewport.width / 2); const h = mode === 'highlight' ? 18 : 60;
      void addAnnotation({ left: (viewport.width - w) / 2, top: (viewport.height - h) / 2, width: w, height: h }, pageNum - 1, mode);
    } else if (event.key === 'Escape') {
      if (mode || selected) { event.preventDefault(); mode = null; selected = ''; drawOverlay(); }
    } else if (event.key === 'PageDown' || event.key === 'ArrowRight') {
      event.preventDefault(); go(pageNum + 1);
    } else if (event.key === 'PageUp' || event.key === 'ArrowLeft') {
      event.preventDefault(); go(pageNum - 1);
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault(); setZoom(zoomIndex + 1);
    } else if (event.key === '-') {
      event.preventDefault(); setZoom(zoomIndex - 1);
    }
  });

  function go(n: number) {
    if (n < 1 || n > pdf.numPages) { sync(); return; }
    pageNum = n;
    void renderPage();
  }
  function setZoom(i: number) { zoomIndex = Math.max(0, Math.min(ZOOMS.length - 1, i)); void renderPage(); }
  function setMode(next: PdfAnnotationType|null) { mode = next; sync(); overlay.focus(); }

  async function indexPage(n: number, seq: number) {
    if (indexedPages.has(n)) return indexedPages.get(n);
    const content = await (await pdf.getPage(n)).getTextContent();
    if (destroyed || seq !== sessionSeq) return [];
    const items = content.items.filter((item): item is Extract<typeof item, { str: string }> => 'str' in item && typeof item.str === 'string');
    indexedPages.set(n, items);
    if (items.some(item => item.str.trim())) hasAnyText = true;
    return items;
  }

  async function probeTextLayer() {
    const seq = sessionSeq;
    textNote.hidden = true;
    searchInput.disabled = false;
    for (let n = 1; n <= pdf.numPages; n += 1) {
      await indexPage(n, seq);
      if (destroyed || seq !== sessionSeq) return;
      if (hasAnyText) return;
      await yieldFrame();
      if (destroyed || seq !== sessionSeq) return;
    }
    indexComplete = true;
    textNote.hidden = false;
    searchInput.disabled = true;
  }

  function ensureFullTextIndex() {
    if (indexComplete) return Promise.resolve(hasAnyText);
    if (indexPromise) return indexPromise;
    const seq = sessionSeq;
    indexPromise = (async () => {
      for (let n = 1; n <= pdf.numPages; n += 1) {
        if (destroyed || seq !== sessionSeq) return false;
        if (!indexedPages.has(n)) {
          await indexPage(n, seq);
          if (destroyed || seq !== sessionSeq) return false;
          await yieldFrame();
        }
      }
      if (destroyed || seq !== sessionSeq) return false;
      indexComplete = true;
      textNote.hidden = hasAnyText;
      searchInput.disabled = !hasAnyText;
      return hasAnyText;
    })().finally(() => {
      if (seq === sessionSeq) indexPromise = null;
    });
    return indexPromise;
  }

  async function search(step: number) {
    const query = searchInput.value.trim().toLocaleLowerCase();
    if (!query) { searchQuery = ''; matches = []; matchAt = -1; searchInfo.textContent = ''; drawOverlay(); return; }
    if (!indexComplete) {
      searchInfo.textContent = 'Mengindeks…';
      if (!(await ensureFullTextIndex()) || destroyed) {
        if (!destroyed) searchInfo.textContent = '';
        return;
      }
    }
    if (searchQuery !== query) {
      searchQuery = query;
      matches = [];
      for (let n = 1; n <= pdf.numPages; n += 1) {
        for (const item of indexedPages.get(n) || []) {
          if (item.str.toLocaleLowerCase().includes(query)) matches.push({ page: n, item });
        }
      }
      matchAt = -1;
    }
    if (!matches.length) { searchInfo.textContent = 'Tidak ditemukan'; drawOverlay(); return; }
    matchAt = (matchAt + step + matches.length) % matches.length;
    searchInfo.textContent = `${matchAt + 1} / ${matches.length}`;
    if (matches[matchAt].page !== pageNum) go(matches[matchAt].page); else drawOverlay();
  }

  await renderPage();
  void probeTextLayer().catch(() => {});

  return {
    el: root,
    isDirty: () => annots.isDirty(),
    canUndo: () => annots.history.canUndo(),
    canRedo: () => annots.history.canRedo(),
    undo: () => annots.history.undo(),
    redo: () => annots.history.redo(),
    saveBlockedReason: () => check.saveBlocked,
    serialize: () => writeAnnotations(current, annots.list(), { PDFLib }),
    /** The saved file now contains the annotations; reload it into the viewer. */
    async afterSave(saved?: Uint8Array) {
      if (!saved) return;
      current = saved;
      check = inspectPdf(current);
      annots.clearAfterSave();
      selected = '';
      searchInfo.textContent = '';
      await pdf?.destroy?.();
      await load();
      await renderPage();
      void probeTextLayer().catch(() => {});
    },
    statusText: () => `Hal. ${pageNum} / ${pdf.numPages} · ${Math.round(ZOOMS[zoomIndex] * 100)}%`,
    focus: () => overlay.focus(),
    destroy() {
      destroyed = true;
      sessionSeq += 1;
      renderSeq += 1;
      cancelDrag();
      renderTask?.cancel?.();
      void pdf?.destroy?.();
    },
  };
}
