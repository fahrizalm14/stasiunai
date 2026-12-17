import { readAttachment } from './attachments.js';
import { createIcon } from './icons.js';

export function createComposerAttachments(card, frame, isReady, onError = () => {}) {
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

  /** @type {import('./attachments.js').PendingAttachment[]} */
  let attachments = [];

  function renderAttachments() {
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

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'attachment-chip-remove';
      removeBtn.setAttribute('aria-label', `Hapus lampiran ${att.name}`);
      removeBtn.appendChild(createIcon('x', { size: 12 }));
      removeBtn.addEventListener('click', () => {
        attachments = attachments.filter((item) => item.id !== att.id);
        renderAttachments();
      });

      let lead = createIcon('file', { size: 13, className: 'attachment-chip-icon' });
      if (att.kind === 'image' && att.base64) {
        lead = document.createElement('img');
        lead.className = 'attachment-chip-thumb';
        lead.alt = '';
        lead.src = `data:${att.mime};base64,${att.base64}`;
      }
      chip.append(lead, nameEl, removeBtn);
      frag.appendChild(chip);
    }
    attachBar.replaceChildren(frag);
  }

  function showAttachError(message) {
    attachError.textContent = message;
    attachError.hidden = !message;
    onError(message);
  }

  /** @param {FileList | File[] | null | undefined} files */
  async function handleFiles(files) {
    if (!files || !files.length) return;
    showAttachError('');
    const errors = [];
    for (const file of Array.from(files)) {
      const result = await readAttachment(file);
      if (result.ok) {
        attachments.push(result.attachment);
      } else {
        errors.push(result.error);
      }
    }
    renderAttachments();
    if (errors.length) showAttachError(errors[0]);
  }

  fileInput.addEventListener('change', () => {
    void handleFiles(fileInput.files);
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
    if (files?.length) void handleFiles(files);
  });

  function setAttachments(next) {
    attachments = next;
    renderAttachments();
  }

  return { attachBar, attachError, fileInput, handleFiles, showAttachError, setAttachments,
    getAttachments: () => attachments };
}
