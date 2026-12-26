// Confirmation dialog before a chat is permanently deleted. Uses an in-page dialog, never window.confirm().

import { manageDialog } from './dialog-lifecycle.js';

export interface DeleteChatDialogHandlers {
  onConfirm: (id: string) => Promise<number | void> | void;
  onRetryCleanup?: () => Promise<number>;
}

export function createDeleteChatDialog(host: HTMLElement, { onConfirm, onRetryCleanup }: DeleteChatDialogHandlers) {
  let targetId: string | null = null;
  let deleted = false;

  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog panel-confirm-dialog';

  const title = document.createElement('h2');
  title.className = 'dialog-title';
  title.textContent = 'Hapus dari StasiunAI?';

  const desc = document.createElement('p');
  desc.className = 'dialog-body';

  const error = document.createElement('p');
  error.className = 'panel-status-msg is-error';
  error.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'dialog-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  cancelBtn.textContent = 'Batal';

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'btn-primary is-danger';
  confirmBtn.textContent = 'Hapus';

  actions.append(cancelBtn, confirmBtn);
  dialog.append(title, desc, error, actions);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, title, confirmBtn, 'delete-chat-title');
  cancelBtn.addEventListener('click', () => ctrl.close());

  async function confirm() {
    if (!targetId || confirmBtn.disabled) return;
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    error.hidden = true;
    try {
      const pending = deleted ? await onRetryCleanup?.() : await onConfirm(targetId);
      deleted = true;
      if (pending) {
        desc.textContent = 'Percakapan sudah dihapus dari StasiunAI.';
        error.textContent = 'Sebagian salinan file belum terhapus. Coba bersihkan lagi.';
        error.hidden = false;
        confirmBtn.textContent = 'Bersihkan lagi';
        cancelBtn.textContent = 'Tutup';
      } else {
        confirmBtn.disabled = false;
        ctrl.close();
      }
    } catch (failure) {
      const err = failure as { code?: string; message?: string } | null;
      const message = typeof err?.message === 'string' ? err.message : '';
      const blocking = err?.code === 'EBUSY' || message.startsWith('Hentikan agen');
      error.textContent = blocking ? message : 'Gagal menghapus percakapan. Coba lagi.';
      error.hidden = false;
    } finally {
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
    }
  }
  confirmBtn.addEventListener('click', () => void confirm());

  return {
    open(id: string, chatTitle: string) {
      targetId = id;
      deleted = false;
      confirmBtn.textContent = 'Hapus';
      cancelBtn.textContent = 'Batal';
      desc.textContent = `Percakapan "${chatTitle}", memori sesi, dan salinan milik chat akan dihapus. File proyek dan memori bersama tetap tersedia.`;
      error.hidden = true;
      ctrl.open(cancelBtn);
    },
  };
}
