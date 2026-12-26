// Git state of one Code Editor window: marks for the file tree and a list of changed files, deleted files
// included. The state always comes from the window's own folder, never from the chat that is showing.

import { t } from '../core/i18n/index.js';
import * as git from '../core/git.js';
import { EMPTY_MARKS, MARK_LABEL_KEYS, buildGitMarks } from '../core/git-marks.js';
import { createFileIcon } from './language-icons.js';

/**
 * Status mark for one file, or for a folder that contains changes. The letter is visible text and the status
 * is also spelled out for screen readers, so color is never the only cue.
 * @param {import('../core/git-marks.js').GitMark | 'folder'} mark
 */
export function createGitBadge(mark) {
  const badge = document.createElement('span');
  badge.className = mark === 'folder' ? 'editor-git-mark is-folder' : 'editor-git-mark';
  badge.dataset.mark = mark === 'folder' ? 'dot' : mark;
  const name = t(mark === 'folder' ? 'editor.git.folder_changed' : MARK_LABEL_KEYS[mark]);
  badge.title = name;
  const glyph = document.createElement('span');
  glyph.setAttribute('aria-hidden', 'true');
  glyph.textContent = mark === 'folder' ? '•' : mark;
  const spoken = document.createElement('span');
  spoken.className = 'visually-hidden';
  spoken.textContent = name;
  badge.append(glyph, spoken);
  return badge;
}

/**
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   getCwd: () => string,
 *   onChange?: (marks: ReturnType<typeof buildGitMarks>, repo: boolean) => void,
 *   onOpenFile: (relPath: string) => void,
 *   onShowDiff: (relPath: string, mark: string) => void,
 * }} opts
 */
export function createEditorGit(opts) {
  const el = document.createElement('details');
  el.className = 'editor-changes';
  el.hidden = true;
  const summary = document.createElement('summary');
  summary.className = 'editor-changes-summary';
  const summaryLabel = document.createElement('span');
  const list = document.createElement('div');
  list.className = 'editor-changes-list';
  summary.append(summaryLabel);
  el.append(summary, list);

  let marks = EMPTY_MARKS;
  let repo = false;
  let seq = 0;

  function render() {
    el.hidden = !repo || !marks.list.length;
    summaryLabel.textContent = t('editor.git.changes', { count: marks.list.length });
    const rows = marks.list.map(item => {
      const row = document.createElement('div');
      row.className = 'editor-change-row';
      row.dataset.path = item.path;
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'editor-change-open';
      const name = item.path.split('/').pop() || item.path;
      const path = document.createElement('span');
      path.className = 'editor-change-path';
      path.textContent = item.path;
      path.title = item.path;
      open.append(createGitBadge(item.mark), createFileIcon(name), path);
      open.addEventListener('click', () => {
        if (item.mark === 'D') opts.onShowDiff(item.path, item.mark);
        else opts.onOpenFile(item.path);
      });
      const diff = document.createElement('button');
      diff.type = 'button';
      diff.className = 'editor-change-diff';
      diff.textContent = t('editor.diff.open');
      diff.setAttribute('aria-label', t('editor.diff.open_for', { name }));
      diff.addEventListener('click', () => opts.onShowDiff(item.path, item.mark));
      row.append(open, diff);
      return row;
    });
    list.replaceChildren(...rows);
  }

  async function refresh() {
    const platform = opts.getPlatform();
    if (!platform) return;
    const cwd = opts.getCwd();
    const mine = ++seq;
    let nextRepo = false;
    let next = EMPTY_MARKS;
    try {
      const res = await git.status(platform, cwd);
      nextRepo = Boolean(res.repo);
      if (nextRepo) next = buildGitMarks(res.files);
    } catch {
      // Not a repository, or git is unavailable: the tree simply shows no marks.
    }
    if (mine !== seq || cwd !== opts.getCwd()) return;
    marks = next;
    repo = nextRepo;
    render();
    opts.onChange?.(marks, repo);
  }

  return {
    el,
    refresh,
    getMarks: () => marks,
    isRepo: () => repo,
    translate: render,
    destroy() { seq += 1; },
  };
}
