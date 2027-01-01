import { isFreeChat } from './free-chat.js';
import { t } from '../core/i18n/index.js';
import { formatCwdLabel } from './time.js';
import type { PopoverMenuItem } from './popover.js';
import type { AppState, Conversation } from './state.js';

export interface ComposerAddMenuHandlers {
  onPickFiles?: () => boolean | void;
  onOpenFolderPicker?: (cwd: string) => void;
  onExtensions?: (tab: 'Skills' | 'MCP') => void;
  onSelectProject?: (projectId: string) => void;
  onNewProject?: () => void;
}

export interface ComposerAddMenuPopover {
  openMenu: (opts: { anchor: HTMLElement, align: 'left' | 'right', preferAbove: boolean, className: string, items: PopoverMenuItem[] }) => unknown;
}

export function openComposerAddMenu(
  popover: ComposerAddMenuPopover,
  addBtn: HTMLElement,
  fileInput: HTMLInputElement,
  state: AppState,
  conv: Conversation,
  handlers: ComposerAddMenuHandlers,
): void {
  const { onExtensions } = handlers;
  const items: PopoverMenuItem[] = [
    {
      label: t('composer.menu.attach_file'),
      icon: 'paperclip',
      // The installed desktop app picks files in-app; elsewhere the system dialog opens.
      onSelect: () => { if (!handlers.onPickFiles?.()) fileInput.click(); },
    },
    {
      label: t('composer.menu.choose_folder'),
      icon: 'folder',
      onSelect: () => handlers.onOpenFolderPicker?.(isFreeChat(conv) ? '~' : conv.cwd || '~'),
    },
    ...(onExtensions ? [
      { label: 'Skills', icon: 'layers', onSelect: () => onExtensions('Skills') },
      { label: 'MCP', icon: 'code', onSelect: () => onExtensions('MCP') },
    ] : []),
    { separator: true },
    { sectionLabel: t('composer.menu.projects') },
  ];

  for (const proj of state.projects || []) {
    items.push({
      label: proj.name,
      description: formatCwdLabel(proj.path),
      icon: 'folder',
      checked: conv.projectId === proj.id,
      onSelect: () => handlers.onSelectProject?.(proj.id),
    });
  }

  items.push({
    label: isFreeChat(conv) ? t('chat.convert') : t('composer.menu.new_project'),
    icon: 'plus',
    onSelect: () => handlers.onNewProject?.(),
  });

  popover.openMenu({
    anchor: addBtn,
    align: 'left',
    preferAbove: true,
    className: 'popover-add-menu',
    items,
  });
}
