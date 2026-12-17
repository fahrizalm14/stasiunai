// Worktree snapshots under ~/.stasiunai/worktree-snapshots: capture the full working state
// before automatic cleanup and restore it into a fresh worktree. Git stores the objects;
// only paths, commit ids, and timestamps are written as JSON metadata.

import { gitError, runGit } from './git.js';
import { isInsidePath, normalizeAbsolutePath } from './scoped-files.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {import('./worktree.js').Worktree} Worktree */
/** @typedef {{version: number, path: string, repo: string, base: string, head: string,
 *   snapshot: string, ref: string, createdAt: number}} WorktreeSnapshotMeta */

export const WORKTREE_SNAPSHOT_DIR = '.stasiunai/worktree-snapshots';
const BUNDLE_REF = 'refs/stasiunai/worktree-snapshot';
const SHA = /^[0-9a-f]{40,64}$/;
const SNAPSHOT_REF = /^refs\/stasiunai\/worktree-snapshot-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GIT_BIN = '/usr/bin/git';
const GIT_OPTIONS = ['--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

/** Stable short hash so snapshot folders never collide across repositories. @param {string} value */
function shortHash(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** @param {Worktree} worktree */
function snapshotKey(worktree) {
  const base = (worktree.path.split('/').filter(Boolean).pop() || 'worktree').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${base.slice(0, 80)}-${shortHash(worktree.path)}`;
}

/** @param {Platform} platform */
async function snapshotRoot(platform) {
  const home = normalizeAbsolutePath(await platform.fs.home());
  if (!home) throw new Error('Folder rumah tidak valid.');
  return `${home}/${WORKTREE_SNAPSHOT_DIR}`;
}

/** @param {Platform} platform @param {Worktree} worktree */
async function snapshotDirectory(platform, worktree) {
  return `${await snapshotRoot(platform)}/${snapshotKey(worktree)}`;
}

/** @param {Platform} platform @param {string} path */
async function removeFile(platform, path) {
  if (!await platform.fs.exists(path).catch(() => false)) return;
  if (platform.kind === 'fake') {
    await platform.fs.trash(path).catch(() => {});
    return;
  }
  await platform.proc.run('/bin/rm', ['-f', '--', path]).catch(() => {});
}

/** @param {Platform} platform @param {string} path @param {string} root */
async function removeTree(platform, path, root) {
  if (!isInsidePath(root, path)) throw new Error('Path snapshot worktree tidak valid.');
  if (!await platform.fs.exists(path).catch(() => false)) return;
  if (platform.kind === 'fake') {
    await platform.fs.trash(path);
    return;
  }
  const result = await platform.proc.run('/bin/rm', ['-rf', '--', path]);
  if (result.code !== 0) throw new Error('Snapshot worktree gagal dihapus.');
}

/**
 * Run Git with one extra environment variable without exposing a shell.
 * /usr/bin/env keeps the inherited environment on desktop and test hosts.
 * @param {Platform} platform @param {string} cwd @param {string} name @param {string} value @param {string[]} args
 */
function runGitWithEnv(platform, cwd, name, value, args) {
  return platform.proc.run('/usr/bin/env', [`${name}=${value}`, GIT_BIN, ...GIT_OPTIONS, ...args], { cwd });
}

/**
 * Read snapshot metadata for a worktree path, or null when no complete snapshot exists.
 * @param {Platform} platform @param {Worktree} worktree
 * @returns {Promise<WorktreeSnapshotMeta & {dir: string, metaPath: string, bundlePath: string} | null>}
 */
export async function readWorktreeSnapshot(platform, worktree) {
  if (!worktree?.path || !worktree?.repo) return null;
  let dir;
  try { dir = await snapshotDirectory(platform, worktree); } catch { return null; }
  const metaPath = `${dir}/meta.json`;
  const bundlePath = `${dir}/snapshot.bundle`;
  try {
    const meta = JSON.parse(await platform.fs.readText(metaPath));
    if (!meta || meta.version !== 1 || meta.path !== worktree.path || meta.repo !== worktree.repo) return null;
    if (!SHA.test(meta.base) || !SHA.test(meta.head) || !SHA.test(meta.snapshot)) return null;
    if (typeof meta.ref !== 'string' || !SNAPSHOT_REF.test(meta.ref)) return null;
    if (!await platform.fs.exists(bundlePath)) return null;
    return { ...meta, dir, metaPath, bundlePath };
  } catch {
    return null;
  }
}

/**
 * Save the complete working state (committed HEAD, tracked changes, and untracked non-ignored files)
 * as a Git bundle plus metadata in ~/.stasiunai/. Ignored files such as credentials are not included.
 * @param {Platform} platform @param {Worktree} worktree
 * @returns {Promise<WorktreeSnapshotMeta & {dir: string, metaPath: string, bundlePath: string}>}
 */
export async function snapshotWorktree(platform, worktree) {
  if (!worktree?.path || !worktree?.repo || !SHA.test(worktree.base)) {
    throw new Error('Informasi worktree tidak lengkap.');
  }
  if (!await platform.fs.exists(worktree.path)) throw new Error('Folder worktree tidak ditemukan.');
  const root = await snapshotRoot(platform);
  const dir = `${root}/${snapshotKey(worktree)}`;
  const staging = `${root}/.staging-${crypto.randomUUID()}`;
  await platform.fs.mkdirp(root);
  await platform.fs.mkdirp(staging);
  const metaPath = `${staging}/meta.json`;
  const bundlePath = `${staging}/snapshot.bundle`;
  const indexPath = `${staging}/.index-${crypto.randomUUID()}`;
  const ref = `${BUNDLE_REF}-${crypto.randomUUID()}`;
  let registered = false;
  let committed = false;
  try {
    const headResult = await runGit(platform, worktree.path, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (headResult.code !== 0) throw new Error('Worktree tidak memiliki commit dasar.');
    const head = headResult.stdout.trim();
    if (!SHA.test(head)) throw new Error('Commit worktree tidak valid.');
    const read = await runGitWithEnv(platform, worktree.path, 'GIT_INDEX_FILE', indexPath, ['read-tree', 'HEAD']);
    if (read.code !== 0) throw new Error('Gagal membaca indeks worktree.');
    const add = await runGitWithEnv(platform, worktree.path, 'GIT_INDEX_FILE', indexPath, ['add', '-A', '--', '.']);
    if (add.code !== 0) throw new Error('Gagal menyimpan snapshot perubahan worktree.');
    const tree = await runGitWithEnv(platform, worktree.path, 'GIT_INDEX_FILE', indexPath, ['write-tree']);
    if (tree.code !== 0) throw new Error('Gagal menulis snapshot perubahan worktree.');
    const treeSha = tree.stdout.trim();
    if (!SHA.test(treeSha)) throw new Error('Snapshot worktree tidak valid.');
    const commit = await runGit(platform, worktree.path, [
      '-c', 'commit.gpgsign=false', '-c', 'user.name=StasiunAI', '-c', 'user.email=stasiunai@local',
      'commit-tree', treeSha, '-p', head, '-m', 'StasiunAI worktree snapshot',
    ]);
    if (commit.code !== 0) throw new Error('Gagal membuat snapshot worktree.');
    const snapshot = commit.stdout.trim();
    if (!SHA.test(snapshot)) throw new Error('Snapshot worktree tidak valid.');
    const mark = await runGit(platform, worktree.repo, ['update-ref', ref, snapshot]);
    if (mark.code !== 0) throw new Error('Gagal menandai snapshot worktree.');
    registered = true;
    const bundle = await runGit(platform, worktree.repo, [
      'bundle', 'create', '--quiet', bundlePath, ref, `^${worktree.base}`,
    ]);
    if (bundle.code !== 0) {
      // A non-ancestor base still needs a usable bundle; fall back to the full history.
      const full = await runGit(platform, worktree.repo, ['bundle', 'create', '--quiet', bundlePath, ref]);
      if (full.code !== 0) throw new Error('Gagal membuat berkas snapshot worktree.');
    }
    /** @type {WorktreeSnapshotMeta} */
    const meta = {
      version: 1, path: worktree.path, repo: worktree.repo, base: worktree.base,
      head, snapshot, ref, createdAt: Date.now(),
    };
    await platform.fs.writeText(metaPath, JSON.stringify(meta));
    await removeFile(platform, indexPath);
    if (await platform.fs.exists(dir)) await removeTree(platform, dir, root);
    await platform.fs.rename(staging, dir);
    committed = true;
    return { ...meta, dir, metaPath: `${dir}/meta.json`, bundlePath: `${dir}/snapshot.bundle` };
  } finally {
    if (registered) await runGit(platform, worktree.repo, ['update-ref', '-d', ref]).catch(() => {});
    if (!committed) await removeTree(platform, staging, root).catch(() => {});
  }
}

/**
 * Remove a stored snapshot for a worktree, typically after restoring or discarding it.
 * @param {Platform} platform @param {Worktree} worktree
 */
export async function discardWorktreeSnapshot(platform, worktree) {
  if (!worktree?.path) return false;
  try {
    const root = await snapshotRoot(platform);
    const dir = `${root}/${snapshotKey(worktree)}`;
    await removeTree(platform, dir, root);
    return true;
  } catch {
    return false;
  }
}

/**
 * Restore a saved snapshot into an existing or missing worktree at the same path. Committed HEAD,
 * tracked changes, and untracked files are restored before the snapshot is discarded.
 * Never creates or reuses a branch.
 * @param {Platform} platform @param {Worktree} worktree
 * @param {WorktreeSnapshotMeta & {bundlePath: string}} snapshot
 */
async function applyWorktreeSnapshot(platform, worktree, snapshot) {
  const tempRef = `refs/stasiunai/restore-${crypto.randomUUID()}`;
  let added = false;
  try {
    const fetch = await runGit(platform, worktree.repo, [
      'fetch', '--no-tags', '--quiet', snapshot.bundlePath, `${snapshot.ref}:${tempRef}`,
    ]);
    if (fetch.code !== 0) throw new Error('Snapshot worktree tidak dapat dipulihkan.');
    const headCheck = await runGit(platform, worktree.repo, ['cat-file', '-e', `${snapshot.head}^{commit}`]);
    const target = headCheck.code === 0 ? snapshot.head : snapshot.base;
    if (await platform.fs.exists(worktree.path)) {
      const reset = await runGit(platform, worktree.path, ['reset', '--hard', '--quiet', target]);
      if (reset.code !== 0) throw gitError(reset, 'reset');
      const clean = await runGit(platform, worktree.path, ['clean', '-ffd', '--quiet']);
      if (clean.code !== 0) throw gitError(clean, 'clean');
    } else {
      await runGit(platform, worktree.repo, ['worktree', 'prune']);
      const add = await runGit(platform, worktree.repo, ['worktree', 'add', '--detach', '--', worktree.path, target]);
      if (add.code !== 0) throw gitError(add, 'worktree add');
      added = true;
    }
    const read = await runGit(platform, worktree.path, ['read-tree', '--reset', '-u', snapshot.snapshot]);
    if (read.code !== 0) throw gitError(read, 'read-tree');
    const mixed = await runGit(platform, worktree.path, ['reset', '--mixed', '--quiet', target]);
    if (mixed.code !== 0) throw gitError(mixed, 'reset');
    await discardWorktreeSnapshot(platform, worktree).catch(() => {});
    return worktree;
  } catch (error) {
    if (added) {
      await runGit(platform, worktree.path, ['reset', '--hard', '--quiet', 'HEAD']).catch(() => {});
      await runGit(platform, worktree.path, ['clean', '-ffd', '--quiet']).catch(() => {});
      await runGit(platform, worktree.repo, ['worktree', 'remove', '--', worktree.path]).catch(() => {});
      await runGit(platform, worktree.repo, ['worktree', 'prune']).catch(() => {});
    }
    throw error;
  } finally {
    await runGit(platform, worktree.repo, ['update-ref', '-d', tempRef]).catch(() => {});
  }
}

/**
 * Recreate a missing worktree, or repair an existing folder, from its saved snapshot when one
 * exists. Otherwise a missing worktree is created from the base commit. Never creates or reuses a branch.
 * @param {Platform} platform @param {Worktree} worktree
 */
export async function restoreWorktree(platform, worktree) {
  if (!worktree?.path || !worktree?.repo || !SHA.test(worktree.base)) {
    throw new Error('Informasi worktree tidak lengkap.');
  }
  const snapshot = await readWorktreeSnapshot(platform, worktree);
  if (snapshot) return applyWorktreeSnapshot(platform, worktree, snapshot);
  if (await platform.fs.exists(worktree.path)) return worktree;
  await runGit(platform, worktree.repo, ['worktree', 'prune']);
  const result = await runGit(platform, worktree.repo, ['worktree', 'add', '--detach', '--', worktree.path, worktree.base]);
  if (result.code !== 0) throw gitError(result, 'worktree add');
  return worktree;
}
