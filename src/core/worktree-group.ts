// Multi-repository detached-HEAD worktree groups under ~/.stasiunai/worktrees/<project-id>/<chat-id>/<folder-id>/.
// Reuses core worktree, include, setup, snapshot, and return helpers so single-repo guarantees apply per member.

import type { Platform } from '../platform/contract.js';
import { gitError, runGit } from './git.js';
import { normalizeAbsolutePath } from './scoped-files.js';
import {
  WORKTREE_DIR,
  removalBlocks,
  removeWorktree,
  worktreeExists,
  type Worktree,
} from './worktree.js';
import { carryUncommitted, copyWorktreeIncludes } from './worktree-include.js';
import { importantIgnoredFiles } from './worktree-ignored.js';
import { handoffToProject, inspectHandoff } from './worktree-return.js';
import { runSetupCommand, type SetupCommandResult } from './worktree-setup.js';
import {
  discardWorktreeSnapshot,
  readWorktreeSnapshot,
  restoreWorktree,
  snapshotWorktree,
} from './worktree-snapshot.js';

const SHA = /^[0-9a-f]{40,64}$/;

export interface WorktreeGroupTarget {
  folderId: string;
  name: string;
  path: string;
  /** Optional branch or ref to branch the detached worktree from (never runs git checkout in origin). */
  baseBranch?: string | null;
  /** Per-repo setup command. Callers must NOT copy the primary repo's setup command to other repos. */
  setupCommand?: string | null;
  /** Per-repo override for carrying uncommitted changes; defaults to group-level carryChanges. */
  carryChanges?: boolean;
}

export interface ValidatedGroupRepo {
  folderId: string;
  name: string;
  originPath: string;
  repoRoot: string;
  baseHead: string;
  sourceBranch: string | null;
  setupCommand: string | null;
  carryChanges?: boolean;
}

export interface PreflightError {
  folderId: string;
  name: string;
  path: string;
  reason: string;
}

export type PreflightResult =
  | { ok: true; repos: ValidatedGroupRepo[] }
  | { ok: false; errors: PreflightError[] };

export interface WorktreeGroupMember {
  folderId: string;
  name: string;
  originPath: string;
  repoRoot: string;
  worktreePath: string;
  baseHead: string;
  sourceBranch: string | null;
  snapshotRef?: string | null;
}

export type WorktreeGroupPhase = 'creating' | 'include' | 'carry' | 'setup' | 'done' | 'failed';

export interface WorktreeGroupProgress {
  folderId: string;
  name: string;
  phase: WorktreeGroupPhase;
  error?: string;
}

export interface WorktreeGroupMemberOutcome {
  folderId: string;
  name: string;
  originPath: string;
  worktreePath: string;
  baseHead: string;
  sourceBranch: string | null;
  status: 'clean-removed' | 'preserved' | 'failed' | 'pending';
  error?: string;
}

export interface WorktreeGroupFailureState {
  conversationId: string;
  projectId: string;
  failedFolderId: string;
  failedFolderName: string;
  error: string;
  createdAt: number;
  members: WorktreeGroupMemberOutcome[];
}

export interface WorktreeGroupCreateResult {
  ok: true;
  groupDir: string;
  members: WorktreeGroupMember[];
  setupResults: Array<{ folderId: string; name: string; result: SetupCommandResult }>;
}

export interface WorktreeGroupCreateFailure {
  ok: false;
  groupDir: string;
  failure: WorktreeGroupFailureState;
}

export interface WorktreeGroupMemberHealth {
  folderId: string;
  name: string;
  originPath: string;
  worktreePath: string;
  baseHead: string;
  exists: boolean;
  hasSnapshot: boolean;
}

export interface GroupHandoffCandidate {
  folderId: string;
  name: string;
  originPath: string;
  worktreePath: string;
  baseHead: string;
  hasChanges: boolean;
  conflict: string | null;
}

export interface GroupHandoffResult {
  folderId: string;
  name: string;
  originPath: string;
  ok: boolean;
  applied: boolean;
  copied: number;
  error?: string;
}

export interface GroupCleanupMemberResult {
  folderId: string;
  worktreePath: string;
  removed: boolean;
  snapshot: boolean;
  retainedReason?: string;
}

/** Deterministic FNV-1a short hash so sanitized IDs never collide. */
function shortHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Safe single path segment derived from an ID, preserving uniqueness across arbitrary characters. */
export function safeSegment(id: string, fallback = 'item'): string {
  const raw = String(id ?? '').trim();
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 48);
  if (clean && clean === raw && !clean.includes('..')) return clean;
  return `${clean || fallback}-${shortHash(raw || fallback)}`;
}

/** Group directory containing only this chat's worktrees: ~/.stasiunai/worktrees/<project-id>/<chat-id>. */
export function worktreeGroupDir(home: string, projectId: string, conversationId: string): string {
  const normalizedHome = normalizeAbsolutePath(home);
  if (!normalizedHome) throw new Error('Folder rumah tidak valid.');
  return `${normalizedHome}/${WORKTREE_DIR}/${safeSegment(projectId, 'project')}/${safeSegment(conversationId, 'chat')}`;
}

/** Member worktree path: ~/.stasiunai/worktrees/<project-id>/<chat-id>/<folder-id>. */
export function worktreeGroupMemberPath(
  home: string,
  projectId: string,
  conversationId: string,
  folderId: string,
): string {
  return `${worktreeGroupDir(home, projectId, conversationId)}/${safeSegment(folderId, 'folder')}`;
}

async function resolveAbsolute(platform: Platform, cwd: string): Promise<string> {
  const home = !cwd || cwd === '~' || cwd.startsWith('~/') ? await platform.fs.home() : '';
  const path = !cwd || cwd === '~' ? home : cwd.startsWith('~/') ? `${home}/${cwd.slice(2)}` : cwd;
  const abs = normalizeAbsolutePath(path);
  if (!abs) throw new Error('Folder kerja harus berupa path absolut.');
  return abs;
}

/**
 * Validate all selected repos, their base branches (which may differ per repo), and commit SHAs
 * BEFORE creating any worktree. Never runs `git checkout` in the origin folder.
 */
export async function validateWorktreeGroupPreflight(
  platform: Platform,
  targets: readonly WorktreeGroupTarget[],
): Promise<PreflightResult> {
  if (!targets.length) {
    return { ok: false, errors: [{ folderId: '', name: '', path: '', reason: 'Pilih minimal satu repo Git untuk worktree.' }] };
  }
  const repos: ValidatedGroupRepo[] = [];
  const errors: PreflightError[] = [];

  for (const target of targets) {
    const label = target.name || target.path || target.folderId;
    let abs: string;
    try {
      abs = await resolveAbsolute(platform, target.path);
    } catch {
      errors.push({ folderId: target.folderId, name: label, path: target.path, reason: `Path folder "${label}" tidak valid.` });
      continue;
    }
    if (!await platform.fs.exists(abs).catch(() => false)) {
      errors.push({ folderId: target.folderId, name: label, path: abs, reason: `Folder "${label}" tidak ditemukan.` });
      continue;
    }
    const rootRes = await runGit(platform, abs, ['rev-parse', '--show-toplevel']);
    if (rootRes.code !== 0 || !rootRes.stdout.trim()) {
      errors.push({ folderId: target.folderId, name: label, path: abs, reason: `Folder "${label}" bukan repositori Git.` });
      continue;
    }
    const repoRoot = rootRes.stdout.trim();

    const requestedBranch = target.baseBranch?.trim() || null;
    let baseHead = '';
    let sourceBranch: string | null = null;

    if (requestedBranch) {
      if (requestedBranch.startsWith('-') || /[\0\r\n]/.test(requestedBranch)) {
        errors.push({ folderId: target.folderId, name: label, path: abs, reason: `Branch dasar "${requestedBranch}" pada repo "${label}" tidak valid.` });
        continue;
      }
      // Resolve commit SHA purely by ref lookup — never runs `git checkout` in origin.
      const candidates = [`refs/heads/${requestedBranch}^{commit}`, `refs/remotes/origin/${requestedBranch}^{commit}`, `${requestedBranch}^{commit}`];
      for (const ref of candidates) {
        const res = await runGit(platform, repoRoot, ['rev-parse', '--verify', '--quiet', ref]);
        if (res.code === 0 && SHA.test(res.stdout.trim())) {
          baseHead = res.stdout.trim();
          sourceBranch = requestedBranch;
          break;
        }
      }
      if (!baseHead) {
        errors.push({
          folderId: target.folderId,
          name: label,
          path: abs,
          reason: `Branch dasar "${requestedBranch}" tidak ditemukan atau belum memiliki commit di repo "${label}".`,
        });
        continue;
      }
    } else {
      const headRes = await runGit(platform, repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      if (headRes.code !== 0 || !SHA.test(headRes.stdout.trim())) {
        errors.push({
          folderId: target.folderId,
          name: label,
          path: abs,
          reason: `Repo "${label}" belum memiliki commit, sehingga tidak bisa dibuatkan worktree.`,
        });
        continue;
      }
      baseHead = headRes.stdout.trim();
      const branchRes = await runGit(platform, repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
      sourceBranch = branchRes?.code === 0 ? branchRes.stdout.trim() || null : null;
    }

    repos.push({
      folderId: target.folderId,
      name: label,
      originPath: abs,
      repoRoot,
      baseHead,
      sourceBranch,
      setupCommand: target.setupCommand?.trim() || null,
      carryChanges: target.carryChanges,
    });
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, repos };
}

/**
 * Determine whether a newly created worktree is completely clean (no dirty files, no unique commits,
 * no carried/included/setup side-effects).
 */
async function isNewlyCreatedClean(platform: Platform, wt: Worktree, hadSideEffects: boolean): Promise<boolean> {
  if (hadSideEffects) return false;
  try {
    const blocks = await removalBlocks(platform, wt);
    return blocks.length === 0;
  } catch {
    return false;
  }
}

/**
 * Create a detached-HEAD worktree group for all validated repos.
 * Applies `.worktreeinclude`, carry-changes, and repo-specific setup per repo.
 * On partial failure, removes ONLY clean worktrees created in this attempt, preserves dirty/setup
 * worktrees, and returns a persistable failure state for post-restart recovery.
 */
export async function createWorktreeGroup(
  platform: Platform,
  input: {
    projectId: string;
    conversationId: string;
    repos: readonly ValidatedGroupRepo[];
    carryChanges?: boolean;
    onProgress?: (event: WorktreeGroupProgress) => void;
    beforeEach?: () => void;
  },
): Promise<WorktreeGroupCreateResult | WorktreeGroupCreateFailure> {
  const { projectId, conversationId, repos, carryChanges = false, onProgress, beforeEach } = input;
  const home = await platform.fs.home();
  const groupDir = worktreeGroupDir(home, projectId, conversationId);
  await platform.fs.mkdirp(groupDir);

  const created: Array<{ member: WorktreeGroupMember; hadSideEffects: boolean; newlyCreated: boolean }> = [];
  const setupResults: Array<{ folderId: string; name: string; result: SetupCommandResult }> = [];

  for (let i = 0; i < repos.length; i += 1) {
    const repo = repos[i]!;
    const worktreePath = worktreeGroupMemberPath(home, projectId, conversationId, repo.folderId);
    const member: WorktreeGroupMember = {
      folderId: repo.folderId,
      name: repo.name,
      originPath: repo.originPath,
      repoRoot: repo.repoRoot,
      worktreePath,
      baseHead: repo.baseHead,
      sourceBranch: repo.sourceBranch,
    };
    const wt: Worktree = { path: worktreePath, base: repo.baseHead, repo: repo.repoRoot };
    let newlyCreated = false;
    let hadSideEffects = false;

    try {
      beforeEach?.();
      onProgress?.({ folderId: repo.folderId, name: repo.name, phase: 'creating' });

      // On retry after partial failure, reuse an already-preserved worktree for this member.
      if (!await platform.fs.exists(worktreePath)) {
        const add = await runGit(platform, repo.repoRoot, ['worktree', 'add', '--detach', '--', worktreePath, repo.baseHead]);
        if (add.code !== 0) throw gitError(add, 'worktree add');
        newlyCreated = true;
        await discardWorktreeSnapshot(platform, wt).catch(() => {});
      } else {
        hadSideEffects = true;
      }

      created.push({ member, hadSideEffects, newlyCreated });
      const tracked = created[created.length - 1]!;

      onProgress?.({ folderId: repo.folderId, name: repo.name, phase: 'include' });
      const inc = await copyWorktreeIncludes(platform, { repo: repo.repoRoot, worktree: worktreePath });
      if (inc.copied > 0) tracked.hadSideEffects = true;

      const shouldCarry = repo.carryChanges ?? carryChanges;
      if (shouldCarry) {
        onProgress?.({ folderId: repo.folderId, name: repo.name, phase: 'carry' });
        const carried = await carryUncommitted(platform, { repo: repo.repoRoot, worktree: worktreePath });
        if (carried.applied || carried.copied > 0) tracked.hadSideEffects = true;
      }

      if (repo.setupCommand) {
        onProgress?.({ folderId: repo.folderId, name: repo.name, phase: 'setup' });
        const res = await runSetupCommand(platform, { cwd: worktreePath, command: repo.setupCommand });
        tracked.hadSideEffects = true;
        setupResults.push({ folderId: repo.folderId, name: repo.name, result: res });
        if (!res.ok) {
          throw new Error(res.output || `Perintah setup gagal di repo "${repo.name}" (kode ${res.code ?? 'error'}).`);
        }
      }

      onProgress?.({ folderId: repo.folderId, name: repo.name, phase: 'done' });
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err);
      onProgress?.({ folderId: repo.folderId, name: repo.name, phase: 'failed', error: errorText });

      // Rollback: remove ONLY clean worktrees newly created in THIS attempt; preserve dirty/setup outputs.
      const outcomes: WorktreeGroupMemberOutcome[] = [];
      for (const item of created) {
        const itemWt: Worktree = { path: item.member.worktreePath, base: item.member.baseHead, repo: item.member.repoRoot };
        const isCurrent = item.member.folderId === repo.folderId;
        if (item.newlyCreated && await isNewlyCreatedClean(platform, itemWt, item.hadSideEffects)) {
          const removed = await removeWorktree(platform, itemWt).catch(() => false);
          outcomes.push({
            folderId: item.member.folderId,
            name: item.member.name,
            originPath: item.member.originPath,
            worktreePath: item.member.worktreePath,
            baseHead: item.member.baseHead,
            sourceBranch: item.member.sourceBranch,
            status: removed ? (isCurrent ? 'failed' : 'clean-removed') : 'preserved',
            ...(isCurrent ? { error: errorText } : {}),
          });
        } else {
          outcomes.push({
            folderId: item.member.folderId,
            name: item.member.name,
            originPath: item.member.originPath,
            worktreePath: item.member.worktreePath,
            baseHead: item.member.baseHead,
            sourceBranch: item.member.sourceBranch,
            status: 'preserved',
            ...(isCurrent ? { error: errorText } : {}),
          });
        }
      }
      // Record the failed repo if it failed before being pushed to `created`.
      if (!created.some(item => item.member.folderId === repo.folderId)) {
        outcomes.push({
          folderId: repo.folderId,
          name: repo.name,
          originPath: repo.originPath,
          worktreePath,
          baseHead: repo.baseHead,
          sourceBranch: repo.sourceBranch,
          status: 'failed',
          error: errorText,
        });
      }
      // Record remaining unstarted repos as pending.
      for (let j = i + 1; j < repos.length; j += 1) {
        const next = repos[j]!;
        outcomes.push({
          folderId: next.folderId,
          name: next.name,
          originPath: next.originPath,
          worktreePath: worktreeGroupMemberPath(home, projectId, conversationId, next.folderId),
          baseHead: next.baseHead,
          sourceBranch: next.sourceBranch,
          status: 'pending',
        });
      }

      return {
        ok: false,
        groupDir,
        failure: {
          conversationId,
          projectId,
          failedFolderId: repo.folderId,
          failedFolderName: repo.name,
          error: errorText,
          createdAt: Date.now(),
          members: outcomes,
        },
      };
    }
  }

  return {
    ok: true,
    groupDir,
    members: created.map(item => item.member),
    setupResults,
  };
}

/** Check existence and snapshot availability for each member independently. */
export async function checkWorktreeGroup(
  platform: Platform,
  members: readonly WorktreeGroupMember[],
): Promise<WorktreeGroupMemberHealth[]> {
  return Promise.all(members.map(async member => {
    const wt: Worktree = { path: member.worktreePath, base: member.baseHead, repo: member.repoRoot || member.originPath };
    const exists = await worktreeExists(platform, wt);
    const hasSnapshot = !exists && Boolean(await readWorktreeSnapshot(platform, wt).catch(() => null));
    return {
      folderId: member.folderId,
      name: member.name,
      originPath: member.originPath,
      worktreePath: member.worktreePath,
      baseHead: member.baseHead,
      exists,
      hasSnapshot,
    };
  }));
}

/**
 * Recover a single missing worktree member (from snapshot if present, otherwise from baseHead)
 * without touching or overwriting any other member in the group.
 */
export async function recoverWorktreeGroupMember(
  platform: Platform,
  member: WorktreeGroupMember,
): Promise<Worktree> {
  const wt: Worktree = { path: member.worktreePath, base: member.baseHead, repo: member.repoRoot || member.originPath };
  const parentDir = member.worktreePath.slice(0, member.worktreePath.lastIndexOf('/'));
  if (parentDir) await platform.fs.mkdirp(parentDir);
  return restoreWorktree(platform, wt);
}

/** Inspect each worktree member for handoff changes and conflicts without mutating origin folders. */
export async function inspectGroupHandoff(
  platform: Platform,
  members: readonly WorktreeGroupMember[],
): Promise<GroupHandoffCandidate[]> {
  return Promise.all(members.map(async member => {
    const info = await inspectHandoff(platform, {
      path: member.worktreePath,
      repo: member.originPath,
      base: member.baseHead,
    });
    return {
      folderId: member.folderId,
      name: member.name,
      originPath: member.originPath,
      worktreePath: member.worktreePath,
      baseHead: member.baseHead,
      hasChanges: info.hasChanges,
      conflict: info.conflict,
    };
  }));
}

/**
 * Handoff selected worktree members back to their respective origin repositories.
 * Never overwrites user changes on conflict (handoffToProject checks before applying).
 */
export async function handoffWorktreeGroup(
  platform: Platform,
  members: readonly WorktreeGroupMember[],
  selectedFolderIds: readonly string[],
): Promise<GroupHandoffResult[]> {
  const selected = new Set(selectedFolderIds);
  const results: GroupHandoffResult[] = [];
  for (const member of members) {
    if (!selected.has(member.folderId)) continue;
    try {
      const res = await handoffToProject(platform, {
        path: member.worktreePath,
        repo: member.originPath,
        base: member.baseHead,
      });
      results.push({
        folderId: member.folderId,
        name: member.name,
        originPath: member.originPath,
        ok: true,
        applied: res.applied,
        copied: res.copied,
      });
    } catch (error) {
      results.push({
        folderId: member.folderId,
        name: member.name,
        originPath: member.originPath,
        ok: false,
        applied: false,
        copied: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

/**
 * Archive/cleanup all members of a worktree group:
 * - Never cleans up if `isActive` returns true for the chat or any member path.
 * - Inspects every repo (commits, tracked/untracked files, uncopied artifacts, important ignored files).
 * - Verifies required snapshot succeeds BEFORE removing each member; if snapshot fails, retains that member.
 */
export async function cleanupWorktreeGroup(
  platform: Platform,
  input: {
    members: readonly WorktreeGroupMember[];
    isActive: (memberPath: string) => boolean;
    countUncopiedArtifacts?: (memberPath: string) => Promise<number>;
    snapshotMember?: (wt: Worktree) => Promise<unknown>;
  },
): Promise<GroupCleanupMemberResult[]> {
  const { members, isActive, countUncopiedArtifacts, snapshotMember = (wt) => snapshotWorktree(platform, wt) } = input;
  // Never clean up a group belonging to an active chat.
  if (members.some(member => isActive(member.worktreePath))) {
    return members.map(member => ({
      folderId: member.folderId,
      worktreePath: member.worktreePath,
      removed: false,
      snapshot: false,
      retainedReason: 'active',
    }));
  }

  const results: GroupCleanupMemberResult[] = [];
  for (const member of members) {
    const wt: Worktree = { path: member.worktreePath, base: member.baseHead, repo: member.repoRoot || member.originPath };
    if (!await worktreeExists(platform, wt)) {
      results.push({ folderId: member.folderId, worktreePath: member.worktreePath, removed: false, snapshot: false, retainedReason: 'missing' });
      continue;
    }
    try {
      const ignored = await importantIgnoredFiles(platform, wt);
      if (ignored.length) {
        results.push({ folderId: member.folderId, worktreePath: member.worktreePath, removed: false, snapshot: false, retainedReason: 'ignored-files' });
        continue;
      }
    } catch {
      results.push({ folderId: member.folderId, worktreePath: member.worktreePath, removed: false, snapshot: false, retainedReason: 'ignored-check-failed' });
      continue;
    }

    let changed = true;
    try {
      const uncopied = (await countUncopiedArtifacts?.(member.worktreePath)) ?? 0;
      const blocks = await removalBlocks(platform, wt, { uncopiedArtifacts: uncopied });
      changed = blocks.length > 0;
    } catch {
      results.push({ folderId: member.folderId, worktreePath: member.worktreePath, removed: false, snapshot: false, retainedReason: 'status-check-failed' });
      continue;
    }

    let snapshotOk = false;
    if (changed) {
      try {
        await snapshotMember(wt);
        const verified = await readWorktreeSnapshot(platform, wt).catch(() => null);
        if (!verified) throw new Error('Snapshot tidak terverifikasi.');
        snapshotOk = true;
      } catch {
        // Snapshot failed — keep this member worktree untouched!
        results.push({ folderId: member.folderId, worktreePath: member.worktreePath, removed: false, snapshot: false, retainedReason: 'snapshot-failed' });
        continue;
      }
    }

    let removed = false;
    try {
      removed = await removeWorktree(platform, wt, {
        discardChanges: changed,
        beforeRemove: () => (isActive(member.worktreePath) ? 'active' : null),
      });
    } catch {
      removed = false;
    }

    if (!removed && snapshotOk) {
      await restoreWorktree(platform, wt).catch(() => {});
    }
    results.push({
      folderId: member.folderId,
      worktreePath: member.worktreePath,
      removed,
      snapshot: removed && snapshotOk,
      ...(removed ? {} : { retainedReason: 'remove-failed' }),
    });
  }
  return results;
}
