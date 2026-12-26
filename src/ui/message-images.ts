// Inline image strips for chat messages: generated images (file steps) and uploaded images.
// Pixels come only from the caller's validated loader; nothing here fetches URLs.

const IMAGE_PATH = /^\/[^\n\0]+\.(?:png|jpe?g|gif|webp)$/i;
export { splitUploadedImages } from '../core/uploaded-images.js';

/**
 * Absolute image paths recorded as file steps (agent edits and generated images).
 * @param {{ kind?: string, detail?: unknown }[] | undefined} steps
 * @returns {string[]}
 */
export function imagePathsFromSteps(steps) {
  const seen = new Set();
  for (const step of steps ?? []) {
    if (step?.kind !== 'file' || typeof step.detail !== 'string') continue;
    const path = step.detail.trim();
    if (IMAGE_PATH.test(path)) seen.add(path);
  }
  return [...seen];
}

/**
 * @param {{ loadImage?: (path: string) => Promise<string>, onOpenImage?: (path: string) => void }} handlers
 */
export function createImageStrip(handlers) {
  const el = document.createElement('div');
  el.className = 'msg-images';
  el.hidden = true;
  /** @type {Map<string, HTMLElement>} */
  const cards = new Map();

  function addCard(path) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'msg-image-card';
    const name = path.split('/').pop() || path;
    button.title = name;
    button.setAttribute('aria-label', `Buka gambar ${name}`);
    button.addEventListener('click', () => handlers.onOpenImage?.(path));
    const img = document.createElement('img');
    img.alt = name;
    img.className = 'msg-image';
    button.append(img);
    cards.set(path, button);
    el.append(button);
    handlers.loadImage?.(path).then(url => { img.src = url; }, () => {
      button.classList.add('is-broken');
      img.remove();
      button.textContent = name;
    });
  }

  return {
    el,
    /** @param {string[]} paths */
    update(paths) {
      for (const path of paths) if (!cards.has(path)) addCard(path);
      el.hidden = cards.size === 0;
    },
  };
}
