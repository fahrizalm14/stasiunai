// Command-palette search modal (Cmd+K / Cari): recent conversations and debounced FTS/in-memory search.

import { createDebouncer } from './debounce.js';
import { bindLightDismiss } from './dialog-lifecycle.js';
import { createIcon } from './icons.js';
import { createSpinner } from './spinner.js';
import { formatRelativeTime } from './time.js';
import { getLocale, t, type Locale } from '../core/i18n/index.js';
import type { AppState } from './state.js';

const RECENT_LIMIT = 8;

export interface SearchResult {
  id: string;
  title: string;
  projectId?: string | null;
  updatedAt: number;
}

export interface SearchModalHandlers {
  getState: () => AppState;
  searchStored?: (query: string) => Promise<SearchResult[]>;
  onSelectConversation: (id: string) => void | Promise<void>;
}

/**
 * Create the centered-top search modal (command palette).
 */
export function createSearchModal(mountPoint: HTMLElement, handlers: SearchModalHandlers) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog search-modal';

  const inputRow = document.createElement('div');
  inputRow.className = 'search-modal-header';

  const inputIcon = createIcon('search', { size: 18, className: 'search-modal-icon' });
  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'search-modal-input';
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', 'search-modal-list');
  input.setAttribute('aria-expanded', 'true');

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'search-modal-clear';
  clearBtn.hidden = true;
  clearBtn.appendChild(createIcon('x', { size: 14 }));

  const escHint = document.createElement('kbd');
  escHint.className = 'search-modal-esc';
  escHint.textContent = 'Esc';

  inputRow.append(inputIcon, input, clearBtn, escHint);

  const sectionLabel = document.createElement('div');
  sectionLabel.className = 'search-modal-section';

  const statusRow = document.createElement('div');
  statusRow.className = 'search-modal-status';
  statusRow.setAttribute('role', 'status');
  statusRow.hidden = true;

  const listEl = document.createElement('ul');
  listEl.id = 'search-modal-list';
  listEl.className = 'search-modal-list';
  listEl.setAttribute('role', 'listbox');

  dialog.append(inputRow, sectionLabel, statusRow, listEl);
  mountPoint.appendChild(dialog);

  let triggerEl: HTMLElement | null = null;
  let searchSeq = 0;
  let selectedIndex = 0;
  let sectionKey: 'search.recent' | 'search.results' = 'search.recent';
  let appliedLocale: Locale | null = null;
  let selectedBtn: HTMLButtonElement | null = null;
  let currentResults: SearchResult[] = [];

  const debouncedSearch = createDebouncer(() => {
    void runQuery(input.value);
  }, 200);

  function applyStaticLabels(): void {
    dialog.setAttribute('aria-label', t('search.aria'));
    input.placeholder = t('search.placeholder');
    input.setAttribute('aria-label', t('search.placeholder'));
    clearBtn.setAttribute('aria-label', t('search.clear'));
    clearBtn.title = t('search.clear');
    sectionLabel.textContent = t(sectionKey);
    appliedLocale = getLocale();
  }

  function getProjectNameMap(): Map<string, string> {
    const state = handlers.getState();
    return new Map((state.projects || []).map((p) => [p.id, p.name]));
  }

  function getRecentConversations(): SearchResult[] {
    const state = handlers.getState();
    return (state.conversations || [])
      .filter((c) => !c.archived)
      .slice()
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
      .slice(0, RECENT_LIMIT);
  }

  function searchInMemory(query: string): SearchResult[] {
    const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    if (!terms.length) return [];
    const state = handlers.getState();
    return (state.conversations || [])
      .filter((c) => {
        if (c.archived) return false;
        const text = [c.title || '', ...(c.messages || []).map((m) => m.text || '')]
          .join('\n').toLowerCase();
        return terms.every((term) => text.includes(term));
      })
      .slice()
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }

  function showStatus(text: string, loading = false): void {
    statusRow.hidden = false;
    if (loading) {
      const span = document.createElement('span');
      span.textContent = text;
      statusRow.replaceChildren(createSpinner({ size: 14 }), span);
    } else {
      statusRow.textContent = text;
    }
  }

  function hideStatus(): void {
    statusRow.hidden = true;
    statusRow.replaceChildren();
  }

  function pickSelectedButton(): HTMLButtonElement | null {
    const node = listEl.children[selectedIndex]?.children[0] as HTMLButtonElement | undefined;
    return node && (typeof HTMLButtonElement === 'undefined' || node instanceof HTMLButtonElement) ? node : null;
  }

  function renderResults(): void {
    const projectNames = getProjectNameMap();
    if (!currentResults.length) {
      listEl.replaceChildren();
      selectedBtn = null;
      input.removeAttribute('aria-activedescendant');
      showStatus(t('search.empty'), false);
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
      btn.id = `search-modal-option-${index}`;
      btn.tabIndex = -1;
      btn.className = index === selectedIndex ? 'search-modal-item is-selected' : 'search-modal-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(index === selectedIndex));
      btn.dataset.id = item.id;

      const main = document.createElement('span');
      main.className = 'search-modal-item-main';

      const titleEl = document.createElement('span');
      titleEl.className = 'search-modal-item-title';
      titleEl.textContent = item.title || t('search.untitled');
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
    selectedBtn = pickSelectedButton();
    if (selectedBtn) input.setAttribute('aria-activedescendant', selectedBtn.id);
    else input.removeAttribute('aria-activedescendant');
  }

  function syncSelection(): void {
    if (selectedBtn) {
      selectedBtn.classList.remove('is-selected');
      selectedBtn.setAttribute('aria-selected', 'false');
    }
    selectedBtn = pickSelectedButton();
    if (!selectedBtn) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    selectedBtn.classList.add('is-selected');
    selectedBtn.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', selectedBtn.id);
    selectedBtn.scrollIntoView?.({ block: 'nearest' });
  }

  function selectItem(item: SearchResult | undefined): void {
    if (!item) return;
    close(false);
    void handlers.onSelectConversation(item.id);
  }

  async function runQuery(rawQuery: string): Promise<void> {
    if (appliedLocale !== getLocale()) applyStaticLabels();
    const seq = ++searchSeq;
    const trimmed = rawQuery.trim();
    selectedIndex = 0;

    if (!trimmed) {
      sectionKey = 'search.recent';
      sectionLabel.textContent = t(sectionKey);
      currentResults = getRecentConversations();
      renderResults();
      return;
    }

    sectionKey = 'search.results';
    sectionLabel.textContent = t(sectionKey);
    const state = handlers.getState();
    if (state.storageReady && handlers.searchStored) {
      listEl.replaceChildren();
      selectedBtn = null;
      input.removeAttribute('aria-activedescendant');
      showStatus(t('search.searching'), true);
      try {
        const rows = await handlers.searchStored(trimmed);
        if (seq !== searchSeq || !dialog.open) return;
        currentResults = Array.isArray(rows) ? rows : [];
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
    clearBtn.hidden = !input.value;
    const trimmed = input.value.trim();
    if (!trimmed) {
      debouncedSearch.cancel();
      void runQuery('');
      return;
    }
    debouncedSearch.run();
  });

  clearBtn.addEventListener('mousedown', (event) => event.preventDefault());
  clearBtn.addEventListener('click', () => {
    if (!input.value) return;
    input.value = '';
    clearBtn.hidden = true;
    debouncedSearch.cancel();
    void runQuery('');
    input.focus();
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

  function open(): void {
    if (dialog.open) return;
    const active = document.activeElement as HTMLElement | null;
    triggerEl = active && typeof active.focus === 'function' ? active : null;
    input.value = '';
    clearBtn.hidden = true;
    selectedIndex = 0;
    applyStaticLabels();
    dialog.showModal();
    input.focus();
    void runQuery('');
  }

  function close(restoreFocus = true): void {
    if (!dialog.open) return;
    if (!restoreFocus) triggerEl = null;
    dialog.close();
  }

  return { open, close, isOpen: () => dialog.open };
}
