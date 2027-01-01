import { createUiButton, createUiInput } from './primitives.js';
import { t } from '../core/i18n/index.js';
import { manageDialog } from './dialog-lifecycle.js';
import { setButtonBusy } from './spinner.js';

export interface PromptModalOptions {
  title: string;
  label: string;
  initialValue?: string;
  confirmLabel: string;
  /** A rejection keeps the dialog open and shows its message. */
  onSubmit: (value: string) => Promise<void>;
  /** Called when the dialog closes without a successful submit. */
  onClose?: (() => void) | null;
}

export function createPromptModal(host: HTMLElement, idPrefix = 'editor-prompt') {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog editor-modal-dialog';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';

  const form = document.createElement('form');
  form.className = 'editor-modal-form';

  const labelEl = document.createElement('label');
  labelEl.className = 'dialog-label';
  const field = createUiInput({ id: `${idPrefix}-input`, className: 'editor-modal-field' });
  const input = field.input;
  input.classList.add('editor-modal-input');
  labelEl.setAttribute('for', input.id);

  const errorEl = document.createElement('p');
  errorEl.className = 'panel-status-msg is-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const cancelBtn = createUiButton({ variant: 'secondary', className: 'btn-secondary' });
  const submitBtn = createUiButton({ variant: 'primary', type: 'submit', className: 'btn-primary' });
  footer.append(cancelBtn, submitBtn);

  form.append(labelEl, field.el, errorEl, footer);
  dialog.append(titleEl, form);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, titleEl, submitBtn, `${idPrefix}-title`);
  let handler: ((value: string) => Promise<void>) | null = null;
  let dismissed: (() => void) | null = null;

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
    const submitLabel = submitBtn.textContent ?? '';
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

  const open = ({ title, label, initialValue = '', confirmLabel, onSubmit, onClose = null }: PromptModalOptions) => {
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
