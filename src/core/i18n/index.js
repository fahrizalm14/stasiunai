// Translation foundation: locale state, key lookup with fallback, and {name} interpolation.
// Pure module with no DOM access, so core code and UI code can both import it.

import { messages as idMessages } from './messages/id.js';
import { messages as enMessages } from './messages/en.js';

/** @typedef {'id'|'en'} Locale */
/** @typedef {Record<string, string>} Dictionary */
/** @typedef {(locale: Locale) => void} LocaleListener */

/** @type {readonly Locale[]} */
export const LOCALES = Object.freeze(['id', 'en']);

/** Indonesian is the default and the reference language; the UI ships in it. */
export const DEFAULT_LOCALE = /** @type {Locale} */ ('id');

/** @type {Record<Locale, Dictionary>} */
const DICTIONARIES = { id: idMessages, en: enMessages };

/** @type {Locale} */
let currentLocale = DEFAULT_LOCALE;

/** @type {Set<LocaleListener>} */
const listeners = new Set();

/**
 * Check whether a value is a supported locale code.
 * @param {unknown} value
 * @returns {value is Locale}
 */
export function isLocale(value) {
  return typeof value === 'string' && LOCALES.includes(/** @type {Locale} */ (value));
}

/**
 * Current locale used by {@link t}.
 * @returns {Locale}
 */
export function getLocale() {
  return currentLocale;
}

/**
 * Change the active locale and notify listeners when it actually changes.
 * Unsupported values are ignored, so a bad stored setting cannot break the UI.
 * @param {unknown} locale
 * @returns {boolean} true when the locale changed
 */
export function setLocale(locale) {
  if (!isLocale(locale) || locale === currentLocale) return false;
  currentLocale = locale;
  for (const listener of [...listeners]) listener(locale);
  return true;
}

/**
 * Subscribe to locale changes, e.g. to re-render the shell.
 * @param {LocaleListener} listener
 * @returns {() => void} unsubscribe function
 */
export function onLocaleChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Translate a key. Lookup order: active locale, then the default locale, then the key itself,
 * so a missing translation shows readable text instead of an empty string.
 * Placeholders such as {name} are replaced with params.name; unknown placeholders stay as written.
 * @param {string} key
 * @param {Record<string, string | number>} [params]
 * @returns {string}
 */
export function t(key, params) {
  return translateWith(DICTIONARIES, currentLocale, key, params);
}

/**
 * Pure lookup used by {@link t}, with the dictionaries passed in explicitly.
 * @param {Record<Locale, Dictionary>} dictionaries
 * @param {Locale} locale
 * @param {string} key
 * @param {Record<string, string | number>} [params]
 * @returns {string}
 */
export function translateWith(dictionaries, locale, key, params) {
  const template = dictionaries[locale]?.[key] ?? dictionaries[DEFAULT_LOCALE][key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}

/**
 * Dictionary for one locale, for tests and tooling.
 * @param {Locale} locale
 * @returns {Dictionary}
 */
export function dictionaryFor(locale) {
  return DICTIONARIES[locale];
}
