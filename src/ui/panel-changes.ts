import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
// Changes tab: git status list, safe textContent diff viewer, discard confirmation, and local-only commit.
// The list can narrow to the files one chat changed, one of its turns, or everything since its first commit.
// Only the working-folder scope can discard or commit; the other scopes are read-only.

import * as git from '../core/git.js';
import { commitMessagePrompt } from '../core/commit-message.js';
import { createInternalTask, type InternalTaskDeps } from './internal-task.js';
import { createSpinner, setButtonBusy } from './spinner.js';
import { buildChangesView } from './panel-changes-view.js';
import { createDiscardFlow } from './panel-discard.js';
import { createWorktreeActions } from './panel-worktree-actions.js';
import { createPopover } from './popover.js';
import { createChangeList, createIndexGroup } from './panel-changes-list.js';
import { createPullRequestIndicator } from './panel-pull-request.js';
import { SCOPES, changesSince, inScope, scopePaths, turnsWithChanges, type ChangeScope } from './panel-changes-scope.js';
import type { GitStatusEntry } from '../core/git.js';
import type { Platform } from '../platform/contract.js';
import type { WorktreeGroupMember } from '../core/worktree-group.js';
import type { Conversation } from './state.js';

import { renderDiffLines } from './diff-lines.js';

export { renderDiffLines };
type IndexGroup = 'staged' | 'unstaged';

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
  capturePullRequestOrigin?: (conv: Conversation | null) => ((url: string, title: string) => Promise<void>) | undefined;
  startCommitMessageTask?: InternalTaskDeps['start'];
  /** Repo list of a chat with several folders, shown above the toolbar. */
  header?: HTMLElement;
}

/**
 * Create the Perubahan (Changes) tab view.
 */
export function createChangesTab(container: HTMLElement, opts: ChangesTabOptions) {
  const { summaryEl, discardAllBtn, refreshBtn, toolbarActions, statusEl, emptyEl, fileList,
    stagedList, stagedGroup, changesGroup,
    diffWrap, diffTitle, diffBadge, diffContent, worktreeActionsEl, commitForm, commitInput, commitBtn, generateCommitBtn,
    scopePill, scopeLabel, turnPill, turnLabel, scopeNote } = buildChangesView(container, opts.header);
  const popover = createPopover(opts.dialogHost || container);

  const discardFlow = createDiscardFlow(opts.dialogHost || container, {
    getPlatform: opts.getPlatform,
    getCwd: () => repoRoot || currentCwd,
    isBusy: () => busy,
    setBusy: (value) => {
      busy = value;
      updateCommitButton();
    },
    onFinished: async (cwd, error) => {
      await refresh();
      if (error && cwd === (repoRoot || currentCwd)) setStatus(error, true);
    },
  });

  let currentCwd = '~';
  let repoRoot = '';
  let isRepo = true;
  let hasHead = false;
  let files: GitStatusEntry[] = [];
  let staged: GitStatusEntry[] = [];
  let unstaged: GitStatusEntry[] = [];
  let selectedPath = '';
  let selectedGroup: IndexGroup = 'unstaged';
  let refreshSeq = 0;
  let diffSeq = 0;
  let busy = false;
  let scope: ChangeScope = 'folder';
  let turnId = '';
  let activeConv: Conversation | null = null;
  let generation: AbortController | undefined;
  let draftRevision = 0;
  /** Commit message drafts per chat, and per repo when the chat has several folders. */
  const drafts = new WeakMap<Conversation, Map<string, string>>();
  let repoKey = '';
  const draftOf = (conv: Conversation, repo: string) => drafts.get(conv)?.get(repo) ?? '';
  function setDraft(conv: Conversation, repo: string, text: string): void {
    const byRepo = drafts.get(conv) ?? new Map<string, string>();
    byRepo.set(repo, text);
    drafts.set(conv, byRepo);
  }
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
    capturePullRequestOrigin: () => opts.capturePullRequestOrigin?.(activeConv),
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
    commitBtn.disabled = busy || !isRepo || !staged.length || !commitInput.value.trim();
    generateCommitBtn.disabled = busy || Boolean(generation) || !staged.length || !activeConv || !opts.getPlatform();
  }

  function saveDraft(): void {
    draftRevision++;
    if (activeConv) setDraft(activeConv, repoKey, commitInput.value);
    updateCommitButton();
  }

  function cancelGeneration(): void {
    generation?.abort();
    generation = undefined;
    setButtonBusy(generateCommitBtn, false);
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
      const grouped = scope === 'folder';
      const res = await git.diff(platform, grouped ? repoRoot || currentCwd : currentCwd, entry.path, {
        untracked: entry.kind === 'untracked',
        ...(grouped ? { index: selectedGroup, origPath: entry.origPath } : {}),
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

  let dragged: { file: GitStatusEntry; group: IndexGroup } | null = null;
  function listActions(group: IndexGroup) {
    return {
      group,
      onSelect(file: GitStatusEntry) {
        setStatus('');
        selectedPath = file.path;
        selectedGroup = group;
        changeList.select(group === 'unstaged' ? selectedPath : '');
        stagedChanges.select(group === 'staged' ? selectedPath : '');
        void loadDiff(file);
      },
      onDiscard(file: GitStatusEntry) {
        const entry = files.find(item => item.path === file.path && (item.kind === 'untracked') === (file.kind === 'untracked'));
        if (entry) openDiscardConfirm([entry]);
      },
      onMove: (entries: GitStatusEntry[]) => void move(entries, group),
      onDrag(file: GitStatusEntry, event: DragEvent) {
        if (busy || !event.dataTransfer) return;
        dragged = { file, group };
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('application/x-stasiunai-git-change', '');
      },
      onDragEnd() { dragged = null; },
    };
  }
  const changeList = createChangeList(fileList, listActions('unstaged'));
  const stagedChanges = createChangeList(stagedList, listActions('staged'));
  const renderStagedGroup = createIndexGroup(stagedGroup, 'staged', entries => void move(entries, 'staged'), acceptDrop);
  const renderChangesGroup = createIndexGroup(changesGroup, 'unstaged', entries => void move(entries, 'unstaged'), acceptDrop);

  function acceptDrop(group: IndexGroup, event: DragEvent): boolean {
    if (!dragged || dragged.group === group || busy || scope !== 'folder') return false;
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (event.type === 'drop') {
      const { file, group: from } = dragged;
      dragged = null;
      void move([file], from);
    }
    return true;
  }

  async function move(entries: GitStatusEntry[], from: IndexGroup) {
    const platform = opts.getPlatform();
    if (!entries.length || !platform || busy || scope !== 'folder') return;
    cancelGeneration();
    const cwd = currentCwd;
    const selected = selectedGroup === from && entries.some(entry => entry.path === selectedPath);
    busy = true;
    renderFileList();
    setStatus('');
    let failure = '';
    try {
      await git.updateIndex(platform, repoRoot || cwd, entries, from === 'staged' ? 'unstage' : 'stage');
      if (selected && cwd === currentCwd) selectedGroup = from === 'staged' ? 'unstaged' : 'staged';
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      await refresh();
      if (failure && cwd === currentCwd) setStatus(failure, true);
    }
  }

  function renderFileList(): void {
    const editable = scope === 'folder';
    stagedGroup.hidden = !editable || !files.length || !isRepo;
    changesGroup.hidden = !files.length || !isRepo;
    renderStagedGroup(staged, busy, editable);
    renderChangesGroup(unstaged, busy, editable);
    if (!editable || !files.length || !isRepo || opts.isVisible?.() === false) stagedChanges.clear();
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
    else {
      changeList.render(editable ? unstaged : files, { selectedPath: selectedGroup === 'unstaged' ? selectedPath : '',
        editable, hasHead, busy });
      if (editable) stagedChanges.render(staged, { selectedPath: selectedGroup === 'staged' ? selectedPath : '',
        editable, hasHead, busy });
    }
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
    const res = await git.status(platform, currentCwd, { wholeRepo: scope === 'folder' });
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
      repoRoot = res.repo ? res.root : '';
      hasHead = res.hasHead;
      if (isRepo) void pullRequests.refresh(currentCwd);
      else pullRequests.hide();
      files = res.files;
      staged = scope === 'folder' ? git.indexEntries(files, 'staged') : [];
      unstaged = scope === 'folder' ? git.indexEntries(files, 'unstaged') : [];
      setStatus('');
      opts.onCountChange?.(isRepo ? files.length : 0);

      if (targetPath) {
        const paths = new Set([targetPath]);
        selectedPath = files.find(file => inScope(file, res, paths))?.path ?? '';
        if (!selectedPath && isRepo) setStatus(`${targetPath.split('/').at(-1)} · ${t('panel.count.1')}`);
      }
      const lists = scope === 'folder' ? { staged, unstaged } : { staged: [], unstaged: files };
      if (!lists[selectedGroup].some(file => file.path === selectedPath)) {
        const other = selectedGroup === 'staged' ? 'unstaged' : 'staged';
        if (lists[other].some(file => file.path === selectedPath)) selectedGroup = other;
        else {
          selectedGroup = lists.unstaged.length ? 'unstaged' : 'staged';
          if (!targetPath) selectedPath = lists[selectedGroup][0]?.path || '';
        }
      }
      renderFileList();
      if (targetPath) (selectedGroup === 'staged' ? stagedList : fileList).querySelector('.is-selected')?.scrollIntoView?.({ block: 'nearest' });
      if (loadSelected && selectedPath) {
        const entry = lists[selectedGroup].find((f) => f.path === selectedPath);
        if (entry) void loadDiff(entry);
      }
    } catch (err) {
      if (seq !== refreshSeq) return;
      isRepo = true;
      hasHead = false;
      files = [];
      staged = [];
      unstaged = [];
      opts.onCountChange?.(0);
      renderFileList();
      setStatus(err instanceof Error && err.message ? err.message : t('panel.remaining.13'), true);
    } finally {
      if (seq === refreshSeq) refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', () => void refresh());
  discardAllBtn.addEventListener('click', () => openDiscardConfirm(files, true));
  commitInput.addEventListener('input', saveDraft);
  generateCommitBtn.addEventListener('click', async () => {
    const platform = opts.getPlatform();
    const conv = activeConv;
    if (!platform || !conv || scope !== 'folder' || generateCommitBtn.disabled) return;
    const controller = new AbortController();
    const revision = draftRevision;
    const initialDraft = commitInput.value;
    const cwd = repoRoot || currentCwd;
    const config = { agent: conv.activeAgent, model: conv.activeModel || undefined, effort: conv.activeEffort || undefined };
    const run = createInternalTask({ getPlatform: () => platform, getConfig: async () => config, start: opts.startCommitMessageTask });
    generation = controller;
    setStatus('');
    setButtonBusy(generateCommitBtn, true, t('changes.generate_commit_busy'));
    updateCommitButton();
    try {
      const prompt = await commitMessagePrompt(platform, cwd);
      if (controller.signal.aborted) return;
      const output = await run(prompt, controller.signal, { kind: 'commit-message', conversationId: conv.id });
      const subject = output.trim().split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('```'));
      if (!subject) throw new Error('Empty commit subject');
      if (!controller.signal.aborted && revision === draftRevision && commitInput.value === initialDraft) {
        commitInput.value = subject.replace(/^(["`])(.+)\1$/, '$2').slice(0, 200);
        saveDraft();
      }
    } catch {
      if (!controller.signal.aborted) setStatus(t('changes.generate_commit_failed'), true);
    } finally {
      if (generation === controller) {
        cancelGeneration();
        updateCommitButton();
      }
    }
  });

  commitForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const platform = opts.getPlatform();
    const msg = commitInput.value.trim();
    if (scope !== 'folder' || !platform || !msg || !staged.length || busy) return;

    const cwd = currentCwd;
    const conv = activeConv;
    const draftRepo = repoKey;
    cancelGeneration();
    busy = true;
    renderFileList();
    setStatus('');
    setButtonBusy(commitBtn, true, 'Menyimpan…');
    try {
      await git.commitIndex(platform, repoRoot || cwd, msg);
      if (cwd === currentCwd && conv === activeConv && commitInput.value.trim() === msg) {
        commitInput.value = '';
        saveDraft();
      } else if (conv && draftOf(conv, draftRepo).trim() === msg) setDraft(conv, draftRepo, '');
      await refresh();
      if (cwd === currentCwd && conv === activeConv && !statusEl.textContent) setStatus('Commit lokal berhasil dibuat.');
    } catch (err) {
      if (cwd === currentCwd && conv === activeConv) setStatus(err instanceof Error && err.message ? err.message : t('panel.remaining.14'), true);
    } finally {
      busy = false;
      setButtonBusy(commitBtn, false);
      renderFileList();
    }
  });

  return {
    setWorktree(worktree: Conversation['worktree'] | null | undefined, title = '', groupMembers: WorktreeGroupMember[] = []): void {
      inWorktree = Boolean(worktree);
      worktreeActions.setWorktree(worktree ?? null, title, groupMembers);
    },
    /**
     * The chat whose changes the scopes filter. Updates only the controls; the list refreshes when the
     * turn ends, when the tab is shown, or when the chat changes. `repo` names the folder shown when the
     * chat has several.
     */
    setActivity(conv: Conversation | null, repo?: { key: string; base: string }): void {
      const nextKey = repo?.key ?? '';
      const resetScope = activeConv !== conv && scope !== 'folder';
      if (activeConv !== conv || repoKey !== nextKey) {
        cancelGeneration();
        commitInput.value = conv ? draftOf(conv, nextKey) : '';
      }
      activeConv = conv;
      repoKey = nextKey;
      baseHead = repo ? repo.base : conv?.chatBaseHead ?? '';
      if (scope === 'branch' && !baseHead) scope = 'folder';
      if (resetScope) {
        refreshSeq++;
        diffSeq++;
        turnId = '';
        selectedPath = '';
        files = [];
        staged = [];
        unstaged = [];
        dragged = null;
        changeList.reset();
        stagedChanges.reset();
        refreshBtn.disabled = false;
        setStatus('');
        opts.onCountChange?.(0);
        renderFileList();
      }
      renderScopeControls();
      updateCommitButton();
    },
    setCwd(cwd: string): void {
      const next = cwd || '~';
      if (next !== currentCwd) {
        cancelGeneration();
        currentCwd = next;
        repoRoot = '';
        selectedPath = '';
        changeList.reset();
        stagedChanges.reset();
        refreshSeq++;
        diffSeq++;
        files = [];
        staged = [];
        unstaged = [];
        dragged = null;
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
    refreshBranch: () => worktreeActions.refreshBranch(),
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
