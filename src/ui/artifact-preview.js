import { checkedArtifactPath, getArtifactKind, readArtifactText, readImageDataUrl } from '../core/artifacts.js';
import { createMarkdownView } from './markdown.js';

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

export async function renderFilePreview(platform, item, snapshotPath, scope, onOpen) {
  if (item.kind === 'pdf') {
    await checkedArtifactPath(platform, item.path, scope, { file: true });
    const box = document.createElement('div');
    box.className = 'panel-empty artifact-pdf-box';
    const note = document.createElement('p');
    note.textContent = 'Pratinjau PDF tidak ditampilkan di panel.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'panel-btn-primary';
    btn.textContent = 'Buka di aplikasi';
    btn.addEventListener('click', onOpen);
    box.append(note, btn);
    return box;
  }

  if (item.kind === 'image') {
    const dataUrl = await readImageDataUrl(platform, item.path, scope);
    const wrap = document.createElement('div');
    wrap.className = 'artifact-image-wrap';
    const img = document.createElement('img');
    img.className = 'artifact-image';
    img.alt = item.name;
    img.src = dataUrl;
    wrap.appendChild(img);
    return wrap;
  }

  const content = await readArtifactText(platform, snapshotPath || item.path, scope);
  if (item.kind === 'markdown') {
    const md = createMarkdownView();
    md.update(content);
    const wrap = document.createElement('div');
    wrap.className = 'artifact-md-wrap';
    wrap.appendChild(md.host);
    return wrap;
  }
  return createArtifactFrame(`Pratinjau ${item.name}`, { content });
}
