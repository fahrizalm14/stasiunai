// Shared confirmation for a new message or a retry with network access.
import { t } from '../core/i18n/index.js';

export function createNetworkPermissionForm({ detail, confirmLabel, onConfirm, onCancel }) {
  const form = document.createElement('form');
  form.className = 'network-permission-form';
  form.setAttribute('aria-label', t('composer.network.form_aria'));

  const description = document.createElement('p');
  description.className = 'turn-dock-prompt';
  description.textContent = detail;

  const actions = document.createElement('div');
  actions.className = 'turn-dock-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'turn-dock-btn-ghost network-permission-cancel';
  cancel.textContent = t('composer.network.cancel');
  const confirm = document.createElement('button');
  confirm.type = 'submit';
  confirm.className = 'turn-dock-btn-primary';
  confirm.textContent = confirmLabel;

  cancel.addEventListener('click', onCancel);
  form.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || cancel.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (confirm.disabled) return;
    confirm.disabled = true;
    cancel.disabled = true;
    try {
      await onConfirm();
    } finally {
      confirm.disabled = false;
      cancel.disabled = false;
    }
  });

  actions.append(cancel, confirm);
  form.append(description, actions);
  return { form, cancel };
}
