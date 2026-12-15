// Confirmation dialog for worktree changes: moving an ongoing chat into a worktree, or removing one.

import { manageDialog } from './dialog-lifecycle.js';

/**
 * @typedef {{
 *   title: string,
 *   body: string[],
 *   reasons?: string[],
 *   confirmLabel?: string,
 *   danger?: boolean,
 *   onConfirm?: () => Promise<void> | void,
 * }} WorktreeDialogOptions
 */

/** @param {HTMLElement} host */
export function createWorktreeDialog(host) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog panel-confirm-dialog worktree-dialog';

  const title = document.createElement('h2');
  title.className = 'dialog-title';

  const body = document.createElement('div');
  body.className = 'dialog-body worktree-dialog-body';

  const error = document.createElement('p');
  error.className = 'panel-status-msg is-error';
  error.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'dialog-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';

  actions.append(cancelBtn, confirmBtn);
  dialog.append(title, body, error, actions);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, title, confirmBtn, 'worktree-dialog-title');
  cancelBtn.addEventListener('click', () => ctrl.close());

  /** @type {WorktreeDialogOptions | null} */
  let current = null;

  confirmBtn.addEventListener('click', async () => {
    if (!current?.onConfirm || confirmBtn.disabled) return;
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    error.hidden = true;
    try {
      await current.onConfirm();
      ctrl.close();
    } catch (failure) {
      error.textContent = failure?.message || 'Gagal mengubah folder kerja. Coba lagi.';
      error.hidden = false;
    } finally {
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
    }
  });

  return {
    el: dialog,
    /** @param {WorktreeDialogOptions} options */
    open(options) {
      current = options;
      title.textContent = options.title;
      const nodes = options.body.map(text => {
        const p = document.createElement('p');
        p.textContent = text;
        return p;
      });
      if (options.reasons?.length) {
        const list = document.createElement('ul');
        list.className = 'worktree-dialog-reasons';
        for (const reason of options.reasons) {
          const item = document.createElement('li');
          item.textContent = reason;
          list.append(item);
        }
        nodes.push(list);
      }
      body.replaceChildren(...nodes);
      error.hidden = true;
      const canConfirm = Boolean(options.onConfirm);
      confirmBtn.hidden = !canConfirm;
      confirmBtn.textContent = options.confirmLabel ?? 'Lanjutkan';
      confirmBtn.className = options.danger ? 'btn-primary is-danger' : 'btn-primary';
      cancelBtn.textContent = canConfirm ? 'Batal' : 'Tutup';
      ctrl.open(cancelBtn);
    },
    close() { ctrl.close(); },
  };
}
