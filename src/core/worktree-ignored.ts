// Snapshots never hold git-ignored files (they may contain credentials), so removing a worktree
// destroys them for good. This lists the ones worth keeping by name; contents are never read into the app.

import type { Platform } from '../platform/contract.js';
import { gitError, runGit } from './git.js';
import { worktreeExists, type Worktree } from './worktree.js';
import {
  createEntryCache, isSafeRelativePath, matchesInclude, parseIncludePatterns, pathComponentsSafe,
} from './worktree-include.js';

/** Install and build output that can be produced again, so it may be deleted with the worktree. */
const REGENERABLE_FOLDERS = new Set(['node_modules', 'dist', 'build', 'target', '.next', '.venv', '__pycache__']);

/** Whether a listed path is, or sits inside, a regenerable folder. Directory entries end with "/". */
function isRegenerable(relPath: string): boolean {
  return relPath.split('/').slice(0, -1).some(segment => REGENERABLE_FOLDERS.has(segment));
}

async function listIgnored(platform: Platform, cwd: string, extra: string[]) {
  const result = await runGit(platform, cwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', ...extra]);
  if (result.code !== 0) throw gitError(result, 'ls-files');
  return { paths: result.stdout.split('\0').filter(Boolean), truncated: Boolean(result.truncated) };
}

/**
 * Ignored files expanded from ignored folders. Regenerable folders are collapsed first so their size
 * does not matter; a folder too large to expand is reported by its own name.
 */
async function ignoredPaths(platform: Platform, cwd: string): Promise<string[]> {
  const top = await listIgnored(platform, cwd, ['--directory']);
  if (top.truncated) throw new Error('Daftar file ter-ignore terlalu panjang untuk diperiksa.');
  const paths: string[] = [];
  for (const entry of top.paths) {
    if (isRegenerable(entry)) continue;
    if (!entry.endsWith('/')) {
      paths.push(entry);
      continue;
    }
    const inside = await listIgnored(platform, cwd, ['--', entry]);
    if (inside.truncated) paths.push(entry);
    else paths.push(...inside.paths.filter(path => !isRegenerable(path)));
  }
  return paths;
}

/** A check for files that .worktreeinclude copied and that still equal their origin. */
async function unchangedCopies(platform: Platform, { path, repo }: Worktree): Promise<(relPath: string) => Promise<boolean>> {
  const rules = await platform.fs.readText(`${repo}/.worktreeinclude`).then(parseIncludePatterns, () => []);
  const entries = createEntryCache(platform);
  return async relPath => {
    if (!isSafeRelativePath(relPath) || !matchesInclude(rules, relPath)) return false;
    if (!await pathComponentsSafe(platform, repo, relPath, entries)) return false;
    if (!await pathComponentsSafe(platform, path, relPath, entries)) return false;
    const compared = await platform.proc.run('/usr/bin/cmp', ['-s', `${repo}/${relPath}`, `${path}/${relPath}`], { cwd: path });
    return compared.code === 0;
  };
}

/**
 * Names of the ignored files that would be lost with this worktree. Throws when they cannot be listed,
 * so callers treat the worktree as unsafe to delete.
 */
export async function importantIgnoredFiles(platform: Platform, worktree: Worktree): Promise<string[]> {
  if (!await worktreeExists(platform, worktree)) return [];
  const isUnchangedCopy = await unchangedCopies(platform, worktree);
  const important: string[] = [];
  for (const relPath of await ignoredPaths(platform, worktree.path)) {
    if (!await isUnchangedCopy(relPath)) important.push(relPath);
  }
  return important;
}
