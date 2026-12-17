import { afterEach, expect, test } from 'bun:test';
import { DEFAULT_LOCALE, getLocale, setLocale } from '../../src/core/i18n/index.js';
import { createSettingsDialog } from '../../src/ui/gate.js';
import { createSidebar } from '../../src/ui/sidebar.js';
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

  setLocale('en');
  sidebar.render(store.state);
  expect(root.querySelector('.sidebar-nav-lead').textContent).toBe('New chat');
  expect(root.querySelector('.btn-new-chat').title).toBe('New chat (⌘N)');
  expect(root.querySelector('.btn-search-toggle').title).toBe('Search (⌘K)');
  expect(root.querySelector('.btn-settings').title).toBe('Settings');
  expect(getLocale()).toBe('en');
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
