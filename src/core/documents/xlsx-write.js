// Write edited cells back into worksheet XML. Only touched cells (and cached results of
// formulas whose value changed) are rewritten; everything else stays byte-identical.

import { NS, all, attr, detach, kid, kids, make } from './xml.js';
import { cellRef, parseCellRef } from './cell-refs.js';
import { isError } from './formula-functions.js';

/** @typedef {import('./xlsx-read.js').CellRecord} CellRecord */

function findOrCreateRow(doc, sheetData, rowNum) {
  const rows = kids(sheetData, NS.main, 'row');
  for (const row of rows) {
    const r = Number(attr(row, 'r'));
    if (r === rowNum) return row;
    if (r > rowNum) {
      const el = make(doc, NS.main, 'row');
      el.setAttribute('r', String(rowNum));
      sheetData.insertBefore(el, row);
      return el;
    }
  }
  const el = make(doc, NS.main, 'row');
  el.setAttribute('r', String(rowNum));
  sheetData.appendChild(el);
  return el;
}

function findOrCreateCell(doc, row, ref) {
  const target = parseCellRef(ref);
  row.removeAttribute('spans'); // Optional hint that would no longer match the row's cells.
  for (const c of kids(row, NS.main, 'c')) {
    const p = parseCellRef(attr(c, 'r') || '');
    if (!p) continue;
    if (p.col === target.col) return c;
    if (p.col > target.col) {
      const el = make(doc, NS.main, 'c');
      el.setAttribute('r', ref);
      row.insertBefore(el, c);
      return el;
    }
  }
  const el = make(doc, NS.main, 'c');
  el.setAttribute('r', ref);
  row.appendChild(el);
  return el;
}

/** Map a computed value to cell type attribute + <v> text. */
function valueParts(value) {
  if (value === null || value === undefined) return null;
  if (isError(value)) return { t: 'e', v: value.error };
  if (typeof value === 'boolean') return { t: 'b', v: value ? '1' : '0' };
  if (typeof value === 'number') return Number.isFinite(value) ? { t: '', v: String(value) } : { t: 'e', v: '#NUM!' };
  return { t: 'str', v: String(value) };
}

/**
 * Rewrite one cell element from its record.
 * @param {Document} doc
 * @param {Element} c
 * @param {CellRecord} cell
 * @param {any} computed formula result (undefined when unsupported → no cached value)
 */
function writeCellElement(doc, c, cell, computed) {
  for (const child of [...kids(c, NS.main, 'f'), ...kids(c, NS.main, 'v'), ...kids(c, NS.main, 'is')]) detach(child);
  c.removeAttribute('t');
  if (cell.style) c.setAttribute('s', String(cell.style));
  else c.removeAttribute('s');
  const before = c.firstChild; // Keep extLst (if any) last.
  if (cell.formula !== null) {
    const f = make(doc, NS.main, 'f');
    f.textContent = cell.formula;
    c.insertBefore(f, before);
    const parts = computed === undefined ? null : valueParts(computed);
    if (parts) {
      if (parts.t) c.setAttribute('t', parts.t);
      const v = make(doc, NS.main, 'v');
      v.textContent = parts.v;
      c.insertBefore(v, before);
    }
    return;
  }
  if (cell.type === 's') {
    c.setAttribute('t', 'inlineStr');
    const is = make(doc, NS.main, 'is');
    const t = make(doc, NS.main, 't');
    t.setAttribute('xml:space', 'preserve');
    t.textContent = String(cell.value ?? '');
    is.appendChild(t);
    c.insertBefore(is, before);
    return;
  }
  const parts = valueParts(cell.value);
  if (!parts) return;
  if (parts.t) c.setAttribute('t', parts.t === 'str' ? 'inlineStr' : parts.t);
  const v = make(doc, NS.main, 'v');
  v.textContent = parts.v;
  c.insertBefore(v, before);
}

/**
 * Update only the cached <v> of an untouched formula cell.
 * @param {Element} c
 * @param {any} computed
 */
function writeCachedValue(doc, c, computed) {
  const parts = valueParts(computed);
  for (const v of kids(c, NS.main, 'v')) detach(v);
  c.removeAttribute('t');
  if (!parts) return;
  if (parts.t) c.setAttribute('t', parts.t);
  const v = make(doc, NS.main, 'v');
  v.textContent = parts.v;
  const f = kid(c, NS.main, 'f');
  c.insertBefore(v, f ? f.nextSibling : c.firstChild);
}

/**
 * Apply edits to a worksheet document.
 * @param {Document} doc worksheet XML
 * @param {{ cells: Map<string, CellRecord> }} sheet
 * @param {Set<string>} touched refs edited by the user
 * @param {Map<string, any>} cacheUpdates refs of untouched formula cells → new computed value
 * @param {(ref: string) => any} computedFor computed value for a touched formula cell (undefined = unsupported)
 * @param {Set<string>} [styleOnly] touched refs whose content is unchanged (only the style index differs)
 */
export function applySheetEdits(doc, sheet, touched, cacheUpdates, computedFor, styleOnly = new Set()) {
  const sheetData = all(doc, NS.main, 'sheetData')[0];
  if (!sheetData) throw new Error('Worksheet tidak memiliki data sel.');
  const byRef = new Map(all(sheetData, NS.main, 'c').map(c => [attr(c, 'r'), c]));

  // A touched shared-formula master would orphan its dependents: give them explicit formulas.
  const brokenGroups = new Set();
  for (const ref of touched) {
    const el = byRef.get(ref);
    const f = el && kid(el, NS.main, 'f');
    if (f && attr(f, 't') === 'shared') brokenGroups.add(attr(f, 'si'));
  }
  if (brokenGroups.size) {
    for (const [ref, el] of byRef) {
      const f = kid(el, NS.main, 'f');
      if (!f || attr(f, 't') !== 'shared' || !brokenGroups.has(attr(f, 'si'))) continue;
      const formula = sheet.cells.get(ref)?.formula;
      if (formula == null) continue;
      for (const a of ['t', 'si', 'ref']) f.removeAttribute(a);
      f.textContent = formula;
    }
  }

  for (const ref of touched) {
    const cell = sheet.cells.get(ref);
    const p = parseCellRef(ref);
    const existing = byRef.get(ref);
    if (!cell || (cell.formula === null && cell.type === 'blank' && !cell.style)) {
      if (existing) detach(existing);
      continue;
    }
    if (existing && styleOnly.has(ref)) {
      if (cell.style) existing.setAttribute('s', String(cell.style));
      else existing.removeAttribute('s');
      continue;
    }
    const row = existing?.parentNode || findOrCreateRow(doc, sheetData, p.row + 1);
    const c = existing || findOrCreateCell(doc, row, ref);
    writeCellElement(doc, c, cell, cell.formula !== null ? computedFor(ref) : undefined);
  }
  for (const [ref, value] of cacheUpdates) {
    if (touched.has(ref)) continue;
    const el = byRef.get(ref);
    if (el && kid(el, NS.main, 'f')) writeCachedValue(doc, el, value);
  }
  updateDimension(doc, sheet);
}

function updateDimension(doc, sheet) {
  const dim = all(doc, NS.main, 'dimension')[0];
  if (!dim) return;
  let c1 = Infinity; let r1 = Infinity; let c2 = 0; let r2 = 0;
  for (const ref of sheet.cells.keys()) {
    const p = parseCellRef(ref);
    if (!p) continue;
    c1 = Math.min(c1, p.col); r1 = Math.min(r1, p.row); c2 = Math.max(c2, p.col); r2 = Math.max(r2, p.row);
  }
  if (c1 === Infinity) return;
  const a = cellRef(c1, r1);
  const b = cellRef(c2, r2);
  dim.setAttribute('ref', a === b ? a : `${a}:${b}`);
}

/**
 * Ask spreadsheet apps to recalculate on open, and drop the calc chain when formulas
 * were added or removed (a stale chain makes Excel offer to repair the file).
 * @param {any} pkg
 * @param {string} workbookPart
 * @param {boolean} formulasChanged
 */
export async function markWorkbookForRecalc(pkg, workbookPart, formulasChanged) {
  const wb = await pkg.part(workbookPart);
  let calcPr = all(wb, NS.main, 'calcPr')[0];
  if (!calcPr) {
    calcPr = make(wb, NS.main, 'calcPr');
    const anchor = ['oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr', 'smartTagTypes', 'webPublishing', 'fileRecoveryPr', 'webPublishObjects', 'extLst']
      .map(name => kid(wb.documentElement, NS.main, name)).find(Boolean);
    wb.documentElement.insertBefore(calcPr, anchor || null);
  }
  calcPr.setAttribute('fullCalcOnLoad', '1');
  pkg.touch(workbookPart);
  if (!formulasChanged) return;
  const rels = await pkg.rels(workbookPart);
  const chainRel = rels.find(rel => rel.type.endsWith('/calcChain'));
  if (!chainRel) return;
  const relsDoc = await pkg.part(workbookPart.replace(/([^/]+)$/, '_rels/$1.rels'));
  for (const el of kids(relsDoc.documentElement, NS.pkgRel, 'Relationship')) {
    if (attr(el, 'Id') === chainRel.id) detach(el);
  }
  pkg.touch(workbookPart.replace(/([^/]+)$/, '_rels/$1.rels'));
  const ct = await pkg.part('[Content_Types].xml');
  for (const el of kids(ct.documentElement, NS.ct, 'Override')) {
    if (attr(el, 'PartName') === `/${chainRel.path}`) detach(el);
  }
  pkg.touch('[Content_Types].xml');
  pkg.removePart(chainRel.path);
}
