// CSV/TSV grid editor: bounded rows and columns, delegated events, view-only sort/filter,
// and multiline cell editing targeting source rows so sorting never reorders the file.

import type { DocumentToast } from './doc-ui.js';

import { createGridModel } from '../../core/documents/grid-model.js';
import { decodeDelimitedBytes, encodeDelimitedText } from '../../core/documents/csv.js';
import { columnName } from '../../core/documents/cell-refs.js';
import { el, findAncestor, notice, separator, toolButton, toolbar } from './doc-ui.js';

const PAGE_ROWS = 200;
const PAGE_COLS = 40;

export function createGridEditor({ bytes, kind, onChange, toast }: { bytes: Uint8Array, kind: 'csv'|'tsv', onChange: () => void, toast?: DocumentToast }) {
  let suppressRender = false;
  let pendingDirty = false;
  let lastReportedDirty = false;
  const emitChange = () => {
    lastReportedDirty = model.history.isDirty() || pendingDirty;
    onChange();
  };
  const setPendingDirty = (next: boolean) => {
    pendingDirty = Boolean(next);
    const nowDirty = model.history.isDirty() || pendingDirty;
    if (nowDirty !== lastReportedDirty) emitChange();
  };

  const model = createGridModel(decodeDelimitedBytes(bytes), {
    kind,
    onChange: () => { if (!suppressRender) render(); emitChange(); },
    onViewChange: () => render(),
  });
  const root = el('div', 'doc-editor doc-grid-editor');
  let limit = PAGE_ROWS;
  let colLimit = PAGE_COLS;
  let active = model.rowCount > 0 ? { row: 0, col: 0 } : { row: -1, col: 0 };
  let editing: { row: number, col: number, area: HTMLTextAreaElement, finish: (commit: boolean, moveDelta?: [number, number]|null, restoreFocus?: boolean) => void }|null = null;
  let filterTimer: ReturnType<typeof setTimeout>|null = null;
  const cellNodes: Map<string, HTMLElement> = new Map();
  let activeCellNode: HTMLElement|null = null;
  let renderedCols = 0;

  const filterInput = (el('input', 'doc-input doc-grid-filter') as HTMLInputElement);
  filterInput.type = 'search';
  filterInput.placeholder = 'Filter baris…';
  filterInput.setAttribute('aria-label', 'Filter baris (hanya tampilan)');
  const applyFilter = () => {
    if (filterTimer) { clearTimeout(filterTimer); filterTimer = null; }
    limit = PAGE_ROWS;
    model.setFilter(filterInput.value);
  };
  filterInput.addEventListener('input', () => {
    if (filterTimer) clearTimeout(filterTimer);
    if (!filterInput.value || model.rowCount <= 500) applyFilter();
    else filterTimer = setTimeout(applyFilter, 120);
  });
  filterInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); applyFilter(); }
  });

  const headerToggle = toolButton({ label: 'Baris pertama judul', onClick: () => { commitPending(); model.setHasHeader(!model.hasHeader); }, pressed: model.hasHeader });
  const addRowBtn = toolButton({
    label: 'Tambah baris', icon: 'plus', showLabel: true,
    onClick: () => {
      commitPending();
      const r = model.addRow();
      const viewIdx = model.viewRows().indexOf(r);
      if (viewIdx >= limit) { limit = Math.max(limit + PAGE_ROWS, viewIdx + 1); render(); }
      active = { row: r, col: 0 };
      syncTabStops();
      focusActive();
    },
  });
  const addColBtn = toolButton({
    label: 'Tambah kolom', icon: 'plus', showLabel: true,
    onClick: () => {
      commitPending();
      const nextCol = model.columnCount();
      model.addColumn();
      if (nextCol >= colLimit) { colLimit = Math.max(colLimit + PAGE_COLS, nextCol + 1); render(); }
      if (active.row < 0 && model.rowCount > 0) active = { row: 0, col: 0 };
      syncTabStops();
    },
  });
  const delRowBtn = toolButton({
    label: 'Hapus baris aktif', icon: 'trash',
    onClick: () => {
      commitPending();
      if (active.row < 0 || active.row >= model.rowCount) return;
      const order = displayOrder();
      const pos = order.indexOf(active.row);
      model.deleteRow(active.row);
      const nextOrder = displayOrder();
      const nextRow = nextOrder[Math.min(Math.max(pos, 0), nextOrder.length - 1)] ?? (model.rowCount > 0 ? 0 : -1);
      active = { row: nextRow, col: Math.min(active.col, Math.max(model.columnCount() - 1, 0)) };
      syncTabStops();
      syncDelButton();
      focusActive();
    },
  });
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

  function syncDelButton() {
    delRowBtn.disabled = active.row < 0 || active.row >= model.rowCount;
  }

  function cellEl(row: number, col: number) {
    return cellNodes.get(`${row}:${col}`) ?? null;
  }

  function syncTabStops() {
    if (activeCellNode) {
      activeCellNode.tabIndex = -1;
      activeCellNode.classList.remove('is-selected');
    }
    activeCellNode = cellEl(active.row, active.col) ?? cellNodes.values().next().value ?? null;
    if (activeCellNode) {
      activeCellNode.tabIndex = 0;
      activeCellNode.classList.add('is-selected');
    }
    syncDelButton();
  }

  function focusActive() { activeCellNode?.focus(); }

  function cellNode(row: number, col: number, text: string, isHeader: boolean) {
    const td = el(isHeader ? 'th' : 'td', 'doc-grid-cell', text);
    td.setAttribute('role', isHeader ? 'columnheader' : 'gridcell');
    td.tabIndex = -1;
    td.dataset.row = String(row);
    td.dataset.col = String(col);
    cellNodes.set(`${row}:${col}`, td);
    return td;
  }

  function sortButton(col: number) {
    const sort = model.sort;
    const dir = sort?.column === col ? sort.direction : null;
    const th = el('th', 'doc-grid-colhead');
    th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none');
    const label = model.hasHeader && model.cell(0, col) ? model.cell(0, col) : columnName(col);
    const btn = toolButton({
      label: `Urutkan ${label}`,
      onClick: () => {
        commitPending();
        model.setSort(dir === null ? { column: col, direction: 'asc' } : dir === 'asc' ? { column: col, direction: 'desc' } : null);
      },
    });
    btn.replaceChildren(el('span', '', columnName(col)), el('span', 'doc-sort-mark', dir === 'asc' ? ' ▲' : dir === 'desc' ? ' ▼' : ''));
    th.appendChild(btn);
    return th;
  }

  function render() {
    const totalCols = Math.max(model.columnCount(), 1);
    const cols = Math.min(totalCols, colLimit);
    const view = model.viewRows();
    cellNodes.clear();
    activeCellNode = null;
    const head = el('thead');
    const letters = el('tr');
    letters.appendChild(el('th', 'doc-grid-corner', '#'));
    for (let c = 0; c < cols; c += 1) letters.appendChild(sortButton(c));
    head.appendChild(letters);
    if (model.hasHeader && model.rowCount) {
      const hr = el('tr', 'doc-grid-header-row');
      hr.appendChild(el('th', 'doc-grid-rownum', '1'));
      for (let c = 0; c < cols; c += 1) hr.appendChild(cellNode(0, c, model.cell(0, c), true));
      head.appendChild(hr);
    }
    const body = el('tbody');
    for (const r of view.slice(0, limit)) {
      const tr = el('tr');
      tr.appendChild(el('th', 'doc-grid-rownum', String(r + 1)));
      for (let c = 0; c < cols; c += 1) tr.appendChild(cellNode(r, c, model.cell(r, c), false));
      body.appendChild(tr);
    }
    renderedCols = cols;
    table.replaceChildren(head, body);
    moreHost.replaceChildren();
    if (view.length > limit) {
      moreHost.appendChild(toolButton({ label: `Tampilkan ${Math.min(PAGE_ROWS, view.length - limit)} baris lagi`, onClick: () => { limit += PAGE_ROWS; render(); } }));
    }
    if (totalCols > cols) {
      moreHost.appendChild(toolButton({ label: `Tampilkan ${Math.min(PAGE_COLS, totalCols - cols)} kolom lagi`, onClick: () => { colLimit += PAGE_COLS; render(); } }));
    }
    const total = model.rowCount - (model.hasHeader ? 1 : 0);
    const parts = [`${view.length} dari ${Math.max(total, 0)} baris`, `pemisah ${model.delimiter === '\t' ? 'tab' : `"${model.delimiter}"`}`];
    if (model.sort || model.filter) parts.push('urutan dan filter hanya tampilan; file tetap disimpan dalam urutan asli');
    info.textContent = parts.join(' · ');
    headerToggle.setAttribute('aria-pressed', String(model.hasHeader));
    if (active.row >= model.rowCount) active = { row: model.rowCount - 1, col: active.col };
    syncTabStops();
  }

  function displayOrder() {
    return [...(model.hasHeader && model.rowCount ? [0] : []), ...model.viewRows().slice(0, limit)];
  }

  function move(dRow: number, dCol: number) {
    const order = displayOrder();
    if (!order.length) return;
    const idx = Math.max(0, order.indexOf(active.row));
    const nextIdx = Math.min(order.length - 1, Math.max(0, idx + dRow));
    const totalCols = Math.max(model.columnCount(), 1);
    const nextCol = Math.min(totalCols - 1, Math.max(0, active.col + dCol));
    active = { row: order[nextIdx] ?? active.row, col: nextCol };
    if (nextCol >= renderedCols && renderedCols < totalCols) { colLimit = Math.max(colLimit + PAGE_COLS, nextCol + 1); render(); }
    else syncTabStops();
    focusActive();
    emitChange();
  }

  function commitPending() {
    if (editing) editing.finish(true);
  }

  function startEdit(row: number, col: number, initial?: string) {
    const td = cellEl(row, col);
    if (!td || editing) return;
    active = { row, col };
    syncTabStops();
    const area = (el('textarea', 'doc-cell-input ui-field-embedded') as HTMLTextAreaElement);
    const original = model.cell(row, col);
    area.value = initial ?? original;
    area.rows = Math.min(6, Math.max(1, area.value.split('\n').length));
    area.setAttribute('aria-label', `Sunting sel ${columnName(col)}${row + 1}. Enter simpan, Alt+Enter baris baru, Esc batal.`);
    let done = false;
    const finish = (commit: boolean, moveDelta: [number, number]|null = null, restoreFocus = false) => {
      if (done) return;
      done = true;
      editing = null;
      const value = area.value;
      pendingDirty = false;
      const inPlace = !model.sort && !model.filter;
      if (commit && value !== original) {
        if (inPlace) suppressRender = true;
        try { model.setCell(row, col, value); }
        catch (error) { toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' }); }
        finally { suppressRender = false; }
      }
      const host = cellEl(row, col);
      if (host && (inPlace || !commit || value === original)) host.textContent = model.cell(row, col);
      else if (commit && value !== original) render();
      emitChange();
      if (moveDelta) move(moveDelta[0], moveDelta[1]);
      else if (restoreFocus) focusActive();
    };
    editing = { row, col, area, finish };
    td.replaceChildren(area);
    if (initial !== undefined) setPendingDirty(initial !== original);
    area.focus();
    if (initial === undefined) area.select();
    area.addEventListener('input', () => setPendingDirty(area.value !== original));
    area.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false, null, true); }
      else if (event.key === 'Enter' && !event.altKey && !event.shiftKey) { event.preventDefault(); finish(true, [1, 0]); }
      else if (event.key === 'Enter' && (event.altKey || event.shiftKey)) {
        event.preventDefault();
        const { selectionStart: s, selectionEnd: e } = area;
        area.value = `${area.value.slice(0, s)}\n${area.value.slice(e)}`;
        area.selectionStart = area.selectionEnd = s + 1;
        area.rows = Math.min(6, area.rows + 1);
        setPendingDirty(area.value !== original);
      } else if (event.key === 'Tab') { event.preventDefault(); finish(true, [0, event.shiftKey ? -1 : 1]); }
    });
    area.addEventListener('blur', () => finish(true));
  }

  const findCell = (target: EventTarget|null) => findAncestor(target, n => n.dataset?.row !== undefined && n.dataset?.col !== undefined, table);
  table.addEventListener('click', event => {
    if (editing && editing.area === event.target) return;
    const td = findCell(event.target);
    if (!td) return;
    commitPending();
    active = { row: Number(td.dataset.row), col: Number(td.dataset.col) };
    syncTabStops();
    td.focus();
  });
  table.addEventListener('dblclick', event => {
    const td = findCell(event.target);
    if (!td) return;
    startEdit(Number(td.dataset.row), Number(td.dataset.col));
  });
  table.addEventListener('keydown', event => {
    if (editing || event.isComposing || !findCell(event.target)) return;
    const keys: Partial<Record<string, [number, number]>> = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] };
    const delta = keys[event.key];
    if (delta) { event.preventDefault(); move(...delta); return; }
    if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); startEdit(active.row, active.col); return; }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      try { model.setCell(active.row, active.col, ''); } catch (error) { toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' }); }
      focusActive();
      return;
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      startEdit(active.row, active.col, event.key);
    }
  });

  render();

  return {
    el: root,
    isDirty: () => model.history.isDirty() || pendingDirty,
    canUndo: () => model.history.canUndo(),
    canRedo: () => model.history.canRedo(),
    undo: () => { commitPending(); model.history.undo(); },
    redo: () => { commitPending(); model.history.redo(); },
    commitPending,
    saveBlockedReason: () => null,
    serialize: async () => encodeDelimitedText(model.serialize()),
    afterSave: () => model.history.markSaved(),
    statusText: () => (active.row >= 0 ? `${columnName(active.col)}${active.row + 1}` : ''),
    focus: focusActive,
    destroy() { if (filterTimer) clearTimeout(filterTimer); },
    model,
  };
}
