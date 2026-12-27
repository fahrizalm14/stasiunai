import { createUiButton } from './primitives.js';
import { t } from '../core/i18n/index.js';
import { createIcon } from './icons.js';
import type { PendingAttachment } from './attachments.js';

export interface ComposerAttachments {
  attachBar: HTMLDivElement;
  attachError: HTMLParagraphElement;
  fileInput: HTMLInputElement;
  showAttachError(message: string): void;
  setAttachments(next: PendingAttachment[]): void;
  getAttachments(): PendingAttachment[];
}

export function createComposerAttachments(
  card: HTMLElement,
  frame: HTMLElement,
  isReady: () => boolean,
  onFiles: (files: FileList | null | undefined) => unknown,
): ComposerAttachments {
  // Attachment chips bar & inline validation error
  const attachBar = document.createElement('div');
  attachBar.className = 'composer-attachments';
  attachBar.hidden = true;

  const attachError = document.createElement('p');
  attachError.className = 'composer-attach-error';
  attachError.setAttribute('role', 'alert');
  attachError.hidden = true;

  // Hidden file input for "Lampirkan file…"
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.hidden = true;
  fileInput.className = 'composer-file-input';
  fileInput.setAttribute('aria-hidden', 'true');
  fileInput.tabIndex = -1;

  let attachments: PendingAttachment[] = [];

  function renderAttachments(): void {
    attachBar.hidden = !attachments.length;
    if (!attachments.length) {
      attachBar.replaceChildren();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const att of attachments) {
      const chip = document.createElement('span');
      chip.className = 'attachment-chip';
      chip.title = att.name;

      const nameEl = document.createElement('span');
      nameEl.className = 'attachment-chip-name';
      nameEl.textContent = att.name;

      const removeBtn = createUiButton({ variant: 'custom', className: 'attachment-chip-remove' });
      removeBtn.setAttribute('aria-label', t('composer.attach.remove', { name: att.name }));
      removeBtn.appendChild(createIcon('x', { size: 12 }));
      removeBtn.addEventListener('click', () => {
        attachments = attachments.filter((item) => item.id !== att.id);
        renderAttachments();
      });

      let lead: Element = createIcon('file', { size: 13, className: 'attachment-chip-icon' });
      if (att.kind === 'image' && att.base64) {
        const thumb = document.createElement('img');
        thumb.className = 'attachment-chip-thumb';
        thumb.alt = '';
        thumb.src = `data:${att.mime};base64,${att.base64}`;
        lead = thumb;
      }
      chip.append(lead, nameEl, removeBtn);
      frag.appendChild(chip);
    }
    attachBar.replaceChildren(frag);
  }

  function showAttachError(message: string): void {
    attachError.textContent = message;
    attachError.hidden = !message;
  }

  fileInput.addEventListener('change', () => {
    void onFiles(fileInput.files);
    fileInput.value = '';
  });

  // Drag-and-drop file upload onto card
  let dragDepth = 0;
  card.addEventListener('dragenter', (event) => {
    if (!isReady()) return;
    event.preventDefault();
    dragDepth += 1;
    frame.classList.add('is-drag-over');
  });
  card.addEventListener('dragover', (event) => {
    if (!isReady()) return;
    event.preventDefault();
  });
  card.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) frame.classList.remove('is-drag-over');
  });
  card.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    frame.classList.remove('is-drag-over');
    if (!isReady()) return;
    const files = event.dataTransfer?.files;
    if (files?.length) void onFiles(files);
  });

  function setAttachments(next: PendingAttachment[]): void {
    attachments = next;
    renderAttachments();
  }

  return { attachBar, attachError, fileInput, showAttachError, setAttachments,
    getAttachments: () => attachments };
}
