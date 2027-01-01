// Repository list above the Changes tab for chats with several folders. The selected row decides which
// repo the file list, diff, stage buttons and commit form below it work on.

import {
  assertCheckoutFree, fetchRemote, listBranches, pullFastForward, pushBranch, repoOverview, switchBranch,
  type RepoOverview,
} from '../core/git-branches.js';
import type { CheckoutUsers } from '../core/git-multi.js';
import { createBranch } from '../core/worktree-return.js';
import type { Platform } from '../platform/contract.js';
import { createIcon } from './icons.js';
import { createRepoReview } from './panel-repo-review.js';
import { createActionDialog } from './panel-worktree-actions.js';
import { createPopover, type PopoverMenuItem } from './popover.js';
import { createUiButton, createUiElement } from './primitives.js';
import type { RepoTarget } from './repo-targets.js';

export interface RepoGroupsOptions {
  host: HTMLElement;
  getPlatform: () => Platform | null;
  /** Titles of chats with a running turn in a checkout. */
  users: CheckoutUsers;
  onSelect: (target: RepoTarget) => void;
  /** A Git action changed a repo; the tabs showing it must reload. */
  onRepoChanged: () => void;
  onTotal: (count: number) => void;
  suggestedBranch: () => string;
  /** Captured when the review opens, so a PR is stored with the chat that made it. */
  capturePullRequestOrigin: () => ((url: string, title: string, originPath: string) => Promise<void>) | undefined;
}

type Overview = RepoOverview | 'loading' | 'not-repo' | 'error';
interface RowMessage { text: string; error: boolean }

const errorText = (error: unknown) => (error instanceof Error && error.message) || 'Aksi Git gagal. Coba lagi.';

export function createRepoGroups(options: RepoGroupsOptions) {
  const el = createUiElement('section', 'panel-repos');
  el.hidden = true;
  el.setAttribute('aria-label', 'Repo di chat ini');
  const list = createUiElement('div', 'panel-repo-list');
  const actions = createUiElement('div', 'panel-repo-actions');
  const commitAllBtn = createUiButton({ variant: 'secondary', size: 'sm' });
  commitAllBtn.textContent = 'Commit semua…';
  const pullRequestBtn = createUiButton({ variant: 'secondary', size: 'sm' });
  pullRequestBtn.textContent = 'Buat PR…';
  actions.append(commitAllBtn, pullRequestBtn);
  el.append(list, actions);

  const popover = createPopover(options.host, { restoreFocusOnDismiss: true });
  // Created on first use: most chats have one folder and never need these dialogs.
  let branchDialog: ReturnType<typeof createActionDialog> | null = null;
  let review: ReturnType<typeof createRepoReview> | null = null;
  const getReview = () => review ??= createRepoReview(options.host, options.getPlatform);

  let targets: readonly RepoTarget[] = [];
  let selectedId = '';
  let refreshToken = 0;
  const overviews = new Map<string, Overview>();
  const messages = new Map<string, RowMessage>();
  const busy = new Set<string>();

  const multiple = () => targets.length > 1;
  const overviewOf = (target: RepoTarget): RepoOverview | null => {
    const value = overviews.get(target.path);
    return value && typeof value === 'object' ? value : null;
  };

  function describe(target: RepoTarget): string {
    const value = overviews.get(target.path) ?? 'loading';
    if (value === 'loading') return 'Memeriksa…';
    if (value === 'not-repo') return 'Bukan repo Git';
    if (value === 'error') return 'Status Git gagal dibaca';
    const sync = [value.ahead ? `↑${value.ahead}` : '', value.behind ? `↓${value.behind}` : ''].filter(Boolean).join(' ');
    return [value.branch ?? 'HEAD terlepas', sync].filter(Boolean).join(' ');
  }

  function renderRow(target: RepoTarget): HTMLElement {
    const overview = overviewOf(target);
    const row = createUiElement('div', 'panel-repo-row');
    row.dataset.repo = target.id;
    row.classList.toggle('is-active', target.id === selectedId);
    const select = createUiButton({ variant: 'custom', className: 'panel-repo-select', title: target.path });
    select.setAttribute('aria-pressed', String(target.id === selectedId));
    select.append(
      createIcon(overview ? 'git-branch' : 'folder', { size: 14 }),
      createUiElement('span', 'panel-repo-name', target.name),
      createUiElement('span', 'panel-repo-branch', describe(target)),
    );
    if (overview) select.append(createUiElement('span', 'panel-repo-count', `${overview.changedFiles} file`));
    select.addEventListener('click', () => {
      if (target.id === selectedId) return;
      options.onSelect(target);
      list.querySelector<HTMLElement>('.panel-repo-row.is-active .panel-repo-select')?.focus();
    });
    row.append(select);
    if (overview) {
      const menu = createUiButton({
        variant: 'icon', icon: 'more-horizontal', className: 'panel-repo-menu',
        title: `Aksi Git ${target.name}`, ariaLabel: `Aksi Git ${target.name}`,
      });
      menu.disabled = busy.has(target.path);
      menu.addEventListener('click', () => openRepoMenu(menu, target, overview));
      row.append(menu);
    }
    const message = messages.get(target.path);
    if (message) {
      const text = createUiElement('p', 'panel-repo-message', message.text);
      text.classList.toggle('is-error', message.error);
      text.setAttribute('role', 'status');
      row.append(text);
    }
    return row;
  }

  function render() {
    el.hidden = !multiple();
    list.replaceChildren(...(multiple() ? targets.map(renderRow) : []));
    actions.hidden = !targets.some(overviewOf);
  }

  async function refresh(): Promise<void> {
    const platform = options.getPlatform();
    if (!multiple() || !platform) return;
    const token = refreshToken += 1;
    const current = targets;
    const results = await Promise.all(current.map(target => repoOverview(platform, target.path)
      .then((value): Overview => value ?? 'not-repo', (): Overview => 'error')));
    if (token !== refreshToken) return;
    current.forEach((target, index) => overviews.set(target.path, results[index] ?? 'error'));
    render();
    // Folders in the same checkout report the same files, so count each checkout once.
    const byRoot = new Map(results.flatMap(value => (typeof value === 'object' ? [[value.root, value.changedFiles] as const] : [])));
    options.onTotal([...byRoot.values()].reduce((sum, count) => sum + count, 0));
  }

  /** Run one Git action on the repo whose menu was opened, and report the result on its own row. */
  async function act(target: RepoTarget, running: string, done: string, run: (platform: Platform) => Promise<unknown>) {
    const platform = options.getPlatform();
    if (!platform || busy.has(target.path)) return;
    busy.add(target.path);
    messages.set(target.path, { text: running, error: false });
    render();
    try {
      await run(platform);
      messages.set(target.path, { text: done, error: false });
    } catch (error) {
      messages.set(target.path, { text: errorText(error), error: true });
    } finally {
      busy.delete(target.path);
      render();
      options.onRepoChanged();
      await refresh();
    }
  }

  function askNewBranch(target: RepoTarget, overview: RepoOverview) {
    branchDialog ??= createActionDialog(options.host, 'repo-branch-title');
    branchDialog.open({
      title: 'Buat branch',
      description: [`Branch baru di ${target.name} dimulai dari ${overview.branch ?? 'HEAD saat ini'}. Perubahan yang belum di-commit tetap ada.`],
      fields: [{ name: 'branch', label: 'Nama branch', value: options.suggestedBranch() }],
      confirmLabel: 'Buat branch',
      onSubmit: async ({ branch = '' }) => {
        const platform = options.getPlatform();
        if (!platform) throw new Error('Platform belum siap. Coba lagi.');
        assertCheckoutFree(options.users(overview.root));
        const created = await createBranch(platform, overview.root, branch.trim());
        messages.set(target.path, { text: `Branch ${created.branch} dibuat.`, error: false });
        options.onRepoChanged();
        void refresh();
      },
    });
  }

  async function openBranchMenu(anchor: HTMLElement, target: RepoTarget, overview: RepoOverview) {
    const platform = options.getPlatform();
    if (!platform) return;
    const current = targets;
    let branches: string[];
    try {
      branches = await listBranches(platform, overview.root);
    } catch (error) {
      messages.set(target.path, { text: errorText(error), error: true });
      render();
      return;
    }
    // The list may have been redrawn while branches loaded, so look the button up again.
    const row = [...list.children].find(item => (item as HTMLElement).dataset.repo === target.id);
    const button = anchor.isConnected ? anchor : row?.querySelector<HTMLElement>('.panel-repo-menu');
    if (current !== targets || !button) return;
    popover.openMenu({
      anchor: button,
      title: `Pindah branch ${target.name}`,
      align: 'right',
      items: branches.length ? branches.map(name => ({
        label: name,
        icon: 'git-branch',
        role: 'menuitemradio',
        checked: name === overview.branch,
        onSelect: () => {
          if (name === overview.branch) return;
          void act(target, `Pindah ke ${name}…`, `Sekarang di ${name}.`,
            active => switchBranch(active, overview.root, name, options.users(overview.root)));
        },
      })) : [{ label: 'Belum ada branch', disabled: true }],
    });
  }

  function openRepoMenu(anchor: HTMLElement, target: RepoTarget, overview: RepoOverview) {
    if (popover.isOpen(anchor)) {
      popover.close(true);
      return;
    }
    const { root, hasOrigin, branch, upstream } = overview;
    const remoteNote = hasOrigin ? undefined : 'Repo ini belum punya remote origin';
    const items: PopoverMenuItem[] = [
      { label: 'Pindah branch…', icon: 'git-branch', onSelect: () => void openBranchMenu(anchor, target, overview) },
      { label: 'Buat branch…', icon: 'plus', onSelect: () => askNewBranch(target, overview) },
      { separator: true },
      {
        label: 'Fetch', icon: 'refresh', disabled: !hasOrigin, description: remoteNote,
        onSelect: () => void act(target, 'Fetch…', 'Fetch selesai.', platform => fetchRemote(platform, root)),
      },
      {
        label: 'Pull', icon: 'arrow-down', disabled: !upstream,
        description: upstream ? `Dari ${upstream}, hanya fast-forward` : 'Branch ini belum punya upstream',
        onSelect: () => void act(target, 'Pull…', 'Pull selesai.', platform => pullFastForward(platform, root, options.users(root))),
      },
      {
        label: 'Push', icon: 'arrow-up', disabled: !hasOrigin || !branch,
        description: remoteNote ?? (branch ? `${branch} ke origin` : 'Buat branch dulu'),
        onSelect: () => void act(target, 'Push…', `${branch ?? ''} sudah di-push.`, platform => pushBranch(platform, root)),
      },
      { separator: true },
      { label: 'Buat PR…', icon: 'git-pull-request', disabled: !hasOrigin, description: remoteNote, onSelect: () => openPullRequests([target]) },
    ];
    popover.openMenu({ anchor, title: `${target.name} · ${describe(target)}`, align: 'right', items });
  }

  function reviewBase(repos: readonly RepoTarget[]) {
    return {
      repos: repos.map(({ id, name, path }) => ({ id, name, path })),
      suggestedBranch: options.suggestedBranch(),
      users: options.users,
      onFinished: () => {
        options.onRepoChanged();
        void refresh();
      },
    };
  }

  function openPullRequests(repos: readonly RepoTarget[]) {
    const record = options.capturePullRequestOrigin();
    void getReview().openPullRequests({
      ...reviewBase(repos),
      onCreated: async (job, url) => {
        const target = repos.find(repo => repo.id === job.plan.repo.id);
        if (target) await record?.(url, job.title, target.originPath);
      },
    });
  }

  commitAllBtn.addEventListener('click', () => void getReview().openCommit({ ...reviewBase(targets), message: '' }));
  pullRequestBtn.addEventListener('click', () => openPullRequests(targets));

  return {
    el,
    multiple,
    refresh,
    setTargets(next: readonly RepoTarget[], selected: RepoTarget | null) {
      refreshToken += 1;
      popover.close();
      branchDialog?.close();
      review?.close();
      targets = next;
      selectedId = selected?.id ?? '';
      overviews.clear();
      messages.clear();
      render();
    },
    /** Highlight a repo that was chosen here or in another tab. */
    select(target: RepoTarget) {
      selectedId = target.id;
      render();
    },
  };
}
