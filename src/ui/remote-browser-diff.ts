// Read-only changes from the selected turn's snapshot.
import { parseDiffLines, type DiffLine } from '../core/git.js';
import { MAX_DIFF_LINE_CHARS } from '../core/remote/conversation-snapshot.js';
import { renderDiffLines } from './diff-lines.js';
import { createUiButton, createUiElement } from './primitives.js';
import { changedFiles } from './step-summary.js';
import type { AgentStep } from './state.js';

function turnDiff(path: string, steps: AgentStep[]): { lines: DiffLine[]; truncated: boolean } {
  let truncated = false;
  const lines = steps.flatMap(step => {
    const info = step.info;
    if (!info || !changedFiles([step]).some(file => file.path === path)) return [];
    const diff = info.diff ?? [];
    const files = info.files ?? [];
    const multiFile = files.length > 1;
    const ranges = multiFile
      ? files.flatMap(file => file.path === path && file.diffRange ? [file.diffRange] : []) : [];
    // Older multi-file records have no way to associate their combined diff with individual files.
    if (multiFile && !ranges.length) return [];
    const selected = ranges.length ? ranges.flatMap(([start, end]) => diff.slice(start, end)) : diff;
    truncated ||= info.diffTruncated === true && (!ranges.length || ranges.some(([, end]) => end > diff.length)
      || selected.some(line => line.length === MAX_DIFF_LINE_CHARS && line.endsWith('…')));
    const raw = selected.join('\n');
    return parseDiffLines(raw).map((line): DiffLine => {
      // Snippets from edit tools have line prefixes but no absolute line numbers.
      if (line.type !== 'meta') return line;
      const prefix = line.text[0];
      if (prefix === '+' || prefix === '-' || prefix === ' ') {
        return { ...line, type: prefix === '+' ? 'add' : prefix === '-' ? 'del' : 'context', text: line.text.slice(1) };
      }
      return line;
    });
  });
  return { lines, truncated };
}

export function createRemoteDiffView() {
  const el = createUiElement('dialog', 'remote-diff');
  el.setAttribute('aria-labelledby', 'remote-diff-title');
  const header = createUiElement('header', 'remote-diff-header');
  const title = createUiElement('h2', '', 'Perubahan file');
  title.id = 'remote-diff-title';
  const closeButton = createUiButton({ label: 'Tutup', size: 'sm', icon: 'x', onClick: close });
  header.append(title, closeButton);
  const file = createUiElement('p', 'remote-diff-path');
  const note = createUiElement('p', 'remote-diff-note', 'Perubahan dipotong. Lihat lengkapnya di Mac.');
  const body = createUiElement('div', 'remote-diff-lines');
  body.tabIndex = 0;
  body.setAttribute('aria-label', 'Rincian perubahan');
  el.append(header, file, note, body);
  let waitingForBack = false;

  function dismiss(): void {
    waitingForBack = false;
    window.removeEventListener('popstate', dismiss);
    if (el.open) el.close();
  }

  function close(): void {
    if (!el.open || waitingForBack) return;
    waitingForBack = true;
    window.history.back();
  }

  el.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  });

  return {
    el,
    close,
    open(path: string, steps: AgentStep[]): void {
      if (el.open) return;
      const { lines, truncated } = turnDiff(path, steps);
      file.textContent = path;
      note.hidden = !truncated;
      if (lines.length) renderDiffLines(body, lines);
      else body.textContent = 'Rincian perubahan tidak tersedia.';
      body.scrollTop = 0;
      body.scrollLeft = 0;
      el.showModal();
      window.history.pushState({ remoteDiff: true }, '');
      window.addEventListener('popstate', dismiss);
      closeButton.focus();
    },
  };
}
