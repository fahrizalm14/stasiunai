// A1-style cell reference helpers shared by the spreadsheet model, formulas, and charts.

export interface CellCoords {
  col: number;
  row: number;
}

export interface CellRange {
  c1: number;
  r1: number;
  c2: number;
  r2: number;
}

/** Column letters for a 0-based index (0 → A, 26 → AA). */
export function columnName(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** 0-based column index for letters (A → 0). */
export function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Parse 'B3' or '$B$3' into 0-based coordinates. */
export function parseCellRef(ref: string): CellCoords | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(String(ref ?? '').trim());
  if (!m) return null;
  const row = Number(m[2]) - 1;
  if (row < 0) return null;
  return { col: columnIndex(m[1]), row };
}

export function cellRef(col: number, row: number): string {
  return `${columnName(col)}${row + 1}`;
}

/** Split an optional sheet prefix: "'My Sheet'!A1:B2" → { sheet: 'My Sheet', ref: 'A1:B2' }. */
export function splitSheetRef(text: string): { sheet: string | null; ref: string } {
  const s = String(text ?? '').trim();
  const bang = s.lastIndexOf('!');
  if (bang === -1) return { sheet: null, ref: s };
  let sheet = s.slice(0, bang);
  if (sheet.startsWith("'") && sheet.endsWith("'")) sheet = sheet.slice(1, -1).replace(/''/g, "'");
  return { sheet, ref: s.slice(bang + 1) };
}

/** Parse a range like 'A1:B3' (or a single cell) into normalized bounds. */
export function parseRange(ref: string): CellRange | null {
  const [a, b = a] = String(ref ?? '').split(':');
  const p = parseCellRef(a);
  const q = parseCellRef(b);
  if (!p || !q) return null;
  return {
    c1: Math.min(p.col, q.col), r1: Math.min(p.row, q.row),
    c2: Math.max(p.col, q.col), r2: Math.max(p.row, q.row),
  };
}

/** List cell refs of a range in row-major order. */
export function expandRange(ref: string, cap = 100000): string[] {
  const r = parseRange(ref);
  if (!r) return [];
  const out: string[] = [];
  for (let row = r.r1; row <= r.r2; row += 1) {
    for (let col = r.c1; col <= r.c2; col += 1) {
      out.push(cellRef(col, row));
      if (out.length >= cap) return out;
    }
  }
  return out;
}

/** Quote a sheet name for use in a formula when needed. */
export function quoteSheet(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}
