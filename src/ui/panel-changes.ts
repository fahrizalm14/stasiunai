import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
// Changes tab: git status list, safe textContent diff viewer, discard confirmation, and local-only commit.
// The list can narrow to the files one chat changed, one of its turns, or everything since its first commit.
// Only the working-folder scope can discard or commit; the other scopes are read-only.

import * as git from '../core/git.js';
import { createSpinner, setButtonBusy } from './spinner.js';
import { buildChangesView } from './panel-changes-view.js';
import { createDiscardFlow } from './panel-discard.js';
import { createWorktreeActions } from './panel-worktree-actions.js';
import { createPopover } from './popover.js';
import { createChangeList } from './panel-changes-list.js';
import { createPullRequestIndicator } from './panel-pull-request.js';
import { SCOPES, changesSince, inScope, scopePaths, turnsWithChanges, type ChangeScope } from './panel-changes-scope.js';
import type { GitStatusEntry } from '../core/git.js';
import type { Platform } from '../platform/contract.js';
import type { Conversation } from './state.js';

import { renderDiffLines } from './diff-lines.js';

export { renderDiffLines };

const EMPTY_TEXT: Record<ChangeScope, string> = {
  get folder() { return t('panel.remaining.4'); },
  get chat() { return t('panel.remaining.5'); },
  get turn() { return t('panel.remaining.6'); },
  get branch() { return t('panel.remaining.7'); },
};

export interface ChangesTabOptions {
  getPlatform: () => Platform | null;
  dialogHost?: HTMLElement;
  onCountChange?: (count: number) => void;
  /** False while the list is off screen; it then only keeps the count and draws nothing. */
  isVisible?: () => boolean;
}

/**
 * Create the Perubahan (Changes) tab view.
 */
export function createChangesTab(container: HTMLElement, opts: ChangesTabOptions) {
  const { summaryEl, discardAllBtn, refreshBtn, toolbarActions, statusEl, emptyEl, fileList,
    diffWrap, diffTitle, diffBadge, diffContent, worktreeActionsEl, commitForm, commitInput, commitBtn,
    scopePill, scopeLabel, turnPill, turnLabel, scopeNote } = buildChangesView(container);
  const popover = createPopover(opts.dialogHost || container);

  const discardFlow = createDiscardFlow(opts.dialogHost || container, {
    getPlatform: opts.getPlatform,
    getCwd: () => currentCwd,
    isBusy: () => busy,
    setBusy: (value) => {
      busy = value;
      updateCommitButton();
    },
    onFinished: async (cwd, error) => {
      await refresh();
      if (error && cwd === currentCwd) setStatus(error, true);
    },
  });

  let currentCwd = '~';
  let isRepo = true;
  let hasHead = false;
  let files: GitStatusEntry[] = [];
  let selectedPath = '';
  let refreshSeq = 0;
  let diffSeq = 0;
  let busy = false;
  let scope: ChangeScope = 'folder';
  let turnId = '';
  let activeConv: Conversation | null = null;
  /** Commit the chat started from; the chat scopes and "Sejak commit awal" compare against it. */
  let baseHead = '';

  function setStatus(message: string, isError = false): void {
    statusEl.textContent = message || '';
    statusEl.className = isError ? 'panel-status-msg is-error' : 'panel-status-msg';
    statusEl.hidden = !message;
  }

  const worktreeActions = createWorktreeActions(worktreeActionsEl, {
    dialogHost: opts.dialogHost || container,
    getPlatform: opts.getPlatform,
    setStatus,
  });
  // Creating a PR from the toolbar reuses the worktree dialog, so it is offered only inside a worktree.
  let inWorktree = false;
  const pullRequests = createPullRequestIndicator({
    popover,
    getPlatform: opts.getPlatform,
    canCreate: () => inWorktree,
    onCreate: () => worktreeActions.openPullRequest(),
  });
  toolbarActions.insertBefore(pullRequests.el, refreshBtn);

  function updateCommitButton(): void {
    commitBtn.disabled = busy || !isRepo || files.length === 0 || !commitInput.value.trim();
  }

  function openDiscardConfirm(entries: GitStatusEntry[], all = false): void {
    if (scope !== 'folder') return;
    if (!entries.length || busy || (!hasHead && (all || entries.some(f => f.kind !== 'untracked')))) return;
    discardFlow.open(entries, all);
  }

  async function loadDiff(entry: GitStatusEntry): Promise<void> {
    const platform = opts.getPlatform();
    if (!platform || !entry) {
      diffWrap.hidden = true;
      return;
    }
    const seq = ++diffSeq;
    diffWrap.hidden = false;
    diffTitle.textContent = entry.path;
    diffBadge.hidden = true;
    const loading = document.createElement('div');
    loading.className = 'panel-loading-row';
    loading.append(createSpinner({ size: 12 }), Object.assign(document.createElement('span'), { textContent: t('panel.remaining.9') }));
    diffContent.replaceChildren(loading);

    try {
      const res = await git.diff(platform, currentCwd, entry.path, {
        untracked: entry.kind === 'untracked',
        ...(scope !== 'folder' && baseHead ? { base: baseHead } : {}),
      });
      if (seq !== diffSeq) return;
      if (res.binary) {
        const note = document.createElement('div');
        note.className = 'panel-diff-empty';
        note.textContent = t('changes.binary_preview');
        diffContent.replaceChildren(note);
        return;
      }
      if (res.truncated) {
        diffBadge.textContent = res.untracked ? 'Dipotong (>256 KB)' : 'Diff dipotong';
        diffBadge.hidden = false;
      } else if (res.untracked) {
        diffBadge.textContent = 'File baru';
        diffBadge.hidden = false;
      }
      if (!res.lines.length) {
        const empty = document.createElement('div');
        empty.className = 'panel-diff-empty';
        empty.textContent = t('panel.remaining.10');
        diffContent.replaceChildren(empty);
      } else {
        renderDiffLines(diffContent, res.lines);
      }
    } catch (err) {
      if (seq !== diffSeq) return;
      const errEl = document.createElement('div');
      errEl.className = 'panel-diff-empty is-error';
      errEl.textContent = err instanceof Error && err.message ? err.message : t('panel.remaining.11');
      diffContent.replaceChildren(errEl);
    }
  }

  const changeList = createChangeList(fileList, {
    onSelect: (file) => {
      setStatus('');
      selectedPath = file.path;
      changeList.select(selectedPath);
      void loadDiff(file);
    },
    onDiscard: (file) => openDiscardConfirm([file]),
  });

  function renderFileList(): void {
    const editable = scope === 'folder';
    if (!isRepo) {
      emptyEl.textContent = t('changes.not_repo');
      emptyEl.hidden = false;
      changeList.clear();
      diffWrap.hidden = true;
      discardAllBtn.hidden = true;
      commitForm.hidden = true;
      panelLabel(summaryEl, 'textContent', 'panel.static.16');
      updateCommitButton();
      return;
    }

    if (files.length === 0) {
      emptyEl.textContent = EMPTY_TEXT[scope];
      emptyEl.hidden = false;
      changeList.clear();
      diffWrap.hidden = true;
      discardAllBtn.hidden = true;
      commitForm.hidden = true;
      panelLabel(summaryEl, 'textContent', 'changes.count', { count: 0 });
      updateCommitButton();
      return;
    }

    emptyEl.hidden = true;
    discardAllBtn.hidden = !editable;
    discardAllBtn.disabled = !hasHead || busy;
    discardAllBtn.title = hasHead ? '' : git.NO_HEAD_DISCARD;
    commitForm.hidden = !editable;
    panelLabel(summaryEl, 'textContent', 'changes.count', { count: files.length });

    if (opts.isVisible?.() === false) changeList.clear();
    else changeList.render(files, { selectedPath, editable, hasHead, busy });
    updateCommitButton();
  }

  const turnText = (turn: { number: number; files: unknown[] }): string => `Giliran ${turn.number} · ${turn.files.length} file`;

  /** Scope controls follow the chat: pill labels, the turn pill's visibility, and the note. */
  function renderScopeControls(): void {
    panelLabel(scopeLabel, 'textContent', `changes.scope.${scope}`);
    const turns = turnsWithChanges(activeConv?.messages ?? []);
    turnPill.hidden = scope !== 'turn';
    if (scope === 'turn') {
      turnId = turns.find(turn => turn.id === turnId)?.id ?? turns[0]?.id ?? '';
      const current = turns.find(turn => turn.id === turnId);
      turnLabel.textContent = current ? turnText(current) : t('panel.remaining.12');
      turnPill.disabled = !turns.length;
    }
    // Chats saved before the base commit was kept have none, so their chat scopes list uncommitted files only.
    const legacy = (scope === 'chat' || scope === 'turn') && !baseHead;
    panelLabel(scopeNote, 'textContent', `changes.scope.${scope}.note${legacy ? '_uncommitted' : ''}`);
  }

  scopePill.addEventListener('click', () => {
    popover.openMenu({
      anchor: scopePill,
      title: 'Cakupan perubahan',
      className: 'popover-scope',
      items: SCOPES.map(item => ({
        label: item.label,
        role: 'menuitemradio',
        checked: item.id === scope,
        disabled: item.id === 'branch' && !baseHead,
        onSelect: () => {
          if (item.id === scope) return;
          scope = item.id;
          selectedPath = '';
          changeList.reset();
          renderScopeControls();
          void refresh();
        },
      })),
    });
  });

  turnPill.addEventListener('click', () => {
    const turns = turnsWithChanges(activeConv?.messages ?? []);
    popover.openMenu({
      anchor: turnPill,
      title: 'Giliran',
      className: 'popover-scope',
      items: turns.map(turn => ({
        label: turnText(turn),
        role: 'menuitemradio',
        checked: turn.id === turnId,
        onSelect: () => {
          if (turn.id === turnId) return;
          turnId = turn.id;
          selectedPath = '';
          renderScopeControls();
          void refresh();
        },
      })),
    });
  });

  /**
   * Files for the current scope. The chat scopes filter the folder's status by the paths the chat touched.
   */
  async function loadEntries(platform: Platform) {
    const res = await git.status(platform, currentCwd);
    if (scope === 'folder' || !res.repo) return res;
    const since = baseHead ? await git.branchChanges(platform, currentCwd, baseHead) : null;
    if (scope === 'branch') return { ...res, files: changesSince(res.files, since) };
    const paths = scopePaths(scope, activeConv?.messages ?? [], turnId);
    return { ...res, files: changesSince(res.files, since).filter(file => inScope(file, res, paths)) };
  }

  async function refresh({ loadSelected = true, targetPath = '' } = {}): Promise<void> {
    const platform = opts.getPlatform();
    if (!platform) return;
    const seq = ++refreshSeq;
    refreshBtn.disabled = true;
    setStatus(t('changes.loading'));
    if (!files.length) emptyEl.hidden = true;

    try {
      const res = await loadEntries(platform);
      if (seq !== refreshSeq) return;
      isRepo = res.repo;
      hasHead = res.hasHead;
      if (isRepo) void pullRequests.refresh(currentCwd);
      else pullRequests.hide();
      files = res.files;
      setStatus('');
      opts.onCountChange?.(isRepo ? files.length : 0);

      if (targetPath) {
        const paths = new Set([targetPath]);
        selectedPath = files.find(file => inScope(file, res, paths))?.path ?? '';
        if (!selectedPath && isRepo) setStatus(`${targetPath.split('/').at(-1)} · ${t('panel.count.1')}`);
      } else if (!files.some(file => file.path === selectedPath)) {
        selectedPath = files[0]?.path || '';
      }
      renderFileList();
      if (targetPath) fileList.querySelector('.is-selected')?.scrollIntoView?.({ block: 'nearest' });
      if (loadSelected && selectedPath) {
        const entry = files.find((f) => f.path === selectedPath);
        if (entry) void loadDiff(entry);
      }
    } catch (err) {
      if (seq !== refreshSeq) return;
      isRepo = true;
      hasHead = false;
      files = [];
      opts.onCountChange?.(0);
      renderFileList();
      setStatus(err instanceof Error && err.message ? err.message : t('panel.remaining.13'), true);
    } finally {
      if (seq === refreshSeq) refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', () => void refresh());
  discardAllBtn.addEventListener('click', () => openDiscardConfirm(files, true));
  commitInput.addEventListener('input', updateCommitButton);

  commitForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const platform = opts.getPlatform();
    const msg = commitInput.value.trim();
    if (scope !== 'folder' || !platform || !msg || !files.length || busy) return;

    busy = true;
    setStatus('');
    setButtonBusy(commitBtn, true, 'Menyimpan…');
    try {
      const addPaths = files.filter((f) => !(f.x === 'D' && f.y === ' ')).map((f) => f.path);
      const origPaths = files.flatMap((f) => (f.origPath && (f.x === 'R' || f.y === 'R') ? [f.origPath] : []));
      await git.commit(platform, currentCwd, msg, files.map((f) => f.path), { addPaths, origPaths });
      commitInput.value = '';
      await refresh();
      if (!statusEl.textContent) setStatus('Commit lokal berhasil dibuat.');
    } catch (err) {
      setStatus(err instanceof Error && err.message ? err.message : t('panel.remaining.14'), true);
    } finally {
      busy = false;
      setButtonBusy(commitBtn, false);
      renderFileList();
    }
  });

  return {
    setWorktree(worktree: Conversation['worktree'] | null | undefined, title = ''): void {
      inWorktree = Boolean(worktree);
      worktreeActions.setWorktree(worktree ?? null, title);
    },
    /**
     * The chat whose changes the scopes filter. Updates only the controls; the list refreshes when the
     * turn ends, when the tab is shown, or when the chat changes.
     */
    setActivity(conv: Conversation | null): void {
      const resetScope = activeConv !== conv && scope !== 'folder';
      activeConv = conv;
      baseHead = conv?.chatBaseHead ?? '';
      if (scope === 'branch' && !baseHead) scope = 'folder';
      if (resetScope) {
        refreshSeq++;
        diffSeq++;
        turnId = '';
        selectedPath = '';
        files = [];
        changeList.reset();
        refreshBtn.disabled = false;
        setStatus('');
        opts.onCountChange?.(0);
        renderFileList();
      }
      renderScopeControls();
    },
    setCwd(cwd: string): void {
      const next = cwd || '~';
      if (next !== currentCwd) {
        currentCwd = next;
        selectedPath = '';
        changeList.reset();
        refreshSeq++;
        diffSeq++;
        files = [];
        refreshBtn.disabled = false;
        setStatus('');
        opts.onCountChange?.(0);
        hasHead = false;
        discardFlow.close();
        worktreeActions.closeDialog();
        renderFileList();
      }
    },
    refresh,
    onShow(targetPath = ''): Promise<void> {
      if (targetPath) {
        // Include committed changes when this conversation has a Git baseline.
        scope = baseHead ? 'branch' : 'folder';
        renderScopeControls();
        diffSeq++;
        diffWrap.hidden = true;
        diffContent.replaceChildren();
      }
      return refresh({ targetPath });
    },
    onTurnDone(options?: { loadSelected?: boolean; targetPath?: string }): void {
      void refresh(options);
    },
  };
}
