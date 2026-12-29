import DOMPurify from 'dompurify';
import { basename, getImageMime } from '../core/artifact-kinds.js';
import { remoteArtifactKind } from '../core/remote/artifact-transfer.js';
import { markdownToHtml } from './markdown-renderer.js';
import { createUiButton, createUiElement } from './primitives.js';

export function createRemoteArtifactView(load: (conversationId: string, messageId: string, path: string) => Promise<Blob | null>) {
  const el = createUiElement('dialog', 'remote-artifact');
  const header = createUiElement('header', 'remote-diff-header');
  const title = createUiElement('h2');
  title.id = 'remote-artifact-title';
  el.setAttribute('aria-labelledby', title.id);
  header.append(title, createUiButton({ label: 'Tutup', size: 'sm', icon: 'x', onClick: close }));
  const body = createUiElement('div', 'remote-artifact-body');
  el.append(header, body);
  let generation = 0;
  let imageUrl: string | undefined;

  function cleanup(): void {
    generation++;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
    body.replaceChildren();
  }

  function close(): void {
    cleanup();
    if (el.open) el.close();
  }

  el.addEventListener('close', () => {
    if (!el.open) cleanup();
  });

  async function open(conversationId: string, messageId: string, path: string): Promise<void> {
    if (el.open) return;
    const request = ++generation;
    title.textContent = basename(path);
    const kind = remoteArtifactKind(path);
    body.textContent = kind ? 'Memuat artefak…' : 'Buka file ini di Mac.';
    el.showModal();
    if (!kind) return;
    try {
      const blob = await load(conversationId, messageId, path);
      if (request !== generation || !el.open) return;
      if (!blob) {
        body.textContent = 'Pratinjau tidak tersedia.';
        return;
      }
      if (kind === 'image') {
        const img = createUiElement('img');
        img.alt = basename(path);
        imageUrl = URL.createObjectURL(new Blob([blob], { type: getImageMime(path) ?? '' }));
        img.src = imageUrl;
        body.replaceChildren(img);
        return;
      }
      const text = await blob.text();
      if (request !== generation || !el.open) return;
      if (kind === 'markdown') {
        body.replaceChildren(DOMPurify.sanitize(markdownToHtml(text), {
          RETURN_DOM_FRAGMENT: true, USE_PROFILES: { html: true },
          FORBID_TAGS: ['img', 'iframe', 'style', 'form', 'input', 'button'],
          FORBID_ATTR: ['href', 'src', 'style'],
        }));
      } else if (kind === 'html') {
        const frame = createUiElement('iframe');
        frame.title = basename(path);
        frame.setAttribute('sandbox', '');
        frame.referrerPolicy = 'no-referrer';
        const html = DOMPurify.sanitize(text, {
          USE_PROFILES: { html: true, svg: true, svgFilters: true },
          FORBID_TAGS: ['base', 'meta', 'link', 'form', 'iframe', 'audio', 'video'],
          FORBID_ATTR: ['href', 'xlink:href', 'srcset', 'ping', 'action', 'formaction'],
        });
        frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'">${html}`;
        body.replaceChildren(createUiElement('p', 'remote-diff-note', 'Pratinjau HTML statis. Skrip dan interaksi dinonaktifkan.'), frame);
      } else {
        body.replaceChildren(createUiElement('pre', '', text));
      }
    } catch {
      if (request === generation && el.open) body.textContent = 'Pratinjau tidak tersedia.';
    }
  }

  return { el, open, close };
}
