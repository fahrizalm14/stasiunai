// Read an .xlsx workbook package into sheets and cell records.

import { NS, all, attr, kid, kids } from './xml.js';
import { cellRef, parseCellRef, parseRange } from './cell-refs.js';
import { shiftFormula } from './formula.js';
import type { FormulaScalar } from './formula-functions.js';
import type { OoxmlPackage } from './ooxml-package.js';

export type CellType = 'n' | 's' | 'b' | 'e' | 'blank';

export interface CellSharedInfo {
  si: string;
  master: boolean;
}

export interface CellRecord {
  type: CellType;
  value: FormulaScalar;
  formula: string | null;
  style: number;
  shared: CellSharedInfo | null;
  locked: string;
}

export type SheetKind = 'worksheet' | 'chartsheet' | 'other';

export interface SheetRecord {
  name: string;
  part: string;
  kind: SheetKind;
  state: string;
  cells: Map<string, CellRecord>;
  tableHeaders: Set<string>;
}

export interface WorkbookData {
  workbookPart: string;
  sheets: SheetRecord[];
  strings: string[];
  stylesPart: string | null;
  warnings: string[];
}

const STRICT_NS = 'http://purl.oclc.org/ooxml/spreadsheetml/main';

function stringItemText(si: Element): string {
  // Rich text runs (<r><t>) and plain <t>; phonetic runs (<rPh>) are not part of the value.
  const direct = kid(si, NS.main, 't');
  if (direct) return direct.textContent ?? '';
  return kids(si, NS.main, 'r').map(r => kid(r, NS.main, 't')?.textContent ?? '').join('');
}

export async function readWorkbook(pkg: OoxmlPackage): Promise<WorkbookData> {
  const rootRels = await pkg.rels('');
  const wbRel = rootRels.find(rel => rel.type.endsWith('/officeDocument'));
  const workbookPart = wbRel?.path || 'xl/workbook.xml';
  const wb = await pkg.part(workbookPart);
  if (!wb) throw new Error('Workbook tidak ditemukan di dalam file.');
  if (wb.documentElement.namespaceURI === STRICT_NS) {
    throw new Error('Format Strict Open XML belum didukung editor. Simpan ulang sebagai .xlsx standar di Excel.');
  }
  const warnings: string[] = [];
  const wbRels = await pkg.rels(workbookPart);
  const sstRel = wbRels.find(rel => rel.type.endsWith('/sharedStrings'));
  const stylesRel = wbRels.find(rel => rel.type.endsWith('/styles'));
  const sst = sstRel ? await pkg.part(sstRel.path) : null;
  const strings = sst ? kids(sst.documentElement, NS.main, 'si').map(stringItemText) : [];
  if (wbRels.some(rel => rel.type.endsWith('/externalLink'))) {
    warnings.push('Workbook berisi tautan eksternal. Tautan tidak diambil; nilai memakai cache di file.');
  }
  if (pkg.names().some(name => /vbaProject\.bin$/i.test(name))) {
    warnings.push('Workbook berisi macro. Macro tidak dijalankan dan tetap dipertahankan.');
  }

  const sheets: SheetRecord[] = [];
  for (const el of all(wb, NS.main, 'sheet')) {
    const rel = wbRels.find(item => item.id === attr(el, 'r:id'));
    const kind: SheetKind = rel?.type.endsWith('/worksheet')
      ? 'worksheet'
      : rel?.type.endsWith('/chartsheet')
        ? 'chartsheet'
        : 'other';
    const sheet: SheetRecord = {
      name: attr(el, 'name') || 'Sheet',
      part: rel?.path || '',
      kind,
      state: attr(el, 'state') || 'visible',
      cells: new Map(),
      tableHeaders: new Set(),
    };
    if (kind === 'worksheet' && rel) await readSheetCells(pkg, sheet, strings);
    sheets.push(sheet);
  }
  return { workbookPart, sheets, strings, stylesPart: stylesRel?.path || null, warnings };
}

async function readSheetCells(pkg: OoxmlPackage, sheet: SheetRecord, strings: string[]): Promise<void> {
  const doc = await pkg.part(sheet.part);
  if (!doc) return;
  const sharedMasters = new Map<string, { ref: string; text: string }>();
  const pendingShared: [string, CellRecord][] = [];
  const sheetData = all(doc, NS.main, 'sheetData')[0];
  let nextRow = 0;
  for (const rowEl of kids(sheetData, NS.main, 'row')) {
    const rAttr = attr(rowEl, 'r');
    const rowIndex = rAttr && Number(rAttr) > 0 ? Number(rAttr) - 1 : nextRow;
    nextRow = rowIndex + 1;
    let nextCol = 0;
    for (const c of kids(rowEl, NS.main, 'c')) {
      const rawRef = attr(c, 'r');
      const parsed = rawRef ? parseCellRef(rawRef) : null;
      const colIndex = parsed ? parsed.col : nextCol;
      const cellRow = parsed ? parsed.row : rowIndex;
      const ref = cellRef(colIndex, cellRow);
      nextCol = colIndex + 1;
      const t = attr(c, 't') || 'n';
      const vText = kid(c, NS.main, 'v')?.textContent ?? null;
      const f = kid(c, NS.main, 'f');
      const cell: CellRecord = { type: 'blank', value: null, formula: null, style: Number(attr(c, 's') || 0), shared: null, locked: '' };
      if (t === 's' && vText !== null) { cell.type = 's'; cell.value = strings[Number(vText)] ?? ''; }
      else if (t === 'inlineStr') { cell.type = 's'; cell.value = all(c, NS.main, 't').map(n => n.textContent ?? '').join(''); }
      else if (t === 'str' || t === 'd') { cell.type = 's'; cell.value = vText ?? ''; }
      else if (t === 'b') { cell.type = 'b'; cell.value = vText === '1'; }
      else if (t === 'e') { cell.type = 'e'; cell.value = { error: vText || '#VALUE!' }; }
      else if (vText !== null && vText !== '') { cell.type = 'n'; cell.value = Number(vText); }
      if (f) {
        const ft = attr(f, 't') || 'normal';
        if (ft === 'array' || ft === 'dataTable') {
          cell.formula = f.textContent || '';
          cell.locked = 'Sel ini bagian dari formula array atau tabel data. Sunting di aplikasi spreadsheet.';
        } else if (ft === 'shared') {
          const si = attr(f, 'si') || '';
          if (f.textContent) {
            sharedMasters.set(si, { ref, text: f.textContent });
            cell.formula = f.textContent;
            cell.shared = { si, master: true };
          } else {
            cell.shared = { si, master: false };
            pendingShared.push([ref, cell]);
          }
        } else {
          cell.formula = f.textContent || '';
        }
      }
      sheet.cells.set(ref, cell);
    }
  }
  for (const [ref, cell] of pendingShared) {
    const master = cell.shared ? sharedMasters.get(cell.shared.si) : undefined;
    if (!master) { cell.locked = 'Formula bersama sel ini tidak dapat dibaca.'; continue; }
    const from = parseCellRef(master.ref);
    const to = parseCellRef(ref);
    if (!from || !to) { cell.locked = 'Formula bersama sel ini tidak dapat dibaca.'; continue; }
    try { cell.formula = shiftFormula(master.text, to.col - from.col, to.row - from.row); }
    catch { cell.locked = 'Formula bersama sel ini tidak dapat dibaca.'; }
  }
  // Table header cells define column names; editing them here would desync the table part.
  for (const rel of await pkg.relsOfType(sheet.part, 'table')) {
    const table = await pkg.part(rel.path);
    if (!table) continue;
    const range = parseRange(attr(table.documentElement, 'ref') || '');
    if (!range || attr(table.documentElement, 'headerRowCount') === '0') continue;
    for (let col = range.c1; col <= range.c2; col += 1) {
      sheet.tableHeaders.add(`${col}:${range.r1}`);
    }
  }
}

/** Return true when a cell is a table header (see readSheetCells). */
export function isTableHeader(sheet: SheetRecord, col: number, row: number): boolean {
  return sheet.tableHeaders.has(`${col}:${row}`);
}
