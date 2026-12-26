// Spreadsheet editor for .xlsx (lossless save) and .xls (read + Save As .xlsx): bounded
// grid rendering, delegated events, formula bar, formatting, range selection, and charts.

import type { DocumentToast } from './doc-ui.js';

import type { FormatChange } from '../../core/documents/xlsx-styles.js';
import type { OoxmlLibraries, XlsLibraries } from './doc-libs.js';
import { openXlsx } from '../../core/documents/xlsx-model.js';
import { openXls } from '../../core/documents/xls-model.js';
import { cellRef, columnName } from '../../core/documents/cell-refs.js';
import { renderChart } from './sheet-chart.js';
import { el, findAncestor, notice, separator, toolButton, toolbar } from './doc-ui.js';

const PAGE_ROWS = 100;
const PAGE_COLS = 40;
const FILLS = [['', 'Tanpa isian'], ['#FFF2CC', 'Kuning'], ['#E2EFDA', 'Hijau'], ['#DDEBF7', 'Biru'], ['#FCE4D6', 'Oranye'], ['#EDEDED', 'Abu-abu']];
const HEX = /^#[0-9A-F]{6}$/i;

export async function createSheetEditor({ bytes, kind, libs, onChange, toast }: { bytes: Uint8Array, kind: 'xlsx'|'xls', libs: OoxmlLibraries|XlsLibraries, onChange: () => void, toast?: DocumentToast }) {
  let pendingDirty = false;
  let lastReportedDirty = false;
  const emitChange = () => {
    lastReportedDirty = model.isDirty() || pendingDirty;
    onChange();
  };
  const setPendingDirty = (next: boolean) => {
    pendingDirty = Boolean(next);
    const nowDirty = model.isDirty() || pendingDirty;
    if (nowDirty !== lastReportedDirty) emitChange();
  };

  const notify = () => {
    syncGrid();
    renderCharts();
    syncBar();
    emitChange();
  };
  const legacyModel = kind === 'xls' && 'XLSX' in libs
    ? openXls(bytes, { XLSX: libs.XLSX, onChange: notify })
    : null;
  const workbook = legacyModel ?? ('JSZip' in libs && kind === 'xlsx'
    ? await openXlsx(bytes, { ...libs, onChange: notify })
    : null);
  if (!workbook) throw new Error('Pustaka spreadsheet tidak tersedia.');
  const model = workbook;

  const firstVisible = model.sheets.findIndex(s => s.kind === 'worksheet' && !s.hidden);
  const firstWorksheet = model.sheets.findIndex(s => s.kind === 'worksheet');
  let sheet = firstVisible >= 0 ? firstVisible : firstWorksheet >= 0 ? firstWorksheet : 0;
  let anchor = { col: 0, row: 0 };
  let active = { col: 0, row: 0 };
  let rowLimit = PAGE_ROWS;
  let colLimit = PAGE_COLS;
  let editing: { row: number, col: number, input: HTMLInputElement, finish: (save: boolean, move?: [number, number]|null) => void }|null = null;
  let formulaEdit: { sheet: number, row: number, col: number, original: string } | null = null;
  let dragging = false;
  const cellNodes: Map<string, HTMLElement> = new Map();
  const selectedNodes: Set<HTMLElement> = new Set();
  let renderedRows = 0;
  let renderedCols = 0;
  let activeCellNode: HTMLElement|null = null;
  let lastChartsHidden = true;

  const root = el('div', 'doc-editor doc-sheet-editor');
  for (const w of model.warnings) root.appendChild(notice(w, kind === 'xls' ? 'warning' : 'info'));

  const sheetSelect = (el('select', 'doc-input doc-sheet-select') as HTMLSelectElement);
  sheetSelect.setAttribute('aria-label', 'Pilih sheet');
  model.sheets.forEach((s, i) => {
    const opt = (el('option', '', `${s.name}${s.hidden ? ' (tersembunyi)' : ''}${s.kind !== 'worksheet' ? ' (grafik)' : ''}`) as HTMLOptionElement);
    opt.value = String(i);
    opt.disabled = s.kind !== 'worksheet';
    sheetSelect.appendChild(opt);
  });
  sheetSelect.value = String(sheet);
  sheetSelect.addEventListener('change', () => {
    commitPending();
    sheet = Number(sheetSelect.value);
    anchor = { col: 0, row: 0 };
    active = { col: 0, row: 0 };
    rowLimit = PAGE_ROWS;
    colLimit = PAGE_COLS;
    renderGrid();
    renderCharts();
    syncBar();
    emitChange();
  });

  const fmt = (change: FormatChange) => () => {
    commitPending();
    try { model.applyFormat(sheet, selectedRefs(), change); } catch (error) { toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' }); }
  };
  const boldBtn = toolButton({ label: 'Tebal', onClick: () => fmt({ bold: !currentLook().bold })(), pressed: false, className: 'is-bold' });
  boldBtn.textContent = 'B';
  const italicBtn = toolButton({ label: 'Miring', onClick: () => fmt({ italic: !currentLook().italic })(), pressed: false, className: 'is-italic' });
  italicBtn.textContent = 'I';
  const underlineBtn = toolButton({ label: 'Garis bawah', onClick: () => fmt({ underline: !currentLook().underline })(), pressed: false, className: 'is-underline' });
  underlineBtn.textContent = 'U';
  const alignSelect = (el('select', 'doc-input') as HTMLSelectElement);
  alignSelect.setAttribute('aria-label', 'Perataan');
  for (const [v, l] of [['', 'Rata otomatis'], ['left', 'Rata kiri'], ['center', 'Rata tengah'], ['right', 'Rata kanan']]) {
    const o = (el('option', '', l) as HTMLOptionElement); o.value = v; alignSelect.appendChild(o);
  }
  alignSelect.addEventListener('change', () => fmt({ align: alignSelect.value })());
  const fillSelect = (el('select', 'doc-input') as HTMLSelectElement);
  fillSelect.setAttribute('aria-label', 'Warna isian');
  for (const [v, l] of FILLS) { const o = (el('option', '', l) as HTMLOptionElement); o.value = v; fillSelect.appendChild(o); }
  fillSelect.addEventListener('change', () => fmt({ fill: fillSelect.value })());
  const formatControls = [boldBtn, italicBtn, underlineBtn, alignSelect, fillSelect];
  if (!model.stylesEditable) for (const c of formatControls) { c.setAttribute('disabled', ''); c.title = 'Formatting tidak tersedia untuk file ini.'; }
  root.appendChild(toolbar('Alat spreadsheet', sheetSelect, separator(), ...formatControls));

  const refLabel = el('span', 'doc-formula-ref');
  const formulaInput = (el('input', 'doc-input doc-formula-input') as HTMLInputElement);
  formulaInput.setAttribute('aria-label', 'Isi atau formula sel aktif (awali formula dengan =)');
  formulaInput.addEventListener('focus', () => {
    const info = model.cell(sheet, cellRef(active.col, active.row));
    if (info.locked) return;
    formulaEdit = { sheet, row: active.row, col: active.col, original: formulaInput.value };
  });
  formulaInput.addEventListener('input', () => {
    if (!formulaEdit) {
      const info = model.cell(sheet, cellRef(active.col, active.row));
      if (info.locked) return;
      formulaEdit = { sheet, row: active.row, col: active.col, original: info.input };
    }
    setPendingDirty(formulaInput.value !== formulaEdit.original);
  });
  formulaInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = formulaEdit;
      formulaEdit = null;
      pendingDirty = false;
      if (target) commitAt(target.sheet, target, formulaInput.value);
      moveBy(1, 0);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      formulaEdit = null;
      setPendingDirty(false);
      syncBar();
      focusActive();
    }
  });
  formulaInput.addEventListener('blur', () => {
    if (!formulaEdit) return;
    const target = formulaEdit;
    const value = formulaInput.value;
    formulaEdit = null;
    pendingDirty = false;
    if (value !== target.original) commitAt(target.sheet, target, value);
    else emitChange();
  });
  const formulaBar = el('div', 'doc-formula-bar');
  formulaBar.append(refLabel, el('span', 'doc-formula-fx', 'fx'), formulaInput);
  root.appendChild(formulaBar);

  const lockNote = el('div', 'doc-notice is-info');
  lockNote.hidden = true;
  root.appendChild(lockNote);
  const scroller = el('div', 'doc-grid-scroll');
  const table = el('table', 'doc-grid doc-sheet-grid');
  table.setAttribute('role', 'grid');
  const moreHost = el('div', 'doc-grid-more');
  scroller.append(table, moreHost);
  const chartsHost = el('div', 'doc-charts');
  root.append(scroller, chartsHost);

  const currentLook = () => model.cell(sheet, cellRef(active.col, active.row)).look;
  function selection() {
    return { c1: Math.min(anchor.col, active.col), c2: Math.max(anchor.col, active.col), r1: Math.min(anchor.row, active.row), r2: Math.max(anchor.row, active.row) };
  }
  function selectedRefs() {
    const s = selection();
    const out = [];
    for (let r = s.r1; r <= s.r2; r += 1) for (let c = s.c1; c <= s.c2; c += 1) out.push(cellRef(c, r));
    return out;
  }

  function commitAt(targetSheet: number, at: { row: number, col: number }, value: string) {
    try { model.setCellInput(targetSheet, cellRef(at.col, at.row), value); }
    catch (error) { toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' }); }
  }

  function commitPending() {
    if (editing) {
      editing.finish(true);
      return;
    }
    if (formulaEdit) {
      const target = formulaEdit;
      const value = formulaInput.value;
      formulaEdit = null;
      pendingDirty = false;
      if (value !== target.original) commitAt(target.sheet, target, value);
    }
  }

  function applyCellVisual(td: HTMLElement, r: number, c: number) {
    if (editing && editing.row === r && editing.col === c) return;
    const info = model.cell(sheet, cellRef(c, r));
    if (td.textContent !== info.text) td.textContent = info.text;
    td.style.fontWeight = info.look.bold ? '700' : '';
    td.style.fontStyle = info.look.italic ? 'italic' : '';
    td.style.textDecoration = info.look.underline ? 'underline' : '';
    if (HEX.test(info.look.fill)) {
      td.style.backgroundColor = info.look.fill;
      td.classList.add('has-fill');
    } else {
      td.style.backgroundColor = '';
      td.classList.remove('has-fill');
    }
    const align = info.look.align || (typeof info.value === 'number' ? 'right' : '');
    td.style.textAlign = ['left', 'center', 'right'].includes(align) ? align : '';
    td.classList.toggle('is-locked', Boolean(info.locked));
    const title = info.input.startsWith('=') ? info.input : '';
    if (title) td.title = title;
    else if (td.title) td.title = '';
  }

  function syncSelection() {
    for (const node of selectedNodes) node.classList.remove('is-selected');
    selectedNodes.clear();
    if (activeCellNode) activeCellNode.tabIndex = -1;
    const sel = selection();
    const r2 = Math.min(sel.r2, renderedRows - 1);
    const c2 = Math.min(sel.c2, renderedCols - 1);
    for (let r = sel.r1; r <= r2; r += 1) {
      for (let c = sel.c1; c <= c2; c += 1) {
        const td = cellNodes.get(`${r}:${c}`);
        if (!td) continue;
        td.classList.add('is-selected');
        selectedNodes.add(td);
      }
    }
    activeCellNode = cellNodes.get(`${active.row}:${active.col}`) ?? null;
    if (activeCellNode) activeCellNode.tabIndex = 0;
  }

  function renderMore(rows: number, cols: number) {
    moreHost.replaceChildren();
    if (rows > renderedRows) {
      moreHost.appendChild(toolButton({
        label: `Tampilkan ${Math.min(PAGE_ROWS, rows - renderedRows)} baris lagi`,
        onClick: () => { rowLimit += PAGE_ROWS; renderGrid(); },
      }));
    }
    if (cols > renderedCols) {
      moreHost.appendChild(toolButton({
        label: `Tampilkan ${Math.min(PAGE_COLS, cols - renderedCols)} kolom lagi`,
        onClick: () => { colLimit += PAGE_COLS; renderGrid(); },
      }));
    }
  }

  function renderGrid() {
    const { rows, cols } = model.dims(sheet);
    const visibleRows = Math.min(rows, rowLimit);
    const visibleCols = Math.min(cols, colLimit);
    cellNodes.clear();
    selectedNodes.clear();
    activeCellNode = null;
    const head = el('thead');
    const hr = el('tr');
    hr.appendChild(el('th', 'doc-grid-corner'));
    for (let c = 0; c < visibleCols; c += 1) hr.appendChild(el('th', 'doc-grid-colhead', columnName(c)));
    head.appendChild(hr);
    const body = el('tbody');
    for (let r = 0; r < visibleRows; r += 1) {
      const tr = el('tr');
      tr.appendChild(el('th', 'doc-grid-rownum', String(r + 1)));
      for (let c = 0; c < visibleCols; c += 1) {
        const td = el('td', 'doc-grid-cell');
        td.setAttribute('role', 'gridcell');
        td.dataset.row = String(r);
        td.dataset.col = String(c);
        td.tabIndex = -1;
        applyCellVisual(td, r, c);
        cellNodes.set(`${r}:${c}`, td);
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }
    renderedRows = visibleRows;
    renderedCols = visibleCols;
    table.replaceChildren(head, body);
    syncSelection();
    renderMore(rows, cols);
  }

  function syncGrid() {
    const { rows, cols } = model.dims(sheet);
    const targetRows = Math.min(rows, rowLimit);
    const targetCols = Math.min(cols, colLimit);
    if (targetRows !== renderedRows || targetCols !== renderedCols) {
      renderGrid();
      return;
    }
    for (let r = 0; r < renderedRows; r += 1) {
      for (let c = 0; c < renderedCols; c += 1) {
        const td = cellNodes.get(`${r}:${c}`);
        if (td) applyCellVisual(td, r, c);
      }
    }
    syncSelection();
    renderMore(rows, cols);
  }

  function renderCharts() {
    const charts = model.charts(sheet);
    if (!charts.length && lastChartsHidden) return;
    chartsHost.replaceChildren(...charts.map(renderChart));
    lastChartsHidden = charts.length === 0;
    chartsHost.hidden = lastChartsHidden;
  }

  function syncBar() {
    const ref = cellRef(active.col, active.row);
    const info = model.cell(sheet, ref);
    const sel = selection();
    refLabel.textContent = sel.c1 === sel.c2 && sel.r1 === sel.r2 ? ref : `${cellRef(sel.c1, sel.r1)}:${cellRef(sel.c2, sel.r2)}`;
    if (!formulaEdit) formulaInput.value = info.input;
    formulaInput.readOnly = Boolean(info.locked);
    lockNote.hidden = !info.locked;
    lockNote.textContent = info.locked;
    boldBtn.setAttribute('aria-pressed', String(info.look.bold));
    italicBtn.setAttribute('aria-pressed', String(info.look.italic));
    underlineBtn.setAttribute('aria-pressed', String(info.look.underline));
    alignSelect.value = info.look.align || '';
    fillSelect.value = FILLS.some(([v]) => v === info.look.fill) ? info.look.fill : '';
  }

  const cellEl = (r: number, c: number) => cellNodes.get(`${r}:${c}`) ?? null;
  function focusActive() { cellEl(active.row, active.col)?.focus(); }
  const findCell = (target: EventTarget|null) => findAncestor(target, n => n.dataset?.row !== undefined && n.dataset?.col !== undefined, table);

  function startEdit(initial?: string) {
    const td = cellEl(active.row, active.col);
    const info = model.cell(sheet, cellRef(active.col, active.row));
    if (!td || editing) return;
    if (info.locked) { toast?.(info.locked, { tone: 'info' }); return; }
    const input = (el('input', 'doc-cell-input') as HTMLInputElement);
    const original = info.input;
    input.value = initial ?? original;
    input.setAttribute('aria-label', `Sunting sel ${cellRef(active.col, active.row)}`);
    const at = { ...active };
    const targetSheet = sheet;
    let done = false;
    const finish = (save: boolean, move: [number, number]|null = null) => {
      if (done) return;
      done = true;
      editing = null;
      const val = input.value;
      pendingDirty = false;
      if (save && val !== original) {
        commitAt(targetSheet, at, val);
      }
      const host = cellEl(at.row, at.col);
      if (host && targetSheet === sheet) applyCellVisual(host, at.row, at.col);
      if (!save) syncBar();
      emitChange();
      if (move) moveBy(move[0], move[1]);
    };
    editing = { row: at.row, col: at.col, input, finish };
    td.replaceChildren(input);
    if (initial !== undefined) {
      formulaInput.value = initial;
      setPendingDirty(initial !== original);
    }
    input.focus();
    if (initial === undefined) input.select();
    input.addEventListener('input', () => {
      formulaInput.value = input.value;
      setPendingDirty(input.value !== original);
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true, [event.shiftKey ? -1 : 1, 0]); }
      else if (event.key === 'Tab') { event.preventDefault(); finish(true, [0, event.shiftKey ? -1 : 1]); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); focusActive(); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  function moveBy(dRow: number, dCol: number, extend = false) {
    const { rows, cols } = model.dims(sheet);
    const nextRow = Math.min(rows - 1, Math.max(0, active.row + dRow));
    const nextCol = Math.min(cols - 1, Math.max(0, active.col + dCol));
    active = { row: nextRow, col: nextCol };
    if (!extend) anchor = { ...active };
    let grew = false;
    if (nextRow >= renderedRows && renderedRows < rows) { rowLimit = Math.max(rowLimit + PAGE_ROWS, nextRow + 1); grew = true; }
    if (nextCol >= renderedCols && renderedCols < cols) { colLimit = Math.max(colLimit + PAGE_COLS, nextCol + 1); grew = true; }
    if (grew) renderGrid();
    else syncSelection();
    syncBar();
    focusActive();
    emitChange();
  }

  const endDrag = () => { dragging = false; };
  window.addEventListener('mouseup', endDrag);
  window.addEventListener('blur', endDrag);

  table.addEventListener('mousedown', event => {
    const td = findCell(event.target);
    if (!td) return;
    if (editing && editing.input === event.target) return;
    commitPending();
    const r = Number(td.dataset.row);
    const c = Number(td.dataset.col);
    if (event.shiftKey) active = { col: c, row: r };
    else { anchor = { col: c, row: r }; active = { col: c, row: r }; }
    dragging = true;
    syncSelection();
    syncBar();
    focusActive();
    event.preventDefault();
  });

  table.addEventListener('mouseover', event => {
    if (!dragging) return;
    const td = findCell(event.target);
    if (!td) return;
    const r = Number(td.dataset.row);
    const c = Number(td.dataset.col);
    if (r === active.row && c === active.col) return;
    active = { col: c, row: r };
    syncSelection();
    syncBar();
  });

  table.addEventListener('dblclick', event => {
    const td = findCell(event.target);
    if (!td) return;
    const r = Number(td.dataset.row);
    const c = Number(td.dataset.col);
    anchor = { col: c, row: r };
    active = { col: c, row: r };
    syncSelection();
    syncBar();
    startEdit();
  });

  table.addEventListener('keydown', event => {
    if (editing || event.isComposing) return;
    const keys: Partial<Record<string, [number, number]>> = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] };
    const delta = keys[event.key];
    if (delta) { event.preventDefault(); moveBy(...delta, event.shiftKey); return; }
    if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); startEdit(); return; }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      const refs = selectedRefs();
      try { model.setCells(sheet, refs.map(ref => [ref, ''])); }
      catch (error) { toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' }); }
      focusActive();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
      const k = event.key.toLowerCase();
      if (k === 'b' || k === 'i' || k === 'u') {
        event.preventDefault();
        if (model.stylesEditable) ({ b: boldBtn, i: italicBtn, u: underlineBtn })[k].click();
        return;
      }
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      startEdit(event.key);
    }
  });

  renderGrid();
  renderCharts();
  syncBar();

  return {
    el: root,
    isDirty: () => model.isDirty() || pendingDirty,
    canUndo: () => model.history.canUndo(),
    canRedo: () => model.history.canRedo(),
    undo: () => { commitPending(); model.history.undo(); },
    redo: () => { commitPending(); model.history.redo(); },
    commitPending,
    saveBlockedReason: () => legacyModel?.saveBlockedReason ?? null,
    serialize: () => model.save(),
    afterSave: () => model.markSaved?.(),
    saveAs: legacyModel ? { label: 'Simpan Sebagai .xlsx', ext: 'xlsx', run: async () => legacyModel.saveAsXlsx() } : null,
    statusText: () => {
      const name = model.sheets[sheet]?.name || '';
      const ref = refLabel.textContent || cellRef(active.col, active.row);
      return name ? `${name}!${ref}` : ref;
    },
    focus: focusActive,
    destroy() {
      window.removeEventListener('mouseup', endDrag);
      window.removeEventListener('blur', endDrag);
    },
    model,
  };
}
