import { createUiButton } from './primitives.js';
// Code Editor windows, one per project folder or worktree. The topbar button and ⌘⇧E open the window of the
// chat that is showing; switching chats, projects, or worktrees never moves, closes, or rewrites a window.
// Opening a file from a chat uses that chat's folder to find its window, or opens a new one.

import { chatOutputSuffix } from '../core/documents/document-location.js';
import { onLocaleChange, t } from '../core/i18n/index.js';
import { createCodeEditorWindow } from './code-editor-window.js';
import { createIcon } from './icons.js';
import { isInModalDialog } from './right-panel.js';

/** Stable key of a folder: no trailing slash, `~` for the home folder. */
export function folderKey(cwd?: string | null) {
  const raw = String(cwd || '~');
  const clean = raw.replace(/\/+$/, '');
  return clean || (raw.startsWith('/') ? '/' : '~');
}

export function createCodeEditorManager(opts: Parameters<typeof createCodeEditorWindow>[0] & { isGrantedFolder?: (folder: string) => boolean }) {
  const toggleBtn = createUiButton({ variant: 'custom', className: 'topbar-panel-btn editor-topbar-btn' });
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.appendChild(createIcon('code', { size: 16 }));

  const windows: Map<string, { editor: ReturnType<typeof createCodeEditorWindow>, slot: number }> = new Map();
  let currentCwd = '~';
  let linked: string[] = [];
  type EditorScope = { cwd?: string | null, additionalDirs?: readonly string[] };

  /** Put one window above the others, so a file never opens behind another editor. */
  function bringToFront(editor: ReturnType<typeof createCodeEditorWindow>) {
    for (const entry of windows.values()) entry.editor.el.classList.toggle('is-front', entry.editor === editor);
  }

  const current = () => windows.get(folderKey(currentCwd))?.editor ?? null;

  function syncToggle() {
    const isOpen = Boolean(current()?.isOpen());
    const label = `${t(isOpen ? 'editor.close' : 'editor.open')} (⌘⇧E)`;
    toggleBtn.title = label;
    toggleBtn.setAttribute('aria-label', t(isOpen ? 'editor.close' : 'editor.open'));
    toggleBtn.setAttribute('aria-expanded', String(isOpen));
    toggleBtn.classList.toggle('is-active', isOpen);
  }

  /** A hidden window with no tabs has nothing to keep; drop it so its editor is released. */
  function prune(key: string) {
    const entry = windows.get(key);
    if (!entry || entry.editor.isOpen() || entry.editor.tabCount() > 0) return;
    entry.editor.destroy();
    windows.delete(key);
    syncToggle();
  }

  function ensure(cwd: string) {
    const key = folderKey(cwd);
    const known = windows.get(key);
    if (known) return known.editor;
    const used = new Set([...windows.values()].map(entry => entry.slot));
    let slot = 0;
    while (used.has(slot)) slot += 1;
    const editor = createCodeEditorWindow({
      ...opts,
      cwd: key,
      openLinkedFile: (root, relPath) => {
        setOpen(true, root);
        return ensure(root).openFile(relPath);
      },
      windowSlot: slot,
      titleId: `code-editor-title-${slot}`,
      registerShortcut: false,
      onOpenChange: () => {
        syncToggle();
        queueMicrotask(() => prune(key));
      },
    });
    windows.set(key, { editor, slot });
    if (key === folderKey(currentCwd)) editor.setLinkedRoots(linked);
    editor.el.addEventListener('pointerdown', () => bringToFront(editor), { capture: true });
    return editor;
  }

  function setOpen(next: boolean, cwd = currentCwd) {
    if (next) {
      const editor = ensure(cwd);
      editor.setOpen(true);
      bringToFront(editor);
    } else windows.get(folderKey(cwd))?.editor.setOpen(false);
    syncToggle();
  }

  const toggle = () => setOpen(!current()?.isOpen());
  toggleBtn.addEventListener('click', toggle);
  const onGlobalKeydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isInModalDialog(event.target)) return;
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key?.toLowerCase() === 'e') {
      event.preventDefault();
      if (!event.repeat) toggle();
    }
  };
  window.addEventListener('keydown', onGlobalKeydown, { capture: true });
  const offLocale = onLocaleChange(syncToggle);
  syncToggle();

  return {
    toggleBtn,
    setOpen,
    toggle,
    isOpen: (cwd = currentCwd) => Boolean(windows.get(folderKey(cwd))?.editor.isOpen()),
    /** Open a file in the window of `cwd` (default: the showing chat's folder), creating that window if needed. */
    async openFile(relPath: string, cwd = currentCwd) {
      const editor = ensure(cwd);
      if (!editor.isOpen()) editor.setOpen(true);
      bringToFront(editor);
      syncToggle();
      return editor.openFile(relPath);
    },
    /** The showing chat only decides which window the button and shortcut act on. */
    setConversation(conv: EditorScope | null) {
      currentCwd = conv?.cwd || '~';
      linked = [...new Set((conv?.additionalDirs ?? []).map(folderKey))].filter(path => path !== folderKey(currentCwd));
      current()?.setLinkedRoots(linked);
      syncToggle();
    },
    hasDirtyFiles: () => [...windows.values()].some(entry => entry.editor.hasDirtyFiles()),
    refreshTheme: () => { for (const entry of windows.values()) entry.editor.refreshTheme(); },
    async onTurnDone(conv: EditorScope & { id?: string } | null) {
      // A turn can change the chat's working folder, the folder it delivers files to, and folders the user allowed.
      const output = conv?.id ? `/${chatOutputSuffix(conv.id)}` : '';
      const changed = [...windows].filter(([key]) => key === folderKey(conv?.cwd) || (output && key.endsWith(output))
        || conv?.additionalDirs?.some(path => folderKey(path) === key) || opts.isGrantedFolder?.(key));
      await Promise.all(changed.map(([key, entry]) => entry.editor.onTurnDone({ ...conv, cwd: key })));
    },
    getWindow: (cwd?: string) => windows.get(folderKey(cwd))?.editor ?? null,
    windowCount: () => windows.size,
    destroy() {
      offLocale();
      window.removeEventListener('keydown', onGlobalKeydown, { capture: true });
      for (const entry of windows.values()) entry.editor.destroy();
      windows.clear();
    },
  };
}
