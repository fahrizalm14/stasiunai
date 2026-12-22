// Editable CSV/TSV grid model. Sorting and filtering only change the view: edits always
// address source row indices, and saving writes rows in their original order.

import { createHistory } from './history.js';
import { parseDelimited, serializeDelimited } from './csv.js';

/**
 * @typedef {{ column: number, direction: 'asc'|'desc' } | null} GridSort
 */

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareCells(a, b) {
  const na = Number(a);
  const nb = Number(b);
  const aNum = a.trim() !== '' && Number.isFinite(na);
  const bNum = b.trim() !== '' && Number.isFinite(nb);
  if (aNum && bNum) return na - nb;
  if (a === '' && b !== '') return 1; // Empty cells sort last.
  if (b === '' && a !== '') return -1;
  return collator.compare(a, b);
}

/**
 * @param {string} text
 * @param {{ kind?: 'csv'|'tsv', onChange?: () => void, onViewChange?: () => void }} [opts]
 */
export function createGridModel(text, { kind = 'csv', onChange, onViewChange = onChange } = {}) {
  let doc = parseDelimited(text, { kind });
  // Literal TSV (no quoting) when quote-aware parsing cannot reproduce the file exactly.
  if (kind === 'tsv' && serializeDelimited(doc) !== text) {
    const literal = parseDelimited(text, { kind, quotes: false });
    if (serializeDelimited(literal) === text) doc = literal;
  }
  // False when saving would normalize quoting or mixed line endings even without edits.
  const exactRoundTrip = serializeDelimited(doc) === text;
  let hasHeader = doc.rows.length > 1;
  /** @type {GridSort} */
  let sort = null;
  let filter = '';
  /** @type {number[] | null} */
  let cachedView = null;
  /** @type {number | null} */
  let cachedCols = null;
  const invalidateData = () => { cachedView = null; cachedCols = null; };
  const invalidateView = () => { cachedView = null; };
  const history = createHistory({ onChange: () => { invalidateData(); onChange?.(); } });

  const columnCount = () => {
    if (cachedCols === null) cachedCols = doc.rows.reduce((max, row) => Math.max(max, row.length), 0);
    return cachedCols;
  };
  const cell = (row, col) => doc.rows[row]?.[col] ?? '';

  function writeCell(row, col, value) {
    const target = doc.rows[row];
    while (target.length <= col) {
      target.push('');
      doc.quoted[row].push(false);
    }
    target[col] = value;
  }

  return {
    history,
    get delimiter() { return doc.delimiter; },
    get literal() { return Boolean(doc.literal); },
    exactRoundTrip,
    get rowCount() { return doc.rows.length; },
    columnCount,
    cell,
    get hasHeader() { return hasHeader; },
    setHasHeader(next) { hasHeader = Boolean(next); invalidateView(); onViewChange?.(); },
    get sort() { return sort; },
    get filter() { return filter; },
    /** @param {GridSort} next */
    setSort(next) { sort = next; invalidateView(); onViewChange?.(); },
    /** @param {string} next */
    setFilter(next) { filter = String(next ?? ''); invalidateView(); onViewChange?.(); },

    /**
     * Source row indices in display order (header excluded), after filter and sort.
     * @returns {number[]}
     */
    viewRows() {
      if (cachedView) return cachedView;
      const start = hasHeader ? 1 : 0;
      const query = filter.trim().toLocaleLowerCase();
      const out = [];
      for (let r = start; r < doc.rows.length; r += 1) {
        if (!query || doc.rows[r].some(value => value.toLocaleLowerCase().includes(query))) out.push(r);
      }
      if (sort) {
        const { column, direction } = sort;
        const sign = direction === 'desc' ? -1 : 1;
        out.sort((a, b) => sign * compareCells(cell(a, column), cell(b, column)) || a - b);
      }
      cachedView = out;
      return out;
    },

    /**
     * Set a cell addressed by source row index.
     * @param {number} row
     * @param {number} col
     * @param {string} value
     * @returns {boolean} true when the value changed.
     */
    setCell(row, col, value) {
      if (!doc.rows[row] || col < 0) return false;
      const before = cell(row, col);
      const after = String(value ?? '');
      if (before === after) return false;
      if (doc.literal && (after.includes(doc.delimiter) || /[\r\n]/.test(after))) {
        throw new Error('File TSV ini tidak memakai tanda kutip, jadi tab dan baris baru tidak dapat dimasukkan ke sel.');
      }
      const hadLength = doc.rows[row].length;
      writeCell(row, col, after);
      history.push({
        label: 'cell',
        undo: () => {
          if (col < hadLength) doc.rows[row][col] = before;
          // Drop padding cells that the edit added to a short (ragged) row.
          doc.rows[row].length = hadLength;
          doc.quoted[row].length = doc.rows[row].length;
        },
        redo: () => writeCell(row, col, after),
      });
      return true;
    },

    /** Append an empty row (source order) and return its index. */
    addRow() {
      const width = Math.max(columnCount(), 1);
      const index = doc.rows.length;
      const apply = () => { doc.rows.push(Array(width).fill('')); doc.quoted.push(Array(width).fill(false)); };
      apply();
      history.push({ label: 'add-row', undo: () => { doc.rows.pop(); doc.quoted.pop(); }, redo: apply });
      return index;
    },

    /** @param {number} row Source row index. */
    deleteRow(row) {
      if (!doc.rows[row]) return false;
      const saved = doc.rows[row];
      const savedQuoted = doc.quoted[row];
      const apply = () => { doc.rows.splice(row, 1); doc.quoted.splice(row, 1); };
      apply();
      history.push({
        label: 'delete-row',
        undo: () => { doc.rows.splice(row, 0, saved); doc.quoted.splice(row, 0, savedQuoted); },
        redo: apply,
      });
      return true;
    },

    /** Append an empty column to every row (creates a first row when the grid is empty). */
    addColumn() {
      if (doc.rows.length === 0) {
        const applyFirst = () => { doc.rows.push(['']); doc.quoted.push([false]); };
        applyFirst();
        history.push({ label: 'add-column', undo: () => { doc.rows.pop(); doc.quoted.pop(); }, redo: applyFirst });
        return;
      }
      const width = columnCount();
      const lengths = doc.rows.map(row => row.length);
      const apply = () => doc.rows.forEach((row, r) => {
        while (row.length <= width) { row.push(''); doc.quoted[r].push(false); }
      });
      apply();
      history.push({
        label: 'add-column',
        undo: () => doc.rows.forEach((row, r) => { row.length = lengths[r]; doc.quoted[r].length = lengths[r]; }),
        redo: apply,
      });
    },

    /** Serialize in original source order with the original delimiter and line endings. */
    serialize: () => serializeDelimited(doc),
  };
}
