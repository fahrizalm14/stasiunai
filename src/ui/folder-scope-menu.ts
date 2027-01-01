// Popover menu for selecting project folders in the composer and handling locked scopes.

import { createIcon } from './icons.js';
import { createUiButton } from './primitives.js';
import {
  evaluateScopeSupport,
  isScopeLocked,
  resolveFolderScope,
  type ScopeFolder,
} from '../core/folder-scope.js';
import type { Conversation, Project } from './state.js';
import type { createPopover } from './popover.js';

export interface FolderScopeMenuOptions {
  anchor: HTMLElement;
  project: Project;
  folders: readonly ScopeFolder[];
  conv: Conversation;
  onChangeSelection: (folderIds: string[]) => void | Promise<void>;
  onStartNewChat: (folderIds: string[]) => void | Promise<void>;
  onManageFolders: () => void;
}

/** Open the composer folder-scope popover for a project conversation. */
export function openFolderScopeMenu(
  popover: ReturnType<typeof createPopover>,
  opts: FolderScopeMenuOptions,
) {
  const { anchor, project, folders, conv, onChangeSelection, onStartNewChat, onManageFolders } = opts;
  const locked = isScopeLocked(conv);
  const initialScope = resolveFolderScope(
    { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined },
    folders,
    conv.selectedFolderIds,
  );
  let selected = new Set<string>(
    conv.selectedFolderIds != null ? conv.selectedFolderIds : initialScope.selectedIds,
  );

  const root = document.createElement('div');
  root.className = 'folder-scope-menu';

  function renderContent(): void {
    root.replaceChildren();
    const selectedList = folders.filter(folder => selected.has(folder.id)).map(folder => folder.id);
    const preview = resolveFolderScope(
      { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined },
      folders,
      selectedList,
    );
    const allSelected = folders.length > 0 && selectedList.length === folders.length;
    const initialSet = new Set(initialScope.selectedIds);
    const selectionChanged = selectedList.length !== initialSet.size
      || selectedList.some(id => !initialSet.has(id));

    const header = document.createElement('div');
    header.className = 'folder-scope-header';
    const title = document.createElement('span');
    title.className = 'folder-scope-title';
    title.textContent = 'Cakupan folder proyek';
    header.appendChild(title);

    if (folders.length > 1) {
      const selectAllBtn = createUiButton({
        variant: 'ghost',
        size: 'sm',
        className: 'folder-scope-select-all',
        label: allSelected ? 'Folder utama saja' : 'Pilih semua',
      });
      selectAllBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (allSelected) {
          const primary = folders.find(folder => folder.primary) ?? folders[0];
          selected = primary ? new Set([primary.id]) : new Set();
        } else {
          selected = new Set(folders.map(folder => folder.id));
        }
        if (!locked) void onChangeSelection([...selected]);
        renderContent();
      });
      header.appendChild(selectAllBtn);
    }
    root.appendChild(header);

    if (locked) {
      const lockNotice = document.createElement('div');
      lockNotice.className = 'folder-scope-notice is-locked';
      lockNotice.textContent = 'Cakupan folder chat ini terkunci karena sesi sudah berjalan. Ubah pilihan di bawah untuk memulai chat baru.';
      root.appendChild(lockNotice);
    }

    if (folders.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'folder-scope-empty';
      empty.textContent = 'Proyek ini belum memiliki folder terdaftar dan bekerja di workspace bawaan proyek.';
      root.appendChild(empty);
    } else {
      const list = document.createElement('div');
      list.className = 'folder-scope-list';
      list.setAttribute('role', 'group');
      list.setAttribute('aria-label', 'Daftar folder proyek');

      for (const folder of folders) {
        const row = document.createElement('label');
        row.className = 'folder-scope-item';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'folder-scope-checkbox';
        checkbox.checked = selected.has(folder.id);
        checkbox.setAttribute('aria-label', folder.name || folder.path);
        checkbox.addEventListener('change', (event) => {
          event.stopPropagation();
          if (checkbox.checked) selected.add(folder.id);
          else selected.delete(folder.id);
          if (!locked) void onChangeSelection([...selected]);
          renderContent();
        });

        const meta = document.createElement('span');
        meta.className = 'folder-scope-meta';

        const top = document.createElement('span');
        top.className = 'folder-scope-name-row';
        const nameEl = document.createElement('span');
        nameEl.className = 'folder-scope-name';
        nameEl.textContent = folder.name || folder.path;
        top.appendChild(nameEl);

        if (folder.primary) {
          const primaryBadge = document.createElement('span');
          primaryBadge.className = 'folder-scope-badge';
          primaryBadge.textContent = 'Utama';
          top.appendChild(primaryBadge);
        }

        if (folder.isGit) {
          const branchBadge = document.createElement('span');
          branchBadge.className = 'folder-scope-branch';
          branchBadge.append(createIcon('git-branch', { size: 11 }));
          const branchText = document.createElement('span');
          branchText.textContent = folder.branch || 'Git';
          branchBadge.appendChild(branchText);
          top.appendChild(branchBadge);
        }

        const pathEl = document.createElement('span');
        pathEl.className = 'folder-scope-path';
        pathEl.textContent = folder.path;

        meta.append(top, pathEl);
        row.append(checkbox, meta);
        list.appendChild(row);
      }
      root.appendChild(list);
    }

    if (folders.length > 0 && !preview.valid) {
      const err = document.createElement('div');
      err.className = 'folder-scope-notice is-error';
      err.textContent = preview.error || 'Pilih minimal satu folder proyek sebelum mengirim pesan.';
      root.appendChild(err);
    } else if (preview.valid) {
      const support = evaluateScopeSupport({
        agent: conv.activeAgent,
        permission: conv.activePermission,
        additionalDirs: preview.additionalDirs,
        remote: conv.activeAgent === 'agy' && conv.remote,
      });
      if (!support.supported) {
        const warn = document.createElement('div');
        warn.className = 'folder-scope-notice is-error';
        warn.textContent = support.reason || 'Kombinasi agen, izin, dan multi-folder ini tidak didukung.';
        root.appendChild(warn);
      } else if (support.note) {
        const note = document.createElement('div');
        note.className = 'folder-scope-notice is-info';
        note.textContent = support.note;
        root.appendChild(note);
      }
    }

    const footer = document.createElement('div');
    footer.className = 'folder-scope-footer';

    if (locked && selectionChanged && preview.valid) {
      const newChatBtn = createUiButton({
        variant: 'primary',
        size: 'sm',
        className: 'folder-scope-new-chat',
        label: 'Mulai chat baru dengan cakupan ini',
      });
      newChatBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        popover.close(true);
        void onStartNewChat(preview.selectedIds);
      });
      footer.appendChild(newChatBtn);
    }

    const manageBtn = createUiButton({
      variant: 'ghost',
      size: 'sm',
      className: 'folder-scope-manage',
      label: 'Kelola folder',
    });
    manageBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      popover.close(true);
      onManageFolders();
    });
    footer.appendChild(manageBtn);

    root.appendChild(footer);
  }

  renderContent();

  return popover.openCustom({
    anchor,
    align: 'left',
    preferAbove: true,
    className: 'popover-folder-scope',
    content: root,
    minWidth: 300,
    estimatedHeight: Math.min(420, 140 + folders.length * 48),
  });
}
