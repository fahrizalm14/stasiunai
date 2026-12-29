// The file list of the Changes tab. Long lists are drawn in pages and can be searched by name; only
// the drawing is limited, the caller's actions still cover every file.

import { t } from '../core/i18n/index.js';
import * as git from '../core/git.js';
import type { GitStatusEntry } from '../core/git.js';
import { panelLabel } from './panel-language.js';
import { createUiButton, createUiInput } from './primitives.js';
import { fillChangeButton } from './panel-changes-view.js';

export const CHANGE_PAGE_FILES = 500;

export interface ChangeListState {
  selectedPath: string;
  /** Rows carry a discard button. */
  editable: boolean;
  hasHead: boolean;
  busy: boolean;
}

export function createChangeList(list: HTMLElement, actions: {
  onSelect: (file: GitStatusEntry) => void;
  onDiscard: (file: GitStatusEntry) => void;
  onMove?: (files: GitStatusEntry[]) => void;
  group?: 'staged' | 'unstaged';
  onDrag?: (file: GitStatusEntry, event: DragEvent) => void;
  onDragEnd?: () => void;
}) {
  const tools = document.createElement('div');
  tools.className = 'change-list-tools';
  tools.hidden = true;
  const search = createUiInput({ type: 'search', icon: 'search', clearable: true, spellcheck: false, onInput: () => {
    limit = CHANGE_PAGE_FILES;
    draw();
  } });
  panelLabel(search.input, 'placeholder', 'changes.search');
  panelLabel(search.input, 'aria-label', 'changes.search');
  const note = document.createElement('p');
  note.className = 'change-list-note';
  note.setAttribute('role', 'status');
  tools.append(search.el, note);
  list.parentElement?.insertBefore(tools, list);

  let files: GitStatusEntry[] = [];
  let state: ChangeListState = { selectedPath: '', editable: false, hasHead: false, busy: false };
  let limit = CHANGE_PAGE_FILES;
  const rows = new Map<string, HTMLElement>();

  function matches(): GitStatusEntry[] {
    const query = files.length > CHANGE_PAGE_FILES ? search.value.trim().toLowerCase() : '';
    return query ? files.filter(file => file.path.toLowerCase().includes(query)) : files;
  }

  function buildRow(file: GitStatusEntry): HTMLElement {
    const li = document.createElement('li');
    li.className = file.path === state.selectedPath ? 'change-row is-selected' : 'change-row';

    const selectBtn = createUiButton({ variant: 'custom', className: 'change-row-btn' });
    fillChangeButton(selectBtn, file);
    selectBtn.addEventListener('click', () => actions.onSelect(file));
    li.append(selectBtn);

    if (state.editable) {
      const discardBtn = createUiButton({ variant: 'custom', className: 'change-discard-btn' });
      const needsHead = !state.hasHead && file.kind !== 'untracked';
      discardBtn.disabled = needsHead || state.busy;
      discardBtn.title = needsHead ? git.NO_HEAD_DISCARD : t('changes.discard_path', { path: file.path });
      discardBtn.textContent = t('changes.discard_short');
      discardBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        actions.onDiscard(file);
      });

      const discardControl = document.createElement('span');
      discardControl.className = 'change-discard-control';
      if (needsHead) discardControl.title = git.NO_HEAD_DISCARD;
      discardControl.appendChild(discardBtn);
      li.append(discardControl);
    }
    if (state.editable && actions.group && actions.onMove) {
      li.append(moveButton(actions.group, state.busy, () => actions.onMove?.([file])));
      li.draggable = !state.busy;
      li.addEventListener('dragstart', event => actions.onDrag?.(file, event));
      li.addEventListener('dragend', () => actions.onDragEnd?.());
    }
    return li;
  }

  function moreRow(found: GitStatusEntry[]): HTMLElement {
    const li = document.createElement('li');
    li.className = 'change-list-more';
    li.append(createUiButton({
      label: t('changes.show_more', { count: found.length - limit }),
      size: 'sm',
      onClick: () => {
        const from = limit;
        limit += CHANGE_PAGE_FILES;
        li.remove();
        append(found, from);
      },
    }));
    return li;
  }

  /** Add the page of rows that starts at `from`, plus the next "show more" row. */
  function append(found: GitStatusEntry[], from: number): void {
    const frag = document.createDocumentFragment();
    for (const file of found.slice(from, limit)) {
      const row = buildRow(file);
      rows.set(file.path, row);
      frag.appendChild(row);
    }
    if (found.length > limit) frag.appendChild(moreRow(found));
    list.appendChild(frag);
    updateNote(found);
  }

  function updateNote(found: GitStatusEntry[]): void {
    if (files.length <= CHANGE_PAGE_FILES) return;
    const shown = Math.min(limit, found.length);
    note.textContent = t(state.editable ? 'changes.showing_all_actions' : 'changes.showing', { shown, total: files.length });
  }

  function draw(): void {
    rows.clear();
    list.replaceChildren();
    tools.hidden = files.length <= CHANGE_PAGE_FILES;
    append(matches(), 0);
  }

  return {
    render(next: GitStatusEntry[], nextState: ChangeListState): void {
      files = next;
      state = { ...nextState };
      // A selected file further down stays on screen.
      const index = matches().findIndex(file => file.path === state.selectedPath);
      if (index >= limit) limit = Math.ceil((index + 1) / CHANGE_PAGE_FILES) * CHANGE_PAGE_FILES;
      draw();
    },
    /** Move the selection without rebuilding any row. */
    select(path: string): void {
      rows.get(state.selectedPath)?.classList.remove('is-selected');
      rows.get(path)?.classList.add('is-selected');
      state.selectedPath = path;
    },
    /** Drop all rows, for an empty state or a panel that is not on screen. */
    clear(): void {
      files = [];
      rows.clear();
      list.replaceChildren();
      tools.hidden = true;
    },
    /** Back to the first page without a search, for another folder or scope. */
    reset(): void {
      limit = CHANGE_PAGE_FILES;
      search.value = '';
    },
  };
}

function moveButton(group: 'staged' | 'unstaged', disabled: boolean, onClick: () => void) {
  const button = createUiButton({
    variant: 'custom', className: 'panel-icon-btn change-stage-btn', onClick,
    label: group === 'staged' ? '−' : '+',
  });
  const key = group === 'staged' ? 'changes.unstage' : 'changes.stage';
  panelLabel(button, 'aria-label', key);
  panelLabel(button, 'title', key);
  button.disabled = disabled;
  return button;
}

export function createIndexGroup(
  section: HTMLElement, group: 'staged' | 'unstaged', move: (files: GitStatusEntry[]) => void,
  drop: (group: 'staged' | 'unstaged', event: DragEvent) => boolean,
) {
  const header = document.createElement('div');
  header.className = 'change-group-header';
  const title = document.createElement('h3');
  title.textContent = group === 'staged' ? 'Staged Changes' : 'Changes';
  let files: GitStatusEntry[] = [];
  const action = moveButton(group, true, () => move(files));
  const key = group === 'staged' ? 'changes.unstage_all' : 'changes.stage_all';
  panelLabel(action, 'aria-label', key);
  panelLabel(action, 'title', key);
  header.append(title, action);
  section.prepend(header);
  section.addEventListener('dragover', event => {
    if (drop(group, event)) event.preventDefault();
  });
  section.addEventListener('drop', event => {
    if (drop(group, event)) event.preventDefault();
  });
  return (next: GitStatusEntry[], busy: boolean, grouped: boolean) => {
    files = next;
    header.hidden = !grouped;
    action.disabled = busy || !files.length;
  };
}
