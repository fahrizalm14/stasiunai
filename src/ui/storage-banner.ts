import { createUiButton, createUiSelect } from './primitives.js';
import { getLocale, t } from '../core/i18n/index.js';
import { BACKUP_FILE, type RecoveryBackup } from '../core/store/open-app-store.js';
import type { Platform } from '../platform/contract.js';
import { manageDialog } from './dialog-lifecycle.js';
import type { createPersistence } from './persist.js';
import type { createChatTurns } from './turns.js';

function button(label: string): HTMLButtonElement {
  const element = createUiButton({ variant: 'custom', className: 'btn btn-secondary' });
  element.textContent = t(label);
  return element;
}

function backupLabel(backup: RecoveryBackup): string {
  const date = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'long', timeStyle: 'short' }).format(backup.timestamp);
  if (backup.file === BACKUP_FILE) return t('storage.backup_before_tauri', { date });
  return backup.file.includes('/pre-migration-') ? t('storage.backup_before_update', { date }) : date;
}

export function createStorageBanner(
  host: HTMLElement,
  persistence: ReturnType<typeof createPersistence>,
  saves: ReturnType<typeof createChatTurns>['saveRetries'],
  getPlatform: () => Platform | null,
  ready: () => void,
) {
  const el = document.createElement('div');
  el.className = 'storage-banner';
  el.hidden = true;
  const message = document.createElement('span');
  message.setAttribute('role', 'status');
  const saveMessage = document.createElement('span');
  saveMessage.setAttribute('role', 'status');
  const retryOpen = button('storage.retry');
  const openFolder = button('storage.open_folder');
  const restore = button('storage.restore');
  const retrySave = button('storage.retry_save');
  el.append(message, ' ', retryOpen, ' ', openFolder, ' ', restore, ' ', saveMessage, ' ', retrySave);

  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog panel-confirm-dialog';
  const title = document.createElement('h2');
  title.className = 'dialog-title';
  const description = document.createElement('p');
  description.className = 'dialog-body';
  const error = document.createElement('p');
  error.className = 'form-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const actions = document.createElement('div');
  actions.className = 'dialog-footer';
  const cancel = button('storage.cancel');
  const confirm = button('storage.restore');
  confirm.className = 'btn btn-primary';
  actions.append(cancel, confirm);
  const choice = createUiSelect({
    options: [], ariaLabel: t('storage.restore_choose'), className: 'storage-backup-select',
    onChange: value => choose(value),
  });
  dialog.append(title, description, choice.el, error, actions);
  host.append(dialog);
  const controller = manageDialog(dialog, title, confirm, 'storage-restore-title');
  let approved: RecoveryBackup | null = null;
  let offered: RecoveryBackup[] = [];
  let folderError = '';

  function choose(file: string) {
    approved = offered.find(backup => backup.file === file) ?? null;
    if (!approved) return;
    description.textContent = t('storage.restore_description', { date: backupLabel(approved) });
  }

  cancel.onclick = controller.close;
  restore.onclick = () => {
    offered = persistence.storageIssue().backups;
    const [latest] = offered;
    if (!latest) return;
    choice.setOptions(offered.map(backup => ({ value: backup.file, label: backupLabel(backup) })));
    choice.value = latest.file;
    choice.trigger.setAttribute('aria-label', t('storage.restore_choose'));
    choice.el.hidden = offered.length < 2;
    title.textContent = t('storage.restore_title');
    choose(latest.file);
    cancel.textContent = t('storage.cancel');
    confirm.textContent = t('storage.restore');
    error.hidden = true;
    controller.open(cancel);
  };
  confirm.onclick = async () => {
    const platform = getPlatform();
    if (!platform || !approved || confirm.disabled) return;
    confirm.disabled = cancel.disabled = choice.disabled = true;
    error.hidden = true;
    try {
      await persistence.recover(platform, approved);
      ready();
      confirm.disabled = false;
      controller.close();
    } catch {
      error.textContent = persistence.storageIssue().message;
      error.hidden = false;
    } finally {
      confirm.disabled = cancel.disabled = choice.disabled = false;
    }
  };
  retryOpen.onclick = async () => {
    const platform = getPlatform();
    if (!platform) return;
    folderError = '';
    await persistence.init(platform);
    ready();
  };
  openFolder.onclick = async () => {
    const { folder } = persistence.storageIssue();
    try {
      await getPlatform()?.app.openPath(folder);
    } catch {
      folderError = t('storage.open_folder_failed', { folder });
      const current = persistence.storageIssue();
      message.textContent = `${current.message} ${folderError}`;
    }
  };
  retrySave.onclick = () => void saves.retry();

  return {
    el,
    render(historyError: string, restoringQueue: boolean) {
      const issue = persistence.storageIssue();
      const save = saves.status();
      message.textContent = issue.message ? [issue.message, folderError].filter(Boolean).join(' ')
        : historyError || (restoringQueue ? t('composer.restoring_queue') : '');
      saveMessage.textContent = save.pending ? t(save.full ? 'storage.disk_full' : 'storage.save_failed') : '';
      retryOpen.textContent = t('storage.retry');
      openFolder.textContent = t('storage.open_folder');
      restore.textContent = t('storage.restore');
      retrySave.textContent = t('storage.retry_save');
      retryOpen.hidden = !issue.message || issue.code === 'EDBCORRUPT' || issue.code === 'EDBNEWER';
      openFolder.hidden = issue.code !== 'EDBCORRUPT' && issue.code !== 'EDBACCESS';
      restore.hidden = !issue.backups.length;
      retrySave.hidden = !save.pending;
      retrySave.disabled = save.retrying;
      el.classList.toggle('is-loading', restoringQueue && !issue.message && !historyError && !save.pending);
      el.hidden = !message.textContent && !save.pending;
    },
  };
}
