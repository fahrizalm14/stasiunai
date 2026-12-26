// Full-size preview of a chat image, drawn over the transcript with the shared modal shell.
// Pixels come only from the caller's validated data URL; the panel button hands the file to the artifact panel.

import { t } from '../core/i18n/index.js';
import { manageDialog } from './dialog-lifecycle.js';

export interface ImageLightboxHandlers {
  onOpenPanel: (path: string) => void;
}

export interface ImageLightbox {
  /** @param path Absolute path of the image, shown as the title. @param url Validated data URL from the chat image loader. */
  open(path: string, url: string): void;
  close: () => void;
}

export function createImageLightbox(host: HTMLElement, { onOpenPanel }: ImageLightboxHandlers): ImageLightbox {
  let current = '';

  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog image-lightbox';

  const title = document.createElement('h2');
  title.className = 'dialog-title';

  const img = document.createElement('img');
  img.className = 'image-lightbox-img';

  const actions = document.createElement('div');
  actions.className = 'dialog-footer';

  const panelBtn = document.createElement('button');
  panelBtn.type = 'button';
  panelBtn.className = 'btn-secondary';
  panelBtn.textContent = t('chat.ui.24');

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn-primary';
  closeBtn.textContent = t('chat.ui.63');

  actions.append(panelBtn, closeBtn);
  dialog.append(title, img, actions);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, title, closeBtn, 'image-lightbox-title');
  closeBtn.addEventListener('click', () => ctrl.close());
  panelBtn.addEventListener('click', () => {
    const path = current;
    ctrl.close();
    onOpenPanel(path);
  });
  // Drop the pixels once closed so a large image does not stay in memory.
  dialog.addEventListener('close', () => {
    current = '';
    img.removeAttribute('src');
  });

  return {
    open(path: string, url: string): void {
      current = path;
      const name = path.split('/').pop() || path;
      title.textContent = name;
      img.alt = `${t('chat.ui.64')}: ${name}`;
      img.src = url;
      ctrl.open(closeBtn);
    },
    close: ctrl.close,
  };
}
