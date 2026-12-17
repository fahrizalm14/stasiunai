// Saved language preference. Stored like the theme, in localStorage, and read before the first render.

import { DEFAULT_LOCALE, isLocale } from '../core/i18n/index.js';

export const LOCALE_STORAGE_KEY = 'stasiunai:locale';

/**
 * Read the saved language, falling back to the default when nothing valid is stored.
 * @returns {import('../core/i18n/index.js').Locale}
 */
export function readSavedLocale() {
  try {
    const value = globalThis.localStorage?.getItem(LOCALE_STORAGE_KEY);
    if (isLocale(value)) return value;
  } catch {
    // Storage can be blocked in restricted frames; use the default.
  }
  return DEFAULT_LOCALE;
}

/**
 * Save the language preference. Storage errors are ignored, so the choice still applies for this session.
 * @param {import('../core/i18n/index.js').Locale} locale
 */
export function saveLocale(locale) {
  try {
    globalThis.localStorage?.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage errors.
  }
}
