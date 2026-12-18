import { formatCwdLabel } from './time.js';

export function openComposerAddMenu(popover, addBtn, fileInput, state, conv, handlers) {
  /** @type {import('./popover.js').PopoverMenuItem[]} */
  const items = [
    {
      label: 'Lampirkan file…',
      icon: 'paperclip',
      // The installed desktop app picks files in-app; elsewhere the system dialog opens.
      onSelect: () => { if (!handlers.onPickFiles?.()) fileInput.click(); },
    },
    {
      label: 'Pilih folder kerja…',
      icon: 'folder',
      onSelect: () => handlers.onOpenFolderPicker?.(conv.cwd || '~'),
    },
    { separator: true },
    { sectionLabel: 'Proyek' },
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
    label: 'Proyek baru…',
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
