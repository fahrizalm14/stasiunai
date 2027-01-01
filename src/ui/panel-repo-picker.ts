// Folder picker for panel tabs that show one folder at a time. Hidden when the chat has a single folder.

import { createPopover } from './popover.js';
import { createScopePill } from './panel-changes-view.js';
import type { RepoTarget } from './repo-targets.js';

export interface RepoPickerOptions {
  host: HTMLElement;
  label: string;
  onSelect: (target: RepoTarget) => void;
}

export function createRepoPicker({ host, label: ariaLabel, onSelect }: RepoPickerOptions) {
  const el = document.createElement('div');
  el.className = 'panel-repo-picker';
  el.hidden = true;
  const { pill, label } = createScopePill(ariaLabel, 'folder');
  const pathEl = document.createElement('span');
  pathEl.className = 'panel-repo-path';
  el.append(pill, pathEl);
  const popover = createPopover(host, { restoreFocusOnDismiss: true });
  let targets: readonly RepoTarget[] = [];
  let selected: RepoTarget | null = null;

  function render() {
    el.hidden = targets.length < 2;
    label.textContent = selected?.name ?? 'Pilih folder';
    pill.setAttribute('aria-label', `${ariaLabel}: ${label.textContent}`);
    pathEl.textContent = selected?.path ?? '';
    pathEl.title = selected?.path ?? '';
  }

  pill.addEventListener('click', () => {
    if (popover.isOpen(pill)) {
      popover.close(true);
      return;
    }
    popover.openMenu({
      anchor: pill,
      title: ariaLabel,
      align: 'left',
      items: targets.map(target => ({
        label: target.name,
        description: target.path,
        badge: target.mode === 'worktree' ? 'Worktree' : undefined,
        icon: 'folder' as const,
        role: 'menuitemradio' as const,
        checked: target.id === selected?.id,
        onSelect: () => {
          selected = target;
          render();
          onSelect(target);
        },
      })),
    });
  });

  return {
    el,
    /** Replace the choices without reporting a selection. */
    setTargets(next: readonly RepoTarget[], current: RepoTarget | null) {
      popover.close();
      targets = next;
      selected = current;
      render();
    },
    /** Show the folder at a path as selected, for a tab that was moved from elsewhere. */
    showPath(path: string) {
      selected = targets.find(target => target.path === path) ?? null;
      render();
    },
  };
}
