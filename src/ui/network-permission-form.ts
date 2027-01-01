import { createUiButton } from './primitives.js';
// Network access choices for a failed turn.
import { t } from '../core/i18n/index.js';

export interface NetworkPermissionFormOptions {
  detail: string;
  onConfirm: () => unknown;
  onConfirmChat: () => unknown;
  onDeny: () => unknown;
  aria?: string;
}

export function createNetworkPermissionForm({
  detail,
  onConfirm,
  onConfirmChat,
  onDeny,
  aria = t('composer.network.form_aria'),
}: NetworkPermissionFormOptions): { form: HTMLFormElement } {
  const form = document.createElement('form');
  form.className = 'network-permission-form';
  form.setAttribute('aria-label', aria);

  const description = document.createElement('p');
  description.className = 'turn-dock-prompt';
  description.textContent = detail;

  const actions = document.createElement('div');
  actions.className = 'turn-dock-actions';
  const deny = createUiButton({ variant: 'secondary', size: 'sm', className: 'turn-dock-btn-ghost' });
  deny.textContent = t('composer.network.deny');
  const confirm = createUiButton({ variant: 'primary', size: 'sm', type: 'submit', className: 'turn-dock-btn-primary' });
  confirm.textContent = t('composer.network.allow_turn');

  const chat = createUiButton({ variant: 'secondary', size: 'sm', type: 'submit', className: 'turn-dock-btn-ghost' });
  chat.textContent = t('composer.network.allow_chat');

  const status = document.createElement('p');
  status.className = 'turn-dock-status';
  status.setAttribute('role', 'status');
  status.hidden = true;

  async function decide(action: () => unknown): Promise<void> {
    if (confirm.disabled) return;
    confirm.disabled = deny.disabled = chat.disabled = true;
    form.setAttribute('aria-busy', 'true');
    status.textContent = t('composer.network.pending');
    status.hidden = false;
    try {
      if (await action() !== false) {
        status.hidden = true;
        return;
      }
    } catch {
      // Keep the original choices available if persistence or enqueueing failed.
    } finally {
      form.setAttribute('aria-busy', 'false');
    }
    status.textContent = t('composer.network.failed');
    confirm.disabled = deny.disabled = chat.disabled = false;
  }

  deny.addEventListener('click', () => decide(onDeny));
  form.addEventListener('submit', async (event: SubmitEvent) => {
    event.preventDefault();
    await decide(event.submitter === chat ? onConfirmChat : onConfirm);
  });

  actions.append(confirm, chat, deny);
  form.append(description, actions, status);
  return { form };
}
