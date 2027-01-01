import { afterEach, expect, test } from 'bun:test';
import { DEFAULT_LOCALE, getLocale, setLocale } from '../../src/core/i18n/index.js';
import type { ConversationRecord } from '../../src/core/store/records.js';
import { createSettingsDialog } from '../../src/ui/gate.js';
import { createComposer } from '../../src/ui/composer.js';
import { createSidebar, type SidebarHandlers } from '../../src/ui/sidebar.js';
import { createSearchModal } from '../../src/ui/search-modal.js';
import { createStore } from '../../src/ui/state.js';
import { LOCALE_STORAGE_KEY, readSavedLocale, saveLocale } from '../../src/ui/locale.js';
import { requireAll, requireElement, requireItem, withDOM } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';

afterEach(() => setLocale(DEFAULT_LOCALE));

function stubLocalStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, String(value)),
    removeItem: (key: string) => data.delete(key),
  } as unknown as Storage;
  return { data, restore: () => { globalThis.localStorage = previous; } };
}

test('saved locale is read when valid and defaults to Indonesian otherwise', () => {
  const storage = stubLocalStorage({ [LOCALE_STORAGE_KEY]: 'en' });
  try {
    expect(readSavedLocale()).toBe('en');
    storage.data.set(LOCALE_STORAGE_KEY, 'fr');
    expect(readSavedLocale()).toBe('id');
    storage.data.delete(LOCALE_STORAGE_KEY);
    expect(readSavedLocale()).toBe('id');
  } finally {
    storage.restore();
  }
});

test('saveLocale writes the preference that readSavedLocale returns', () => {
  const storage = stubLocalStorage();
  try {
    saveLocale('en');
    expect(storage.data.get(LOCALE_STORAGE_KEY)).toBe('en');
    expect(readSavedLocale()).toBe('en');
  } finally {
    storage.restore();
  }
});

test('sidebar labels follow the active language on the next render', () => withDOM(root => {
  const store = createStore();
  const sidebar = createSidebar(root, partial<SidebarHandlers>({}));
  sidebar.render(store.state);
  expect(requireElement(root, '.sidebar-nav-lead').textContent).toBe('Chat baru');
  const empties = () => requireAll(root, '.conv-empty').map(el => el.textContent);
  expect(empties().slice(0, 2)).toEqual(['Belum ada percakapan.', 'Belum ada proyek.']);

  setLocale('en');
  sidebar.render(store.state);
  expect(requireElement(root, '.sidebar-nav-lead').textContent).toBe('New chat');
  expect(requireElement(root, '.btn-new-chat').title).toBe('New chat (⌘N)');
  expect(requireElement(root, '.btn-search-toggle').title).toBe('Search (⌘K)');
  expect(requireElement(root, '.btn-settings').title).toBe('Settings');
  expect(empties().slice(0, 2)).toEqual(['No conversations yet.', 'No projects yet.']);
  expect(getLocale()).toBe('en');
}));

test('search modal labels follow the active language', () => withDOM(root => {
  const store = createStore();
  store.state.conversations[0]!.title = '';
  const modal = createSearchModal(root, {
    getState: () => store.state,
    onSelectConversation: () => {},
  });
  const dialog = () => requireElement(root, '.search-modal');
  const input = () => requireElement(root, '.search-modal-input');
  const section = () => requireElement(root, '.search-modal-section');
  const title = () => requireElement(root, '.search-modal-item-title');

  modal.open();
  expect(dialog().getAttribute('aria-label')).toBe('Cari percakapan');
  expect(input().placeholder).toBe('Cari percakapan…');
  expect(section().textContent).toBe('Terbaru');
  expect(title().textContent).toBe('Percakapan baru');
  modal.close();

  setLocale('en');
  modal.open();
  expect(dialog().getAttribute('aria-label')).toBe('Search conversations');
  expect(input().placeholder).toBe('Search conversations…');
  expect(section().textContent).toBe('Recent');
  expect(title().textContent).toBe('New conversation');
}));

test('archived chats can be selected from the archive list', () => withDOM(root => {
  const { state } = createStore();
  const selected: string[] = [];
  const sidebar = createSidebar(root, partial<SidebarHandlers>({ onSelectConversation: id => selected.push(id) }));
  sidebar.render(state);
  const archive = requireElement(root, 'details');
  expect(archive.hidden).toBe(true);
  expect(requireElement(archive, '.sidebar-section-label-text').textContent).toBe('Arsip chat');
  state.archivedConversationRows = [partial<ConversationRecord>({ id: 'archived', title: '<Riwayat lama>' })];
  sidebar.render(state);
  expect(archive.hidden).toBe(false);
  expect(requireElement(archive, '.sidebar-section-count').textContent).toBe('1');
  archive.open = true;
  const chat = requireElement(archive, 'button');
  expect(chat.textContent).toBe('<Riwayat lama>');
  chat.dispatchEvent(new Event('click'));
  expect(selected).toEqual(['archived']);
}));

test('composer labels follow the active language on the next render', () => withDOM(root => {
  const store = createStore();
  store.state.platformMode = 'demo';
  const conv = store.getActiveConversation();
  const composer = createComposer(root, { onSend: () => true, onStop: () => {} });
  composer.render(store.state, conv);
  const textarea = requireElement(root, '.composer-textarea');
  const header = requireElement(root, '.composer-start-header');
  const send = requireElement(root, '.btn-send');
  expect(header.textContent).toBe('Mau mengerjakan apa?');
  expect(textarea.placeholder).toBe('Tulis pesan untuk agen…');
  expect(send.attrs.get('aria-label')).toBe('Kirim');

  setLocale('en');
  composer.render(store.state, conv);
  expect(header.textContent).toBe('What do you want to do?');
  expect(textarea.placeholder).toBe('Write a message for the agent…');
  expect(send.attrs.get('aria-label')).toBe('Send');
}));

test('settings dialog language buttons report the chosen locale', () => withDOM(root => {
  const chosen: string[] = [];
  createSettingsDialog(root, {
    getLocale: () => getLocale(),
    onSetLocale: locale => {
      chosen.push(locale);
      setLocale(locale);
    },
  });
  const buttons = requireAll(root, '.theme-segment-btn').filter(btn => btn.dataset.locale);
  const idBtn = requireItem(buttons, btn => btn.dataset.locale === 'id', 'id locale button');
  const enBtn = requireItem(buttons, btn => btn.dataset.locale === 'en', 'en locale button');
  expect(buttons.map(btn => btn.dataset.locale)).toEqual(['id', 'en']);
  expect(idBtn.textContent).toBe('Bahasa Indonesia');

  enBtn.dispatchEvent(new Event('click'));
  expect(chosen).toEqual(['en']);
  expect(enBtn.getAttribute('aria-pressed')).toBe('true');
  expect(enBtn.textContent).toBe('English');
}));
