// Spreadsheet cell styles: read basic formatting for display and append new cell formats
// (bold, italic, underline, fill, alignment) without touching existing style records.

import { NS, attr, kid, kids, make } from './xml.js';
import { formatNumber, isError } from './formula-functions.js';
import type { FormulaScalar } from './formula-functions.js';

export interface CellLook {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  fill: string;
  align: string;
  numFmt: string;
}

export interface FormatChange {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  fill?: string;
  align?: string;
}

export interface StyleBook {
  look: (index: number) => CellLook;
  derive: (base: number, change: FormatChange) => number;
  available: boolean;
}

const BUILTIN_FORMATS: Record<number, string> = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%',
  14: 'yyyy-mm-dd', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 22: 'yyyy-mm-dd hh:mm',
};

function rgbOf(colorEl: Element | null): string {
  const rgb = attr(colorEl, 'rgb');
  if (!rgb) return '';
  return `#${rgb.length === 8 ? rgb.slice(2) : rgb}`.toUpperCase();
}

export function createStyleBook(doc: Document | null): StyleBook {
  const root = doc?.documentElement ?? null;
  const cellXfsEl = kid(root, NS.main, 'cellXfs');
  const fontsEl = kid(root, NS.main, 'fonts');
  const fillsEl = kid(root, NS.main, 'fills');
  const numFmtsEl = kid(root, NS.main, 'numFmts');
  const xfList = kids(cellXfsEl, NS.main, 'xf');
  const fontList = kids(fontsEl, NS.main, 'font');
  const fillList = kids(fillsEl, NS.main, 'fill');
  const numFmtMap = new Map<number, string>();
  for (const n of kids(numFmtsEl, NS.main, 'numFmt')) {
    numFmtMap.set(Number(attr(n, 'numFmtId')), attr(n, 'formatCode') || 'General');
  }
  const lookCache = new Map<number, CellLook>();
  const derivedCache = new Map<string, number>();

  function numFmtCode(id: number): string {
    return BUILTIN_FORMATS[id] || numFmtMap.get(id) || 'General';
  }

  /** Display formatting for a style index. */
  function look(index: number): CellLook {
    const cached = lookCache.get(index);
    if (cached) return cached;
    const xf = xfList[index] ?? null;
    const font = fontList[Number(attr(xf, 'fontId') || 0)] ?? null;
    const fill = fillList[Number(attr(xf, 'fillId') || 0)] ?? null;
    const pattern = kid(fill, NS.main, 'patternFill');
    const solid = attr(pattern, 'patternType') === 'solid';
    const flag = (name: string) => {
      const el = kid(font, NS.main, name);
      return Boolean(el) && attr(el, 'val') !== '0' && attr(el, 'val') !== 'false' && attr(el, 'val') !== 'none';
    };
    const result: CellLook = {
      bold: flag('b'),
      italic: flag('i'),
      underline: flag('u'),
      fill: solid ? rgbOf(kid(pattern, NS.main, 'fgColor')) : '',
      align: attr(kid(xf, NS.main, 'alignment'), 'horizontal') || '',
      numFmt: numFmtCode(Number(attr(xf, 'numFmtId') || 0)),
    };
    lookCache.set(index, result);
    return result;
  }

  function appendTo(container: Element, list: Element[], el: Element): number {
    container.appendChild(el);
    list.push(el);
    container.setAttribute('count', String(list.length));
    return list.length - 1;
  }

  /** Create (or reuse) a cell format derived from base with the given changes. */
  function derive(base: number, change: FormatChange): number {
    if (!doc || !root || !cellXfsEl || !fontsEl || !fillsEl) {
      throw new Error('Workbook tidak memiliki tabel gaya yang dapat diubah.');
    }
    const cacheKey = `${base}|${change.bold ?? ''}|${change.italic ?? ''}|${change.underline ?? ''}|${change.fill ?? ''}|${change.align ?? ''}`;
    const cached = derivedCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const baseXf = xfList[base] || xfList[0] || make(doc, NS.main, 'xf');
    const xf = baseXf.cloneNode(true) as Element;
    const current = look(base);

    if (change.bold !== undefined || change.italic !== undefined || change.underline !== undefined) {
      const baseFont = fontList[Number(attr(baseXf, 'fontId') || 0)] || fontList[0] || make(doc, NS.main, 'font');
      const font = baseFont.cloneNode(true) as Element;
      const flags: ['bold' | 'italic' | 'underline', string][] = [['bold', 'b'], ['italic', 'i'], ['underline', 'u']];
      for (const [key, tag] of flags) {
        if (change[key] === undefined) continue;
        for (const old of kids(font, NS.main, tag)) font.removeChild(old);
        if (change[key]) font.insertBefore(make(doc, NS.main, tag), font.firstChild);
      }
      xf.setAttribute('fontId', String(appendTo(fontsEl, fontList, font)));
      xf.setAttribute('applyFont', '1');
    }
    if (change.fill !== undefined && change.fill !== current.fill) {
      const fill = make(doc, NS.main, 'fill');
      const pattern = make(doc, NS.main, 'patternFill');
      if (change.fill) {
        pattern.setAttribute('patternType', 'solid');
        const fg = make(doc, NS.main, 'fgColor');
        fg.setAttribute('rgb', `FF${change.fill.replace('#', '').toUpperCase()}`);
        const bg = make(doc, NS.main, 'bgColor');
        bg.setAttribute('indexed', '64');
        pattern.appendChild(fg);
        pattern.appendChild(bg);
      } else {
        pattern.setAttribute('patternType', 'none');
      }
      fill.appendChild(pattern);
      xf.setAttribute('fillId', String(appendTo(fillsEl, fillList, fill)));
      xf.setAttribute('applyFill', '1');
    }
    if (change.align !== undefined) {
      let alignment = kid(xf, NS.main, 'alignment');
      if (!alignment) {
        alignment = make(doc, NS.main, 'alignment');
        xf.insertBefore(alignment, xf.firstChild);
      }
      if (change.align) alignment.setAttribute('horizontal', change.align);
      else alignment.removeAttribute('horizontal');
      xf.setAttribute('applyAlignment', '1');
    }
    const created = appendTo(cellXfsEl, xfList, xf);
    derivedCache.set(cacheKey, created);
    return created;
  }

  return { look, derive, available: Boolean(root && cellXfsEl && fontsEl && fillsEl) };
}

function excelSerialToDate(serial: number): Date {
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  return new Date(ms);
}

function isDateFormat(code: string): boolean {
  const clean = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
  return /[dy]/i.test(clean) || /m{3,}/i.test(clean) || /h|s/i.test(clean);
}

/** Format a computed cell value for display with basic number format support. */
export function formatCellValue(value: FormulaScalar | undefined, numFmt = 'General'): string {
  if (value === null || value === undefined) return '';
  if (isError(value)) return value.error;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value !== 'number') return String(value);
  const code = String(numFmt || 'General').split(';')[0];
  if (code === 'General' || code === '@') return formatNumber(value);
  if (code.includes('%')) {
    const decimals = (/0\.(0+)%/.exec(code)?.[1] || '').length;
    return `${(value * 100).toFixed(decimals)}%`;
  }
  if (isDateFormat(code)) {
    const d = excelSerialToDate(value);
    if (Number.isNaN(d.getTime())) return formatNumber(value);
    const iso = d.toISOString();
    return /h/i.test(code) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
  }
  const decimals = (/0\.(0+)/.exec(code)?.[1] || '').length;
  const grouped = code.includes(',');
  return value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals, useGrouping: grouped });
}
