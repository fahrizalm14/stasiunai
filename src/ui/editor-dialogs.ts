// Internal dialogs of the Code Editor: a two-button confirmation, and the Save / Discard / Cancel decision shown
// when a tab or a window with unsaved edits is closed. Both are native <dialog> elements inside the app shell.

import { t } from '../core/i18n/index.js';
import { manageDialog } from './dialog-lifecycle.js';
import { setButtonBusy } from './spinner.js';

export function createConfirmModal(host: HTMLElement) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog editor-modal-dialog';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';
  const bodyEl = document.createElement('p');
  bodyEl.className = 'dialog-body';
  const errorEl = document.createElement('p');
  errorEl.className = 'panel-status-msg is-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  cancelBtn.setAttribute('autofocus', '');
  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'btn-primary';
  footer.append(cancelBtn, confirmBtn);

  dialog.append(titleEl, bodyEl, errorEl, footer);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, titleEl, confirmBtn, 'editor-confirm-title');
  let handler: (() => Promise<void>) | null = null;
  let dismissed: (() => void) | null = null;

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    handler = null;
    const done = dismissed;
    dismissed = null;
    done?.();
  });
  cancelBtn.addEventListener('click', () => ctrl.close());
  confirmBtn.addEventListener('click', async () => {
    if (!handler || confirmBtn.disabled) return;
    errorEl.hidden = true;
    const label = confirmBtn.textContent;
    setButtonBusy(confirmBtn, true, t('editor.processing'));
    try {
      await handler();
      setButtonBusy(confirmBtn, false, label);
      ctrl.close();
    } catch (err) {
      setButtonBusy(confirmBtn, false, label);
      errorEl.textContent = err instanceof Error && err.message ? err.message : t('editor.error_generic');
      errorEl.hidden = false;
    }
  });

  const open = ({ title, body, confirmLabel, danger = false, onConfirm, onClose = null }: { title: string, body: string, confirmLabel: string, danger?: boolean, onConfirm: () => Promise<void>, onClose?: (() => void) | null }) => {
    dismissed?.();
    dismissed = onClose;
    titleEl.textContent = title;
    bodyEl.textContent = body;
    cancelBtn.textContent = t('editor.cancel');
    confirmBtn.textContent = confirmLabel;
    confirmBtn.className = danger ? 'btn-primary is-danger' : 'btn-primary';
    errorEl.hidden = true;
    handler = onConfirm;
    ctrl.open(cancelBtn);
  };
  open.destroy = () => dialog.remove();
  return open;
}

/** Ask before the editor opens a folder outside the chat. Dismissing the dialog in any way is a refusal. */
export function createAccessDialog(host: HTMLElement): (request: { name: string, folder: string }) => Promise<boolean> {
  const confirm = createConfirmModal(host);
  return ({ name, folder }) => new Promise(resolve => confirm({
    title: t('editor.access_title', { name }),
    body: t('editor.access_body', { folder }),
    confirmLabel: t('editor.access_allow'),
    onConfirm: async () => resolve(true),
    onClose: () => resolve(false),
  }));
}

/** Three-way decision for unsaved edits. Resolves to 'save', 'discard', or 'cancel'; dismissing the dialog
(Escape, clicking outside) is a cancel, so closing never loses edits by accident. */
export function createUnsavedDialog(host: HTMLElement) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog editor-modal-dialog editor-unsaved-dialog';
  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';
  const bodyEl = document.createElement('p');
  bodyEl.className = 'dialog-body';
  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  cancelBtn.setAttribute('autofocus', '');
  const discardBtn = document.createElement('button');
  discardBtn.type = 'button';
  discardBtn.className = 'btn-secondary is-danger';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'btn-primary';
  footer.append(cancelBtn, discardBtn, saveBtn);
  dialog.append(titleEl, bodyEl, footer);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, titleEl, saveBtn, 'editor-unsaved-title');
  let settle: ((choice: 'save'|'discard'|'cancel') => void) | null = null;
  const finish = (choice: 'save'|'discard'|'cancel') => {
    const done = settle;
    settle = null;
    done?.(choice);
    ctrl.close();
  };
  dialog.addEventListener('close', () => {
    // Any way of closing that did not pick Save or Discard keeps the edits.
    const done = settle;
    settle = null;
    done?.('cancel');
  });
  cancelBtn.addEventListener('click', () => finish('cancel'));
  discardBtn.addEventListener('click', () => finish('discard'));
  saveBtn.addEventListener('click', () => finish('save'));

  const open = ({ title, body, saveLabel }: { title: string, body: string, saveLabel?: string }) => new Promise<'save'|'discard'|'cancel'>(resolve => {
    settle?.('cancel');
    settle = resolve;
    titleEl.textContent = title;
    bodyEl.textContent = body;
    cancelBtn.textContent = t('editor.cancel');
    discardBtn.textContent = t('editor.discard_changes_btn');
    saveBtn.textContent = saveLabel ?? t('editor.save');
    ctrl.open(saveBtn);
  });
  open.destroy = () => {
    settle?.('cancel');
    settle = null;
    dialog.remove();
  };
  return open;
}
