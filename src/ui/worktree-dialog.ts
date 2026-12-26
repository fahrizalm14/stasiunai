// Confirmation dialog for worktree changes: moving an ongoing chat into a worktree, or removing one.

import { manageDialog } from './dialog-lifecycle.js';

export interface WorktreeDialogOptions {
  title: string;
  body: string[];
  reasons?: string[];
  confirmLabel?: string;
  danger?: boolean;
  checkbox?: { label: string; checked?: boolean };
  onConfirm?: (checked: boolean) => Promise<void> | void;
  secondaryLabel?: string;
  secondaryDanger?: boolean;
  onSecondary?: () => Promise<void> | void;
}

export function createWorktreeDialog(host: HTMLElement) {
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

  const secondaryBtn = document.createElement('button');
  secondaryBtn.type = 'button';
  secondaryBtn.className = 'btn-secondary';
  secondaryBtn.hidden = true;

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';

  const checkRow = document.createElement('label');
  checkRow.className = 'form-checkbox-row';
  checkRow.hidden = true;
  const checkInput = document.createElement('input');
  checkInput.type = 'checkbox';
  checkInput.className = 'form-checkbox';
  const checkText = document.createElement('span');
  checkRow.append(checkInput, checkText);

  actions.append(cancelBtn, secondaryBtn, confirmBtn);
  dialog.append(title, body, error, actions);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, title, confirmBtn, 'worktree-dialog-title');
  cancelBtn.addEventListener('click', () => ctrl.close());

  let current: WorktreeDialogOptions | null = null;

  function setBusy(busy: boolean) {
    confirmBtn.disabled = busy;
    secondaryBtn.disabled = busy;
    cancelBtn.disabled = busy;
  }

  async function run(handler: ((checked: boolean) => Promise<void> | void) | undefined) {
    if (!handler || confirmBtn.disabled) return;
    setBusy(true);
    error.hidden = true;
    try {
      await handler(checkInput.checked);
      setBusy(false);
      ctrl.close();
    } catch (failure) {
      error.textContent = (failure instanceof Error ? failure.message : '') || 'Gagal mengubah folder kerja. Coba lagi.';
      error.hidden = false;
    } finally {
      setBusy(false);
    }
  }

  confirmBtn.addEventListener('click', () => void run(current?.onConfirm));
  secondaryBtn.addEventListener('click', () => void run(current?.onSecondary));

  return {
    el: dialog,
    open(options: WorktreeDialogOptions) {
      current = options;
      title.textContent = options.title;
      const nodes: HTMLElement[] = options.body.map(text => {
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
      checkRow.hidden = !options.checkbox;
      checkInput.checked = Boolean(options.checkbox?.checked);
      checkText.textContent = options.checkbox?.label ?? '';
      if (options.checkbox) nodes.push(checkRow);
      body.replaceChildren(...nodes);
      error.hidden = true;
      const canConfirm = Boolean(options.onConfirm);
      const canSecondary = Boolean(options.secondaryLabel && options.onSecondary);
      confirmBtn.hidden = !canConfirm;
      confirmBtn.textContent = options.confirmLabel ?? 'Lanjutkan';
      confirmBtn.className = options.danger ? 'btn-primary is-danger' : 'btn-primary';
      secondaryBtn.hidden = !canSecondary;
      secondaryBtn.textContent = options.secondaryLabel ?? '';
      secondaryBtn.className = options.secondaryDanger ? 'btn-secondary is-danger' : 'btn-secondary';
      cancelBtn.textContent = canConfirm || canSecondary ? 'Batal' : 'Tutup';
      setBusy(false);
      ctrl.open(cancelBtn);
    },
    close() { ctrl.close(); },
  };
}
