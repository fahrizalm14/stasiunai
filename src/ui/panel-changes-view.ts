import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
import { createIcon } from './icons.js';
import { createFileIcon } from './language-icons.js';
import { manageDialog } from './dialog-lifecycle.js';

import type { DiffLine } from '../core/git.js';
import type { IconName } from './primitives.js';

export interface ChangeFileEntry {
  path: string;
  kind: keyof typeof STATUS_BADGE | string;
}

const STATUS_BADGE = {
  added: { letter: 'A', cls: 'is-added', label: 'Ditambahkan' },
  modified: { letter: 'M', cls: 'is-modified', label: 'Diubah' },
  deleted: { letter: 'D', cls: 'is-deleted', label: 'Dihapus' },
  untracked: { letter: 'U', cls: 'is-untracked', label: 'Baru' },
  renamed: { letter: 'R', cls: 'is-renamed', label: 'Diganti nama' },
};

/** Split a repo-relative path into basename and directory prefix. */
function splitPath(relPath: string) {
  const idx = relPath.lastIndexOf('/');
  if (idx === -1) return { name: relPath, dir: '' };
  return { name: relPath.slice(idx + 1), dir: relPath.slice(0, idx) };
}

/** Render diff lines strictly via textContent (never innerHTML). */
export function renderDiffLines(target: HTMLElement, lines: DiffLine[]): void {
  const rows = document.createElement('div');
  rows.className = 'diff-rows';
  for (const line of lines) {
    const row = document.createElement('div');
    row.className = `diff-line diff-line-${line.type}`;

    const oldEl = document.createElement('span');
    oldEl.className = 'diff-ln';
    oldEl.textContent = line.oldLine == null ? '' : String(line.oldLine);

    const newEl = document.createElement('span');
    newEl.className = 'diff-ln';
    newEl.textContent = line.newLine == null ? '' : String(line.newLine);

    const signEl = document.createElement('span');
    signEl.className = 'diff-sign';
    signEl.textContent = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';

    const codeEl = document.createElement('span');
    codeEl.className = 'diff-code';
    codeEl.textContent = line.text;

    row.append(oldEl, newEl, signEl, codeEl);
    rows.appendChild(row);
  }
  target.replaceChildren(rows);
}

export function fillChangeButton(selectBtn: HTMLElement, file: ChangeFileEntry): void {
  const info = STATUS_BADGE[file.kind as keyof typeof STATUS_BADGE] || STATUS_BADGE.modified;
  const badge = document.createElement('span');
  badge.className = `change-status ${info.cls}`;
  badge.textContent = info.letter;
  badge.title = info.label;

  const { name, dir } = splitPath(file.path);
  const nameWrap = document.createElement('span');
  nameWrap.className = 'change-file-text';

  const nameEl = document.createElement('span');
  nameEl.className = 'change-file-name';
  nameEl.textContent = name;
  nameWrap.appendChild(nameEl);

  if (dir) {
    const dirEl = document.createElement('span');
    dirEl.className = 'change-file-dir';
    dirEl.textContent = dir;
    nameWrap.appendChild(dirEl);
  }

  selectBtn.append(badge, createFileIcon(file.path), nameWrap);
}

export function buildChangesView(container: HTMLElement) {
  container.className = 'panel-tab-view panel-changes';

  // Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'panel-toolbar';

  const summaryEl = document.createElement('span');
  summaryEl.className = 'panel-toolbar-title';
  panelLabel(summaryEl, 'textContent', 'panel.static.16');

  const toolbarActions = document.createElement('div');
  toolbarActions.className = 'panel-toolbar-actions';

  const discardAllBtn = document.createElement('button');
  discardAllBtn.type = 'button';
  discardAllBtn.className = 'panel-btn-ghost is-danger';
  discardAllBtn.hidden = true;
  panelLabel(discardAllBtn, 'textContent', 'panel.static.17');
  discardAllBtn.hidden = true;

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'panel-icon-btn';
  panelLabel(refreshBtn, 'aria-label', 'panel.static.18');
  panelLabel(refreshBtn, 'title', 'panel.static.19');
  refreshBtn.appendChild(createIcon('refresh', { size: 14 }));

  toolbarActions.append(discardAllBtn, refreshBtn);
  toolbar.append(summaryEl, toolbarActions);

  // Status / error banner
  const statusEl = document.createElement('p');
  statusEl.className = 'panel-status-msg';
  statusEl.setAttribute('role', 'status');
  statusEl.hidden = true;

  // Empty state
  const emptyEl = document.createElement('div');
  emptyEl.className = 'panel-empty';
  emptyEl.hidden = true;

  // Scrollable body: file list + diff pane
  const body = document.createElement('div');
  body.className = 'panel-changes-body';

  const fileList = document.createElement('ul');
  fileList.className = 'panel-changes-list';
  fileList.setAttribute('role', 'list');

  const diffWrap = document.createElement('div');
  diffWrap.className = 'panel-diff-wrap';
  diffWrap.hidden = true;

  const diffHeader = document.createElement('div');
  diffHeader.className = 'panel-diff-header';

  const diffTitle = document.createElement('span');
  diffTitle.className = 'panel-diff-title';

  const diffBadge = document.createElement('span');
  diffBadge.className = 'panel-diff-note';
  diffBadge.hidden = true;

  diffHeader.append(diffTitle, diffBadge);

  const diffContent = document.createElement('div');
  diffContent.className = 'panel-diff-content';

  diffWrap.append(diffHeader, diffContent);
  body.append(fileList, diffWrap);

  // Worktree actions (hidden outside worktree chats)
  const worktreeActionsEl = document.createElement('div');
  worktreeActionsEl.className = 'panel-worktree-actions-host';

  // Commit footer
  const commitForm = document.createElement('form');
  commitForm.className = 'panel-commit-form';
  commitForm.hidden = true;

  const commitRow = document.createElement('div');
  commitRow.className = 'panel-commit-row';

  const commitInput = document.createElement('input');
  commitInput.type = 'text';
  commitInput.className = 'panel-input panel-commit-input';
  commitInput.placeholder = 'Pesan commit…';
  panelLabel(commitInput, 'aria-label', 'panel.static.20');

  const commitBtn = document.createElement('button');
  commitBtn.type = 'submit';
  commitBtn.className = 'panel-btn-primary panel-commit-btn';
  commitBtn.textContent = 'Commit';
  commitBtn.disabled = true;

  commitRow.append(commitInput, commitBtn);

  const commitNote = document.createElement('div');
  commitNote.className = 'panel-commit-note';
  panelLabel(commitNote, 'textContent', 'panel.static.21');

  commitForm.append(commitRow, commitNote);

  // Scope row: which files the list shows (folder, this chat, one turn, or since the chat's first commit)
  const scopeRow = document.createElement('div');
  scopeRow.className = 'panel-scope-row';
  // Same pill + popover menu as the composer's model and permission controls.
  const scope = createScopePill('Cakupan perubahan', 'layers');
  const turn = createScopePill('Giliran', 'clock');
  turn.pill.hidden = true;
  const scopeNote = document.createElement('p');
  scopeNote.className = 'panel-scope-note';
  scopeRow.append(scope.pill, turn.pill, scopeNote);

  container.replaceChildren(toolbar, scopeRow, statusEl, emptyEl, body, worktreeActionsEl, commitForm);
  return { summaryEl, discardAllBtn, refreshBtn, toolbarActions, statusEl, emptyEl, fileList,
    diffWrap, diffTitle, diffBadge, diffContent, worktreeActionsEl, commitForm, commitInput, commitBtn,
    scopePill: scope.pill, scopeLabel: scope.label, turnPill: turn.pill, turnLabel: turn.label, scopeNote };
}

/** Pill trigger for a scope menu, styled like the composer pills. */
function createScopePill(ariaLabel: string, icon: IconName) {
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'composer-pill panel-scope-pill';
  pill.setAttribute('aria-haspopup', 'menu');
  pill.setAttribute('aria-expanded', 'false');
  pill.setAttribute('aria-label', ariaLabel);
  const label = document.createElement('span');
  label.className = 'pill-label';
  pill.append(
    createIcon(icon, { size: 14, className: 'pill-icon' }),
    label,
    createIcon('chevron-down', { size: 13, className: 'pill-chevron' }),
  );
  return { pill, label };
}

export function createDiscardDialog(host: HTMLElement) {
  // Discard confirmation dialog
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog panel-confirm-dialog';

  const dlgTitle = document.createElement('h2');
  dlgTitle.className = 'dialog-title';
  panelLabel(dlgTitle, 'textContent', 'panel.static.22');

  const dlgDesc = document.createElement('p');
  dlgDesc.className = 'dialog-body';

  const dlgError = document.createElement('p');
  dlgError.className = 'panel-status-msg is-error';
  dlgError.hidden = true;

  const dlgActions = document.createElement('div');
  dlgActions.className = 'dialog-footer';

  const dlgCancel = document.createElement('button');
  dlgCancel.type = 'button';
  dlgCancel.className = 'btn-secondary';
  panelLabel(dlgCancel, 'textContent', 'panel.static.23');

  const dlgConfirm = document.createElement('button');
  dlgConfirm.type = 'button';
  dlgConfirm.className = 'btn-primary is-danger';
  dlgConfirm.textContent = t('panel.static.24');

  dlgActions.append(dlgCancel, dlgConfirm);
  dialog.append(dlgTitle, dlgDesc, dlgError, dlgActions);
  host.appendChild(dialog);

  const dlgCtrl = manageDialog(dialog, dlgTitle, dlgConfirm, 'panel-discard-title');
  dlgCancel.addEventListener('click', () => dlgCtrl.close());
  return { dlgCtrl, dlgDesc, dlgError, dlgCancel, dlgConfirm };
}
