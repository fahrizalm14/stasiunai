// Worktree per conversation: offer it for chats in Git folders (new or ongoing), keep the chat's
// working folder in sync, and remove or recover it safely. Claude Code stores sessions per folder,
// so moving a chat ends its Claude session; the next Claude turn starts fresh with a chat summary.

import { workingDirectories } from '../core/folder-scope.js';
import { isFreeChat } from './free-chat.js';
import {
  createWorktree, discardWorktreeSnapshot, inspectRepo, readWorktreeSnapshot, removalBlocks, REMOVAL_REASONS,
  removeWorktree, restoreWorktree, worktreeExists,
} from '../core/worktree.js';
import {
  checkWorktreeGroup, createWorktreeGroup, recoverWorktreeGroupMember, validateWorktreeGroupPreflight,
  type WorktreeGroupProgress, type WorktreeGroupTarget,
} from '../core/worktree-group.js';
import {
  WORKTREE_GROUP_FAILURE_PREFIX, selectedGitTargetsFor, worktreeGroupMembersFor,
} from './worktree-group-helpers.js';
import { importantIgnoredFiles } from '../core/worktree-ignored.js';
import { createWorktreeCleanup } from '../core/worktree-cleanup.js';
import { carryUncommitted, copyWorktreeIncludes } from '../core/worktree-include.js';
import { runSetupCommand } from '../core/worktree-setup.js';
import { runGit, status } from '../core/git.js';
import { t } from '../core/i18n/index.js';
import { backgroundWorkFor } from '../core/background-work.js';
import type { createBackgroundWork } from '../core/background-work.js';
import type { RepoInfo } from '../core/worktree.js';
import type { Platform } from '../platform/contract.js';
import { ensureStoredConversation } from './turns.js';
import type { AgentStep, Conversation, createStore } from './state.js';
import type { createTaskQueue } from './task-queue.js';

// Store repo and chats facade have multiple runtime implementations (SQLite, fake, test doubles).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WorktreeRepo = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WorktreeChats = any;

export interface WorktreesDeps {
  store: ReturnType<typeof createStore>;
  getPlatform: () => Platform | null;
  getRepo: () => WorktreeRepo;
  getChats: () => WorktreeChats;
  hasQueuedWork?: (conv: Conversation) => boolean;
  onWorkdirChange?: (conv: Conversation) => void;
  backgroundWork?: ReturnType<typeof createBackgroundWork>;
  queue?: Partial<ReturnType<typeof createTaskQueue>> | null;
  listQueued?: ((conversationId: string, cwd: string) => unknown[]) | null;
  moveQueued?: ((conversationId: string, fromCwd: string, toCwd: string) => Promise<number>) | null;
  cancelQueuedAt?: ((conversationId: string, cwd: string) => Promise<number>) | null;
  onGroupProgress?: (event: WorktreeGroupProgress) => void;
  maxWorktrees?: number;
}

export function createWorktrees({
  store, getPlatform, getRepo, getChats, hasQueuedWork = () => false, onWorkdirChange = () => {},
  backgroundWork = backgroundWorkFor(store), queue = null, listQueued = null,
  moveQueued = null, cancelQueuedAt = null, onGroupProgress, maxWorktrees,
}: WorktreesDeps) {
  const repoInfo = new Map<string, Promise<RepoInfo | null>>();

  function projectFor(conv: Conversation) {
    return store.state.projects.find(project => project.id === conv.projectId) ?? null;
  }

  function projectPath(conv: Conversation): string | null {
    return projectFor(conv)?.path ?? null;
  }

  /** Original chat folder, recorded before any worktree fields are cleared. */
  function originPath(conv: Conversation): string {
    return conv.worktree?.origin || conv.worktree?.repo || conv.cwd || projectPath(conv) || '~';
  }

  function queuedInFolder(conversationId: string, cwd: string): unknown[] {
    if (listQueued) return listQueued(conversationId, cwd);
    if (queue?.queuedAt) return queue.queuedAt(conversationId, cwd);
    return (queue?.queued?.(conversationId) ?? []).filter(item => item.context?.cwd === cwd);
  }

  const moveQueuedTasks = moveQueued ?? (queue?.moveQueued
    ? (conversationId: string, fromCwd: string, toCwd: string) => queue.moveQueued!(conversationId, fromCwd, toCwd) : null);
  const cancelQueuedTasks = cancelQueuedAt ?? (queue?.cancelQueuedAt
    ? (conversationId: string, cwd: string) => queue.cancelQueuedAt!(conversationId, cwd) : null);

  function isEmptyProject(conv: Conversation): boolean {
    if (!conv.projectId) return false;
    const project = store.state.projects.find(item => item.id === conv.projectId);
    return Boolean(project && !project.path && !(project.folders?.length));
  }

  /**
   * A draft chat whose working folder is a Git repository can choose a worktree.
   * Inspects the chat's current folder (project or picked folder) and retries once the platform is ready
   * or the folder changes. Only successful lookups are cached.
   */
  async function inspect(conv: Conversation): Promise<RepoInfo | null> {
    const platform = getPlatform();
    const path = conv.cwd || '~';
    if (!platform || conv.worktree || isFreeChat(conv) || isEmptyProject(conv)) return null;
    if (conv.gitBaseFor === path) return conv.gitBase ?? null;
    conv.gitBaseFor = path;
    const dirs = conv.additionalDirs;
    const project = projectFor(conv);
    const paths = project?.internalPath && path === `${project.internalPath}/workspace`
      ? dirs ?? [] : [path, ...(dirs ?? [])];
    const results = await Promise.all(paths.map(dir => {
      let pending = repoInfo.get(dir);
      if (!pending) {
        pending = inspectRepo(platform, dir).catch(() => null);
        repoInfo.set(dir, pending);
        void pending.then(info => { if (!info) repoInfo.delete(dir); });
      }
      return pending;
    }));
    if (conv.gitBaseFor !== path || conv.worktree) return null;
    if (conv.additionalDirs !== dirs) {
      conv.gitBaseFor = undefined;
      return inspect(conv);
    }
    conv.worktreeGitPaths = paths.filter((_, index) => results[index]);
    const info = results.find(result => result !== null) ?? null;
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
   */
  async function startCommit(conv: Conversation): Promise<RepoInfo | null> {
    const platform = getPlatform();
    if (!platform || conv.worktree || isFreeChat(conv) || isEmptyProject(conv)) return null;
    const root = (await inspect(conv))?.root;
    return root ? inspectRepo(platform, root).catch(() => null) : null;
  }

  /** Running, queued, or background subtask work still uses the current folder. */
  function busy(conv: Conversation): boolean {
    return conv.running || hasQueuedWork(conv)
      || backgroundWork.hasConversation(conv.id) || backgroundWork.usesFolder(conv.cwd || '~');
  }

  /** Live work that still owns the worktree folder. */
  function activeInFolder(conv: Conversation, folder: string): boolean {
    return conv.running || hasQueuedWork(conv)
      || backgroundWork.hasConversation(conv.id) || backgroundWork.usesFolder(folder);
  }

  const cleanup = createWorktreeCleanup({
    store,
    getPlatform,
    getRepo,
    backgroundWork,
    hasQueuedWork: conv => hasQueuedWork(conv as Conversation),
    detach: conv => detach(conv as Conversation),
    maxWorktrees,
  });

  const MOVE_BUSY = 'Tunggu tugas dan subtugas latar belakang chat ini selesai sebelum pindah folder kerja.';

  /** Sessions bound to the old folder cannot resume in the new one. */
  async function leaveFolderSessions(conv: Conversation) {
    if (conv.loaded !== false && !conv.messages?.length) return;
    if (conv.sessions) delete conv.sessions.claude;
    await getRepo()?.endAgentSessions?.(conv.id, ['claude']);
  }

  /**
   * Uncommitted changes or untracked files in the origin folder.
   */
  async function dirtyOrigin(conv: Conversation): Promise<boolean> {
    const platform = getPlatform();
    const base = conv.gitBase ?? await inspect(conv);
    if (!platform || !base) return false;
    const roots = conv.worktreeGitPaths?.length ? conv.worktreeGitPaths : [base.root];
    const states = await Promise.all(roots.map(root => status(platform, root).catch(() => null)));
    return states.some(current => Boolean(current?.files?.length));
  }

  /**
   * Build the work step shown at the start of the next turn after a worktree setup command.
   */
  async function setupStep(platform: Platform, cwd: string, command: string): Promise<AgentStep> {
    let result: { command: string; ok: boolean; output?: string };
    try {
      result = await runSetupCommand(platform, { cwd, command });
    } catch (error) {
      result = { command: command.trim(), ok: false, output: error instanceof Error ? error.message : 'Perintah setup gagal dijalankan.' };
    }
    return {
      id: `setup-${crypto.randomUUID()}`, kind: 'command', title: 'Setup proyek',
      detail: result.output ?? '', state: result.ok ? 'done' : 'error', textOffset: 0,
      info: { op: 'command', command: result.command },
    };
  }

  async function createGroup(
    conv: Conversation,
    targets: readonly WorktreeGroupTarget[],
    ensureIdle: (() => void) | null,
    { retargetFrom, carryChanges }: { retargetFrom?: string; carryChanges?: boolean },
  ) {
    const platform = getPlatform()!;
    const repo = getRepo();
    const preflight = await validateWorktreeGroupPreflight(platform, targets);
    if (!preflight.ok) {
      throw new Error(preflight.errors.map(err => err.reason).join(' '));
    }
    ensureIdle?.();
    const carry = carryChanges ?? Boolean(projectFor(conv)?.worktreeCarryChanges);
    const result = await createWorktreeGroup(platform, {
      projectId: conv.projectId || 'default',
      conversationId: conv.id,
      repos: preflight.repos,
      carryChanges: carry,
      onProgress: onGroupProgress,
      beforeEach: ensureIdle ?? undefined,
    });
    if (!result.ok) {
      conv.worktreeGroupFailure = result.failure;
      await repo.setSetting?.(`${WORKTREE_GROUP_FAILURE_PREFIX}${conv.id}`, result.failure).catch(() => {});
      store.notify();
      throw new Error(`Pembuatan grup worktree gagal di ${result.failure.failedFolderName}: ${result.failure.error}`);
    }
    const primary = result.members[0]!;
    if (retargetFrom !== undefined && retargetFrom !== primary.worktreePath) {
      if (!moveQueuedTasks) throw new Error('Antrean chat belum siap dipindahkan.');
      await moveQueuedTasks(conv.id, retargetFrom, primary.worktreePath);
      if (queuedInFolder(conv.id, retargetFrom).length) throw new Error('Sebagian tugas masih memakai folder lama.');
    }
    await repo.saveChatWorktreeGroup?.(conv.id, result.members);
    await repo.updateConversation(conv.id, {
      folderPath: primary.originPath,
      worktreePath: primary.worktreePath,
      worktreeBase: primary.baseHead,
      worktreeRepo: primary.repoRoot,
    }, { sourceBranch: primary.sourceBranch });
    await repo.setSetting?.(`${WORKTREE_GROUP_FAILURE_PREFIX}${conv.id}`, null).catch(() => {});
    conv.worktreeGroupFailure = null;
    conv.worktreeMissingMembers = [];
    conv.worktreeMissing = false;
    conv.worktreeSnapshot = false;
    if (typeof repo.getEffectiveChatLocations === 'function') {
      conv.scopeLocations = await repo.getEffectiveChatLocations(conv.id);
    }
    await leaveFolderSessions(conv);
    conv.worktree = primary.originPath === primary.repoRoot
      ? { path: primary.worktreePath, base: primary.baseHead, repo: primary.repoRoot }
      : { path: primary.worktreePath, base: primary.baseHead, repo: primary.repoRoot, origin: primary.originPath };
    conv.workdirMode = 'worktree';
    conv.selectedFolderIds = result.members.map(member => member.folderId);
    conv.cwd = primary.worktreePath;
    conv.additionalDirs = result.members.slice(1).map(member => member.worktreePath);
    if (result.setupResults.length) {
      const steps: AgentStep[] = result.setupResults.map(({ name, result: setupRes }) => ({
        id: `setup-${crypto.randomUUID()}`,
        kind: 'command',
        title: `Setup proyek (${name})`,
        detail: setupRes.output ?? '',
        state: setupRes.ok ? 'done' : 'error',
        textOffset: 0,
        info: { op: 'command', command: setupRes.command },
      }));
      conv.pendingSteps = [...(conv.pendingSteps ?? []), ...steps];
    }
    onWorkdirChange(conv);
    store.notify();
    await cleanup.enforceLimit({ protectId: conv.id }).catch(() => {});
    return { path: primary.worktreePath, base: primary.baseHead, repo: primary.repoRoot };
  }

  async function create(
    conv: Conversation,
    ensureIdle: (() => void) | null = null,
    { retargetFrom, carryChanges }: { retargetFrom?: string; carryChanges?: boolean } = {},
  ) {
    const platform = getPlatform();
    const repo = getRepo();
    const chats = getChats();
    const unavailable = 'Worktree hanya tersedia untuk folder Git saat riwayat tersimpan aktif.';
    if (!platform || !repo || !chats) throw new Error(unavailable);
    await ensureStoredConversation(store, chats, conv);
    const groupTargets = selectedGitTargetsFor(conv, projectFor(conv));
    // Explicit chat_folders rows need their working paths updated even if only one repo qualifies.
    if (conv.additionalDirs?.length && !groupTargets.length) throw new Error(unavailable);
    if (groupTargets.length && (conv.additionalDirs?.length || conv.scopeLocations?.length)) {
      return createGroup(conv, groupTargets, ensureIdle, { retargetFrom, carryChanges });
    }
    const carry = carryChanges ?? Boolean(projectFor(conv)?.worktreeCarryChanges);
    const setupCommand = projectFor(conv)?.setupCommand?.trim();
    // Not the cached `inspect`: the user may have committed since the folder was first inspected.
    const base = await startCommit(conv);
    if (!base) throw new Error(unavailable);
    const folderPath = conv.cwd || base.root;
    const branch = await runGit(platform, base.root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
    const sourceBranch = branch?.code === 0 ? branch.stdout.trim() || null : null;
    repoInfo.set(conv.cwd || '~', Promise.resolve(base));
    conv.gitBase = base;
    conv.gitBaseFor = conv.cwd || '~';
    ensureIdle?.();
    const worktree = await createWorktree(platform, { repo: base.root, base: base.head, conversationId: conv.id });
    await discardWorktreeSnapshot(platform, worktree).catch(() => {});
    let moved = false;
    let step: AgentStep | null = null;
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
      await repo.updateConversation(conv.id, {
        folderPath, worktreePath: worktree.path, worktreeBase: worktree.base, worktreeRepo: worktree.repo,
      }, { sourceBranch });
    } catch (error) {
      if (moved && retargetFrom !== undefined) await moveQueuedTasks?.(conv.id, worktree.path, retargetFrom).catch(() => {});
      // Discarding is safe only here: createWorktree made this folder in this same call (it refuses an
      // existing one), so it holds nothing but the copies and setup output made above. Never discard
      // this way once a chat has used the worktree.
      const removed = await removeWorktree(platform, worktree, { discardChanges: true }).catch(() => false);
      store.notify();
      if (removed) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(t('worktree.rollbackLeftover', { error: message, path: worktree.path }), { cause: error });
    }
    await leaveFolderSessions(conv);
    conv.worktree = folderPath === worktree.repo ? worktree : { ...worktree, origin: folderPath };
    conv.workdirMode = 'worktree';
    conv.cwd = worktree.path;
    if (step) conv.pendingSteps = [...(conv.pendingSteps ?? []), step];
    onWorkdirChange(conv);
    store.notify();
    await cleanup.enforceLimit({ protectId: conv.id }).catch(() => {});
    return worktree;
  }

  /** A draft chat in a Git folder with no running or background work can start in a new worktree. */
  function canStartInWorktree(conv: Conversation): boolean {
    return Boolean(getPlatform() && getRepo() && getChats() && conv.gitBase && !conv.worktree
      && !conv.messages.length && !conv.running
      && !backgroundWork.hasConversation(conv.id) && !backgroundWork.usesFolder(conv.cwd || '~'));
  }

  const IDLE_BUSY = 'Tunggu tugas dan subtugas latar belakang chat ini selesai sebelum memakai worktree baru.';

  /** Project default for carrying uncommitted changes into a new worktree. */
  function carriesByDefault(conv: Conversation): boolean {
    return Boolean(projectFor(conv)?.worktreeCarryChanges);
  }

  /**
   * Start a draft chat in a new detached worktree even when its folder is busy with another chat.
   * Queued messages bound to the old folder move with the chat before the queue runs again.
   */
  async function startInNewWorktree(
    conv: Conversation,
    options: { carryChanges?: boolean } = {},
  ): Promise<{ path: string; base: string; dirty: boolean; carried: boolean }> {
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
    const created = await create(conv, idle, { retargetFrom: oldCwd, carryChanges: dirty && carry });
    return { path: created.path, base: created.base, dirty, carried: dirty && carry };
  }

  /**
   * Move an ongoing chat into a new worktree right away (after the user confirmed).
   */
  async function moveToWorktree(
    conv: Conversation,
    options: { carryChanges?: boolean } = {},
  ): Promise<{ dirty: boolean; carried: boolean }> {
    if (conv.worktree) return { dirty: false, carried: false };
    if (busy(conv)) throw new Error(MOVE_BUSY);
    const dirty = await dirtyOrigin(conv);
    const carry = options.carryChanges ?? Boolean(projectFor(conv)?.worktreeCarryChanges);
    await create(conv, () => {
      if (busy(conv)) throw new Error(MOVE_BUSY);
    }, { carryChanges: dirty && carry });
    return { dirty, carried: dirty && carry };
  }

  function choose(conv: Conversation, mode: 'project' | 'worktree') {
    if (conv.messages.length || conv.worktree) return;
    conv.workdirMode = mode;
    store.notify();
  }

  /** A new chat that chose a worktree gets it right before its first message is queued. */
  async function prepare(conv: Conversation) {
    if (conv.workdirMode !== 'worktree' || conv.worktree || conv.messages.length) return null;
    const dirty = await dirtyOrigin(conv);
    const carry = carriesByDefault(conv);
    const created = await create(conv, null, { carryChanges: dirty && carry });
    return { path: created.path, base: created.base, dirty, carried: dirty && carry };
  }

  /** Flag a missing worktree folder and any snapshot so the queue waits for the user's recovery choice. */
  async function check(conv: Conversation): Promise<boolean> {
    const platform = getPlatform();
    const repo = getRepo();
    if (repo?.getSetting && conv.worktreeGroupFailure === undefined) {
      const savedFailure = await repo.getSetting(`${WORKTREE_GROUP_FAILURE_PREFIX}${conv.id}`, null).catch(() => null);
      if (savedFailure && typeof savedFailure === 'object') {
        conv.worktreeGroupFailure = savedFailure;
        store.notify();
      } else {
        conv.worktreeGroupFailure = null;
      }
    }
    if (!platform || !conv.worktree) {
      conv.worktreeMissing = false;
      conv.worktreeSnapshot = false;
      conv.worktreeMissingMembers = [];
      return true;
    }
    const groupMembers = worktreeGroupMembersFor(conv, projectFor(conv));
    if (groupMembers.length > 1) {
      const health = await checkWorktreeGroup(platform, groupMembers);
      const missing = health.filter(item => !item.exists);
      const hasMissing = missing.length > 0;
      const hasSnapshot = missing.some(item => item.hasSnapshot);
      const prevPaths = (conv.worktreeMissingMembers ?? []).map(m => m.worktreePath).join('|');
      const nextPaths = missing.map(m => m.worktreePath).join('|');
      if (conv.worktreeMissing !== hasMissing || Boolean(conv.worktreeSnapshot) !== hasSnapshot || prevPaths !== nextPaths) {
        conv.worktreeMissingMembers = missing;
        conv.worktreeMissing = hasMissing;
        conv.worktreeSnapshot = hasSnapshot;
        store.notify();
      }
      return !hasMissing;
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

  /** Reasons that block removal, in Indonesian. */
  async function blocks(conv: Conversation): Promise<string[]> {
    const platform = getPlatform();
    if (!platform || !conv.worktree) return [];
    const uncopied = await getRepo()?.countUncopiedArtifacts?.(conv.id, conv.worktree.path) ?? 0;
    const reasons = await removalBlocks(platform, conv.worktree, {
      running: activeInFolder(conv, conv.worktree.path), uncopiedArtifacts: uncopied,
    });
    return reasons.map(reason => REMOVAL_REASONS[reason]);
  }

  async function detach(conv: Conversation, origin: string = originPath(conv)) {
    const repo = getRepo();
    const groupMembers = worktreeGroupMembersFor(conv, projectFor(conv));
    const patch: Record<string, string | null> = { worktreePath: null, worktreeBase: null, worktreeRepo: null };
    patch.folderPath = origin;
    await repo?.updateConversation(conv.id, patch);
    if (groupMembers.length) {
      await repo?.clearChatWorktreeGroup?.(conv.id);
      if (typeof repo?.getEffectiveChatLocations === 'function') {
        conv.scopeLocations = await repo.getEffectiveChatLocations(conv.id);
      }
      conv.additionalDirs = groupMembers.slice(1).map(member => member.originPath);
    }
    await repo?.setSetting?.(`${WORKTREE_GROUP_FAILURE_PREFIX}${conv.id}`, null).catch(() => {});
    await leaveFolderSessions(conv);
    conv.worktree = null;
    conv.worktreeMissing = false;
    conv.worktreeSnapshot = false;
    conv.worktreeMissingMembers = [];
    conv.worktreeGroupFailure = null;
    conv.workdirMode = 'project';
    const paths = groupMembers.length ? groupMembers.map(member => member.originPath) : [origin];
    Object.assign(conv, workingDirectories(projectFor(conv)?.internalPath, paths));
    conv.gitBaseFor = undefined;
    conv.worktreeGitPaths = undefined;
    onWorkdirChange(conv);
    store.notify();
  }

  /** Ignored files that removal would destroy; the user must accept these names first. */
  async function ignoredFiles(conv: Conversation): Promise<string[]> {
    const platform = getPlatform();
    return platform && conv.worktree ? importantIgnoredFiles(platform, conv.worktree) : [];
  }

  /** Remove after the user confirmed and nothing blocks it. */
  async function remove(conv: Conversation, { acceptedIgnored = [] }: { acceptedIgnored?: string[] } = {}): Promise<string[]> {
    const reasons = await blocks(conv);
    if (reasons.length) return reasons;
    const platform = getPlatform();
    const wt = conv.worktree;
    if (!platform || !wt) return [];
    // Final ownership check immediately before the destructive command: a subtask may have
    // started or finished while the dialog was open or while Git checks were running.
    if (activeInFolder(conv, wt.path)) return [REMOVAL_REASONS.running];
    gitBaseReset(conv);
    let refusal = '';
    const removed = await removeWorktree(platform, wt, {
      beforeRemove: async () => {
        const unseen = (await importantIgnoredFiles(platform, wt)).some(name => !acceptedIgnored.includes(name));
        refusal = unseen ? t('worktree.ignoredChanged') : '';
        // Ownership is checked last, closest to the destructive command.
        if (activeInFolder(conv, wt.path)) refusal = REMOVAL_REASONS.running;
        return refusal;
      },
    });
    if (removed === false) return [refusal];
    await discardWorktreeSnapshot(platform, wt).catch(() => {});
    await detach(conv);
    return [];
  }

  /** Queued work still bound to the missing worktree folder. */
  function queuedInWorktree(conv: Conversation) {
    const path = conv.worktree?.path;
    return path ? queuedInFolder(conv.id, path) : [];
  }

  /** Recover a single missing worktree group member without touching any other member. */
  async function recoverMember(conv: Conversation, worktreePath: string): Promise<void> {
    const platform = getPlatform();
    if (!platform) return;
    const member = worktreeGroupMembersFor(conv, projectFor(conv)).find(item => item.worktreePath === worktreePath);
    if (!member) return;
    await recoverWorktreeGroupMember(platform, member);
    await check(conv);
    onWorkdirChange(conv);
    store.notify();
  }

  /** Retry creating a worktree group after a partial failure (including after app restart). */
  async function retryGroupSetup(conv: Conversation): Promise<void> {
    const targets = selectedGitTargetsFor(conv, projectFor(conv));
    if (!targets.length) {
      await dismissGroupFailure(conv);
      return;
    }
    await create(conv, null, {});
  }

  /** Clear a persisted group setup failure and return the chat to project folders. */
  async function dismissGroupFailure(conv: Conversation): Promise<void> {
    await getRepo()?.setSetting?.(`${WORKTREE_GROUP_FAILURE_PREFIX}${conv.id}`, null).catch(() => {});
    conv.worktreeGroupFailure = null;
    conv.workdirMode = 'project';
    store.notify();
  }

  /**
   * Recover a missing worktree: recreate it, or return to the origin after an explicit decision
   * for queued tasks still bound to the old worktree folder.
   */
  async function recover(conv: Conversation, choice: 'recreate' | 'project', options: { queued?: 'move' | 'cancel' } = {}) {
    const platform = getPlatform();
    if (!platform || !conv.worktree) return;
    if (choice === 'recreate') {
      const groupMembers = worktreeGroupMembersFor(conv, projectFor(conv));
      if (groupMembers.length > 1) {
        const missingPaths = new Set((conv.worktreeMissingMembers ?? []).map(item => item.worktreePath));
        for (const member of groupMembers) {
          if (missingPaths.size > 0 && !missingPaths.has(member.worktreePath)) continue;
          await recoverWorktreeGroupMember(platform, member);
        }
        conv.worktreeMissingMembers = [];
        conv.worktreeMissing = false;
        conv.worktreeSnapshot = false;
        onWorkdirChange(conv);
        store.notify();
        await cleanup.enforceLimit({ protectId: conv.id }).catch(() => {});
        return;
      }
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
        await moveQueuedTasks(conv.id, oldPath, workingDirectories(projectFor(conv)?.internalPath, [origin]).cwd);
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

  /** After leaving a worktree the original folder is inspected again. */
  function gitBaseReset(conv: Conversation) {
    conv.gitBaseFor = undefined;
  }

  return {
    inspect, startCommit, choose, prepare, moveToWorktree, startInNewWorktree, canStartInWorktree,
    carriesByDefault, dirtyOrigin, busy, check, blocks, ignoredFiles, remove, recover, recoverMember,
    retryGroupSetup, dismissGroupFailure, queuedInWorktree, originPath,
    cleanupAfterTurn: cleanup.cleanupAfterTurn, cleanupArchived: cleanup.cleanupArchived,
    enforceLimit: cleanup.enforceLimit,
  };
}
