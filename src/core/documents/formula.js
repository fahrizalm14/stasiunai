// Small spreadsheet formula engine: tokenizer, parser, evaluator for common functions.
// Unsupported functions raise FormulaUnsupported so callers keep the file's cached value.

import { cellRef, expandRange, parseCellRef, parseRange, splitSheetRef } from './cell-refs.js';
import { FUNCTIONS, FormulaUnsupported, isError, toNumber, toText, err } from './formula-functions.js';

export { FormulaUnsupported, isError } from './formula-functions.js';

const REF_RE = /^(?:(?:'(?:[^']|'')+'|[A-Za-z_][A-Za-z0-9_.]*)!)?\$?[A-Za-z]{1,3}\$?\d{1,7}(?::\$?[A-Za-z]{1,3}\$?\d{1,7})?/;
const NUM_RE = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
const ERR_RE = /^#(?:DIV\/0!|N\/A|NAME\?|NULL!|NUM!|REF!|VALUE!)/;

/**
 * @typedef {{ t: 'num'|'str'|'ref'|'name'|'op'|'('|')'|','|'bool'|'err', v: string, pos: number }} Token
 */

/**
 * @param {string} src formula text without the leading '='
 * @returns {Token[]}
 */
export function tokenize(src) {
  /** @type {Token[]} */
  const out = [];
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

const BINARY = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };

/**
 * Parse formula text (without '=') into an AST.
 * @param {string} src
 */
export function parseFormula(src) {
  const tokens = tokenize(src);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function primary() {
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
      const args = [];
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

  function postfix() {
    let node = primary();
    while (peek()?.t === 'op' && peek().v === '%') { next(); node = { type: 'percent', arg: node }; }
    return node;
  }

  function binary(minPrec) {
    let left = postfix();
    for (;;) {
      const tok = peek();
      const prec = tok?.t === 'op' ? BINARY[tok.v] : undefined;
      if (prec === undefined || prec < minPrec || prec === 0) break;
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

/**
 * Evaluate formula text.
 * @param {string} src formula without '='
 * @param {{ sheet: string, getValue: (sheet: string, ref: string) => any }} ctx
 * @returns {number|string|boolean|{error: string}}
 */
export function evaluateFormula(src, ctx) {
  let ast;
  try { ast = parseFormula(src); } catch { return err('#NAME?'); }
  const value = evalNode(ast, ctx);
  if (value && value.range) return value.values[0] ?? 0;
  return value ?? 0;
}

function rangeValues(node, ctx) {
  const sheet = node.sheet ?? ctx.sheet;
  const refs = expandRange(node.ref.replace(/\$/g, ''));
  if (!refs.length) return err('#REF!');
  const r = parseRange(node.ref.replace(/\$/g, ''));
  return { range: true, values: refs.map(ref => ctx.getValue(sheet, ref)), rows: r.r2 - r.r1 + 1, cols: r.c2 - r.c1 + 1 };
}

function compare(a, b) {
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b, undefined, { sensitivity: 'base' });
  if (typeof a === 'string') return 1;
  if (typeof b === 'string') return -1;
  return toNumber(a) - toNumber(b);
}

function evalNode(node, ctx) {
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
        return { '=': c === 0, '<>': c !== 0, '<': c < 0, '>': c > 0, '<=': c <= 0, '>=': c >= 0 }[node.op];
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

function scalar(v) {
  if (v && v.range) return v.values.length === 1 ? v.values[0] : err('#VALUE!');
  return v;
}

/**
 * Shift relative references of a shared formula by a row/column offset.
 * @param {string} src formula without '='
 * @param {number} dCol
 * @param {number} dRow
 * @returns {string}
 */
export function shiftFormula(src, dCol, dRow) {
  const tokens = tokenize(src);
  let out = '';
  let last = 0;
  for (const tok of tokens) {
    if (tok.t !== 'ref') continue;
    const { sheet } = splitSheetRef(tok.v);
    const prefix = sheet === null ? '' : tok.v.slice(0, tok.v.lastIndexOf('!') + 1);
    const body = tok.v.slice(prefix.length);
    const shifted = body.split(':').map(part => part.replace(/^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/, (m, ca, col, ra, row) => {
      const c = ca ? col : cellRef(Math.max(0, parseCellRef(col + '1').col + dCol), 0).replace(/\d+$/, '');
      const r = ra ? row : String(Math.max(1, Number(row) + dRow));
      return `${ca}${c}${ra}${r}`;
    })).join(':');
    out += src.slice(last, tok.pos) + prefix + shifted;
    last = tok.pos + tok.v.length;
  }
  return out + src.slice(last);
}

/**
 * List the (sheet, cell) references a formula reads, expanding ranges.
 * @param {string} src
 * @param {string} sheet default sheet
 * @returns {{ sheet: string, ref: string }[]}
 */
export function formulaRefs(src, sheet) {
  try {
    return tokenize(src).filter(tok => tok.t === 'ref').flatMap(tok => {
      const parts = splitSheetRef(tok.v);
      return expandRange(parts.ref.replace(/\$/g, ''), 10000).map(ref => ({ sheet: parts.sheet ?? sheet, ref }));
    });
  } catch {
    return [];
  }
}
