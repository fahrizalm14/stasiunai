// Safe Markdown renderer using DOMPurify 3.5.0 inside an isolated Shadow DOM.
import { enhanceCallouts, enhanceCodeCopy, enhanceCodeFolding, enhanceTables } from './markdown-enhance.js';
import { renderMermaidEmbeds } from './markdown-mermaid.js';
import { renderMathEmbeds } from './markdown-math.js';
import { markdownToHtml } from './markdown-renderer.js';
import { SHADOW_STYLES } from './markdown-styles.js';

export { markdownToHtml } from './markdown-renderer.js';


const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li',
  'blockquote', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'div', 'span', 'button', 'input', 'details', 'summary',
];

const ALLOWED_ATTR = ['href', 'target', 'rel', 'title', 'class', 'type', 'align', 'start', 'checked', 'disabled', 'open', 'role'];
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

const FILE_EXT = /\.(?:m?[jt]sx?|cjs|json|md|txt|css|scss|html?|svg|py|rb|go|rs|java|kt|swift|c|h|cpp|sh|ya?ml|toml|sql|png|jpe?g|gif|webp|pdf|csv|tsv|xlsx?|docx|pptx|lock)$/i;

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
  // Code blocks the reader folded, by position; kept across re-renders so streaming never reopens them.
  const foldedBlocks = new Set();

  /** Typeset diagrams and formulas in place; both run again once their library or result is ready. */
  const renderEmbedsAgain = () => { if (globalThis.document === ownerDocument) renderEmbeds(); };
  function renderEmbeds() {
    renderMathEmbeds(contentEl, { onReady: renderEmbedsAgain });
    renderMermaidEmbeds(contentEl, { onSettled: renderEmbedsAgain });
  }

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
        enhanceCodeCopy(contentEl);
        enhanceCodeFolding(contentEl, foldedBlocks);
        enhanceTables(contentEl);
        enhanceCallouts(contentEl);
        renderEmbeds();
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
