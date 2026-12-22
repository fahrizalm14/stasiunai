// Undo/redo stack shared by every document editor. Each editor owns its own instance.

/**
 * @template T
 * @typedef {{ undo: () => void, redo: () => void, label?: string, data?: T }} HistoryEntry
 */

/**
 * Create an undo/redo history. Entries carry their own undo/redo closures. The saved
 * marker tracks which position matches the file on disk so undoing back to it clears dirty.
 * @param {{ limit?: number, onChange?: () => void }} [opts]
 */
export function createHistory({ limit = 200, onChange } = {}) {
  /** @type {HistoryEntry<any>[]} */
  let entries = [];
  let index = 0; // Number of applied entries.
  let savedIndex = 0; // -1 when the saved state fell off the stack or was discarded by a new branch.

  const notify = () => onChange?.();

  return {
    /**
     * Record an already-applied change.
     * @param {HistoryEntry<any>} entry
     */
    push(entry) {
      if (savedIndex > index) savedIndex = -1;
      entries = entries.slice(0, index);
      entries.push(entry);
      index = entries.length;
      if (entries.length > limit) {
        const drop = entries.length - limit;
        entries = entries.slice(drop);
        index -= drop;
        savedIndex = savedIndex >= drop ? savedIndex - drop : -1;
      }
      notify();
    },
    canUndo: () => index > 0,
    canRedo: () => index < entries.length,
    undo() {
      if (index === 0) return false;
      index -= 1;
      entries[index].undo();
      notify();
      return true;
    },
    redo() {
      if (index >= entries.length) return false;
      entries[index].redo();
      index += 1;
      notify();
      return true;
    },
    isDirty: () => index !== savedIndex,
    markSaved() {
      savedIndex = index;
      notify();
    },
    /** Forget everything (after reloading from disk). */
    reset() {
      entries = [];
      index = 0;
      savedIndex = 0;
      notify();
    },
    size: () => entries.length,
  };
}
