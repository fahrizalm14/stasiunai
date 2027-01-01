// Bring worktree work home: apply changes into the project folder with conflict detection,
// create a branch from detached HEAD, and publish a pull request through git and gh.

import type { ExecResult, Platform } from '../platform/contract.js';
import { runGit, status } from './git.js';
import { t } from './i18n/index.js';
import { createEntryCache, isSafeRelativePath, pathComponentsSafe } from './worktree-include.js';
import { withWorktreePatch, type WorktreePatch } from './worktree-patch.js';

const PR_TIMEOUT_MS = 120_000;

/**
 * Create a short branch name suggestion from a chat title.
 */
export function suggestBranchName(title: string | null | undefined, fallback = 'worktree'): string {
  const slug = String(title ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  const cleanFallback = String(fallback ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `worktree/${slug || cleanFallback || 'chat'}`;
}

export async function currentBranch(platform: Platform, cwd: string): Promise<string | null> {
  const res = await runGit(platform, cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (res.code !== 0) return null;
  const name = res.stdout.trim();
  return name || null;
}

export function failureMessage(result: ExecResult, fallback: string): string {
  const text = [result.stderr, result.stdout].filter(Boolean).join('\n').trim()
    .replace(/\/\/[^/\s@]+@/g, '//***@');
  return text ? text.split('\n').slice(0, 3).join(' ').slice(0, 300) : fallback;
}

/**
 * Turn a detached worktree HEAD into a new branch without switching folders.
 */
export async function createBranch(platform: Platform, cwd: string, name: string): Promise<{ branch: string }> {
  const branch = typeof name === 'string' ? name.trim() : '';
  if (!branch) throw new Error('Nama branch tidak boleh kosong.');
  if (branch.startsWith('-') || /[\0\r\n]/.test(branch)) throw new Error('Nama branch tidak valid.');
  const format = await runGit(platform, cwd, ['check-ref-format', '--branch', branch]);
  if (format.code !== 0) throw new Error('Nama branch tidak valid.');
  const exists = await runGit(platform, cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (exists.code === 0) throw new Error(`Branch sudah ada: ${branch}`);
  if (exists.code !== 1) throw new Error('Gagal memeriksa daftar branch.');
  const res = await runGit(platform, cwd, ['checkout', '-b', branch]);
  if (res.code !== 0) throw new Error(failureMessage(res, 'Gagal membuat branch.'));
  return { branch };
}

function conflictNames(stderr: string): string[] {
  const names = new Set<string>();
  for (const line of String(stderr || '').split('\n')) {
    const match = /^error: patch failed: (.+?):\d+$/.exec(line.trim())
      ?? /^error: (.+?): (?:patch does not apply|already exists|does not exist)/.exec(line.trim());
    if (match && match[1] && match[1].length < 200) names.add(match[1]);
  }
  return [...names].slice(0, 6);
}

async function copyIntoProject(
  platform: Platform,
  source: string,
  dest: string,
  cwd: string,
  message: string,
): Promise<void> {
  const dir = dest.slice(0, dest.lastIndexOf('/'));
  if (dir) await platform.fs.mkdirp(dir);
  const res = await platform.proc.run('/bin/cp', ['-P', source, dest], { cwd });
  if (res.code !== 0) throw new Error(message);
}

/** Worktree location and the project folder it returns to. */
export interface HandoffInput {
  path: string;
  repo: string;
  base: string;
}

export interface HandoffInspection {
  hasChanges: boolean;
  conflict: string | null;
}

/**
 * Inspect whether a worktree has changes to hand off and whether applying them would conflict
 * with the origin folder. Never modifies the origin folder.
 */
export async function inspectHandoff(
  platform: Platform,
  input: HandoffInput,
): Promise<HandoffInspection> {
  const { path, repo, base } = input;
  if (!path || !repo || !base) return { hasChanges: false, conflict: 'Informasi worktree belum lengkap.' };
  if (path === repo) return { hasChanges: false, conflict: 'Folder worktree sama dengan folder proyek.' };
  if (!await platform.fs.exists(path)) return { hasChanges: false, conflict: 'Folder worktree tidak ditemukan.' };
  if (!await platform.fs.exists(repo)) return { hasChanges: false, conflict: 'Folder proyek tidak ditemukan.' };

  return withWorktreePatch(platform, { cwd: path, commit: base }, async ({ diff, file }) => {
    if (diff.code !== 0) return { hasChanges: false, conflict: failureMessage(diff, 'Gagal membaca perubahan worktree.') };
    const listing = await runGit(platform, path, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (listing.code !== 0) return { hasChanges: false, conflict: failureMessage(listing, 'Gagal membaca file baru di worktree.') };
    if (listing.truncated) return { hasChanges: true, conflict: 'Daftar file worktree terlalu panjang untuk dibawa pulang.' };
    const untracked = listing.stdout.split('\0').filter(Boolean);
    if (!file && !untracked.length) return { hasChanges: false, conflict: null };

    const sourceEntries = createEntryCache(platform);
    const destEntries = createEntryCache(platform);
    for (const relPath of untracked) {
      if (!isSafeRelativePath(relPath)) return { hasChanges: true, conflict: `Konflik handoff: path tidak aman (${relPath}).` };
      if (!await pathComponentsSafe(platform, path, relPath, sourceEntries)) continue;
      if (!await pathComponentsSafe(platform, repo, relPath, destEntries, true)) {
        return { hasChanges: true, conflict: `Konflik handoff: folder tujuan tidak aman untuk ${relPath}.` };
      }
      const source = `${path}/${relPath}`;
      const dest = `${repo}/${relPath}`;
      if (await platform.fs.exists(dest)) {
        const same = await platform.proc.run('/usr/bin/cmp', ['-s', source, dest], { cwd: repo });
        if (same.code === 0) continue;
        return { hasChanges: true, conflict: `Konflik handoff: file sudah ada di folder proyek: ${relPath}` };
      }
    }

    if (file) {
      const check = await runGit(platform, repo, ['apply', '--check', '--binary', '--whitespace=nowarn', file]);
      if (check.code !== 0) {
        const names = conflictNames(check.stderr);
        return {
          hasChanges: true,
          conflict: `Konflik handoff: perubahan bertabrakan dengan isi folder proyek${names.length ? ` (${names.join(', ')})` : ''}.`,
        };
      }
    }
    return { hasChanges: true, conflict: null };
  });
}

/**
 * Apply worktree changes (uncommitted, committed, and untracked non-ignored files) into the origin folder.
 * All conflicts are detected before the origin folder is modified. Never reads credential contents.
 */
export async function handoffToProject(
  platform: Platform,
  input: HandoffInput,
): Promise<{ applied: boolean; copied: number }> {
  const { path, repo, base } = input;
  if (!path || !repo || !base) throw new Error('Informasi worktree belum lengkap.');
  if (path === repo) throw new Error('Folder worktree sama dengan folder proyek.');
  if (!await platform.fs.exists(path)) throw new Error('Folder worktree tidak ditemukan.');
  if (!await platform.fs.exists(repo)) throw new Error('Folder proyek tidak ditemukan.');

  return withWorktreePatch(platform, { cwd: path, commit: base }, patch => applyToProject(platform, input, patch));
}

async function applyToProject(
  platform: Platform,
  { path, repo }: HandoffInput,
  { diff, file }: WorktreePatch,
): Promise<{ applied: boolean; copied: number }> {
  if (diff.code !== 0) throw new Error(failureMessage(diff, 'Gagal membaca perubahan worktree.'));

  const listing = await runGit(platform, path, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (listing.code !== 0) throw new Error(failureMessage(listing, 'Gagal membaca file baru di worktree.'));
  if (listing.truncated) throw new Error('Daftar file worktree terlalu panjang untuk dibawa pulang.');
  const untracked = listing.stdout.split('\0').filter(Boolean);
  if (!file && !untracked.length) throw new Error('Tidak ada perubahan worktree untuk dibawa pulang.');

  const sourceEntries = createEntryCache(platform);
  const destEntries = createEntryCache(platform);
  const copies: string[] = [];
  for (const relPath of untracked) {
    if (!isSafeRelativePath(relPath)) throw new Error(`Konflik handoff: path tidak aman (${relPath}).`);
    if (!await pathComponentsSafe(platform, path, relPath, sourceEntries)) continue;
    if (!await pathComponentsSafe(platform, repo, relPath, destEntries, true)) {
      throw new Error(`Konflik handoff: folder tujuan tidak aman untuk ${relPath}.`);
    }
    const source = `${path}/${relPath}`;
    const dest = `${repo}/${relPath}`;
    if (await platform.fs.exists(dest)) {
      const same = await platform.proc.run('/usr/bin/cmp', ['-s', source, dest], { cwd: repo });
      if (same.code === 0) continue;
      throw new Error(`Konflik handoff: file sudah ada di folder proyek: ${relPath}`);
    }
    copies.push(relPath);
  }

  if (file) {
    const check = await runGit(platform, repo, ['apply', '--check', '--binary', '--whitespace=nowarn', file]);
    if (check.code !== 0) {
      const names = conflictNames(check.stderr);
      throw new Error(`Konflik handoff: perubahan bertabrakan dengan isi folder proyek${names.length ? ` (${names.join(', ')})` : ''}.`);
    }
  }

  let applied = false;
  const copied: string[] = [];
  try {
    if (file) {
      const apply = await runGit(platform, repo, ['apply', '--binary', '--whitespace=nowarn', file]);
      if (apply.code !== 0) throw new Error(failureMessage(apply, 'Gagal menerapkan perubahan ke folder proyek.'));
      applied = true;
    }
    for (const relPath of copies) {
      const dest = `${repo}/${relPath}`;
      await copyIntoProject(platform, `${path}/${relPath}`, dest, repo, `Gagal menyalin ${relPath} ke folder proyek.`);
      copied.push(dest);
    }
  } catch (error) {
    let reverted = true;
    if (applied && file) {
      reverted = await runGit(platform, repo, ['apply', '-R', '--binary', '--whitespace=nowarn', file])
        .then(result => result.code === 0, () => false);
    }
    for (const dest of copied.reverse()) await platform.fs.trash(dest).catch(() => {});
    if (reverted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(t('worktree.handoffPartial', { error: message }), { cause: error });
  }
  return { applied, copied: copied.length };
}

export async function defaultBaseBranch(platform: Platform, cwd: string, repo?: string): Promise<string> {
  const remoteHead = await runGit(platform, cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (remoteHead.code === 0) {
    const name = remoteHead.stdout.trim().replace(/^origin\//, '');
    if (name) return name;
  }
  for (const candidate of ['main', 'master']) {
    const exists = await runGit(platform, cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${candidate}`]);
    if (exists.code === 0) return candidate;
  }
  if (repo) {
    const target = await runGit(platform, repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (target.code === 0 && target.stdout.trim()) return target.stdout.trim();
  }
  return 'main';
}

/** Input for opening a pull request. `base` defaults to the remote's default branch. */
export interface PullRequestInput {
  cwd: string;
  title: string;
  body?: string;
  base?: string;
  repo?: string;
}

/**
 * Push the current branch and open a pull request with gh (GitHub CLI auth, never credential files).
 */
export async function createPullRequest(
  platform: Platform,
  { cwd, title, body = '', base, repo }: PullRequestInput,
): Promise<{ url: string; branch: string; base: string }> {
  const branch = await currentBranch(platform, cwd);
  if (!branch) throw new Error('Buat branch terlebih dahulu sebelum membuat PR.');
  if (branch.startsWith('-') || /[\0\r\n]/.test(branch)) throw new Error('Nama branch tidak valid.');
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (!cleanTitle || /[\0\r\n]/.test(cleanTitle)) throw new Error('Judul PR tidak boleh kosong.');
  const changes = await status(platform, cwd);
  if (!changes.repo) throw new Error('Folder ini bukan repo Git.');
  if (changes.files.length) throw new Error('Commit atau batalkan perubahan lokal sebelum membuat PR.');
  const remote = await runGit(platform, cwd, ['remote', 'get-url', 'origin']);
  if (remote.code !== 0) throw new Error('Remote origin belum diatur.');
  const baseBranch = (typeof base === 'string' && base.trim()) || await defaultBaseBranch(platform, cwd, repo);
  if (!baseBranch || baseBranch.startsWith('-') || /[\0\r\n]/.test(baseBranch)) {
    throw new Error('Branch tujuan PR tidak valid.');
  }

  const push = await runGit(platform, cwd, ['push', '-u', 'origin', branch], undefined, PR_TIMEOUT_MS);
  if (push.code !== 0) throw new Error(failureMessage(push, 'Gagal mendorong branch ke remote.'));
  const cleanBody = typeof body === 'string' ? body.trim() : '';
  // gh refuses non-interactive runs without --body, so an empty description is still passed explicitly.
  const args = ['gh', 'pr', 'create', `--base=${baseBranch}`, `--head=${branch}`, `--title=${cleanTitle}`,
    `--body=${cleanBody}`];
  const pr = await platform.proc.run('/usr/bin/env', args, { cwd, timeout: PR_TIMEOUT_MS });
  if (pr.code !== 0) throw new Error(failureMessage(pr, 'Gagal membuat pull request.'));
  const url = (pr.stdout || '').split(/\s+/).find(token => /^https?:\/\//.test(token)) || (pr.stdout || '').trim();
  return { url, branch, base: baseBranch };
}
