// Branch state and explicit branch actions for one repository: switch, fetch, pull, and push.
// Nothing here stashes, resets, or force pushes; risky states are refused with a reason instead.

import type { ExecResult, Platform } from '../platform/contract.js';
import { runGit, status } from './git.js';
import { currentBranch, failureMessage } from './worktree-return.js';

const REMOTE_TIMEOUT_MS = 120_000;

export interface RepoOverview {
  path: string;
  /** Git toplevel; two project folders with the same root share one checkout. */
  root: string;
  /** Null on a detached HEAD. */
  branch: string | null;
  head: string | null;
  changedFiles: number;
  /** Remote tracking branch such as `origin/main`. */
  upstream: string | null;
  ahead: number;
  behind: number;
  hasOrigin: boolean;
}

export async function headCommit(platform: Platform, cwd: string): Promise<string | null> {
  const res = await runGit(platform, cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return res.code === 0 ? res.stdout.trim() || null : null;
}

export async function hasOriginRemote(platform: Platform, cwd: string): Promise<boolean> {
  return (await runGit(platform, cwd, ['remote', 'get-url', 'origin'])).code === 0;
}

async function upstreamOf(platform: Platform, cwd: string): Promise<string | null> {
  const res = await runGit(platform, cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  return res.code === 0 ? res.stdout.trim() || null : null;
}

/** Read the repository behind a folder, or null when the folder is not inside a Git repository. */
export async function repoOverview(platform: Platform, path: string): Promise<RepoOverview | null> {
  const state = await status(platform, path, { wholeRepo: true });
  if (!state.repo) return null;
  const [branch, head, upstream, hasOrigin] = await Promise.all([
    currentBranch(platform, path), headCommit(platform, path), upstreamOf(platform, path), hasOriginRemote(platform, path),
  ]);
  let ahead = 0;
  let behind = 0;
  if (upstream && head) {
    const counts = await runGit(platform, path, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
    const match = /^(\d+)\s+(\d+)/.exec(counts.code === 0 ? counts.stdout : '');
    ahead = Number(match?.[1] ?? 0);
    behind = Number(match?.[2] ?? 0);
  }
  return { path, root: state.root, branch, head, changedFiles: state.files.length, upstream, ahead, behind, hasOrigin };
}

export async function listBranches(platform: Platform, cwd: string): Promise<string[]> {
  const res = await runGit(platform, cwd, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads/']);
  if (res.code !== 0) throw new Error(failureMessage(res, 'Gagal membaca daftar branch.'));
  return res.stdout.split('\n').map(line => line.trim()).filter(Boolean);
}

/** Refuse an action that would change files under a chat that is still running in the same checkout. */
export function assertCheckoutFree(users: readonly string[]): void {
  if (!users.length) return;
  const names = users.slice(0, 3).map(name => `"${name}"`).join(', ');
  throw new Error(`Checkout ini sedang dipakai chat yang masih berjalan: ${names}. Tunggu sampai selesai lalu coba lagi.`);
}

function checked(result: ExecResult, fallback: string): void {
  if (result.code !== 0) throw new Error(failureMessage(result, fallback));
}

/** Switch to an existing local branch. Uncommitted changes and other users of the checkout block it. */
export async function switchBranch(
  platform: Platform, cwd: string, name: string, users: readonly string[] = [],
): Promise<void> {
  const branch = name.trim();
  if (!branch || branch.startsWith('-') || /[\0\r\n]/.test(branch)) throw new Error('Nama branch tidak valid.');
  assertCheckoutFree(users);
  const state = await status(platform, cwd, { wholeRepo: true });
  if (!state.repo) throw new Error('Folder ini bukan repo Git.');
  if (state.files.length) {
    throw new Error(`Ada ${state.files.length} file yang belum di-commit. Commit atau batalkan dulu sebelum pindah branch.`);
  }
  const exists = await runGit(platform, cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (exists.code !== 0) throw new Error(`Branch tidak ditemukan: ${branch}`);
  checked(await runGit(platform, cwd, ['switch', '--no-guess', branch]), 'Gagal pindah branch.');
}

export async function fetchRemote(platform: Platform, cwd: string): Promise<void> {
  if (!await hasOriginRemote(platform, cwd)) throw new Error('Remote origin belum diatur.');
  checked(await runGit(platform, cwd, ['fetch', 'origin'], undefined, REMOTE_TIMEOUT_MS), 'Gagal mengambil pembaruan remote.');
}

/** Fast-forward only, so a diverged branch is reported instead of merged or rebased. */
export async function pullFastForward(platform: Platform, cwd: string, users: readonly string[] = []): Promise<void> {
  assertCheckoutFree(users);
  if (!await currentBranch(platform, cwd)) throw new Error('HEAD terlepas. Pindah ke branch sebelum melakukan pull.');
  if (!await upstreamOf(platform, cwd)) throw new Error('Branch ini belum terhubung ke branch remote.');
  checked(await runGit(platform, cwd, ['pull', '--ff-only'], undefined, REMOTE_TIMEOUT_MS), 'Gagal melakukan pull.');
}

/**
 * Push the current branch to the same name on origin, never with force. A branch that tracks a differently
 * named upstream (for example one created from origin/main) is not pushed onto that upstream.
 */
export async function pushBranch(platform: Platform, cwd: string): Promise<{ branch: string }> {
  const branch = await currentBranch(platform, cwd);
  if (!branch) throw new Error('HEAD terlepas. Buat branch sebelum melakukan push.');
  if (!await hasOriginRemote(platform, cwd)) throw new Error('Remote origin belum diatur.');
  const ref = `refs/heads/${branch}`;
  checked(await runGit(platform, cwd, ['push', '-u', 'origin', `${ref}:${ref}`], undefined, REMOTE_TIMEOUT_MS), 'Gagal melakukan push.');
  return { branch };
}
