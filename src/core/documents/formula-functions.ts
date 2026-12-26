// Built-in spreadsheet functions and value coercion for the formula engine.

export interface FormulaError {
  error: string;
}

export type FormulaScalar = number | string | boolean | null | FormulaError;

export interface FormulaRangeValue {
  range: true;
  values: FormulaScalar[];
  rows: number;
  cols: number;
  size: number;
}

export type FormulaValue = FormulaScalar | FormulaRangeValue;

export type FormulaNode =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'bool'; value: boolean }
  | { type: 'err'; value: string }
  | { type: 'blank' }
  | { type: 'name'; name: string }
  | { type: 'ref'; sheet: string | null; ref: string }
  | { type: 'unary'; op: string; arg: FormulaNode }
  | { type: 'percent'; arg: FormulaNode }
  | { type: 'bin'; op: string; left: FormulaNode; right: FormulaNode }
  | { type: 'call'; name: string; args: FormulaNode[] };

export type FormulaEvaluator = (node: FormulaNode) => FormulaValue;

export class FormulaUnsupported extends Error {
  fn: string;

  constructor(name: string) {
    super(`Fungsi ${name} belum didukung.`);
    this.fn = name;
  }
}

export const err = (code: string): FormulaError => ({ error: code });

export const isError = (v: unknown): v is FormulaError => Boolean(v && typeof v === 'object' && 'error' in v);

export const isRangeValue = (v: FormulaValue | undefined): v is FormulaRangeValue =>
  Boolean(v && typeof v === 'object' && 'range' in v && v.range);

/** Coerce to number following spreadsheet rules (blank → 0, numeric text → number). */
export function toNumber(v: FormulaScalar | undefined): number | FormulaError {
  if (isError(v)) return v;
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return v;
  const n = Number(String(v).trim());
  return Number.isFinite(n) && String(v).trim() !== '' ? n : err('#VALUE!');
}

/** Coerce to display text. */
export function toText(v: FormulaScalar | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return formatNumber(v);
  if (isError(v)) return v.error;
  return String(v);
}

/** General number format: up to 10 significant decimals, no float noise. */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return '#NUM!';
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(15)));
}

function toBool(v: FormulaScalar | undefined): boolean | FormulaError {
  if (isError(v)) return v;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const up = v.toUpperCase();
    if (up === 'TRUE') return true;
    if (up === 'FALSE') return false;
    return err('#VALUE!');
  }
  return toNumber(v) !== 0;
}

/** Flatten evaluated args; range cells keep only numbers (text/blank skipped) like SUM. */
function numbersOf(args: FormulaNode[], ev: FormulaEvaluator): number[] | FormulaError {
  const out: number[] = [];
  for (const arg of args) {
    const v = ev(arg);
    if (isRangeValue(v)) {
      for (const cell of v.values) {
        if (isError(cell)) return cell;
        if (typeof cell === 'number') out.push(cell);
      }
    } else {
      if (isError(v)) return v;
      const n = toNumber(v);
      if (isError(n)) return n;
      out.push(n);
    }
  }
  return out;
}

function scalarArg(ev: FormulaEvaluator, arg: FormulaNode | undefined): FormulaScalar {
  if (!arg) return null;
  const v = ev(arg);
  if (isRangeValue(v)) return (v.size ?? v.values.length) === 1 ? (v.values[0] ?? null) : err('#VALUE!');
  return v;
}

const numFn = (fn: (nums: number[]) => FormulaScalar) => (args: FormulaNode[], ev: FormulaEvaluator): FormulaScalar => {
  const nums = numbersOf(args, ev);
  return isError(nums) ? nums : fn(nums);
};

const roundTo = (mode: 'half' | 'up' | 'down') => (args: FormulaNode[], ev: FormulaEvaluator): FormulaScalar => {
  const x = toNumber(scalarArg(ev, args[0]));
  const d = args[1] ? toNumber(scalarArg(ev, args[1])) : 0;
  if (isError(x)) return x;
  if (isError(d)) return d;
  const f = 10 ** Math.trunc(d);
  const scaled = Math.abs(x) * f;
  const r = mode === 'up' ? Math.ceil(scaled - 1e-9) : mode === 'down' ? Math.floor(scaled + 1e-9) : Math.round(scaled + 1e-9);
  return Math.sign(x) * r / f;
};

const textFn = (fn: (vals: FormulaScalar[]) => FormulaScalar) => (args: FormulaNode[], ev: FormulaEvaluator): FormulaScalar => {
  const vals = args.map(arg => scalarArg(ev, arg));
  const bad = vals.find(isError);
  return bad || fn(vals);
};

export const FUNCTIONS: Record<string, (args: FormulaNode[], ev: FormulaEvaluator) => FormulaValue> = {
  SUM: numFn(nums => nums.reduce((a, b) => a + b, 0)),
  PRODUCT: numFn(nums => nums.reduce((a, b) => a * b, 1)),
  AVERAGE: numFn(nums => (nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : err('#DIV/0!'))),
  MIN: numFn(nums => (nums.length ? Math.min(...nums) : 0)),
  MAX: numFn(nums => (nums.length ? Math.max(...nums) : 0)),
  COUNT: (args, ev) => {
    let n = 0;
    for (const arg of args) {
      const v = ev(arg);
      for (const cell of isRangeValue(v) ? v.values : [v]) if (typeof cell === 'number') n += 1;
    }
    return n;
  },
  COUNTA: (args, ev) => {
    let n = 0;
    for (const arg of args) {
      const v = ev(arg);
      for (const cell of isRangeValue(v) ? v.values : [v]) if (cell !== null && cell !== '' && cell !== undefined) n += 1;
    }
    return n;
  },
  IF: (args, ev) => {
    const cond = toBool(scalarArg(ev, args[0]));
    if (isError(cond)) return cond;
    const pick = cond ? args[1] : args[2];
    if (!pick || pick.type === 'blank') return cond ? 0 : false;
    return scalarArg(ev, pick);
  },
  IFERROR: (args, ev) => {
    const v = scalarArg(ev, args[0]);
    return isError(v) ? scalarArg(ev, args[1]) : v;
  },
  AND: (args, ev) => {
    for (const arg of args) { const b = toBool(scalarArg(ev, arg)); if (isError(b)) return b; if (!b) return false; }
    return true;
  },
  OR: (args, ev) => {
    for (const arg of args) { const b = toBool(scalarArg(ev, arg)); if (isError(b)) return b; if (b) return true; }
    return false;
  },
  NOT: (args, ev) => { const b = toBool(scalarArg(ev, args[0])); return isError(b) ? b : !b; },
  ROUND: roundTo('half'),
  ROUNDUP: roundTo('up'),
  ROUNDDOWN: roundTo('down'),
  ABS: numFn(([x]) => Math.abs(x ?? 0)),
  INT: numFn(([x]) => Math.floor(x ?? 0)),
  SQRT: numFn(([x]) => ((x ?? 0) < 0 ? err('#NUM!') : Math.sqrt(x ?? 0))),
  POWER: numFn(([x, y]) => (x ?? 0) ** (y ?? 0)),
  MOD: numFn(([x, y]) => {
    const a = x ?? 0;
    const b = y ?? 0;
    return b === 0 ? err('#DIV/0!') : (a - b * Math.floor(a / b));
  }),
  LEN: textFn(([s]) => toText(s).length),
  UPPER: textFn(([s]) => toText(s).toUpperCase()),
  LOWER: textFn(([s]) => toText(s).toLowerCase()),
  TRIM: textFn(([s]) => toText(s).trim().replace(/ {2,}/g, ' ')),
  LEFT: textFn(([s, n]) => {
    const k = n === undefined ? 1 : toNumber(n);
    return isError(k) ? k : toText(s).slice(0, k);
  }),
  RIGHT: textFn(([s, n]) => {
    const t = toText(s);
    const k = n === undefined ? 1 : toNumber(n);
    if (isError(k)) return k;
    return k ? t.slice(-k) : '';
  }),
  MID: textFn(([s, start, n]) => {
    const a = toNumber(start);
    const b = toNumber(n);
    if (isError(a)) return a;
    if (isError(b)) return b;
    return toText(s).substr(a - 1, b);
  }),
  CONCAT: (args, ev) => {
    let out = '';
    for (const arg of args) {
      const v = ev(arg);
      for (const cell of isRangeValue(v) ? v.values : [v]) { if (isError(cell)) return cell; out += toText(cell); }
    }
    return out;
  },
  CONCATENATE: textFn(vals => vals.map(toText).join('')),
};
