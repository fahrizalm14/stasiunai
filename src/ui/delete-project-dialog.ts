import { manageDialog } from './dialog-lifecycle.js';
import { createUiButton } from './primitives.js';
import { setButtonBusy } from './spinner.js';

export interface DeleteProjectDialogHandlers {
  onConfirm: (id: string) => Promise<void>;
}

/** Confirmation before a project is removed from the app. Files on disk are never touched. */
export function createDeleteProjectDialog(host: HTMLElement, { onConfirm }: DeleteProjectDialogHandlers) {
  let targetId: string | null = null;

  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog panel-confirm-dialog';

  const title = document.createElement('h2');
  title.className = 'dialog-title';
  title.textContent = 'Hapus proyek?';

  const desc = document.createElement('p');
  desc.className = 'dialog-body';

  const error = document.createElement('p');
  error.className = 'panel-status-msg is-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'dialog-footer';
  const cancelBtn = createUiButton({ label: 'Batal', variant: 'secondary', className: 'btn-secondary' });
  const confirmBtn = createUiButton({ label: 'Hapus proyek', variant: 'primary', className: 'btn-primary is-danger' });
  actions.append(cancelBtn, confirmBtn);
  dialog.append(title, desc, error, actions);
  host.appendChild(dialog);

  const lifecycle = manageDialog(dialog, title, confirmBtn, 'delete-project-title');
  cancelBtn.addEventListener('click', () => lifecycle.close());

  async function confirm() {
    if (!targetId || confirmBtn.disabled) return;
    setButtonBusy(confirmBtn, true, 'Menghapus…');
    cancelBtn.disabled = true;
    error.hidden = true;
    let deleted = false;
    try {
      await onConfirm(targetId);
      deleted = true;
    } catch (failure) {
      error.textContent = failure instanceof Error ? failure.message : 'Gagal menghapus proyek. Coba lagi.';
      error.hidden = false;
    } finally {
      setButtonBusy(confirmBtn, false);
      cancelBtn.disabled = false;
    }
    if (deleted) lifecycle.close();
  }
  confirmBtn.addEventListener('click', () => void confirm());

  return {
    open(id: string, projectName: string) {
      targetId = id;
      desc.textContent = `Proyek "${projectName}" akan dihapus dari StasiunAI. Chat tetap tersimpan di luar proyek, dan semua file di folder proyek tetap di lokasi asal.`;
      error.hidden = true;
      lifecycle.open(cancelBtn);
    },
  };
}
