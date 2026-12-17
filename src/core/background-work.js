// In-memory ownership of background subtasks still running in a CLI process: which chat
// started them and which folder the process used. Used to guard worktree and chat operations.

import { normalizeAbsolutePath } from './scoped-files.js';

/** @typedef {Record<string, any>} BackgroundEvent */
/**
 * @typedef {{
 *   owner: any, conversationId: string, cwd: string, requestedCwd: string,
 *   stepKey: string, key: string, kind: string, title: string, messageId?: string,
 * }} BackgroundEntry
 */

/**
 * Normalize a background step identity. Adapters emit keys as strings, but accept numbers
 * and fall back to kind + title for keyless background steps.
 * @param {BackgroundEvent} event
 * @returns {string}
 */
export function normalizeStepKey(event) {
  const raw = event?.key;
  if (raw !== undefined && raw !== null) {
    const key = String(raw).trim();
    if (key) return key;
  }
  const kind = String(event?.kind || 'tool').trim().toLowerCase() || 'tool';
  const title = String(event?.title || '').trim();
  return title ? `${kind}:${title}` : '';
}

/** @param {string} folder */
export function normalizeWorkFolder(folder) {
  const raw = typeof folder === 'string' ? folder.trim() : '';
  if (!raw) return '';
  if (!raw.startsWith('/')) return raw.replace(/\/+$/, '') || raw;
  return normalizeAbsolutePath(raw) || '/';
}

export function createBackgroundWork() {
  /** @type {Map<any, Map<string, BackgroundEntry>>} */
  const owners = new Map();
  /** Owners whose process/turn ended; late callbacks must not re-register them. @type {Set<any>} */
  const closed = new Set();
  const MAX_CLOSED = 500;

  function all() {
    return [...owners.values()].flatMap(entries => [...entries.values()]);
  }

  function matchesFolder(entry, folder) {
    const target = normalizeWorkFolder(folder);
    return Boolean(target) && (entry.cwd === target || entry.requestedCwd === target);
  }

  return {
    /**
     * Record a background step that started running under an owning turn/process.
     * @param {{owner: any, conversationId: string, cwd: string, requestedCwd?: string,
     *   messageId?: string, event: BackgroundEvent}} input
     * @returns {BackgroundEntry | null}
     */
    start({ owner, conversationId, cwd, requestedCwd, messageId, event }) {
      if (owner === undefined || owner === null || closed.has(owner) || !event?.background) return null;
      const stepKey = normalizeStepKey(event);
      if (!stepKey) return null;
      let entries = owners.get(owner);
      if (!entries) {
        entries = new Map();
        owners.set(owner, entries);
      }
      /** @type {BackgroundEntry} */
      const entry = {
        owner, conversationId: String(conversationId ?? ''), cwd: normalizeWorkFolder(cwd),
        requestedCwd: normalizeWorkFolder(requestedCwd ?? cwd),
        stepKey, key: event.key === undefined || event.key === null ? '' : String(event.key).trim(),
        kind: String(event.kind || 'tool'), title: String(event.title || 'Langkah'),
        ...(messageId ? { messageId } : {}),
      };
      entries.set(stepKey, entry);
      return entry;
    },

    /**
     * Remove a background step when its terminal event arrives. Updates from an older owner
     * only touch that owner, never a newer turn's entry with the same step key.
     * @param {any} owner @param {BackgroundEvent} event
     */
    settle(owner, event) {
      const entries = owners.get(owner);
      if (!entries || !event) return false;
      const stepKey = normalizeStepKey(event);
      if (!stepKey) return false;
      const removed = entries.delete(stepKey);
      if (!entries.size) owners.delete(owner);
      return removed;
    },

    /** Drop all background records owned by a turn/process that ended, and ignore its late callbacks. @param {any} owner */
    clearOwner(owner) {
      closed.add(owner);
      // Owners are unique ids (never reused), so evicting the oldest closed ones is safe.
      if (closed.size > MAX_CLOSED) closed.delete(closed.values().next().value);
      return owners.delete(owner);
    },

    all,
    /** @param {string} conversationId */
    forConversation(conversationId) {
      return all().filter(entry => entry.conversationId === String(conversationId));
    },
    /** @param {string} folder */
    forFolder(folder) {
      return all().filter(entry => matchesFolder(entry, folder));
    },
    /** @param {string} folder */
    usesFolder(folder) {
      return this.forFolder(folder).length > 0;
    },
    /** @param {string} conversationId */
    hasConversation(conversationId) {
      return this.forConversation(conversationId).length > 0;
    },
    /**
     * Whether a background step in this chat is still owned by a live process.
     * @param {string} conversationId @param {BackgroundEvent} event
     */
    hasStep(conversationId, event) {
      const stepKey = normalizeStepKey(event);
      if (!stepKey) return false;
      return this.forConversation(conversationId).some(entry => entry.stepKey === stepKey);
    },
    get size() {
      let count = 0;
      for (const entries of owners.values()) count += entries.size;
      return count;
    },
  };
}

/**
 * Keep one background-work registry per UI store so turns, worktrees, deletion, and warnings
 * all read the same ownership state.
 * @param {any} store
 */
export function backgroundWorkFor(store) {
  if (!store) return createBackgroundWork();
  if (!store.backgroundWork) store.backgroundWork = createBackgroundWork();
  return store.backgroundWork;
}
