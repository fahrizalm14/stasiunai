// Word (.docx) editor: page view with editable paragraphs, basic tables, and images.
// Paragraph edits commit in place without rebuilding the page or hijacking user focus.

import type { Block, ImageView, ParagraphView, RunView } from '../../core/documents/docx-model.js';
import type { OoxmlLibraries } from './doc-libs.js';
import type { DocumentToast } from './doc-ui.js';

import { openDocx } from '../../core/documents/docx-model.js';
import { el, notice, separator, toolButton, toolbar } from './doc-ui.js';

function readNodeText(node: HTMLElement) {
  return String(node.innerText ?? node.textContent ?? '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
}

function renderRuns(node: HTMLElement, runs: RunView[]) {
  const nodes = runs.map(r => {
    const span = el('span', '', r.text);
    if (r.bold) span.style.fontWeight = '700';
    if (r.italic) span.style.fontStyle = 'italic';
    if (r.underline) span.style.textDecoration = 'underline';
    return span;
  });
  node.replaceChildren(...nodes);
}

export async function createDocxEditor({ bytes, libs, onChange, toast, pickImage }: { bytes: Uint8Array, libs: OoxmlLibraries, onChange: () => void, toast?: DocumentToast, pickImage?: () => Promise<Uint8Array|null> }) {
  let renderToken = 0;
  let suppressRender = false;
  let pendingDirty = false;
  let lastReportedDirty = false;
  let activeEdit: { node: HTMLElement, block: ParagraphView, commit: () => void } | null = null;

  const emitChange = () => {
    lastReportedDirty = model.isDirty() || pendingDirty;
    onChange();
  };
  const setPendingDirty = (next: boolean) => {
    pendingDirty = Boolean(next);
    const nowDirty = model.isDirty() || pendingDirty;
    if (nowDirty !== lastReportedDirty) emitChange();
  };

  const model = await openDocx(bytes, {
    JSZip: libs.JSZip,
    xml: libs.xml,
    onChange: () => { if (!suppressRender) void render(); emitChange(); },
  });
  type Selection = { type: 'p'|'image', id: string, tableId?: string, row?: number, order: number };
  let active: Selection|null = null;
  let restoreOrder = -1;
  let selectedImgNode: HTMLElement|null = null;

  const commitPending = () => {
    activeEdit?.commit();
  };

  const root = el('div', 'doc-editor doc-docx-editor');
  for (const w of model.warnings) root.appendChild(notice(w, 'info'));
  const run = (fn: () => void|Promise<void>) => async () => {
    commitPending();
    try { await fn(); } catch (error) { toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' }); }
  };
  const newParaBtn = toolButton({ label: 'Paragraf baru', icon: 'plus', showLabel: true, onClick: run(() => { if (active?.type === 'p') { restoreOrder = active.order + 1; model.insertParagraphAfter(active.id); } }) });
  const delParaBtn = toolButton({ label: 'Hapus paragraf', icon: 'trash', onClick: run(() => { if (active?.type === 'p') { restoreOrder = Math.max(0, active.order - 1); model.deleteParagraph(active.id); } }) });
  const addRowBtn = toolButton({ label: 'Tambah baris tabel', showLabel: true, onClick: run(() => { if (active?.tableId) model.addTableRow(active.tableId); }) });
  const delRowBtn = toolButton({ label: 'Hapus baris tabel', showLabel: true, onClick: run(() => { if (active?.tableId) model.deleteTableRow(active.tableId, active.row ?? 0); }) });
  const replaceImgBtn = toolButton({ label: 'Ganti gambar', icon: 'image', showLabel: true, onClick: run(async () => {
    if (active?.type !== 'image' || !pickImage) return;
    const data = await pickImage();
    if (data) await model.replaceImage(active.id, data);
  }) });
  const growBtn = toolButton({ label: 'Perbesar gambar', icon: 'zoom-in', onClick: run(() => { if (active?.type === 'image') model.resizeImage(active.id, 1.25); }) });
  const shrinkBtn = toolButton({ label: 'Perkecil gambar', icon: 'zoom-out', onClick: run(() => { if (active?.type === 'image') model.resizeImage(active.id, 0.8); }) });
  root.appendChild(toolbar('Alat dokumen', newParaBtn, delParaBtn, separator(), addRowBtn, delRowBtn, separator(), replaceImgBtn, growBtn, shrinkBtn));
  const lockNote = el('div', 'doc-notice is-info');
  lockNote.hidden = true;
  root.appendChild(lockNote);
  const scroller = el('div', 'doc-page-scroll');
  const page = el('div', 'doc-page');
  page.style.width = `${model.page.widthPx}px`;
  page.style.padding = `${model.page.marginTopPx}px min(${model.page.marginRightPx}px, 7%) ${model.page.marginTopPx}px min(${model.page.marginLeftPx}px, 7%)`;
  scroller.appendChild(page);
  root.appendChild(scroller);

  function syncButtons() {
    const isP = active?.type === 'p';
    newParaBtn.disabled = !isP;
    delParaBtn.disabled = !isP;
    addRowBtn.disabled = !active?.tableId;
    delRowBtn.disabled = !active?.tableId;
    replaceImgBtn.disabled = active?.type !== 'image' || !pickImage;
    growBtn.disabled = active?.type !== 'image';
    shrinkBtn.disabled = active?.type !== 'image';
  }

  function clearImageSelection() {
    selectedImgNode?.classList.remove('is-selected');
    selectedImgNode = null;
  }

  let order = 0;
  let totalParagraphs = 0;
  /** Active target before a re-render; re-resolved by document order afterwards. */
  const pending: { active: Selection|null } = { active: null };
  type ParagraphContext = { tableId?: string, row?: number };
  function paragraphEl(block: ParagraphView, ctx: ParagraphContext) {
    const tag = block.style === 'title' || block.style === 'h1' ? 'h1' : block.style === 'h2' ? 'h2' : block.style === 'h3' ? 'h3' : 'p';
    const node = el(tag, `doc-para${block.list ? ' is-list' : ''}${block.editable ? '' : ' is-locked'}`);
    if (['center', 'right', 'both', 'end'].includes(block.align)) node.style.textAlign = block.align === 'both' ? 'justify' : block.align === 'end' ? 'right' : block.align;
    const myOrder = order++;
    node.dataset.order = String(myOrder);
    if (pending.active?.type === 'p' && pending.active.order === myOrder) active = { type: 'p', id: block.id, order: myOrder, ...ctx };
    renderRuns(node, block.runs);
    for (const img of block.images) node.appendChild(imageEl(img, myOrder));
    const setActive = () => {
      clearImageSelection();
      active = { type: 'p', id: block.id, order: myOrder, ...ctx };
      lockNote.hidden = block.editable;
      lockNote.textContent = block.lock;
      syncButtons();
    };
    if (block.editable) {
      node.contentEditable = 'plaintext-only';
      if (node.contentEditable !== 'plaintext-only') node.contentEditable = 'true';
      node.tabIndex = 0;
      node.setAttribute('role', 'textbox');
      node.setAttribute('aria-multiline', 'true');
      node.setAttribute('aria-label', block.text ? `Paragraf: ${block.text.slice(0, 40)}` : 'Paragraf kosong');
      if (!block.text) node.classList.add('is-empty');
      let cancelling = false;
      const commit = () => {
        if (cancelling) return;
        const text = readNodeText(node);
        if (activeEdit?.node === node) activeEdit = null;
        pendingDirty = false;
        node.classList.toggle('is-empty', !text);
        if (text === block.text) {
          emitChange();
          return;
        }
        suppressRender = true;
        try {
          model.setParagraphText(block.id, text);
          const first = block.runs[0] || { bold: false, italic: false, underline: false };
          block.text = text;
          block.runs = text ? [{ text, bold: first.bold, italic: first.italic, underline: first.underline }] : [];
          node.setAttribute('aria-label', text ? `Paragraf: ${text.slice(0, 40)}` : 'Paragraf kosong');
        } catch (error) {
          toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' });
        } finally {
          suppressRender = false;
        }
        emitChange();
      };
      node.addEventListener('focus', () => {
        setActive();
        activeEdit = { node, block, commit };
      });
      node.addEventListener('input', () => {
        const text = readNodeText(node);
        node.classList.toggle('is-empty', !text);
        activeEdit = { node, block, commit };
        setPendingDirty(text !== block.text);
      });
      node.addEventListener('blur', commit);
      node.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          commit();
          restoreOrder = myOrder + 1;
          try { model.insertParagraphAfter(block.id); } catch (error) { toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' }); }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          cancelling = true;
          if (activeEdit?.node === node) activeEdit = null;
          renderRuns(node, block.runs);
          node.classList.toggle('is-empty', !block.text);
          setPendingDirty(false);
          node.blur?.();
          cancelling = false;
        }
      });
    } else {
      node.tabIndex = 0;
      node.title = block.lock;
      node.addEventListener('focus', setActive);
    }
    return node;
  }

  function imageEl(img: ImageView, paraOrder: number) {
    const wrap = el('span', 'doc-img-wrap');
    wrap.dataset.imgOrder = String(paraOrder);
    if (pending.active?.type === 'image' && pending.active.order === paraOrder) {
      active = { type: 'image', id: img.id, order: paraOrder };
      wrap.classList.add('is-selected');
      selectedImgNode = wrap;
    }
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'button');
    wrap.setAttribute('aria-label', 'Gambar. Pilih untuk mengganti atau mengubah ukuran.');
    if (img.src) {
      const image = (el('img', 'doc-img') as HTMLImageElement);
      image.src = img.src;
      image.alt = '';
      image.style.width = `${img.widthPx}px`;
      image.style.height = `${img.heightPx}px`;
      wrap.appendChild(image);
    } else {
      wrap.appendChild(el('span', 'doc-img-missing', img.external ? 'Gambar tertaut ke sumber luar (tidak dimuat)' : 'Format gambar tidak dapat ditampilkan'));
    }
    const selectImg = () => {
      clearImageSelection();
      wrap.classList.add('is-selected');
      selectedImgNode = wrap;
      active = { type: 'image', id: img.id, order: paraOrder };
      lockNote.hidden = true;
      syncButtons();
    };
    wrap.addEventListener('focus', selectImg);
    wrap.addEventListener('click', () => { wrap.focus(); selectImg(); });
    return wrap;
  }

  function blocksEl(blocks: Block[], ctx: ParagraphContext = {}) {
    const frag = document.createDocumentFragment();
    for (const block of blocks) {
      if (block.kind === 'p') frag.appendChild(paragraphEl(block, ctx));
      else if (block.kind === 'table') {
        const table = el('table', 'doc-table');
        block.rows.forEach((row, ri) => {
          const tr = el('tr');
          for (const cell of row.cells) {
            const td = el('td');
            td.appendChild(blocksEl(cell, { tableId: block.id, row: ri }));
            tr.appendChild(td);
          }
          table.appendChild(tr);
        });
        frag.appendChild(table);
      } else {
        frag.appendChild(el('div', 'doc-other', block.label));
      }
    }
    return frag;
  }

  async function render() {
    const token = ++renderToken;
    const savedScrollTop = scroller.scrollTop ?? 0;
    const savedScrollLeft = scroller.scrollLeft ?? 0;
    const hadFocusInPage = typeof document !== 'undefined' && Boolean(document.activeElement && page.contains(document.activeElement));
    const blocks = await model.blocks();
    if (token !== renderToken) return;
    order = 0;
    pending.active = active;
    active = null;
    activeEdit = null;
    selectedImgNode = null;
    page.replaceChildren(blocksEl(blocks));
    totalParagraphs = order;
    pending.active = null;
    scroller.scrollTop = savedScrollTop;
    scroller.scrollLeft = savedScrollLeft;
    syncButtons();
    if (restoreOrder >= 0) {
      const targetOrder = restoreOrder;
      restoreOrder = -1;
      const target = Array.from((page.querySelectorAll('[tabindex="0"]') as NodeListOf<HTMLElement>)).find(n => n.dataset?.order === String(targetOrder));
      target?.focus();
    } else if (hadFocusInPage) {
      const selection = active as Selection|null;
      if (!selection) return;
      const target = selection.type === 'image'
        ? Array.from((page.querySelectorAll('.doc-img-wrap') as NodeListOf<HTMLElement>)).find(n => n.dataset?.imgOrder === String(selection.order))
        : Array.from((page.querySelectorAll('[tabindex="0"]') as NodeListOf<HTMLElement>)).find(n => n.dataset?.order === String(selection.order));
      target?.focus();
    }
  }

  await render();

  return {
    el: root,
    isDirty: () => model.isDirty() || pendingDirty,
    canUndo: () => model.history.canUndo(),
    canRedo: () => model.history.canRedo(),
    undo: () => { commitPending(); model.history.undo(); },
    redo: () => { commitPending(); model.history.redo(); },
    commitPending,
    saveBlockedReason: () => null,
    serialize: () => model.save(),
    afterSave: () => model.markSaved(),
    statusText: () => (totalParagraphs ? `${totalParagraphs} paragraf` : ''),
    focus: () => (page.querySelector('[tabindex="0"]') as HTMLElement|null)?.focus(),
    destroy() { renderToken += 1; },
    model,
  };
}
