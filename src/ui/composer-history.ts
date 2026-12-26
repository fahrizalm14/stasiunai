// Sent-message history for the composer: ArrowUp/ArrowDown walk through earlier sent texts.
// Pure state only; the composer decides when a key press should navigate.

const DEFAULT_LIMIT = 100;

export interface InputHistory {
  /** Remember a sent text (oldest entries drop past the limit). */
  record: (text: string) => void;
  /** Older entry, or null when there is none. */
  previous: (current: string) => string | null;
  /** Newer entry, or the saved draft after the newest; null when not browsing. */
  next: () => string | null;
  /** Leave browsing mode without changing the entries. */
  reset: () => void;
  /** Whether an ArrowUp/ArrowDown walk is in progress. */
  browsing: () => boolean;
}

export interface InputHistoryOptions {
  limit?: number;
}

export function createInputHistory({ limit = DEFAULT_LIMIT }: InputHistoryOptions = {}): InputHistory {
  /** Oldest first. */
  const entries: string[] = [];
  /** Index into entries while browsing; entries.length means the saved draft. -1 when not browsing. */
  let index = -1;
  let draft = '';

  return {
    record(text: string) {
      if (!text) return;
      if (entries.at(-1) !== text) entries.push(text);
      if (entries.length > limit) entries.splice(0, entries.length - limit);
      index = -1;
    },
    previous(current: string) {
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
