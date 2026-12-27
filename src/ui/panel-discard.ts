// Discard confirmation flow: confirm, run with progress and a stop button, then report what failed.

import type { DiscardSummary } from '../core/git-bulk.js';
import { discardMany } from '../core/git-bulk.js';
import type { GitStatusEntry } from '../core/git.js';
import { t } from '../core/i18n/index.js';
import type { Platform } from '../platform/contract.js';
import { panelLabel } from './panel-language.js';
import { createDiscardDialog } from './panel-changes-view.js';
import { createUiButton } from './primitives.js';
import { setButtonBusy } from './spinner.js';

export interface DiscardFlowOptions {
  getPlatform: () => Platform | null;
  getCwd: () => string;
  isBusy: () => boolean;
  setBusy: (busy: boolean) => void;
  /** Refresh the list; `error` is empty when every requested file was discarded. */
  onFinished: (cwd: string, error: string) => Promise<void>;
}

export function createDiscardFlow(host: HTMLElement, opts: DiscardFlowOptions) {
  const { dlgCtrl, dlgDesc, dlgError, dlgCancel, dlgConfirm } = createDiscardDialog(host);
  let pending: GitStatusEntry[] = [];
  let pendingCwd = '';
  let stopping = false;

  const progress = document.createElement('p');
  progress.className = 'dialog-body panel-discard-progress';
  progress.setAttribute('aria-live', 'polite');
  const failures = document.createElement('ul');
  failures.className = 'panel-discard-failures';
  const stopBtn = createUiButton({
    label: t('changes.discard_stop'),
    size: 'sm',
    className: 'panel-discard-stop',
    onClick: () => {
      stopping = true;
      stopBtn.disabled = true;
      progress.textContent = t('changes.discard_stopping');
    },
  });
  dlgDesc.parentElement?.append(progress, failures);
  dlgConfirm.parentElement?.append(stopBtn, dlgConfirm);

  function reset(): void {
    progress.hidden = true;
    progress.textContent = '';
    failures.hidden = true;
    failures.replaceChildren();
    stopBtn.hidden = true;
    stopBtn.disabled = false;
    dlgDesc.hidden = false;
    dlgConfirm.hidden = false;
    dlgError.hidden = true;
    dlgError.textContent = '';
    panelLabel(dlgCancel, 'textContent', 'panel.static.23');
  }
  reset();

  function resultText(result: DiscardSummary): string {
    const parts = [t('changes.discard_result', { done: result.done, total: result.total })];
    const left = result.total - result.done - result.failed.length;
    if (result.stopped && left) parts.push(t('changes.discard_left', { count: left }));
    if (result.failed.length) parts.push(t('changes.discard_failed', { count: result.failed.length }));
    return parts.join(' ');
  }

  function showResult(result: DiscardSummary): void {
    dlgDesc.hidden = true;
    dlgConfirm.hidden = true;
    progress.hidden = false;
    progress.textContent = resultText(result);
    failures.hidden = !result.failed.length;
    failures.replaceChildren(...result.failed.map(({ path, message }) => {
      const item = document.createElement('li');
      item.textContent = `${path}: ${message}`;
      return item;
    }));
    panelLabel(dlgCancel, 'textContent', 'changes.discard_close');
  }

  dlgConfirm.addEventListener('click', async () => {
    const platform = opts.getPlatform();
    if (!platform || !pending.length || pendingCwd !== opts.getCwd() || opts.isBusy()) return;
    const cwd = pendingCwd;
    const entries = pending;
    pending = [];
    stopping = false;
    opts.setBusy(true);
    dlgCancel.disabled = true;
    setButtonBusy(dlgConfirm, true, 'Membatalkan…');
    const bulk = entries.length > 1;
    stopBtn.hidden = !bulk;
    progress.hidden = !bulk;

    let result: DiscardSummary | null = null;
    let error = '';
    try {
      result = await discardMany(
        platform,
        cwd,
        entries.map(entry => ({
          path: entry.path,
          untracked: entry.kind === 'untracked',
          ...(entry.origPath && (entry.x === 'R' || entry.y === 'R') ? { origPath: entry.origPath } : {}),
          ...(entry.x === 'A' ? { stagedAdded: true } : {}),
        })),
        {
          shouldStop: () => stopping,
          onProgress: (done, total) => {
            if (!stopping) progress.textContent = t('changes.discard_progress', { done, total });
          },
        },
      );
      if (result.failed.length || result.stopped) {
        error = bulk ? resultText(result) : result.failed[0].message;
      }
    } catch (err) {
      error = err instanceof Error && err.message ? err.message : t('panel.remaining.8');
    }

    opts.setBusy(false);
    dlgCancel.disabled = false;
    setButtonBusy(dlgConfirm, false);
    stopBtn.hidden = true;
    // Several files with problems stay on screen so the user can read which ones.
    if (bulk && result && error) showResult(result);
    else dlgCtrl.close();
    await opts.onFinished(cwd, error);
  });

  return {
    open(entries: GitStatusEntry[], all = false): void {
      pending = [...entries];
      pendingCwd = opts.getCwd();
      reset();

      const goesToTrash = (file: GitStatusEntry) => file.kind === 'untracked' || file.x === 'A';
      if (all) {
        const trashCount = entries.filter(goesToTrash).length;
        dlgDesc.textContent = t('changes.discard_many', { count: entries.length, trash: trashCount });
        dlgConfirm.textContent = t('changes.discard_count', { count: entries.length });
      } else {
        const file = entries[0];
        dlgDesc.textContent = goesToTrash(file)
          ? t('changes.discard_trash', { path: file.path })
          : t('changes.restore_head', { path: file.path });
        dlgConfirm.textContent = t('changes.discard');
      }
      dlgCtrl.open(dlgCancel);
    },
    close(): void {
      dlgCtrl.close();
    },
  };
}
