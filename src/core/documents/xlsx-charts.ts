// Spreadsheet chart discovery: read chart parts linked from sheet drawings, resolve series
// ranges against live cell values, and refresh chart caches on save.

import { NS, all, attr, find, kid, kids, make, clear } from './xml.js';
import { cellRef, expandRange, parseRange, splitSheetRef } from './cell-refs.js';
import type { FormulaScalar } from './formula-functions.js';
import type { SheetBounds } from './formula.js';
import type { OoxmlPackage } from './ooxml-package.js';

export type ChartType = 'bar' | 'column' | 'line' | 'pie' | 'doughnut' | 'area' | 'scatter';

export interface ChartSeries {
  name: string;
  nameRef: string | null;
  catRef: string | null;
  valRef: string | null;
  cats: string[];
  vals: (number | null)[];
}

export interface ChartInfo {
  part: string;
  type: ChartType | null;
  rawType: string;
  title: string;
  series: ChartSeries[];
  anchor: string;
}

export interface LiveChartSeries {
  name: string;
  cats: string[];
  vals: (number | null)[];
}

export type CellValueGetter = (sheet: string, ref: string) => FormulaScalar | undefined;
export type SheetBoundsGetter = (sheet: string) => SheetBounds | null;

const TYPE_MAP: Record<string, ChartType | null> = {
  barChart: null, bar3DChart: null, lineChart: 'line', line3DChart: 'line', pieChart: 'pie', pie3DChart: 'pie',
  doughnutChart: 'doughnut', areaChart: 'area', area3DChart: 'area', scatterChart: 'scatter',
};

function textOf(el: Element | null): string {
  return all(el, NS.a, 't').map(t => t.textContent ?? '').join('') || '';
}

function refIn(el: Element | null): string | null {
  return kid(kid(el, NS.c, 'numRef'), NS.c, 'f')?.textContent
    || kid(kid(el, NS.c, 'strRef'), NS.c, 'f')?.textContent
    || null;
}

function cachedPoints(el: Element | null): string[] {
  const cache = find(el, NS.c, 'numCache') || find(el, NS.c, 'strCache') || find(el, NS.c, 'strLit') || find(el, NS.c, 'numLit');
  const out: string[] = [];
  for (const pt of kids(cache, NS.c, 'pt')) out[Number(attr(pt, 'idx') || 0)] = kid(pt, NS.c, 'v')?.textContent ?? '';
  return out;
}

/** Find charts placed on a worksheet. */
export async function readSheetCharts(pkg: OoxmlPackage, sheetPart: string): Promise<ChartInfo[]> {
  const out: ChartInfo[] = [];
  for (const drawingRel of await pkg.relsOfType(sheetPart, 'drawing')) {
    const drawing = await pkg.part(drawingRel.path);
    if (!drawing) continue;
    const anchors = [
      ...kids(drawing.documentElement, NS.xdr, 'twoCellAnchor'),
      ...kids(drawing.documentElement, NS.xdr, 'oneCellAnchor'),
      ...kids(drawing.documentElement, NS.xdr, 'absoluteAnchor'),
    ];
    for (const anchor of anchors) {
      const chartRef = find(anchor, NS.c, 'chart');
      if (!chartRef) continue;
      const rId = attr(chartRef, 'r:id');
      if (!rId) continue;
      const rel = await pkg.relById(drawingRel.path, rId);
      if (!rel || rel.external) continue;
      const doc = await pkg.part(rel.path);
      if (!doc) continue;
      const from = kid(anchor, NS.xdr, 'from');
      const col = Number(kid(from, NS.xdr, 'col')?.textContent ?? -1);
      const row = Number(kid(from, NS.xdr, 'row')?.textContent ?? -1);
      out.push(parseChart(doc, rel.path, col >= 0 ? { col, row } : null));
    }
  }
  return out;
}

function parseChart(doc: Document, part: string, at: { col: number; row: number } | null): ChartInfo {
  const chart = find(doc, NS.c, 'chart');
  const plot = kid(chart, NS.c, 'plotArea');
  const typed = kids(plot, NS.c, '*').filter(el => el.localName.endsWith('Chart'));
  const first = typed[0] ?? null;
  const rawType = first?.localName || '';
  let type: ChartType | null = TYPE_MAP[rawType] ?? null;
  if (rawType === 'barChart' || rawType === 'bar3DChart') {
    type = attr(kid(first, NS.c, 'barDir'), 'val') === 'bar' ? 'bar' : 'column';
  }
  if (typed.length > 1) type = null; // Combo charts are preserved but not previewed.
  const series: ChartSeries[] = kids(first, NS.c, 'ser').map(ser => {
    const tx = kid(ser, NS.c, 'tx');
    const cat = kid(ser, NS.c, 'cat') || kid(ser, NS.c, 'xVal');
    const val = kid(ser, NS.c, 'val') || kid(ser, NS.c, 'yVal');
    return {
      name: textOf(tx) || kid(tx, NS.c, 'v')?.textContent || cachedPoints(tx)[0] || '',
      nameRef: refIn(tx),
      catRef: refIn(cat),
      valRef: refIn(val),
      cats: cachedPoints(cat).map(v => String(v ?? '')),
      vals: cachedPoints(val).map(v => (v === '' || v === undefined ? null : Number(v))),
    };
  });
  const titleEl = kid(chart, NS.c, 'title');
  const autoDeleted = attr(kid(chart, NS.c, 'autoTitleDeleted'), 'val') === '1';
  const title = textOf(titleEl) || (!autoDeleted && series.length === 1 ? series[0].name : '');
  return { part, type, rawType, title, series, anchor: at ? cellRef(at.col, at.row) : '' };
}

/** Resolve a series range reference into live values. */
export function resolveRefValues(
  ref: string | null,
  getValue: CellValueGetter,
  sheetBounds: SheetBoundsGetter | null = null,
): (FormulaScalar | undefined)[] | null {
  if (!ref) return null;
  const { sheet, ref: range } = splitSheetRef(ref.replace(/^\(|\)$/g, ''));
  if (!sheet || range.includes(',')) return null;
  const clean = range.replace(/\$/g, '');
  const r = parseRange(clean);
  if (!r) return null;
  const bounds = sheetBounds?.(sheet) ?? null;
  const size = (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1);
  if (bounds && size > 256) {
    const er2 = Math.min(r.r2, bounds.maxRow);
    const ec2 = Math.min(r.c2, bounds.maxCol);
    if (er2 < r.r1 || ec2 < r.c1) return [];
    const out: (FormulaScalar | undefined)[] = [];
    for (let row = r.r1; row <= er2; row += 1) {
      for (let col = r.c1; col <= ec2; col += 1) {
        out.push(getValue(sheet, cellRef(col, row)));
        if (out.length >= 5000) return out;
      }
    }
    return out;
  }
  const cells = expandRange(clean, 5000);
  return cells.length ? cells.map(cell => getValue(sheet, cell)) : null;
}

/** Live series data for rendering (falls back to cached points when refs are unresolved). */
export function liveSeries(
  chart: ChartInfo,
  getValue: CellValueGetter,
  sheetBounds: SheetBoundsGetter | null = null,
): LiveChartSeries[] {
  return chart.series.map(s => {
    const vals = resolveRefValues(s.valRef, getValue, sheetBounds);
    const cats = resolveRefValues(s.catRef, getValue, sheetBounds);
    const name = resolveRefValues(s.nameRef, getValue, sheetBounds)?.[0];
    return {
      name: name != null && name !== '' ? String(name) : s.name,
      cats: cats ? cats.map(v => (v == null ? '' : String(v))) : s.cats,
      vals: vals ? vals.map(v => (typeof v === 'number' ? v : null)) : s.vals,
    };
  });
}

function writeCache(refParent: Element, values: (string | number | null)[], numeric: boolean): boolean {
  const holder = kid(refParent, NS.c, numeric ? 'numRef' : 'strRef');
  if (!holder) return false;
  const doc = holder.ownerDocument;
  if (!doc) return false;
  let cache = kid(holder, NS.c, numeric ? 'numCache' : 'strCache');
  if (!cache) {
    cache = make(doc, NS.c, numeric ? 'numCache' : 'strCache');
    holder.appendChild(cache);
  }
  const formatCode = kid(cache, NS.c, 'formatCode');
  clear(cache);
  if (formatCode) cache.appendChild(formatCode);
  const count = make(doc, NS.c, 'ptCount');
  count.setAttribute('val', String(values.length));
  cache.appendChild(count);
  values.forEach((value, idx) => {
    if (value === null || value === undefined || value === '') return;
    const pt = make(doc, NS.c, 'pt');
    pt.setAttribute('idx', String(idx));
    const v = make(doc, NS.c, 'v');
    v.textContent = String(value);
    pt.appendChild(v);
    cache.appendChild(pt);
  });
  return true;
}

/**
 * Refresh numeric/string caches of every series in a chart part so other apps show
 * updated values even before recalculating.
 */
export async function refreshChartCache(
  pkg: OoxmlPackage,
  part: string,
  getValue: CellValueGetter,
  sheetBounds: SheetBoundsGetter | null = null,
): Promise<void> {
  const doc = await pkg.part(part);
  if (!doc) return;
  let changed = false;
  const tags: [string, boolean | null][] = [['val', true], ['yVal', true], ['xVal', null], ['cat', null], ['tx', false]];
  for (const ser of all(doc, NS.c, 'ser')) {
    for (const [tag, numeric] of tags) {
      const el = kid(ser, NS.c, tag);
      if (!el) continue;
      const values = resolveRefValues(refIn(el), getValue, sheetBounds);
      if (!values) continue;
      const isNum = numeric ?? Boolean(kid(el, NS.c, 'numRef'));
      const mapped = values.map(v => (isNum ? (typeof v === 'number' ? v : null) : (v == null ? '' : String(v))));
      changed = writeCache(el, mapped, isNum) || changed;
    }
  }
  if (changed) pkg.touch(part);
}
