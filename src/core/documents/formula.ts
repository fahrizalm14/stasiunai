// Small spreadsheet formula engine: tokenizer, parser, evaluator for common functions.
// Unsupported functions raise FormulaUnsupported so callers keep the file's cached value.

import { cellRef, columnIndex, expandRange, parseCellRef, parseRange, splitSheetRef } from './cell-refs.js';
import { FUNCTIONS, FormulaUnsupported, isError, isRangeValue, toNumber, toText, err } from './formula-functions.js';
import type { FormulaError, FormulaNode, FormulaRangeValue, FormulaScalar, FormulaValue } from './formula-functions.js';

export { FormulaUnsupported, isError } from './formula-functions.js';
export type { FormulaError, FormulaNode, FormulaRangeValue, FormulaScalar, FormulaValue };

const SHEET_PREFIX_SRC = `(?:(?:'(?:[^']|'')+'|[A-Za-z_][A-Za-z0-9_.]*)!)?`;
const REF_RE = new RegExp(`^${SHEET_PREFIX_SRC}(?:\\$?[A-Za-z]{1,3}\\$?\\d{1,7}(?::\\$?[A-Za-z]{1,3}\\$?\\d{1,7})?|\\$?[A-Za-z]{1,3}:\\$?[A-Za-z]{1,3}|\\$?\\d{1,7}:\\$?\\d{1,7})`);
const NUM_RE = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
const ERR_RE = /^#(?:DIV\/0!|N\/A|NAME\?|NULL!|NUM!|REF!|VALUE!)/;

export type TokenType = 'num' | 'str' | 'ref' | 'name' | 'op' | '(' | ')' | ',' | 'bool' | 'err';

export interface Token {
  t: TokenType;
  v: string;
  pos: number;
}

export interface SheetBounds {
  maxRow: number;
  maxCol: number;
}

export interface FormulaContext {
  sheet: string;
  getValue: (sheet: string, ref: string) => FormulaScalar | undefined;
  sheetBounds?: (sheet: string) => SheetBounds | null;
}

/** @param src formula text without the leading '=' */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const rest = src.slice(i);
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '"') {
      let j = i + 1;
      let s = '';
      while (j < src.length) {
        if (src[j] === '"' && src[j + 1] === '"') { s += '"'; j += 2; continue; }
        if (src[j] === '"') break;
        s += src[j];
        j += 1;
      }
      if (j >= src.length) throw new SyntaxError('Tanda kutip formula belum ditutup.');
      out.push({ t: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    const errM = ERR_RE.exec(rest);
    if (errM) { out.push({ t: 'err', v: errM[0], pos: i }); i += errM[0].length; continue; }
    const refM = REF_RE.exec(rest);
    if (refM && src[i + refM[0].length] !== '(' && !/[A-Za-z0-9_]/.test(src[i + refM[0].length] || '')) {
      out.push({ t: 'ref', v: refM[0], pos: i });
      i += refM[0].length;
      continue;
    }
    const numM = NUM_RE.exec(rest);
    if (numM) { out.push({ t: 'num', v: numM[0], pos: i }); i += numM[0].length; continue; }
    const nameM = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest);
    if (nameM) {
      const up = nameM[0].toUpperCase();
      out.push(up === 'TRUE' || up === 'FALSE' ? { t: 'bool', v: up, pos: i } : { t: 'name', v: nameM[0], pos: i });
      i += nameM[0].length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '<>') { out.push({ t: 'op', v: two, pos: i }); i += 2; continue; }
    if ('+-*/^&=<>%'.includes(ch)) { out.push({ t: 'op', v: ch, pos: i }); i += 1; continue; }
    if (ch === '(' || ch === ')') { out.push({ t: ch, v: ch, pos: i }); i += 1; continue; }
    if (ch === ',' || ch === ';') { out.push({ t: ',', v: ch, pos: i }); i += 1; continue; }
    throw new SyntaxError(`Karakter tidak dikenal di formula: ${ch}`);
  }
  return out;
}

const BINARY: Record<string, number> = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };

/** Parse formula text (without '=') into an AST. */
export function parseFormula(src: string): FormulaNode {
  const tokens = tokenize(src);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function primary(): FormulaNode {
    const tok = next();
    if (!tok) throw new SyntaxError('Formula tidak lengkap.');
    if (tok.t === 'num') return { type: 'num', value: Number(tok.v) };
    if (tok.t === 'str') return { type: 'str', value: tok.v };
    if (tok.t === 'bool') return { type: 'bool', value: tok.v === 'TRUE' };
    if (tok.t === 'err') return { type: 'err', value: tok.v };
    if (tok.t === 'ref') return { type: 'ref', ...splitSheetRef(tok.v) };
    if (tok.t === 'op' && (tok.v === '-' || tok.v === '+')) return { type: 'unary', op: tok.v, arg: postfix() };
    if (tok.t === '(') {
      const inner = binary(0);
      if (next()?.t !== ')') throw new SyntaxError('Kurung formula belum ditutup.');
      return inner;
    }
    if (tok.t === 'name') {
      if (peek()?.t !== '(') return { type: 'name', name: tok.v };
      next();
      const args: FormulaNode[] = [];
      if (peek()?.t !== ')') {
        for (;;) {
          args.push(peek()?.t === ',' || peek()?.t === ')' ? { type: 'blank' } : binary(0));
          if (peek()?.t === ',') { next(); continue; }
          break;
        }
      }
      if (next()?.t !== ')') throw new SyntaxError('Kurung fungsi belum ditutup.');
      return { type: 'call', name: tok.v.toUpperCase(), args };
    }
    throw new SyntaxError(`Token tak terduga: ${tok.v}`);
  }

  function postfix(): FormulaNode {
    let node = primary();
    while (peek()?.t === 'op' && peek()?.v === '%') { next(); node = { type: 'percent', arg: node }; }
    return node;
  }

  function binary(minPrec: number): FormulaNode {
    let left = postfix();
    for (;;) {
      const tok = peek();
      const prec = tok?.t === 'op' ? BINARY[tok.v] : undefined;
      if (!tok || prec === undefined || prec < minPrec || prec === 0) break;
      next();
      // '^' is left-associative in Excel too.
      const right = binary(prec + 1);
      left = { type: 'bin', op: tok.v, left, right };
    }
    return left;
  }

  const ast = binary(0);
  if (pos < tokens.length) throw new SyntaxError('Sisa formula tidak dapat dibaca.');
  return ast;
}

/** Parse a cell, rectangular, whole-column (A:B), or whole-row (1:5) range using optional sheet bounds. */
function parseAnyRange(ref: string, bounds: SheetBounds | null = null) {
  const clean = String(ref ?? '').replace(/\$/g, '');
  const colMatch = /^([A-Za-z]{1,3}):([A-Za-z]{1,3})$/.exec(clean);
  if (colMatch) {
    const a = columnIndex(colMatch[1]);
    const b = columnIndex(colMatch[2]);
    return {
      c1: Math.min(a, b), c2: Math.max(a, b),
      r1: 0, r2: Math.max(0, bounds ? bounds.maxRow : 1048575),
      whole: true,
    };
  }
  const rowMatch = /^(\d{1,7}):(\d{1,7})$/.exec(clean);
  if (rowMatch) {
    const a = Number(rowMatch[1]) - 1;
    const b = Number(rowMatch[2]) - 1;
    if (a < 0 || b < 0) return null;
    return {
      c1: 0, c2: Math.max(0, bounds ? bounds.maxCol : 16383),
      r1: Math.min(a, b), r2: Math.max(a, b),
      whole: true,
    };
  }
  const r = parseRange(clean);
  return r ? { ...r, whole: false } : null;
}

/** Evaluate formula text (without '='). */
export function evaluateFormula(src: string, ctx: FormulaContext): number | string | boolean | FormulaError {
  let ast: FormulaNode;
  try { ast = parseFormula(src); } catch { return err('#NAME?'); }
  const value = evalNode(ast, ctx);
  if (isRangeValue(value)) return value.values[0] ?? 0;
  return value ?? 0;
}

function rangeValues(node: { sheet: string | null; ref: string }, ctx: FormulaContext): FormulaRangeValue | FormulaError {
  const sheet = node.sheet ?? ctx.sheet;
  const bounds = ctx.sheetBounds?.(sheet) ?? null;
  const r = parseAnyRange(node.ref, bounds);
  if (!r) return err('#REF!');
  const size = (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1);
  let er2 = r.r2;
  let ec2 = r.c2;
  // Clamp huge or whole-column/row ranges to populated bounds so SUM(A:A) stays instantaneous.
  if (bounds && (size > 256 || r.whole)) {
    er2 = Math.min(r.r2, bounds.maxRow);
    ec2 = Math.min(r.c2, bounds.maxCol);
  }
  if (er2 < r.r1 || ec2 < r.c1) {
    return { range: true, values: [ctx.getValue(sheet, cellRef(r.c1, r.r1)) ?? null], rows: r.r2 - r.r1 + 1, cols: r.c2 - r.c1 + 1, size };
  }
  const values: FormulaScalar[] = [];
  const cap = 100000;
  for (let row = r.r1; row <= er2; row += 1) {
    for (let col = r.c1; col <= ec2; col += 1) {
      values.push(ctx.getValue(sheet, cellRef(col, row)) ?? null);
      if (values.length >= cap) {
        return { range: true, values, rows: r.r2 - r.r1 + 1, cols: r.c2 - r.c1 + 1, size };
      }
    }
  }
  return { range: true, values, rows: r.r2 - r.r1 + 1, cols: r.c2 - r.c1 + 1, size };
}

function compare(a: FormulaScalar, b: FormulaScalar): number {
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b, undefined, { sensitivity: 'base' });
  if (typeof a === 'string') return 1;
  if (typeof b === 'string') return -1;
  const na = toNumber(a);
  const nb = toNumber(b);
  if (isError(na) || isError(nb)) return 0;
  return na - nb;
}

function evalNode(node: FormulaNode, ctx: FormulaContext): FormulaValue {
  switch (node.type) {
    case 'num': case 'str': case 'bool': return node.value;
    case 'err': return err(node.value);
    case 'blank': return null;
    case 'name': return err('#NAME?');
    case 'ref': {
      if (node.ref.includes(':')) return rangeValues(node, ctx);
      const p = parseCellRef(node.ref);
      if (!p) return err('#REF!');
      const v = ctx.getValue(node.sheet ?? ctx.sheet, cellRef(p.col, p.row));
      return v ?? null;
    }
    case 'unary': {
      const v = scalar(evalNode(node.arg, ctx));
      if (isError(v)) return v;
      const n = toNumber(v);
      if (isError(n)) return n;
      return node.op === '-' ? -n : n;
    }
    case 'percent': {
      const n = toNumber(scalar(evalNode(node.arg, ctx)));
      return isError(n) ? n : n / 100;
    }
    case 'bin': {
      const a = scalar(evalNode(node.left, ctx));
      const b = scalar(evalNode(node.right, ctx));
      if (isError(a)) return a;
      if (isError(b)) return b;
      if (node.op === '&') return toText(a) + toText(b);
      if (['=', '<>', '<', '>', '<=', '>='].includes(node.op)) {
        const c = compare(a ?? 0, b ?? 0);
        const ops: Record<string, boolean> = { '=': c === 0, '<>': c !== 0, '<': c < 0, '>': c > 0, '<=': c <= 0, '>=': c >= 0 };
        return ops[node.op] ?? false;
      }
      const x = toNumber(a);
      const y = toNumber(b);
      if (isError(x)) return x;
      if (isError(y)) return y;
      if (node.op === '+') return x + y;
      if (node.op === '-') return x - y;
      if (node.op === '*') return x * y;
      if (node.op === '/') return y === 0 ? err('#DIV/0!') : x / y;
      if (node.op === '^') return x ** y;
      return err('#VALUE!');
    }
    case 'call': {
      const fn = FUNCTIONS[node.name];
      if (!fn) throw new FormulaUnsupported(node.name);
      return fn(node.args, arg => evalNode(arg, ctx));
    }
    default: return err('#VALUE!');
  }
}

function scalar(v: FormulaValue): FormulaScalar {
  if (isRangeValue(v)) return (v.size ?? v.values.length) === 1 ? (v.values[0] ?? null) : err('#VALUE!');
  return v;
}

/** Shift relative references of a shared formula (without '=') by a row/column offset. */
export function shiftFormula(src: string, dCol: number, dRow: number): string {
  const tokens = tokenize(src);
  let out = '';
  let last = 0;
  for (const tok of tokens) {
    if (tok.t !== 'ref') continue;
    const { sheet } = splitSheetRef(tok.v);
    const prefix = sheet === null ? '' : tok.v.slice(0, tok.v.lastIndexOf('!') + 1);
    const body = tok.v.slice(prefix.length);
    const shifted = body.split(':').map(part => part.replace(/^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/, (_m, ca: string, col: string, ra: string, row: string) => {
      const parsed = parseCellRef(`${col}1`);
      const c = ca || !parsed ? col : cellRef(Math.max(0, parsed.col + dCol), 0).replace(/\d+$/, '');
      const r = ra ? row : String(Math.max(1, Number(row) + dRow));
      return `${ca}${c}${ra}${r}`;
    })).join(':');
    out += src.slice(last, tok.pos) + prefix + shifted;
    last = tok.pos + tok.v.length;
  }
  return out + src.slice(last);
}

/** List the (sheet, cell) references a formula reads, expanding ranges. */
export function formulaRefs(src: string, sheet: string): { sheet: string; ref: string }[] {
  try {
    return tokenize(src).filter(tok => tok.t === 'ref').flatMap(tok => {
      const parts = splitSheetRef(tok.v);
      return expandRange(parts.ref.replace(/\$/g, ''), 10000).map(ref => ({ sheet: parts.sheet ?? sheet, ref }));
    });
  } catch {
    return [];
  }
}
