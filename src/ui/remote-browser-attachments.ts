import { imageMimeFor } from './attachments.js';
import { createPopover } from './popover.js';
import { createUiButton, createUiElement } from './primitives.js';
import { MAX_REMOTE_ATTACHMENTS, remoteAttachmentError } from './remote-attachments.js';

interface DraftFiles {
  items: { file: File; preview?: string }[];
  status: string;
  retry: boolean;
}

export function createRemoteBrowserAttachments(popover: ReturnType<typeof createPopover>, onChange: () => void, onRetry: () => void) {
  const drafts = new Map<string, DraftFiles>();
  let active = '';
  let pickerOwner = '';
  let locked = true;
  const el = createUiElement('div', 'remote-attachments');
  const items = createUiElement('ul', 'remote-attachment-list');
  const status = createUiElement('span', 'remote-attachment-status');
  status.setAttribute('role', 'status');
  const retry = createUiButton({ label: 'Coba lagi', size: 'sm', variant: 'ghost', onClick: onRetry });
  const button = createUiButton({ icon: 'paperclip', variant: 'ghost', className: 'remote-attachment-button' });
  button.setAttribute('aria-label', 'Tambah lampiran');
  button.setAttribute('aria-haspopup', 'menu');
  button.title = 'Tambah lampiran';
  button.hidden = true;

  const general = createUiElement('input');
  general.type = 'file';
  general.multiple = true;
  general.hidden = true;
  const camera = createUiElement('input');
  camera.type = 'file';
  camera.accept = 'image/*';
  camera.setAttribute('capture', 'environment');
  camera.hidden = true;

  const draft = (id: string) => {
    const existing = drafts.get(id);
    if (existing) return existing;
    const created: DraftFiles = { items: [], status: '', retry: false };
    drafts.set(id, created);
    return created;
  };

  function draw(): void {
    const current = drafts.get(active);
    items.replaceChildren();
    for (const item of current?.items ?? []) {
      const row = createUiElement('li', 'remote-attachment');
      if (item.preview) {
        const image = createUiElement('img', 'remote-attachment-preview');
        image.src = item.preview;
        image.alt = '';
        row.append(image);
      }
      const name = createUiElement('span', 'remote-attachment-name', item.file.name);
      name.title = item.file.name;
      const remove = createUiButton({ icon: 'x', size: 'sm', variant: 'ghost', onClick() {
        if (!current || locked) return;
        if (item.preview) URL.revokeObjectURL(item.preview);
        current.items = current.items.filter(candidate => candidate !== item);
        current.status = '';
        current.retry = false;
        onChange();
      } });
      remove.setAttribute('aria-label', `Hapus ${item.file.name}`);
      remove.disabled = locked;
      row.append(name, remove);
      items.append(row);
    }
    const message = current?.status ?? '';
    if (status.textContent !== message) status.textContent = message;
    retry.hidden = !current?.retry;
    retry.disabled = locked;
    el.hidden = button.hidden || (!items.children.length && !message);
  }

  function pick(input: HTMLInputElement): void {
    pickerOwner = active;
    input.click();
  }

  for (const input of [general, camera]) {
    input.addEventListener('change', () => {
      const selected = Array.from(input.files ?? []);
      input.value = '';
      if (locked || pickerOwner !== active || !selected.length) return;
      const current = draft(active);
      const message = selected.length + current.items.length > MAX_REMOTE_ATTACHMENTS
        ? 'Maksimal 5 lampiran untuk satu pesan.'
        : selected.map(file => remoteAttachmentError(file.name, file.size)).find(Boolean);
      current.status = message ?? '';
      current.retry = false;
      if (!message) {
        for (const file of selected) {
          current.items.push({ file, ...(imageMimeFor(file.name) ? { preview: URL.createObjectURL(file) } : {}) });
        }
      }
      onChange();
    });
  }

  button.addEventListener('click', () => popover.open({ anchor: button, preferAbove: true, items: [
    { label: 'Ambil foto', onSelect: () => pick(camera) },
    { label: 'Pilih foto atau file', onSelect: () => pick(general) },
  ] }));
  el.append(items, status, retry);

  function clear(id: string): void {
    for (const item of drafts.get(id)?.items ?? []) if (item.preview) URL.revokeObjectURL(item.preview);
    drafts.delete(id);
  }

  return {
    el, button, inputs: [general, camera], clear,
    clearAll() {
      for (const id of drafts.keys()) clear(id);
      pickerOwner = '';
    },
    files: (id: string) => drafts.get(id)?.items.map(item => item.file) ?? [],
    setStatus(id: string, message: string, canRetry = false) {
      const current = drafts.get(id);
      if (!current) return;
      current.status = message;
      current.retry = canRetry;
      if (id === active) draw();
    },
    render(id: string, enabled: boolean, disabled: boolean) {
      active = id;
      locked = disabled;
      button.hidden = !enabled;
      button.disabled = disabled;
      draw();
    },
  };
}
