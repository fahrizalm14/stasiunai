// Per-conversation Git worktrees under ~/.stasiunai/worktrees (detached HEAD, never pushes or force-removes).

import { gitError, runGit } from './git.js';
import { isInsidePath, normalizeAbsolutePath } from './scoped-files.js';
export {
  discardWorktreeSnapshot, readWorktreeSnapshot, restoreWorktree, snapshotWorktree, WORKTREE_SNAPSHOT_DIR,
} from './worktree-snapshot.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/**
 * @typedef {{path: string, base: string, repo: string}} Worktree
 * @typedef {'running'|'dirty'|'unique-commits'|'artifacts'} RemovalBlock
 */

export const WORKTREE_DIR = '.stasiunai/worktrees';
const SHA = /^[0-9a-f]{40,64}$/;

export const REMOVAL_REASONS = {
  running: 'Masih ada tugas yang memakai worktree ini.',
  dirty: 'Worktree punya perubahan lokal yang belum masuk commit.',
  'unique-commits': 'Worktree punya commit yang belum dirujuk branch atau tag lain.',
  artifacts: 'Ada artefak di worktree yang belum disalin ke penyimpanan riwayat.',
};

/** @param {Platform} platform @param {string} cwd */
async function absolute(platform, cwd) {
  const home = !cwd || cwd === '~' || cwd.startsWith('~/') ? await platform.fs.home() : '';
  const path = !cwd || cwd === '~' ? home : cwd.startsWith('~/') ? `${home}/${cwd.slice(2)}` : cwd;
  const abs = normalizeAbsolutePath(path);
  if (!abs) throw new Error('Folder kerja harus berupa path absolut.');
  return abs;
}

/**
 * Repository root and current commit of a folder, or null when it is not a Git work tree with commits.
 * @param {Platform} platform @param {string} cwd
 * @returns {Promise<{root: string, head: string, label: string} | null>}
 */
export async function inspectRepo(platform, cwd) {
  const abs = await absolute(platform, cwd);
  const root = await runGit(platform, abs, ['rev-parse', '--show-toplevel']);
  if (root.code !== 0) return null;
  const head = await runGit(platform, abs, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.code !== 0) return null;
  const label = await runGit(platform, abs, ['log', '-1', '--format=%h %s', 'HEAD']);
  return {
    root: root.stdout.trim(), head: head.stdout.trim(),
    label: label.code === 0 ? label.stdout.trim().slice(0, 120) : head.stdout.trim().slice(0, 7),
  };
}

/** @param {string} conversationId @param {string} root */
export function worktreeName(conversationId, root) {
  const repo = (root.split('/').filter(Boolean).pop() || 'repo').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
  const id = conversationId.replace(/[^a-zA-Z0-9-]+/g, '').slice(0, 12) || 'chat';
  return `${repo.slice(0, 60) || 'repo'}-${id}`;
}

/**
 * Create a detached worktree for one conversation.
 * @param {Platform} platform
 * @param {{repo: string, base: string, conversationId: string}} input
 * @returns {Promise<Worktree>}
 */
export async function createWorktree(platform, { repo, base, conversationId }) {
  if (!SHA.test(base)) throw new Error('Commit dasar worktree tidak valid.');
  const home = await platform.fs.home();
  const dir = `${home}/${WORKTREE_DIR}`;
  await platform.fs.mkdirp(dir);
  const path = `${dir}/${worktreeName(conversationId, repo)}`;
  if (await platform.fs.exists(path)) throw new Error('Folder worktree untuk chat ini sudah ada.');
  const result = await runGit(platform, repo, ['worktree', 'add', '--detach', '--', path, base]);
  if (result.code !== 0) throw gitError(result, 'worktree add');
  return { path, base, repo };
}

/** @param {Platform} platform @param {Worktree} worktree */
export async function worktreeExists(platform, worktree) {
  return Boolean(worktree?.path) && platform.fs.exists(worktree.path).catch(() => false);
}

/**
 * Reasons that block deleting a worktree. Running tasks and uncopied artifacts come from the caller.
 * @param {Platform} platform @param {Worktree} worktree
 * @param {{running?: boolean, uncopiedArtifacts?: number}} [context]
 * @returns {Promise<RemovalBlock[]>}
 */
export async function removalBlocks(platform, worktree, { running = false, uncopiedArtifacts = 0 } = {}) {
  /** @type {RemovalBlock[]} */
  const reasons = [];
  if (running) reasons.push('running');
  if (await worktreeExists(platform, worktree)) {
    const status = await runGit(platform, worktree.path, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (status.code !== 0) throw gitError(status, 'status');
    if (status.stdout) reasons.push('dirty');
    const head = await runGit(platform, worktree.path, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const sha = head.stdout.trim();
    if (head.code === 0 && sha !== worktree.base) {
      // A commit made in this detached worktree survives only if some ref still reaches it.
      const refs = await runGit(platform, worktree.repo, ['for-each-ref', '--count=1', '--contains', sha, '--format=%(refname)']);
      if (refs.code !== 0) throw gitError(refs, 'for-each-ref');
      if (!refs.stdout.trim()) reasons.push('unique-commits');
    }
  }
  if (uncopiedArtifacts > 0) reasons.push('artifacts');
  return reasons;
}

/**
 * Remove a worktree that passed removalBlocks. git refuses dirty trees because --force is never used;
 * callers that already saved a snapshot can opt into cleaning the worktree copy first.
 * An optional final guard runs immediately before Git mutates anything and returns a blocking reason.
 * @param {Platform} platform @param {Worktree} worktree
 * @param {{beforeRemove?: () => string | null | Promise<string | null>, discardChanges?: boolean}} [options]
 */
export async function removeWorktree(platform, worktree, options = {}) {
  const home = await platform.fs.home();
  if (!isInsidePath(`${home}/${WORKTREE_DIR}`, worktree.path) || worktree.path === `${home}/${WORKTREE_DIR}`) {
    throw new Error('Hanya worktree StasiunAI yang dapat dihapus dari aplikasi.');
  }
  if (options.beforeRemove && await options.beforeRemove()) return false;
  if (await worktreeExists(platform, worktree)) {
    if (options.discardChanges) {
      const reset = await runGit(platform, worktree.path, ['reset', '--hard', '--quiet', 'HEAD']);
      if (reset.code !== 0) throw gitError(reset, 'reset');
      const clean = await runGit(platform, worktree.path, ['clean', '-ffd', '--quiet']);
      if (clean.code !== 0) throw gitError(clean, 'clean');
    }
    const result = await runGit(platform, worktree.repo, ['worktree', 'remove', '--', worktree.path]);
    if (result.code !== 0) throw gitError(result, 'worktree remove');
  }
  await runGit(platform, worktree.repo, ['worktree', 'prune']);
  return true;
}
