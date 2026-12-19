import { afterEach, expect, test } from 'bun:test';
import { DEFAULT_LOCALE, getLocale, setLocale } from '../../src/core/i18n/index.js';
import { createSettingsDialog } from '../../src/ui/gate.js';
import { createComposer } from '../../src/ui/composer.js';
import { createSidebar } from '../../src/ui/sidebar.js';
import { createSearchModal } from '../../src/ui/search-modal.js';
import { createStore } from '../../src/ui/state.js';
import { LOCALE_STORAGE_KEY, readSavedLocale, saveLocale } from '../../src/ui/locale.js';
import { withDOM } from './dom-fixture.js';

afterEach(() => setLocale(DEFAULT_LOCALE));

/** @returns {Map<string, string>} stored values, with localStorage swapped for the test */
function stubLocalStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
  };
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
  const sidebar = createSidebar(root, {});
  sidebar.render(store.state);
  expect(root.querySelector('.sidebar-nav-lead').textContent).toBe('Chat baru');
  const empties = () => root.querySelectorAll('.conv-empty').map(el => el.textContent);
  expect(empties().slice(0, 2)).toEqual(['Belum ada proyek.', 'Belum ada percakapan.']);

  setLocale('en');
  sidebar.render(store.state);
  expect(root.querySelector('.sidebar-nav-lead').textContent).toBe('New chat');
  expect(root.querySelector('.btn-new-chat').title).toBe('New chat (⌘N)');
  expect(root.querySelector('.btn-search-toggle').title).toBe('Search (⌘K)');
  expect(root.querySelector('.btn-settings').title).toBe('Settings');
  expect(empties().slice(0, 2)).toEqual(['No projects yet.', 'No conversations yet.']);
  expect(getLocale()).toBe('en');
}));

test('search modal labels follow the active language', () => withDOM(root => {
  const store = createStore();
  store.state.conversations[0].title = '';
  const modal = createSearchModal(root, {
    getState: () => store.state,
    onSelectConversation: () => {},
  });
  const dialog = () => root.querySelector('.search-modal');
  const input = () => root.querySelector('.search-modal-input');
  const section = () => root.querySelector('.search-modal-section');
  const title = () => root.querySelector('.search-modal-item-title');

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
  const selected = [];
  const sidebar = createSidebar(root, { onSelectConversation: id => selected.push(id) });
  sidebar.render(state);
  const archive = root.querySelector('details');
  expect(archive.hidden).toBe(true);
  expect(archive.querySelector('.sidebar-section-label-text').textContent).toBe('Arsip chat');
  state.archivedConversationRows = [{ id: 'archived', title: '<Riwayat lama>' }];
  sidebar.render(state);
  expect(archive.hidden).toBe(false);
  expect(archive.querySelector('.sidebar-section-count').textContent).toBe('1');
  archive.open = true;
  const chat = archive.querySelector('button');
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
  const textarea = root.querySelector('.composer-textarea');
  const header = root.querySelector('.composer-start-header');
  const send = root.querySelector('.btn-send');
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
  const chosen = [];
  createSettingsDialog(root, {
    getLocale: () => getLocale(),
    onSetLocale: locale => {
      chosen.push(locale);
      setLocale(locale);
    },
  });
  const buttons = [...root.querySelectorAll('.theme-segment-btn')].filter(btn => btn.dataset.locale);
  expect(buttons.map(btn => btn.dataset.locale)).toEqual(['id', 'en']);
  expect(buttons.find(btn => btn.dataset.locale === 'id').textContent).toBe('Bahasa Indonesia');

  buttons.find(btn => btn.dataset.locale === 'en').dispatchEvent(new Event('click'));
  expect(chosen).toEqual(['en']);
  expect(buttons.find(btn => btn.dataset.locale === 'en').getAttribute('aria-pressed')).toBe('true');
  expect(buttons.find(btn => btn.dataset.locale === 'en').textContent).toBe('English');
}));
