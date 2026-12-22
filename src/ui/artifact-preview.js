import { checkedArtifactPath, getArtifactKind, normalizePath, readArtifactText, readImageDataUrl, resolveArtifactPath } from '../core/artifacts.js';
import { wrapHtmlDocument, wrapSvgDocument } from './artifact-doc.js';
import { createMarkdownView } from './markdown.js';
import { documentKindForPath } from '../core/documents/document-kinds.js';

export function createArtifactFrame(title, { url, content }) {
  const frame = document.createElement('iframe');
  frame.className = 'artifact-iframe';
  frame.setAttribute('sandbox', url ? 'allow-scripts allow-forms' : 'allow-scripts');
  frame.setAttribute('title', title);
  frame.referrerPolicy = 'no-referrer';
  if (url) frame.src = url;
  else frame.srcdoc = content;
  return frame;
}

export async function openArtifact(platform, path, scope, reveal) {
  const checkedPath = await checkedArtifactPath(platform, path, scope, { file: true });
  const kind = getArtifactKind(path);
  if (!kind || getArtifactKind(checkedPath) !== kind) throw new Error('Jenis file artifact berubah.');
  if (!reveal) return platform.app.openPath(checkedPath);
  const result = await platform.proc.run('/usr/bin/open', ['-R', checkedPath]);
  if (result.code !== 0) throw new Error((result.stderr || '').trim() || 'Gagal menampilkan artifact di Finder.');
}

function renderMarkdownArtifact(content, resolveImage) {
  const md = createMarkdownView({ resolveImage });
  md.update(content);
  const wrap = document.createElement('div');
  wrap.className = 'artifact-md-wrap';
  const headings = [...md.host.shadowRoot.querySelectorAll('h1, h2, h3')]
    .filter(heading => heading.textContent.trim());

  if (headings.length > 1) {
    const toolbar = document.createElement('div');
    toolbar.className = 'artifact-reading-toolbar';
    const outline = document.createElement('select');
    outline.className = 'artifact-version-select artifact-outline';
    outline.setAttribute('aria-label', 'Lompat ke bagian dokumen');
    const prompt = document.createElement('option');
    prompt.value = '';
    prompt.textContent = 'Lompat ke bagian…';
    outline.appendChild(prompt);
    headings.forEach((heading, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = heading.textContent.trim();
      outline.appendChild(option);
    });
    outline.addEventListener('change', () => {
      if (outline.value !== '') headings[Number(outline.value)]?.scrollIntoView({ block: 'start' });
    });
    toolbar.appendChild(outline);
    wrap.appendChild(toolbar);
  }
  wrap.appendChild(md.host);
  return wrap;
}

function renderImageArtifact(name, dataUrl) {
  const wrap = document.createElement('div');
  wrap.className = 'artifact-image-wrap';
  const toolbar = document.createElement('div');
  toolbar.className = 'artifact-reading-toolbar';
  const scale = document.createElement('button');
  scale.type = 'button';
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

// Registered artifact kinds that also have a document editor (CSV, PDF) get an
// "Sunting di Editor" action; it opens the file in the workspace editor when it is
// inside the active folder.
function editButton(item, onEdit) {
  if (!onEdit || !documentKindForPath(item.path)) return null;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'panel-btn-ghost artifact-edit-doc-btn';
  btn.textContent = 'Sunting di Editor';
  btn.addEventListener('click', () => void onEdit(item.path));
  return btn;
}

export async function renderFilePreview(platform, item, snapshotPath, scope, onOpen, onEdit) {
  if (item.kind === 'pdf') {
    await checkedArtifactPath(platform, item.path, scope, { file: true });
    const box = document.createElement('div');
    box.className = 'panel-empty artifact-pdf-box';
    const note = document.createElement('p');
    note.textContent = onEdit ? 'Baca, cari, dan beri anotasi PDF di Editor, atau buka di aplikasi bawaan perangkat.' : 'Baca PDF di aplikasi bawaan perangkat.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'panel-btn-primary';
    btn.textContent = 'Buka di aplikasi';
    btn.addEventListener('click', onOpen);
    const edit = editButton(item, onEdit);
    box.append(note, ...(edit ? [edit] : []), btn);
    return box;
  }

  if (item.kind === 'image') {
    const dataUrl = await readImageDataUrl(platform, item.path, scope);
    return renderImageArtifact(item.name, dataUrl);
  }

  const content = await readArtifactText(platform, snapshotPath || item.path, scope);
  if (item.kind === 'text') {
    const preview = document.createElement('pre');
    preview.className = 'artifact-md-wrap artifact-plain-text';
    preview.textContent = content;
    const edit = editButton(item, onEdit);
    if (!edit) return preview;
    const wrap = document.createElement('div');
    wrap.className = 'artifact-md-wrap';
    const toolbar = document.createElement('div');
    toolbar.className = 'artifact-reading-toolbar';
    toolbar.appendChild(edit);
    wrap.append(toolbar, preview);
    return wrap;
  }
  if (item.kind === 'markdown') {
    // Relative image paths resolve next to the document and go through the same path checks as image artifacts.
    const folder = normalizePath(item.path).replace(/\/[^/]*$/, '') || '/';
    const resolveImage = (src) => readImageDataUrl(platform, resolveArtifactPath(src, folder, scope.home), scope);
    return renderMarkdownArtifact(content, resolveImage);
  }
  const doc = item.kind === 'svg' ? wrapSvgDocument(content) : wrapHtmlDocument(content);
  return createArtifactFrame(`Pratinjau ${item.name}`, { content: doc });
}
