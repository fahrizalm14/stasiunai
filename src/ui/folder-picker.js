// Modal folder browser using platform.fs.list/home with breadcrumbs, recent folders, and hidden toggle.

import { createIcon } from './icons.js';
import { buildFolderPicker } from './folder-picker-view.js';
import { createSpinner, setButtonBusy } from './spinner.js';

export const RECENT_FOLDERS_KEY = 'stasiunai:recent-folders';
const MAX_RECENT_FOLDERS = 5;

/**
 * Read recently selected folder paths from localStorage safely.
 * @returns {string[]}
 */
export function readRecentFolders() {
  try {
    const raw = localStorage.getItem(RECENT_FOLDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p) => typeof p === 'string' && p.trim()).slice(0, MAX_RECENT_FOLDERS);
  } catch {
    return [];
  }
}

/**
 * Save a selected folder path at the top of recent folders (max 5).
 * @param {string} folderPath
 */
export function recordRecentFolder(folderPath) {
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
 * @param {string} raw
 * @param {string} home
 * @returns {string}
 */
function normalizePath(raw, home) {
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
 * @param {string} path
 * @returns {string}
 */
function parentPath(path) {
  if (!path || path === '/') return '/';
  const idx = path.lastIndexOf('/');
  if (idx <= 0) return '/';
  return path.slice(0, idx);
}

/**
 * Create the modal folder picker dialog.
 * @param {HTMLElement} mountPoint
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 * }} deps
 */
export function createFolderPicker(mountPoint, deps) {
  const { dialog, closeBtn, homeBtn, upBtn, hiddenCheck, breadcrumbs, recentSection, recentList,
    statusEl, listEl, manualForm, manualInput, cancelBtn, selectBtn } = buildFolderPicker(mountPoint);
  closeBtn.addEventListener('click', () => close());
  cancelBtn.addEventListener('click', () => close());

  /** @type {HTMLElement | null} */
  let triggerEl = null;
  /** @type {((path: string) => void | Promise<void>) | null} */
  let onSelectCb = null;
  let homeDir = '/';
  let currentPath = '/';
  let showHidden = false;
  let loadSeq = 0;
  let selectedIndex = -1;
  /** @type {import('../platform/contract.js').DirEntry[]} */
  let entries = [];
  let busy = false;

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

  function showStatus(text, { loading = false, error = false } = {}) {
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

  function renderEntries() {
    const visible = entries
      .filter((e) => e.isDirectory && (showHidden || !e.name.startsWith('.')))
      .sort((a, b) => a.name.localeCompare(b.name, 'id'));

    if (!visible.length) {
      listEl.replaceChildren();
      showStatus('Tidak ada subfolder di folder ini.');
      return;
    }

    statusEl.hidden = true;
    statusEl.replaceChildren();

    const frag = document.createDocumentFragment();
    visible.forEach((entry, idx) => {
      const li = document.createElement('li');
      li.className = 'folder-entry-wrap';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = idx === selectedIndex ? 'folder-entry is-selected' : 'folder-entry';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === selectedIndex));
      btn.dataset.name = entry.name;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'folder-entry-name';
      nameSpan.textContent = entry.name;

      btn.append(
        createIcon('folder', { size: 15, className: 'folder-entry-icon' }),
        nameSpan,
        createIcon('chevron-right', { size: 14, className: 'folder-entry-arrow' }),
      );

      btn.addEventListener('click', () => {
        const next = currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`;
        void navigate(next, { focusList: true });
      });

      li.appendChild(btn);
      frag.appendChild(li);
    });

    listEl.replaceChildren(frag);
  }

  function syncSelection() {
    const items = listEl.querySelectorAll('.folder-entry');
    items.forEach((btn, idx) => {
      const active = idx === selectedIndex;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  /** @param {string} targetPath */
  async function navigate(targetPath, { focusList = false } = {}) {
    const seq = ++loadSeq;
    const platform = deps.getPlatform?.();
    currentPath = normalizePath(targetPath, homeDir);
    selectedIndex = -1;
    renderBreadcrumbs();

    if (!platform?.fs?.list) {
      entries = [];
      listEl.replaceChildren();
      showStatus('Penjelajah folder tidak tersedia di mode ini. Gunakan input path manual.', { error: true });
      return;
    }

    listEl.replaceChildren();
    showStatus('Memuat…', { loading: true });

    try {
      const result = await platform.fs.list(currentPath);
      if (seq !== loadSeq) return;
      entries = Array.isArray(result) ? result : [];
      renderEntries();
      if (focusList) (listEl.querySelector('.folder-entry') || selectBtn).focus();
    } catch (err) {
      if (seq !== loadSeq) return;
      entries = [];
      listEl.replaceChildren();
      const msg = err instanceof Error && err.message ? err.message : 'Gagal membaca isi folder.';
      showStatus(msg, { error: true });
    }
  }

  homeBtn.addEventListener('click', () => void navigate(homeDir));
  upBtn.addEventListener('click', () => void navigate(parentPath(currentPath)));
  hiddenCheck.addEventListener('change', () => {
    showHidden = hiddenCheck.checked;
    selectedIndex = -1;
    renderEntries();
  });

  manualForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const typed = manualInput.value.trim();
    if (typed) void navigate(typed);
  });

  selectBtn.addEventListener('click', async () => {
    if (busy) return;
    const chosen = normalizePath(manualInput.value.trim() || currentPath, homeDir);
    busy = true;
    setButtonBusy(selectBtn, true, 'Memilih…');
    try {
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
    if (document.activeElement === manualInput) return;
    const buttons = listEl.querySelectorAll('.folder-entry');
    if (!buttons.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      selectedIndex = (selectedIndex + 1) % buttons.length;
      syncSelection();
      buttons[selectedIndex].focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      selectedIndex = selectedIndex <= 0 ? buttons.length - 1 : selectedIndex - 1;
      syncSelection();
      buttons[selectedIndex].focus();
    }
  });

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && !busy) close(true);
  });

  dialog.addEventListener('close', () => {
    loadSeq++;
    const target = triggerEl;
    triggerEl = null;
    if (target?.isConnected) target.focus();
  });

  /**
   * Open the folder picker dialog.
   * @param {{ initialPath?: string, onSelect: (path: string) => void | Promise<void> }} opts
   */
  async function open(opts) {
    if (dialog.open) return;
    triggerEl = /** @type {HTMLElement | null} */ (document.activeElement);
    onSelectCb = opts.onSelect;
    showHidden = false;
    hiddenCheck.checked = false;
    renderRecent();

    const platform = deps.getPlatform?.();
    try {
      homeDir = platform?.fs?.home ? (await platform.fs.home()) || '/' : '/';
    } catch {
      homeDir = '/';
    }

    dialog.showModal();
    selectBtn.focus();
    await navigate(opts.initialPath || homeDir);
  }

  function close(restoreFocus = true) {
    if (!dialog.open || busy) return;
    if (!restoreFocus) triggerEl = null;
    dialog.close();
  }

  return { open, close, isOpen: () => dialog.open };
}
