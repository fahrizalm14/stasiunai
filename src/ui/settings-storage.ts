// Settings "Penyimpanan" page: disk usage per type, database backups, the approval-first cleanup of old
// artifact versions, and the approval-first reset of browser data. Built from the shared settings layout (section, card, settings-row).

import type { CleanupPreview } from '../core/artifact-retention.js';
import type { BackupStatus } from '../core/store/backup.js';
import { formatBytes } from '../core/format-bytes.js';
import { getLocale, t } from '../core/i18n/index.js';
import type { StorageUsage } from '../core/storage-usage.js';
import { createUiButton } from './primitives.js';
import { setButtonBusy } from './spinner.js';
import { settingsSection } from './settings-section.js';

export interface StorageSettingsHandlers {
  measureStorage: () => Promise<StorageUsage[]>;
  previewCleanup: () => Promise<CleanupPreview>;
  runCleanup: () => Promise<void>;
  clearBrowserData?: () => Promise<void>;
  backups?: { status: () => Promise<BackupStatus>; create: () => Promise<void> };
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

/** One settings row: a label (with optional trailing controls) inside a card. */
function settingsRow(className: string, label: HTMLElement, ...trailing: HTMLElement[]): HTMLElement {
  const row = element('div', `form-field settings-row ${className}`);
  const meta = element('div', 'settings-row-meta');
  meta.append(label);
  row.append(meta, ...trailing);
  return row;
}

/** A label whose text can change between states; errors are marked with `is-error`. */
function messageLabel(text: string) {
  const label = element('span', 'form-label', text);
  const set = (next: string, error = false) => {
    label.textContent = next;
    label.className = error ? 'form-label is-error' : 'form-label';
  };
  return { label, set };
}

const sizeText = (bytes: number | null) => bytes === null ? t('storage_page.unknown') : formatBytes(bytes);

export function createStorageSettings(handlers: StorageSettingsHandlers) {
  const el = element('div', 'settings-page settings-storage');
  let sequence = 0;

  async function show(): Promise<void> {
    const current = ++sequence;
    el.replaceChildren(statusSection(t('storage_page.measuring')));
    try {
      const usage = await handlers.measureStorage();
      const preview = await handlers.previewCleanup();
      if (current !== sequence) return;
      const backups = handlers.backups;
      const status = await backups?.status();
      if (current !== sequence) return;
      const sections = [usageSection(usage)];
      if (backups && status) sections.push(backupSection(backups, status));
      sections.push(cleanupSection(preview));
      if (handlers.clearBrowserData) sections.push(browserSection(handlers.clearBrowserData));
      el.replaceChildren(...sections);
    } catch {
      if (current === sequence) el.replaceChildren(statusSection(t('storage_page.failed'), true));
    }
  }

  function statusSection(text: string, error = false): HTMLElement {
    const label = element('span', error ? 'form-label is-error' : 'form-label', text);
    return settingsSection(
      t('storage_page.usage_heading'),
      t('storage_page.usage_desc'),
      settingsRow('settings-storage-status', label),
    );
  }

  function usageSection(usage: StorageUsage[]): HTMLElement {
    const rows = usage.map(({ kind, bytes }) => settingsRow(
      'settings-storage-row',
      element('span', 'form-label', t(`storage_page.${kind}`)),
      element('span', 'settings-storage-size', sizeText(bytes)),
    ));
    return settingsSection(t('storage_page.usage_heading'), t('storage_page.usage_desc'), ...rows);
  }

  function backupSection(backups: NonNullable<StorageSettingsHandlers['backups']>, status: BackupStatus): HTMLElement {
    const text = status.lastAt === null ? t('storage_page.backup_none') : t('storage_page.backup_last', {
      date: new Intl.DateTimeFormat(getLocale(), { dateStyle: 'long', timeStyle: 'short' }).format(status.lastAt),
      count: status.count,
      size: formatBytes(status.bytes),
    });
    const message = messageLabel(text);
    const create = createUiButton({
      label: t('storage_page.backup_now'), size: 'sm', className: 'settings-backup-now',
      onClick: async () => {
        setButtonBusy(create, true, t('storage_page.backup_running'));
        try {
          await backups.create();
          await show();
        } catch {
          setButtonBusy(create, false);
          message.set(t('storage_page.backup_failed'), true);
        }
      },
    });
    const actions = element('div', 'settings-storage-actions');
    actions.append(create);
    return settingsSection(t('storage_page.backup_heading'), t('storage_page.backup_desc'),
      settingsRow('settings-storage-action settings-storage-backup', message.label, actions));
  }

  function cleanupSection(preview: CleanupPreview): HTMLElement {
    const heading = t('storage_page.cleanup_heading');
    const description = t('storage_page.limit');
    if (!preview.versions) {
      const label = element('span', 'form-label', t('storage_page.nothing'));
      return settingsSection(heading, description, settingsRow('settings-storage-action', label));
    }

    const params = { versions: preview.versions, files: preview.files, size: sizeText(preview.bytes) };
    const message = messageLabel(t('storage_page.summary', params));
    const actions = element('div', 'settings-storage-actions');
    const row = settingsRow('settings-storage-action', message.label, actions);

    const ask = createUiButton({
      label: t('storage_page.clean'), size: 'sm', className: 'settings-storage-clean',
      onClick: () => {
        message.set(t('storage_page.confirm', params));
        actions.replaceChildren(cancel, confirm);
      },
    });
    const cancel = createUiButton({
      label: t('storage_page.cancel'), size: 'sm', variant: 'ghost', className: 'settings-storage-cancel',
      onClick: () => {
        message.set(t('storage_page.summary', params));
        actions.replaceChildren(ask);
      },
    });
    const confirm = createUiButton({
      label: t('storage_page.confirm_yes'), size: 'sm', variant: 'danger', className: 'settings-storage-confirm',
      onClick: async () => {
        cancel.disabled = true;
        setButtonBusy(confirm, true, t('storage_page.cleaning'));
        try {
          await handlers.runCleanup();
          await show();
        } catch {
          setButtonBusy(confirm, false);
          cancel.disabled = false;
          message.set(t('storage_page.clean_failed'), true);
        }
      },
    });

    actions.append(ask);
    return settingsSection(heading, description, row);
  }

  function browserSection(clearBrowserData: () => Promise<void>): HTMLElement {
    const message = messageLabel(t('storage_page.browser_note'));
    const actions = element('div', 'settings-storage-actions');
    const row = settingsRow('settings-storage-action', message.label, actions);

    const ask = createUiButton({
      label: t('storage_page.browser_clear'), size: 'sm', className: 'settings-browser-clear',
      onClick: () => {
        message.set(t('storage_page.browser_confirm'));
        actions.replaceChildren(cancel, confirm);
      },
    });
    const cancel = createUiButton({
      label: t('storage_page.cancel'), size: 'sm', variant: 'ghost', className: 'settings-browser-cancel',
      onClick: () => {
        message.set(t('storage_page.browser_note'));
        actions.replaceChildren(ask);
      },
    });
    const confirm = createUiButton({
      label: t('storage_page.browser_confirm_yes'), size: 'sm', variant: 'danger', className: 'settings-browser-confirm',
      onClick: async () => {
        cancel.disabled = true;
        setButtonBusy(confirm, true, t('storage_page.browser_clearing'));
        try {
          await clearBrowserData();
          setButtonBusy(confirm, false);
          cancel.disabled = false;
          message.set(t('storage_page.browser_done'));
          actions.replaceChildren(ask);
        } catch {
          setButtonBusy(confirm, false);
          cancel.disabled = false;
          message.set(t('storage_page.browser_failed'), true);
        }
      },
    });

    actions.append(ask);
    return settingsSection(t('storage_page.browser_heading'), '', row);
  }

  return { el, show };
}
