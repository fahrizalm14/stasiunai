import { t } from '../core/i18n/index.js';
import { manageDialog } from './dialog-lifecycle.js';
import { setButtonBusy } from './spinner.js';

export function createPromptModal(host, idPrefix = 'editor-prompt') {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog editor-modal-dialog';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';

  const form = document.createElement('form');
  form.className = 'editor-modal-form';

  const labelEl = document.createElement('label');
  labelEl.className = 'dialog-label';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'panel-input editor-modal-input';
  input.id = `${idPrefix}-input`;
  labelEl.setAttribute('for', input.id);

  const errorEl = document.createElement('p');
  errorEl.className = 'panel-status-msg is-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'btn-primary';
  footer.append(cancelBtn, submitBtn);

  form.append(labelEl, input, errorEl, footer);
  dialog.append(titleEl, form);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, titleEl, submitBtn, `${idPrefix}-title`);
  /** @type {((value: string) => Promise<void>) | null} */
  let handler = null;
  /** @type {(() => void) | null} */
  let dismissed = null;

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    handler = null;
    const done = dismissed;
    dismissed = null;
    done?.();
  });
  cancelBtn.addEventListener('click', () => ctrl.close());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!handler || submitBtn.disabled) return;
    const value = input.value.trim();
    errorEl.hidden = true;
    const submitLabel = submitBtn.textContent;
    setButtonBusy(submitBtn, true, t('editor.processing'));
    try {
      await handler(value);
      dismissed = null;
      setButtonBusy(submitBtn, false, submitLabel);
      ctrl.close();
    } catch (err) {
      setButtonBusy(submitBtn, false, submitLabel);
      errorEl.textContent = err instanceof Error && err.message ? err.message : t('editor.error_generic');
      errorEl.hidden = false;
      input.focus?.();
    }
  });

  const open = ({ title, label, initialValue = '', confirmLabel, onSubmit, onClose = null }) => {
    dismissed?.();
    dismissed = onClose;
    titleEl.textContent = title;
    labelEl.textContent = label;
    input.value = initialValue;
    cancelBtn.textContent = t('editor.cancel');
    submitBtn.textContent = confirmLabel;
    errorEl.hidden = true;
    handler = onSubmit;
    ctrl.open(input);
    input.select?.();
  };
  open.destroy = () => {
    const done = dismissed;
    dismissed = null;
    handler = null;
    done?.();
    dialog.remove();
  };
  return open;
}
