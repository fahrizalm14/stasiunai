// In-memory ownership of background subtasks still running in a CLI process: which chat
// started them and which folder the process used. Used to guard worktree and chat operations.

import { normalizeAbsolutePath } from './scoped-files.js';

/** The fields of a step event that decide background identity. Adapters may send loose values, so each is unknown. */
export interface BackgroundEvent {
  key?: unknown;
  kind?: unknown;
  title?: unknown;
  background?: unknown;
}

/** A background step still running under an owner (a turn or CLI process). `owner` is an identity key only. */
export interface BackgroundEntry {
  owner: unknown;
  conversationId: string;
  cwd: string;
  requestedCwd: string;
  stepKey: string;
  key: string;
  kind: string;
  title: string;
  messageId?: string;
}

/** Store shape used by backgroundWorkFor; the registry is attached to the store object. */
export interface BackgroundWorkStore {
  backgroundWork?: BackgroundWork;
}

export type BackgroundWork = ReturnType<typeof createBackgroundWork>;

/**
 * Normalize a background step identity. Adapters emit keys as strings, but accept numbers
 * and fall back to kind + title for keyless background steps.
 */
export function normalizeStepKey(event: BackgroundEvent | null | undefined): string {
  const raw = event?.key;
  if (raw !== undefined && raw !== null) {
    const key = String(raw).trim();
    if (key) return key;
  }
  const kind = String(event?.kind || 'tool').trim().toLowerCase() || 'tool';
  const title = String(event?.title || '').trim();
  return title ? `${kind}:${title}` : '';
}

export function normalizeWorkFolder(folder: unknown): string {
  const raw = typeof folder === 'string' ? folder.trim() : '';
  if (!raw) return '';
  if (!raw.startsWith('/')) return raw.replace(/\/+$/, '') || raw;
  return normalizeAbsolutePath(raw) || '/';
}

export function createBackgroundWork() {
  const owners = new Map<unknown, Map<string, BackgroundEntry>>();
  // Owners whose process/turn ended; late callbacks must not re-register them.
  const closed = new Set<unknown>();
  const MAX_CLOSED = 500;

  function all(): BackgroundEntry[] {
    return [...owners.values()].flatMap(entries => [...entries.values()]);
  }

  function matchesFolder(entry: BackgroundEntry, folder: string): boolean {
    const target = normalizeWorkFolder(folder);
    return Boolean(target) && (entry.cwd === target || entry.requestedCwd === target);
  }

  return {
    /**
     * Record a background step that started running under an owning turn/process.
     */
    start({ owner, conversationId, cwd, requestedCwd, messageId, event }: {
      owner: unknown;
      conversationId: string;
      cwd: string;
      requestedCwd?: string;
      messageId?: string;
      event: BackgroundEvent;
    }): BackgroundEntry | null {
      if (owner === undefined || owner === null || closed.has(owner) || !event?.background) return null;
      const stepKey = normalizeStepKey(event);
      if (!stepKey) return null;
      let entries = owners.get(owner);
      if (!entries) {
        entries = new Map();
        owners.set(owner, entries);
      }
      const entry: BackgroundEntry = {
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
     */
    settle(owner: unknown, event: BackgroundEvent | null | undefined): boolean {
      const entries = owners.get(owner);
      if (!entries || !event) return false;
      const stepKey = normalizeStepKey(event);
      if (!stepKey) return false;
      const removed = entries.delete(stepKey);
      if (!entries.size) owners.delete(owner);
      return removed;
    },

    /** Drop all background records owned by a turn/process that ended, and ignore its late callbacks. */
    clearOwner(owner: unknown): boolean {
      closed.add(owner);
      // Owners are unique ids (never reused), so evicting the oldest closed ones is safe.
      if (closed.size > MAX_CLOSED) closed.delete(closed.values().next().value);
      return owners.delete(owner);
    },

    all,
    forConversation(conversationId: string): BackgroundEntry[] {
      return all().filter(entry => entry.conversationId === String(conversationId));
    },
    forFolder(folder: string): BackgroundEntry[] {
      return all().filter(entry => matchesFolder(entry, folder));
    },
    usesFolder(folder: string): boolean {
      return this.forFolder(folder).length > 0;
    },
    hasConversation(conversationId: string): boolean {
      return this.forConversation(conversationId).length > 0;
    },
    /**
     * Whether a background step in this chat is still owned by a live process.
     */
    hasStep(conversationId: string, event: BackgroundEvent | null | undefined): boolean {
      const stepKey = normalizeStepKey(event);
      if (!stepKey) return false;
      return this.forConversation(conversationId).some(entry => entry.stepKey === stepKey);
    },
    get size(): number {
      let count = 0;
      for (const entries of owners.values()) count += entries.size;
      return count;
    },
  };
}

/**
 * Keep one background-work registry per UI store so turns, worktrees, deletion, and warnings
 * all read the same ownership state.
 */
export function backgroundWorkFor(store: BackgroundWorkStore | null | undefined): BackgroundWork {
  if (!store) return createBackgroundWork();
  if (!store.backgroundWork) store.backgroundWork = createBackgroundWork();
  return store.backgroundWork;
}
