// Word (.docx) editor: page view with editable paragraphs, basic tables, and images.
// Paragraph text is committed on blur/Enter; formatting of the first run is kept.

import { openDocx } from '../../core/documents/docx-model.js';
import { el, notice, separator, toolButton, toolbar } from './doc-ui.js';

/**
 * @param {{ bytes: Uint8Array, libs: any, onChange: () => void, toast?: (m: string, o?: any) => void, pickImage?: () => Promise<Uint8Array|null> }} opts
 */
export async function createDocxEditor({ bytes, libs, onChange, toast, pickImage }) {
  let renderToken = 0;
  const model = await openDocx(bytes, { JSZip: libs.JSZip, xml: libs.xml, onChange: () => { void render(); onChange(); } });
  /** @type {{ type: 'p'|'image'|'row', id: string, tableId?: string, row?: number, order: number } | null} */
  let active = null;
  let restoreOrder = -1;

  const root = el('div', 'doc-editor doc-docx-editor');
  for (const w of model.warnings) root.appendChild(notice(w, 'info'));
  const run = fn => async () => {
    try { await fn(); } catch (error) { toast?.(error.message, { tone: 'error' }); }
  };
  const newParaBtn = toolButton({ label: 'Paragraf baru', icon: 'plus', showLabel: true, onClick: run(() => { if (active?.type === 'p') { restoreOrder = active.order + 1; model.insertParagraphAfter(active.id); } }) });
  const delParaBtn = toolButton({ label: 'Hapus paragraf', icon: 'trash', onClick: run(() => { if (active?.type === 'p') model.deleteParagraph(active.id); }) });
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
  page.style.padding = `${model.page.marginTopPx}px ${model.page.marginRightPx}px ${model.page.marginTopPx}px ${model.page.marginLeftPx}px`;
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

  let order = 0;
  /** Active target before a re-render; re-resolved by document order afterwards. */
  let pendingActive = null;
  function paragraphEl(block, ctx) {
    const tag = block.style === 'title' || block.style === 'h1' ? 'h1' : block.style === 'h2' ? 'h2' : block.style === 'h3' ? 'h3' : 'p';
    const node = el(tag, `doc-para${block.list ? ' is-list' : ''}${block.editable ? '' : ' is-locked'}`);
    if (['center', 'right', 'both', 'end'].includes(block.align)) node.style.textAlign = block.align === 'both' ? 'justify' : block.align === 'end' ? 'right' : block.align;
    const myOrder = order++;
    node.dataset.order = String(myOrder);
    if (pendingActive?.type === 'p' && pendingActive.order === myOrder) active = { type: 'p', id: block.id, order: myOrder, ...ctx };
    for (const r of block.runs) {
      const span = el('span', '', r.text);
      if (r.bold) span.style.fontWeight = '700';
      if (r.italic) span.style.fontStyle = 'italic';
      if (r.underline) span.style.textDecoration = 'underline';
      node.appendChild(span);
    }
    for (const img of block.images) node.appendChild(imageEl(img, myOrder));
    const setActive = () => {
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
      const commit = () => {
        const text = node.innerText.replace(/\n$/, '');
        if (text !== block.text) {
          restoreOrder = myOrder;
          try { model.setParagraphText(block.id, text); } catch (error) { toast?.(error.message, { tone: 'error' }); }
        }
      };
      node.addEventListener('focus', setActive);
      node.addEventListener('blur', commit);
      node.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          node.removeEventListener('blur', commit);
          commit();
          restoreOrder = myOrder + 1;
          try { model.insertParagraphAfter(block.id); } catch (error) { toast?.(error.message, { tone: 'error' }); }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          node.removeEventListener('blur', commit);
          node.replaceChildren(...block.runs.map(r => el('span', '', r.text)));
          node.blur();
        }
      });
    } else {
      node.tabIndex = 0;
      node.title = block.lock;
      node.addEventListener('focus', setActive);
    }
    return node;
  }

  function imageEl(img, paraOrder) {
    const wrap = el('span', 'doc-img-wrap');
    if (pendingActive?.type === 'image' && pendingActive.order === paraOrder) active = { type: 'image', id: img.id, order: paraOrder };
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'button');
    wrap.setAttribute('aria-label', 'Gambar. Pilih untuk mengganti atau mengubah ukuran.');
    if (img.src) {
      const image = /** @type {HTMLImageElement} */ (el('img', 'doc-img'));
      image.src = img.src;
      image.alt = '';
      image.style.width = `${img.widthPx}px`;
      image.style.height = `${img.heightPx}px`;
      wrap.appendChild(image);
    } else {
      wrap.appendChild(el('span', 'doc-img-missing', img.external ? 'Gambar tertaut ke sumber luar (tidak dimuat)' : 'Format gambar tidak dapat ditampilkan'));
    }
    wrap.addEventListener('focus', () => { active = { type: 'image', id: img.id, order: paraOrder }; lockNote.hidden = true; syncButtons(); });
    wrap.addEventListener('click', () => wrap.focus());
    return wrap;
  }

  function blocksEl(blocks, ctx = {}) {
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
    const blocks = await model.blocks();
    if (token !== renderToken) return;
    order = 0;
    pendingActive = active;
    active = null;
    page.replaceChildren(blocksEl(blocks));
    pendingActive = null;
    syncButtons();
    if (restoreOrder >= 0) {
      const target = /** @type {HTMLElement|null} */ (page.querySelector(`[data-order="${restoreOrder}"]`));
      restoreOrder = -1;
      target?.focus();
    }
  }

  await render();

  return {
    el: root,
    isDirty: () => model.isDirty(),
    canUndo: () => model.history.canUndo(),
    canRedo: () => model.history.canRedo(),
    undo: () => model.history.undo(),
    redo: () => model.history.redo(),
    saveBlockedReason: () => null,
    serialize: () => model.save(),
    afterSave: () => model.markSaved(),
    focus: () => /** @type {HTMLElement|null} */ (page.querySelector('[tabindex="0"]'))?.focus(),
    destroy() { renderToken += 1; },
    model,
  };
}
