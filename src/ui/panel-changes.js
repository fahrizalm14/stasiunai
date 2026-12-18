// Changes tab: git status list, safe textContent diff viewer, discard confirmation, and local-only commit.
// The list can narrow to the files one chat changed, one of its turns, or everything since its first commit.
// Only the working-folder scope can discard or commit; the other scopes are read-only.

import * as git from '../core/git.js';
import { createSpinner, setButtonBusy } from './spinner.js';
import { buildChangesView, createDiscardDialog, fillChangeButton, renderDiffLines } from './panel-changes-view.js';
import { createWorktreeActions } from './panel-worktree-actions.js';
import { createPopover } from './popover.js';
import { createPullRequestIndicator } from './panel-pull-request.js';
import { SCOPES, inScope, scopePaths, turnsWithChanges } from './panel-changes-scope.js';

export { renderDiffLines } from './panel-changes-view.js';

const EMPTY_TEXT = {
  folder: 'Tidak ada perubahan lokal.',
  chat: 'Chat ini belum mengubah file.',
  turn: 'Giliran ini belum mengubah file.',
  branch: 'Belum ada perubahan sejak commit awal chat.',
};

/**
 * Create the Perubahan (Changes) tab view.
 * @param {HTMLElement} container
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   dialogHost?: HTMLElement,
 *   onCountChange?: (count: number) => void,
 * }} opts
 */
export function createChangesTab(container, opts) {
  const { summaryEl, discardAllBtn, refreshBtn, toolbarActions, statusEl, emptyEl, fileList,
    diffWrap, diffTitle, diffBadge, diffContent, worktreeActionsEl, commitForm, commitInput, commitBtn,
    scopePill, scopeLabel, turnPill, turnLabel, scopeNote } = buildChangesView(container);
  const popover = createPopover(opts.dialogHost || container);

  const { dlgCtrl, dlgDesc, dlgError, dlgCancel, dlgConfirm } = createDiscardDialog(opts.dialogHost || container);

  let currentCwd = '~';
  let isRepo = true;
  let hasHead = false;
  let pendingCwd = '';
  /** @type {import('../core/git.js').GitStatusEntry[]} */
  let files = [];
  let selectedPath = '';
  let refreshSeq = 0;
  let diffSeq = 0;
  let busy = false;
  /** @type {import('../core/git.js').GitStatusEntry[]} */
  let pendingDiscard = [];
  /** @type {import('./panel-changes-scope.js').ChangeScope} */
  let scope = 'folder';
  let turnId = '';
  /** @type {import('./state.js').Conversation | null} */
  let activeConv = null;
  /** Commit the chat started from; the "Sejak commit awal" scope compares against it. */
  let baseHead = '';

  function setStatus(message, isError = false) {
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

  function updateCommitButton() {
    commitBtn.disabled = busy || !isRepo || files.length === 0 || !commitInput.value.trim();
  }

  function openDiscardConfirm(entries, all = false) {
    if (scope !== 'folder') return;
    if (!entries.length || busy || (!hasHead && (all || entries.some(f => f.kind !== 'untracked')))) return;
    pendingDiscard = [...entries];
    pendingCwd = currentCwd;
    dlgError.hidden = true;
    dlgError.textContent = '';

    if (all) {
      const trashCount = entries.filter(file => file.kind === 'untracked').length;
      dlgDesc.textContent = `Perubahan pada ${entries.length} file akan dibatalkan. ${trashCount} file akan dipindah ke Sampah.`;
      dlgConfirm.textContent = `Batalkan ${entries.length} perubahan`;
    } else {
      const f = entries[0];
      dlgDesc.textContent = f.kind === 'untracked'
        ? `File baru "${f.path}" akan dipindah ke Sampah.`
        : `Perubahan lokal pada "${f.path}" akan dikembalikan ke versi terakhir (HEAD).`;
      dlgConfirm.textContent = 'Batalkan perubahan';
    }
    dlgCtrl.open(dlgCancel);
  }

  dlgConfirm.addEventListener('click', async () => {
    const platform = opts.getPlatform();
    if (!platform || !pendingDiscard.length || pendingCwd !== currentCwd || busy) return;
    const cwd = pendingCwd;
    busy = true;
    dlgCancel.disabled = true;
    updateCommitButton();
    setButtonBusy(dlgConfirm, true, 'Membatalkan…');
    dlgError.hidden = true;

    try {
      while (pendingDiscard.length) {
        const entry = pendingDiscard[0];
        await git.discard(platform, cwd, entry.path, { untracked: entry.kind === 'untracked' });
        pendingDiscard.shift();
      }
    } catch (err) {
      dlgError.textContent = err?.message || 'Gagal membatalkan perubahan.';
      dlgError.hidden = false;
    } finally {
      busy = false;
      dlgCancel.disabled = false;
      setButtonBusy(dlgConfirm, false);
      dlgCtrl.close();
      await refresh();
      if (!dlgError.hidden && cwd === currentCwd) setStatus(dlgError.textContent, true);
    }
  });

  async function loadDiff(entry) {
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
    loading.append(createSpinner({ size: 12 }), Object.assign(document.createElement('span'), { textContent: 'Memuat diff…' }));
    diffContent.replaceChildren(loading);

    try {
      const res = await git.diff(platform, currentCwd, entry.path, {
        untracked: entry.kind === 'untracked',
        ...(scope === 'branch' ? { base: baseHead } : {}),
      });
      if (seq !== diffSeq) return;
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
        empty.textContent = 'Tidak ada perbedaan teks untuk ditampilkan.';
        diffContent.replaceChildren(empty);
      } else {
        renderDiffLines(diffContent, res.lines);
      }
    } catch (err) {
      if (seq !== diffSeq) return;
      const errEl = document.createElement('div');
      errEl.className = 'panel-diff-empty is-error';
      errEl.textContent = err?.message || 'Gagal memuat diff.';
      diffContent.replaceChildren(errEl);
    }
  }

  function renderFileList() {
    const editable = scope === 'folder';
    if (!isRepo) {
      emptyEl.textContent = 'Folder ini bukan repo git';
      emptyEl.hidden = false;
      fileList.replaceChildren();
      diffWrap.hidden = true;
      discardAllBtn.hidden = true;
      commitForm.hidden = true;
      summaryEl.textContent = 'Perubahan';
      updateCommitButton();
      return;
    }

    if (files.length === 0) {
      emptyEl.textContent = EMPTY_TEXT[scope];
      emptyEl.hidden = false;
      fileList.replaceChildren();
      diffWrap.hidden = true;
      discardAllBtn.hidden = true;
      commitForm.hidden = true;
      summaryEl.textContent = 'Perubahan (0)';
      updateCommitButton();
      return;
    }

    emptyEl.hidden = true;
    discardAllBtn.hidden = !editable;
    discardAllBtn.disabled = !hasHead || busy;
    discardAllBtn.title = hasHead ? '' : git.NO_HEAD_DISCARD;
    commitForm.hidden = !editable;
    summaryEl.textContent = `Perubahan (${files.length})`;

    const frag = document.createDocumentFragment();
    for (const file of files) {
      const li = document.createElement('li');
      li.className = file.path === selectedPath ? 'change-row is-selected' : 'change-row';

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'change-row-btn';

      fillChangeButton(selectBtn, file);
      selectBtn.addEventListener('click', () => {
        selectedPath = file.path;
        renderFileList();
        void loadDiff(file);
      });
      li.append(selectBtn);

      if (editable) {
        const discardBtn = document.createElement('button');
        discardBtn.type = 'button';
        discardBtn.className = 'change-discard-btn';
        const needsHead = !hasHead && file.kind !== 'untracked';
        discardBtn.disabled = needsHead || busy;
        discardBtn.title = needsHead ? git.NO_HEAD_DISCARD : `Batalkan ${file.path}`;
        discardBtn.textContent = 'Batalkan';
        discardBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          openDiscardConfirm([file]);
        });

        const discardControl = document.createElement('span');
        discardControl.className = 'change-discard-control';
        if (needsHead) discardControl.title = git.NO_HEAD_DISCARD;
        discardControl.appendChild(discardBtn);
        li.append(discardControl);
      }
      frag.appendChild(li);
    }
    fileList.replaceChildren(frag);
    updateCommitButton();
  }

  /** @param {{number: number, files: unknown[]}} turn */
  const turnText = turn => `Giliran ${turn.number} · ${turn.files.length} file`;

  /** Scope controls follow the chat: pill labels, the turn pill's visibility, and the note. */
  function renderScopeControls() {
    scopeLabel.textContent = SCOPES.find(item => item.id === scope)?.label ?? '';
    const turns = turnsWithChanges(activeConv?.messages ?? []);
    turnPill.hidden = scope !== 'turn';
    if (scope === 'turn') {
      turnId = turns.find(turn => turn.id === turnId)?.id ?? turns[0]?.id ?? '';
      const current = turns.find(turn => turn.id === turnId);
      turnLabel.textContent = current ? turnText(current) : 'Belum ada giliran dengan perubahan';
      turnPill.disabled = !turns.length;
    }
    scopeNote.textContent = SCOPES.find(item => item.id === scope)?.note ?? '';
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
   * @param {string} platform
   */
  async function loadEntries(platform) {
    if (scope === 'branch') {
      return { repo: true, hasHead: true, files: await git.branchChanges(platform, currentCwd, baseHead) };
    }
    const res = await git.status(platform, currentCwd);
    if (scope === 'folder' || !res.repo) return res;
    const paths = scopePaths(scope, activeConv?.messages ?? [], turnId);
    return { ...res, files: res.files.filter(file => inScope(file, res, paths)) };
  }

  async function refresh({ loadSelected = true } = {}) {
    const platform = opts.getPlatform();
    if (!platform) return;
    const seq = ++refreshSeq;
    refreshBtn.disabled = true;
    setStatus('');

    try {
      const res = await loadEntries(platform);
      if (seq !== refreshSeq) return;
      isRepo = res.repo;
      hasHead = res.hasHead;
      if (isRepo) void pullRequests.refresh(currentCwd);
      else pullRequests.hide();
      files = res.files;
      opts.onCountChange?.(isRepo ? files.length : 0);

      const stillSelected = files.find((f) => f.path === selectedPath);
      if (!stillSelected) {
        selectedPath = files[0]?.path || '';
      }
      renderFileList();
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
      setStatus(err?.message || 'Gagal memeriksa status git.', true);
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
      await git.commit(platform, currentCwd, msg, files.map((f) => f.path));
      commitInput.value = '';
      await refresh();
      if (!statusEl.textContent) setStatus('Commit lokal berhasil dibuat.');
    } catch (err) {
      setStatus(err?.message || 'Gagal membuat commit lokal.', true);
    } finally {
      busy = false;
      setButtonBusy(commitBtn, false);
      renderFileList();
    }
  });

  return {
    setWorktree(worktree, title = '') {
      inWorktree = Boolean(worktree);
      worktreeActions.setWorktree(worktree, title);
    },
    /**
     * The chat whose changes the scopes filter. Updates only the controls; the list refreshes when the
     * turn ends, when the tab is shown, or when the chat changes.
     * @param {import('./state.js').Conversation | null} conv
     */
    setActivity(conv) {
      activeConv = conv;
      baseHead = conv?.gitBase?.head ?? '';
      if (scope === 'branch' && !baseHead) scope = 'folder';
      renderScopeControls();
    },
    setCwd(cwd) {
      const next = cwd || '~';
      if (next !== currentCwd) {
        currentCwd = next;
        selectedPath = '';
        refreshSeq++;
        diffSeq++;
        files = [];
        opts.onCountChange?.(0);
        hasHead = false;
        dlgCtrl.close();
        worktreeActions.closeDialog();
        renderFileList();
      }
    },
    refresh,
    onShow() {
      void refresh();
    },
    onTurnDone(options) {
      void refresh(options);
    },
  };
}
