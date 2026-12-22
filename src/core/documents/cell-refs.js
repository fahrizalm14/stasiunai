// A1-style cell reference helpers shared by the spreadsheet model, formulas, and charts.

/**
 * Column letters for a 0-based index (0 → A, 26 → AA).
 * @param {number} index
 * @returns {string}
 */
export function columnName(index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * 0-based column index for letters (A → 0).
 * @param {string} letters
 * @returns {number}
 */
export function columnIndex(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Parse 'B3' or '$B$3' into 0-based coordinates.
 * @param {string} ref
 * @returns {{ col: number, row: number } | null}
 */
export function parseCellRef(ref) {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(String(ref ?? '').trim());
  if (!m) return null;
  const row = Number(m[2]) - 1;
  if (row < 0) return null;
  return { col: columnIndex(m[1]), row };
}

/** @returns {string} */
export function cellRef(col, row) {
  return `${columnName(col)}${row + 1}`;
}

/**
 * Split an optional sheet prefix: "'My Sheet'!A1:B2" → { sheet: 'My Sheet', ref: 'A1:B2' }.
 * @param {string} text
 * @returns {{ sheet: string|null, ref: string }}
 */
export function splitSheetRef(text) {
  const s = String(text ?? '').trim();
  const bang = s.lastIndexOf('!');
  if (bang === -1) return { sheet: null, ref: s };
  let sheet = s.slice(0, bang);
  if (sheet.startsWith("'") && sheet.endsWith("'")) sheet = sheet.slice(1, -1).replace(/''/g, "'");
  return { sheet, ref: s.slice(bang + 1) };
}

/**
 * Parse a range like 'A1:B3' (or a single cell) into normalized bounds.
 * @param {string} ref
 * @returns {{ c1: number, r1: number, c2: number, r2: number } | null}
 */
export function parseRange(ref) {
  const [a, b = a] = String(ref ?? '').split(':');
  const p = parseCellRef(a);
  const q = parseCellRef(b);
  if (!p || !q) return null;
  return {
    c1: Math.min(p.col, q.col), r1: Math.min(p.row, q.row),
    c2: Math.max(p.col, q.col), r2: Math.max(p.row, q.row),
  };
}

/**
 * List cell refs of a range in row-major order.
 * @param {string} ref
 * @param {number} [cap=100000]
 * @returns {string[]}
 */
export function expandRange(ref, cap = 100000) {
  const r = parseRange(ref);
  if (!r) return [];
  const out = [];
  for (let row = r.r1; row <= r.r2; row += 1) {
    for (let col = r.c1; col <= r.c2; col += 1) {
      out.push(cellRef(col, row));
      if (out.length >= cap) return out;
    }
  }
  return out;
}

/** Quote a sheet name for use in a formula when needed. */
export function quoteSheet(name) {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}
