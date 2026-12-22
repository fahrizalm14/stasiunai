// Read an .xlsx workbook package into sheets and cell records.

import { NS, all, attr, kid, kids } from './xml.js';
import { parseCellRef, parseRange } from './cell-refs.js';
import { shiftFormula } from './formula.js';

/**
 * @typedef {{
 *   type: 'n'|'s'|'b'|'e'|'blank',
 *   value: number|string|boolean|{error: string}|null,
 *   formula: string|null,
 *   style: number,
 *   shared: { si: string, master: boolean } | null,
 *   locked: string,
 * }} CellRecord
 * @typedef {{ name: string, part: string, kind: 'worksheet'|'chartsheet'|'other', state: string, cells: Map<string, CellRecord>, tableHeaders: Set<string> }} SheetRecord
 */

const STRICT_NS = 'http://purl.oclc.org/ooxml/spreadsheetml/main';

function stringItemText(si) {
  // Rich text runs (<r><t>) and plain <t>; phonetic runs (<rPh>) are not part of the value.
  const direct = kid(si, NS.main, 't');
  if (direct) return direct.textContent;
  return kids(si, NS.main, 'r').map(r => kid(r, NS.main, 't')?.textContent ?? '').join('');
}

/**
 * @param {any} pkg opened package
 * @returns {Promise<{ workbookPart: string, sheets: SheetRecord[], strings: string[], stylesPart: string|null, warnings: string[] }>}
 */
export async function readWorkbook(pkg) {
  const rootRels = await pkg.rels('');
  const wbRel = rootRels.find(rel => rel.type.endsWith('/officeDocument'));
  const workbookPart = wbRel?.path || 'xl/workbook.xml';
  const wb = await pkg.part(workbookPart);
  if (!wb) throw new Error('Workbook tidak ditemukan di dalam file.');
  if (wb.documentElement.namespaceURI === STRICT_NS) {
    throw new Error('Format Strict Open XML belum didukung editor. Simpan ulang sebagai .xlsx standar di Excel.');
  }
  const warnings = [];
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

  const sheets = [];
  for (const el of all(wb, NS.main, 'sheet')) {
    const rel = wbRels.find(item => item.id === attr(el, 'r:id'));
    const kind = rel?.type.endsWith('/worksheet') ? 'worksheet' : rel?.type.endsWith('/chartsheet') ? 'chartsheet' : 'other';
    const sheet = { name: attr(el, 'name') || 'Sheet', part: rel?.path || '', kind, state: attr(el, 'state') || 'visible', cells: new Map(), tableHeaders: new Set() };
    if (kind === 'worksheet' && rel) await readSheetCells(pkg, sheet, strings);
    sheets.push(sheet);
  }
  return { workbookPart, sheets, strings, stylesPart: stylesRel?.path || null, warnings };
}

/**
 * @param {any} pkg
 * @param {SheetRecord} sheet
 * @param {string[]} strings
 */
async function readSheetCells(pkg, sheet, strings) {
  const doc = await pkg.part(sheet.part);
  if (!doc) return;
  /** @type {Map<string, { ref: string, text: string }>} */
  const sharedMasters = new Map();
  const pendingShared = [];
  for (const c of all(doc, NS.main, 'c')) {
    const ref = attr(c, 'r');
    if (!ref || !parseCellRef(ref)) continue;
    const t = attr(c, 't') || 'n';
    const vText = kid(c, NS.main, 'v')?.textContent ?? null;
    const f = kid(c, NS.main, 'f');
    /** @type {CellRecord} */
    const cell = { type: 'blank', value: null, formula: null, style: Number(attr(c, 's') || 0), shared: null, locked: '' };
    if (t === 's' && vText !== null) { cell.type = 's'; cell.value = strings[Number(vText)] ?? ''; }
    else if (t === 'inlineStr') { cell.type = 's'; cell.value = all(c, NS.main, 't').map(n => n.textContent).join(''); }
    else if (t === 'str') { cell.type = 's'; cell.value = vText ?? ''; }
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
  for (const [ref, cell] of pendingShared) {
    const master = sharedMasters.get(cell.shared.si);
    if (!master) { cell.locked = 'Formula bersama sel ini tidak dapat dibaca.'; continue; }
    const from = parseCellRef(master.ref);
    const to = parseCellRef(ref);
    try { cell.formula = shiftFormula(master.text, to.col - from.col, to.row - from.row); }
    catch { cell.locked = 'Formula bersama sel ini tidak dapat dibaca.'; }
  }
  // Table header cells define column names; editing them here would desync the table part.
  for (const rel of await pkg.relsOfType(sheet.part, 'table')) {
    const table = await pkg.part(rel.path);
    const range = parseRange(attr(table?.documentElement, 'ref') || '');
    if (!range || attr(table.documentElement, 'headerRowCount') === '0') continue;
    for (let col = range.c1; col <= range.c2; col += 1) {
      sheet.tableHeaders.add(`${col}:${range.r1}`);
    }
  }
}

/** Return true when a cell is a table header (see readSheetCells). */
export function isTableHeader(sheet, col, row) {
  return sheet.tableHeaders.has(`${col}:${row}`);
}
