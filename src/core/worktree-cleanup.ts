// Automatic worktree cleanup: remove clean worktrees after a turn settles or on archive,
// snapshot changed worktrees before archive/limit eviction, and keep pinned or busy worktrees untouched.

import type { Platform } from '../platform/contract.js';
import type { ChatWorkingLocation, ConversationRecord } from './store/records.js';
import { backgroundWorkFor, type BackgroundWorkStore } from './background-work.js';
import { gitError, runGit } from './git.js';
import { removeWorktree, worktreeExists } from './worktree.js';
import { cleanupWorktreeGroup, type WorktreeGroupMember } from './worktree-group.js';
import { importantIgnoredFiles } from './worktree-ignored.js';
import { readWorktreeSnapshot, restoreWorktree, snapshotWorktree } from './worktree-snapshot.js';

export interface CleanupWorktree {
  path: string;
  base: string;
  repo: string;
}

/** Chat fields that cleanup reads and updates. Loaded chats carry more fields than these. */
export interface CleanupConversation {
  id: string;
  projectId?: string | null;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  createdAt?: number;
  updatedAt?: number;
  cwd?: string | null;
  running?: boolean;
  loaded?: boolean;
  messages?: unknown[];
  sessions?: Record<string, unknown>;
  worktree?: CleanupWorktree | null;
  scopeLocations?: ChatWorkingLocation[];
  worktreeMissing?: boolean;
  worktreeSnapshot?: boolean;
}

/** Stored-row fields used to rebuild cleanup candidates that are not loaded in the UI. */
type CleanupRow = Pick<ConversationRecord, 'id' | 'projectId' | 'title' | 'pinned' | 'archived' | 'createdAt' | 'updatedAt'
  | 'worktreePath' | 'worktreeBase' | 'worktreeRepo'>;

export interface CleanupRepo {
  listConversations?: (filter: { archived: null }) => Promise<CleanupRow[]>;
  countUncopiedArtifacts?: (conversationId: string, folder: string) => Promise<number>;
  getEffectiveChatLocations?: (conversationId: string) => Promise<ChatWorkingLocation[]>;
  updateChatFolderSnapshot?: (conversationId: string, worktreePath: string, snapshotRef: string | null) => Promise<void>;
}

export interface CleanupStore extends BackgroundWorkStore {
  state: { conversations: CleanupConversation[] };
  notify?: () => void;
}

export interface CleanupDeps {
  store: CleanupStore;
  getPlatform: () => Platform | null;
  getRepo: () => CleanupRepo | null | undefined;
  backgroundWork?: ReturnType<typeof backgroundWorkFor>;
  hasQueuedWork?: (conv: CleanupConversation) => boolean;
  detach?: (conv: CleanupConversation) => Promise<void> | void;
  maxWorktrees?: number;
}

export interface CleanupResult {
  removed: boolean;
  snapshot: boolean;
}

export const MAX_WORKTREES = 15;
const BUSY_REASON = 'Masih ada tugas yang memakai worktree ini.';

/**
 * Filesystem changes that automatic cleanup must preserve: modified/untracked files, commits beyond
 * the base commit, or artifacts that have not been copied into history storage.
 */
async function hasWorktreeChanges(platform: Platform, worktree: CleanupWorktree, uncopiedArtifacts: number): Promise<boolean> {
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

export function createWorktreeCleanup({
  store, getPlatform, getRepo, backgroundWork = backgroundWorkFor(store),
  hasQueuedWork = () => false, detach = async () => {}, maxWorktrees = MAX_WORKTREES,
}: CleanupDeps) {
  const notify = () => store.notify?.();

  /** Running processes and background subtasks own their folder; queued work is handled separately. */
  function activeProcess(conv: CleanupConversation, folder: string | null | undefined): boolean {
    const cwd = folder || conv.cwd || '~';
    return Boolean(conv.running) || backgroundWork.hasConversation(conv.id)
      || backgroundWork.usesFolder(cwd);
  }

  async function countUncopied(conv: CleanupConversation): Promise<number> {
    if (!conv?.worktree?.path) return 0;
    // Errors propagate: callers treat a failed check as "unsafe to delete".
    return await getRepo()?.countUncopiedArtifacts?.(conv.id, conv.worktree.path) ?? 0;
  }

  async function changesFor(platform: Platform, conv: CleanupConversation): Promise<boolean> {
    const uncopied = await countUncopied(conv);
    return hasWorktreeChanges(platform, conv.worktree as CleanupWorktree, uncopied);
  }

  async function settleMetadata(conv: CleanupConversation, changed: boolean): Promise<void> {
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

  async function groupMembersFor(conv: CleanupConversation): Promise<WorktreeGroupMember[]> {
    const locations = conv.scopeLocations
      ?? await getRepo()?.getEffectiveChatLocations?.(conv.id).catch(() => []) ?? [];
    return locations
      .filter(loc => loc.mode === 'worktree' && loc.worktreePath && loc.gitBaseHead)
      .map((loc, idx) => ({
        folderId: loc.folderId ?? `folder-${idx}`,
        name: loc.originPath.split('/').filter(Boolean).pop() || `repo-${idx + 1}`,
        originPath: loc.originPath,
        repoRoot: loc.originPath,
        worktreePath: loc.worktreePath!,
        baseHead: loc.gitBaseHead!,
        sourceBranch: loc.sourceBranch ?? null,
        snapshotRef: loc.snapshotRef ?? null,
      }));
  }

  /**
   * Remove a worktree (or worktree group), snapshotting changes first. The caller has already
   * resolved pinned/active ownership. A worktree with important ignored files is kept, even above
   * the limit: no snapshot could restore them.
   */
  async function removeStored(platform: Platform, conv: CleanupConversation): Promise<CleanupResult> {
    const members = await groupMembersFor(conv);
    if (members.length > 1) {
      const results = await cleanupWorktreeGroup(platform, {
        members,
        isActive: path => activeProcess(conv, path),
        countUncopiedArtifacts: path => getRepo()?.countUncopiedArtifacts?.(conv.id, path) ?? Promise.resolve(0),
      });
      for (const item of results) {
        if (item.snapshot) {
          await getRepo()?.updateChatFolderSnapshot?.(conv.id, item.worktreePath, item.worktreePath).catch(() => {});
        }
      }
      const anyRemoved = results.some(item => item.removed);
      const allRemoved = results.every(item => item.removed || item.retainedReason === 'missing');
      const anySnapshot = results.some(item => item.snapshot);
      if (allRemoved && anyRemoved) {
        await settleMetadata(conv, anySnapshot);
      } else if (anyRemoved) {
        conv.worktreeMissing = true;
        conv.worktreeSnapshot = anySnapshot;
        notify();
      }
      return { removed: allRemoved && anyRemoved, snapshot: anySnapshot };
    }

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
    try {
      if ((await importantIgnoredFiles(platform, worktree)).length) return { removed: false, snapshot: false };
    } catch {
      return { removed: false, snapshot: false };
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
   * A settled turn keeps the chat's worktree: the user chose it, and its CLI session lives there.
   * Only an archived chat is cleaned up here (see cleanupArchived); other worktrees go away on archive,
   * when the limit is exceeded, or through the explicit remove action.
   */
  async function cleanupAfterTurn(conv: CleanupConversation): Promise<CleanupResult> {
    if (!conv?.worktree) return { removed: false, snapshot: false };
    if (conv.archived) return cleanupArchived(conv);
    return { removed: false, snapshot: false };
  }

  /**
   * Archive cleanup: remove clean or changed worktrees after snapshotting changes. Clean idle chats
   * return to their origin folder; changed or still-queued chats keep their worktree metadata and are
   * marked missing so recovery follows the normal queue recovery path (including stage B choices).
   */
  async function cleanupArchived(conv: CleanupConversation): Promise<CleanupResult> {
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
  async function candidates(): Promise<CleanupConversation[]> {
    const byId = new Map<string, CleanupConversation>();
    for (const conv of store.state.conversations) {
      if (conv?.worktree?.path) byId.set(conv.id, conv);
    }
    let rows: CleanupRow[] = [];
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
   * @returns Evicted conversation ids.
   */
  async function enforceLimit({ protectId = null, max = maxWorktrees }: { protectId?: string | null; max?: number } = {}): Promise<string[]> {
    const platform = getPlatform();
    if (!platform) return [];
    const all = await candidates();
    const existing: CleanupConversation[] = [];
    for (const conv of all) {
      if (conv.worktree && await worktreeExists(platform, conv.worktree).catch(() => false)) existing.push(conv);
    }
    if (existing.length <= max) return [];
    const sorted = existing.sort((a, b) => {
      const aTime = Number(a.updatedAt || a.createdAt || 0);
      const bTime = Number(b.updatedAt || b.createdAt || 0);
      return aTime - bTime || Number(a.createdAt || 0) - Number(b.createdAt || 0) || String(a.id).localeCompare(String(b.id));
    });
    const evicted: string[] = [];
    let count = existing.length;
    for (const conv of sorted) {
      if (count <= max) break;
      if (conv.id === protectId || conv.pinned) continue;
      if (activeProcess(conv, conv.worktree?.path)) continue;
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
