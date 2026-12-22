// Spreadsheet cell styles: read basic formatting for display and append new cell formats
// (bold, italic, underline, fill, alignment) without touching existing style records.

import { NS, attr, kid, kids, make } from './xml.js';
import { formatNumber, isError } from './formula-functions.js';

/** @typedef {{ bold: boolean, italic: boolean, underline: boolean, fill: string, align: string, numFmt: string }} CellLook */
/** @typedef {{ bold?: boolean, italic?: boolean, underline?: boolean, fill?: string, align?: string }} FormatChange */

const BUILTIN_FORMATS = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%',
  14: 'yyyy-mm-dd', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 22: 'yyyy-mm-dd hh:mm',
};

function rgbOf(colorEl) {
  const rgb = attr(colorEl, 'rgb');
  if (!rgb) return '';
  return `#${rgb.length === 8 ? rgb.slice(2) : rgb}`.toUpperCase();
}

/**
 * @param {Document|null} doc styles.xml
 */
export function createStyleBook(doc) {
  const root = doc?.documentElement ?? null;
  const cellXfs = () => kid(root, NS.main, 'cellXfs');
  const fontsEl = () => kid(root, NS.main, 'fonts');
  const fillsEl = () => kid(root, NS.main, 'fills');
  const numFmtsEl = () => kid(root, NS.main, 'numFmts');
  /** @type {Map<number, CellLook>} */
  const lookCache = new Map();

  function numFmtCode(id) {
    if (BUILTIN_FORMATS[id]) return BUILTIN_FORMATS[id];
    const el = kids(numFmtsEl(), NS.main, 'numFmt').find(n => Number(attr(n, 'numFmtId')) === id);
    return attr(el, 'formatCode') || 'General';
  }

  /**
   * Display formatting for a style index.
   * @param {number} index
   * @returns {CellLook}
   */
  function look(index) {
    if (lookCache.has(index)) return lookCache.get(index);
    const xf = kids(cellXfs(), NS.main, 'xf')[index];
    const font = kids(fontsEl(), NS.main, 'font')[Number(attr(xf, 'fontId') || 0)];
    const fill = kids(fillsEl(), NS.main, 'fill')[Number(attr(xf, 'fillId') || 0)];
    const pattern = kid(fill, NS.main, 'patternFill');
    const solid = attr(pattern, 'patternType') === 'solid';
    const flag = name => {
      const el = kid(font, NS.main, name);
      return Boolean(el) && attr(el, 'val') !== '0' && attr(el, 'val') !== 'false' && attr(el, 'val') !== 'none';
    };
    const result = {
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

  function appendTo(container, el) {
    container.appendChild(el);
    container.setAttribute('count', String(kids(container, '*', '*').length));
    return kids(container, '*', '*').length - 1;
  }

  /**
   * Create (or reuse) a cell format derived from base with the given changes.
   * @param {number} base
   * @param {FormatChange} change
   * @returns {number} new style index
   */
  function derive(base, change) {
    if (!root || !cellXfs()) throw new Error('Workbook tidak memiliki tabel gaya yang dapat diubah.');
    const xfs = kids(cellXfs(), NS.main, 'xf');
    const baseXf = xfs[base] || xfs[0];
    const xf = /** @type {Element} */ (baseXf.cloneNode(true));
    const current = look(base);

    if (change.bold !== undefined || change.italic !== undefined || change.underline !== undefined) {
      const fonts = kids(fontsEl(), NS.main, 'font');
      const font = /** @type {Element} */ (fonts[Number(attr(baseXf, 'fontId') || 0)].cloneNode(true));
      for (const [key, tag] of [['bold', 'b'], ['italic', 'i'], ['underline', 'u']]) {
        if (change[key] === undefined) continue;
        for (const old of kids(font, NS.main, tag)) font.removeChild(old);
        if (change[key]) font.insertBefore(make(doc, NS.main, tag), font.firstChild);
      }
      xf.setAttribute('fontId', String(appendTo(fontsEl(), font)));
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
      xf.setAttribute('fillId', String(appendTo(fillsEl(), fill)));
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
    return appendTo(cellXfs(), xf);
  }

  return { look, derive, available: Boolean(root && cellXfs() && fontsEl() && fillsEl()) };
}

function excelSerialToDate(serial) {
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  return new Date(ms);
}

function isDateFormat(code) {
  const clean = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
  return /[dy]/i.test(clean) || /m{3,}/i.test(clean) || /h|s/i.test(clean);
}

/**
 * Format a computed cell value for display with basic number format support.
 * @param {any} value
 * @param {string} numFmt
 * @returns {string}
 */
export function formatCellValue(value, numFmt = 'General') {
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
