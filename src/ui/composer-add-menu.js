import { t } from '../core/i18n/index.js';
import { formatCwdLabel } from './time.js';

export function openComposerAddMenu(popover, addBtn, fileInput, state, conv, handlers) {
  /** @type {import('./popover.js').PopoverMenuItem[]} */
  const items = [
    {
      label: t('composer.menu.attach_file'),
      icon: 'paperclip',
      // The installed desktop app picks files in-app; elsewhere the system dialog opens.
      onSelect: () => { if (!handlers.onPickFiles?.()) fileInput.click(); },
    },
    {
      label: t('composer.menu.choose_folder'),
      icon: 'folder',
      onSelect: () => handlers.onOpenFolderPicker?.(conv.cwd || '~'),
    },
    ...(handlers.onExtensions ? [
      { label: 'Skills', icon: 'layers', onSelect: () => handlers.onExtensions('Skills') },
      { label: 'MCP', icon: 'code', onSelect: () => handlers.onExtensions('MCP') },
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
    label: t('composer.menu.new_project'),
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
