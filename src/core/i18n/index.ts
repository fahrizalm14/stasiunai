// Translation foundation: locale state, key lookup with fallback, and {name} interpolation.
// Pure module with no DOM access, so core code and UI code can both import it.

import { messages as idMessages } from './messages/id.js';
import { messages as enMessages } from './messages/en.js';

export type Locale = 'id' | 'en';
export type Dictionary = Record<string, string>;
export type TranslationParams = Record<string, string | number>;
export type LocaleListener = (locale: Locale) => void;

export const LOCALES: readonly Locale[] = Object.freeze(['id', 'en'] as const);

/** Indonesian is the default and the reference language; the UI ships in it. */
export const DEFAULT_LOCALE: Locale = 'id';

const DICTIONARIES: Record<Locale, Dictionary> = { id: idMessages, en: enMessages };

let currentLocale: Locale = DEFAULT_LOCALE;

const listeners = new Set<LocaleListener>();

/** Check whether a value is a supported locale code. */
export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/** Current locale used by {@link t}. */
export function getLocale(): Locale {
  return currentLocale;
}

/**
 * Change the active locale and notify listeners when it actually changes.
 * Unsupported values are ignored, so a bad stored setting cannot break the UI.
 * @returns true when the locale changed
 */
export function setLocale(locale: unknown): boolean {
  if (!isLocale(locale) || locale === currentLocale) return false;
  currentLocale = locale;
  for (const listener of [...listeners]) listener(locale);
  return true;
}

/**
 * Subscribe to locale changes, e.g. to re-render the shell.
 * @returns unsubscribe function
 */
export function onLocaleChange(listener: LocaleListener): () => boolean {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Translate a key. Lookup order: active locale, then the default locale, then the key itself,
 * so a missing translation shows readable text instead of an empty string.
 * Placeholders such as {name} are replaced with params.name; unknown placeholders stay as written.
 */
export function t(key: string, params?: TranslationParams): string {
  return translateWith(DICTIONARIES, currentLocale, key, params);
}

/** Pure lookup used by {@link t}, with the dictionaries passed in explicitly. */
export function translateWith(
  dictionaries: Record<Locale, Dictionary>,
  locale: Locale,
  key: string,
  params?: TranslationParams,
): string {
  const template = dictionaries[locale]?.[key] ?? dictionaries[DEFAULT_LOCALE][key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}

/** Dictionary for one locale, for tests and tooling. */
export function dictionaryFor(locale: Locale): Dictionary {
  return DICTIONARIES[locale];
}
