// LaTeX in chat Markdown. Formulas are lifted out of the source before the Markdown parser runs (so `_` and `*`
// inside a formula are not read as emphasis), shown as their original text, and typeset afterwards by KaTeX
// in the view. Anything that is not a clearly closed formula stays ordinary text.

import { t } from '../core/i18n/index.js';
import { loadScriptOnce } from './lazy-script.js';

export const KATEX_URL = 'https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/katex.min.js';
export const KATEX_INTEGRITY = 'sha384-Rma6DA2IPUwhNxmrB/7S3Tno0YY7sFu9WSYMCuulLhIqYSGZ2gKCJWIqhBWqMQfh';

const PREFIX = 'STASIUNMATH';
const PLACEHOLDER = /STASIUNMATH(\d+)END/g;
const MAX_INLINE = 1000;
const MAX_DISPLAY = 5000;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** @typedef {{ display: boolean, raw: string, tex: string }} MathItem */

function escapeText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Find a closing inline `$`. The first unescaped `$` after the opener decides: it closes the formula only when
 * no space precedes it and no digit follows it, which keeps amounts such as `$5 and $10` as plain text.
 * @returns {number} Index of the closing dollar, or -1.
 */
function findInlineClose(text, from, limit) {
  const end = Math.min(limit, from + MAX_INLINE);
  for (let k = from; k < end; k += 1) {
    const ch = text[k];
    if (ch === '\\') { k += 1; continue; }
    if (ch === '`') return -1; // A code span means this was not a formula.
    if (ch !== '$') continue;
    if (/\s/.test(text[k - 1] ?? ' ') || /\d/.test(text[k + 1] ?? '') || text[k + 1] === '$') return -1;
    return k;
  }
  return -1;
}

/** @param {string} text @param {MathItem[]} items */
function scanProse(text, items) {
  let out = '';
  let i = 0;
  let paragraphEnd = -1;
  const endOfParagraph = from => {
    if (paragraphEnd < from) {
      const rest = text.slice(from).search(/\n[ \t]*\n/);
      paragraphEnd = rest === -1 ? text.length : from + rest;
    }
    return paragraphEnd;
  };
  const add = (display, raw, tex) => {
    items.push({ display, raw, tex });
    return `${PREFIX}${items.length - 1}END`;
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (text[i + run] === '`') run += 1;
      const limit = endOfParagraph(i);
      let close = -1;
      for (let k = i + run; k < limit;) {
        if (text[k] !== '`') { k += 1; continue; }
        let n = 1;
        while (text[k + n] === '`') n += 1;
        if (n === run) { close = k + n; break; }
        k += n;
      }
      const stop = close === -1 ? i + run : close;
      out += text.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch !== '$') {
      out += ch;
      i += 1;
      continue;
    }
    const limit = endOfParagraph(i);
    if (text[i + 1] === '$') {
      const close = text.indexOf('$$', i + 2);
      const tex = close === -1 || close > limit || close - i > MAX_DISPLAY ? '' : text.slice(i + 2, close).trim();
      if (tex) {
        out += add(true, text.slice(i, close + 2), tex);
        i = close + 2;
      } else {
        out += '$$'; // Unclosed while streaming: stays text until the closing `$$` arrives.
        i += 2;
      }
      continue;
    }
    const first = text[i + 1];
    const close = first && !/\s/.test(first) ? findInlineClose(text, i + 1, limit) : -1;
    if (close === -1) {
      out += '$';
      i += 1;
      continue;
    }
    out += add(false, text.slice(i, close + 1), text.slice(i + 1, close));
    i = close + 1;
  }
  return out;
}

/**
 * Replace formulas with placeholders. Fenced code, indented code, and inline code are left alone.
 * @param {string} markdown
 * @returns {{ text: string, items: MathItem[] }}
 */
export function extractMath(markdown) {
  if (!markdown.includes('$') || markdown.includes(PREFIX)) return { text: markdown, items: [] };
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  /** @type {MathItem[]} */
  const items = [];
  const out = [];
  let prose = [];
  let fence = null;
  let indented = false;
  let previousBlank = true;
  const flush = () => {
    if (prose.length) out.push(scanProse(prose.join('\n'), items));
    prose = [];
  };

  for (const line of lines) {
    if (fence) {
      out.push(line);
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(FENCE);
    if (open) {
      flush();
      fence = open[1];
      out.push(line);
      previousBlank = false;
      indented = false;
      continue;
    }
    const blank = !line.trim();
    if (!blank && /^( {4}|\t)/.test(line) && (previousBlank || indented)) {
      flush();
      out.push(line);
      indented = true;
      previousBlank = false;
      continue;
    }
    if (!blank) indented = false;
    previousBlank = blank;
    prose.push(line);
  }
  flush();
  return { text: out.join('\n'), items };
}

/**
 * Put formulas back into rendered HTML as span elements whose text is the original source.
 * Placeholders that ended up inside a tag or a code element become plain escaped source instead.
 * @param {string} html @param {MathItem[]} items
 */
export function restoreMath(html, items) {
  if (!items.length) return html;
  let codeDepth = 0;
  return html.split(/(<[^>]*>)/).map(part => {
    if (part.startsWith('<')) {
      const tag = /^<(\/?)(code|pre)\b/i.exec(part);
      if (tag) codeDepth = Math.max(0, codeDepth + (tag[1] ? -1 : 1));
      return part.replace(PLACEHOLDER, (_, n) => escapeText(items[Number(n)]?.raw ?? ''));
    }
    return part.replace(PLACEHOLDER, (_, n) => {
      const item = items[Number(n)];
      if (!item) return '';
      if (codeDepth) return item.raw;
      const kind = item.display ? 'math-display' : 'math-inline';
      return `<span class="math ${kind}">${escapeText(item.raw)}</span>`;
    });
  }).join('');
}

/** @type {Map<string, DocumentFragment | null>} */
const typeset = new Map();
const MAX_CACHED = 300;

function sanitizeMath(markup) {
  const purify = /** @type {any} */ (globalThis).DOMPurify ?? /** @type {any} */ (globalThis.window)?.DOMPurify;
  if (!purify) return null;
  const fragment = purify.sanitize(markup, { USE_PROFILES: { html: true, mathMl: true }, RETURN_DOM_FRAGMENT: true });
  return fragment?.childNodes?.length ? fragment : null;
}

function typesetOne(katex, tex, display) {
  const key = `${display ? 'd' : 'i'}:${tex}`;
  if (typeset.has(key)) return typeset.get(key);
  let fragment = null;
  try {
    // MathML output needs no stylesheet or font files, so it renders inside the isolated Shadow DOM as is.
    fragment = sanitizeMath(katex.renderToString(tex, {
      displayMode: display, throwOnError: true, trust: false, output: 'mathml', strict: 'ignore',
      maxExpand: 1000, maxSize: 50,
    }));
  } catch {
    fragment = null;
  }
  if (typeset.size >= MAX_CACHED) typeset.clear();
  typeset.set(key, fragment);
  return fragment;
}

/** Formula source from an element's fallback text, without its dollar signs. */
export function formulaOf(raw, display) {
  return (display ? raw.slice(2, -2) : raw.slice(1, -1)).trim();
}

/**
 * Typeset every `.math` element under `root`. Without KaTeX the library loads lazily and `onReady` runs once
 * it is available; a formula that fails keeps its original text.
 * @param {ParentNode} root
 * @param {{ katex?: any, onReady?: () => void }} [options]
 */
export function renderMathEmbeds(root, { katex = globalThis.katex, onReady } = {}) {
  const nodes = [...root.querySelectorAll('.math')];
  if (!nodes.length) return;
  if (!katex) {
    loadScriptOnce(KATEX_URL, KATEX_INTEGRITY).then(() => { if (globalThis.katex) onReady?.(); }).catch(() => {});
    return;
  }
  for (const node of nodes) {
    const classes = String(node.className).split(/\s+/);
    if (classes.includes('is-rendered') || classes.includes('math-error')) continue;
    const display = classes.includes('math-display');
    const raw = node.textContent ?? '';
    const tex = formulaOf(raw, display);
    const fragment = tex ? typesetOne(katex, tex, display) : null;
    if (fragment) {
      node.replaceChildren(fragment.cloneNode(true));
      node.classList.add('is-rendered');
    } else {
      node.classList.add('math-error');
      node.setAttribute('title', t('markdown.math_failed'));
    }
  }
}
