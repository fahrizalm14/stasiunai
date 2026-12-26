import { t } from '../core/i18n/index.js';
// Pull request indicator in the Changes toolbar: an icon button with a CI dot and the PR number.
// Clicking it opens a popover with the PR's status, a copyable link, and "Merge when ready".
// Everything from gh is written with textContent.

import { createIcon } from './icons.js';
import { enableCopy } from './clipboard.js';
import {
  currentPullRequest,
  mergeWhenReady,
  PR_MESSAGES,
  type PullRequestStatus,
  type PullRequestSummary,
} from '../core/pull-requests.js';
import type { Platform } from '../platform/contract.js';
import type { createPopover } from './popover.js';

const STATE_LABEL: Record<PullRequestSummary['state'], string> = {
  open: 'Terbuka', draft: 'Draf', merged: 'Sudah di-merge', closed: 'Ditutup', unknown: 'Status tidak diketahui',
};

/** Dot color follows the worst CI result: failed, then pending, then passed. */
function ciClass(checks: PullRequestSummary['checks']): string {
  if (checks.failed) return 'is-failed';
  if (checks.pending) return 'is-pending';
  if (checks.passed) return 'is-passed';
  return 'is-idle';
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export interface PullRequestIndicatorOptions {
  popover: ReturnType<typeof createPopover>;
  getPlatform: () => Platform | null | undefined;
  canCreate?: () => boolean;
  onCreate?: () => void;
}

export function createPullRequestIndicator({
  popover,
  getPlatform,
  canCreate = () => false,
  onCreate = () => {},
}: PullRequestIndicatorOptions) {
  const button = el('button', 'panel-pr-btn');
  button.type = 'button';
  button.hidden = true;
  button.appendChild(createIcon('git-pull-request', { size: 14 }));
  const dot = el('span', 'panel-pr-dot');
  const label = el('span', 'panel-pr-label');
  button.append(dot, label);

  let cwd = '~';
  let seq = 0;
  let status: PullRequestStatus | null = null;

  function paint(next: PullRequestStatus): void {
    status = next;
    button.hidden = false;
    if (next.kind === 'ok') {
      dot.className = `panel-pr-dot ${ciClass(next.pr.checks)}`;
      label.textContent = `#${next.pr.number}`;
      button.title = `PR #${next.pr.number}: ${next.pr.title}`;
      button.dataset.state = next.pr.state;
    } else {
      dot.className = 'panel-pr-dot is-idle';
      label.textContent = '';
      button.title = next.message;
      button.dataset.state = next.kind;
    }
    button.setAttribute('aria-label', button.title);
  }

  function openPanel(nodes: Node[], label: string): void {
    const body = el('div', 'panel-pr-popover');
    body.append(...nodes);
    popover.openCustom({
      anchor: button,
      content: body,
      className: 'popover-pr',
      role: 'dialog',
      label,
      align: 'right',
      preferAbove: false,
      minWidth: 260,
      estimatedHeight: 200,
    });
  }

  function detailNodes(pr: PullRequestSummary): Node[] {
    const { passed, failed, pending } = pr.checks;
    const title = el('strong', 'panel-pr-title', `#${pr.number} ${pr.title}`);
    const meta = el('p', 'panel-pr-meta', `${STATE_LABEL[pr.state]} · ${passed} lulus · ${failed} gagal · ${pending} berjalan`);
    const url = el('code', 'panel-pr-url', pr.url);
    const copy = el('button', 'panel-btn-ghost', t('panel.copy_pr_link'));
    copy.type = 'button';
    enableCopy(copy, () => pr.url);
    const error = el('p', 'panel-status-msg is-error');
    error.hidden = true;

    const merge = el('button', 'panel-btn-ghost', 'Merge when ready');
    merge.type = 'button';
    merge.disabled = pr.state !== 'open';
    merge.addEventListener('click', async () => {
      const platform = getPlatform();
      if (!platform) return;
      merge.disabled = true;
      error.hidden = true;
      try {
        await mergeWhenReady(platform, cwd, pr.number);
        popover.close(true);
        void refresh();
      } catch (err) {
        error.textContent = err instanceof Error && err.message ? err.message : t('panel.remaining.27');
        error.hidden = false;
        merge.disabled = pr.state !== 'open';
      }
    });
    return [title, meta, url, copy, merge, error];
  }

  button.addEventListener('click', () => {
    if (!status) return;
    if (status.kind === 'ok') {
      openPanel(detailNodes(status.pr), `Pull request #${status.pr.number}`);
      return;
    }
    const nodes: HTMLElement[] = [el('p', 'panel-pr-meta', status.message)];
    if (status.kind === 'none' && canCreate()) {
      const create = el('button', 'panel-btn-ghost', 'Buat PR');
      create.type = 'button';
      create.addEventListener('click', () => {
        popover.close(true);
        onCreate();
      });
      nodes.push(create);
    }
    openPanel(nodes, 'Pull request');
  });

  /** Re-read the PR for the folder's current branch. Ignores replies that arrive after a newer request. */
  async function refresh(nextCwd = cwd): Promise<void> {
    cwd = nextCwd || '~';
    const platform = getPlatform();
    if (!platform) return;
    const mine = ++seq;
    try {
      const next = await currentPullRequest(platform, cwd);
      if (mine === seq) paint(next);
    } catch (err) {
      if (mine === seq) {
        const message = err instanceof Error && err.message ? err.message : PR_MESSAGES.error;
        paint({ kind: 'error', message });
      }
    }
  }

  return {
    el: button,
    refresh,
    /** Hide the indicator for folders that are not Git repositories. */
    hide() {
      seq++;
      status = null;
      button.hidden = true;
    },
  };
}
