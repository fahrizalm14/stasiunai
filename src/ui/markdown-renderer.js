/**
 * Escape HTML special characters so untrusted text can never inject markup.
 * @param {string} text
 * @returns {string}
 */
function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SAFE_DISCLOSURE_TAG = /<details(?:\s+open)?\s*>|<\/details\s*>|<summary\s*>|<\/summary\s*>/gi;

/**
 * Escape all raw HTML except bare <details>, <details open>, </details>, <summary>, and </summary> tags.
 * Attributes such as onclick or style never match and remain escaped as text.
 * @param {string} text
 * @returns {string}
 */
function renderSafeHtml(text) {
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

/**
 * Format inline Markdown elements on already-escaped text.
 * @param {string} text
 * @returns {string}
 */
function parseInline(text) {
  /** @type {string[]} */
  const codeSpans = [];
  let out = escapeHtml(text);

  // Preserve inline code spans first
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Links: allow strictly https:// URLs per artifact-rules.md
  out = out.replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // Bold, italic, strikethrough
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  // Restore inline code spans
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] || '');
  return out;
}

const FENCE_START = /^ {0,3}(`{3,})([^`]*)$/;
const FENCE_END = /^ {0,3}(`{3,})[ \t]*$/;

/**
 * Convert Markdown string to HTML string (always sanitized via DOMPurify before DOM insertion).
 * @param {string} markdown
 * @returns {string}
 */
function renderBasicMarkdown(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  /** @type {string[]} */
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = line.match(FENCE_START);
    if (fence) {
      /** @type {string[]} */
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        const closing = lines[i].match(FENCE_END);
        if (closing && closing[1].length >= fence[1].length) break;
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      html.push(renderCode(codeLines.join('\n'), fence[2]));
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${parseInline(heading[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      html.push('<hr>');
      i += 1;
      continue;
    }

    // Blockquote
    if (line.startsWith('>')) {
      /** @type {string[]} */
      const quoteLines = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      html.push(`<blockquote><p>${quoteLines.map(parseInline).join('<br>')}</p></blockquote>`);
      continue;
    }

    // Markdown table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const splitRow = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      /** @type {string[][]} */
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${parseInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${parseInline(c)}</td>`).join('')}</tr>`).join('')}</tbody>`
        : '';
      html.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      /** @type {string[]} */
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${parseInline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      /** @type {string[]} */
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${parseInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i += 1;
      }
      html.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Safe disclosure lines (<details>, <summary>...</summary>, </details>)
    if (/^\s*(?:<details(?:\s+open)?\s*>|<\/details\s*>|<summary\s*>[\s\S]*<\/summary\s*>|<details(?:\s+open)?\s*>\s*<summary\s*>[\s\S]*<\/summary\s*>)\s*$/i.test(line)) {
      html.push(renderSafeHtml(line.trim()));
      i += 1;
      continue;
    }

    // Paragraph
    /** @type {string[]} */
    const para = [lines[i++]];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE_START.test(lines[i]) &&
      !/^(#{1,4})\s+(.+)$/.test(lines[i]) &&
      !lines[i].startsWith('>') &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:<details(?:\s+open)?\s*>|<\/details\s*>|<summary\s*>)/i.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    html.push(`<p>${para.map(parseInline).join('<br>')}</p>`);
  }

  return html.join('\n');
}

function renderCode(text, info = '') {
  const language = info.trim().split(/\s+/, 1)[0] || '';
  const highlighter = globalThis.hljs;
  let code = escapeHtml(text);
  if (language && highlighter?.getLanguage(language)) {
    code = highlighter.highlight(text, { language, ignoreIllegals: true }).value;
  }
  return `<div class="code-block"><div class="code-header"><span>${escapeHtml(language || 'teks')}</span>` +
    // Icons are added after sanitising in markdown.js; the label stays empty here.
    '<button type="button" class="copy-btn" aria-label="Salin kode" title="Salin kode"></button>' +
    `</div><pre><code>${code}</code></pre></div>`;
}

let parser;

/**
 * Convert Markdown to HTML for the view's DOMPurify allowlist.
 * @param {string} markdown
 */
export function markdownToHtml(markdown) {
  const { Marked, Renderer } = globalThis.marked || {};
  if (!Marked) return renderBasicMarkdown(markdown);
  parser ??= new Marked({
    gfm: true,
    breaks: true,
    renderer: {
      html: ({ text }) => renderSafeHtml(text),
      // Images never load from Markdown itself. The span carries the source so a caller that can
      // validate local paths (artifact preview) may upgrade it to a real <img> afterwards.
      image: ({ href, text }) => `<span class="md-image" title="${escapeHtml(href)}">${escapeHtml(text)}</span>`,
      checkbox: ({ checked }) => `<span class="md-check">${checked ? '☑' : '☐'}</span>`,
      code: ({ text, lang }) => renderCode(text, lang),
      table(token) {
        return `<div class="table-scroll">${Renderer.prototype.table.call(this, token)}</div>`;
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
  return parser.parse(markdown);
}

