// Working folder of a chat on the phone: a choice for a new chat, a label once the chat exists.
import type { RemoteWorktreeSnapshot } from '../core/remote/conversation-snapshot.js';
import { createIcon } from './icons.js';
import type { createPopover } from './popover.js';
import { createUiButton, createUiElement } from './primitives.js';
import type { Conversation } from './state.js';

export interface RemoteWorktreePillView {
  conv: Conversation;
  /** The Mac does not list this chat yet. */
  isDraft: boolean;
  /** Only an unsent chat may change its working folder. */
  editable: boolean;
  /** Latest commit of the project; null when it is not a Git project. */
  commit: string | null;
  worktree: RemoteWorktreeSnapshot | undefined;
}

function describe({ conv, isDraft, commit, worktree }: RemoteWorktreePillView): { text: string; tone: string } | null {
  if (worktree?.missing) return { text: worktree.snapshot ? 'Worktree hilang · snapshot' : 'Worktree hilang', tone: 'warning' };
  if (worktree?.base) return { text: `Worktree · ${worktree.base.slice(0, 7)}`, tone: 'worktree' };
  if (worktree || conv.workdirMode === 'worktree') return { text: 'Worktree baru', tone: 'worktree' };
  return isDraft && commit !== null ? { text: 'Folder proyek', tone: 'local' } : null;
}

export function createRemoteWorktreePill(
  popover: ReturnType<typeof createPopover>, onSelect: (useWorktree: boolean) => void,
) {
  let view: RemoteWorktreePillView | null = null;
  const el = createUiButton({ variant: 'custom', className: 'composer-pill pill-worktree', onClick: () => open() });
  el.hidden = true;
  const label = createUiElement('span', 'pill-label');
  const chevron = createIcon('chevron-down', { size: 13, className: 'pill-chevron' });
  el.append(createIcon('git-branch', { size: 14, className: 'pill-icon' }), label, chevron);

  function open(): void {
    if (!view?.editable || view.commit === null) return;
    const separate = view.conv.workdirMode === 'worktree';
    popover.openMenu({
      anchor: el, title: 'Folder kerja chat', align: 'left', preferAbove: true,
      items: [
        {
          label: 'Folder proyek', description: 'Bekerja langsung di folder asal', icon: 'folder',
          role: 'menuitemradio', checked: !separate, onSelect: () => onSelect(false),
        },
        {
          label: 'Worktree terpisah', description: `Salinan baru dari commit ${view.commit}`, icon: 'git-branch',
          role: 'menuitemradio', checked: separate, onSelect: () => onSelect(true),
        },
      ],
    });
  }

  return {
    el,
    render(next: RemoteWorktreePillView): void {
      view = next;
      const shown = describe(next);
      el.hidden = !shown;
      if (!shown) return;
      label.textContent = shown.text;
      el.dataset.tone = shown.tone;
      el.setAttribute('aria-label', `Folder kerja: ${shown.text}`);
      el.disabled = !next.editable;
      if (next.editable) el.setAttribute('aria-haspopup', 'menu');
      else el.removeAttribute('aria-haspopup');
      chevron.toggleAttribute('hidden', !next.editable);
    },
  };
}
