import { createUiButton, createUiSelect } from './primitives.js';
import { checkedArtifactPath, getArtifactKind, getDeliveryKind, normalizePath, ArtifactTooLargeError, LARGE_TEXT_BYTES, PREVIEW_HEAD_BYTES, readArtifactTextPreview, readImageDataUrl, resolveArtifactPath } from '../core/artifacts.js';
import { wrapHtmlDocument, wrapSvgDocument } from './artifact-doc.js';
import { createMarkdownView } from './markdown.js';
import { putTauriPreview, removeTauriPreview } from '../platform/tauri.js';
import { t } from '../core/i18n/index.js';
import { formatBytes } from '../core/format-bytes.js';
import { createLargeTextPreview, createOpenInAppBox } from './artifact-large.js';

const nativePreviewUrls = new WeakMap<Element, string>();

export function releaseArtifactPreview(preview: Element | null) {
  // A full render requested from a large file's preview keeps its frame inside the wrapper.
  const nested = preview?.querySelector?.('iframe');
  if (nested && nested !== preview) releaseArtifactPreview(nested);
  const url = preview && nativePreviewUrls.get(preview);
  if (!url) return;
  nativePreviewUrls.delete(preview);
  void removeTauriPreview(url).catch(() => {});
}

export function createArtifactFrame(title: string, content: string, platform: import('../platform/contract.js').Platform | null) {
  const frame = document.createElement('iframe');
  frame.className = 'artifact-iframe';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('title', title);
  frame.referrerPolicy = 'no-referrer';
  if (platform?.kind === 'tauri') {
    return putTauriPreview(content).then(url => {
      frame.src = url;
      nativePreviewUrls.set(frame, url);
      return frame;
    });
  }
  frame.srcdoc = content;
  return frame;
}

export async function openArtifact(platform: import('../platform/contract.js').Platform, path: string, scope: Parameters<typeof checkedArtifactPath>[2], reveal: boolean) {
  const checkedPath = await checkedArtifactPath(platform, path, scope, { file: true });
  const kind = getDeliveryKind(path);
  if (!kind || getDeliveryKind(checkedPath) !== kind) throw new Error('Jenis file artifact berubah.');
  if (!reveal && getArtifactKind(path)) return platform.app.openPath(checkedPath);
  // Scripts open in the text editor and packages are shown in Finder, because the default app could run them.
  const flag = !reveal && kind === 'text' ? '-t' : '-R';
  const result = await platform.proc.run('/usr/bin/open', [flag, checkedPath]);
  if (result.code !== 0) throw new Error((result.stderr || '').trim() || 'Gagal menampilkan artifact di Finder.');
}

function renderMarkdownArtifact(content: string, resolveImage: (src: string) => Promise<string>) {
  const md = createMarkdownView({ resolveImage });
  md.update(content);
  const wrap = document.createElement('div');
  wrap.className = 'artifact-md-wrap';
  const headings = [...(md.host.shadowRoot?.querySelectorAll('h1, h2, h3') ?? [])]
    .filter(heading => heading.textContent.trim());

  if (headings.length > 1) {
    const toolbar = document.createElement('div');
    toolbar.className = 'artifact-reading-toolbar';
    const outline = createUiSelect({
      className: 'artifact-version-select artifact-outline',
      ariaLabel: 'Lompat ke bagian dokumen',
      options: [
        { value: '', label: 'Lompat ke bagian…' },
        ...headings.map((heading, index) => ({ value: String(index), label: heading.textContent.trim() })),
      ],
      onChange(value) {
        if (value !== '') headings[Number(value)]?.scrollIntoView({ block: 'start' });
      },
    });
    toolbar.appendChild(outline.el);
    wrap.appendChild(toolbar);
  }
  wrap.appendChild(md.host);
  return wrap;
}

function renderImageArtifact(name: string, dataUrl: string) {
  const wrap = document.createElement('div');
  wrap.className = 'artifact-image-wrap';
  const toolbar = document.createElement('div');
  toolbar.className = 'artifact-reading-toolbar';
  const scale = createUiButton({ variant: 'custom' });
  scale.textContent = 'Ukuran asli';
  scale.className = 'panel-btn-ghost';
  scale.setAttribute('aria-pressed', 'false');
  const stage = document.createElement('div');
  stage.className = 'artifact-image-stage';
  stage.tabIndex = 0;
  stage.setAttribute('role', 'region');
  stage.setAttribute('aria-label', 'Pratinjau gambar');
  const img = document.createElement('img');
  img.className = 'artifact-image';
  img.alt = name;
  img.src = dataUrl;
  scale.addEventListener('click', () => {
    const original = scale.getAttribute('aria-pressed') === 'false';
    scale.setAttribute('aria-pressed', String(original));
    stage.classList.toggle('is-original-size', original);
    stage.scrollLeft = stage.scrollTop = 0;
  });
  toolbar.appendChild(scale);
  stage.appendChild(img);
  wrap.append(toolbar, stage);
  return wrap;
}

/** Short status shown for a document whose content lives in the Editor window. */
export function createDocumentNote(text: string) {
  const note = document.createElement('p');
  note.className = 'panel-empty';
  note.textContent = text;
  return note;
}

type PreviewItem = Pick<import('../core/artifacts.js').ArtifactItem, 'path'|'kind'|'name'>;
type PreviewScope = NonNullable<Parameters<typeof checkedArtifactPath>[2]>;

export async function renderFilePreview(platform: import('../platform/contract.js').Platform, item: PreviewItem, snapshotPath: string | null | undefined, scope: PreviewScope, onOpen: () => void): Promise<HTMLElement> {
  if (item.kind === 'pdf' || item.kind === 'document') {
    await checkedArtifactPath(platform, snapshotPath || item.path, scope, { file: true });
    return createOpenInAppBox(t('panel.document.unavailable'), onOpen);
  }

  if (item.kind === 'binary') {
    await checkedArtifactPath(platform, snapshotPath || item.path, scope, { file: true });
    return createOpenInAppBox(t('artifact.no_preview'), onOpen, t('artifact.reveal'));
  }

  if (item.kind === 'image') {
    try {
      return renderImageArtifact(item.name, await readImageDataUrl(platform, snapshotPath || item.path, scope));
    } catch (err) {
      if (!(err instanceof ArtifactTooLargeError)) throw err;
      return createOpenInAppBox(t('artifact.too_large'), onOpen);
    }
  }

  const source = await readArtifactTextPreview(platform, snapshotPath || item.path, scope);
  if (source.oversize) {
    return createLargeTextPreview({ note: t('artifact.too_large_head'), head: source.head, onOpen });
  }
  const renderFull = () => renderText(platform, item, source.text, scope);
  if (source.bytes <= LARGE_TEXT_BYTES) return renderFull();
  return createLargeTextPreview({
    note: t('artifact.large_text', { size: formatBytes(source.bytes) }) + (item.kind === 'markdown' ? ` ${t('artifact.render_estimate')}` : ''),
    head: source.text.slice(0, PREVIEW_HEAD_BYTES),
    onOpen,
    renderFull,
    discard: releaseArtifactPreview,
  });
}

async function renderText(platform: import('../platform/contract.js').Platform, item: PreviewItem, content: string, scope: PreviewScope): Promise<HTMLElement> {
  if (item.kind === 'text') {
    const preview = document.createElement('pre');
    preview.className = 'artifact-md-wrap artifact-plain-text';
    preview.textContent = content;
    return preview;
  }
  if (item.kind === 'markdown') {
    // Relative image paths resolve next to the document and go through the same path checks as image artifacts.
    const folder = normalizePath(item.path).replace(/\/[^/]*$/, '') || '/';
    const resolveImage = (src: string) => readImageDataUrl(platform, resolveArtifactPath(src, folder, scope.home ?? ''), scope);
    return renderMarkdownArtifact(content, resolveImage);
  }
  const doc = item.kind === 'svg' ? wrapSvgDocument(content) : wrapHtmlDocument(content);
  return createArtifactFrame(`Pratinjau ${item.name}`, doc, platform);
}
