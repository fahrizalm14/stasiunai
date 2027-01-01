// Review dialog for actions across repositories. Nothing runs before the user confirms what is listed.

import {
  planCommits, planPullRequests, runCommitJobs, runPullRequestJobs,
  type CheckoutUsers, type CommitJob, type PullRequestJob, type RepoRef,
} from '../core/git-multi.js';
import type { Platform } from '../platform/contract.js';
import { manageDialog } from './dialog-lifecycle.js';
import { createCommitRow, createPullRequestRow, type ReviewRow } from './panel-repo-review-row.js';
import { createUiButton, createUiElement } from './primitives.js';

interface ReviewBase {
  repos: readonly RepoRef[];
  suggestedBranch: string;
  users: CheckoutUsers;
  /** Called after every run, including partly failed ones. */
  onFinished: () => void;
}

interface Session<T> {
  title: string;
  description: string;
  confirmLabel: string;
  empty: string;
  load: (platform: Platform) => Promise<Array<ReviewRow<T>>>;
  run: (platform: Platform, jobs: T[], onProgress: () => void) => Promise<void>;
  afterDone?: (row: ReviewRow<T>) => Promise<void>;
  onFinished: () => void;
}

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message) || fallback;

export function createRepoReview(host: HTMLElement, getPlatform: () => Platform | null) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog panel-confirm-dialog worktree-action-dialog repo-review-dialog';
  const titleEl = createUiElement('h2', 'dialog-title');
  const bodyEl = createUiElement('div', 'dialog-body worktree-action-body');
  const descEl = createUiElement('p', 'worktree-action-desc');
  const rowsEl = createUiElement('div', 'repo-review-rows');
  const errorEl = createUiElement('p', 'panel-status-msg is-error');
  errorEl.setAttribute('role', 'alert');
  const footer = createUiElement('div', 'dialog-footer');
  const cancelBtn = createUiButton({ variant: 'secondary', className: 'btn-secondary' });
  const confirmBtn = createUiButton({ variant: 'primary', className: 'btn-primary' });
  footer.append(cancelBtn, confirmBtn);
  bodyEl.append(descEl, rowsEl);
  dialog.append(titleEl, bodyEl, errorEl, footer);
  host.append(dialog);
  // The dialog refuses to close while the confirm button is disabled, which is only during a run.
  const ctrl = manageDialog(dialog, titleEl, confirmBtn, 'repo-review-title');
  cancelBtn.addEventListener('click', () => ctrl.close());

  let token = 0;
  let confirm: (() => Promise<void>) | null = null;
  confirmBtn.addEventListener('click', () => void confirm?.());

  function showError(text: string) {
    errorEl.textContent = text;
    errorEl.hidden = !text;
  }

  async function start<T extends CommitJob | PullRequestJob>(session: Session<T>) {
    const platform = getPlatform();
    if (!platform || confirmBtn.disabled) return;
    const current = token += 1;
    titleEl.textContent = session.title;
    descEl.textContent = 'Memeriksa repo…';
    cancelBtn.textContent = 'Batal';
    rowsEl.replaceChildren();
    showError('');
    confirm = null;
    confirmBtn.hidden = true;
    ctrl.open(cancelBtn);
    let rows: Array<ReviewRow<T>>;
    try {
      rows = await session.load(platform);
    } catch (error) {
      if (current !== token) return;
      descEl.textContent = '';
      showError(errorText(error, 'Repo gagal diperiksa. Coba lagi.'));
      return;
    }
    if (current !== token) return;
    descEl.textContent = rows.length ? session.description : session.empty;
    rowsEl.replaceChildren(...rows.map(row => row.el));
    confirmBtn.textContent = session.confirmLabel;
    confirmBtn.hidden = !rows.length;

    confirm = async () => {
      if (confirmBtn.disabled) return;
      const pending = rows.filter(row => row.pending());
      if (!pending.length) {
        showError('Pilih minimal satu repo yang bisa diproses.');
        return;
      }
      // Check every row, so all missing fields show at once.
      if (pending.map(row => row.commitFields()).includes(false)) {
        showError('Lengkapi isian repo yang ditandai.');
        return;
      }
      showError('');
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      for (const row of rows) row.setLocked(true);
      try {
        await session.run(platform, pending.map(row => row.job), () => rows.forEach(row => row.update()));
        for (const row of pending) {
          if (row.job.status === 'done') await session.afterDone?.(row);
        }
      } catch (error) {
        showError(errorText(error, 'Proses terhenti. Coba lagi.'));
      } finally {
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
        for (const row of rows) row.setLocked(false);
        const failed = pending.filter(row => row.job.status !== 'done').length;
        cancelBtn.textContent = 'Tutup';
        confirmBtn.textContent = failed ? 'Coba lagi' : session.confirmLabel;
        confirmBtn.hidden = !failed;
        descEl.textContent = failed
          ? `${pending.length - failed} berhasil, ${failed} gagal. Coba lagi hanya memproses yang gagal.`
          : `${pending.length} repo berhasil diproses.`;
        (failed ? confirmBtn : cancelBtn).focus();
        session.onFinished();
      }
    };
  }

  return {
    openCommit: (options: ReviewBase & { message: string }) => start<CommitJob>({
      title: 'Commit semua',
      description: 'Setiap repo mendapat satu commit. Periksa file, branch tujuan, dan pesannya.',
      confirmLabel: 'Commit',
      empty: 'Tidak ada repo Git di chat ini.',
      load: async platform => (await planCommits(platform, options.repos))
        .map(plan => createCommitRow(plan, options.suggestedBranch, options.message)),
      run: (platform, jobs, onProgress) => runCommitJobs(platform, jobs, options.users, onProgress),
      onFinished: options.onFinished,
    }),
    openPullRequests: (options: ReviewBase & { onCreated: (job: PullRequestJob, url: string) => Promise<void> }) => start<PullRequestJob>({
      title: 'Buat PR',
      description: 'Setiap repo mendapat satu PR. Branch akan di-push ke origin. Perubahan yang belum di-commit tidak ikut.',
      confirmLabel: 'Push dan buat PR',
      empty: 'Tidak ada repo Git di chat ini.',
      load: async platform => (await planPullRequests(platform, options.repos))
        .map(plan => createPullRequestRow(plan, options.suggestedBranch)),
      run: (platform, jobs, onProgress) => runPullRequestJobs(platform, jobs, options.users, onProgress),
      afterDone: async row => {
        try {
          if (row.job.url) await options.onCreated(row.job, row.job.url);
        } catch {
          row.setNote('PR sudah dibuat, tetapi belum tercatat di chat ini.');
        }
      },
      onFinished: options.onFinished,
    }),
    close() {
      if (confirmBtn.disabled) return;
      token += 1;
      ctrl.close();
    },
  };
}
