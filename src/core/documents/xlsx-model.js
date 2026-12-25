// Editable .xlsx workbook model: cell edits, formula recalculation, basic formatting,
// live chart data, undo/redo, and lossless save of untouched parts.

import { openPackage } from './ooxml-package.js';
import { readWorkbook, isTableHeader } from './xlsx-read.js';
import { applySheetEdits, markWorkbookForRecalc } from './xlsx-write.js';
import { createStyleBook, formatCellValue } from './xlsx-styles.js';
import { liveSeries, readSheetCharts, refreshChartCache } from './xlsx-charts.js';
import { evaluateFormula, parseFormula, FormulaUnsupported, isError } from './formula.js';
import { parseCellRef } from './cell-refs.js';
import { createHistory } from './history.js';

/** @typedef {import('./xlsx-read.js').CellRecord} CellRecord */

const NUMBER_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const UNSUPPORTED = Symbol('unsupported');

/** @returns {CellRecord} */
const blankCell = (style = 0) => ({ type: 'blank', value: null, formula: null, style, shared: null, locked: '' });
const cloneCell = cell => (cell ? { ...cell, shared: cell.shared ? { ...cell.shared } : null } : null);
const sameCell = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Turn user input into a cell record (keeps the existing style).
 * @param {string} input
 * @param {number} style
 * @returns {CellRecord}
 */
export function cellFromInput(input, style = 0) {
  const text = String(input ?? '');
  if (text === '') return blankCell(style);
  if (text.startsWith('=') && text.length > 1) {
    const formula = text.slice(1);
    try { parseFormula(formula); } catch (error) { throw new Error(`Formula tidak valid: ${error.message}`); }
    return { type: 'n', value: null, formula, style, shared: null, locked: '' };
  }
  if (text.startsWith("'")) return { type: 's', value: text.slice(1), formula: null, style, shared: null, locked: '' };
  if (NUMBER_RE.test(text.trim())) return { type: 'n', value: Number(text.trim()), formula: null, style, shared: null, locked: '' };
  const up = text.toUpperCase();
  if (up === 'TRUE' || up === 'FALSE') return { type: 'b', value: up === 'TRUE', formula: null, style, shared: null, locked: '' };
  return { type: 's', value: text, formula: null, style, shared: null, locked: '' };
}

/**
 * @param {Uint8Array} bytes
 * @param {{ JSZip: any, xml: import('./xml.js').XmlCodec, onChange?: () => void }} libs
 */
export async function openXlsx(bytes, { JSZip, xml, onChange }) {
  const pkg = await openPackage(bytes, { JSZip, xml });
  const book = await readWorkbook(pkg);
  const stylesDoc = book.stylesPart ? await pkg.part(book.stylesPart) : null;
  const styles = createStyleBook(stylesDoc);
  const history = createHistory({ onChange });
  /** @type {Map<string, Map<string, CellRecord|null>>} sheet → ref → original record */
  let originals = new Map();
  const sheetByName = new Map(book.sheets.map(s => [s.name.toLowerCase(), s]));
  const charts = new Map();
  for (const sheet of book.sheets) {
    if (sheet.kind === 'worksheet') charts.set(sheet.name, await readSheetCharts(pkg, sheet.part));
  }

  /** @type {Map<string, { maxRow: number, maxCol: number } | null>} cached populated bounds per sheet */
  const boundsCache = new Map();
  function computeBounds(sheet) {
    let maxRow = -1;
    let maxCol = -1;
    for (const ref of sheet.cells.keys()) {
      const p = parseCellRef(ref);
      if (p) {
        if (p.row > maxRow) maxRow = p.row;
        if (p.col > maxCol) maxCol = p.col;
      }
    }
    const b = { maxRow, maxCol };
    boundsCache.set(sheet.name, b);
    return b;
  }
  function getBounds(sheet) {
    const cached = boundsCache.get(sheet.name);
    return cached ?? computeBounds(sheet);
  }
  for (const sheet of book.sheets) {
    if (sheet.kind === 'worksheet') computeBounds(sheet);
  }
  const sheetBounds = sheetName => {
    const sheet = sheetByName.get(String(sheetName).toLowerCase());
    return sheet ? getBounds(sheet) : null;
  };

  /** @type {Map<string, any>} */
  let memo = new Map();
  const inProgress = new Set();

  function rawValue(cell) {
    if (!cell || cell.type === 'blank') return null;
    return cell.value;
  }

  function computed(sheetName, ref) {
    const sheet = sheetByName.get(String(sheetName).toLowerCase());
    if (!sheet) return { error: '#REF!' };
    const cell = sheet.cells.get(ref);
    if (!cell || cell.formula === null || cell.locked) return rawValue(cell);
    const key = `${sheet.name}!${ref}`;
    if (memo.has(key)) {
      const hit = memo.get(key);
      return hit === UNSUPPORTED ? rawValue(cell) : hit;
    }
    if (inProgress.has(key)) return { error: '#REF!' };
    inProgress.add(key);
    let result;
    try {
      result = evaluateFormula(cell.formula, { sheet: sheet.name, getValue: (s, r) => computed(s, r), sheetBounds });
    } catch (error) {
      if (!(error instanceof FormulaUnsupported)) throw error;
      result = UNSUPPORTED;
    } finally {
      inProgress.delete(key);
    }
    memo.set(key, result);
    return result === UNSUPPORTED ? rawValue(cell) : result;
  }

  const getValue = (sheetName, ref) => computed(sheetName, ref);
  const sheetAt = index => {
    const sheet = book.sheets[index];
    if (!sheet || sheet.kind !== 'worksheet') throw new Error('Sheet ini tidak dapat disunting.');
    return sheet;
  };

  function writeRecord(sheet, ref, record) {
    if (!originals.has(sheet.name)) originals.set(sheet.name, new Map());
    const orig = originals.get(sheet.name);
    if (!orig.has(ref)) orig.set(ref, cloneCell(sheet.cells.get(ref) ?? null));
    const p = parseCellRef(ref);
    const curBounds = boundsCache.get(sheet.name);
    if (record) {
      sheet.cells.set(ref, record);
      if (p && curBounds) {
        if (p.row > curBounds.maxRow) curBounds.maxRow = p.row;
        if (p.col > curBounds.maxCol) curBounds.maxCol = p.col;
      }
    } else {
      sheet.cells.delete(ref);
      if (p && curBounds && (p.row === curBounds.maxRow || p.col === curBounds.maxCol)) {
        boundsCache.set(sheet.name, null);
      }
    }
    memo = new Map();
  }

  /** Apply a batch of cell replacements as one undoable step. */
  function commit(sheet, changes, label) {
    if (!changes.length) return false;
    const apply = which => () => { for (const ch of changes) writeRecord(sheet, ch.ref, cloneCell(ch[which])); };
    apply('after')();
    history.push({ label, undo: apply('before'), redo: apply('after') });
    return true;
  }

  function editBlock(sheet, ref) {
    const cell = sheet.cells.get(ref);
    if (cell?.locked) return cell.locked;
    const p = parseCellRef(ref);
    if (p && isTableHeader(sheet, p.col, p.row)) return 'Judul kolom tabel Excel tidak dapat diubah di editor ini.';
    return '';
  }

  return {
    history,
    warnings: book.warnings,
    sheets: book.sheets.map(s => ({ name: s.name, kind: s.kind, hidden: s.state !== 'visible' })),
    stylesEditable: styles.available,

    /** Grid extent (at least 20×8 so empty sheets remain editable). */
    dims(index) {
      const sheet = book.sheets[index];
      if (!sheet) return { rows: 20, cols: 8 };
      const b = getBounds(sheet);
      const rows = b.maxRow >= 0 ? b.maxRow + 1 : 0;
      const cols = b.maxCol >= 0 ? b.maxCol + 1 : 0;
      return { rows: Math.max(rows + 1, 20), cols: Math.max(cols + 1, 8) };
    },

    /** Display info for one cell. */
    cell(index, ref) {
      const sheet = book.sheets[index];
      const cell = sheet?.cells.get(ref) ?? null;
      const look = styles.look(cell?.style ?? 0);
      const value = sheet ? computed(sheet.name, ref) : null;
      let input = '';
      if (cell?.formula !== null && cell?.formula !== undefined) input = `=${cell.formula}`;
      else if (cell && cell.type !== 'blank') input = isError(cell.value) ? cell.value.error : typeof cell.value === 'boolean' ? (cell.value ? 'TRUE' : 'FALSE') : String(cell.value);
      return { text: formatCellValue(value, look.numFmt), value, input, look, locked: sheet ? editBlock(sheet, ref) : '' };
    },

    /** Set a cell from typed input ('=…' for formulas). Returns false when unchanged. */
    setCellInput(index, ref, input) {
      const sheet = sheetAt(index);
      const blocked = editBlock(sheet, ref);
      if (blocked) throw new Error(blocked);
      const before = cloneCell(sheet.cells.get(ref) ?? null);
      const after = cellFromInput(input, before?.style ?? 0);
      if (before && after.formula !== null && before.formula === after.formula) return false;
      if (before && after.formula === null && before.formula === null && before.type === after.type && before.value === after.value) return false;
      if (!before && after.type === 'blank') return false;
      return commit(sheet, [{ ref, before, after: after.type === 'blank' && !after.style ? null : after }], 'cell');
    },

    /** Set multiple cells atomically as ONE undoable step (validates all before mutating). */
    setCells(index, pairs) {
      const sheet = sheetAt(index);
      const changes = [];
      for (const [ref, input] of pairs) {
        const blocked = editBlock(sheet, ref);
        if (blocked) throw new Error(blocked);
        const before = cloneCell(sheet.cells.get(ref) ?? null);
        const after = cellFromInput(input, before?.style ?? 0);
        if (before && after.formula !== null && before.formula === after.formula) continue;
        if (before && after.formula === null && before.formula === null && before.type === after.type && before.value === after.value) continue;
        if (!before && after.type === 'blank') continue;
        changes.push({ ref, before, after: after.type === 'blank' && !after.style ? null : after });
      }
      return commit(sheet, changes, 'cells');
    },

    /**
     * Apply basic formatting to cells.
     * @param {number} index
     * @param {string[]} refs
     * @param {import('./xlsx-styles.js').FormatChange} change
     */
    applyFormat(index, refs, change) {
      if (!styles.available) throw new Error('Workbook ini tidak memiliki tabel gaya yang dapat diubah.');
      const sheet = sheetAt(index);
      const derived = new Map();
      const changes = [];
      for (const ref of refs) {
        const before = cloneCell(sheet.cells.get(ref) ?? null);
        const base = before?.style ?? 0;
        if (!derived.has(base)) derived.set(base, styles.derive(base, change));
        const after = { ...(before ?? blankCell()), style: derived.get(base) };
        changes.push({ ref, before, after });
      }
      if (stylesDoc && changes.length) pkg.touch(book.stylesPart);
      return commit(sheet, changes, 'format');
    },

    /** Charts on a sheet with live series values. */
    charts(index) {
      const sheet = book.sheets[index];
      return (charts.get(sheet?.name) ?? []).map(chart => ({
        title: chart.title, type: chart.type, rawType: chart.rawType, anchor: chart.anchor,
        series: chart.type ? liveSeries(chart, getValue, sheetBounds) : [],
      }));
    },

    isDirty: () => history.isDirty(),
    /** Call after the bytes from save() were written to disk successfully. */
    markSaved: () => history.markSaved(),

    /** Serialize to .xlsx bytes. In-memory state stays intact if this throws. */
    async save() {
      let formulasChanged = false;
      let anyChange = false;
      for (const sheet of book.sheets) {
        if (sheet.kind !== 'worksheet') continue;
        const orig = originals.get(sheet.name) ?? new Map();
        const touched = new Set();
        const styleOnly = new Set();
        for (const [ref, before] of orig) {
          const now = sheet.cells.get(ref) ?? null;
          if (sameCell(before, now)) continue;
          touched.add(ref);
          if (before && now && before.formula === now.formula && before.type === now.type
            && JSON.stringify(before.value) === JSON.stringify(now.value)) styleOnly.add(ref);
          if ((before?.formula ?? null) !== (now?.formula ?? null)) formulasChanged = true;
        }
        const cacheUpdates = new Map();
        for (const [ref, cell] of sheet.cells) {
          if (cell.formula === null || cell.locked || touched.has(ref)) continue;
          const key = `${sheet.name}!${ref}`;
          const value = computed(sheet.name, ref);
          if (memo.get(key) === UNSUPPORTED) continue;
          if (JSON.stringify(value) !== JSON.stringify(cell.value)) cacheUpdates.set(ref, value);
        }
        if (!touched.size && !cacheUpdates.size) continue;
        anyChange = true;
        const doc = await pkg.part(sheet.part);
        applySheetEdits(doc, sheet, touched, cacheUpdates, ref => {
          const value = computed(sheet.name, ref);
          return memo.get(`${sheet.name}!${ref}`) === UNSUPPORTED ? undefined : value;
        }, styleOnly);
        pkg.touch(sheet.part);
      }
      if (anyChange) {
        await markWorkbookForRecalc(pkg, book.workbookPart, formulasChanged);
        for (const list of charts.values()) {
          for (const chart of list) if (chart.type) await refreshChartCache(pkg, chart.part, getValue, sheetBounds);
        }
      }
      const out = await pkg.save();
      // The written file now holds computed values as cached results.
      for (const sheet of book.sheets) {
        for (const [ref, cell] of sheet.cells) {
          if (cell.formula === null || cell.locked) continue;
          const value = computed(sheet.name, ref);
          if (memo.get(`${sheet.name}!${ref}`) !== UNSUPPORTED) cell.value = value;
        }
      }
      originals = new Map();
      return out;
    },
  };
}
