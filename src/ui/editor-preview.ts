// Safe in-editor live preview for Markdown, HTML, SVG, and raster image files.
// Reuses StasiunAI's DOMPurify Shadow DOM Markdown view and sandboxed iframe helpers.

import { normalizePath, readImageDataUrl, resolveArtifactPath } from '../core/artifacts.js';
import { t } from '../core/i18n/index.js';
import { wrapHtmlDocument, wrapSvgDocument } from './artifact-doc.js';
import { createArtifactFrame } from './artifact-preview.js';
import { createMarkdownView } from './markdown.js';

const FRAME_DEBOUNCE_MS = 220;

const PREVIEW_EXTENSIONS = {
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.html': 'html',
  '.htm': 'html',
  '.svg': 'svg',
};

/**
 * Return the in-editor preview kind for a file path, or null when unsupported.
 * @param {string} filePath
 * @returns {'markdown' | 'html' | 'svg' | null}
 */
export function previewKindForPath(filePath) {
  if (typeof filePath !== 'string') return null;
  const base = filePath.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot).toLowerCase();
  return Object.hasOwn(PREVIEW_EXTENSIONS, ext) ? PREVIEW_EXTENSIONS[ext] : null;
}

/**
 * Create a live preview surface inside container for the active Code Editor document.
 * @param {HTMLElement} container
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   getCwd: () => string,
 * }} opts
 */
export function createEditorPreview(container, opts) {
  const doc = container.ownerDocument ?? document;
  const pane = doc.createElement('div');
  pane.className = 'editor-preview-pane';
  container.replaceChildren(pane);

  /** @type {ReturnType<typeof createMarkdownView> | null} */
  let mdView = null;
  /** @type {HTMLElement | null} */
  let mdWrap = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let frameTimer = null;
  /** @type {'markdown' | 'html' | 'svg' | 'image' | null} */
  let lastKind = null;
  let lastContent = '';
  let lastImageUrl = '';
  let lastAbsPath = '';
  let lastName = '';

  function cancelTimer() {
    if (frameTimer !== null) {
      clearTimeout(frameTimer);
      frameTimer = null;
    }
  }

  function clear() {
    cancelTimer();
    mdView?.cleanup();
    mdView = null;
    mdWrap = null;
    lastKind = null;
    lastContent = '';
    lastImageUrl = '';
    lastAbsPath = '';
    lastName = '';
    pane.replaceChildren();
  }

  function renderMarkdown(content, absPath, streaming) {
    cancelTimer();
    if (!mdView || !mdWrap || lastKind !== 'markdown' || lastAbsPath !== absPath) {
      mdView?.cleanup();
      const targetPath = absPath;
      const resolveImage = async src => {
        const platform = opts.getPlatform();
        if (!platform || !targetPath) return null;
        const home = normalizePath(await platform.fs.home());
        const cwd = normalizePath(opts.getCwd() || home, home);
        const folder = normalizePath(targetPath).replace(/\/[^/]*$/, '') || '/';
        return readImageDataUrl(platform, resolveArtifactPath(src, folder, home), { cwd, home });
      };
      mdView = createMarkdownView({ resolveImage });
      mdWrap = doc.createElement('div');
      mdWrap.className = 'editor-preview-md';
      mdWrap.appendChild(mdView.host);
      pane.replaceChildren(mdWrap);
    }
    mdView.update(content, streaming);
  }

  function renderFrame(kind, content, name) {
    if (mdView) {
      mdView.cleanup();
      mdView = null;
      mdWrap = null;
    }
    const wrapped = kind === 'svg' ? wrapSvgDocument(content) : wrapHtmlDocument(content);
    const frame = createArtifactFrame(`Pratinjau ${name || 'file'}`, { content: wrapped });
    frame.className = 'artifact-iframe editor-preview-frame';
    pane.replaceChildren(frame);
  }

  function renderImage(imageUrl, name) {
    if (mdView) {
      mdView.cleanup();
      mdView = null;
      mdWrap = null;
    }
    const wrap = doc.createElement('div');
    wrap.className = 'editor-preview-image-wrap';

    const bar = doc.createElement('div');
    bar.className = 'editor-preview-image-bar';

    const zoomBtn = doc.createElement('button');
    zoomBtn.type = 'button';
    zoomBtn.className = 'panel-btn-ghost editor-image-zoom-btn';
    zoomBtn.textContent = t('editor.image_actual_size');
    zoomBtn.setAttribute('aria-pressed', 'false');

    const meta = doc.createElement('span');
    meta.className = 'editor-preview-image-meta';

    const stage = doc.createElement('div');
    stage.className = 'editor-preview-image-stage';

    const img = doc.createElement('img');
    img.className = 'editor-preview-image';
    img.alt = name || '';
    img.src = imageUrl;
    img.addEventListener('load', () => {
      if (img.naturalWidth && img.naturalHeight) {
        meta.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
      }
    });

    zoomBtn.addEventListener('click', () => {
      const original = zoomBtn.getAttribute('aria-pressed') === 'false';
      zoomBtn.setAttribute('aria-pressed', String(original));
      zoomBtn.textContent = t(original ? 'editor.image_fit' : 'editor.image_actual_size');
      stage.classList.toggle('is-original-size', original);
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    });

    bar.append(zoomBtn, meta);
    stage.appendChild(img);
    wrap.append(bar, stage);
    pane.replaceChildren(wrap);
  }

  /**
   * Update the preview content. Markdown and images render immediately; HTML/SVG debounce during typing.
   * @param {{
   *   kind: 'markdown' | 'html' | 'svg' | 'image' | null,
   *   content?: string,
   *   imageUrl?: string,
   *   absPath: string,
   *   name: string,
   *   immediate?: boolean,
   * }} next
   */
  function update({ kind, content = '', imageUrl = '', absPath, name, immediate = false }) {
    if (!kind) {
      clear();
      return;
    }
    if (kind === 'image') {
      if (lastKind === 'image' && imageUrl === lastImageUrl && absPath === lastAbsPath && pane.children.length > 0) {
        return;
      }
      cancelTimer();
      lastKind = 'image';
      lastContent = '';
      lastImageUrl = imageUrl;
      lastAbsPath = absPath;
      lastName = name;
      renderImage(imageUrl, name);
      return;
    }

    const text = String(content ?? '');
    const unchanged = kind === lastKind && text === lastContent && absPath === lastAbsPath && name === lastName;
    if (unchanged && pane.children.length > 0 && !immediate) return;

    lastKind = kind;
    lastContent = text;
    lastImageUrl = '';
    lastAbsPath = absPath;
    lastName = name;

    if (kind === 'markdown') {
      renderMarkdown(text, absPath, !immediate);
      return;
    }

    cancelTimer();
    if (immediate) {
      renderFrame(kind, text, name);
      return;
    }
    frameTimer = setTimeout(() => {
      frameTimer = null;
      if (lastKind === kind) renderFrame(kind, lastContent, lastName);
    }, FRAME_DEBOUNCE_MS);
  }

  function refreshTheme() {
    if (lastKind === 'html') {
      cancelTimer();
      renderFrame('html', lastContent, lastName);
    }
  }

  return {
    el: pane,
    update,
    refreshTheme,
    clear,
    destroy: clear,
  };
}
