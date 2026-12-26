import { Marked, Renderer } from 'marked';
import { calloutHtml, escapeHtml, matchCallout, renderCode, tableBlock } from './markdown-blocks.js';
import { extractMath, restoreMath } from './markdown-math.js';
import { isFenceClosed } from './markdown-mermaid.js';

const SAFE_DISCLOSURE_TAG = /<details(?:\s+open)?\s*>|<\/details\s*>|<summary\s*>|<\/summary\s*>/gi;

/**
 * Escape all raw HTML except bare <details>, <details open>, </details>, <summary>, and </summary> tags.
 * Attributes such as onclick or style never match and remain escaped as text.
 */
function renderSafeHtml(text: string): string {
  let out = '';
  let lastIndex = 0;
  for (const match of text.matchAll(SAFE_DISCLOSURE_TAG)) {
    const raw = match[0];
    const index = match.index ?? 0;
    out += escapeHtml(text.slice(lastIndex, index));
    const lower = raw.toLowerCase();
    if (lower.startsWith('</details')) out += '</details>';
    else if (lower.startsWith('<details')) out += /\s+open\b/.test(lower) ? '<details open>' : '<details>';
    else if (lower.startsWith('</summary')) out += '</summary>';
    else out += '<summary>';
    lastIndex = index + raw.length;
  }
  return out + escapeHtml(text.slice(lastIndex));
}

let parser: Marked | undefined;

/** Convert Markdown to HTML for the view's DOMPurify allowlist. */
export function markdownToHtml(markdown: string) {
  // Formulas are lifted out first so the parser never reads `_` or `*` inside them as emphasis.
  const { text, items } = extractMath(markdown);
  return restoreMath(renderBody(text), items);
}

function renderBody(markdown: string): string {
  const active: Marked = parser ??= new Marked({
    gfm: true,
    breaks: true,
    renderer: {
      html: ({ text }) => renderSafeHtml(text),
      // Images never load from Markdown itself. The span carries the source so a caller that can
      // validate local paths (artifact preview) may upgrade it to a real <img> afterwards.
      image: ({ href, text }) => `<span class="md-image" title="${escapeHtml(href)}">${escapeHtml(text)}</span>`,
      checkbox: ({ checked }) => `<span class="md-check">${checked ? '☑' : '☐'}</span>`,
      code: ({ text, lang, raw }) => renderCode(text, lang, { closed: isFenceClosed(raw) }),
      table(token) {
        return tableBlock(Renderer.prototype.table.call(this, token));
      },
      blockquote(token) {
        const callout = matchCallout(token.text);
        return callout
          ? calloutHtml(callout.kind, active.parse(callout.rest, { async: false }))
          : Renderer.prototype.blockquote.call(this, token);
      },
      link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        if (!/^https:\/\//i.test(href)) {
          return href ? `<span class="md-link-local" title="${escapeHtml(href)}">${label}</span>` : label;
        }
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noopener noreferrer">${label}</a>`;
      },
    },
  });
  return active.parse(markdown, { async: false });
}

