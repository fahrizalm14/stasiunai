// CSV/TSV grid editor: keyboard-navigable cells, view-only sort and filter, multiline
// cell editing. Edits always target source rows, so sorting never reorders the file.

import { createGridModel } from '../../core/documents/grid-model.js';
import { decodeDelimitedBytes, encodeDelimitedText } from '../../core/documents/csv.js';
import { columnName } from '../../core/documents/cell-refs.js';
import { el, notice, separator, toolButton, toolbar } from './doc-ui.js';

const PAGE_ROWS = 400;

/**
 * @param {{ bytes: Uint8Array, kind: 'csv'|'tsv', onChange: () => void, toast?: (msg: string, o?: any) => void }} opts
 */
export function createGridEditor({ bytes, kind, onChange, toast }) {
  const model = createGridModel(decodeDelimitedBytes(bytes), { kind, onChange: () => { render(); onChange(); } });
  const root = el('div', 'doc-editor doc-grid-editor');
  let limit = PAGE_ROWS;
  let active = { row: -1, col: 0 }; // row = source row index (-1 = none)
  let editing = null;

  const filterInput = /** @type {HTMLInputElement} */ (el('input', 'doc-input doc-grid-filter'));
  filterInput.type = 'search';
  filterInput.placeholder = 'Filter baris…';
  filterInput.setAttribute('aria-label', 'Filter baris (hanya tampilan)');
  filterInput.addEventListener('input', () => { limit = PAGE_ROWS; model.setFilter(filterInput.value); });
  const headerToggle = toolButton({ label: 'Baris pertama judul', onClick: () => model.setHasHeader(!model.hasHeader), pressed: model.hasHeader });
  const addRowBtn = toolButton({ label: 'Tambah baris', icon: 'plus', showLabel: true, onClick: () => { const r = model.addRow(); active = { row: r, col: 0 }; focusActive(); } });
  const addColBtn = toolButton({ label: 'Tambah kolom', icon: 'plus', showLabel: true, onClick: () => model.addColumn() });
  const delRowBtn = toolButton({ label: 'Hapus baris aktif', icon: 'trash', onClick: () => { if (active.row >= 0) model.deleteRow(active.row); } });
  const bar = toolbar('Alat tabel', filterInput, separator(), headerToggle, addRowBtn, addColBtn, delRowBtn);
  const info = el('div', 'doc-grid-info');
  info.setAttribute('aria-live', 'polite');
  const scroller = el('div', 'doc-grid-scroll');
  const table = el('table', 'doc-grid');
  table.setAttribute('role', 'grid');
  const moreHost = el('div', 'doc-grid-more');
  scroller.append(table, moreHost);
  root.append(bar);
  if (!model.exactRoundTrip) root.appendChild(notice('Format kutip atau akhir baris file ini tidak seragam. Saat disimpan, penulisan akan diseragamkan tanpa mengubah isi sel.', 'warning'));
  root.append(info, scroller);

  function cellButton(row, col, text, isHeader) {
    const td = el(isHeader ? 'th' : 'td', 'doc-grid-cell', text);
    td.setAttribute('role', isHeader ? 'columnheader' : 'gridcell');
    td.tabIndex = active.row === row && active.col === col ? 0 : -1;
    td.dataset.row = String(row);
    td.dataset.col = String(col);
    td.addEventListener('click', () => { active = { row, col }; syncTabStops(); td.focus(); });
    td.addEventListener('dblclick', () => startEdit(row, col));
    return td;
  }

  function sortButton(col) {
    const sort = model.sort;
    const dir = sort?.column === col ? sort.direction : null;
    const th = el('th', 'doc-grid-colhead');
    th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none');
    const label = model.hasHeader && model.cell(0, col) ? model.cell(0, col) : columnName(col);
    const btn = toolButton({
      label: `Urutkan ${label}`,
      onClick: () => model.setSort(dir === null ? { column: col, direction: 'asc' } : dir === 'asc' ? { column: col, direction: 'desc' } : null),
    });
    btn.replaceChildren(el('span', '', columnName(col)), el('span', 'doc-sort-mark', dir === 'asc' ? ' ▲' : dir === 'desc' ? ' ▼' : ''));
    th.appendChild(btn);
    return th;
  }

  function render() {
    const cols = Math.max(model.columnCount(), 1);
    const view = model.viewRows();
    const head = el('thead');
    const letters = el('tr');
    letters.appendChild(el('th', 'doc-grid-corner', '#'));
    for (let c = 0; c < cols; c += 1) letters.appendChild(sortButton(c));
    head.appendChild(letters);
    if (model.hasHeader && model.rowCount) {
      const hr = el('tr', 'doc-grid-header-row');
      hr.appendChild(el('th', 'doc-grid-rownum', '1'));
      for (let c = 0; c < cols; c += 1) hr.appendChild(cellButton(0, c, model.cell(0, c), true));
      head.appendChild(hr);
    }
    const body = el('tbody');
    for (const r of view.slice(0, limit)) {
      const tr = el('tr');
      tr.appendChild(el('th', 'doc-grid-rownum', String(r + 1)));
      for (let c = 0; c < cols; c += 1) tr.appendChild(cellButton(r, c, model.cell(r, c), false));
      body.appendChild(tr);
    }
    table.replaceChildren(head, body);
    moreHost.replaceChildren();
    if (view.length > limit) {
      moreHost.appendChild(toolButton({ label: `Tampilkan ${Math.min(PAGE_ROWS, view.length - limit)} baris lagi`, onClick: () => { limit += PAGE_ROWS; render(); } }));
    }
    const total = model.rowCount - (model.hasHeader ? 1 : 0);
    const parts = [`${view.length} dari ${Math.max(total, 0)} baris`, `pemisah ${model.delimiter === '\t' ? 'tab' : `"${model.delimiter}"`}`];
    if (model.sort || model.filter) parts.push('urutan dan filter hanya tampilan; file tetap disimpan dalam urutan asli');
    info.textContent = parts.join(' · ');
    headerToggle.setAttribute('aria-pressed', String(model.hasHeader));
    syncTabStops();
  }

  function cellEl(row, col) {
    return /** @type {HTMLElement|null} */ (table.querySelector(`[data-row="${row}"][data-col="${col}"]`));
  }
  function syncTabStops() {
    for (const node of table.querySelectorAll('[data-row]')) /** @type {HTMLElement} */ (node).tabIndex = -1;
    const target = cellEl(active.row, active.col) || /** @type {HTMLElement|null} */ (table.querySelector('[data-row]'));
    if (target) target.tabIndex = 0;
  }
  function focusActive() { cellEl(active.row, active.col)?.focus(); }

  function displayOrder() {
    return [...(model.hasHeader && model.rowCount ? [0] : []), ...model.viewRows().slice(0, limit)];
  }

  function move(dRow, dCol) {
    const order = displayOrder();
    const idx = Math.max(0, order.indexOf(active.row));
    const nextIdx = Math.min(order.length - 1, Math.max(0, idx + dRow));
    const cols = Math.max(model.columnCount(), 1);
    active = { row: order[nextIdx] ?? active.row, col: Math.min(cols - 1, Math.max(0, active.col + dCol)) };
    syncTabStops();
    focusActive();
  }

  function startEdit(row, col, initial) {
    const td = cellEl(row, col);
    if (!td || editing) return;
    active = { row, col };
    const area = /** @type {HTMLTextAreaElement} */ (el('textarea', 'doc-cell-input'));
    area.value = initial ?? model.cell(row, col);
    area.rows = Math.min(6, Math.max(1, area.value.split('\n').length));
    area.setAttribute('aria-label', `Sunting sel ${columnName(col)}${row + 1}. Enter simpan, Alt+Enter baris baru, Esc batal.`);
    editing = { row, col, area };
    td.replaceChildren(area);
    area.focus();
    area.select();
    const finish = (commit, then) => {
      if (!editing) return;
      const value = area.value;
      editing = null;
      if (commit) {
        try { model.setCell(row, col, value); } catch (error) { toast?.(error.message, { tone: 'error' }); }
      }
      render();
      then?.();
      focusActive();
    };
    area.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); }
      else if (event.key === 'Enter' && !event.altKey && !event.shiftKey) { event.preventDefault(); finish(true, () => move(1, 0)); }
      else if (event.key === 'Enter' && (event.altKey || event.shiftKey)) {
        event.preventDefault();
        const { selectionStart: s, selectionEnd: e } = area;
        area.value = `${area.value.slice(0, s)}\n${area.value.slice(e)}`;
        area.selectionStart = area.selectionEnd = s + 1;
        area.rows = Math.min(6, area.rows + 1);
      } else if (event.key === 'Tab') { event.preventDefault(); finish(true, () => move(0, event.shiftKey ? -1 : 1)); }
    });
    area.addEventListener('blur', () => finish(true));
  }

  table.addEventListener('keydown', event => {
    if (editing || !(/** @type {HTMLElement} */ (event.target).dataset?.row)) return;
    const keys = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] };
    if (keys[event.key]) { event.preventDefault(); move(...keys[event.key]); return; }
    if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); startEdit(active.row, active.col); return; }
    if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); try { model.setCell(active.row, active.col, ''); } catch (error) { toast?.(error.message, { tone: 'error' }); } focusActive(); return; }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); startEdit(active.row, active.col, event.key); }
  });

  render();

  return {
    el: root,
    isDirty: () => model.history.isDirty(),
    canUndo: () => model.history.canUndo(),
    canRedo: () => model.history.canRedo(),
    undo: () => model.history.undo(),
    redo: () => model.history.redo(),
    saveBlockedReason: () => null,
    serialize: async () => encodeDelimitedText(model.serialize()),
    afterSave: () => model.history.markSaved(),
    focus: () => (cellEl(active.row, active.col) || /** @type {HTMLElement|null} */ (table.querySelector('[data-row]')))?.focus(),
    destroy() {},
    /** @internal test hook */
    model,
  };
}
