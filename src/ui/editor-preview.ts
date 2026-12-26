// Safe in-editor live preview for Markdown, HTML, SVG, and raster image files.
// Reuses StasiunAI's DOMPurify Shadow DOM Markdown view and sandboxed iframe helpers.

import { normalizePath, readImageDataUrl, resolveArtifactPath } from '../core/artifacts.js';
import { t } from '../core/i18n/index.js';
import { wrapHtmlDocument, wrapSvgDocument } from './artifact-doc.js';
import { createArtifactFrame, releaseArtifactPreview } from './artifact-preview.js';
import { createMarkdownView } from './markdown.js';

const FRAME_DEBOUNCE_MS = 220;

const PREVIEW_EXTENSIONS: Record<string, Exclude<ReturnType<typeof previewKindForPath>, null>> = {
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.html': 'html',
  '.htm': 'html',
  '.svg': 'svg',
};

/** Return the in-editor preview kind for a file path, or null when unsupported. */
export function previewKindForPath(filePath: string): 'markdown' | 'html' | 'svg' | null {
  if (typeof filePath !== 'string') return null;
  const base = filePath.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot).toLowerCase();
  return Object.hasOwn(PREVIEW_EXTENSIONS, ext) ? PREVIEW_EXTENSIONS[ext] : null;
}

/** Create a live preview surface inside container for the active Code Editor document. */
export function createEditorPreview(container: HTMLElement, opts: {
  getPlatform: () => import('../platform/contract.js').Platform | null,
  getCwd: () => string,
}) {
  const doc = container.ownerDocument ?? document;
  const pane = doc.createElement('div');
  pane.className = 'editor-preview-pane';
  container.replaceChildren(pane);

  let mdView: ReturnType<typeof createMarkdownView> | null = null;
  let mdWrap: HTMLElement | null = null;
  let frameSequence = 0;
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let lastKind: 'markdown' | 'html' | 'svg' | 'image' | null = null;
  let lastContent = '';
  let lastImageUrl = '';
  let lastAbsPath = '';
  let lastName = '';

  function replacePreview(child?: Element) {
    releaseArtifactPreview(pane.firstElementChild);
    pane.replaceChildren(...(child ? [child] : []));
  }

  function cancelTimer() {
    frameSequence += 1;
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
    replacePreview();
  }

  function renderMarkdown(content: string, absPath: string, streaming: boolean) {
    cancelTimer();
    if (!mdView || !mdWrap || lastKind !== 'markdown' || lastAbsPath !== absPath) {
      mdView?.cleanup();
      const targetPath = absPath;
      const resolveImage = async (src: string) => {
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
      replacePreview(mdWrap);
    }
    mdView.update(content, streaming);
  }

  function renderFrame(kind: 'html' | 'svg', content: string, name: string) {
    if (mdView) {
      mdView.cleanup();
      mdView = null;
      mdWrap = null;
    }
    const wrapped = kind === 'svg' ? wrapSvgDocument(content) : wrapHtmlDocument(content);
    const sequence = ++frameSequence;
    const preview = createArtifactFrame(`Pratinjau ${name || 'file'}`, wrapped, opts.getPlatform());
    const mount = (frame: HTMLIFrameElement) => {
      if (sequence !== frameSequence) {
        releaseArtifactPreview(frame);
        return;
      }
      frame.classList.add('editor-preview-frame');
      replacePreview(frame);
    };
    if (preview instanceof Promise) {
      void preview.then(mount, (error: unknown) => {
        if (sequence !== frameSequence) return;
        const message = doc.createElement('p');
        message.className = 'panel-empty is-error';
        message.textContent = error instanceof Error ? error.message : t('panel.remaining.1');
        replacePreview(message);
      });
    } else mount(preview);
  }

  function renderImage(imageUrl: string, name: string) {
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
    replacePreview(wrap);
  }

  /** Update the preview content. Markdown and images render immediately; HTML/SVG debounce during typing. */
  function update({ kind, content = '', imageUrl = '', absPath, name, immediate = false }: {
    kind: 'markdown' | 'html' | 'svg' | 'image' | null,
    content?: string,
    imageUrl?: string,
    absPath: string,
    name: string,
    immediate?: boolean,
  }) {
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
