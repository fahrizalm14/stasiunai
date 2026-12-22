// Spreadsheet editor for .xlsx (lossless save) and .xls (read + Save As .xlsx): sheet
// picker, formula bar, basic formatting, range selection, and live charts.

import { openXlsx } from '../../core/documents/xlsx-model.js';
import { openXls } from '../../core/documents/xls-model.js';
import { cellRef, columnName } from '../../core/documents/cell-refs.js';
import { renderChart } from './sheet-chart.js';
import { el, notice, separator, toolButton, toolbar } from './doc-ui.js';

const PAGE_ROWS = 200;
const FILLS = [['', 'Tanpa isian'], ['#FFF2CC', 'Kuning'], ['#E2EFDA', 'Hijau'], ['#DDEBF7', 'Biru'], ['#FCE4D6', 'Oranye'], ['#EDEDED', 'Abu-abu']];
const HEX = /^#[0-9A-F]{6}$/i;

/**
 * @param {{ bytes: Uint8Array, kind: 'xlsx'|'xls', libs: any, onChange: () => void, toast?: (m: string, o?: any) => void }} opts
 */
export async function createSheetEditor({ bytes, kind, libs, onChange, toast }) {
  const notify = () => { renderGrid(); renderCharts(); syncBar(); onChange(); };
  const model = kind === 'xls'
    ? openXls(bytes, { XLSX: libs.XLSX, onChange: notify })
    : await openXlsx(bytes, { JSZip: libs.JSZip, xml: libs.xml, onChange: notify });

  let sheet = Math.max(0, model.sheets.findIndex(s => s.kind === 'worksheet' && !s.hidden));
  let anchor = { col: 0, row: 0 };
  let active = { col: 0, row: 0 };
  let limit = PAGE_ROWS;
  let editing = null;

  const root = el('div', 'doc-editor doc-sheet-editor');
  for (const w of model.warnings) root.appendChild(notice(w, kind === 'xls' ? 'warning' : 'info'));

  const sheetSelect = /** @type {HTMLSelectElement} */ (el('select', 'doc-input doc-sheet-select'));
  sheetSelect.setAttribute('aria-label', 'Pilih sheet');
  model.sheets.forEach((s, i) => {
    const opt = /** @type {HTMLOptionElement} */ (el('option', '', `${s.name}${s.hidden ? ' (tersembunyi)' : ''}${s.kind !== 'worksheet' ? ' (grafik)' : ''}`));
    opt.value = String(i);
    opt.disabled = s.kind !== 'worksheet';
    sheetSelect.appendChild(opt);
  });
  sheetSelect.value = String(sheet);
  sheetSelect.addEventListener('change', () => { sheet = Number(sheetSelect.value); anchor = active = { col: 0, row: 0 }; limit = PAGE_ROWS; renderGrid(); renderCharts(); syncBar(); });

  const fmt = change => () => {
    try { model.applyFormat(sheet, selectedRefs(), change); } catch (error) { toast?.(error.message, { tone: 'error' }); }
  };
  const boldBtn = toolButton({ label: 'Tebal', onClick: () => fmt({ bold: !currentLook().bold })(), pressed: false, className: 'is-bold' });
  boldBtn.textContent = 'B';
  const italicBtn = toolButton({ label: 'Miring', onClick: () => fmt({ italic: !currentLook().italic })(), pressed: false, className: 'is-italic' });
  italicBtn.textContent = 'I';
  const underlineBtn = toolButton({ label: 'Garis bawah', onClick: () => fmt({ underline: !currentLook().underline })(), pressed: false, className: 'is-underline' });
  underlineBtn.textContent = 'U';
  const alignSelect = /** @type {HTMLSelectElement} */ (el('select', 'doc-input'));
  alignSelect.setAttribute('aria-label', 'Perataan');
  for (const [v, l] of [['', 'Rata otomatis'], ['left', 'Rata kiri'], ['center', 'Rata tengah'], ['right', 'Rata kanan']]) {
    const o = /** @type {HTMLOptionElement} */ (el('option', '', l)); o.value = v; alignSelect.appendChild(o);
  }
  alignSelect.addEventListener('change', () => fmt({ align: alignSelect.value })());
  const fillSelect = /** @type {HTMLSelectElement} */ (el('select', 'doc-input'));
  fillSelect.setAttribute('aria-label', 'Warna isian');
  for (const [v, l] of FILLS) { const o = /** @type {HTMLOptionElement} */ (el('option', '', l)); o.value = v; fillSelect.appendChild(o); }
  fillSelect.addEventListener('change', () => fmt({ fill: fillSelect.value })());
  const formatControls = [boldBtn, italicBtn, underlineBtn, alignSelect, fillSelect];
  if (!model.stylesEditable) for (const c of formatControls) { c.setAttribute('disabled', ''); c.title = 'Formatting tidak tersedia untuk file ini.'; }
  root.appendChild(toolbar('Alat spreadsheet', sheetSelect, separator(), ...formatControls));

  const refLabel = el('span', 'doc-formula-ref');
  const formulaInput = /** @type {HTMLInputElement} */ (el('input', 'doc-input doc-formula-input'));
  formulaInput.setAttribute('aria-label', 'Isi atau formula sel aktif (awali formula dengan =)');
  formulaInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); commit(active, formulaInput.value); focusActive(); }
    if (event.key === 'Escape') { event.preventDefault(); syncBar(); focusActive(); }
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

  function commit(at, value) {
    try { model.setCellInput(sheet, cellRef(at.col, at.row), value); } catch (error) { toast?.(error.message, { tone: 'error' }); }
  }

  function renderGrid() {
    const { rows, cols } = model.dims(sheet);
    const sel = selection();
    const head = el('thead');
    const hr = el('tr');
    hr.appendChild(el('th', 'doc-grid-corner'));
    for (let c = 0; c < cols; c += 1) hr.appendChild(el('th', 'doc-grid-colhead', columnName(c)));
    head.appendChild(hr);
    const body = el('tbody');
    for (let r = 0; r < Math.min(rows, limit); r += 1) {
      const tr = el('tr');
      tr.appendChild(el('th', 'doc-grid-rownum', String(r + 1)));
      for (let c = 0; c < cols; c += 1) {
        const info = model.cell(sheet, cellRef(c, r));
        const td = el('td', 'doc-grid-cell', info.text);
        td.setAttribute('role', 'gridcell');
        td.dataset.row = String(r);
        td.dataset.col = String(c);
        td.tabIndex = r === active.row && c === active.col ? 0 : -1;
        if (r >= sel.r1 && r <= sel.r2 && c >= sel.c1 && c <= sel.c2) td.classList.add('is-selected');
        if (info.look.bold) td.style.fontWeight = '700';
        if (info.look.italic) td.style.fontStyle = 'italic';
        if (info.look.underline) td.style.textDecoration = 'underline';
        if (HEX.test(info.look.fill)) { td.style.backgroundColor = info.look.fill; td.classList.add('has-fill'); }
        const align = info.look.align || (typeof info.value === 'number' ? 'right' : '');
        if (['left', 'center', 'right'].includes(align)) td.style.textAlign = align;
        if (info.locked) td.classList.add('is-locked');
        if (info.input.startsWith('=')) td.title = info.input;
        td.addEventListener('mousedown', event => {
          if (event.shiftKey) active = { col: c, row: r }; else anchor = active = { col: c, row: r };
          renderGrid(); syncBar(); focusActive();
          event.preventDefault();
        });
        td.addEventListener('dblclick', () => startEdit());
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }
    table.replaceChildren(head, body);
    moreHost.replaceChildren();
    if (rows > limit) moreHost.appendChild(toolButton({ label: `Tampilkan ${Math.min(PAGE_ROWS, rows - limit)} baris lagi`, onClick: () => { limit += PAGE_ROWS; renderGrid(); } }));
  }

  function renderCharts() {
    const charts = model.charts(sheet);
    chartsHost.replaceChildren(...charts.map(renderChart));
    chartsHost.hidden = charts.length === 0;
  }

  function syncBar() {
    const ref = cellRef(active.col, active.row);
    const info = model.cell(sheet, ref);
    const sel = selection();
    refLabel.textContent = sel.c1 === sel.c2 && sel.r1 === sel.r2 ? ref : `${cellRef(sel.c1, sel.r1)}:${cellRef(sel.c2, sel.r2)}`;
    formulaInput.value = info.input;
    formulaInput.readOnly = Boolean(info.locked);
    lockNote.hidden = !info.locked;
    lockNote.textContent = info.locked;
    boldBtn.setAttribute('aria-pressed', String(info.look.bold));
    italicBtn.setAttribute('aria-pressed', String(info.look.italic));
    underlineBtn.setAttribute('aria-pressed', String(info.look.underline));
    alignSelect.value = info.look.align || '';
    fillSelect.value = FILLS.some(([v]) => v === info.look.fill) ? info.look.fill : '';
  }

  const cellEl = (r, c) => /** @type {HTMLElement|null} */ (table.querySelector(`[data-row="${r}"][data-col="${c}"]`));
  function focusActive() { cellEl(active.row, active.col)?.focus(); }

  function startEdit(initial) {
    const td = cellEl(active.row, active.col);
    const info = model.cell(sheet, cellRef(active.col, active.row));
    if (!td || editing) return;
    if (info.locked) { toast?.(info.locked, { tone: 'info' }); return; }
    const input = /** @type {HTMLInputElement} */ (el('input', 'doc-cell-input'));
    input.value = initial ?? info.input;
    input.setAttribute('aria-label', `Sunting sel ${cellRef(active.col, active.row)}`);
    const at = { ...active };
    editing = input;
    td.replaceChildren(input);
    input.focus();
    if (initial === undefined) input.select();
    const finish = (save, dRow = 0, dCol = 0) => {
      if (editing !== input) return;
      editing = null;
      if (save) commit(at, input.value);
      renderGrid();
      moveBy(dRow, dCol);
    };
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true, 1, 0); }
      else if (event.key === 'Tab') { event.preventDefault(); finish(true, 0, event.shiftKey ? -1 : 1); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  function moveBy(dRow, dCol, extend = false) {
    const { rows, cols } = model.dims(sheet);
    active = { row: Math.min(Math.min(rows, limit) - 1, Math.max(0, active.row + dRow)), col: Math.min(cols - 1, Math.max(0, active.col + dCol)) };
    if (!extend) anchor = { ...active };
    renderGrid();
    syncBar();
    focusActive();
  }

  table.addEventListener('keydown', event => {
    if (editing) return;
    const keys = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] };
    if (keys[event.key]) { event.preventDefault(); moveBy(...keys[event.key], event.shiftKey); return; }
    if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); startEdit(); return; }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      for (const ref of selectedRefs()) {
        try { model.setCellInput(sheet, ref, ''); } catch (error) { toast?.(error.message, { tone: 'error' }); break; }
      }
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
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); startEdit(event.key); }
  });

  renderGrid();
  renderCharts();
  syncBar();

  return {
    el: root,
    isDirty: () => model.isDirty(),
    canUndo: () => model.history.canUndo(),
    canRedo: () => model.history.canRedo(),
    undo: () => model.history.undo(),
    redo: () => model.history.redo(),
    saveBlockedReason: () => model.saveBlockedReason ?? null,
    serialize: () => model.save(),
    afterSave: () => model.markSaved?.(),
    saveAs: kind === 'xls' ? { label: 'Simpan Sebagai .xlsx', ext: 'xlsx', run: async () => model.saveAsXlsx() } : null,
    focus: focusActive,
    destroy() {},
    model,
  };
}
