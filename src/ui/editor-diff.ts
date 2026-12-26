// Diff pane of one Code Editor window. It reads the window's own folder through the same git reader as the
// Changes panel: the file on disk against the last commit, with an untracked file shown as all additions.

import { t } from '../core/i18n/index.js';
import * as git from '../core/git.js';
import { createIcon } from './icons.js';
import { renderDiffLines } from './panel-changes-view.js';
import { createSpinner } from './spinner.js';

/**
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   getCwd: () => string,
 *   onClose?: () => void,
 * }} opts
 */
export function createEditorDiff(opts) {
  const el = document.createElement('section');
  el.className = 'editor-diff';
  el.hidden = true;
  el.setAttribute('aria-label', t('editor.diff.title'));

  const head = document.createElement('div');
  head.className = 'editor-diff-head';
  const title = document.createElement('span');
  title.className = 'editor-diff-title';
  const note = document.createElement('span');
  note.className = 'editor-diff-note';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'panel-btn-ghost editor-diff-close';
  closeBtn.append(createIcon('x', { size: 13 }));
  const closeLabel = document.createElement('span');
  closeLabel.textContent = t('editor.diff.close');
  closeBtn.append(closeLabel);
  head.append(title, note, closeBtn);

  const content = document.createElement('div');
  content.className = 'editor-diff-content';
  content.setAttribute('tabindex', '0');
  el.append(head, content);

  let seq = 0;
  let open = false;

  function hide() {
    if (!open) return;
    open = false;
    seq += 1;
    el.hidden = true;
    content.replaceChildren();
    opts.onClose?.();
  }

  function message(text, isError = false) {
    const line = document.createElement('p');
    line.className = isError ? 'panel-diff-empty is-error' : 'panel-diff-empty';
    line.textContent = text;
    content.replaceChildren(line);
  }

  /**
   * @param {string} relPath
   * @param {{ untracked?: boolean, unsaved?: boolean }} [options]
   */
  async function show(relPath, { untracked = false, unsaved = false } = {}) {
    const platform = opts.getPlatform();
    if (!platform) return;
    open = true;
    const mine = ++seq;
    el.hidden = false;
    title.textContent = relPath;
    title.title = relPath;
    note.textContent = unsaved ? t('editor.diff.unsaved_note') : '';
    const loading = document.createElement('div');
    loading.className = 'panel-loading-row';
    const label = document.createElement('span');
    label.textContent = t('editor.diff.loading');
    loading.append(createSpinner({ size: 12 }), label);
    content.replaceChildren(loading);
    closeBtn.focus?.();
    try {
      const res = await git.diff(platform, opts.getCwd(), relPath, { untracked });
      if (mine !== seq) return;
      if (res.binary) return message(t('editor.diff.binary'));
      if (!res.lines.length) return message(t('editor.diff.empty'));
      renderDiffLines(content, res.lines);
      const flags = [];
      if (res.untracked) flags.push(t('editor.diff.new_file'));
      if (res.truncated) flags.push(t('editor.diff.truncated'));
      if (flags.length) note.textContent = [...flags, note.textContent].filter(Boolean).join(' · ');
    } catch (error) {
      if (mine !== seq) return;
      message(error instanceof Error && error.message ? error.message : t('editor.diff.error'), true);
    }
  }

  closeBtn.addEventListener('click', hide);
  el.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    hide();
  });

  return {
    el,
    show,
    hide,
    isOpen: () => open,
    translate() {
      el.setAttribute('aria-label', t('editor.diff.title'));
      closeLabel.textContent = t('editor.diff.close');
    },
  };
}
