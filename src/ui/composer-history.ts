// Sent-message history for the composer: ArrowUp/ArrowDown walk through earlier sent texts.
// Pure state only; the composer decides when a key press should navigate.

const DEFAULT_LIMIT = 100;

/**
 * @typedef {object} InputHistory
 * @property {(text: string) => void} record Remember a sent text (oldest entries drop past the limit).
 * @property {(current: string) => string | null} previous Older entry, or null when there is none.
 * @property {() => string | null} next Newer entry, or the saved draft after the newest; null when not browsing.
 * @property {() => void} reset Leave browsing mode without changing the entries.
 * @property {() => boolean} browsing Whether an ArrowUp/ArrowDown walk is in progress.
 */

/**
 * @param {{limit?: number}} [options]
 * @returns {InputHistory}
 */
export function createInputHistory({ limit = DEFAULT_LIMIT } = {}) {
  /** @type {string[]} oldest first */
  const entries = [];
  /** Index into entries while browsing; entries.length means the saved draft. -1 when not browsing. */
  let index = -1;
  let draft = '';

  return {
    record(text) {
      if (!text) return;
      if (entries.at(-1) !== text) entries.push(text);
      if (entries.length > limit) entries.splice(0, entries.length - limit);
      index = -1;
    },
    previous(current) {
      if (!entries.length) return null;
      if (index === -1) {
        draft = current;
        index = entries.length;
      }
      if (index === 0) return null;
      index -= 1;
      return entries[index];
    },
    next() {
      if (index === -1) return null;
      index += 1;
      if (index >= entries.length) {
        index = -1;
        return draft;
      }
      return entries[index];
    },
    reset() {
      index = -1;
    },
    browsing() {
      return index !== -1;
    },
  };
}
