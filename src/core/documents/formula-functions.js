// Built-in spreadsheet functions and value coercion for the formula engine.

export class FormulaUnsupported extends Error {
  /** @param {string} name */
  constructor(name) {
    super(`Fungsi ${name} belum didukung.`);
    this.fn = name;
  }
}

/** @param {string} code */
export const err = code => ({ error: code });

/** @returns {v is {error: string}} */
export const isError = v => Boolean(v && typeof v === 'object' && 'error' in v);

/** Coerce to number following spreadsheet rules (blank → 0, numeric text → number). */
export function toNumber(v) {
  if (isError(v)) return v;
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return v;
  const n = Number(String(v).trim());
  return Number.isFinite(n) && String(v).trim() !== '' ? n : err('#VALUE!');
}

/** Coerce to display text. */
export function toText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return formatNumber(v);
  if (isError(v)) return v.error;
  return String(v);
}

/** General number format: up to 10 significant decimals, no float noise. */
export function formatNumber(n) {
  if (!Number.isFinite(n)) return '#NUM!';
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(15)));
}

function toBool(v) {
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
function numbersOf(args, ev, { countText = false } = {}) {
  const out = [];
  for (const arg of args) {
    const v = ev(arg);
    if (v && v.range) {
      for (const cell of v.values) {
        if (isError(cell)) return cell;
        if (typeof cell === 'number') out.push(cell);
        else if (countText && cell !== null && cell !== '') out.push(cell);
      }
    } else {
      if (isError(v)) return v;
      if (countText) { if (v !== null && v !== '') out.push(v); continue; }
      const n = toNumber(v);
      if (isError(n)) return n;
      out.push(n);
    }
  }
  return out;
}

function scalarArg(ev, arg) {
  const v = ev(arg);
  if (v && v.range) return (v.size ?? v.values.length) === 1 ? v.values[0] : err('#VALUE!');
  return v;
}

const numFn = fn => (args, ev) => {
  const nums = numbersOf(args, ev);
  return isError(nums) ? nums : fn(nums);
};

const roundTo = (mode) => (args, ev) => {
  const x = toNumber(scalarArg(ev, args[0]));
  const d = args[1] ? toNumber(scalarArg(ev, args[1])) : 0;
  if (isError(x)) return x;
  if (isError(d)) return d;
  const f = 10 ** Math.trunc(d);
  const scaled = Math.abs(x) * f;
  const r = mode === 'up' ? Math.ceil(scaled - 1e-9) : mode === 'down' ? Math.floor(scaled + 1e-9) : Math.round(scaled + 1e-9);
  return Math.sign(x) * r / f;
};

const textFn = fn => (args, ev) => {
  const vals = args.map(arg => scalarArg(ev, arg));
  const bad = vals.find(isError);
  return bad || fn(vals);
};

/** @type {Record<string, (args: any[], ev: (node: any) => any) => any>} */
export const FUNCTIONS = {
  SUM: numFn(nums => nums.reduce((a, b) => a + b, 0)),
  PRODUCT: numFn(nums => nums.reduce((a, b) => a * b, 1)),
  AVERAGE: numFn(nums => (nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : err('#DIV/0!'))),
  MIN: numFn(nums => (nums.length ? Math.min(...nums) : 0)),
  MAX: numFn(nums => (nums.length ? Math.max(...nums) : 0)),
  COUNT: (args, ev) => {
    let n = 0;
    for (const arg of args) {
      const v = ev(arg);
      for (const cell of v && v.range ? v.values : [v]) if (typeof cell === 'number') n += 1;
    }
    return n;
  },
  COUNTA: (args, ev) => {
    let n = 0;
    for (const arg of args) {
      const v = ev(arg);
      for (const cell of v && v.range ? v.values : [v]) if (cell !== null && cell !== '' && cell !== undefined) n += 1;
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
  SQRT: numFn(([x]) => (x < 0 ? err('#NUM!') : Math.sqrt(x ?? 0))),
  POWER: numFn(([x, y]) => (x ?? 0) ** (y ?? 0)),
  MOD: numFn(([x, y]) => (y === 0 ? err('#DIV/0!') : (x - y * Math.floor(x / y)))),
  LEN: textFn(([s]) => toText(s).length),
  UPPER: textFn(([s]) => toText(s).toUpperCase()),
  LOWER: textFn(([s]) => toText(s).toLowerCase()),
  TRIM: textFn(([s]) => toText(s).trim().replace(/ {2,}/g, ' ')),
  LEFT: textFn(([s, n]) => toText(s).slice(0, n === undefined ? 1 : Number(toNumber(n)))),
  RIGHT: textFn(([s, n]) => { const t = toText(s); const k = n === undefined ? 1 : Number(toNumber(n)); return k ? t.slice(-k) : ''; }),
  MID: textFn(([s, start, n]) => toText(s).substr(Number(toNumber(start)) - 1, Number(toNumber(n)))),
  CONCAT: (args, ev) => {
    let out = '';
    for (const arg of args) {
      const v = ev(arg);
      for (const cell of v && v.range ? v.values : [v]) { if (isError(cell)) return cell; out += toText(cell); }
    }
    return out;
  },
  CONCATENATE: textFn(vals => vals.map(toText).join('')),
};
