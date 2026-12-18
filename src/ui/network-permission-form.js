// Network access choices for a failed turn.
import { t } from '../core/i18n/index.js';

export function createNetworkPermissionForm({ detail, onConfirm, onConfirmChat, onDeny }) {
  const form = document.createElement('form');
  form.className = 'network-permission-form';
  form.setAttribute('aria-label', t('composer.network.form_aria'));

  const description = document.createElement('p');
  description.className = 'turn-dock-prompt';
  description.textContent = detail;

  const actions = document.createElement('div');
  actions.className = 'turn-dock-actions';
  const deny = document.createElement('button');
  deny.type = 'button';
  deny.className = 'turn-dock-btn-ghost';
  deny.textContent = t('composer.network.deny');
  const confirm = document.createElement('button');
  confirm.type = 'submit';
  confirm.className = 'turn-dock-btn-primary';
  confirm.textContent = t('composer.network.allow_turn');

  const chat = document.createElement('button');
  chat.type = 'submit';
  chat.className = 'turn-dock-btn-ghost';
  chat.textContent = t('composer.network.allow_chat');

  deny.addEventListener('click', onDeny);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (confirm.disabled) return;
    confirm.disabled = true;
    deny.disabled = true;
    chat.disabled = true;
    try {
      await (event.submitter === chat ? onConfirmChat() : onConfirm());
    } finally {
      confirm.disabled = false;
      deny.disabled = false;
      chat.disabled = false;
    }
  });

  actions.append(confirm, chat, deny);
  form.append(description, actions);
  return { form };
}
