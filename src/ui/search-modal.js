// Command-palette search modal (Cmd+K / Cari): recent conversations and debounced FTS/in-memory search.

import { createDebouncer } from './debounce.js';
import { bindLightDismiss } from './dialog-lifecycle.js';
import { createIcon } from './icons.js';
import { createSpinner } from './spinner.js';
import { formatRelativeTime } from './time.js';

const RECENT_LIMIT = 8;

/**
 * Create the centered-top search modal (command palette).
 * @param {HTMLElement} mountPoint
 * @param {{
 *   getState: () => ReturnType<import('./state.js').createStore>['state'],
 *   searchStored?: (query: string) => Promise<Array<{ id: string, title: string, projectId?: string | null, updatedAt: number }>>,
 *   onSelectConversation: (id: string) => void | Promise<void>,
 * }} handlers
 */
export function createSearchModal(mountPoint, handlers) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog search-modal';
  dialog.setAttribute('aria-label', 'Cari percakapan');

  const inputRow = document.createElement('div');
  inputRow.className = 'search-modal-header';

  const inputIcon = createIcon('search', { size: 18, className: 'search-modal-icon' });
  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'search-modal-input';
  input.placeholder = 'Cari percakapan…';
  input.setAttribute('aria-label', 'Cari percakapan');
  input.setAttribute('autocomplete', 'off');

  const escHint = document.createElement('kbd');
  escHint.className = 'search-modal-esc';
  escHint.textContent = 'Esc';

  inputRow.append(inputIcon, input, escHint);

  const sectionLabel = document.createElement('div');
  sectionLabel.className = 'search-modal-section';
  sectionLabel.textContent = 'Terbaru';

  const statusRow = document.createElement('div');
  statusRow.className = 'search-modal-status';
  statusRow.setAttribute('role', 'status');
  statusRow.hidden = true;

  const listEl = document.createElement('ul');
  listEl.className = 'search-modal-list';
  listEl.setAttribute('role', 'listbox');

  dialog.append(inputRow, sectionLabel, statusRow, listEl);
  mountPoint.appendChild(dialog);

  /** @type {HTMLElement | null} */
  let triggerEl = null;
  let searchSeq = 0;
  let selectedIndex = 0;
  /** @type {HTMLButtonElement | null} */
  let selectedBtn = null;
  /** @type {Array<{ id: string, title: string, projectId?: string | null, updatedAt: number }>} */
  let currentResults = [];

  const debouncedSearch = createDebouncer(() => {
    void runQuery(input.value);
  }, 200);

  function getProjectNameMap() {
    const state = handlers.getState();
    return new Map((state.projects || []).map((p) => [p.id, p.name]));
  }

  function getRecentConversations() {
    const state = handlers.getState();
    return (state.conversations || [])
      .filter((c) => !c.archived)
      .slice()
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
      .slice(0, RECENT_LIMIT);
  }

  /** @param {string} query */
  function searchInMemory(query) {
    const q = query.trim().toLowerCase();
    const state = handlers.getState();
    return (state.conversations || [])
      .filter((c) => !c.archived && (
        c.title.toLowerCase().includes(q) ||
        (c.messages || []).some((m) => m.text?.toLowerCase().includes(q))
      ))
      .slice()
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }

  function showStatus(text, loading = false) {
    statusRow.hidden = false;
    if (loading) {
      const span = document.createElement('span');
      span.textContent = text;
      statusRow.replaceChildren(createSpinner({ size: 14 }), span);
    } else {
      statusRow.textContent = text;
    }
  }

  function hideStatus() {
    statusRow.hidden = true;
    statusRow.replaceChildren();
  }

  function renderResults() {
    const projectNames = getProjectNameMap();
    if (!currentResults.length) {
      listEl.replaceChildren();
      showStatus('Tidak ada hasil', false);
      return;
    }

    hideStatus();
    if (selectedIndex >= currentResults.length) selectedIndex = currentResults.length - 1;
    if (selectedIndex < 0) selectedIndex = 0;

    const frag = document.createDocumentFragment();
    currentResults.forEach((item, index) => {
      const li = document.createElement('li');
      li.className = 'search-modal-item-wrap';
      li.setAttribute('role', 'presentation');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = index === selectedIndex ? 'search-modal-item is-selected' : 'search-modal-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(index === selectedIndex));
      btn.dataset.id = item.id;

      const main = document.createElement('span');
      main.className = 'search-modal-item-main';

      const titleEl = document.createElement('span');
      titleEl.className = 'search-modal-item-title';
      titleEl.textContent = item.title || 'Percakapan baru';
      main.appendChild(titleEl);

      const projName = item.projectId ? projectNames.get(item.projectId) : '';
      if (projName) {
        const projEl = document.createElement('span');
        projEl.className = 'search-modal-item-project';
        projEl.textContent = projName;
        main.appendChild(projEl);
      }

      const timeEl = document.createElement('span');
      timeEl.className = 'search-modal-item-time';
      timeEl.textContent = formatRelativeTime(item.updatedAt);

      btn.append(createIcon('message', { size: 15, className: 'search-modal-item-icon' }), main, timeEl);
      btn.addEventListener('pointerenter', () => {
        if (selectedIndex !== index) {
          selectedIndex = index;
          syncSelection();
        }
      });
      btn.addEventListener('click', () => selectItem(item));

      li.appendChild(btn);
      frag.appendChild(li);
    });

    listEl.replaceChildren(frag);
    selectedBtn = /** @type {HTMLButtonElement | null} */ (listEl.children[selectedIndex]?.children[0] ?? null);
  }

  function syncSelection() {
    if (selectedBtn) {
      selectedBtn.classList.remove('is-selected');
      selectedBtn.setAttribute('aria-selected', 'false');
    }
    selectedBtn = /** @type {HTMLButtonElement | null} */ (listEl.children[selectedIndex]?.children[0] ?? null);
    if (selectedBtn) {
      selectedBtn.classList.add('is-selected');
      selectedBtn.setAttribute('aria-selected', 'true');
    }
  }

  function selectItem(item) {
    if (!item) return;
    close(false);
    void handlers.onSelectConversation(item.id);
  }

  /** @param {string} rawQuery */
  async function runQuery(rawQuery) {
    const seq = ++searchSeq;
    const trimmed = rawQuery.trim();
    selectedIndex = 0;

    if (!trimmed) {
      sectionLabel.textContent = 'Terbaru';
      currentResults = getRecentConversations();
      renderResults();
      return;
    }

    sectionLabel.textContent = 'Hasil pencarian';
    const state = handlers.getState();
    if (state.storageReady && handlers.searchStored) {
      listEl.replaceChildren();
      showStatus('Mencari…', true);
      try {
        const rows = await handlers.searchStored(trimmed);
        if (seq !== searchSeq || !dialog.open) return;
        currentResults = rows || [];
        renderResults();
      } catch {
        if (seq !== searchSeq || !dialog.open) return;
        currentResults = searchInMemory(trimmed);
        renderResults();
      }
    } else {
      currentResults = searchInMemory(trimmed);
      renderResults();
    }
  }

  input.addEventListener('input', () => {
    const trimmed = input.value.trim();
    if (!trimmed) {
      debouncedSearch.cancel();
      void runQuery('');
      return;
    }
    debouncedSearch.run();
  });

  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === 'ArrowDown') {
      if (!currentResults.length) return;
      event.preventDefault();
      selectedIndex = (selectedIndex + 1) % currentResults.length;
      syncSelection();
      return;
    }
    if (event.key === 'ArrowUp') {
      if (!currentResults.length) return;
      event.preventDefault();
      selectedIndex = (selectedIndex - 1 + currentResults.length) % currentResults.length;
      syncSelection();
      return;
    }
    if (event.key === 'Enter' && !event.isComposing) {
      if (!currentResults.length) return;
      event.preventDefault();
      selectItem(currentResults[selectedIndex]);
    }
  });

  bindLightDismiss(dialog, () => close(true));

  dialog.addEventListener('close', () => {
    debouncedSearch.cancel();
    searchSeq++;
    const target = triggerEl;
    triggerEl = null;
    if (target?.isConnected) target.focus();
  });

  function open() {
    if (dialog.open) return;
    triggerEl = /** @type {HTMLElement | null} */ (document.activeElement);
    input.value = '';
    selectedIndex = 0;
    dialog.showModal();
    input.focus();
    void runQuery('');
  }

  function close(restoreFocus = true) {
    if (!dialog.open) return;
    if (!restoreFocus) triggerEl = null;
    dialog.close();
  }

  return { open, close, isOpen: () => dialog.open };
}
