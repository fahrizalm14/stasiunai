// Settings "Penyimpanan" page: disk usage per type and the approval-first cleanup of old artifact versions.

import type { CleanupPreview } from '../core/artifact-retention.js';
import { formatBytes } from '../core/format-bytes.js';
import { t } from '../core/i18n/index.js';
import type { StorageUsage } from '../core/storage-usage.js';
import { createUiButton } from './primitives.js';
import { setButtonBusy } from './spinner.js';

export interface StorageSettingsHandlers {
  measureStorage: () => Promise<StorageUsage[]>;
  previewCleanup: () => Promise<CleanupPreview>;
  runCleanup: () => Promise<void>;
  clearBrowserData?: () => Promise<void>;
}

function line(className: string, text = ''): HTMLElement {
  const el = document.createElement('p');
  el.className = className;
  el.textContent = text;
  return el;
}

const sizeText = (bytes: number | null) => bytes === null ? t('storage_page.unknown') : formatBytes(bytes);

export function createStorageSettings(handlers: StorageSettingsHandlers) {
  const el = document.createElement('div');
  el.className = 'settings-page settings-storage';
  let sequence = 0;

  async function show(): Promise<void> {
    const current = ++sequence;
    el.replaceChildren(line('settings-storage-note', t('storage_page.measuring')));
    try {
      const usage = await handlers.measureStorage();
      const preview = await handlers.previewCleanup();
      if (current !== sequence) return;
      const children = [usageList(usage), cleanupBox(preview)];
      if (handlers.clearBrowserData) children.push(browserBox(handlers.clearBrowserData));
      el.replaceChildren(...children);
    } catch {
      if (current === sequence) el.replaceChildren(line('settings-storage-note is-error', t('storage_page.failed')));
    }
  }

  function usageList(usage: StorageUsage[]): HTMLElement {
    const list = document.createElement('ul');
    list.className = 'settings-card settings-storage-list';
    for (const { kind, bytes } of usage) {
      const row = document.createElement('li');
      row.className = 'settings-storage-row';
      const name = document.createElement('span');
      name.textContent = t(`storage_page.${kind}`);
      const size = document.createElement('span');
      size.className = 'settings-storage-size';
      size.textContent = sizeText(bytes);
      row.append(name, size);
      list.append(row);
    }
    return list;
  }

  function cleanupBox(preview: CleanupPreview): HTMLElement {
    const box = document.createElement('div');
    box.className = 'settings-card settings-storage-cleanup';
    box.append(line('settings-storage-note', t('storage_page.limit')));
    if (!preview.versions) {
      box.append(line('settings-storage-note', t('storage_page.nothing')));
      return box;
    }
    const params = { versions: preview.versions, files: preview.files, size: sizeText(preview.bytes) };
    const summary = line('settings-storage-note', t('storage_page.summary', params));
    const actions = document.createElement('div');
    actions.className = 'settings-storage-actions';

    const ask = createUiButton({
      label: t('storage_page.clean'), size: 'sm', className: 'settings-storage-clean',
      onClick: () => {
        summary.textContent = t('storage_page.confirm', params);
        actions.replaceChildren(cancel, confirm);
      },
    });
    const cancel = createUiButton({
      label: t('storage_page.cancel'), size: 'sm', variant: 'ghost', className: 'settings-storage-cancel',
      onClick: () => {
        summary.textContent = t('storage_page.summary', params);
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
          summary.textContent = t('storage_page.clean_failed');
        }
      },
    });
    actions.append(ask);
    box.append(summary, actions);
    return box;
  }

  function browserBox(clearBrowserData: () => Promise<void>): HTMLElement {
    const box = document.createElement('div');
    box.className = 'settings-card settings-storage-browser';
    const note = line('settings-storage-note', t('storage_page.browser_note'));
    const actions = document.createElement('div');
    actions.className = 'settings-storage-actions';

    const ask = createUiButton({
      label: t('storage_page.browser_clear'), size: 'sm', className: 'settings-browser-clear',
      onClick: () => {
        note.classList.remove('is-error');
        note.textContent = t('storage_page.browser_confirm');
        actions.replaceChildren(cancel, confirm);
      },
    });
    const cancel = createUiButton({
      label: t('storage_page.cancel'), size: 'sm', variant: 'ghost', className: 'settings-browser-cancel',
      onClick: () => {
        note.classList.remove('is-error');
        note.textContent = t('storage_page.browser_note');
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
          note.classList.remove('is-error');
          note.textContent = t('storage_page.browser_done');
          actions.replaceChildren(ask);
        } catch {
          setButtonBusy(confirm, false);
          cancel.disabled = false;
          note.classList.add('is-error');
          note.textContent = t('storage_page.browser_failed');
        }
      },
    });
    actions.append(ask);
    box.append(note, actions);
    return box;
  }

  return { el, show };
}
