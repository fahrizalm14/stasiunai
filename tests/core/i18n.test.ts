import { afterEach, expect, test } from 'bun:test';
import {
  DEFAULT_LOCALE, LOCALES, dictionaryFor, getLocale, isLocale, onLocaleChange, setLocale, t, translateWith,
} from '../../src/core/i18n/index.js';

afterEach(() => setLocale(DEFAULT_LOCALE));

test('default locale is Indonesian and t returns the existing UI wording', () => {
  expect(DEFAULT_LOCALE).toBe('id');
  expect(getLocale()).toBe('id');
  expect(t('settings.title')).toBe('Pengaturan');
  expect(t('sidebar.new_chat')).toBe('Chat baru');
});

test('setLocale switches translations and ignores unsupported values', () => {
  expect(setLocale('en')).toBe(true);
  expect(getLocale()).toBe('en');
  expect(t('settings.title')).toBe('Settings');

  expect(setLocale('fr')).toBe(false);
  expect(setLocale(undefined)).toBe(false);
  expect(getLocale()).toBe('en');
});

test('setLocale to the current locale does not notify listeners', () => {
  const seen: string[] = [];
  const off = onLocaleChange(locale => seen.push(locale));
  setLocale('id');
  setLocale('en');
  setLocale('en');
  off();
  expect(seen).toEqual(['en']);
});

test('listeners can unsubscribe and receive the new locale', () => {
  const seen: string[] = [];
  const off = onLocaleChange(locale => seen.push(locale));
  setLocale('en');
  off();
  setLocale('id');
  expect(seen).toEqual(['en']);
});

test('isLocale accepts only supported codes', () => {
  for (const locale of LOCALES) expect(isLocale(locale)).toBe(true);
  expect(isLocale('de')).toBe(false);
  expect(isLocale(null)).toBe(false);
});

test('missing key in the active locale falls back to Indonesian, then to the key itself', () => {
  const dictionaries = {
    id: { 'only.id': 'Hanya Indonesia', shared: 'Bersama' },
    en: { shared: 'Shared' },
  };
  expect(translateWith(dictionaries, 'en', 'shared')).toBe('Shared');
  expect(translateWith(dictionaries, 'en', 'only.id')).toBe('Hanya Indonesia');
  expect(translateWith(dictionaries, 'en', 'no.such.key')).toBe('no.such.key');
});

test('placeholders are interpolated, and unknown ones are left as written', () => {
  const dictionaries = { id: { greet: 'Halo {nama}, {jumlah} pesan' }, en: { greet: 'Hi {nama}, {jumlah} messages' } };
  expect(translateWith(dictionaries, 'en', 'greet', { nama: 'Andri', jumlah: 3 })).toBe('Hi Andri, 3 messages');
  expect(translateWith(dictionaries, 'id', 'greet', { nama: 'Andri' })).toBe('Halo Andri, {jumlah} pesan');
  expect(translateWith(dictionaries, 'id', 'greet')).toBe('Halo {nama}, {jumlah} pesan');
});

test('every locale has the same keys, so no string is missing in one language', () => {
  const reference = Object.keys(dictionaryFor(DEFAULT_LOCALE)).sort();
  for (const locale of LOCALES) {
    expect(Object.keys(dictionaryFor(locale)).sort()).toEqual(reference);
  }
});

test('every translated value is a non-empty string', () => {
  for (const locale of LOCALES) {
    for (const [key, value] of Object.entries(dictionaryFor(locale))) {
      expect(typeof value).toBe('string');
      expect(value.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
    }
  }
});

test('chat step summaries use the active language', async () => {
  const { summarizeSteps } = await import('../../src/ui/step-summary.js');
  const steps = [{ id: '1', kind: 'command' as const, state: 'done' as const, title: '', detail: '' }];
  expect(summarizeSteps(steps)).toBe('Menjalankan 1 perintah');
  setLocale('en');
  expect(summarizeSteps(steps)).toBe('Commands run: 1');
});
