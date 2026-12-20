// End-of-turn card listing the files an agent changed: "7 file diubah +52 −1", per-file +/−
// and "Tampilkan N lagi". Clicking a file opens its diff in the Changes tab.
import { createIcon } from './icons.js';
import { changedFiles, displayPath, totals } from './step-summary.js';
import { createStats, updateStats } from './step-views.js';

const VISIBLE_FILES = 3;

/**
 * @param {{ onOpenChanges?: (path?: string) => void, displayPath?: (path: string) => string }} handlers
 */
export function createTurnChanges(handlers = {}) {
  const el = document.createElement('section');
  el.className = 'turn-changes';
  el.hidden = true;
  el.setAttribute('aria-label', 'File yang diubah');

  const heading = document.createElement('p');
  heading.className = 'turn-changes-title';
  const headingLabel = document.createElement('span');
  headingLabel.className = 'turn-changes-label';
  const headingStats = createStats(0, 0);
  heading.append(headingLabel, headingStats);
  const list = document.createElement('ul');
  list.className = 'turn-changes-list';
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'turn-changes-more';
  el.append(heading, list, more);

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
      if (handlers.onOpenChanges) {
        label = document.createElement('button');
        label.type = 'button';
        label.addEventListener('click', () => handlers.onOpenChanges?.(file.path));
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
      headingLabel.textContent = `${files.length} file diubah`;
      const sum = totals(files);
      updateStats(headingStats, sum.added, sum.removed);
      renderList();
    },
  };
}
