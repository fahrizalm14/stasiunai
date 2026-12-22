// Legacy .xls (BIFF) workbook model. Reading uses SheetJS; writing .xls back would drop
// formatting, charts, and macros, so Save is blocked and only an explicit
// "Simpan Sebagai .xlsx" conversion is offered.

import { cellFromInput } from './xlsx-model.js';
import { evaluateFormula, FormulaUnsupported, isError } from './formula.js';
import { formatCellValue } from './xlsx-styles.js';
import { parseRange } from './cell-refs.js';
import { createHistory } from './history.js';
import { containerProblem } from './document-kinds.js';

export const XLS_SAVE_BLOCKED = 'File .xls tidak dapat disimpan ke format aslinya tanpa kehilangan formatting, grafik, atau macro. Gunakan Simpan Sebagai .xlsx untuk menyimpan salinan.';

const UNSUPPORTED = Symbol('unsupported');

function toRecord(cell) {
  if (!cell) return null;
  const formula = cell.f ? String(cell.f) : null;
  let type = 'blank';
  let value = null;
  if (cell.t === 'n' || cell.t === 'd') { type = 'n'; value = typeof cell.v === 'number' ? cell.v : Number(cell.v); }
  else if (cell.t === 's' || cell.t === 'str') { type = 's'; value = String(cell.v ?? ''); }
  else if (cell.t === 'b') { type = 'b'; value = Boolean(cell.v); }
  else if (cell.t === 'e') { type = 'e'; value = { error: cell.w || '#VALUE!' }; }
  return { type, value, formula, style: 0, shared: null, locked: '', numFmt: cell.z ? String(cell.z) : 'General' };
}

function toSheetCell(record) {
  if (!record || (record.type === 'blank' && record.formula === null)) return null;
  const out = {};
  if (record.formula !== null) out.f = record.formula;
  if (record.type === 'n') { out.t = 'n'; out.v = record.value ?? 0; }
  else if (record.type === 'b') { out.t = 'b'; out.v = record.value; }
  else if (record.type === 'e') { out.t = 'e'; out.v = 0x0f; }
  else { out.t = 's'; out.v = String(record.value ?? ''); }
  if (record.numFmt && record.numFmt !== 'General') out.z = record.numFmt;
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {{ XLSX: any, onChange?: () => void }} libs
 */
export function openXls(bytes, { XLSX, onChange }) {
  // SheetJS would happily read arbitrary bytes as text; only accept real BIFF (OLE) files.
  const problem = containerProblem('xls', bytes);
  if (problem) throw new Error(problem);
  let wb;
  try {
    wb = XLSX.read(bytes, { type: 'array', cellFormula: true, cellNF: true, cellStyles: false, bookVBA: false, WTF: false });
  } catch (error) {
    const msg = String(error?.message || '');
    if (/password|encrypt/i.test(msg)) throw new Error('File ini terenkripsi atau dilindungi kata sandi, sehingga tidak dapat dibuka di editor.');
    throw new Error('File rusak atau bukan workbook Excel .xls yang valid.');
  }
  const history = createHistory({ onChange });
  /** @type {Map<string, Map<string, any>>} */
  const cells = new Map();
  /** @type {Map<string, { maxRow: number, maxCol: number } | null>} */
  const boundsCache = new Map();
  function computeBounds(name) {
    const ws = wb.Sheets[name];
    const r = parseRange(ws?.['!ref'] || 'A1');
    let maxRow = r ? r.r2 : -1;
    let maxCol = r ? r.c2 : -1;
    for (const ref of cells.get(name)?.keys() ?? []) {
      const p = parseRange(ref);
      if (p) {
        if (p.r2 > maxRow) maxRow = p.r2;
        if (p.c2 > maxCol) maxCol = p.c2;
      }
    }
    const b = { maxRow, maxCol };
    boundsCache.set(name, b);
    return b;
  }
  const getBounds = name => boundsCache.get(name) ?? computeBounds(name);
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    const map = new Map();
    for (const key of Object.keys(ws)) {
      if (key.startsWith('!')) continue;
      const rec = toRecord(ws[key]);
      if (rec) map.set(key, rec);
    }
    cells.set(name, map);
    computeBounds(name);
  }
  let memo = new Map();
  const inProgress = new Set();
  const findSheet = name => wb.SheetNames.find(n => n.toLowerCase() === String(name).toLowerCase());
  const sheetBounds = sheetName => {
    const name = findSheet(sheetName);
    return name ? getBounds(name) : null;
  };

  function computed(sheetName, ref) {
    const name = findSheet(sheetName);
    if (!name) return { error: '#REF!' };
    const cell = cells.get(name).get(ref);
    if (!cell) return null;
    if (cell.formula === null) return cell.type === 'blank' ? null : cell.value;
    const key = `${name}!${ref}`;
    if (memo.has(key)) return memo.get(key) === UNSUPPORTED ? cell.value : memo.get(key);
    if (inProgress.has(key)) return { error: '#REF!' };
    inProgress.add(key);
    let result;
    try { result = evaluateFormula(cell.formula, { sheet: name, getValue: computed, sheetBounds }); }
    catch (error) { if (!(error instanceof FormulaUnsupported)) throw error; result = UNSUPPORTED; }
    finally { inProgress.delete(key); }
    memo.set(key, result);
    return result === UNSUPPORTED ? cell.value : result;
  }

  function setRecord(sheetName, ref, record) {
    const map = cells.get(sheetName);
    const curBounds = boundsCache.get(sheetName);
    if (record) map.set(ref, record); else map.delete(ref);
    const ws = wb.Sheets[sheetName];
    const out = toSheetCell(record);
    if (out) {
      ws[ref] = out;
      const range = XLSX.utils.decode_range(ws['!ref'] || ref);
      const at = XLSX.utils.decode_cell(ref);
      range.s.r = Math.min(range.s.r, at.r); range.s.c = Math.min(range.s.c, at.c);
      range.e.r = Math.max(range.e.r, at.r); range.e.c = Math.max(range.e.c, at.c);
      ws['!ref'] = XLSX.utils.encode_range(range);
      if (curBounds) {
        if (at.r > curBounds.maxRow) curBounds.maxRow = at.r;
        if (at.c > curBounds.maxCol) curBounds.maxCol = at.c;
      }
    } else {
      delete ws[ref];
      const p = parseRange(ref);
      if (p && curBounds && (p.r2 === curBounds.maxRow || p.c2 === curBounds.maxCol)) {
        boundsCache.set(sheetName, null);
      }
    }
    memo = new Map();
  }

  return {
    history,
    warnings: [XLS_SAVE_BLOCKED],
    sheets: wb.SheetNames.map(name => ({ name, kind: 'worksheet', hidden: false })),
    stylesEditable: false,
    saveBlockedReason: XLS_SAVE_BLOCKED,
    dims(index) {
      const name = wb.SheetNames[index];
      if (!name) return { rows: 20, cols: 8 };
      const b = getBounds(name);
      const rows = b.maxRow >= 0 ? b.maxRow + 1 : 1;
      const cols = b.maxCol >= 0 ? b.maxCol + 1 : 1;
      return { rows: Math.max(rows + 1, 20), cols: Math.max(cols + 1, 8) };
    },
    cell(index, ref) {
      const name = wb.SheetNames[index];
      const rec = cells.get(name)?.get(ref) ?? null;
      const value = computed(name, ref);
      let input = '';
      if (rec?.formula) input = `=${rec.formula}`;
      else if (rec && rec.type !== 'blank') input = isError(rec.value) ? rec.value.error : String(rec.value);
      const look = { bold: false, italic: false, underline: false, fill: '', align: '', numFmt: rec?.numFmt || 'General' };
      return { text: formatCellValue(value, look.numFmt), value, input, look, locked: '' };
    },
    setCellInput(index, ref, input) {
      const name = wb.SheetNames[index];
      const before = cells.get(name).get(ref) ?? null;
      const next = cellFromInput(input, 0);
      const after = next.type === 'blank' && next.formula === null ? null : { ...next, numFmt: before?.numFmt || 'General' };
      if (JSON.stringify(before) === JSON.stringify(after)) return false;
      setRecord(name, ref, after);
      history.push({ label: 'cell', undo: () => setRecord(name, ref, before), redo: () => setRecord(name, ref, after) });
      return true;
    },
    /** Set multiple cells atomically as ONE undoable step (validates all before mutating). */
    setCells(index, pairs) {
      const name = wb.SheetNames[index];
      const changes = [];
      for (const [ref, input] of pairs) {
        const before = cells.get(name).get(ref) ?? null;
        const next = cellFromInput(input, 0);
        const after = next.type === 'blank' && next.formula === null ? null : { ...next, numFmt: before?.numFmt || 'General' };
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        changes.push({ ref, before, after });
      }
      if (!changes.length) return false;
      const apply = which => () => { for (const ch of changes) setRecord(name, ch.ref, ch[which]); };
      apply('after')();
      history.push({ label: 'cells', undo: apply('before'), redo: apply('after') });
      return true;
    },
    applyFormat() { throw new Error('Formatting tidak tersedia untuk file .xls.'); },
    charts: () => [],
    isDirty: () => history.isDirty(),
    markSaved: () => history.markSaved(),
    async save() { throw new Error(XLS_SAVE_BLOCKED); },
    /** Explicit conversion to a new .xlsx file (formatting and charts are not carried over). */
    saveAsXlsx() {
      for (const name of wb.SheetNames) {
        const ws = wb.Sheets[name];
        for (const [ref] of cells.get(name)) {
          const value = computed(name, ref);
          if (ws[ref]?.f && value !== null && !isError(value)) {
            ws[ref].v = value;
            ws[ref].t = typeof value === 'number' ? 'n' : typeof value === 'boolean' ? 'b' : 's';
          }
        }
      }
      return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx', compression: true }));
    },
  };
}
