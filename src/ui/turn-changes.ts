// End-of-turn card listing the files an agent changed: "7 file diubah +52 −1", per-file +/−
// and "Tampilkan N lagi". Clicking a file opens its diff in the Changes tab.
import { createIcon } from './icons.js';
import { changedFiles, displayPath, totals, type FileChange } from './step-summary.js';
import { createStats, updateStats } from './step-views.js';
import type { AgentStep } from './state.js';

const VISIBLE_FILES = 3;

export interface TurnChangesHandlers {
  onOpenChanges?: (path?: string) => void;
  displayPath?: (path: string) => string;
}

export interface TurnChanges {
  el: HTMLElement;
  update(steps: AgentStep[], status: string | undefined): void;
}

export function createTurnChanges(handlers: TurnChangesHandlers = {}): TurnChanges {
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
  let files: FileChange[] = [];

  function renderList(): void {
    const shown = expanded ? files : files.slice(0, VISIBLE_FILES);
    list.replaceChildren(...shown.map(file => {
      const item = document.createElement('li');
      item.className = 'turn-changes-file';
      item.dataset.op = file.op;
      const name = (handlers.displayPath ?? displayPath)(file.path);
      const icon = createIcon('code', { size: 14 });
      const onOpenChanges = handlers.onOpenChanges;
      let label: HTMLElement;
      if (onOpenChanges) {
        const button = document.createElement('button');
        button.type = 'button';
        button.addEventListener('click', () => onOpenChanges(file.path));
        label = button;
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
    /** `status` is the message status; the card shows once the turn ends. */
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
