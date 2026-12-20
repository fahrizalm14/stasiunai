// Safe Markdown renderer using DOMPurify 3.5.0 inside an isolated Shadow DOM.
import { enableCopy } from './clipboard.js';
import { createIcon } from './icons.js';
import { markdownToHtml } from './markdown-renderer.js';

export { markdownToHtml } from './markdown-renderer.js';

const SHADOW_STYLES = `
:host {
  display: block;
  color: var(--text-primary, #111214);
  font-family: var(--font-sans, "Inter", "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  font-size: var(--markdown-font-size, 14px);
  font-weight: var(--weight-regular, 400);
  line-height: var(--markdown-line-height, 1.65);
  overflow-wrap: anywhere;
  min-width: 0;
  max-width: 100%;
}
p { margin: 0 0 0.75em; }
p:last-child { margin-bottom: 0; }
h1, h2, h3, h4, h5, h6 {
  margin: 1.1em 0 0.45em;
  line-height: 1.3;
  font-weight: var(--weight-medium, 500);
  letter-spacing: -0.01em;
  scroll-margin-block-start: var(--markdown-heading-offset, 0);
}
:is(h1, h2, h3, h4, h5, h6):first-child { margin-top: 0; }
h1 { font-size: var(--markdown-h1, 1.25rem); }
h2 { font-size: var(--markdown-h2, 1.12rem); }
h3 { font-size: var(--markdown-h3, 1.02rem); }
h1 { padding-bottom: var(--markdown-h1-rule, 0); border-bottom: var(--markdown-h1-border, 0); }
h4, h5, h6 { font-size: 14px; }
strong { font-weight: var(--weight-strong, 600); }
ul, ol { margin: 0 0 0.75em; padding-left: 1.4em; }
li { margin: 0.25em 0; }
li:has(> .md-check) { list-style: none; margin-left: -1.2em; }
.md-check { margin-inline-end: 0.45em; color: var(--accent); }
.md-image { color: var(--text-secondary); font-style: italic; }
.md-image::before { content: "🖼 "; font-style: normal; }
.md-link-local { border-bottom: 1px dotted var(--text-muted, #6b6f76); }
.md-link-local[role="link"] { color: var(--accent, #1a73e8); border-bottom-color: currentColor; cursor: pointer; }
.md-link-local[role="link"]:hover { border-bottom-style: solid; }
code.md-link-local { border-bottom: 0; }
code.md-link-local[role="link"]:hover { text-decoration: underline; }
.md-link-local[role="link"]:focus-visible { outline: 2px solid var(--accent, #1a73e8); outline-offset: 2px; border-radius: 2px; }
img.md-img { display: block; max-width: 100%; height: auto; margin: 0.8em 0; border-radius: 8px; border: 1px solid var(--border-subtle, rgba(0,0,0,0.08)); }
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
  min-width: 0;
  max-width: 100%;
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
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  background: transparent;
  color: var(--text-secondary, #3c3f44);
  border-radius: 6px;
  cursor: pointer;
}
.copy-btn:hover, .copy-btn:focus-visible {
  background: var(--surface-hover, #eef0f2);
  color: var(--text-primary, #111214);
}
.copy-btn[data-result="success"] { color: var(--accent, #1a73e8); }
.copy-btn[data-result="error"] { color: var(--danger, #c5221f); }
.copy-btn .ui-icon { display: none; }
.copy-btn:not([data-result="success"]):not([data-result="error"]) .copy-icon-idle,
.copy-btn[data-result="success"] .copy-icon-success,
.copy-btn[data-result="error"] .copy-icon-error { display: block; }
pre {
  margin: 0;
  padding: 0.85rem 1rem;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  overflow-wrap: normal;
  tab-size: 2;
  box-sizing: border-box;
  max-width: 100%;
}
pre code {
  background: transparent;
  padding: 0;
  font-size: 0.85rem;
  line-height: 1.55;
}
.table-scroll { margin: 0.8em 0; overflow-x: auto; overscroll-behavior-x: contain; }
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 14px;
}
th, td {
  overflow-wrap: normal;
  word-break: normal;
  text-align: left;
  padding: 0.45rem 0.65rem;
  border-bottom: 1px solid var(--border-divider, #e6e8eb);
}
th { font-weight: var(--weight-medium, 500); color: var(--text-primary, #111214); background: var(--surface-subtle); }
[align="center"] { text-align: center; }
[align="right"] { text-align: right; }
tbody tr:nth-child(even) { background: var(--surface-subtle); }
.hljs-keyword, .hljs-selector-tag, .hljs-meta { color: var(--accent); }
.hljs-string, .hljs-regexp, .hljs-addition { color: var(--syntax-string); }
.hljs-number, .hljs-literal, .hljs-attr, .hljs-built_in { color: var(--syntax-value); }
.hljs-title, .hljs-function > .hljs-title { color: var(--syntax-title); }
.hljs-comment { color: var(--text-muted); font-style: italic; }
.hljs-deletion { color: var(--danger); }
.plain-fallback {
  white-space: pre-wrap;
  margin: 0;
  font-family: inherit;
}
details {
  margin: 0.75em 0;
  border: 1px solid var(--border-divider, #e6e8eb);
  border-radius: var(--radius-sm, 6px);
  padding: 0 0.75rem;
}
details[open] {
  padding-bottom: 0.65rem;
}
summary {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  min-height: 36px;
  padding: 0.45rem 0;
  color: var(--text-secondary, #3c3f44);
  font-weight: var(--weight-medium, 500);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
summary::-webkit-details-marker { display: none; }
summary::before {
  content: '›';
  color: var(--text-muted, #6b6f76);
  transition: transform 120ms ease;
}
details[open] > summary::before { transform: rotate(90deg); }
summary:hover { color: var(--text-primary, #111214); }
summary:focus-visible { outline: 2px solid var(--accent, #1a73e8); outline-offset: 2px; }
@media (pointer: coarse) {
  summary { min-height: 44px; }
}
@media (prefers-reduced-motion: reduce) {
  summary::before { transition: none; }
}
`;

const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li',
  'blockquote', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'div', 'span', 'button', 'input', 'details', 'summary',
];

const ALLOWED_ATTR = ['href', 'target', 'rel', 'title', 'class', 'type', 'align', 'start', 'checked', 'disabled', 'open'];
const STREAM_RENDER_INTERVAL = 50;

/**
 * Create a Shadow DOM host element for safely rendering agent Markdown output.
 * @param {{ resolveImage?: (src: string, alt: string) => Promise<string|null>,
 *   onOpenLink?: (href: string) => void }} [options]
 *   Optional loader that turns a local image path into a validated data URL, and an opener for
 *   local (non-https) links; without it they stay plain text.
 * @returns {{ host: HTMLDivElement, update: (markdown: string, streaming?: boolean) => void, cleanup: () => void }}
 */
// A bare relative or absolute file path with an extension, optionally followed by :line.
const FILE_CODE = /^((?:\/|\.{1,2}\/|[\w@-][\w.@-]*\/)?(?:[\w.@-]+\/)*[\w@-][\w.@-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d+))?$/;

const FILE_EXT = /\.(?:m?[jt]sx?|cjs|json|md|txt|css|scss|html?|svg|py|rb|go|rs|java|kt|swift|c|h|cpp|sh|ya?ml|toml|sql|png|jpe?g|gif|webp|pdf|csv|lock)$/i;

export function createMarkdownView({ resolveImage, onOpenLink } = {}) {
  const host = document.createElement('div');
  host.className = 'markdown-host';
  const shadow = host.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = SHADOW_STYLES;
  const contentEl = document.createElement('div');
  contentEl.className = 'markdown-content';
  shadow.append(styleEl, contentEl);

  const ownerDocument = document;
  let lastRendered = '';
  let lastPaint = -Infinity;
  let pending = '';
  let timer = null;

  /** Replace placeholder spans with images the caller validated; remote and data URLs are never loaded. */
  async function hydrateImages(version) {
    for (const span of contentEl.querySelectorAll('.md-image')) {
      const src = span.getAttribute('title') || '';
      if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src)) continue;
      const alt = span.textContent || '';
      let dataUrl = null;
      try { dataUrl = await resolveImage(src, alt); } catch { dataUrl = null; }
      if (!dataUrl || globalThis.document !== ownerDocument || version !== lastRendered || !span.isConnected) continue;
      const img = ownerDocument.createElement('img');
      img.className = 'md-img';
      img.alt = alt;
      img.src = dataUrl;
      span.replaceWith(img);
    }
  }

  /**
   * Render Markdown content safely.
   * @param {string} markdown
   */
  function render(next) {
    if (globalThis.document !== ownerDocument || next === lastRendered) return;
    lastPaint = performance.now();

    try {
      const cleanFragment = window.DOMPurify?.sanitize(markdownToHtml(next), {
        ALLOWED_TAGS,
        ALLOWED_ATTR,
        ALLOW_DATA_ATTR: false,
        ALLOWED_URI_REGEXP: /^https:\/\//i,
        RETURN_DOM_FRAGMENT: true,
      });
      if (cleanFragment?.nodeType === 11 && (cleanFragment.childNodes.length || !next.trim())) {
        contentEl.replaceChildren(cleanFragment);
        for (const button of contentEl.querySelectorAll('.copy-btn')) {
          const code = button.closest('.code-block')?.querySelector('code');
          button.replaceChildren(
            createIcon('copy', { size: 15, className: 'copy-icon-idle' }),
            createIcon('check', { size: 15, className: 'copy-icon-success' }),
            createIcon('x', { size: 15, className: 'copy-icon-error' }),
          );
          enableCopy(button, () => code?.textContent || '', result => {
            button.dataset.result = result ?? '';
            button.title = result === 'success' ? 'Tersalin' : result === 'error' ? 'Gagal menyalin' : 'Salin kode';
            button.setAttribute('aria-label', button.title);
          });
        }
        if (onOpenLink) {
          // Inline code that names a file (`src/a.js`, `a.css:12`) opens like a local link.
          for (const code of contentEl.querySelectorAll('code')) {
            if (code.parentElement?.tagName === 'PRE') continue;
            const match = FILE_CODE.exec(code.textContent?.trim() ?? '');
            // Without a folder, only well-known extensions count (`info.path` is code, `README.md` a file).
            if (!match || (!match[1].includes('/') && !FILE_EXT.test(match[1]))) continue;
            code.classList.add('md-link-local');
            code.setAttribute('title', match[2] ? `${match[1]}#L${match[2]}` : match[1]);
          }
          // Rendered nodes are replaced on every update, so per-link listeners do not accumulate.
          for (const link of contentEl.querySelectorAll('.md-link-local')) {
            const open = () => onOpenLink(link.getAttribute('title') || '');
            link.setAttribute('role', 'link');
            link.tabIndex = 0;
            link.addEventListener('click', open);
            link.addEventListener('keydown', event => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              open();
            });
          }
        }
        lastRendered = next;
        if (resolveImage) void hydrateImages(next);
        return;
      }
    } catch {
      // Keep the reply readable when Markdown rendering is unavailable.
    }

    const plain = ownerDocument.createElement('div');
    plain.className = 'plain-fallback';
    plain.textContent = next;
    contentEl.replaceChildren(plain);
    lastRendered = next;
  }

  function cleanup() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  // Paint the first chunk immediately and coalesce later chunks into one render.
  // Settled messages and all other Markdown consumers still render synchronously.
  function update(markdown, streaming = false) {
    pending = typeof markdown === 'string' ? markdown : '';
    const remaining = STREAM_RENDER_INTERVAL - (performance.now() - lastPaint);
    if (!streaming || remaining <= 0) {
      cleanup();
      render(pending);
    } else if (timer === null && pending !== lastRendered) {
      timer = setTimeout(() => {
        timer = null;
        render(pending);
      }, remaining);
    }
  }

  return { host, update, cleanup };
}
