// HTML for the block-level Markdown pieces shared by the marked renderer and the built-in fallback renderer:
// code blocks (line numbers, fold, Mermaid slot), callouts, and tables with a copy action.
// Everything here is a string that the view sanitizes with DOMPurify before it reaches the DOM.

import { t } from '../core/i18n/index.js';

/**
 * Escape HTML special characters so untrusted text can never inject markup.
 * @param {string} text
 * @returns {string}
 */
export function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Code block. Line numbers live in their own `aria-hidden` column outside `<code>`, so copying the code
 * (button or selection) never includes them, and a closed Mermaid fence gets a slot for its diagram.
 * @param {string} text
 * @param {string} [info] Fence info string; the first word is the language.
 * @param {{ closed?: boolean }} [options] `closed: false` while the closing fence has not arrived.
 */
export function renderCode(text, info = '', { closed = true } = {}) {
  const language = info.trim().split(/\s+/, 1)[0] || '';
  const diagram = closed && language.toLowerCase() === 'mermaid';
  const highlighter = globalThis.hljs;
  let code = escapeHtml(text);
  if (language && highlighter?.getLanguage(language)) {
    code = highlighter.highlight(text, { language, ignoreIllegals: true }).value;
  }
  const count = text.split('\n').length;
  const gutter = Array.from({ length: count }, (_, index) => index + 1).join('\n');
  const stage = diagram
    ? `<div class="embed-stage"><p class="embed-pending">${escapeHtml(t('markdown.mermaid_loading'))}</p></div>`
    : '';
  return `<div class="code-block${diagram ? ' is-mermaid' : ''}"><div class="code-header"><span>${escapeHtml(language || 'teks')}</span>` +
    '<div class="code-actions">' +
    `<button type="button" class="fold-btn" aria-expanded="true">${escapeHtml(t('markdown.fold'))}</button>` +
    // Icons are added after sanitising in markdown.js; the label stays empty here.
    '<button type="button" class="copy-btn" aria-label="Salin kode" title="Salin kode"></button>' +
    `</div></div><div class="code-body">${stage}<div class="code-source"><div class="code-gutter" aria-hidden="true">${gutter}</div>` +
    `<pre><code>${code}</code></pre></div></div></div>`;
}

export const CALLOUT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'];
const CALLOUT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i;

/**
 * Recognize a GitHub-style callout marker on the first line of a quote's text.
 * @param {string} quoteText Quote content with the `>` prefixes already removed.
 * @returns {{ kind: string, rest: string } | null}
 */
export function matchCallout(quoteText) {
  const match = CALLOUT_MARKER.exec(String(quoteText ?? '').replace(/^\s+/, ''));
  if (!match) return null;
  const body = String(quoteText).replace(/^\s+/, '');
  return { kind: match[1].toLowerCase(), rest: body.slice(match[0].length) };
}

/**
 * @param {string} kind One of CALLOUT_KINDS.
 * @param {string} bodyHtml Already rendered (and still unsanitized) Markdown of the callout content.
 */
export function calloutHtml(kind, bodyHtml) {
  const label = escapeHtml(t(`markdown.callout.${kind}`));
  return `<div class="callout callout-${kind}"><p class="callout-title"><span class="callout-icon"></span>` +
    `<strong class="callout-label">${label}</strong></p><div class="callout-body">${bodyHtml}</div></div>`;
}

/** Table with its copy action outside the horizontally scrolling area. */
export function tableBlock(tableHtml) {
  return '<div class="table-block"><div class="table-tools">' +
    `<button type="button" class="table-copy-btn">${escapeHtml(t('markdown.copy_table'))}</button></div>` +
    `<div class="table-scroll">${tableHtml}</div></div>`;
}
