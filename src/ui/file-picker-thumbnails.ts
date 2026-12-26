import { getImageMime, readRasterImageDataUrl } from '../core/artifacts.js';
import { isCredentialPath, resolveSafePath } from '../core/workspace-editor.js';

const MAX_CONCURRENT_READS = 3;

type PreviewRequest = {
  button: HTMLButtonElement,
  platform: import('../platform/contract.js').Platform,
  folder: string,
  entry: import('../platform/contract.js').DirEntry,
};

/** Load previews near the viewport and keep the file icon when a preview fails. */
export function createFilePickerThumbnails(root: HTMLElement) {
  const observed: Map<Element, PreviewRequest> = new Map();
  const pending: Map<Element, PreviewRequest> = new Map();
  let generation = 0;
  let running = 0;

  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    for (const { isIntersecting, target } of entries) {
      const request = observed.get(target);
      if (!isIntersecting || !request) continue;
      observer?.unobserve(target);
      pending.set(target, request);
      observed.delete(target);
    }
    loadPending();
  }, { root, rootMargin: '80px' }) : null;

  async function loadPreview(icon: Element, { button, platform, folder, entry }: PreviewRequest, seq: number) {
    try {
      const safe = await resolveSafePath(platform, folder, entry.name, { file: true });
      if (seq !== generation || safe.isSymlinked || isCredentialPath(safe.path)) return;
      const src = await readRasterImageDataUrl(platform, safe.path);
      if (seq !== generation || !icon.isConnected) return;
      const image = document.createElement('img');
      image.className = 'folder-entry-preview';
      image.alt = '';
      image.hidden = true;
      image.addEventListener('load', () => {
        image.hidden = false;
        icon.setAttribute('hidden', '');
      }, { once: true });
      image.addEventListener('error', () => image.remove(), { once: true });
      button.insertBefore(image, icon);
      image.src = src;
    } catch {
      // A missing, unsupported, or unreadable image keeps its file icon.
    }
  }

  function loadPending() {
    while (running < MAX_CONCURRENT_READS && pending.size) {
      const next = pending.entries().next();
      if (next.done) break;
      const [icon, item] = next.value;
      pending.delete(icon);
      running++;
      void loadPreview(icon, item, generation).finally(() => {
        running--;
        loadPending();
      });
    }
  }

  return {
    add(button: HTMLButtonElement, icon: Element, platform: PreviewRequest['platform'] | null, folder: string, entry: PreviewRequest['entry']) {
      if (!platform || entry.isSymbolicLink || !getImageMime(entry.name)) return;
      const item = { button, platform, folder, entry };
      if (observer) {
        observed.set(icon, item);
        observer.observe(icon);
      } else {
        pending.set(icon, item);
        loadPending();
      }
    },
    clear() {
      generation++;
      observer?.disconnect();
      observed.clear();
      pending.clear();
    },
  };
}
