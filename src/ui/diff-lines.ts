// Diff line renderer shared by the Changes tab and the editor diff. Long diffs are drawn in pages so
// the view stays responsive; all data goes through textContent.

import { t } from '../core/i18n/index.js';
import { createUiButton } from './primitives.js';
import type { DiffLine } from '../core/git.js';

export const DIFF_PAGE_LINES = 2000;
export const DIFF_MAX_LINE_CHARS = 2000;

function diffRow(line: DiffLine): HTMLElement {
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
  const hidden = line.text.length - DIFF_MAX_LINE_CHARS;
  codeEl.textContent = hidden > 0
    ? `${line.text.slice(0, DIFF_MAX_LINE_CHARS)} ${t('diff.line_clipped', { count: hidden })}`
    : line.text;

  row.append(oldEl, newEl, signEl, codeEl);
  return row;
}

/** Render diff lines strictly via textContent (never innerHTML), one page at a time. */
export function renderDiffLines(target: HTMLElement, lines: DiffLine[]): void {
  const rows = document.createElement('div');
  rows.className = 'diff-rows';
  let shown = 0;
  const appendPage = (): void => {
    const end = Math.min(shown + DIFF_PAGE_LINES, lines.length);
    for (; shown < end; shown += 1) rows.appendChild(diffRow(lines[shown]!));
    if (shown >= lines.length) return;
    const more = createUiButton({
      label: t('diff.show_more', { count: lines.length - shown }),
      size: 'sm',
      className: 'diff-more',
      onClick: () => {
        more.remove();
        appendPage();
      },
    });
    rows.appendChild(more);
  };
  appendPage();
  target.replaceChildren(rows);
}
