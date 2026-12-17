// Automatic worktree cleanup: remove clean worktrees after a turn settles or on archive,
// snapshot changed worktrees before archive/limit eviction, and keep pinned or busy worktrees untouched.

import { backgroundWorkFor } from './background-work.js';
import { gitError, runGit } from './git.js';
import { removeWorktree, worktreeExists } from './worktree.js';
import { readWorktreeSnapshot, restoreWorktree, snapshotWorktree } from './worktree-snapshot.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {import('./worktree.js').Worktree} Worktree */

export const MAX_WORKTREES = 15;
const BUSY_REASON = 'Masih ada tugas yang memakai worktree ini.';

/**
 * Filesystem changes that automatic cleanup must preserve: modified/untracked files, commits beyond
 * the base commit, or artifacts that have not been copied into history storage.
 * @param {Platform} platform @param {Worktree} worktree @param {number} uncopiedArtifacts
 */
async function hasWorktreeChanges(platform, worktree, uncopiedArtifacts) {
  if (uncopiedArtifacts > 0) return true;
  const status = await runGit(platform, worktree.path, [
    '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all',
  ]);
  if (status.code !== 0) throw gitError(status, 'status');
  if (status.stdout) return true;
  const head = await runGit(platform, worktree.path, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const sha = head.stdout.trim();
  // An unreadable HEAD cannot prove the worktree is unchanged.
  return head.code !== 0 || !sha || sha !== worktree.base;
}

/**
 * @param {{
 *   store: { state: { conversations: any[] }, notify?: () => void },
 *   getPlatform: () => Platform | null,
 *   getRepo: () => any,
 *   backgroundWork?: ReturnType<typeof import('./background-work.js').createBackgroundWork>,
 *   hasQueuedWork?: (conv: any) => boolean,
 *   detach?: (conv: any) => Promise<void> | void,
 *   maxWorktrees?: number,
 * }} deps
 */
export function createWorktreeCleanup({
  store, getPlatform, getRepo, backgroundWork = backgroundWorkFor(store),
  hasQueuedWork = () => false, detach = async () => {}, maxWorktrees = MAX_WORKTREES,
}) {
  const notify = () => store.notify?.();

  /** Running processes and background subtasks own their folder; queued work is handled separately. @param {any} conv @param {string} folder */
  function activeProcess(conv, folder) {
    const cwd = folder || conv.cwd || '~';
    return Boolean(conv.running) || backgroundWork.hasConversation(conv.id)
      || backgroundWork.usesFolder(cwd);
  }

  /** @param {any} conv */
  async function countUncopied(conv) {
    if (!conv?.worktree?.path) return 0;
    // Errors propagate: callers treat a failed check as "unsafe to delete".
    return await getRepo()?.countUncopiedArtifacts?.(conv.id, conv.worktree.path) ?? 0;
  }

  /** @param {Platform} platform @param {any} conv */
  async function changesFor(platform, conv) {
    const uncopied = await countUncopied(conv);
    return hasWorktreeChanges(platform, conv.worktree, uncopied);
  }

  /** @param {any} conv @param {boolean} changed */
  async function settleMetadata(conv, changed) {
    const queued = hasQueuedWork(conv);
    if (!changed && !queued) {
      try {
        await detach(conv);
        return;
      } catch { /* Keep missing metadata when the stored folder cannot be cleared. */ }
    }
    conv.worktreeMissing = true;
    conv.worktreeSnapshot = changed;
    notify();
  }

  /**
   * Remove a worktree, snapshotting changes first. The caller has already resolved pinned/active ownership.
   * @param {Platform} platform @param {any} conv
   */
  async function removeStored(platform, conv) {
    const worktree = conv.worktree;
    if (!worktree?.path || conv.worktreeMissing) return { removed: false, snapshot: false };
    if (!await worktreeExists(platform, worktree)) return { removed: false, snapshot: false };
    // An older snapshot left beside an existing folder may hold the only copy of its changes.
    if (await readWorktreeSnapshot(platform, worktree).catch(() => null)) {
      try {
        await restoreWorktree(platform, worktree);
      } catch {
        return { removed: false, snapshot: true };
      }
    }
    let changed = true;
    try {
      changed = await changesFor(platform, conv);
    } catch {
      // Without a reliable change check it is unsafe to delete the folder automatically.
      return { removed: false, snapshot: false };
    }
    let created = false;
    if (changed) {
      try {
        await snapshotWorktree(platform, worktree);
        created = true;
      } catch {
        return { removed: false, snapshot: false };
      }
    }
    let removed = false;
    try {
      removed = await removeWorktree(platform, worktree, {
        discardChanges: changed,
        beforeRemove: () => (activeProcess(conv, worktree.path) ? BUSY_REASON : ''),
      });
    } catch {
      removed = false;
    }
    if (removed === false) {
      if (created) {
        // discardChanges may already have reset the folder; put the snapshot back before giving up.
        try {
          await restoreWorktree(platform, worktree);
          return { removed: false, snapshot: false };
        } catch {
          if (!await worktreeExists(platform, worktree).catch(() => false)) {
            conv.worktreeMissing = true;
            conv.worktreeSnapshot = true;
            notify();
            return { removed: false, snapshot: true };
          }
          // Folder still exists and the snapshot could not be restored; keep both.
          return { removed: false, snapshot: true };
        }
      }
      return { removed: false, snapshot: false };
    }
    await settleMetadata(conv, changed);
    return { removed: true, snapshot: changed };
  }

  /**
   * A settled turn removes its clean worktree and returns the chat to its origin folder.
   * Dirty worktrees, pinned chats, queued work, and chats with background subtasks stay untouched.
   * @param {any} conv
   */
  async function cleanupAfterTurn(conv) {
    if (!conv?.worktree) return { removed: false, snapshot: false };
    if (conv.archived) return cleanupArchived(conv);
    if (conv.pinned || conv.worktreeMissing) return { removed: false, snapshot: false };
    const platform = getPlatform();
    if (!platform) return { removed: false, snapshot: false };
    if (hasQueuedWork(conv) || activeProcess(conv, conv.worktree.path)) {
      return { removed: false, snapshot: false };
    }
    try {
      if (await changesFor(platform, conv)) return { removed: false, snapshot: false };
      const blocked = () => (activeProcess(conv, conv.worktree.path) || hasQueuedWork(conv) ? BUSY_REASON : '');
      const removed = await removeWorktree(platform, conv.worktree, { beforeRemove: blocked });
      if (removed === false) return { removed: false, snapshot: false };
      await settleMetadata(conv, false);
      return { removed: true, snapshot: false };
    } catch {
      return { removed: false, snapshot: false };
    }
  }

  /**
   * Archive cleanup: remove clean or changed worktrees after snapshotting changes. Clean idle chats
   * return to their origin folder; changed or still-queued chats keep their worktree metadata and are
   * marked missing so recovery follows the normal queue recovery path (including stage B choices).
   * @param {any} conv
   */
  async function cleanupArchived(conv) {
    if (!conv?.worktree || conv.pinned || conv.worktreeMissing) return { removed: false, snapshot: false };
    const platform = getPlatform();
    if (!platform) return { removed: false, snapshot: false };
    if (activeProcess(conv, conv.worktree.path)) return { removed: false, snapshot: false };
    try {
      return await removeStored(platform, conv);
    } catch {
      return { removed: false, snapshot: false };
    }
  }

  /** Collect loaded chats plus stored rows so archived or unloaded worktrees count toward the limit. */
  async function candidates() {
    /** @type {Map<string, any>} */
    const byId = new Map();
    for (const conv of store.state.conversations) {
      if (conv?.worktree?.path) byId.set(conv.id, conv);
    }
    let rows = [];
    try {
      rows = await getRepo()?.listConversations?.({ archived: null }) ?? [];
    } catch { rows = []; }
    for (const row of rows) {
      if (byId.has(row.id) || !row.worktreePath || !row.worktreeBase || !row.worktreeRepo) continue;
      byId.set(row.id, {
        id: row.id, projectId: row.projectId ?? null, title: row.title,
        pinned: Boolean(row.pinned), archived: Boolean(row.archived),
        createdAt: Number(row.createdAt ?? 0), updatedAt: Number(row.updatedAt ?? 0),
        worktree: { path: row.worktreePath, base: row.worktreeBase, repo: row.worktreeRepo },
        worktreeMissing: false, running: false, loaded: false, messages: [], sessions: {},
      });
    }
    return [...byId.values()];
  }

  /**
   * Evict the oldest non-pinned, non-busy worktrees above the configured limit.
   * Changed worktrees are snapshotted first; queued/changed chats keep metadata with worktreeMissing set.
   * @param {{protectId?: string | null, max?: number}} [options]
   * @returns {Promise<string[]>} Evicted conversation ids.
   */
  async function enforceLimit({ protectId = null, max = maxWorktrees } = {}) {
    const platform = getPlatform();
    if (!platform) return [];
    const all = await candidates();
    /** @type {any[]} */
    const existing = [];
    for (const conv of all) {
      if (await worktreeExists(platform, conv.worktree).catch(() => false)) existing.push(conv);
    }
    if (existing.length <= max) return [];
    const sorted = existing.sort((a, b) => {
      const aTime = Number(a.updatedAt || a.createdAt || 0);
      const bTime = Number(b.updatedAt || b.createdAt || 0);
      return aTime - bTime || Number(a.createdAt || 0) - Number(b.createdAt || 0) || String(a.id).localeCompare(String(b.id));
    });
    const evicted = [];
    let count = existing.length;
    for (const conv of sorted) {
      if (count <= max) break;
      if (conv.id === protectId || conv.pinned) continue;
      if (activeProcess(conv, conv.worktree.path)) continue;
      try {
        const result = await removeStored(platform, conv);
        if (result.removed) {
          count -= 1;
          evicted.push(conv.id);
        }
      } catch { /* Keep this worktree and try the next eligible one. */ }
    }
    if (evicted.length) notify();
    return evicted;
  }

  return { cleanupAfterTurn, cleanupArchived, enforceLimit, changesFor };
}
