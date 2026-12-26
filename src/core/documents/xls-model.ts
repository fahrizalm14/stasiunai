// Legacy .xls (BIFF) workbook model. Reading uses SheetJS; writing .xls back would drop
// formatting, charts, and macros, so Save is blocked and only an explicit
// "Simpan Sebagai .xlsx" conversion is offered.

import { cellFromInput } from './xlsx-model.js';
import { evaluateFormula, FormulaUnsupported, isError } from './formula.js';
import { formatCellValue } from './xlsx-styles.js';
import { parseRange } from './cell-refs.js';
import { createHistory } from './history.js';
import { containerProblem } from './document-kinds.js';
import type { FormulaScalar, SheetBounds } from './formula.js';
import type { CellRecord, CellType } from './xlsx-read.js';
import type { CellLook } from './xlsx-styles.js';
import type { HistoryStack } from './history.js';

export const XLS_SAVE_BLOCKED = 'File .xls tidak dapat disimpan ke format aslinya tanpa kehilangan formatting, grafik, atau macro. Gunakan Simpan Sebagai .xlsx untuk menyimpan salinan.';

export interface SheetJSCell {
  t?: string;
  v?: unknown;
  f?: unknown;
  w?: unknown;
  z?: unknown;
}

export interface SheetJSWorksheet {
  '!ref'?: string;
  [cellRef: string]: SheetJSCell | string | undefined;
}

export interface SheetJSRange {
  s: { c: number; r: number };
  e: { c: number; r: number };
}

export interface SheetJSWorkbook {
  SheetNames: string[];
  Sheets: Record<string, SheetJSWorksheet>;
}

export interface SheetJSLib {
  read: (bytes: Uint8Array, opts: Record<string, unknown>) => unknown;
  write: (wb: SheetJSWorkbook, opts: Record<string, unknown>) => ArrayBuffer | ArrayLike<number>;
  utils: {
    decode_range: (ref: string) => SheetJSRange;
    decode_cell: (ref: string) => { c: number; r: number };
    encode_range: (range: SheetJSRange) => string;
  };
}

export interface XlsRecord extends CellRecord {
  numFmt: string;
}

export interface XlsCellView {
  text: string;
  value: FormulaScalar;
  input: string;
  look: CellLook;
  locked: string;
}

export interface XlsDocumentModel {
  history: HistoryStack;
  warnings: string[];
  sheets: { name: string; kind: 'worksheet'; hidden: boolean }[];
  stylesEditable: boolean;
  saveBlockedReason: string;
  dims: (index: number) => { rows: number; cols: number };
  cell: (index: number, ref: string) => XlsCellView;
  setCellInput: (index: number, ref: string, input: string) => boolean;
  setCells: (index: number, pairs: [string, string][]) => boolean;
  applyFormat: () => never;
  charts: () => [];
  isDirty: () => boolean;
  markSaved: () => void;
  save: () => Promise<never>;
  saveAsXlsx: () => Uint8Array;
}

const UNSUPPORTED = Symbol('unsupported');

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object');
}

function asWorkbook(raw: unknown): SheetJSWorkbook {
  if (!isObjectRecord(raw) || !Array.isArray(raw.SheetNames) || !isObjectRecord(raw.Sheets)) {
    throw new Error('File rusak atau bukan workbook Excel .xls yang valid.');
  }
  const sheetNames = raw.SheetNames.filter((name): name is string => typeof name === 'string');
  return { SheetNames: sheetNames, Sheets: raw.Sheets as Record<string, SheetJSWorksheet> };
}

function toRecord(raw: unknown): XlsRecord | null {
  if (!isObjectRecord(raw)) return null;
  const cell = raw as SheetJSCell;
  const formula = cell.f ? String(cell.f) : null;
  let type: CellType = 'blank';
  let value: FormulaScalar = null;
  if (cell.t === 'n' || cell.t === 'd') {
    type = 'n';
    value = typeof cell.v === 'number' ? cell.v : Number(cell.v);
  } else if (cell.t === 's' || cell.t === 'str') {
    type = 's';
    value = String(cell.v ?? '');
  } else if (cell.t === 'b') {
    type = 'b';
    value = Boolean(cell.v);
  } else if (cell.t === 'e') {
    type = 'e';
    value = { error: typeof cell.w === 'string' && cell.w ? cell.w : '#VALUE!' };
  }
  return { type, value, formula, style: 0, shared: null, locked: '', numFmt: cell.z ? String(cell.z) : 'General' };
}

function toSheetCell(record: XlsRecord | null): SheetJSCell | null {
  if (!record || (record.type === 'blank' && record.formula === null)) return null;
  const out: SheetJSCell = {};
  if (record.formula !== null) out.f = record.formula;
  if (record.type === 'n') { out.t = 'n'; out.v = record.value ?? 0; }
  else if (record.type === 'b') { out.t = 'b'; out.v = record.value; }
  else if (record.type === 'e') { out.t = 'e'; out.v = 0x0f; }
  else { out.t = 's'; out.v = String(record.value ?? ''); }
  if (record.numFmt && record.numFmt !== 'General') out.z = record.numFmt;
  return out;
}

export function openXls(bytes: Uint8Array, { XLSX, onChange }: { XLSX: SheetJSLib; onChange?: () => void }): XlsDocumentModel {
  // SheetJS would happily read arbitrary bytes as text; only accept real BIFF (OLE) files.
  const problem = containerProblem('xls', bytes);
  if (problem) throw new Error(problem);
  let wb: SheetJSWorkbook;
  try {
    wb = asWorkbook(XLSX.read(bytes, { type: 'array', cellFormula: true, cellNF: true, cellStyles: false, bookVBA: false, WTF: false }));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    if (/password|encrypt/i.test(msg)) throw new Error('File ini terenkripsi atau dilindungi kata sandi, sehingga tidak dapat dibuka di editor.');
    throw new Error('File rusak atau bukan workbook Excel .xls yang valid.');
  }
  const history = createHistory({ onChange });
  const cells = new Map<string, Map<string, XlsRecord>>();
  const boundsCache = new Map<string, SheetBounds | null>();

  function computeBounds(name: string): SheetBounds {
    const ws = wb.Sheets[name];
    const refStr = typeof ws?.['!ref'] === 'string' ? ws['!ref'] : 'A1';
    const r = parseRange(refStr);
    let maxRow = r ? r.r2 : -1;
    let maxCol = r ? r.c2 : -1;
    for (const ref of cells.get(name)?.keys() ?? []) {
      const p = parseRange(ref);
      if (p) {
        if (p.r2 > maxRow) maxRow = p.r2;
        if (p.c2 > maxCol) maxCol = p.c2;
      }
    }
    const b: SheetBounds = { maxRow, maxCol };
    boundsCache.set(name, b);
    return b;
  }

  const getBounds = (name: string): SheetBounds => boundsCache.get(name) ?? computeBounds(name);
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    const map = new Map<string, XlsRecord>();
    if (isObjectRecord(ws)) {
      for (const key of Object.keys(ws)) {
        if (key.startsWith('!')) continue;
        const rec = toRecord(ws[key]);
        if (rec) map.set(key, rec);
      }
    }
    cells.set(name, map);
    computeBounds(name);
  }

  let memo = new Map<string, FormulaScalar | typeof UNSUPPORTED>();
  const inProgress = new Set<string>();
  const findSheet = (name: string): string | undefined => wb.SheetNames.find(n => n.toLowerCase() === String(name).toLowerCase());
  const sheetBounds = (sheetName: string): SheetBounds | null => {
    const name = findSheet(sheetName);
    return name ? getBounds(name) : null;
  };

  function computed(sheetName: string, ref: string): FormulaScalar {
    const name = findSheet(sheetName);
    if (!name) return { error: '#REF!' };
    const cell = cells.get(name)?.get(ref);
    if (!cell) return null;
    if (cell.formula === null) return cell.type === 'blank' ? null : cell.value;
    const key = `${name}!${ref}`;
    if (memo.has(key)) {
      const hit = memo.get(key);
      return hit === UNSUPPORTED || hit === undefined ? cell.value : hit;
    }
    if (inProgress.has(key)) return { error: '#REF!' };
    inProgress.add(key);
    let result: FormulaScalar | typeof UNSUPPORTED;
    try {
      result = evaluateFormula(cell.formula, { sheet: name, getValue: computed, sheetBounds });
    } catch (error) {
      if (!(error instanceof FormulaUnsupported)) throw error;
      result = UNSUPPORTED;
    } finally {
      inProgress.delete(key);
    }
    memo.set(key, result);
    return result === UNSUPPORTED ? cell.value : result;
  }

  function setRecord(sheetName: string, ref: string, record: XlsRecord | null): void {
    const map = cells.get(sheetName);
    const ws = wb.Sheets[sheetName];
    if (!map || !ws) return;
    const curBounds = boundsCache.get(sheetName);
    if (record) map.set(ref, record);
    else map.delete(ref);
    const out = toSheetCell(record);
    if (out) {
      ws[ref] = out;
      const range = XLSX.utils.decode_range(typeof ws['!ref'] === 'string' && ws['!ref'] ? ws['!ref'] : ref);
      const at = XLSX.utils.decode_cell(ref);
      range.s.r = Math.min(range.s.r, at.r);
      range.s.c = Math.min(range.s.c, at.c);
      range.e.r = Math.max(range.e.r, at.r);
      range.e.c = Math.max(range.e.c, at.c);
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
    dims(index: number) {
      const name = wb.SheetNames[index];
      if (!name) return { rows: 20, cols: 8 };
      const b = getBounds(name);
      const rows = b.maxRow >= 0 ? b.maxRow + 1 : 1;
      const cols = b.maxCol >= 0 ? b.maxCol + 1 : 1;
      return { rows: Math.max(rows + 1, 20), cols: Math.max(cols + 1, 8) };
    },
    cell(index: number, ref: string): XlsCellView {
      const name = wb.SheetNames[index];
      const rec = name ? (cells.get(name)?.get(ref) ?? null) : null;
      const value = name ? computed(name, ref) : null;
      let input = '';
      if (rec?.formula) input = `=${rec.formula}`;
      else if (rec && rec.type !== 'blank') input = isError(rec.value) ? rec.value.error : String(rec.value ?? '');
      const look: CellLook = { bold: false, italic: false, underline: false, fill: '', align: '', numFmt: rec?.numFmt || 'General' };
      return { text: formatCellValue(value, look.numFmt), value, input, look, locked: '' };
    },
    setCellInput(index: number, ref: string, input: string): boolean {
      const name = wb.SheetNames[index];
      const map = name ? cells.get(name) : undefined;
      if (!name || !map) throw new Error('Sheet tidak ditemukan.');
      const before = map.get(ref) ?? null;
      const next = cellFromInput(input, 0);
      const after: XlsRecord | null = next.type === 'blank' && next.formula === null ? null : { ...next, numFmt: before?.numFmt || 'General' };
      if (JSON.stringify(before) === JSON.stringify(after)) return false;
      setRecord(name, ref, after);
      history.push({ label: 'cell', undo: () => setRecord(name, ref, before), redo: () => setRecord(name, ref, after) });
      return true;
    },
    /** Set multiple cells atomically as ONE undoable step (validates all before mutating). */
    setCells(index: number, pairs: [string, string][]): boolean {
      const name = wb.SheetNames[index];
      const map = name ? cells.get(name) : undefined;
      if (!name || !map) throw new Error('Sheet tidak ditemukan.');
      const changes: { ref: string; before: XlsRecord | null; after: XlsRecord | null }[] = [];
      for (const [ref, input] of pairs) {
        const before = map.get(ref) ?? null;
        const next = cellFromInput(input, 0);
        const after: XlsRecord | null = next.type === 'blank' && next.formula === null ? null : { ...next, numFmt: before?.numFmt || 'General' };
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        changes.push({ ref, before, after });
      }
      if (!changes.length) return false;
      const apply = (which: 'before' | 'after') => () => {
        for (const ch of changes) setRecord(name, ch.ref, ch[which]);
      };
      apply('after')();
      history.push({ label: 'cells', undo: apply('before'), redo: apply('after') });
      return true;
    },
    applyFormat(): never { throw new Error('Formatting tidak tersedia untuk file .xls.'); },
    charts: () => [],
    isDirty: () => history.isDirty(),
    markSaved: () => history.markSaved(),
    async save(): Promise<never> { throw new Error(XLS_SAVE_BLOCKED); },
    /** Explicit conversion to a new .xlsx file (formatting and charts are not carried over). */
    saveAsXlsx(): Uint8Array {
      for (const name of wb.SheetNames) {
        const ws = wb.Sheets[name];
        const map = cells.get(name);
        if (!ws || !map) continue;
        for (const [ref] of map) {
          const value = computed(name, ref);
          const cellObj = ws[ref];
          if (cellObj && typeof cellObj === 'object' && cellObj.f && value !== null && !isError(value)) {
            cellObj.v = value;
            cellObj.t = typeof value === 'number' ? 'n' : typeof value === 'boolean' ? 'b' : 's';
          }
        }
      }
      return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx', compression: true }));
    },
  };
}
