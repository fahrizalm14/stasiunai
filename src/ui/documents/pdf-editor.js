// PDF viewer/editor: page navigation, zoom, text search (when a text layer exists), and
// simple annotations (box, highlight, note) that are undoable until saved.

import { createAnnotationModel, inspectPdf, writeAnnotations } from '../../core/documents/pdf-annotations.js';
import { el, notice, separator, toolButton, toolbar } from './doc-ui.js';

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const COLORS = { box: [0.86, 0.15, 0.15], highlight: [1, 0.85, 0], note: [0.9, 0.55, 0] };

/**
 * @param {{ bytes: Uint8Array, libs: { pdfjs: any, PDFLib: any }, onChange: () => void, toast?: (m: string, o?: any) => void, promptText?: (o: { title: string, label: string }) => Promise<string|null> }} opts
 */
export async function createPdfEditor({ bytes, libs, onChange, toast, promptText }) {
  const { pdfjs, PDFLib } = libs;
  let current = bytes;
  let check = inspectPdf(current);
  const annots = createAnnotationModel({ onChange: () => { drawOverlay(); onChange(); } });
  let pdf = null;
  let pageNum = 1;
  let zoomIndex = 2;
  let viewport = null;
  let mode = /** @type {null|'box'|'highlight'|'note'} */ (null);
  let selected = '';
  /** @type {{ page: number, items: { str: string, transform: number[], width: number }[] }[] | null} */
  let textIndex = null;
  let matches = [];
  let matchAt = -1;
  let renderTask = null;

  async function load() {
    const task = pdfjs.getDocument({ data: current.slice(), isEvalSupported: false, disableAutoFetch: true, disableStream: true, enableXfa: false, stopAtErrors: false });
    task.onPassword = () => task.destroy();
    try {
      pdf = await task.promise;
    } catch (error) {
      if (error?.name === 'PasswordException' || check.encrypted) throw new Error('PDF ini dilindungi kata sandi dan tidak dapat dibuka di editor.');
      throw new Error('PDF rusak atau tidak dapat dibaca.');
    }
    textIndex = null;
  }
  await load();

  const root = el('div', 'doc-editor doc-pdf-editor');
  const blockedNote = notice(check.saveBlocked || '', 'warning');
  blockedNote.hidden = !check.saveBlocked;
  root.appendChild(blockedNote);
  const prevBtn = toolButton({ label: 'Halaman sebelumnya', icon: 'chevron-left', onClick: () => go(pageNum - 1) });
  const pageInput = /** @type {HTMLInputElement} */ (el('input', 'doc-input doc-page-input'));
  pageInput.type = 'number';
  pageInput.min = '1';
  pageInput.setAttribute('aria-label', 'Nomor halaman');
  pageInput.addEventListener('change', () => go(Number(pageInput.value) || 1));
  const pageTotal = el('span', 'doc-counter');
  const nextBtn = toolButton({ label: 'Halaman berikutnya', icon: 'chevron-right', onClick: () => go(pageNum + 1) });
  const zoomOut = toolButton({ label: 'Perkecil', icon: 'zoom-out', onClick: () => setZoom(zoomIndex - 1) });
  const zoomLabel = el('span', 'doc-counter');
  const zoomIn = toolButton({ label: 'Perbesar', icon: 'zoom-in', onClick: () => setZoom(zoomIndex + 1) });
  const searchInput = /** @type {HTMLInputElement} */ (el('input', 'doc-input doc-pdf-search'));
  searchInput.type = 'search';
  searchInput.placeholder = 'Cari teks…';
  searchInput.setAttribute('aria-label', 'Cari teks di PDF');
  searchInput.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void search(event.shiftKey ? -1 : 1); } });
  const searchInfo = el('span', 'doc-counter');
  searchInfo.setAttribute('aria-live', 'polite');
  const modeBtns = /** @type {Record<string, HTMLButtonElement>} */ ({});
  for (const [key, label] of [['box', 'Kotak'], ['highlight', 'Sorot'], ['note', 'Catatan']]) {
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
  const canvas = /** @type {HTMLCanvasElement} */ (el('canvas', 'doc-pdf-canvas'));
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
    const page = await pdf.getPage(pageNum);
    viewport = page.getViewport({ scale: ZOOMS[zoomIndex] * 1.333 });
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    pageBox.style.width = `${viewport.width}px`;
    pageBox.style.height = `${viewport.height}px`;
    renderTask?.cancel?.();
    renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined });
    try { await renderTask.promise; } catch (error) { if (error?.name !== 'RenderingCancelledException') toast?.('Halaman PDF gagal digambar.', { tone: 'error' }); }
    drawOverlay();
    sync();
  }

  function toScreenRect(r) {
    const [x1, y1, x2, y2] = viewport.convertToViewportRectangle([r.x, r.y, r.x + r.w, r.y + r.h]);
    return { left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
  }
  function place(node, rect) {
    node.style.left = `${rect.left}px`; node.style.top = `${rect.top}px`;
    node.style.width = `${rect.width}px`; node.style.height = `${rect.height}px`;
  }

  function drawOverlay() {
    if (!viewport) return;
    const nodes = [];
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
      btn.type = 'button';
      btn.setAttribute('aria-label', `Anotasi ${a.type === 'box' ? 'kotak' : a.type === 'highlight' ? 'sorotan' : 'catatan'} belum disimpan${a.text ? `: ${a.text}` : ''}`);
      place(btn, toScreenRect(a.rect));
      btn.addEventListener('click', event => { event.stopPropagation(); selected = a.id; drawOverlay(); sync(); });
      btn.addEventListener('keydown', event => { if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); annots.remove(a.id); selected = ''; overlay.focus(); } });
      nodes.push(btn);
    }
    overlay.replaceChildren(...nodes);
    sync();
  }

  async function addAnnotation(screen) {
    const [ax, ay] = viewport.convertToPdfPoint(screen.left, screen.top);
    const [bx, by] = viewport.convertToPdfPoint(screen.left + screen.width, screen.top + screen.height);
    const rect = { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
    if (rect.w < 4 || rect.h < 4) return;
    let text = '';
    const type = mode;
    if (type === 'note') {
      text = (await promptText?.({ title: 'Catatan PDF', label: 'Isi catatan' })) ?? '';
      if (!text.trim()) return;
    }
    selected = annots.add({ page: pageNum - 1, type, rect, color: COLORS[type], text });
    drawOverlay();
  }

  let drag = null;
  overlay.addEventListener('pointerdown', event => {
    if (!mode || event.button !== 0 || event.target !== overlay) { if (event.target === overlay) { selected = ''; drawOverlay(); } return; }
    const box = overlay.getBoundingClientRect();
    drag = { x: event.clientX - box.left, y: event.clientY - box.top, ghost: el('div', `doc-annot is-${mode} is-ghost`) };
    overlay.appendChild(drag.ghost);
    overlay.setPointerCapture?.(event.pointerId);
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
    const start = drag; drag = null; start.ghost.remove();
    void addAnnotation({ left: Math.min(x, start.x), top: Math.min(y, start.y), width: Math.abs(x - start.x), height: Math.abs(y - start.y) });
  });
  overlay.addEventListener('keydown', event => {
    if (event.target !== overlay) return;
    if (event.key === 'Enter' && mode) {
      event.preventDefault();
      const w = Math.min(160, viewport.width / 2); const h = mode === 'highlight' ? 18 : 60;
      void addAnnotation({ left: (viewport.width - w) / 2, top: (viewport.height - h) / 2, width: w, height: h });
    }
  });

  function go(n) {
    if (n < 1 || n > pdf.numPages) { sync(); return; }
    pageNum = n;
    void renderPage();
  }
  function setZoom(i) { zoomIndex = Math.max(0, Math.min(ZOOMS.length - 1, i)); void renderPage(); }
  function setMode(next) { mode = next; sync(); overlay.focus(); }

  async function buildTextIndex() {
    textIndex = [];
    for (let n = 1; n <= pdf.numPages; n += 1) {
      const content = await (await pdf.getPage(n)).getTextContent();
      textIndex.push({ page: n, items: content.items.filter(item => typeof item.str === 'string') });
    }
    const hasText = textIndex.some(p => p.items.some(item => item.str.trim()));
    textNote.hidden = hasText;
    searchInput.disabled = !hasText;
    return hasText;
  }

  async function search(step) {
    const query = searchInput.value.trim().toLocaleLowerCase();
    if (!query) { matches = []; matchAt = -1; searchInfo.textContent = ''; drawOverlay(); return; }
    if (!textIndex && !(await buildTextIndex())) return;
    if (matches.query !== query) {
      matches = textIndex.flatMap(p => p.items.filter(item => item.str.toLocaleLowerCase().includes(query)).map(item => ({ page: p.page, item })));
      matches.query = query;
      matchAt = -1;
    }
    if (!matches.length) { searchInfo.textContent = 'Tidak ditemukan'; drawOverlay(); return; }
    matchAt = (matchAt + step + matches.length) % matches.length;
    searchInfo.textContent = `${matchAt + 1} / ${matches.length}`;
    if (matches[matchAt].page !== pageNum) go(matches[matchAt].page); else drawOverlay();
  }

  await renderPage();
  void buildTextIndex().catch(() => {});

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
    async afterSave(saved) {
      if (!saved) return;
      current = saved;
      check = inspectPdf(current);
      annots.clearAfterSave();
      selected = '';
      await pdf?.destroy?.();
      await load();
      await renderPage();
    },
    focus: () => overlay.focus(),
    destroy() { renderTask?.cancel?.(); void pdf?.destroy?.(); },
  };
}
