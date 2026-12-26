// Modal folder browser using platform.fs.list/home with breadcrumbs, recent folders, and hidden toggle.

import { t } from '../core/i18n/index.js';
import { normalizeAbsolutePath } from '../core/scoped-files.js';
import { createFolder } from '../core/workspace-editor.js';
import type { DirEntry, Platform } from '../platform/contract.js';
import { createIcon } from './icons.js';
import { bindLightDismiss } from './dialog-lifecycle.js';
import { buildFolderPicker, orderedPickerEntries, pickerEntryIcon } from './folder-picker-view.js';
import { createPromptModal } from './prompt-modal.js';
import { createSpinner, setButtonBusy } from './spinner.js';

export const RECENT_FOLDERS_KEY = 'stasiunai:recent-folders';
const MAX_RECENT_FOLDERS = 5;
const RENDER_CHUNK_SIZE = 80;

type WindowWithScheduler = Window & {
  scheduler?: { yield?: () => Promise<void> };
};

export interface FolderPickerDeps {
  getPlatform: () => Platform | null;
  canCreateFolder?: () => boolean;
}

async function yieldToMain(): Promise<void> {
  if (typeof window !== 'undefined') {
    const scheduler = (window as WindowWithScheduler).scheduler;
    if (scheduler && typeof scheduler.yield === 'function') {
      await scheduler.yield();
      return;
    }
  }
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

/**
 * Read recently selected folder paths from localStorage safely.
 */
export function readRecentFolders(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_FOLDERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).slice(0, MAX_RECENT_FOLDERS);
  } catch {
    return [];
  }
}

/**
 * Save a selected folder path at the top of recent folders (max 5).
 */
export function recordRecentFolder(folderPath: string): void {
  const clean = String(folderPath || '').trim();
  if (!clean) return;
  const next = [clean, ...readRecentFolders().filter((p) => p !== clean)].slice(0, MAX_RECENT_FOLDERS);
  try {
    localStorage.setItem(RECENT_FOLDERS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors in restricted frames.
  }
}

/**
 * Normalize a POSIX path (collapse slashes, remove trailing slash except root).
 */
function normalizePath(raw: string, home: string): string {
  const cleanHome = (home || '/').replace(/\/+$/, '') || '/';
  let p = String(raw || '').trim();
  if (!p || p === '~') return cleanHome;
  if (p.startsWith('~/')) p = `${cleanHome}/${p.slice(2)}`;
  p = p.replace(/\/+/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

/**
 * Compute parent directory of a normalized POSIX path.
 */
function parentPath(path: string): string {
  if (!path || path === '/') return '/';
  const idx = path.lastIndexOf('/');
  if (idx <= 0) return '/';
  return path.slice(0, idx);
}

/**
 * Create the modal folder picker dialog.
 */
export function createFolderPicker(mountPoint: HTMLElement, deps: FolderPickerDeps) {
  const view = buildFolderPicker(mountPoint);
  const { dialog, closeBtn, toolbar, homeBtn, upBtn, hiddenLabel, hiddenCheck, breadcrumbs, recentSection, recentList,
    statusEl, listEl, manualForm, manualInput, cancelBtn, selectBtn } = view;
  const newFolderBtn = document.createElement('button');
  newFolderBtn.type = 'button';
  newFolderBtn.className = 'folder-tool-btn folder-create-btn';
  newFolderBtn.title = t('editor.new_folder');
  newFolderBtn.setAttribute('aria-label', newFolderBtn.title);
  newFolderBtn.append(createIcon('folder-plus', { size: 16 }));
  toolbar.insertBefore(newFolderBtn, hiddenLabel);
  let prompt: ReturnType<typeof createPromptModal> | undefined;
  closeBtn.addEventListener('click', () => close());
  cancelBtn.addEventListener('click', () => close());

  let triggerEl: HTMLElement | null = null;
  let onSelectCb: ((path: string) => void | Promise<void>) | null = null;
  let homeDir = '/';
  let cachedHomePlatform: Platform | null = null;
  let cachedHomeDir: string | null = null;
  let currentPath = '/';
  let showHidden = false;
  let loadSeq = 0;
  let renderSeq = 0;
  let selectedName: string | null = null;
  let entries: DirEntry[] | null = null;
  let busy = false;
  let initializing = false;

  function renderBreadcrumbs() {
    const frag = document.createDocumentFragment();
    const parts = currentPath.split('/').filter(Boolean);

    const rootBtn = document.createElement('button');
    rootBtn.type = 'button';
    rootBtn.className = 'folder-crumb';
    rootBtn.textContent = '/';
    rootBtn.addEventListener('click', () => void navigate('/'));
    frag.appendChild(rootBtn);

    let acc = '';
    for (const part of parts) {
      if (acc) {
        const sep = document.createElement('span');
        sep.className = 'folder-crumb-sep';
        sep.textContent = '/';
        frag.appendChild(sep);
      }
      acc += `/${part}`;

      const target = acc;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-crumb';
      btn.textContent = part;
      btn.addEventListener('click', () => void navigate(target));
      frag.appendChild(btn);
    }

    breadcrumbs.replaceChildren(frag);
    upBtn.disabled = currentPath === '/';
    manualInput.value = currentPath;
  }

  function renderRecent() {
    const recents = readRecentFolders();
    if (!recents.length) {
      recentSection.hidden = true;
      recentList.replaceChildren();
      return;
    }
    recentSection.hidden = false;
    const frag = document.createDocumentFragment();
    for (const dirPath of recents) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-recent-chip';
      btn.title = dirPath;
      const short = dirPath.split('/').filter(Boolean).pop() || dirPath;
      btn.append(
        createIcon('folder', { size: 13 }),
        Object.assign(document.createElement('span'), { textContent: short }),
      );
      btn.addEventListener('click', () => void navigate(dirPath));
      frag.appendChild(btn);
    }
    recentList.replaceChildren(frag);
  }

  function showStatus(text: string, { loading = false, error = false } = {}) {
    statusEl.hidden = false;
    statusEl.className = error ? 'folder-list-status is-error' : 'folder-list-status';
    if (loading) {
      const span = document.createElement('span');
      span.textContent = text;
      statusEl.replaceChildren(createSpinner({ size: 14 }), span);
    } else {
      statusEl.textContent = text;
    }
  }

  function buildEntryNode(entry: DirEntry, thumbnail: boolean): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'folder-entry-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = entry.name === selectedName ? 'folder-entry is-selected' : 'folder-entry';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(entry.name === selectedName));
    btn.dataset.name = entry.name;
    if (thumbnail) btn.title = entry.name;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'folder-entry-name';
    nameSpan.textContent = entry.name;

    btn.append(
      pickerEntryIcon(entry, thumbnail),
      nameSpan,
      createIcon('chevron-right', { size: 14, className: 'folder-entry-arrow' }),
    );

    btn.addEventListener('click', () => {
      const next = currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`;
      void navigate(next, { focusList: true });
    });

    li.appendChild(btn);
    return li;
  }

  function renderEntries() {
    if (!entries) return;
    const seq = ++renderSeq;
    const visible = orderedPickerEntries(entries, showHidden, view.sort.value);
    const thumbnail = view.isThumbnail();

    if (!visible.length) {
      listEl.replaceChildren();
      showStatus('Tidak ada subfolder di folder ini.');
      return;
    }

    statusEl.hidden = true;
    statusEl.replaceChildren();

    const firstLimit = Math.min(visible.length, RENDER_CHUNK_SIZE);
    const firstFrag = document.createDocumentFragment();
    for (let idx = 0; idx < firstLimit; idx += 1) {
      firstFrag.appendChild(buildEntryNode(visible[idx], thumbnail));
    }
    listEl.replaceChildren(firstFrag);

    if (firstLimit >= visible.length) return;
    void (async () => {
      for (let start = firstLimit; start < visible.length; start += RENDER_CHUNK_SIZE) {
        await yieldToMain();
        if (seq !== renderSeq || !dialog.open) return;
        const end = Math.min(visible.length, start + RENDER_CHUNK_SIZE);
        const frag = document.createDocumentFragment();
        for (let idx = start; idx < end; idx += 1) {
          frag.appendChild(buildEntryNode(visible[idx], thumbnail));
        }
        listEl.appendChild(frag);
      }
    })();
  }

  function selectEntry(index: number, previous: Element | undefined) {
    previous?.classList.remove('is-selected');
    previous?.setAttribute('aria-selected', 'false');
    const next = listEl.children[index]?.children[0] as HTMLButtonElement | undefined;
    if (!next || (typeof HTMLButtonElement !== 'undefined' && !(next instanceof HTMLButtonElement))) return;
    selectedName = next.dataset.name ?? null;
    next.classList.add('is-selected');
    next.setAttribute('aria-selected', 'true');
    next.focus();
  }

  async function navigate(targetPath: string, { focusList = false } = {}) {
    const seq = ++loadSeq;
    const platform = deps.getPlatform?.();
    newFolderBtn.disabled = true;
    currentPath = normalizePath(targetPath, homeDir);
    selectedName = null;
    entries = null;
    renderBreadcrumbs();

    if (!platform?.fs?.list) {
      listEl.replaceChildren();
      showStatus('Penjelajah folder tidak tersedia di mode ini. Gunakan input path manual.', { error: true });
      return;
    }

    listEl.replaceChildren();
    showStatus('Memuat…', { loading: true });

    try {
      const result = await platform.fs.list(currentPath);
      if (seq !== loadSeq || !dialog.open) return;
      entries = Array.isArray(result) ? result.filter(entry => entry.isDirectory) : [];
      newFolderBtn.disabled = !platform.fs.mkdirp || !platform.fs.exists ||
        normalizeAbsolutePath(currentPath) !== currentPath || deps.canCreateFolder?.() === false;
      renderEntries();
      if (focusList) {
        const firstEntry = listEl.querySelector('.folder-entry') as HTMLElement | null;
        (firstEntry && typeof firstEntry.focus === 'function' ? firstEntry : selectBtn).focus();
      }
    } catch (err) {
      if (seq !== loadSeq || !dialog.open) return;
      listEl.replaceChildren();
      const msg = err instanceof Error && err.message ? err.message : 'Gagal membaca isi folder.';
      showStatus(msg, { error: true });
    }
  }

  homeBtn.addEventListener('click', () => void navigate(homeDir));
  upBtn.addEventListener('click', () => void navigate(parentPath(currentPath)));
  newFolderBtn.addEventListener('click', () => {
    const platform = deps.getPlatform();
    if (newFolderBtn.disabled || busy || !platform || deps.canCreateFolder?.() === false) return;
    const parent = currentPath;
    const seq = loadSeq;
    prompt ??= createPromptModal(mountPoint, 'folder-create');
    prompt({
      title: t('editor.new_folder'),
      label: t('editor.name_label'),
      confirmLabel: t('editor.create'),
      async onSubmit(name) {
        if (seq !== loadSeq || !dialog.open || platform !== deps.getPlatform() || deps.canCreateFolder?.() === false) {
          throw new Error('Folder tujuan sudah berubah. Buka kembali dialog folder baru.');
        }
        const created = await createFolder(platform, parent, '', name);
        if (seq === loadSeq && dialog.open) await navigate(created.path);
      },
    });
  });
  hiddenCheck.addEventListener('change', () => {
    showHidden = hiddenCheck.checked;
    selectedName = null;
    renderEntries();
  });
  view.onDisplayChange(renderEntries);

  manualForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (initializing) return;
    const typed = manualInput.value.trim();
    if (typed) void navigate(typed);
  });

  selectBtn.addEventListener('click', async () => {
    if (busy || initializing) return;
    const chosen = normalizePath(manualInput.value.trim() || currentPath, homeDir);
    busy = true;
    setButtonBusy(selectBtn, true, 'Memilih…');
    try {
      const fs = deps.getPlatform()?.fs;
      if (fs?.list && (chosen !== currentPath || !entries)) await fs.list(chosen);
      recordRecentFolder(chosen);
      await onSelectCb?.(chosen);
      setButtonBusy(selectBtn, false);
      busy = false;
      close(false);
    } catch (err) {
      setButtonBusy(selectBtn, false);
      busy = false;
      showStatus(err instanceof Error ? err.message : 'Gagal memilih folder.', { error: true });
    }
  });

  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (busy) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      close(true);
      return;
    }
    const activeEl = document.activeElement;
    if (activeEl === manualInput || activeEl === view.sort) return;
    const forward = event.key === 'ArrowDown' || (view.isThumbnail() && event.key === 'ArrowRight');
    const backward = event.key === 'ArrowUp' || (view.isThumbnail() && event.key === 'ArrowLeft');
    if (!listEl.children.length || (!forward && !backward)) return;
    event.preventDefault();
    const buttons = Array.from(listEl.children, row => row.children[0]);
    const active = activeEl ? buttons.indexOf(activeEl) : -1;
    const selected = buttons.findIndex(button => (button as HTMLElement | undefined)?.dataset?.name === selectedName);
    const index = active >= 0 ? active : selected;
    const next = forward ? (index + 1) % buttons.length : index <= 0 ? buttons.length - 1 : index - 1;
    selectEntry(next, buttons[selected]);
  });

  bindLightDismiss(dialog, () => {
    if (!busy) close(true);
  });

  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    loadSeq++;
    renderSeq++;
    const target = triggerEl;
    triggerEl = null;
    if (target?.isConnected) target.focus();
  });

  /**
   * Open the folder picker dialog.
   */
  async function open(opts: { initialPath?: string; onSelect: (path: string) => void | Promise<void> }) {
    if (dialog.open) return;
    const active = document.activeElement as HTMLElement | null;
    triggerEl = active && typeof active.focus === 'function' ? active : null;
    onSelectCb = opts.onSelect;
    showHidden = false;
    hiddenCheck.checked = false;
    initializing = true;
    view.translateDisplay();
    newFolderBtn.disabled = true;
    entries = null;
    homeBtn.disabled = upBtn.disabled = hiddenCheck.disabled = manualInput.disabled = selectBtn.disabled = true;
    recentSection.hidden = true;
    breadcrumbs.replaceChildren();
    listEl.replaceChildren();
    manualInput.value = '';
    showStatus('Memuat…', { loading: true });
    const seq = ++loadSeq;
    dialog.showModal();
    closeBtn.focus();

    const platform = deps.getPlatform?.();
    let resolvedHome = cachedHomePlatform === platform && cachedHomeDir ? cachedHomeDir : null;
    if (!resolvedHome) {
      resolvedHome = '/';
      try {
        if (platform?.fs?.home) resolvedHome = (await platform.fs.home()) || '/';
      } catch {
        // Keep the root fallback when the platform cannot resolve home.
      }
      if (seq !== loadSeq || !dialog.open) return;
      if (platform) {
        cachedHomePlatform = platform;
        cachedHomeDir = resolvedHome;
      }
    }
    homeDir = resolvedHome;
    initializing = false;
    homeBtn.disabled = hiddenCheck.disabled = manualInput.disabled = selectBtn.disabled = false;
    renderRecent();
    await navigate(opts.initialPath || homeDir);
  }

  function close(restoreFocus = true) {
    if (!dialog.open || busy) return;
    loadSeq++;
    renderSeq++;
    if (!restoreFocus) triggerEl = null;
    dialog.close();
  }

  return { open, close, isOpen: () => dialog.open };
}
