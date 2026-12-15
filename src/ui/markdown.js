// Safe Markdown renderer using DOMPurify 3.5.0 inside an isolated Shadow DOM.
// All raw text is escaped before Markdown conversion; links restricted to https://.

const SHADOW_STYLES = `
:host {
  display: block;
  color: var(--text-primary, #111214);
  font-family: var(--font-sans, "Inter", "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  font-size: 14px;
  line-height: 1.55;
  word-break: break-word;
}
p { margin: 0 0 0.75em; }
p:last-child { margin-bottom: 0; }
h1, h2, h3, h4 {
  margin: 1.1em 0 0.45em;
  line-height: 1.3;
  font-weight: 600;
  letter-spacing: -0.01em;
}
h1:first-child, h2:first-child, h3:first-child, h4:first-child { margin-top: 0; }
h1 { font-size: 1.25rem; }
h2 { font-size: 1.12rem; }
h3 { font-size: 1.02rem; }
h4 { font-size: 14px; }
ul, ol { margin: 0 0 0.75em; padding-left: 1.4em; }
li { margin: 0.25em 0; }
blockquote {
  margin: 0.75em 0;
  padding: 0.35em 0.9em;
  border-left: 3px solid var(--accent, #1a73e8);
  color: var(--text-secondary, #3c3f44);
  background: var(--surface-subtle, #f4f5f7);
  border-radius: 0 6px 6px 0;
}
blockquote p:last-child { margin-bottom: 0; }
hr {
  border: 0;
  border-top: 1px solid var(--border-divider, #e6e8eb);
  margin: 1em 0;
}
a {
  color: var(--accent, #1a73e8);
  text-decoration: underline;
  text-underline-offset: 2px;
}
code {
  font-family: var(--font-mono, "SF Mono", ui-monospace, Menlo, monospace);
  font-size: 0.87em;
  background: var(--code-inline-bg, rgba(17, 18, 20, 0.06));
  padding: 0.14em 0.38em;
  border-radius: 5px;
}
.code-block {
  margin: 0.8em 0;
  border-radius: 10px;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  background: var(--code-block-bg, #f6f7f8);
  overflow: hidden;
}
.code-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.35rem 0.75rem;
  font-size: 12px;
  color: var(--text-muted, #6b6f76);
  border-bottom: 1px solid var(--border-divider, #e6e8eb);
}
.copy-btn {
  appearance: none;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  background: transparent;
  color: var(--text-secondary, #3c3f44);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 0.15rem 0.5rem;
  border-radius: 6px;
  cursor: pointer;
}
.copy-btn:hover {
  background: var(--surface-hover, #eef0f2);
  color: var(--text-primary, #111214);
}
pre {
  margin: 0;
  padding: 0.85rem 1rem;
  overflow-x: auto;
}
pre code {
  background: transparent;
  padding: 0;
  font-size: 0.85rem;
  line-height: 1.55;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 0.8em 0;
  font-size: 14px;
}
th, td {
  text-align: left;
  padding: 0.45rem 0.65rem;
  border-bottom: 1px solid var(--border-divider, #e6e8eb);
}
th { font-weight: 600; color: var(--text-secondary, #3c3f44); }
.plain-fallback {
  white-space: pre-wrap;
  margin: 0;
  font-family: inherit;
}
`;

const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre',
  'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li',
  'blockquote', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'div', 'span', 'button',
];

const ALLOWED_ATTR = ['href', 'target', 'rel', 'class', 'type', 'data-copy'];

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
export function markdownToHtml(markdown) {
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
      const lang = escapeHtml(fence[2].trim().split(/\s+/, 1)[0] || 'teks');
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
      const escapedCode = escapeHtml(codeLines.join('\n'));
      html.push(
        `<div class="code-block">` +
        `<div class="code-header"><span>${lang}</span><button type="button" class="copy-btn" data-copy="1">Salin</button></div>` +
        `<pre><code>${escapedCode}</code></pre></div>`
      );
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
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    html.push(`<p>${para.map(parseInline).join('<br>')}</p>`);
  }

  return html.join('\n');
}

/**
 * Create a Shadow DOM host element for safely rendering agent Markdown output.
 * @returns {{ host: HTMLDivElement, update: (markdown: string) => void }}
 */
export function createMarkdownView() {
  const host = document.createElement('div');
  host.className = 'markdown-host';
  const shadow = host.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = SHADOW_STYLES;
  const contentEl = document.createElement('div');
  contentEl.className = 'markdown-content';
  shadow.append(styleEl, contentEl);

  // Delegate copy button clicks inside shadow root
  contentEl.addEventListener('click', async (event) => {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || target.dataset.copy !== '1') return;
    const block = target.closest('.code-block');
    const codeText = block?.querySelector('pre code')?.textContent ?? '';
    if (!codeText) return;
    try {
      await navigator.clipboard?.writeText?.(codeText);
      const prev = target.textContent;
      target.textContent = 'Tersalin';
      setTimeout(() => { target.textContent = prev || 'Salin'; }, 1400);
    } catch {
      target.textContent = 'Gagal';
      setTimeout(() => { target.textContent = 'Salin'; }, 1400);
    }
  });

  let lastRendered = '';

  /**
   * Update rendered Markdown content safely.
   * @param {string} markdown
   */
  function update(markdown) {
    const next = typeof markdown === 'string' ? markdown : '';
    if (next === lastRendered) return;

    try {
      const cleanFragment = window.DOMPurify?.sanitize(markdownToHtml(next), {
        ALLOWED_TAGS,
        ALLOWED_ATTR,
        ALLOWED_URI_REGEXP: /^https:\/\//i,
        RETURN_DOM_FRAGMENT: true,
      });
      if (cleanFragment?.nodeType === 11 && (cleanFragment.childNodes.length || !next.trim())) {
        contentEl.replaceChildren(cleanFragment);
        lastRendered = next;
        return;
      }
    } catch {
      // Keep the reply readable when Markdown rendering is unavailable.
    }

    const plain = document.createElement('div');
    plain.className = 'plain-fallback';
    plain.textContent = next;
    contentEl.replaceChildren(plain);
    lastRendered = next;
  }

  return { host, update };
}
