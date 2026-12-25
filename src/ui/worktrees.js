// Worktree per conversation: offer it for chats in Git folders (new or ongoing), keep the chat's
// working folder in sync, and remove or recover it safely. Claude Code stores sessions per folder,
// so moving a chat ends its Claude session; the next Claude turn starts fresh with a chat summary.

import {
  createWorktree, discardWorktreeSnapshot, inspectRepo, readWorktreeSnapshot, removalBlocks, REMOVAL_REASONS,
  removeWorktree, restoreWorktree, worktreeExists,
} from '../core/worktree.js';
import { createWorktreeCleanup } from '../core/worktree-cleanup.js';
import { carryUncommitted, copyWorktreeIncludes } from '../core/worktree-include.js';
import { runSetupCommand } from '../core/worktree-setup.js';
import { status } from '../core/git.js';
import { backgroundWorkFor } from '../core/background-work.js';
import { ensureStoredConversation } from './turns.js';

/** @typedef {import('./state.js').Conversation} Conversation */

/**
 * @param {{
 *   store: ReturnType<typeof import('./state.js').createStore>,
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   getRepo: () => any, getChats: () => any,
 *   hasQueuedWork?: (conv: Conversation) => boolean,
 *   onWorkdirChange?: (conv: Conversation) => void,
 *   backgroundWork?: ReturnType<typeof import('../core/background-work.js').createBackgroundWork>,
 *   queue?: Partial<ReturnType<typeof import('./task-queue.js').createTaskQueue>> | null,
 *   listQueued?: (conversationId: string, cwd: string) => any[],
 *   moveQueued?: (conversationId: string, fromCwd: string, toCwd: string) => Promise<number>,
 *   cancelQueuedAt?: (conversationId: string, cwd: string) => Promise<number>,
 *   maxWorktrees?: number,
 * }} deps
 */
export function createWorktrees({
  store, getPlatform, getRepo, getChats, hasQueuedWork = () => false, onWorkdirChange = () => {},
  backgroundWork = backgroundWorkFor(store), queue = null, listQueued = null,
  moveQueued = null, cancelQueuedAt = null, maxWorktrees,
}) {
  /** @type {Map<string, Promise<any>>} */
  const repoInfo = new Map();

  /** @param {Conversation} conv */
  function projectFor(conv) {
    return store.state.projects.find(project => project.id === conv.projectId) ?? null;
  }

  /** @param {Conversation} conv */
  function projectPath(conv) {
    return projectFor(conv)?.path ?? null;
  }

  /** Original chat folder, recorded before any worktree fields are cleared. @param {Conversation} conv */
  function originPath(conv) {
    return projectPath(conv) ?? conv.worktree?.repo ?? conv.cwd ?? '~';
  }

  /** @param {string} conversationId @param {string} cwd */
  function queuedInFolder(conversationId, cwd) {
    if (listQueued) return listQueued(conversationId, cwd);
    if (queue?.queuedAt) return queue.queuedAt(conversationId, cwd);
    return (queue?.queued?.(conversationId) ?? []).filter(item => item.context?.cwd === cwd);
  }

  const moveQueuedTasks = moveQueued ?? (queue?.moveQueued
    ? (conversationId, fromCwd, toCwd) => queue.moveQueued(conversationId, fromCwd, toCwd) : null);
  const cancelQueuedTasks = cancelQueuedAt ?? (queue?.cancelQueuedAt
    ? (conversationId, cwd) => queue.cancelQueuedAt(conversationId, cwd) : null);

  /**
   * A draft chat whose working folder is a Git repository can choose a worktree.
   * Inspects the chat's current folder (project or picked folder) and retries once the platform is ready
   * or the folder changes. Only successful lookups are cached.
   */
  async function inspect(conv) {
    const platform = getPlatform();
    const path = conv.cwd || '~';
    if (!platform || conv.worktree) return null;
    if (conv.gitBaseFor === path) return conv.gitBase ?? null;
    conv.gitBaseFor = path;
    let pending = repoInfo.get(path);
    if (!pending) {
      pending = inspectRepo(platform, path).catch(() => null);
      repoInfo.set(path, pending);
      void pending.then(info => { if (!info) repoInfo.delete(path); });
    }
    const info = await pending;
    // The user may have picked another folder while git was running.
    if (conv.gitBaseFor !== path) return null;
    if (!info) conv.gitBaseFor = undefined;
    if (conv.gitBase?.head !== info?.head || (conv.gitBase && !info)) {
      conv.gitBase = info;
      if (!info) conv.workdirMode = 'project';
      store.notify();
    }
    return info;
  }

  /**
   * The commit a chat starts from, read fresh. `inspect` caches HEAD per folder for the whole session,
   * which would hand a new chat an old commit after the user has committed in the same folder.
   * @param {Conversation} conv
   */
  async function startCommit(conv) {
    const platform = getPlatform();
    if (!platform || conv.worktree) return null;
    return inspectRepo(platform, conv.cwd || '~').catch(() => null);
  }

  /** Running, queued, or background subtask work still uses the current folder. @param {Conversation} conv */
  function busy(conv) {
    return conv.running || hasQueuedWork(conv)
      || backgroundWork.hasConversation(conv.id) || backgroundWork.usesFolder(conv.cwd || '~');
  }

  /** Live work that still owns the worktree folder. @param {Conversation} conv @param {string} folder */
  function activeInFolder(conv, folder) {
    return conv.running || hasQueuedWork(conv)
      || backgroundWork.hasConversation(conv.id) || backgroundWork.usesFolder(folder);
  }

  const cleanup = createWorktreeCleanup({
    store, getPlatform, getRepo, backgroundWork, hasQueuedWork, detach, maxWorktrees,
  });

  const MOVE_BUSY = 'Tunggu tugas dan subtugas latar belakang chat ini selesai sebelum pindah folder kerja.';

  /** Sessions bound to the old folder cannot resume in the new one. @param {Conversation} conv */
  async function leaveFolderSessions(conv) {
    if (conv.loaded !== false && !conv.messages?.length) return;
    if (conv.sessions) delete conv.sessions.claude;
    await getRepo()?.endAgentSessions?.(conv.id, ['claude']);
  }

  /**
   * Uncommitted changes or untracked files in the origin folder.
   * @param {Conversation} conv
   * @returns {Promise<boolean>}
   */
  async function dirtyOrigin(conv) {
    const platform = getPlatform();
    const base = conv.gitBase ?? await inspect(conv);
    if (!platform || !base) return false;
    const current = await status(platform, base.root).catch(() => null);
    return (current?.files?.length ?? 0) > 0;
  }

  /**
   * Build the work step shown at the start of the next turn after a worktree setup command.
   * @param {ReturnType<typeof getPlatform>} platform @param {string} cwd @param {string} command
   */
  async function setupStep(platform, cwd, command) {
    let result;
    try {
      result = await runSetupCommand(/** @type {any} */ (platform), { cwd, command });
    } catch (error) {
      result = { command: command.trim(), ok: false, output: error?.message ?? 'Perintah setup gagal dijalankan.' };
    }
    return {
      id: `setup-${crypto.randomUUID()}`, kind: 'command', title: 'Setup proyek',
      detail: result.output ?? '', state: result.ok ? 'done' : 'error', textOffset: 0,
      info: { op: 'command', command: result.command },
    };
  }

  /**
   * @param {Conversation} conv @param {(() => void) | null} [ensureIdle]
   * @param {{retargetFrom?: string, carryChanges?: boolean}} [options]
   */
  async function create(conv, ensureIdle = null, { retargetFrom, carryChanges } = {}) {
    const platform = getPlatform();
    const repo = getRepo();
    const chats = getChats();
    const base = conv.gitBase ?? await inspect(conv);
    if (!platform || !repo || !chats || !base) {
      throw new Error('Worktree hanya tersedia untuk folder Git saat riwayat tersimpan aktif.');
    }
    const carry = carryChanges ?? Boolean(projectFor(conv)?.worktreeCarryChanges);
    const setupCommand = projectFor(conv)?.setupCommand?.trim();
    await ensureStoredConversation(store, chats, conv);
    ensureIdle?.();
    const worktree = await createWorktree(platform, { repo: base.root, base: base.head, conversationId: conv.id });
    await discardWorktreeSnapshot(platform, worktree).catch(() => {});
    let moved = false;
    let step = null;
    try {
      ensureIdle?.();
      await copyWorktreeIncludes(platform, { repo: base.root, worktree: worktree.path });
      if (carry) await carryUncommitted(platform, { repo: base.root, worktree: worktree.path });
      if (setupCommand) step = await setupStep(platform, worktree.path, setupCommand);
      ensureIdle?.();
      if (retargetFrom !== undefined && retargetFrom !== worktree.path) {
        if (!moveQueuedTasks) throw new Error('Antrean chat belum siap dipindahkan.');
        // Queued rows are retargeted in SQLite before the chat is adopted, so no pump can start them in the old folder.
        await moveQueuedTasks(conv.id, retargetFrom, worktree.path);
        moved = true;
        if (queuedInFolder(conv.id, retargetFrom).length) throw new Error('Sebagian tugas masih memakai folder lama.');
      }
      await repo.updateConversation(conv.id, { worktreePath: worktree.path, worktreeBase: worktree.base, worktreeRepo: worktree.repo });
    } catch (error) {
      if (moved) await moveQueuedTasks?.(conv.id, worktree.path, retargetFrom).catch(() => {});
      await removeWorktree(platform, worktree).catch(() => {});
      store.notify();
      throw error;
    }
    await leaveFolderSessions(conv);
    conv.worktree = worktree;
    conv.workdirMode = 'worktree';
    conv.cwd = worktree.path;
    if (step) conv.pendingSteps = [...(conv.pendingSteps ?? []), step];
    onWorkdirChange(conv);
    store.notify();
    await cleanup.enforceLimit({ protectId: conv.id }).catch(() => {});
  }

  /** A draft chat in a Git folder with no running or background work can start in a new worktree. @param {Conversation} conv */
  function canStartInWorktree(conv) {
    return Boolean(getPlatform() && getRepo() && getChats() && conv.gitBase && !conv.worktree
      && !conv.messages.length && !conv.running
      && !backgroundWork.hasConversation(conv.id) && !backgroundWork.usesFolder(conv.cwd || '~'));
  }

  const IDLE_BUSY = 'Tunggu tugas dan subtugas latar belakang chat ini selesai sebelum memakai worktree baru.';

  /** Project default for carrying uncommitted changes into a new worktree. @param {Conversation} conv */
  function carriesByDefault(conv) {
    return Boolean(projectFor(conv)?.worktreeCarryChanges);
  }

  /**
   * Start a draft chat in a new detached worktree even when its folder is busy with another chat.
   * Queued messages bound to the old folder move with the chat before the queue runs again.
   * @param {Conversation} conv
   * @param {{carryChanges?: boolean}} [options]
   * @returns {Promise<{path: string, base: string, dirty: boolean, carried: boolean}>}
   */
  async function startInNewWorktree(conv, options = {}) {
    const platform = getPlatform();
    if (!platform || !getRepo() || !getChats()) throw new Error('Worktree hanya tersedia saat riwayat tersimpan aktif.');
    if (conv.worktree) return { path: conv.worktree.path, base: conv.worktree.base, dirty: false, carried: false };
    if (conv.messages.length) throw new Error('Worktree baru hanya untuk chat yang belum punya sesi CLI.');
    const oldCwd = conv.cwd || '~';
    const idle = () => {
      if (conv.running || backgroundWork.hasConversation(conv.id) || backgroundWork.usesFolder(oldCwd)) throw new Error(IDLE_BUSY);
    };
    idle();
    const base = conv.gitBase ?? await inspect(conv);
    if (!base) throw new Error('Worktree hanya tersedia untuk folder Git dengan commit.');
    const dirty = await dirtyOrigin(conv);
    const carry = options.carryChanges ?? Boolean(projectFor(conv)?.worktreeCarryChanges);
    await create(conv, idle, { retargetFrom: oldCwd, carryChanges: dirty && carry });
    return { path: conv.worktree.path, base: conv.worktree.base, dirty, carried: dirty && carry };
  }

  /**
   * Move an ongoing chat into a new worktree right away (after the user confirmed).
   * @param {Conversation} conv @param {{carryChanges?: boolean}} [options]
   * @returns {Promise<{dirty: boolean, carried: boolean}>}
   */
  async function moveToWorktree(conv, options = {}) {
    if (conv.worktree) return { dirty: false, carried: false };
    if (busy(conv)) throw new Error(MOVE_BUSY);
    const dirty = await dirtyOrigin(conv);
    const carry = options.carryChanges ?? Boolean(projectFor(conv)?.worktreeCarryChanges);
    await create(conv, () => {
      if (busy(conv)) throw new Error(MOVE_BUSY);
    }, { carryChanges: dirty && carry });
    return { dirty, carried: dirty && carry };
  }

  /** @param {Conversation} conv @param {'project'|'worktree'} mode */
  function choose(conv, mode) {
    if (conv.messages.length || conv.worktree) return;
    conv.workdirMode = mode;
    store.notify();
  }

  /** A new chat that chose a worktree gets it right before its first message is queued. */
  async function prepare(conv) {
    if (conv.workdirMode !== 'worktree' || conv.worktree || conv.messages.length) return null;
    const dirty = await dirtyOrigin(conv);
    const carry = carriesByDefault(conv);
    await create(conv, null, { carryChanges: dirty && carry });
    return { path: conv.worktree.path, base: conv.worktree.base, dirty, carried: dirty && carry };
  }

  /** Flag a missing worktree folder and any snapshot so the queue waits for the user's recovery choice. */
  async function check(conv) {
    const platform = getPlatform();
    if (!platform || !conv.worktree) {
      conv.worktreeMissing = false;
      conv.worktreeSnapshot = false;
      return true;
    }
    const exists = await worktreeExists(platform, conv.worktree);
    let snapshot = false;
    if (!exists) snapshot = Boolean(await readWorktreeSnapshot(platform, conv.worktree));
    if (conv.worktreeMissing !== !exists || Boolean(conv.worktreeSnapshot) !== snapshot) {
      conv.worktreeMissing = !exists;
      conv.worktreeSnapshot = snapshot;
      store.notify();
    }
    return exists;
  }

  /** @param {Conversation} conv @returns {Promise<string[]>} Reasons that block removal, in Indonesian. */
  async function blocks(conv) {
    const platform = getPlatform();
    if (!platform || !conv.worktree) return [];
    const uncopied = await getRepo()?.countUncopiedArtifacts?.(conv.id, conv.worktree.path) ?? 0;
    const reasons = await removalBlocks(platform, conv.worktree, {
      running: activeInFolder(conv, conv.worktree.path), uncopiedArtifacts: uncopied,
    });
    return reasons.map(reason => REMOVAL_REASONS[reason]);
  }

  /** @param {Conversation} conv @param {string} [origin] */
  async function detach(conv, origin = originPath(conv)) {
    const patch = { worktreePath: null, worktreeBase: null, worktreeRepo: null };
    if (!projectPath(conv)) patch.folderPath = origin;
    await getRepo()?.updateConversation(conv.id, patch);
    await leaveFolderSessions(conv);
    conv.worktree = null;
    conv.worktreeMissing = false;
    conv.worktreeSnapshot = false;
    conv.workdirMode = 'project';
    conv.cwd = origin;
    onWorkdirChange(conv);
    store.notify();
  }

  /** Remove after the user confirmed and nothing blocks it. @param {Conversation} conv */
  async function remove(conv) {
    const reasons = await blocks(conv);
    if (reasons.length) return reasons;
    const platform = getPlatform();
    if (!platform || !conv.worktree) return [];
    // Final ownership check immediately before the destructive command: a subtask may have
    // started or finished while the dialog was open or while Git checks were running.
    if (activeInFolder(conv, conv.worktree.path)) return [REMOVAL_REASONS.running];
    gitBaseReset(conv);
    let blocked = false;
    const removed = await removeWorktree(platform, conv.worktree, {
      beforeRemove: () => {
        blocked = activeInFolder(conv, conv.worktree.path);
        return blocked ? REMOVAL_REASONS.running : '';
      },
    });
    if (removed === false || blocked) return [REMOVAL_REASONS.running];
    await discardWorktreeSnapshot(platform, conv.worktree).catch(() => {});
    await detach(conv);
    return [];
  }

  /** Queued work still bound to the missing worktree folder. @param {Conversation} conv */
  function queuedInWorktree(conv) {
    const path = conv.worktree?.path;
    return path ? queuedInFolder(conv.id, path) : [];
  }

  /**
   * Recover a missing worktree: recreate it, or return to the origin after an explicit decision
   * for queued tasks still bound to the old worktree folder.
   * @param {Conversation} conv @param {'recreate'|'project'} choice
   * @param {{queued?: 'move'|'cancel'}} [options]
   */
  async function recover(conv, choice, options = {}) {
    const platform = getPlatform();
    if (!platform || !conv.worktree) return;
    if (choice === 'recreate') {
      await restoreWorktree(platform, conv.worktree);
      conv.worktreeMissing = false;
      conv.worktreeSnapshot = false;
      onWorkdirChange(conv);
      store.notify();
      await cleanup.enforceLimit({ protectId: conv.id }).catch(() => {});
      return;
    }
    const oldPath = conv.worktree.path;
    const origin = originPath(conv);
    const queued = queuedInFolder(conv.id, oldPath);
    if (queued.length) {
      if (options.queued === 'move') {
        if (!moveQueuedTasks) throw new Error('Antrean chat belum siap dipindahkan.');
        await moveQueuedTasks(conv.id, oldPath, origin);
        if (queuedInFolder(conv.id, oldPath).length) throw new Error('Sebagian tugas masih memakai folder worktree lama.');
      } else if (options.queued === 'cancel') {
        if (!cancelQueuedTasks) throw new Error('Antrean chat belum siap dibatalkan.');
        await cancelQueuedTasks(conv.id, oldPath);
        if (queuedInFolder(conv.id, oldPath).length) throw new Error('Sebagian tugas masih memakai folder worktree lama.');
      } else {
        throw new Error('Pilih pindahkan atau batalkan tugas yang mengantre sebelum memakai folder asal.');
      }
    }
    gitBaseReset(conv);
    await discardWorktreeSnapshot(platform, conv.worktree).catch(() => {});
    await detach(conv, origin);
  }

  /** After leaving a worktree the original folder is inspected again. @param {Conversation} conv */
  function gitBaseReset(conv) {
    conv.gitBaseFor = undefined;
  }

  return {
    inspect, startCommit, choose, prepare, moveToWorktree, startInNewWorktree, canStartInWorktree,
    carriesByDefault, dirtyOrigin, busy, check, blocks, remove, recover, queuedInWorktree, originPath,
    cleanupAfterTurn: cleanup.cleanupAfterTurn, cleanupArchived: cleanup.cleanupArchived,
    enforceLimit: cleanup.enforceLimit,
  };
}
