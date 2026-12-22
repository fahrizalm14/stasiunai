// In-app file browser for attachments, used where the system file dialog is unavailable
// (the installed desktop app). Lists folders and files through platform.fs; picks many files.

import { createIcon } from './icons.js';
import { bindLightDismiss } from './dialog-lifecycle.js';
import { buildFolderPicker, orderedPickerEntries, pickerEntryIcon } from './folder-picker-view.js';
import { createFilePickerThumbnails } from './file-picker-thumbnails.js';
import { createSpinner, setButtonBusy } from './spinner.js';

/**
 * Join a folder and an entry name into an absolute POSIX path.
 * @param {string} dir
 * @param {string} name
 */
function joinPath(dir, name) {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

/** @param {string} path */
function parentPath(path) {
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

/**
 * @param {string} raw
 * @param {string} home
 */
function normalizePath(raw, home) {
  let p = String(raw || '').trim();
  if (!p || p === '~') return home;
  if (p.startsWith('~/')) p = `${home.replace(/\/+$/, '')}/${p.slice(2)}`;
  p = p.replace(/\/+/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

/**
 * Create the attachment file picker dialog.
 * @param {HTMLElement} mountPoint
 * @param {{ getPlatform: () => import('../platform/contract.js').Platform | null }} deps
 */
export function createFilePicker(mountPoint, deps) {
  const view = buildFolderPicker(mountPoint);
  const { dialog, closeBtn, homeBtn, upBtn, hiddenCheck, breadcrumbs, recentSection,
    statusEl, listEl, listWrap, manualForm, manualInput, cancelBtn, selectBtn } = view;
  const thumbnails = createFilePickerThumbnails(listWrap);
  dialog.classList.add('file-picker-dialog');
  dialog.setAttribute('aria-label', 'Lampirkan file');
  const titleEl = dialog.querySelector('.dialog-title');
  if (titleEl) {
    titleEl.id = 'stasiun-file-picker-title';
    titleEl.textContent = 'Lampirkan file';
    dialog.setAttribute('aria-labelledby', titleEl.id);
  }
  listEl.setAttribute('aria-multiselectable', 'true');
  manualInput.placeholder = 'Atau ketik path folder…';
  manualInput.setAttribute('aria-label', 'Path folder manual');
  recentSection.hidden = true;

  let home = '/';
  let currentPath = '/';
  let showHidden = false;
  let busy = false;
  let loadSeq = 0;
  /** @type {import('../platform/contract.js').DirEntry[] | null} */
  let entries = null;
  /** @type {Set<string>} */
  const selected = new Set();
  /** @type {((paths: string[]) => void | Promise<void>) | null} */
  let onPick = null;
  /** @type {(() => void) | null} */
  let onClose = null;
  /** @type {HTMLElement | null} */
  let triggerEl = null;

  function updateSelectButton() {
    selectBtn.textContent = selected.size ? `Lampirkan (${selected.size})` : 'Lampirkan';
    selectBtn.disabled = !selected.size;
  }

  function showStatus(text, { loading = false, error = false } = {}) {
    statusEl.hidden = false;
    statusEl.className = error ? 'folder-list-status is-error' : 'folder-list-status';
    if (!loading) {
      statusEl.textContent = text;
      return;
    }
    const span = document.createElement('span');
    span.textContent = text;
    statusEl.replaceChildren(createSpinner({ size: 14 }), span);
  }

  function renderBreadcrumbs() {
    const frag = document.createDocumentFragment();
    let acc = '';
    const crumb = (label, target) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-crumb';
      btn.textContent = label;
      btn.addEventListener('click', () => void navigate(target));
      frag.appendChild(btn);
    };
    crumb('/', '/');
    for (const part of currentPath.split('/').filter(Boolean)) {
      if (acc) frag.appendChild(Object.assign(document.createElement('span'), { className: 'folder-crumb-sep', textContent: '/' }));
      acc += `/${part}`;
      crumb(part, acc);
    }
    breadcrumbs.replaceChildren(frag);
    upBtn.disabled = currentPath === '/';
    manualInput.value = currentPath;
  }

  /** @param {import('../platform/contract.js').DirEntry} entry */
  function buildEntry(entry, platform, thumbnail) {
    const path = joinPath(currentPath, entry.name);
    const li = document.createElement('li');
    li.className = 'folder-entry-wrap';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.dataset.name = entry.name;
    if (thumbnail) btn.title = entry.name;
    const name = Object.assign(document.createElement('span'), { className: 'folder-entry-name', textContent: entry.name });
    const icon = pickerEntryIcon(entry, thumbnail);
    btn.append(icon, name);

    if (entry.isDirectory) {
      btn.className = 'folder-entry';
      btn.append(createIcon('chevron-right', { size: 14, className: 'folder-entry-arrow' }));
      btn.addEventListener('click', () => void navigate(path));
    } else {
      const sync = () => {
        const on = selected.has(path);
        btn.className = on ? 'folder-entry is-file is-selected' : 'folder-entry is-file';
        btn.setAttribute('aria-selected', String(on));
      };
      if (thumbnail) thumbnails.add(btn, icon, platform, currentPath, entry);
      btn.addEventListener('click', () => {
        if (selected.has(path)) selected.delete(path); else selected.add(path);
        sync();
        updateSelectButton();
      });
      sync();
    }
    li.appendChild(btn);
    return li;
  }

  function renderEntries() {
    if (!entries) return;
    thumbnails.clear();
    const visible = orderedPickerEntries(entries, showHidden, view.sort.value);
    if (!visible.length) {
      listEl.replaceChildren();
      showStatus('Folder ini kosong.');
      return;
    }
    statusEl.hidden = true;
    const frag = document.createDocumentFragment();
    const thumbnail = view.isThumbnail();
    const platform = thumbnail ? deps.getPlatform() : null;
    for (const entry of visible) frag.appendChild(buildEntry(entry, platform, thumbnail));
    listEl.replaceChildren(frag);
  }

  /** @param {string} target */
  async function navigate(target) {
    const seq = ++loadSeq;
    currentPath = normalizePath(target, home);
    entries = null;
    thumbnails.clear();
    renderBreadcrumbs();
    listEl.replaceChildren();
    const platform = deps.getPlatform?.();
    if (!platform?.fs?.list) {
      showStatus('Penjelajah file tidak tersedia di mode ini.', { error: true });
      return;
    }
    showStatus('Memuat…', { loading: true });
    try {
      const result = await platform.fs.list(currentPath);
      if (seq !== loadSeq || !dialog.open) return;
      entries = (Array.isArray(result) ? result : []).filter(e => e.isDirectory || e.isFile);
      renderEntries();
    } catch (err) {
      if (seq !== loadSeq || !dialog.open) return;
      showStatus(err instanceof Error && err.message ? err.message : 'Gagal membaca isi folder.', { error: true });
    }
  }

  homeBtn.addEventListener('click', () => void navigate(home));
  upBtn.addEventListener('click', () => void navigate(parentPath(currentPath)));
  hiddenCheck.addEventListener('change', () => {
    showHidden = hiddenCheck.checked;
    renderEntries();
  });
  view.onDisplayChange(renderEntries);
  manualForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const typed = manualInput.value.trim();
    if (typed) void navigate(typed);
  });
  closeBtn.addEventListener('click', () => close());
  cancelBtn.addEventListener('click', () => close());
  selectBtn.addEventListener('click', async () => {
    if (busy || !selected.size) return;
    busy = true;
    setButtonBusy(selectBtn, true, 'Membaca file…');
    try {
      await onPick?.([...selected]);
      busy = false;
      onClose = null;
      setButtonBusy(selectBtn, false);
      close(false);
    } catch (err) {
      busy = false;
      setButtonBusy(selectBtn, false);
      updateSelectButton();
      showStatus(err instanceof Error ? err.message : 'Gagal melampirkan file.', { error: true });
    }
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  });
  bindLightDismiss(dialog, () => close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    loadSeq++;
    thumbnails.clear();
    onPick = null;
    const done = onClose;
    onClose = null;
    const target = triggerEl;
    triggerEl = null;
    if (target?.isConnected) target.focus();
    done?.();
  });

  /**
   * Open the picker.
   * @param {{ initialPath?: string, onPick: (paths: string[]) => void | Promise<void>, onClose?: (() => void) | null }} opts
   */
  async function open(opts) {
    if (dialog.open) return;
    triggerEl = /** @type {HTMLElement | null} */ (document.activeElement);
    onPick = opts.onPick;
    onClose = opts.onClose ?? null;
    selected.clear();
    showHidden = false;
    hiddenCheck.checked = false;
    view.translateDisplay();
    updateSelectButton();
    entries = null;
    breadcrumbs.replaceChildren();
    listEl.replaceChildren();
    manualInput.value = '';
    showStatus('Memuat…', { loading: true });
    const seq = ++loadSeq;
    dialog.showModal();
    closeBtn.focus();
    const platform = deps.getPlatform?.();
    let resolvedHome = '/';
    try {
      resolvedHome = (await platform?.fs?.home?.()) || '/';
    } catch {
      // Keep the root fallback.
    }
    if (seq !== loadSeq || !dialog.open) return;
    home = resolvedHome;
    await navigate(opts.initialPath || home);
  }

  /** @param {boolean} [restoreFocus] */
  function close(restoreFocus = true) {
    if (!dialog.open || busy) return;
    loadSeq++;
    thumbnails.clear();
    if (!restoreFocus) triggerEl = null;
    dialog.close();
  }

  return { open, close, isOpen: () => dialog.open };
}
