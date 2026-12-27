import { createUiButton } from './primitives.js';
// Accordion File Explorer tree for Code Editor Lite with lazy folder loading and basic file actions.

import { getArtifactKind } from '../core/artifacts.js';
import { documentKindForPath } from '../core/documents/document-kinds.js';
import { t } from '../core/i18n/index.js';
import {
  copyEntry,
  createFile,
  createFolder,
  listDir,
  renameEntry,
  revealInFinder,
  splitRelPath,
  trashEntry,
} from '../core/workspace-editor.js';
import { createIcon } from './icons.js';
import { createGitBadge } from './editor-git.js';
import { createFileIcon } from './language-icons.js';
import { clearSelectedRow, replaceBranch } from './editor-tree-branch.js';

function folderNameFromCwd(cwd: string) {
  const clean = String(cwd || '~').replace(/\/+$/, '');
  if (!clean || clean === '~') return '~';
  return clean.split('/').pop() || clean;
}

function remapPath(path: string, oldPrefix: string, newPrefix: string) {
  if (path === oldPrefix) return newPrefix;
  if (path.startsWith(`${oldPrefix}/`)) return `${newPrefix}${path.slice(oldPrefix.length)}`;
  return path;
}

function isSameOrChild(path: string, prefix: string) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function toolbarButton(icon: string, label: string, className = '') {
  const btn = createUiButton({ variant: 'custom' });
  btn.className = `editor-tree-tool ${className}`.trim();
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.appendChild(createIcon(icon, { size: 14 }));
  return btn;
}

/** Create the workspace File Explorer tree panel. */
export function createEditorTree(container: HTMLElement, opts: {
  getPlatform: () => import('../platform/contract.js').Platform | null,
  getCwd: () => string,
  onOpenFile: (relPath: string) => unknown,
  onOpenInArtifacts?: (absPath: string) => void | Promise<boolean>,
  onFilesMutated?: () => void,
  onRenamed?: (oldRelPath: string, newRelPath: string, isDirectory: boolean) => void,
  onTrashed?: (relPath: string, isDirectory: boolean) => void,
  toast?: (message: string, opts?: { tone?: 'info'|'success'|'warning'|'error' }) => void,
  copyText?: (text: string) => Promise<boolean>,
  openMenu?: (opts: Parameters<ReturnType<typeof import('./popover.js').createPopover>['openMenu']>[0]) => boolean,
  promptDialog: (opts: { title: string, label: string, initialValue?: string, confirmLabel: string, onSubmit: (value: string) => Promise<void> }) => void,
  confirmDialog: (opts: { title: string, body: string, confirmLabel: string, danger?: boolean, onConfirm: () => Promise<void> }) => void,
}) {
  const doc = container.ownerDocument ?? document;
  container.className = 'editor-explorer';

  const head = doc.createElement('div');
  head.className = 'editor-explorer-head';

  const rootTitle = doc.createElement('span');
  rootTitle.className = 'editor-explorer-title';
  rootTitle.textContent = '~';

  const tools = doc.createElement('div');
  tools.className = 'editor-explorer-tools';

  const newFileBtn = toolbarButton('file-plus', t('editor.new_file'), 'editor-tool-new-file');
  const newFolderBtn = toolbarButton('folder-plus', t('editor.new_folder'), 'editor-tool-new-folder');
  const pasteBtn = toolbarButton('clipboard', t('editor.paste_here'), 'editor-tool-paste');
  pasteBtn.hidden = true;
  const hiddenBtn = toolbarButton('eye-off', t('editor.show_hidden'), 'editor-tool-hidden');
  hiddenBtn.setAttribute('aria-pressed', 'false');
  const collapseBtn = toolbarButton('chevrons-up', t('editor.collapse_all'), 'editor-tool-collapse');
  const refreshBtn = toolbarButton('refresh', t('editor.refresh'), 'editor-tool-refresh');

  tools.append(newFileBtn, newFolderBtn, pasteBtn, hiddenBtn, collapseBtn, refreshBtn);
  head.append(rootTitle, tools);

  const statusEl = doc.createElement('p');
  statusEl.className = 'editor-tree-status';
  statusEl.setAttribute('role', 'status');
  statusEl.hidden = true;

  const listEl = doc.createElement('div');
  listEl.className = 'editor-tree-list';
  listEl.setAttribute('role', 'tree');
  listEl.setAttribute('aria-label', t('editor.explorer_aria'));

  container.replaceChildren(head, statusEl, listEl);

  let currentCwd = '~';
  let rootLoaded = false;
  let showHidden = false;
  let selectedRelPath = '';
  let selectedIsDir = false;
  let activeFileRelPath = '';
  let loadSeq = 0;
  let destroyed = false;
  /** Git marks of this folder: changed files by path, and folders that hold a change. */
  let gitMarks: Pick<import('../core/git-marks.js').GitMarks, 'files'|'folders'> = { files: new Map(), folders: new Set() };
  let copiedEntry: { relPath: string, name: string, isDirectory: boolean } | null = null;

  const copyText = opts.copyText ?? (async text => {
    try {
      if (!navigator?.clipboard?.writeText) return false;
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  });

  function updatePasteButton() {
    pasteBtn.hidden = !copiedEntry;
    const label = copiedEntry ? t('editor.paste_named', { name: copiedEntry.name }) : t('editor.paste_here');
    pasteBtn.title = label;
    pasteBtn.setAttribute('aria-label', label);
  }

  function handleCopyEntry(entry: import('../core/workspace-editor.js').EditorDirEntry) {
    copiedEntry = { relPath: entry.relPath, name: entry.name, isDirectory: Boolean(entry.isDirectory) };
    updatePasteButton();
    opts.toast?.(t('editor.copied_entry', { name: entry.name }), { tone: 'info' });
  }

  async function handlePaste(destParentRel: string) {
    const platform = opts.getPlatform();
    if (!platform || !copiedEntry) return;
    try {
      const result = await copyEntry(platform, currentCwd, copiedEntry.relPath, destParentRel);
      if (destParentRel) expanded.add(destParentRel);
      selectedRelPath = result.relPath;
      selectedIsDir = result.isDirectory;
      await loadDirectory(destParentRel);
      opts.onFilesMutated?.();
      const name = result.relPath.split('/').pop() || result.relPath;
      opts.toast?.(
        result.skipped > 0
          ? t('editor.pasted_skipped_toast', { name, count: result.skipped })
          : t('editor.pasted_toast', { name }),
        { tone: 'success' },
      );
    } catch (err) {
      opts.toast?.(err instanceof Error && err.message ? err.message : t('editor.error_generic'), { tone: 'error' });
    }
  }

  async function handleCopyPath(text: string, toastKey: string) {
    const ok = await copyText(text);
    opts.toast?.(t(ok ? toastKey : 'editor.error_copy_path'), { tone: ok ? 'success' : 'error' });
  }

  const expanded: Set<string> = new Set();
  const dirCache: Map<string, import('../core/workspace-editor.js').EditorDirEntry[]> = new Map();
  const loadingDirs: Set<string> = new Set();

  function showStatus(message: string, isError = false) {
    statusEl.textContent = message;
    statusEl.className = isError ? 'editor-tree-status is-error' : 'editor-tree-status';
    statusEl.hidden = !message;
  }

  function updateHiddenButton() {
    const label = t(showHidden ? 'editor.hide_hidden' : 'editor.show_hidden');
    hiddenBtn.title = label;
    hiddenBtn.setAttribute('aria-label', label);
    hiddenBtn.setAttribute('aria-pressed', String(showHidden));
    hiddenBtn.replaceChildren(createIcon(showHidden ? 'eye' : 'eye-off', { size: 14 }));
  }

  function targetParentForNew() {
    if (!selectedRelPath) return '';
    return selectedIsDir ? selectedRelPath : splitRelPath(selectedRelPath).parentRel;
  }

  async function loadDirectory(relDir: string, { renderAfter = true, redraw = renderTree } = {}) {
    const platform = opts.getPlatform();
    if (!platform?.fs?.list) {
      showStatus(t('editor.error_unavailable'), true);
      return false;
    }
    const cwd = currentCwd;
    const seq = loadSeq;
    loadingDirs.add(relDir);
    if (renderAfter && rootLoaded) redraw();
    try {
      const result = await listDir(platform, cwd, relDir, { showHidden });
      if (destroyed || seq !== loadSeq || cwd !== currentCwd) return false;
      dirCache.set(relDir, result.entries);
      if (relDir === '') {
        rootLoaded = true;
        showStatus('');
      }
      return true;
    } catch (err) {
      if (destroyed || seq !== loadSeq || cwd !== currentCwd) return false;
      const msg = err instanceof Error && err.message ? err.message : t('editor.error_list');
      if (relDir === '') showStatus(msg, true);
      else opts.toast?.(msg, { tone: 'error' });
      return false;
    } finally {
      loadingDirs.delete(relDir);
      if (!destroyed && seq === loadSeq && renderAfter) redraw();
    }
  }

  function handleNewFile(parentRel = targetParentForNew()) {
    const platform = opts.getPlatform();
    if (!platform) return;
    opts.promptDialog({
      title: t('editor.new_file'),
      label: parentRel ? `${parentRel}/` : t('editor.name_label'),
      confirmLabel: t('editor.create'),
      async onSubmit(name) {
        const created = await createFile(platform, currentCwd, parentRel, name, '');
        if (parentRel) expanded.add(parentRel);
        selectedRelPath = created.relPath;
        selectedIsDir = false;
        await loadDirectory(parentRel);
        opts.onFilesMutated?.();
        await opts.onOpenFile(created.relPath);
      },
    });
  }

  function handleNewFolder(parentRel = targetParentForNew()) {
    const platform = opts.getPlatform();
    if (!platform) return;
    opts.promptDialog({
      title: t('editor.new_folder'),
      label: parentRel ? `${parentRel}/` : t('editor.name_label'),
      confirmLabel: t('editor.create'),
      async onSubmit(name) {
        const created = await createFolder(platform, currentCwd, parentRel, name);
        if (parentRel) expanded.add(parentRel);
        selectedRelPath = created.relPath;
        selectedIsDir = true;
        await loadDirectory(parentRel);
        opts.onFilesMutated?.();
      },
    });
  }

  function handleRename(entry: import('../core/workspace-editor.js').EditorDirEntry) {
    const platform = opts.getPlatform();
    if (!platform) return;
    opts.promptDialog({
      title: t('editor.rename'),
      label: t('editor.new_name_label'),
      initialValue: entry.name,
      confirmLabel: t('editor.rename'),
      async onSubmit(newName) {
        if (typeof newName !== 'string') return;
        const renamed = await renameEntry(platform, currentCwd, entry.relPath, newName);
        if (renamed.relPath === entry.relPath) return;
        const { parentRel } = splitRelPath(entry.relPath);
        if (entry.isDirectory) {
          const nextExpanded = new Set<string>();
          for (const dir of expanded) nextExpanded.add(remapPath(dir, entry.relPath, renamed.relPath));
          expanded.clear();
          for (const dir of nextExpanded) expanded.add(dir);
          const nextCache = new Map<string, import('../core/workspace-editor.js').EditorDirEntry[]>();
          for (const [key, val] of dirCache) {
            if (isSameOrChild(key, entry.relPath)) continue;
            nextCache.set(key, val);
          }
          dirCache.clear();
          for (const [key, val] of nextCache) dirCache.set(key, val);
        }
        if (selectedRelPath && isSameOrChild(selectedRelPath, entry.relPath)) {
          selectedRelPath = remapPath(selectedRelPath, entry.relPath, renamed.relPath);
        }
        if (copiedEntry && isSameOrChild(copiedEntry.relPath, entry.relPath)) {
          const nextCopied = remapPath(copiedEntry.relPath, entry.relPath, renamed.relPath);
          copiedEntry = { ...copiedEntry, relPath: nextCopied, name: nextCopied.split('/').pop() || nextCopied };
          updatePasteButton();
        }
        await loadDirectory(parentRel);
        opts.onRenamed?.(entry.relPath, renamed.relPath, entry.isDirectory);
        opts.onFilesMutated?.();
      },
    });
  }

  function handleTrash(entry: import('../core/workspace-editor.js').EditorDirEntry) {
    const platform = opts.getPlatform();
    if (!platform) return;
    opts.confirmDialog({
      title: t('editor.trash_title'),
      body: t(entry.isDirectory ? 'editor.trash_folder_body' : 'editor.trash_file_body', { name: entry.name }),
      confirmLabel: t('editor.trash_confirm'),
      danger: true,
      async onConfirm() {
        await trashEntry(platform, currentCwd, entry.relPath);
        const { parentRel } = splitRelPath(entry.relPath);
        if (entry.isDirectory) {
          for (const dir of [...expanded]) {
            if (isSameOrChild(dir, entry.relPath)) expanded.delete(dir);
          }
          for (const key of [...dirCache.keys()]) {
            if (isSameOrChild(key, entry.relPath)) dirCache.delete(key);
          }
        }
        if (selectedRelPath && isSameOrChild(selectedRelPath, entry.relPath)) {
          selectedRelPath = '';
          selectedIsDir = false;
        }
        if (copiedEntry && isSameOrChild(copiedEntry.relPath, entry.relPath)) {
          copiedEntry = null;
          updatePasteButton();
        }
        await loadDirectory(parentRel);
        opts.onTrashed?.(entry.relPath, entry.isDirectory);
        opts.onFilesMutated?.();
      },
    });
  }

  function menuItemsFor(entry: import('../core/workspace-editor.js').EditorDirEntry) {
    const items: import('./popover.js').PopoverMenuItem[] = [];
    if (entry.isDirectory) {
      items.push(
        { label: t('editor.new_file_here'), icon: 'file-plus', onSelect: () => handleNewFile(entry.relPath) },
        { label: t('editor.new_folder_here'), icon: 'folder-plus', onSelect: () => handleNewFolder(entry.relPath) },
        { separator: true },
      );
    } else if (!entry.credential && opts.onOpenInArtifacts && getArtifactKind(entry.name) && !documentKindForPath(entry.name)) {
      items.push(
        { label: t('editor.open_in_artifacts'), icon: 'layers', onSelect: () => void opts.onOpenInArtifacts?.(entry.path) },
        { separator: true },
      );
    }
    items.push(
      {
        label: t('editor.copy_entry'),
        icon: 'copy',
        disabled: entry.credential,
        onSelect: () => handleCopyEntry(entry),
      },
      ...(copiedEntry ? [{
        label: t('editor.paste_named', { name: copiedEntry.name }),
        icon: 'clipboard',
        onSelect: () => void handlePaste(entry.isDirectory ? entry.relPath : splitRelPath(entry.relPath).parentRel),
      }] : []),
      { separator: true },
      {
        label: t('editor.copy_rel_path'),
        icon: 'copy',
        onSelect: () => void handleCopyPath(entry.relPath, 'editor.copied_rel_path'),
      },
      {
        label: t('editor.copy_abs_path'),
        icon: 'copy',
        onSelect: () => void handleCopyPath(entry.path, 'editor.copied_abs_path'),
      },
      { separator: true },
      {
        label: t('editor.rename'),
        icon: 'pencil',
        disabled: entry.credential,
        onSelect: () => handleRename(entry),
      },
      {
        label: t('editor.reveal_finder'),
        icon: 'folder-open',
        onSelect: () => {
          const platform = opts.getPlatform();
          if (!platform) return;
          void revealInFinder(platform, currentCwd, entry.relPath)
            .catch(err => opts.toast?.(err?.message || t('editor.error_finder'), { tone: 'error' }));
        },
      },
      { separator: true },
      { label: t('editor.move_to_trash'), icon: 'trash', danger: true, onSelect: () => handleTrash(entry) },
    );
    return items;
  }

  async function toggleDirectory(entry: import('../core/workspace-editor.js').EditorDirEntry) {
    clearSelectedRow(listEl);
    selectedRelPath = entry.relPath;
    selectedIsDir = true;
    const redraw = () => renderBranch(entry);
    if (expanded.has(entry.relPath)) {
      expanded.delete(entry.relPath);
      redraw();
      return;
    }
    expanded.add(entry.relPath);
    if (!dirCache.has(entry.relPath)) {
      await loadDirectory(entry.relPath, { redraw });
    } else {
      redraw();
    }
  }

  function renderBranch(entry: import('../core/workspace-editor.js').EditorDirEntry) {
    const found = replaceBranch(doc, listEl, entry.relPath, (frag, depth) => renderEntry(frag, entry, depth));
    if (!found) renderTree();
  }

  function buildRow(entry: import('../core/workspace-editor.js').EditorDirEntry, depth: number) {
    const row = doc.createElement('div');
    const isActive = !entry.isDirectory && entry.relPath === activeFileRelPath;
    const isSelected = entry.relPath === selectedRelPath;
    const classes = ['editor-tree-row'];
    if (entry.isDirectory) classes.push('is-dir');
    if (isActive) classes.push('is-active');
    if (isSelected) classes.push('is-selected');
    if (entry.credential) classes.push('is-credential');
    row.className = classes.join(' ');
    row.dataset.path = entry.relPath;
    row.dataset.depth = String(depth);

    const mainBtn = createUiButton({ variant: 'custom', ownerDocument: doc, className: 'editor-tree-btn' });
    mainBtn.setAttribute('role', 'treeitem');
    mainBtn.setAttribute('aria-level', String(depth + 1));
    if (entry.isDirectory) mainBtn.setAttribute('aria-expanded', String(expanded.has(entry.relPath)));
    mainBtn.setAttribute('aria-selected', String(isActive || isSelected));
    mainBtn.style.paddingLeft = `${8 + depth * 14}px`;
    mainBtn.title = entry.relPath;

    if (depth > 0) {
      const guides = doc.createElement('span');
      guides.className = 'editor-tree-guides';
      guides.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < depth; i += 1) {
        const line = doc.createElement('span');
        line.className = 'editor-tree-guide';
        line.style.left = `${14 + i * 14}px`;
        guides.appendChild(line);
      }
      row.appendChild(guides);
    }

    if (entry.isDirectory) {
      const isOpen = expanded.has(entry.relPath);
      mainBtn.append(
        createIcon(isOpen ? 'chevron-down' : 'chevron-right', { size: 13, className: 'editor-tree-chevron' }),
        createIcon(isOpen ? 'folder-open' : 'folder', { size: 14, className: 'editor-tree-folder-icon' }),
      );
    } else {
      const spacer = doc.createElement('span');
      spacer.className = 'editor-tree-spacer';
      spacer.setAttribute('aria-hidden', 'true');
      mainBtn.append(spacer, createFileIcon(entry.name));
    }

    const nameEl = doc.createElement('span');
    nameEl.className = 'editor-tree-name';
    nameEl.textContent = entry.name;
    mainBtn.appendChild(nameEl);

    if (entry.credential) {
      mainBtn.appendChild(createIcon('lock', { size: 12, className: 'editor-tree-lock' }));
    }

    const changed = entry.isDirectory ? gitMarks.folders.has(entry.relPath) : gitMarks.files.get(entry.relPath);
    if (changed) {
      row.classList.add('has-git-change');
      mainBtn.appendChild(createGitBadge(changed === true ? 'folder' : changed.mark));
    }

    mainBtn.addEventListener('click', () => {
      if (entry.isDirectory) {
        void toggleDirectory(entry);
        return;
      }
      selectedRelPath = entry.relPath;
      selectedIsDir = false;
      if (entry.credential) {
        opts.toast?.(t('editor.error_credential'), { tone: 'warning' });
        renderTree();
        return;
      }
      void opts.onOpenFile(entry.relPath);
    });

    const moreBtn = createUiButton({ variant: 'custom', ownerDocument: doc, className: 'editor-tree-more' });
    moreBtn.title = t('editor.actions_for', { name: entry.name });
    moreBtn.setAttribute('aria-label', t('editor.actions_for', { name: entry.name }));
    moreBtn.appendChild(createIcon('more-horizontal', { size: 13 }));
    moreBtn.addEventListener('click', event => {
      event.stopPropagation();
      opts.openMenu?.({ anchor: moreBtn, items: menuItemsFor(entry), align: 'right' });
    });

    row.addEventListener('contextmenu', event => {
      if (!opts.openMenu) return;
      event.preventDefault();
      opts.openMenu({ x: event.clientX, y: event.clientY, items: menuItemsFor(entry) });
    });

    row.append(mainBtn, moreBtn);
    return row;
  }

  function renderLevel(frag: DocumentFragment, relDir: string, depth: number) {
    const entries = dirCache.get(relDir);
    if (!entries) return;
    if (!entries.length && relDir === '') {
      const empty = doc.createElement('div');
      empty.className = 'editor-tree-empty';
      empty.textContent = t('editor.empty_folder');
      frag.appendChild(empty);
      return;
    }
    for (const entry of entries) renderEntry(frag, entry, depth);
  }

  /** One row and, when it is an open folder, everything inside it. */
  function renderEntry(frag: DocumentFragment, entry: import('../core/workspace-editor.js').EditorDirEntry, depth: number) {
    frag.appendChild(buildRow(entry, depth));
    if (!entry.isDirectory || !expanded.has(entry.relPath)) return;
    if (loadingDirs.has(entry.relPath) && !dirCache.has(entry.relPath)) {
      const loading = doc.createElement('div');
      loading.className = 'editor-tree-loading';
      loading.dataset.depth = String(depth + 1);
      loading.style.paddingLeft = `${26 + depth * 14}px`;
      loading.textContent = t('editor.loading');
      frag.appendChild(loading);
    } else {
      renderLevel(frag, entry.relPath, depth + 1);
    }
  }

  function renderTree() {
    const frag = doc.createDocumentFragment();
    renderLevel(frag, '', 0);
    listEl.replaceChildren(frag);
  }

  async function refreshExpanded() {
    const dirs = ['', ...[...expanded].filter(Boolean)];
    await Promise.all(dirs.map(dir => loadDirectory(dir, { renderAfter: false })));
    renderTree();
  }

  function collapseAll() {
    expanded.clear();
    renderTree();
  }

  function setRoot(cwd: string, { loadNow = true } = {}) {
    const next = cwd || '~';
    const changed = next !== currentCwd;
    currentCwd = next;
    rootTitle.textContent = folderNameFromCwd(next);
    rootTitle.title = next;
    if (changed) {
      loadSeq += 1;
      rootLoaded = false;
      expanded.clear();
      dirCache.clear();
      loadingDirs.clear();
      selectedRelPath = '';
      selectedIsDir = false;
      copiedEntry = null;
      updatePasteButton();
      listEl.replaceChildren();
    }
    if (loadNow && (!rootLoaded || changed)) void loadDirectory('');
  }

  function translate() {
    listEl.setAttribute('aria-label', t('editor.explorer_aria'));
    for (const [btn, key] of ([
      [newFileBtn, 'editor.new_file'],
      [newFolderBtn, 'editor.new_folder'],
      [collapseBtn, 'editor.collapse_all'],
      [refreshBtn, 'editor.refresh'],
    ] as [HTMLButtonElement, string][])) {
      btn.title = t(key);
      btn.setAttribute('aria-label', t(key));
    }
    updateHiddenButton();
    updatePasteButton();
    if (rootLoaded) renderTree();
  }

  newFileBtn.addEventListener('click', () => handleNewFile(''));
  newFolderBtn.addEventListener('click', () => handleNewFolder(''));
  pasteBtn.addEventListener('click', () => void handlePaste(''));
  hiddenBtn.addEventListener('click', () => {
    showHidden = !showHidden;
    updateHiddenButton();
    dirCache.clear();
    void refreshExpanded();
  });
  collapseBtn.addEventListener('click', collapseAll);
  refreshBtn.addEventListener('click', () => void refreshExpanded());

  return {
    setRoot,
    setActiveFile(relPath: string) {
      activeFileRelPath = relPath || '';
      if (relPath) {
        selectedRelPath = relPath;
        selectedIsDir = false;
      }
      if (rootLoaded) renderTree();
    },
    setGitMarks(marks: import('../core/git-marks.js').GitMarks) {
      gitMarks = marks ?? { files: new Map(), folders: new Set() };
      if (rootLoaded) renderTree();
    },
    refreshExpanded,
    collapseAll,
    translate,
    focus: () => listEl.querySelector('button')?.focus?.(),
    destroy() {
      destroyed = true;
      loadSeq += 1;
    },
  };
}
