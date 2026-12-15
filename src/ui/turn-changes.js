// End-of-turn card listing the files an agent changed: "7 file diubah", per-file +/−,
// "Tampilkan N lagi" and a "Lihat perubahan" link to the Changes tab.
import { createIcon } from './icons.js';
import { changedFiles, displayPath, totals } from './step-summary.js';
import { createStats, updateStats } from './step-views.js';

const VISIBLE_FILES = 3;

/**
 * @param {{ onOpenChanges?: () => void, displayPath?: (path: string) => string,
 *   onOpenFile?: (path: string) => void }} handlers
 */
export function createTurnChanges(handlers = {}) {
  const el = document.createElement('section');
  el.className = 'turn-changes';
  el.hidden = true;
  el.setAttribute('aria-label', 'File yang diubah');

  const heading = document.createElement('p');
  heading.className = 'turn-changes-title';
  const list = document.createElement('ul');
  list.className = 'turn-changes-list';
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'turn-changes-more';
  const footer = document.createElement('button');
  footer.type = 'button';
  footer.className = 'turn-changes-open';
  const footerLabel = document.createElement('span');
  footerLabel.textContent = 'Lihat perubahan';
  const footerStats = createStats(0, 0);
  footer.append(footerLabel, footerStats);
  footer.addEventListener('click', () => handlers.onOpenChanges?.());
  el.append(heading, list, more, footer);

  let expanded = false;
  let key = '';
  /** @type {import('./step-summary.js').FileChange[]} */
  let files = [];

  function renderList() {
    const shown = expanded ? files : files.slice(0, VISIBLE_FILES);
    list.replaceChildren(...shown.map(file => {
      const item = document.createElement('li');
      item.className = 'turn-changes-file';
      item.dataset.op = file.op;
      const name = (handlers.displayPath ?? displayPath)(file.path);
      const icon = createIcon('code', { size: 14 });
      let label;
      if (handlers.onOpenFile && file.op !== 'delete') {
        label = document.createElement('button');
        label.type = 'button';
        label.addEventListener('click', () => handlers.onOpenFile?.(file.path));
      } else {
        label = document.createElement('span');
      }
      label.className = 'turn-changes-name';
      label.textContent = name;
      label.title = file.path;
      const tag = file.op === 'create' ? 'A' : file.op === 'delete' ? 'D' : '';
      item.append(icon, label, createStats(file.added, file.removed, tag));
      return item;
    }));
    const hidden = files.length - shown.length;
    more.hidden = hidden <= 0;
    more.textContent = `Tampilkan ${hidden} lagi`;
  }

  more.addEventListener('click', () => {
    expanded = true;
    renderList();
  });

  return {
    el,
    /**
     * @param {import('./state.js').AgentStep[]} steps
     * @param {string | undefined} status Message status; the card shows once the turn ends.
     */
    update(steps, status) {
      const next = status === 'streaming' ? [] : changedFiles(steps);
      const nextKey = JSON.stringify(next);
      if (nextKey === key) return;
      key = nextKey;
      files = next;
      el.hidden = !files.length;
      if (!files.length) return;
      heading.textContent = `${files.length} file diubah`;
      const sum = totals(files);
      updateStats(footerStats, sum.added, sum.removed);
      footer.hidden = !handlers.onOpenChanges;
      renderList();
    },
  };
}
